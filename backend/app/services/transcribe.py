"""MIDI transcription, quantization/swing, and mix CC extraction.

- Melodic stems: Spotify `basic-pitch` ONNX (`nmp.onnx`) via `onnxruntime` directly
  (ZERO TensorFlow / pretty_midi dependency), with clean `librosa` pyin/CQT fallback.
- Drum stems: Peak-energy velocity transcription across the 5 drum sub-stems
  (kick/snare/hihat open+closed/toms L+M+H/cymbals+perc) OR verified `IndianKit` strokes.
- Quantize & swing: 1/8, 1/16, 1/32, 1/8T, 1/16T grids with strength, swing, section clamping,
  and same-pitch overlap deduplication (zero stuck notes!).
"""

from __future__ import annotations

import importlib.util
import logging
import math
from pathlib import Path
from typing import Any, Optional

import librosa
import numpy as np
from scipy import signal

from app.models.schemas import DEFAULT_PPQ, ticks_per_bar

logger = logging.getLogger(__name__)

# Basic Pitch ICASSP 2022 constants (zero TF import required).
_BP_SR = 22050
_BP_N_SAMPLES = 43844
_BP_FFT_HOP = 256
_BP_FPS = _BP_SR / _BP_FFT_HOP
_BP_OVERLAP_FRAMES = 30
_BP_MIN_MIDI = 21  # A0

_ONNX_SESSION: Any = None
_ONNX_PATH_CACHE: Optional[Path] = None
_ONNX_LOAD_FAILED = False

_GRID_DIVISORS: dict[str, float] = {
    "1/8": 2.0,
    "1/16": 4.0,
    "1/32": 8.0,
    "1/8T": 3.0,
    "1/16T": 6.0,
}

# Standard GM / Yamaha StandardKit MIDI notes.
_KICK_NOTE = 36
_SNARE_NOTE = 38
_HH_CLOSED_NOTE = 42
_HH_OPEN_NOTE = 46
_TOM_LOW_NOTE = 45
_TOM_MID_NOTE = 47
_TOM_HIGH_NOTE = 48
_CRASH_NOTE = 49
_RIDE_NOTE = 51
_TAMB_NOTE = 54


def find_basic_pitch_onnx_path() -> Optional[Path]:
    """Locate `nmp.onnx` inside the installed `basic_pitch` package without importing TF."""
    global _ONNX_PATH_CACHE
    if _ONNX_PATH_CACHE is not None and _ONNX_PATH_CACHE.exists():
        return _ONNX_PATH_CACHE

    spec = importlib.util.find_spec("basic_pitch")
    if spec is None or not spec.submodule_search_locations:
        return None
    for loc in spec.submodule_search_locations:
        candidate = Path(loc) / "saved_models" / "icassp_2022" / "nmp.onnx"
        if candidate.exists():
            _ONNX_PATH_CACHE = candidate
            return candidate
    return None


def _get_onnx_session() -> Optional[Any]:
    """Lazily initialize singleton `onnxruntime.InferenceSession` for `nmp.onnx`."""
    global _ONNX_SESSION, _ONNX_LOAD_FAILED
    if _ONNX_SESSION is not None:
        return _ONNX_SESSION
    if _ONNX_LOAD_FAILED:
        return None

    model_path = find_basic_pitch_onnx_path()
    if model_path is None:
        _ONNX_LOAD_FAILED = True
        return None

    try:
        import onnxruntime as ort

        _ONNX_SESSION = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
        return _ONNX_SESSION
    except Exception as exc:
        logger.warning("Failed to load basic-pitch ONNX model (%s); using librosa fallback.", exc)
        _ONNX_LOAD_FAILED = True
        return None


