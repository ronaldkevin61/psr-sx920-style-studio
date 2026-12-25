"""Tempo, meter, downbeat, 35-chord Yamaha template detection, and C-root normalization.

Uses `beat_this` when installed, with a robust multi-meter `librosa` fallback supporting
4/4, 3/4, 6/8, 7/8, and 5/4 grooves, Viterbi-smoothed chord tracking across all 35
official Yamaha SFF chord types, and Krumhansl-Schmuckler key estimation.
"""

from __future__ import annotations

import logging
import math
from pathlib import Path
from typing import Any, Optional

import librosa
import numpy as np

from app.models.schemas import CHORD_TYPE_TO_INDEX, CHORD_TYPES, NOTE_NAMES

logger = logging.getLogger(__name__)

CANDIDATE_METERS: tuple[tuple[int, int], ...] = (
    (4, 4),
    (3, 4),
    (6, 8),
    (7, 8),
    (5, 4),
)

# Pitch-class interval sets relative to root (0=C..11=B) for all 34 active Yamaha chord types.
# Index 34 ("cancel") has no harmonic template.
YAMAHA_CHORD_INTERVALS: dict[str, tuple[int, ...]] = {
    "Maj": (0, 4, 7),
    "Maj6": (0, 4, 7, 9),
    "Maj7": (0, 4, 7, 11),
    "Maj7#11": (0, 4, 6, 7, 11),
    "Maj(9)": (0, 2, 4, 7),
    "Maj7(9)": (0, 2, 4, 7, 11),
    "Maj6(9)": (0, 2, 4, 7, 9),
    "aug": (0, 4, 8),
    "min": (0, 3, 7),
    "min6": (0, 3, 7, 9),
    "min7": (0, 3, 7, 10),
    "m7b5": (0, 3, 6, 10),
    "min(9)": (0, 2, 3, 7),
    "min7(9)": (0, 2, 3, 7, 10),
    "min7(11)": (0, 3, 5, 7, 10),
    "minMaj7": (0, 3, 7, 11),
    "minMaj7(9)": (0, 2, 3, 7, 11),
    "dim": (0, 3, 6),
    "dim7": (0, 3, 6, 9),
    "7th": (0, 4, 7, 10),
    "7sus4": (0, 5, 7, 10),
    "7b5": (0, 4, 6, 10),
    "7(9)": (0, 2, 4, 7, 10),
    "7#11": (0, 4, 6, 7, 10),
    "7(13)": (0, 4, 7, 9, 10),
    "7(b9)": (0, 1, 4, 7, 10),
    "7(b13)": (0, 4, 7, 8, 10),
    "7(#9)": (0, 3, 4, 7, 10),
    "Maj7aug": (0, 4, 8, 11),
    "7aug": (0, 4, 8, 10),
    "1+8": (0,),
    "1+5": (0, 7),
    "sus4": (0, 5, 7),
    "1+2+5": (0, 2, 7),
}

# Priors favoring clean triads & primary 7th chords over spurious noisy extensions.
YAMAHA_CHORD_PRIORS: dict[str, float] = {
    "Maj": 1.00,
    "min": 0.99,
    "7th": 0.93,
    "min7": 0.93,
    "Maj7": 0.92,
    "sus4": 0.88,
    "7sus4": 0.87,
    "dim": 0.86,
    "aug": 0.85,
    "m7b5": 0.85,
    "Maj6": 0.84,
    "min6": 0.84,
    "dim7": 0.82,
    "Maj(9)": 0.81,
    "min(9)": 0.81,
    "7(9)": 0.80,
    "Maj7(9)": 0.79,
    "min7(9)": 0.79,
    "min7(11)": 0.78,
    "Maj6(9)": 0.77,
    "minMaj7": 0.77,
    "minMaj7(9)": 0.75,
    "Maj7#11": 0.75,
    "7b5": 0.75,
    "7#11": 0.74,
    "7(13)": 0.74,
    "7(b9)": 0.73,
    "7(b13)": 0.73,
    "7(#9)": 0.73,
    "Maj7aug": 0.72,
    "7aug": 0.72,
    "1+5": 0.80,
    "1+8": 0.70,
    "1+2+5": 0.76,
}

# Krumhansl-Schmuckler key-finding profiles (C-aligned).
_KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], dtype=np.float64)
_KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17], dtype=np.float64)