def _run_basic_pitch_onnx(audio_22k: np.ndarray) -> dict[str, np.ndarray]:
    """Run windowed overlap-add inference on `nmp.onnx` returning `note`, `onset`, `contour`."""
    sess = _get_onnx_session()
    if sess is None:
        raise RuntimeError("basic-pitch ONNX session is not available.")

    audio = np.asarray(audio_22k, dtype=np.float32)
    orig_len = audio.size
    if orig_len == 0:
        return {
            "note": np.zeros((0, 88), dtype=np.float32),
            "onset": np.zeros((0, 88), dtype=np.float32),
            "contour": np.zeros((0, 264), dtype=np.float32),
        }

    overlap_len = _BP_OVERLAP_FRAMES * _BP_FFT_HOP
    hop_size = _BP_N_SAMPLES - overlap_len
    n_olap_half = _BP_OVERLAP_FRAMES // 2

    # Front-pad half overlap and end-pad to integer windows.
    front_pad = overlap_len // 2
    padded = np.concatenate([np.zeros(front_pad, dtype=np.float32), audio])
    n_windows = max(1, int(math.ceil(max(0, padded.size - _BP_N_SAMPLES) / hop_size)) + 1)
    total_len = (n_windows - 1) * hop_size + _BP_N_SAMPLES
    if padded.size < total_len:
        padded = np.concatenate([padded, np.zeros(total_len - padded.size, dtype=np.float32)])

    windows = np.empty((n_windows, _BP_N_SAMPLES, 1), dtype=np.float32)
    for i in range(n_windows):
        start = i * hop_size
        windows[i, :, 0] = padded[start : start + _BP_N_SAMPLES]

    # Run in modest CPU batches to keep memory low on long tracks.
    note_chunks: list[np.ndarray] = []
    onset_chunks: list[np.ndarray] = []
    contour_chunks: list[np.ndarray] = []
    batch_size = 4
    for b0 in range(0, n_windows, batch_size):
        batch = windows[b0 : b0 + batch_size]
        note_out, onset_out, contour_out = sess.run(
            [
                "StatefulPartitionedCall:1",
                "StatefulPartitionedCall:2",
                "StatefulPartitionedCall:0",
            ],
            {"serving_default_input_2:0": batch},
        )
        note_chunks.append(note_out)
        onset_chunks.append(onset_out)
        contour_chunks.append(contour_out)

    n_orig_frames = int(math.floor(orig_len * (_BP_FPS / _BP_SR)))

    def _unwrap(chunks: list[np.ndarray]) -> np.ndarray:
        arr = np.concatenate(chunks, axis=0)
        if n_olap_half > 0 and arr.shape[1] > 2 * n_olap_half:
            arr = arr[:, n_olap_half:-n_olap_half, :]
        flat = arr.reshape(arr.shape[0] * arr.shape[1], arr.shape[2])
        return flat[:n_orig_frames, :]

    return {
        "note": _unwrap(note_chunks),
        "onset": _unwrap(onset_chunks),
        "contour": _unwrap(contour_chunks),
    }


def _time_to_tick(t_sec: float, bar_boundaries_sec: list[float], tpb: int) -> int:
    """Piecewise-linearly map seconds -> MIDI tick using detected bar boundaries."""
    if not bar_boundaries_sec or len(bar_boundaries_sec) < 2:
        # Fallback 120 BPM 4/4
        return max(0, int(round(t_sec * (tpb / 2.0))))

    b = bar_boundaries_sec
    if t_sec <= b[0]:
        return 0
    for i in range(len(b) - 1):
        t0, t1 = float(b[i]), float(b[i + 1])
        if t_sec <= t1 or i == len(b) - 2:
            dur = max(1e-4, t1 - t0)
            frac = (t_sec - t0) / dur
            return max(0, int(round((i + frac) * tpb)))
    return max(0, (len(b) - 1) * tpb)


def _decode_basic_pitch_notes(
    outputs: dict[str, np.ndarray],
    onset_thresh: float = 0.45,
    frame_thresh: float = 0.28,
    min_note_frames: int = 5,
    monophonic: bool = False,
) -> list[tuple[float, float, int, int, int]]:
    """Decode `(note, onset, contour)` into `(start_sec, end_sec, midi_pitch, velocity, bend)`."""
    note_mat = outputs["note"]
    onset_mat = outputs["onset"]
    contour_mat = outputs["contour"]
    n_frames = note_mat.shape[0]
    if n_frames < 2:
        return []

    raw_notes: list[tuple[int, int, int, float, int]] = []  # (start_f, end_f, pitch, energy, bend)

    for key_idx in range(88):
        midi_pitch = _BP_MIN_MIDI + key_idx
        onset_col = onset_mat[:, key_idx]
        frame_col = note_mat[:, key_idx]

        # Local peaks in onset probabilities.
        peaks, _ = signal.find_peaks(onset_col, height=onset_thresh, distance=4)
        # Also catch strong sustained entries lacking a sharp onset peak.
        candidate_starts = sorted(set(int(p) for p in peaks))
        if not candidate_starts and float(np.max(frame_col)) >= max(0.55, frame_thresh + 0.2):
            above = np.flatnonzero(frame_col >= frame_thresh)
            if above.size > 0:
                candidate_starts = [int(above[0])]

        for s_f in candidate_starts:
            e_f = s_f + 1
            while e_f < n_frames and frame_col[e_f] >= frame_thresh:
                # Split if a new distinct onset occurs for the same pitch.
                if e_f > s_f + 4 and onset_col[e_f] >= onset_thresh and onset_col[e_f] >= onset_col[e_f - 1] and onset_col[e_f] >= onset_col[min(n_frames - 1, e_f + 1)]:
                    break
                e_f += 1
            if e_f - s_f < min_note_frames:
                continue

            seg_prob = float(np.mean(frame_col[s_f:e_f]))
            peak_prob = float(np.max(onset_col[max(0, s_f - 1) : min(n_frames, s_f + 2)]))
            amp = 0.55 * seg_prob + 0.45 * peak_prob

            # Estimate subtle pitch bend from 3-bins-per-semitone contour around key center.
            bend_val = 0
            c_center = key_idx * 3 + 1
            if 1 <= c_center < contour_mat.shape[1] - 1:
                c_slice = contour_mat[s_f:e_f, c_center - 1 : c_center + 2]
                weights = np.mean(c_slice, axis=0)
                total_w = float(np.sum(weights))
                if total_w > 1e-4:
                    offset_bins = float((weights[2] - weights[0]) / total_w)  # [-1, 1] (~±1/3 semitone)
                    bend_val = int(round(offset_bins * 1365))  # ±1/3 semitone on ±2-semitone bend range

            raw_notes.append((s_f, e_f, midi_pitch, amp, bend_val))

    raw_notes.sort(key=lambda x: (x[0], -x[3]))

    if monophonic and raw_notes:
        # Keep highest-energy note across overlapping spans.
        mono_out: list[tuple[int, int, int, float, int]] = []
        for item in raw_notes:
            s_f, e_f, pitch, amp, bend_val = item
            if not mono_out:
                mono_out.append(item)
                continue
            ps, pe, pp, pa, pb = mono_out[-1]
            if s_f < pe:
                if amp > pa + 0.05:
                    if s_f > ps + min_note_frames:
                        mono_out[-1] = (ps, s_f, pp, pa, pb)
                        mono_out.append(item)
                    else:
                        mono_out[-1] = item
                else:
                    if e_f > pe + min_note_frames:
                        mono_out.append((pe, e_f, pitch, amp, bend_val))
            else:
                mono_out.append(item)
        raw_notes = mono_out

    results: list[tuple[float, float, int, int, int]] = []
    for s_f, e_f, pitch, amp, bend_val in raw_notes:
        vel = int(np.clip(round(42 + amp * 85), 35, 127))
        results.append((s_f / _BP_FPS, e_f / _BP_FPS, int(pitch), vel, int(bend_val)))
    return results