_MAJOR_PC_TO_SF = {0: 0, 7: 1, 2: 2, 9: 3, 4: 4, 11: 5, 6: 6, 1: -5, 5: -1, 10: -2, 3: -3, 8: -4}
_MINOR_PC_TO_SF = {9: 0, 4: 1, 11: 2, 6: 3, 1: 4, 8: 5, 3: 6, 2: -1, 7: -2, 0: -3, 5: -4, 10: -5}

_DISPLAY_SUFFIX: dict[str, str] = {
    "Maj": "",
    "min": "m",
    "7th": "7",
    "Maj7": "Maj7",
    "min7": "m7",
    "dim": "dim",
    "dim7": "dim7",
    "aug": "aug",
    "sus4": "sus4",
    "7sus4": "7sus4",
    "m7b5": "m7b5",
    "1+5": "5",
    "1+8": "1+8",
    "cancel": "N.C.",
}


def _chord_label(root: int, chord_type: str) -> str:
    if chord_type == "cancel":
        return "N.C."
    suffix = _DISPLAY_SUFFIX.get(chord_type, chord_type)
    return f"{NOTE_NAMES[root % 12]}{suffix}"


def _build_chord_template_matrix() -> tuple[np.ndarray, list[tuple[int, str, int]], np.ndarray]:
    """Build normalized (408, 12) template matrix for all 12 roots x 34 active Yamaha chord types."""
    active_types = [ct for ct in CHORD_TYPES if ct != "cancel"]
    templates: list[np.ndarray] = []
    meta: list[tuple[int, str, int]] = []
    priors: list[float] = []

    for root in range(12):
        for ct in active_types:
            intervals = YAMAHA_CHORD_INTERVALS[ct]
            vec = np.zeros(12, dtype=np.float64)
            for idx, iv in enumerate(intervals):
                weight = 1.0 if idx == 0 else (0.92 if iv in (3, 4, 7) else 0.78)
                vec[(root + iv) % 12] = max(vec[(root + iv) % 12], weight)
            norm = float(np.linalg.norm(vec))
            if norm > 0:
                vec /= norm
            templates.append(vec)
            meta.append((root, ct, CHORD_TYPE_TO_INDEX[ct]))
            priors.append(YAMAHA_CHORD_PRIORS.get(ct, 0.75))

    return np.vstack(templates), meta, np.asarray(priors, dtype=np.float64)


_CHORD_TEMPLATES, _CHORD_META, _CHORD_PRIORS = _build_chord_template_matrix()


def _try_beat_this(wav_path: str | Path) -> Optional[tuple[np.ndarray, np.ndarray]]:
    """Run optional `beat_this` model if installed and weights load cleanly."""
    try:
        from beat_this.inference import File2Beats  # type: ignore[import-not-found]
    except Exception:
        return None

    try:
        tracker = File2Beats(checkpoint_path="final0", device="cpu", dbn=False)
        beats, downbeats = tracker(str(wav_path))
        b = np.asarray(beats, dtype=np.float64)
        d = np.asarray(downbeats, dtype=np.float64)
        if b.size >= 4:
            return b, d
    except Exception as exc:
        logger.info("beat_this unavailable at runtime (%s); falling back to librosa.", exc)
    return None


def _autocorr_score(signal: np.ndarray, lag: int) -> float:
    if lag <= 0 or lag >= signal.size:
        return 0.0
    a = signal[:-lag]
    b = signal[lag:]
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom < 1e-8:
        return 0.0
    return float(np.dot(a, b) / denom)


def _estimate_meter_and_bpm(
    y: np.ndarray,
    sr: int,
    onset_env: np.ndarray,
    low_onset_env: np.ndarray,
    hop_length: int,
    override_bpm: Optional[float],
    override_meter: Optional[tuple[int, int]],
) -> tuple[float, int, int, np.ndarray]:
    """Estimate quarter-note BPM, meter (num, denom), and beat timestamps."""
    duration = float(y.size) / float(sr) if sr > 0 else 0.0

    start_bpm = float(override_bpm) if override_bpm and override_bpm > 0 else 100.0
    tempo_est, beat_frames = librosa.beat.beat_track(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=hop_length,
        start_bpm=start_bpm,
        tightness=100,
    )
    if np.ndim(tempo_est) > 0:
        detected_bpm = float(tempo_est[0]) if len(tempo_est) else start_bpm
    else:
        detected_bpm = float(tempo_est)
    if not math.isfinite(detected_bpm) or detected_bpm <= 0:
        detected_bpm = start_bpm

    beat_times = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length)

    if override_bpm and override_bpm > 0:
        quarter_bpm = float(override_bpm)
    else:
        quarter_bpm = detected_bpm

    if override_meter is not None:
        num, denom = int(override_meter[0]), int(override_meter[1])
        return quarter_bpm, num, denom, beat_times

    # Measure onset strength at beat positions + half vs third subdivisions for 6/8 feel.
    frame_rate = float(sr) / float(hop_length)
    fps_len = min(onset_env.size, low_onset_env.size)
    combined = 0.55 * onset_env[:fps_len] + 0.45 * low_onset_env[:fps_len]

    if beat_times.size < 4:
        return quarter_bpm, 4, 4, beat_times

    # Compute subdivision accent ratio: triplet (1/3) vs duplet (1/2).
    beat_period_sec = float(np.median(np.diff(beat_times)))
    triplet_energy = 0.0
    duplet_energy = 0.0
    count = 0
    for t in beat_times[:-1]:
        idx_t2 = int(round((t + beat_period_sec / 2.0) * frame_rate))
        idx_t3a = int(round((t + beat_period_sec / 3.0) * frame_rate))
        idx_t3b = int(round((t + 2.0 * beat_period_sec / 3.0) * frame_rate))
        if 0 <= idx_t2 < fps_len and 0 <= idx_t3a < fps_len and 0 <= idx_t3b < fps_len:
            duplet_energy += float(onset_env[idx_t2])
            triplet_energy += 0.5 * float(onset_env[idx_t3a] + onset_env[idx_t3b])
            count += 1
    triplet_ratio = (triplet_energy / (duplet_energy + 1e-6)) if count > 0 else 0.0

    # Sample accent strength on each detected pulse.
    pulse_indices = np.clip(np.round(beat_times * frame_rate).astype(int), 0, fps_len - 1)
    pulse_strength = combined[pulse_indices]

    # Compare autocorrelation for periodicities 3, 4, 5, 6, 7 pulses.
    s3 = _autocorr_score(pulse_strength, 3)
    s4 = _autocorr_score(pulse_strength, 4)
    s5 = _autocorr_score(pulse_strength, 5)
    s6 = _autocorr_score(pulse_strength, 6)
    s7 = _autocorr_score(pulse_strength, 7)

    # Also evaluate bar-level low-frequency autocorrelation directly in lag seconds
    # relative to detected beat period.
    def _lag_score(mult: float) -> float:
        lag_frames = int(round(mult * beat_period_sec * frame_rate))
        return _autocorr_score(combined, lag_frames)

    l3 = _lag_score(3.0)
    l4 = _lag_score(4.0)
    l5 = _lag_score(5.0)
    l6 = _lag_score(6.0)
    l7 = _lag_score(7.0)

    # Meter scores with slight musical priors (4/4 common, 6/8 strong on triplet/3+3 feel).
    scores: dict[tuple[int, int], float] = {
        (4, 4): 0.55 * s4 + 0.45 * l4 + 0.08,
        (3, 4): 0.55 * s3 + 0.45 * l3,
        (6, 8): 0.55 * s6 + 0.45 * l6 + (0.28 if triplet_ratio > 1.15 else 0.0),
        (5, 4): 0.55 * s5 + 0.45 * l5 - 0.03,
        (7, 8): 0.55 * s7 + 0.45 * l7 - 0.03,
    }

    # If the tracker locked onto dotted-quarter pulses of a 6/8 track, s2 is strong & triplet_ratio > 1.18.
    s2 = _autocorr_score(pulse_strength, 2)
    l2 = _lag_score(2.0)
    dotted_6_8_score = 0.55 * s2 + 0.45 * l2 + (0.35 if triplet_ratio > 1.18 else -0.25)
    if triplet_ratio > 1.18 and dotted_6_8_score > scores[(6, 8)]:
        scores[(6, 8)] = dotted_6_8_score
        # Convert dotted-quarter BPM to quarter-note BPM ONLY if no override_bpm given.
        if not override_bpm:
            # 1 dotted-quarter = 1.5 quarter notes
            cand_q = quarter_bpm * 1.5
            if 55.0 <= cand_q <= 185.0:
                quarter_bpm = cand_q

    best_meter = max(CANDIDATE_METERS, key=lambda m: scores[m])
    # Guard against mistaking 4/4 for 3/4 or 6/8 when 4-beat periodicity clearly dominates and no triplet feel.
    if best_meter == (6, 8) and triplet_ratio <= 1.10 and (s6 < s4 * 1.08 or s3 < s4 * 0.95):
        # If 6-pulse doesn't clearly beat 4-pulse AND eighth-note triplet subdivision is absent, check 6-eighth pulse!
        # Wait: if beat_track locked onto eighth-notes (~180 BPM in a 90 BPM 6/8 song), s3 & s6 both shine!
        if detected_bpm > 155.0 and s6 > 0.55 and s3 > 0.40:
            if not override_bpm:
                quarter_bpm = detected_bpm / 2.0
        elif scores[(4, 4)] >= scores[(6, 8)] - 0.12:
            best_meter = (4, 4)

    # Secondary check: fast 6/8 where beat_track locked onto 8th notes (~150-260 BPM).
    if best_meter == (6, 8) and not override_bpm and quarter_bpm > 155.0:
        quarter_bpm = quarter_bpm / 2.0

    # Ensure duration check avoids zero-length tracks.
    if duration <= 0.1:
        best_meter = (4, 4)
    return round(quarter_bpm, 2), best_meter[0], best_meter[1], beat_times