def _librosa_fallback_transcribe(
    audio_22k: np.ndarray,
    monophonic: bool = False,
) -> list[tuple[float, float, int, int, int]]:
    """Fallback pitch-onset tracker using `librosa.pyin` (mono) or `cqt` peaks (poly)."""
    if audio_22k.size < 1024:
        return []
    rms = float(np.sqrt(np.mean(audio_22k ** 2)))
    if rms < 1e-4:
        return []

    hop = 512
    results: list[tuple[float, float, int, int, int]] = []

    if monophonic:
        try:
            f0, voiced, probs = librosa.pyin(
                audio_22k,
                fmin=float(librosa.note_to_hz("E1")),
                fmax=float(librosa.note_to_hz("C6")),
                sr=_BP_SR,
                hop_length=hop,
            )
            midi_track = np.where(voiced & np.isfinite(f0), librosa.hz_to_midi(f0), -1.0)
            i = 0
            n = midi_track.size
            while i < n:
                if midi_track[i] < 0:
                    i += 1
                    continue
                pitch = int(round(midi_track[i]))
                j = i + 1
                while j < n and midi_track[j] >= 0 and abs(midi_track[j] - pitch) < 0.7:
                    j += 1
                if j - i >= 3:
                    t0 = float(i * hop / _BP_SR)
                    t1 = float(j * hop / _BP_SR)
                    seg = audio_22k[int(t0 * _BP_SR) : max(int(t0 * _BP_SR) + 1, int(t1 * _BP_SR))]
                    seg_rms = float(np.sqrt(np.mean(seg ** 2))) if seg.size else rms
                    vel = int(np.clip(round(45 + 75 * (seg_rms / max(rms * 1.8, 1e-5))), 35, 127))
                    results.append((t0, t1, int(np.clip(pitch, 21, 108)), vel, 0))
                i = j
            if results:
                return results
        except Exception as exc:
            logger.debug("pyin fallback failed (%s); using CQT peak tracker.", exc)

    # Polyphonic CQT onset-slice peak tracker.
    onset_env = librosa.onset.onset_strength(y=audio_22k, sr=_BP_SR, hop_length=hop)
    onset_frames = librosa.onset.onset_detect(
        onset_envelope=onset_env,
        sr=_BP_SR,
        hop_length=hop,
        wait=max(1, int(0.09 * _BP_SR / hop)),
    )
    if onset_frames.size == 0:
        onset_frames = np.array([0], dtype=int)

    cqt = np.abs(
        librosa.cqt(
            audio_22k,
            sr=_BP_SR,
            hop_length=hop,
            fmin=float(librosa.note_to_hz("C2")),
            n_bins=72,
            bins_per_octave=12,
        )
    )
    max_cqt = float(np.max(cqt)) + 1e-8
    n_cqt_frames = cqt.shape[1]

    for idx, f_start in enumerate(onset_frames):
        f_end = int(onset_frames[idx + 1]) if idx + 1 < onset_frames.size else n_cqt_frames
        f0 = max(0, min(n_cqt_frames - 1, int(f_start)))
        f1 = max(f0 + 1, min(n_cqt_frames, f_end))
        col = np.mean(cqt[:, f0:f1], axis=1)
        col_max = float(np.max(col))
        if col_max < 0.12 * max_cqt:
            continue
        if monophonic:
            top_bins = [int(np.argmax(col))]
        else:
            peaks, _ = signal.find_peaks(col, height=0.35 * col_max, distance=2)
            if peaks.size == 0:
                top_bins = [int(np.argmax(col))]
            else:
                order = np.argsort(col[peaks])[::-1][:4]
                top_bins = [int(peaks[k]) for k in order]

        t0 = float(f0 * hop / _BP_SR)
        t1 = float(max(t0 + 0.08, f1 * hop / _BP_SR))
        for b_idx in top_bins:
            midi_pitch = 36 + b_idx  # C2 = 36
            vel = int(np.clip(round(45 + 80 * (float(col[b_idx]) / max_cqt)), 35, 127))
            results.append((t0, t1, int(np.clip(midi_pitch, 21, 108)), vel, 0))

    return results