def _build_bar_grid(
    beat_times: np.ndarray,
    low_onset_env: np.ndarray,
    onset_env: np.ndarray,
    sr: int,
    hop_length: int,
    bpm: float,
    time_sig_num: int,
    time_sig_denom: int,
    duration_sec: float,
    downbeats_hint: Optional[np.ndarray] = None,
) -> tuple[float, list[float], list[float], list[float]]:
    """Estimate downbeat phase offset, beat grid, downbeat timestamps, and bar boundaries."""
    bar_dur_sec = float(time_sig_num) * (4.0 / float(time_sig_denom)) * (60.0 / max(bpm, 20.0))
    beat_dur_sec = 60.0 / max(bpm, 20.0) if time_sig_denom == 4 else (bar_dur_sec / max(1, time_sig_num))
    if time_sig_num == 6 and time_sig_denom == 8:
        # 2 dotted-quarter beats per bar for downbeat display clarity
        beat_dur_sec = bar_dur_sec / 2.0

    frame_rate = float(sr) / float(hop_length)
    env_len = min(low_onset_env.size, onset_env.size)
    combined = 0.65 * low_onset_env[:env_len] + 0.35 * onset_env[:env_len]

    if downbeats_hint is not None and downbeats_hint.size >= 1:
        beat1_offset = float(downbeats_hint[0])
        if beat1_offset > bar_dur_sec:
            beat1_offset = beat1_offset % bar_dur_sec
    elif env_len > 0 and bar_dur_sec > 0.2:
        # Grid search downbeat phase in 20 ms steps within the first bar.
        n_steps = max(1, min(120, int(round(bar_dur_sec / 0.02))))
        phases = np.linspace(0.0, min(bar_dur_sec, max(0.0, duration_sec - 0.1)), n_steps, endpoint=False)
        best_phase = 0.0
        best_score = -1.0
        for ph in phases:
            t_bars = np.arange(ph, duration_sec, bar_dur_sec)
            if t_bars.size == 0:
                continue
            idxs = np.clip(np.round(t_bars * frame_rate).astype(int), 0, env_len - 1)
            # Small ±1 frame window accounts for attack jitter.
            score = 0.0
            for idx in idxs:
                lo = max(0, idx - 1)
                hi = min(env_len, idx + 2)
                score += float(np.max(combined[lo:hi]))
            score /= float(idxs.size)
            if score > best_score:
                best_score = score
                best_phase = float(ph)
        beat1_offset = best_phase
    elif beat_times.size > 0:
        beat1_offset = float(beat_times[0]) % max(bar_dur_sec, 0.5)
    else:
        beat1_offset = 0.0

    # Snap very small phase offsets (< 60ms) cleanly to 0.0.
    if beat1_offset < 0.06:
        beat1_offset = 0.0

    # Build monotonic bar boundaries covering the audio duration.
    bar_boundaries: list[float] = []
    t = beat1_offset
    while t < duration_sec - 0.05:
        bar_boundaries.append(round(t, 4))
        t += bar_dur_sec
    if not bar_boundaries:
        bar_boundaries = [0.0, round(max(duration_sec, bar_dur_sec), 4)]
    elif bar_boundaries[-1] < duration_sec:
        # Append final closing boundary if significant audio remains (>= 35% of bar).
        if duration_sec - bar_boundaries[-1] >= 0.35 * bar_dur_sec:
            bar_boundaries.append(round(duration_sec, 4))
        elif len(bar_boundaries) == 1:
            bar_boundaries.append(round(duration_sec, 4))
        else:
            bar_boundaries[-1] = round(duration_sec, 4)

    downbeats = bar_boundaries[:-1]
    beats_out: list[float] = []
    bt = beat1_offset
    while bt < duration_sec:
        beats_out.append(round(bt, 4))
        bt += beat_dur_sec

    return round(beat1_offset, 4), beats_out, downbeats, bar_boundaries


def analyze_tempo_meter_beats(
    wav_path: str | Path,
    override_bpm: Optional[float] = None,
    override_meter: Optional[tuple[int, int]] = None,
) -> dict[str, Any]:
    """Analyze tempo (BPM), time signature, downbeat phase, bar grid, and per-bar energy."""
    path = Path(wav_path)
    if not path.exists():
        raise FileNotFoundError(f"WAV file not found: {path}")

    y, sr = librosa.load(str(path), sr=22050, mono=True)
    duration_sec = float(y.size) / float(sr) if sr > 0 else 0.0
    hop_length = 512

    engine_used = "librosa_multimeter"
    downbeats_hint: Optional[np.ndarray] = None
    bt_result = None if (override_bpm and override_meter) else _try_beat_this(path)

    # Low-frequency onset envelope highlights kick/baya downbeats cleanly.
    stft_mag = np.abs(librosa.stft(y, n_fft=2048, hop_length=hop_length)) if y.size >= 2048 else np.zeros((1025, 1))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_mask = freqs <= 200.0
    onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop_length) if y.size >= hop_length * 2 else np.zeros(1)
    low_spec = stft_mag[low_mask, :]
    low_onset_env = librosa.onset.onset_strength(S=librosa.amplitude_to_db(low_spec + 1e-6), sr=sr, hop_length=hop_length) if low_spec.shape[1] >= 2 else np.zeros_like(onset_env)

    if bt_result is not None:
        bt_beats, bt_downbeats = bt_result
        engine_used = "beat_this"
        downbeats_hint = bt_downbeats if bt_downbeats.size > 0 else None
        if override_bpm and override_bpm > 0:
            bpm = round(float(override_bpm), 2)
        else:
            diffs = np.diff(bt_beats)
            med = float(np.median(diffs[diffs > 0.15])) if diffs.size else 0.5
            bpm = round(60.0 / max(med, 0.15), 2)
        if override_meter is not None:
            ts_num, ts_denom = int(override_meter[0]), int(override_meter[1])
        elif bt_downbeats.size >= 2:
            # Infer meter from median beats between downbeats.
            counts = []
            for d0, d1 in zip(bt_downbeats[:-1], bt_downbeats[1:]):
                c = int(np.sum((bt_beats >= d0 - 0.05) & (bt_beats < d1 - 0.05)))
                if c > 0:
                    counts.append(c)
            med_c = int(round(float(np.median(counts)))) if counts else 4
            meter_map = {3: (3, 4), 4: (4, 4), 5: (5, 4), 6: (6, 8), 7: (7, 8), 2: (6, 8)}
            ts_num, ts_denom = meter_map.get(med_c, (4, 4))
        else:
            _, ts_num, ts_denom, _ = _estimate_meter_and_bpm(y, sr, onset_env, low_onset_env, hop_length, bpm, None)
        beat_times = bt_beats
    else:
        bpm, ts_num, ts_denom, beat_times = _estimate_meter_and_bpm(
            y, sr, onset_env, low_onset_env, hop_length, override_bpm, override_meter
        )

    beat1_offset_sec, beats_out, downbeats_out, bar_boundaries = _build_bar_grid(
        beat_times=beat_times,
        low_onset_env=low_onset_env,
        onset_env=onset_env,
        sr=sr,
        hop_length=hop_length,
        bpm=bpm,
        time_sig_num=ts_num,
        time_sig_denom=ts_denom,
        duration_sec=duration_sec,
        downbeats_hint=downbeats_hint,
    )

    total_bars = max(1, len(bar_boundaries) - 1)
    bar_rms: list[float] = []
    for i in range(total_bars):
        s0 = max(0, int(round(bar_boundaries[i] * sr)))
        s1 = min(y.size, int(round(bar_boundaries[i + 1] * sr)))
        if s1 > s0:
            rms = float(np.sqrt(np.mean(y[s0:s1] ** 2)))
        else:
            rms = 0.0
        bar_rms.append(rms)
    max_rms = max(bar_rms) if bar_rms else 0.0
    energy_per_bar = [round(r / max_rms, 4) if max_rms > 1e-6 else 0.0 for r in bar_rms]

    return {
        "bpm": round(float(bpm), 2),
        "time_sig_num": int(ts_num),
        "time_sig_denom": int(ts_denom),
        "beat_times_sec": beats_out,
        "downbeat_times_sec": downbeats_out,
        "bar_boundaries_sec": bar_boundaries,
        "beat1_offset_sec": beat1_offset_sec,
        "duration_sec": round(duration_sec, 4),
        "total_bars": total_bars,
        "energy_per_bar": energy_per_bar,
        "engine_used": engine_used,
    }