def transcribe_melodic_stem(
    wav_path: str | Path,
    bar_boundaries_sec: list[float],
    time_sig_num: int = 4,
    time_sig_denom: int = 4,
    ppq: int = DEFAULT_PPQ,
    monophonic: bool = False,
    use_onnx: bool = True,
) -> list[dict[str, Any]]:
    """Transcribe a melodic/bass/chord stem WAV into structured MIDI note dictionaries."""
    path = Path(wav_path)
    if not path.exists():
        raise FileNotFoundError(f"Stem WAV not found: {path}")

    audio, _ = librosa.load(str(path), sr=_BP_SR, mono=True)
    if audio.size < 512 or float(np.sqrt(np.mean(audio ** 2))) < 1e-4:
        return []

    decoded: list[tuple[float, float, int, int, int]] = []
    if use_onnx:
        try:
            outputs = _run_basic_pitch_onnx(audio)
            decoded = _decode_basic_pitch_notes(outputs, monophonic=monophonic)
        except Exception as exc:
            logger.warning("ONNX transcription failed for %s (%s); falling back to librosa.", path.name, exc)

    if not decoded:
        decoded = _librosa_fallback_transcribe(audio, monophonic=monophonic)

    tpb = ticks_per_bar(time_sig_num, time_sig_denom, ppq)
    notes: list[dict[str, Any]] = []
    for t0, t1, pitch, vel, bend in decoded:
        s_tick = _time_to_tick(t0, bar_boundaries_sec, tpb)
        e_tick = max(s_tick + max(1, ppq // 16), _time_to_tick(t1, bar_boundaries_sec, tpb))
        notes.append({
            "pitch": int(np.clip(pitch, 0, 127)),
            "start_tick": int(s_tick),
            "end_tick": int(e_tick),
            "velocity": int(np.clip(vel, 1, 127)),
            "bar": int(s_tick // tpb) if tpb > 0 else 0,
            "bend": int(bend),
        })

    notes.sort(key=lambda n: (n["start_tick"], n["pitch"]))
    return notes


def _detect_stem_onsets(wav_path: Path, wait_sec: float = 0.08, rel_thresh: float = 0.22) -> tuple[np.ndarray, int, list[tuple[float, float, int]]]:
    """Detect `(time_sec, rel_strength, sample_idx)` drum hits from a mono-mixed sub-stem."""
    y, sr = librosa.load(str(wav_path), sr=22050, mono=True)
    if y.size < 512:
        return y, sr, []
    stem_rms = float(np.sqrt(np.mean(y ** 2)))
    if stem_rms < 2e-4:
        return y, sr, []

    hop = 256
    env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop)
    max_env = float(np.max(env)) if env.size else 0.0
    if max_env < 1e-5:
        return y, sr, []

    wait = max(1, int(round(wait_sec * sr / hop)))
    frames = librosa.onset.onset_detect(
        onset_envelope=env,
        sr=sr,
        hop_length=hop,
        backtrack=False,
        wait=wait,
        delta=rel_thresh * max_env,
    )

    peak_amp = float(np.max(np.abs(y))) + 1e-8
    hits: list[tuple[float, float, int]] = []
    for fr in frames:
        t = float(librosa.frames_to_time(fr, sr=sr, hop_length=hop))
        s0 = max(0, int(round(t * sr)) - 64)
        s1 = min(y.size, s0 + int(0.05 * sr))
        local_peak = float(np.max(np.abs(y[s0:s1]))) if s1 > s0 else 0.0
        strength = float(np.clip(local_peak / peak_amp, 0.0, 1.0))
        if strength >= 0.12:
            hits.append((t, strength, s0))
    return y, sr, hits


def transcribe_drum_stem(
    stem_wavs: dict[str, str | Path],
    bar_boundaries_sec: list[float],
    time_sig_num: int = 4,
    time_sig_denom: int = 4,
    ppq: int = DEFAULT_PPQ,
    indian_mode: bool = False,
    indian_perc_events: Optional[list[dict[str, Any]]] = None,
) -> list[dict[str, Any]]:
    """Transcribe drum sub-stems into GM StandardKit or verified IndianKit MIDI notes."""
    tpb = ticks_per_bar(time_sig_num, time_sig_denom, ppq)
    dur_ticks = max(1, ppq // 8)
    notes: list[dict[str, Any]] = []

    if indian_mode:
        if indian_perc_events:
            for ev in indian_perc_events:
                t = float(ev.get("time_sec", 0.0))
                midi_note = int(ev.get("midi_note", 28))
                vel = int(np.clip(int(ev.get("velocity", 96)), 35, 127))
                s_tick = _time_to_tick(t, bar_boundaries_sec, tpb)
                notes.append({
                    "pitch": midi_note,
                    "start_tick": int(s_tick),
                    "end_tick": int(s_tick + dur_ticks),
                    "velocity": vel,
                    "bar": int(s_tick // tpb) if tpb > 0 else 0,
                    "bend": 0,
                })
            notes.sort(key=lambda n: (n["start_tick"], n["pitch"]))
            return notes

        # Fallback: derive verified IndianKit notes straight from drum sub-stems.
        indian_map = {
            "kick": 24,          # Baya ge
            "snare": 28,         # Tabla na
            "toms": 45,          # Dholak 1 Open
            "hihat": 69,         # Manjira Close
            "cymbals_perc": 68,  # Manjira Open
        }
        for name, pitch in indian_map.items():
            raw_p = stem_wavs.get(name)
            if not raw_p or not Path(raw_p).exists():
                continue
            _, _, hits = _detect_stem_onsets(Path(raw_p), wait_sec=0.09, rel_thresh=0.22)
            for t, strength, _ in hits:
                s_tick = _time_to_tick(t, bar_boundaries_sec, tpb)
                notes.append({
                    "pitch": pitch,
                    "start_tick": int(s_tick),
                    "end_tick": int(s_tick + dur_ticks),
                    "velocity": int(np.clip(round(45 + 80 * strength), 40, 127)),
                    "bar": int(s_tick // tpb) if tpb > 0 else 0,
                    "bend": 0,
                })
        notes.sort(key=lambda n: (n["start_tick"], n["pitch"]))
        return notes

    # Standard GM drum sub-stem transcription.
    for stem_name in ("kick", "snare", "hihat", "toms", "cymbals_perc"):
        raw_p = stem_wavs.get(stem_name)
        if not raw_p or not Path(raw_p).exists():
            continue
        y, sr, hits = _detect_stem_onsets(Path(raw_p), wait_sec=0.07, rel_thresh=0.22)
        for t, strength, s0 in hits:
            vel = int(np.clip(round(42 + 84 * strength), 40, 127))
            if stem_name == "kick":
                pitch = _KICK_NOTE
            elif stem_name == "snare":
                pitch = _SNARE_NOTE
            elif stem_name == "hihat":
                # Open vs closed hi-hat via sustain decay ratio (60-180ms vs 0-40ms).
                h1 = min(y.size, s0 + int(0.04 * sr))
                t0_tail = min(y.size, s0 + int(0.06 * sr))
                t1_tail = min(y.size, s0 + int(0.18 * sr))
                e_head = float(np.mean(y[s0:h1] ** 2)) if h1 > s0 else 1e-8
                e_tail = float(np.mean(y[t0_tail:t1_tail] ** 2)) if t1_tail > t0_tail else 0.0
                pitch = _HH_OPEN_NOTE if (e_tail / max(e_head, 1e-8)) > 0.35 else _HH_CLOSED_NOTE
            elif stem_name == "toms":
                seg = y[s0 : min(y.size, s0 + 2048)]
                if seg.size >= 256:
                    spec = np.abs(np.fft.rfft(seg))
                    freqs = np.fft.rfftfreq(seg.size, d=1.0 / sr)
                    cent = float(np.sum(freqs * spec) / (np.sum(spec) + 1e-8))
                else:
                    cent = 180.0
                if cent < 140.0:
                    pitch = _TOM_LOW_NOTE
                elif cent < 230.0:
                    pitch = _TOM_MID_NOTE
                else:
                    pitch = _TOM_HIGH_NOTE
            else:
                # cymbals_perc: distinguish crash (49), ride (51), tambourine (54).
                seg = y[s0 : min(y.size, s0 + int(0.20 * sr))]
                if seg.size >= 512:
                    spec = np.abs(np.fft.rfft(seg))
                    freqs = np.fft.rfftfreq(seg.size, d=1.0 / sr)
                    cent = float(np.sum(freqs * spec) / (np.sum(spec) + 1e-8))
                else:
                    cent = 3000.0
                if strength >= 0.78 and cent >= 3500.0:
                    pitch = _CRASH_NOTE
                elif cent >= 3800.0:
                    pitch = _RIDE_NOTE
                else:
                    pitch = _TAMB_NOTE

            s_tick = _time_to_tick(t, bar_boundaries_sec, tpb)
            notes.append({
                "pitch": pitch,
                "start_tick": int(s_tick),
                "end_tick": int(s_tick + dur_ticks),
                "velocity": vel,
                "bar": int(s_tick // tpb) if tpb > 0 else 0,
                "bend": 0,
            })

    notes.sort(key=lambda n: (n["start_tick"], n["pitch"]))
    return notes


def quantize_and_swing(
    notes: list[dict[str, Any]],
    ppq: int = DEFAULT_PPQ,
    grid: str = "1/16",
    strength: float = 0.85,
    swing: float = 0.0,
    section_length_ticks: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Quantize notes to a grid with optional swing, clamp inside section, and prevent overlaps."""
    if not notes:
        return []
    if grid not in _GRID_DIVISORS:
        raise ValueError(f"Unsupported grid {grid!r}; expected one of {tuple(_GRID_DIVISORS.keys())}.")

    grid_ticks = max(1, int(round(float(ppq) / _GRID_DIVISORS[grid])))
    q_strength = float(np.clip(strength, 0.0, 1.0))
    sw = float(np.clip(swing, 0.0, 1.0))
    max_tick = int(section_length_ticks - 1) if section_length_ticks is not None else None

    quantized: list[dict[str, Any]] = []
    for raw in notes:
        n = dict(raw)
        orig_start = int(n["start_tick"])
        orig_end = int(n.get("end_tick", orig_start + grid_ticks))
        dur = max(1, orig_end - orig_start)

        slot_idx = int(round(orig_start / grid_ticks))
        target = slot_idx * grid_ticks
        # Odd subdivisions receive swing delay up to 1/3 grid (classic triplet shuffle).
        if sw > 0.0 and (slot_idx % 2 == 1):
            target += int(round(grid_ticks * 0.33 * sw))

        new_start = int(round(orig_start + q_strength * (target - orig_start)))
        new_start = max(0, new_start)

        if max_tick is not None:
            if max_tick <= 0:
                continue
            new_start = min(new_start, max_tick - 1)
            new_end = min(max_tick, new_start + dur)
            if new_end <= new_start:
                new_end = min(max_tick, new_start + 1)
        else:
            new_end = new_start + dur

        n["start_tick"] = new_start
        n["end_tick"] = new_end
        n["pitch"] = int(np.clip(int(n["pitch"]), 0, 127))
        n["velocity"] = int(np.clip(int(n.get("velocity", 96)), 1, 127))
        quantized.append(n)

    # Deduplicate overlapping same-pitch notes (zero stuck notes!).
    by_pitch: dict[int, list[dict[str, Any]]] = {}
    for n in quantized:
        by_pitch.setdefault(n["pitch"], []).append(n)

    clean: list[dict[str, Any]] = []
    for pitch, items in by_pitch.items():
        items.sort(key=lambda x: (x["start_tick"], -x["velocity"]))
        deduped: list[dict[str, Any]] = []
        for cur in items:
            if not deduped:
                deduped.append(cur)
                continue
            prev = deduped[-1]
            if cur["start_tick"] == prev["start_tick"]:
                # Keep the louder hit at identical tick.
                if cur["velocity"] > prev["velocity"]:
                    deduped[-1] = cur
                continue
            if prev["end_tick"] >= cur["start_tick"]:
                trimmed = cur["start_tick"] - 1
                if trimmed > prev["start_tick"]:
                    prev["end_tick"] = trimmed
                else:
                    # Drop degenerate zero-length predecessor if swallowed by next onset.
                    deduped.pop()
            deduped.append(cur)
        clean.extend(deduped)

    clean.sort(key=lambda x: (x["start_tick"], x["pitch"]))
    return clean


def extract_mix_params(stem_info: dict[str, Any]) -> dict[str, int]:
    """Derive MIDI CC7/CC10/CC11/CC91/CC93/CC94 mix parameters from stem stats."""
    rms_db = float(stem_info.get("rms_db", -20.0))
    peak_db = float(stem_info.get("peak_db", rms_db + 8.0))
    pan_est = float(stem_info.get("pan_estimate", 0.0))
    role = str(stem_info.get("name") or stem_info.get("role") or "").lower()

    # Map RMS dB [-45..-6] -> CC7 volume [38..122].
    norm_rms = (np.clip(rms_db, -45.0, -6.0) + 45.0) / 39.0
    volume = int(round(38 + norm_rms * 84))

    # Map pan_estimate [-1..+1] -> CC10 [0..127] (0.0 -> 64).
    pan = int(np.clip(round(64 + pan_est * 56), 0, 127))

    # Expression CC11 reflects healthy headroom / crest factor.
    crest = max(0.0, peak_db - rms_db)
    expression = int(np.clip(round(127 - min(12.0, crest * 0.4)), 112, 127))

    # Role-aware reverb & chorus sends.
    reverb = 32
    chorus = 0
    variation = 0
    if any(k in role for k in ("kick", "bass")):
        reverb, chorus = 8, 0
    elif any(k in role for k in ("snare", "toms")):
        reverb, chorus = 36, 0
    elif any(k in role for k in ("hihat", "cymbal", "perc")):
        reverb, chorus = 28, 8
    elif any(k in role for k in ("guitar",)):
        reverb, chorus = 40, 18
    elif any(k in role for k in ("piano", "pad", "chord", "other")):
        reverb, chorus = 54, 24

    return {
        "volume": int(np.clip(volume, 0, 127)),
        "pan": int(np.clip(pan, 0, 127)),
        "expression": int(np.clip(expression, 0, 127)),
        "reverb": int(np.clip(reverb, 0, 127)),
        "chorus": int(np.clip(chorus, 0, 127)),
        "variation": int(np.clip(variation, 0, 127)),
    }


__all__ = [
    "find_basic_pitch_onnx_path",
    "transcribe_melodic_stem",
    "transcribe_drum_stem",
    "quantize_and_swing",
    "extract_mix_params",
]