def _estimate_key_krumhansl(chroma_mean: np.ndarray) -> tuple[int, int, str]:
    """Return `(key_sig_sf, key_sig_mi, key_label)` via Krumhansl-Schmuckler correlation."""
    if float(np.sum(chroma_mean)) < 1e-8:
        return 0, 0, "C Major"

    best_corr = -2.0
    best_root = 0
    best_mi = 0
    for root in range(12):
        maj_prof = np.roll(_KS_MAJOR, root)
        min_prof = np.roll(_KS_MINOR, root)
        c_maj = float(np.corrcoef(chroma_mean, maj_prof)[0, 1])
        c_min = float(np.corrcoef(chroma_mean, min_prof)[0, 1])
        if math.isfinite(c_maj) and c_maj > best_corr:
            best_corr = c_maj
            best_root = root
            best_mi = 0
        if math.isfinite(c_min) and c_min > best_corr:
            best_corr = c_min
            best_root = root
            best_mi = 1

    if best_mi == 0:
        sf = _MAJOR_PC_TO_SF.get(best_root, 0)
        label = f"{NOTE_NAMES[best_root]} Major"
    else:
        sf = _MINOR_PC_TO_SF.get(best_root, 0)
        label = f"{NOTE_NAMES[best_root]} Minor"
    return int(sf), int(best_mi), label


def _viterbi_smooth_chords(emission_scores: np.ndarray) -> tuple[list[int], list[float]]:
    """Lightweight Viterbi smoother across bars favoring harmonic continuity."""
    n_bars, n_states = emission_scores.shape
    if n_bars == 0:
        return [], []
    if n_bars == 1:
        idx = int(np.argmax(emission_scores[0]))
        return [idx], [float(emission_scores[0, idx])]

    # Log-like scaled scores.
    stay_bonus = 0.08
    roots = np.array([m[0] for m in _CHORD_META], dtype=np.int32)
    same_root_bonus = 0.03

    dp = np.zeros((n_bars, n_states), dtype=np.float64)
    back = np.zeros((n_bars, n_states), dtype=np.int32)
    dp[0] = emission_scores[0]

    for t in range(1, n_bars):
        prev = dp[t - 1]
        best_global_idx = int(np.argmax(prev))
        best_global_val = float(prev[best_global_idx])

        # Default transition: from global best previous state.
        cand_vals = np.full(n_states, best_global_val, dtype=np.float64)
        cand_prev = np.full(n_states, best_global_idx, dtype=np.int32)

        # Staying on exact same chord earns stay_bonus.
        stay_vals = prev + stay_bonus
        stay_better = stay_vals > cand_vals
        cand_vals = np.where(stay_better, stay_vals, cand_vals)
        cand_prev = np.where(stay_better, np.arange(n_states, dtype=np.int32), cand_prev)

        # Same root change earns small bonus.
        for r in range(12):
            mask = roots == r
            sub_prev = prev[mask]
            sub_idx_local = int(np.argmax(sub_prev))
            sub_val = float(sub_prev[sub_idx_local]) + same_root_bonus
            if sub_val > best_global_val:
                global_src = int(np.flatnonzero(mask)[sub_idx_local])
                better = mask & (sub_val > cand_vals)
                cand_vals = np.where(better, sub_val, cand_vals)
                cand_prev = np.where(better, global_src, cand_prev)

        dp[t] = emission_scores[t] + cand_vals
        back[t] = cand_prev

    path = [0] * n_bars
    path[-1] = int(np.argmax(dp[-1]))
    for t in range(n_bars - 2, -1, -1):
        path[t] = int(back[t + 1, path[t + 1]])

    confs = [float(emission_scores[t, path[t]]) for t in range(n_bars)]
    return path, confs


def detect_chords_and_key(
    wav_path: str | Path,
    bar_boundaries_sec: list[float],
    bpm: float,
) -> dict[str, Any]:
    """Detect per-bar chords against all 35 Yamaha chord templates + Krumhansl-Schmuckler key."""
    path = Path(wav_path)
    if not path.exists():
        raise FileNotFoundError(f"WAV file not found: {path}")

    y, sr = librosa.load(str(path), sr=22050, mono=True)
    hop_length = 512
    duration_sec = float(y.size) / float(sr) if sr > 0 else 0.0

    # Use harmonic component so drums do not pollute chroma matching.
    try:
        y_harm = librosa.effects.harmonic(y) if y.size >= 4096 else y
    except Exception:
        y_harm = y

    try:
        chroma = librosa.feature.chroma_cqt(y=y_harm, sr=sr, hop_length=hop_length)
    except Exception:
        chroma = librosa.feature.chroma_stft(y=y_harm, sr=sr, hop_length=hop_length)

    # Low-register bass chroma (C1..B2) anchors chord root/bass accurately.
    try:
        bass_chroma = librosa.feature.chroma_cqt(
            y=y_harm,
            sr=sr,
            hop_length=hop_length,
            fmin=librosa.note_to_hz("C1"),
            n_octaves=2,
        )
    except Exception:
        bass_chroma = chroma

    if not bar_boundaries_sec or len(bar_boundaries_sec) < 2:
        bar_dur = 4.0 * (60.0 / max(bpm, 20.0))
        bar_boundaries = [0.0, round(max(duration_sec, bar_dur), 4)]
    else:
        bar_boundaries = list(bar_boundaries_sec)

    n_bars = len(bar_boundaries) - 1
    n_frames = chroma.shape[1]
    frame_rate = float(sr) / float(hop_length)

    bar_scores = np.zeros((n_bars, _CHORD_TEMPLATES.shape[0]), dtype=np.float64)
    bass_notes: list[Optional[int]] = []
    raw_cosines: list[np.ndarray] = []

    meta_roots = np.array([m[0] for m in _CHORD_META], dtype=np.int32)

    for b in range(n_bars):
        t0, t1 = float(bar_boundaries[b]), float(bar_boundaries[b + 1])
        f0 = max(0, min(n_frames - 1, int(round(t0 * frame_rate))))
        f1 = max(f0 + 1, min(n_frames, int(round(t1 * frame_rate))))
        vec = np.mean(chroma[:, f0:f1], axis=1)
        b_vec = np.mean(bass_chroma[:, f0:f1], axis=1) if bass_chroma.shape[1] > f0 else vec
        v_norm = float(np.linalg.norm(vec))
        if v_norm < 1e-6:
            bass_notes.append(None)
            raw_cosines.append(np.zeros(_CHORD_TEMPLATES.shape[0], dtype=np.float64))
            continue

        unit = vec / v_norm
        cos_sim = _CHORD_TEMPLATES @ unit  # shape (408,)
        raw_cosines.append(cos_sim)

        # Gentle bass-root boost when low register clearly emphasizes a pitch class.
        b_norm = float(np.linalg.norm(b_vec))
        if b_norm > 1e-6:
            b_unit = b_vec / b_norm
            bass_pc = int(np.argmax(b_unit))
            bass_notes.append(bass_pc)
            bass_bonus = np.where(meta_roots == bass_pc, 0.08 * float(b_unit[bass_pc]), 0.0)
        else:
            bass_notes.append(None)
            bass_bonus = 0.0

        bar_scores[b] = (cos_sim * _CHORD_PRIORS) + bass_bonus

    chosen_idxs, _ = _viterbi_smooth_chords(bar_scores)

    chords_per_bar: list[dict[str, Any]] = []
    chord_counts: dict[str, int] = {}

    for b in range(n_bars):
        idx = chosen_idxs[b]
        root, ct, ct_id = _CHORD_META[idx]
        conf = float(np.clip(raw_cosines[b][idx], 0.0, 1.0))
        if float(np.max(raw_cosines[b])) < 1e-5:
            root, ct, ct_id = 0, "cancel", CHORD_TYPE_TO_INDEX["cancel"]
            conf = 0.0
        label = _chord_label(root, ct)
        if ct != "cancel":
            chord_counts[label] = chord_counts.get(label, 0) + 1
        chords_per_bar.append({
            "bar": b,
            "start_sec": round(float(bar_boundaries[b]), 4),
            "end_sec": round(float(bar_boundaries[b + 1]), 4),
            "root": int(root),
            "root_name": NOTE_NAMES[root % 12],
            "chord_type": ct,
            "chord_type_id": int(ct_id),
            "label": label,
            "confidence": round(conf, 4),
            "bass_note": bass_notes[b],
        })

    if chord_counts:
        dom_label = max(chord_counts, key=lambda k: chord_counts[k])
        dominant_chord = next(c for c in chords_per_bar if c["label"] == dom_label)
    else:
        dominant_chord = {
            "bar": 0,
            "start_sec": 0.0,
            "end_sec": round(duration_sec, 4),
            "root": 0,
            "root_name": "C",
            "chord_type": "Maj",
            "chord_type_id": 0,
            "label": "C",
            "confidence": 0.0,
            "bass_note": 0,
        }

    overall_chroma = np.mean(chroma, axis=1) if chroma.shape[1] > 0 else np.zeros(12)
    key_sf, key_mi, key_label = _estimate_key_krumhansl(overall_chroma)

    return {
        "chords_per_bar": chords_per_bar,
        "dominant_chord": dominant_chord,
        "key_sig_sf": key_sf,
        "key_sig_mi": key_mi,
        "key_label": key_label,
    }


def _infer_register_range(notes: list[dict[str, Any]], role: Optional[str] = None) -> tuple[int, int]:
    """Return smart MIDI pitch clamp bounds for Yamaha style roles."""
    if role:
        r = role.lower()
        if "bass" in r:
            return (28, 55)
        if "phrase" in r or "lead" in r or "melody" in r:
            return (55, 88)
        if "chord" in r or "pad" in r or "guitar" in r or "piano" in r:
            return (48, 76)

    channels = {int(n.get("channel", -1)) for n in notes if n.get("channel") is not None}
    if channels == {10}:
        return (28, 55)
    if channels and channels.issubset({11, 12, 13}):
        return (48, 76)
    if channels and channels.issubset({14, 15}):
        return (55, 88)

    pitches = [int(n["pitch"]) for n in notes if "pitch" in n]
    if pitches:
        med = float(np.median(pitches))
        if med < 46:
            return (28, 55)
        if med > 70:
            return (55, 88)
    return (48, 76)


def normalize_notes_to_c(
    notes: list[dict[str, Any]],
    source_root: int,
    source_type: str = "Maj",
    target_mode: str = "Maj",
    role: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Transpose non-drum notes from `source_root` to C (0) with octave-smart clamping.

    Preserves drum notes on MIDI channels 8/9 (0-based, i.e., Yamaha Ch 9/10) untouched.
    """
    if not notes:
        return []

    shift = -int(source_root % 12)
    # Choose shortest signed transposition to minimize large octave jumps before folding.
    if shift < -6:
        shift += 12

    src_is_minor = source_type.lower().startswith(("min", "m7b5", "dim"))
    tgt_is_major = target_mode.lower().startswith("maj")
    lo, hi = _infer_register_range(notes, role=role)

    out: list[dict[str, Any]] = []
    for n in notes:
        copied = dict(n)
        ch = copied.get("channel")
        if ch in (8, 9) or copied.get("is_drum"):
            out.append(copied)
            continue

        pitch = int(copied["pitch"]) + shift
        rel_pc = pitch % 12
        # When converting a minor source chord into a major C template, raise b3 -> 3.
        if src_is_minor and tgt_is_major and rel_pc == 3:
            pitch += 1

        # Octave-smart folding into role register.
        while pitch < lo:
            pitch += 12
        while pitch > hi:
            pitch -= 12
        # Safety clamp if range narrower than 12 (should not happen for style ranges).
        pitch = max(lo, min(hi, pitch))
        copied["pitch"] = int(pitch)
        out.append(copied)

    return out


__all__ = [
    "CANDIDATE_METERS",
    "YAMAHA_CHORD_INTERVALS",
    "YAMAHA_CHORD_PRIORS",
    "analyze_tempo_meter_beats",
    "detect_chords_and_key",
    "normalize_notes_to_c",
]
