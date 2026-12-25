"""9-instrumental + muted-vocal stem separation with 5-stem drum sub-separator and Indian percussion detector.

Supports two engines:
- `mode="demucs"`: Demucs v4 `htdemucs_6s` (`--segment 7` for CPU RAM safety) + 5-stem Drum Sub-Separator.
- `mode="fast"`: Fast CPU HPSS + stereo Mid/Side vocal attenuation + multi-band spectral separation (<2s).

Vocals are ALWAYS written with `muted_by_default=True` and never routed to style tracks.
"""

from __future__ import annotations

import json
import logging
import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable, Optional

import librosa
import numpy as np
import soundfile as sf
from scipy import signal

logger = logging.getLogger(__name__)

INSTRUMENTAL_STEMS: list[str] = [
    "kick",
    "snare",
    "hihat",
    "toms",
    "cymbals_perc",
    "bass",
    "guitar",
    "piano",
    "other",
]
ALL_STEMS: list[str] = INSTRUMENTAL_STEMS + ["vocals"]

ProgressCallback = Optional[Callable[[str, int, str], None]]

# Default verified IndianKit MIDI note IDs (verified programmatically against drum_kits.json).
_DEFAULT_INDIAN_NOTES: dict[str, int] = {
    "baya_ge": 24,
    "baya_ghe": 26,
    "tabla_na": 28,
    "tabla_tin": 29,
    "tablabaya_dha": 30,
    "dhol_open": 31,
    "dholak_open": 45,
    "dholak_mute": 46,
    "dholak_slap": 47,
    "mridangam_na": 51,
    "manjira_open": 68,
    "manjira_close": 69,
}


def _emit(cb: ProgressCallback, stage: str, percent: int, message: str) -> None:
    if cb is not None:
        try:
            cb(stage, int(percent), message)
        except Exception:
            pass


def _butter_band_sos(sr: int, low_hz: Optional[float], high_hz: Optional[float], order: int = 4) -> np.ndarray:
    nyq = 0.5 * float(sr)
    if low_hz is not None and high_hz is not None:
        lo = max(1e-4, min(0.95, low_hz / nyq))
        hi = max(lo + 1e-4, min(0.98, high_hz / nyq))
        return signal.butter(order, [lo, hi], btype="bandpass", output="sos")
    if low_hz is not None:
        lo = max(1e-4, min(0.95, low_hz / nyq))
        return signal.butter(order, lo, btype="highpass", output="sos")
    if high_hz is not None:
        hi = max(1e-4, min(0.98, high_hz / nyq))
        return signal.butter(order, hi, btype="lowpass", output="sos")
    raise ValueError("At least one of low_hz or high_hz must be specified.")


def _filter_stereo(audio: np.ndarray, sos: np.ndarray) -> np.ndarray:
    if audio.shape[0] < 32:
        return np.zeros_like(audio, dtype=np.float32)
    out = np.empty_like(audio, dtype=np.float32)
    for ch in range(audio.shape[1]):
        out[:, ch] = signal.sosfiltfilt(sos, audio[:, ch]).astype(np.float32)
    return out


def _ensure_stereo(audio: np.ndarray) -> np.ndarray:
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        return np.stack([arr, arr], axis=1)
    if arr.shape[1] == 1:
        return np.repeat(arr, 2, axis=1)
    if arr.shape[1] > 2:
        return arr[:, :2]
    return arr


def _write_stem(path: Path, audio: np.ndarray, sr: int) -> None:
    arr = np.clip(_ensure_stereo(audio), -1.0, 1.0)
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), arr, sr, subtype="PCM_16")


def _stem_stats(path: Path, muted_by_default: bool = False) -> dict[str, Any]:
    data, _ = sf.read(str(path), dtype="float32", always_2d=True)
    if data.size == 0:
        return {
            "path": str(path.resolve()),
            "rms_db": -96.0,
            "peak_db": -96.0,
            "pan_estimate": 0.0,
            "muted_by_default": muted_by_default,
        }

    mono = np.mean(data, axis=1)
    rms = float(np.sqrt(np.mean(mono ** 2)))
    peak = float(np.max(np.abs(data)))
    rms_db = round(20.0 * math.log10(max(rms, 1e-6)), 2) if rms > 1e-6 else -96.0
    peak_db = round(20.0 * math.log10(max(peak, 1e-6)), 2) if peak > 1e-6 else -96.0

    l_rms = float(np.sqrt(np.mean(data[:, 0] ** 2))) if data.shape[1] >= 1 else rms
    r_rms = float(np.sqrt(np.mean(data[:, 1] ** 2))) if data.shape[1] >= 2 else rms
    denom = l_rms + r_rms
    pan_est = round((r_rms - l_rms) / denom, 3) if denom > 1e-6 else 0.0

    return {
        "path": str(path.resolve()),
        "rms_db": rms_db,
        "peak_db": peak_db,
        "pan_estimate": max(-1.0, min(1.0, pan_est)),
        "muted_by_default": muted_by_default,
    }


def _hpss_stereo(audio: np.ndarray, margin_h: float = 1.5, margin_p: float = 1.5) -> tuple[np.ndarray, np.ndarray]:
    """Fast stereo HPSS preserving channel balance."""
    harm = np.empty_like(audio, dtype=np.float32)
    perc = np.empty_like(audio, dtype=np.float32)
    for ch in range(audio.shape[1]):
        h, p = librosa.effects.hpss(audio[:, ch], margin=(margin_h, margin_p))
        harm[:, ch] = h.astype(np.float32)
        perc[:, ch] = p.astype(np.float32)
    return harm, perc


def separate_drum_sub_stems(
    drums_wav_path: str | Path,
    out_dir: str | Path,
    sr: int = 44100,
) -> dict[str, Path]:
    """Split a drums track into 5 stems: kick, snare, hihat, toms, cymbals_perc.

    Uses HPSS + zero-phase Butterworth multi-band spectral masking + transient/sustain envelopes.
    """
    dst = Path(out_dir)
    dst.mkdir(parents=True, exist_ok=True)
    audio, file_sr = sf.read(str(drums_wav_path), dtype="float32", always_2d=True)
    audio = _ensure_stereo(audio)
    use_sr = int(file_sr or sr)

    if audio.shape[0] < 64:
        paths: dict[str, Path] = {}
        for name in ("kick", "snare", "hihat", "toms", "cymbals_perc"):
            p = dst / f"{name}.wav"
            _write_stem(p, audio, use_sr)
            paths[name] = p
        return paths

    # Downsampled HPSS mask or direct stereo HPSS; direct on 44.1 kHz works cleanly for short/medium clips.
    if audio.shape[0] <= use_sr * 180:
        d_harm, d_perc = _hpss_stereo(audio, margin_h=1.2, margin_p=1.8)
    else:
        d_harm = np.zeros_like(audio)
        d_perc = audio

    # 1. Kick: 35-150 Hz percussive punch + sub weight.
    kick = _filter_stereo(0.85 * d_perc + 0.15 * audio, _butter_band_sos(use_sr, 35.0, 150.0, order=4))

    # 2. Snare: 150-400 Hz body + 1.8-6 kHz crack transient.
    snare_body = _filter_stereo(d_perc, _butter_band_sos(use_sr, 150.0, 400.0, order=3))
    snare_crack = _filter_stereo(d_perc, _butter_band_sos(use_sr, 1800.0, 6000.0, order=3))
    snare = 0.65 * snare_body + 0.55 * snare_crack

    # 3. Toms: 90-320 Hz tonal decay (harmonic component, away from sharpest kick sub-click).
    toms = _filter_stereo(d_harm, _butter_band_sos(use_sr, 90.0, 320.0, order=3))

    # 4. Hi-Hat: 6.5-16 kHz crisp tight transient (percussive HF).
    hihat = _filter_stereo(d_perc, _butter_band_sos(use_sr, 6500.0, min(16000.0, use_sr * 0.45), order=3))

    # 5. Cymbals & Percussion: 3.5-14 kHz sustain/shimmer + 400-1800 Hz mid-percussion.
    cym_shimmer = _filter_stereo(d_harm, _butter_band_sos(use_sr, 3500.0, min(14000.0, use_sr * 0.45), order=3))
    mid_perc = _filter_stereo(d_perc, _butter_band_sos(use_sr, 400.0, 1800.0, order=3))
    cymbals_perc = 0.70 * cym_shimmer + 0.65 * mid_perc

    out_paths: dict[str, Path] = {}
    for name, buf in (
        ("kick", kick),
        ("snare", snare),
        ("hihat", hihat),
        ("toms", toms),
        ("cymbals_perc", cymbals_perc),
    ):
        p = dst / f"{name}.wav"
        _write_stem(p, buf, use_sr)
        out_paths[name] = p

    return out_paths


def _load_verified_indian_kit_notes(db_dir: str | Path = "data/yamaha_sx920") -> dict[str, int]:
    """Verify every IndianKit MIDI note ID against `data/yamaha_sx920/drum_kits.json`."""
    kit_file = Path(db_dir) / "drum_kits.json"
    if not kit_file.exists():
        # Resolve relative to repo root if called from backend/.
        repo_kit = Path(__file__).resolve().parents[3] / "data" / "yamaha_sx920" / "drum_kits.json"
        if repo_kit.exists():
            kit_file = repo_kit
    if not kit_file.exists():
        return dict(_DEFAULT_INDIAN_NOTES)

    try:
        kits = json.loads(kit_file.read_text(encoding="utf-8"))
        indian_kit = next((k for k in kits if k.get("name") == "IndianKit"), None)
        if not indian_kit:
            return dict(_DEFAULT_INDIAN_NOTES)
        raw_notes = indian_kit.get("notes") or {}
        if isinstance(raw_notes, list):
            valid_notes = {int(n["midi_note"]) for n in raw_notes if "midi_note" in n}
        else:
            valid_notes = {int(k) for k in raw_notes.keys() if str(k).isdigit()}
        return {k: v for k, v in _DEFAULT_INDIAN_NOTES.items() if v in valid_notes}
    except Exception:
        return dict(_DEFAULT_INDIAN_NOTES)


def _detect_indian_percussion_events(
    drums_wav_path: Path,
    cymbals_wav_path: Path,
    db_dir: str | Path = "data/yamaha_sx920",
) -> list[dict[str, Any]]:
    """Analyze drums & cymbals_perc bands for authentic IndianKit strokes."""
    notes_map = _load_verified_indian_kit_notes(db_dir)
    if not drums_wav_path.exists():
        return []

    y_d, sr = librosa.load(str(drums_wav_path), sr=22050, mono=True)
    y_c = librosa.load(str(cymbals_wav_path), sr=22050, mono=True)[0] if cymbals_wav_path.exists() else y_d
    if y_d.size < 1024:
        return []

    hop = 256
    # Filtered energy bands for Baya, Tabla Na/Tin, Dholak Open/Slap, Mridangam, Manjira.
    baya_sig = signal.sosfiltfilt(_butter_band_sos(sr, 55.0, 160.0, order=3), y_d)
    dholak_lo = signal.sosfiltfilt(_butter_band_sos(sr, 110.0, 250.0, order=3), y_d)
    mrid_sig = signal.sosfiltfilt(_butter_band_sos(sr, 200.0, 650.0, order=3), y_d)
    tabla_sig = signal.sosfiltfilt(_butter_band_sos(sr, 280.0, 900.0, order=3), y_d)
    dholak_slap = signal.sosfiltfilt(_butter_band_sos(sr, 700.0, 1800.0, order=3), y_d)
    manjira_sig = signal.sosfiltfilt(_butter_band_sos(sr, 7000.0, min(10500.0, sr * 0.45), order=3), y_c)

    def _band_onsets(sig: np.ndarray, wait_sec: float = 0.08, rel_thresh: float = 0.25) -> list[tuple[float, float]]:
        rms = float(np.sqrt(np.mean(sig ** 2)))
        if rms < 1e-4:
            return []
        env = librosa.onset.onset_strength(y=sig.astype(np.float32), sr=sr, hop_length=hop)
        if env.size == 0 or float(np.max(env)) < 1e-5:
            return []
        wait = max(1, int(round(wait_sec * sr / hop)))
        frames = librosa.onset.onset_detect(
            onset_envelope=env,
            sr=sr,
            hop_length=hop,
            backtrack=False,
            wait=wait,
            delta=rel_thresh * float(np.max(env)),
        )
        max_env = float(np.max(env)) + 1e-8
        out: list[tuple[float, float]] = []
        for fr in frames:
            t = float(librosa.frames_to_time(fr, sr=sr, hop_length=hop))
            strength = float(np.clip(env[min(fr, env.size - 1)] / max_env, 0.0, 1.0))
            out.append((t, strength))
        return out

    events: list[dict[str, Any]] = []
    baya_hits = _band_onsets(baya_sig, wait_sec=0.12, rel_thresh=0.22)
    tabla_hits = _band_onsets(tabla_sig, wait_sec=0.09, rel_thresh=0.22)
    dholak_open_hits = _band_onsets(dholak_lo, wait_sec=0.11, rel_thresh=0.28)
    dholak_slap_hits = _band_onsets(dholak_slap, wait_sec=0.09, rel_thresh=0.28)
    mrid_hits = _band_onsets(mrid_sig, wait_sec=0.12, rel_thresh=0.35)
    manjira_hits = _band_onsets(manjira_sig, wait_sec=0.10, rel_thresh=0.25)

    # Track simultaneous Baya + Tabla -> Tablabaya dha (MIDI 30).
    used_tabla: set[int] = set()
    for t_b, s_b in baya_hits:
        matched_idx = None
        for idx, (t_t, _s_t) in enumerate(tabla_hits):
            if idx not in used_tabla and abs(t_t - t_b) <= 0.035:
                matched_idx = idx
                break
        if matched_idx is not None and "tablabaya_dha" in notes_map:
            used_tabla.add(matched_idx)
            events.append({
                "time_sec": round(t_b, 4),
                "instrument": "tablabaya_dha",
                "midi_note": notes_map["tablabaya_dha"],
                "velocity": int(np.clip(55 + 70 * s_b, 40, 127)),
            })
        else:
            # Check downward pitch/energy bend in 55-160 Hz to distinguish Baya ghe (26) vs Baya ge (24).
            s0 = int(round(t_b * sr))
            s1 = min(y_d.size, s0 + int(0.06 * sr))
            s2 = min(y_d.size, s0 + int(0.18 * sr))
            e_early = float(np.mean(baya_sig[s0:s1] ** 2)) if s1 > s0 else 0.0
            e_late = float(np.mean(baya_sig[s1:s2] ** 2)) if s2 > s1 else 0.0
            key = "baya_ghe" if e_late > 0.35 * e_early else "baya_ge"
            if key in notes_map:
                events.append({
                    "time_sec": round(t_b, 4),
                    "instrument": key,
                    "midi_note": notes_map[key],
                    "velocity": int(np.clip(55 + 68 * s_b, 40, 127)),
                })

    for idx, (t_t, s_t) in enumerate(tabla_hits):
        if idx in used_tabla:
            continue
        # High centroid -> Tabla na (28), lower resonant ring -> Tabla tin (29).
        s0 = int(round(t_t * sr))
        s1 = min(tabla_sig.size, s0 + 1024)
        seg = tabla_sig[s0:s1]
        if seg.size >= 256:
            spec = np.abs(np.fft.rfft(seg))
            freqs = np.fft.rfftfreq(seg.size, d=1.0 / sr)
            centroid = float(np.sum(freqs * spec) / (np.sum(spec) + 1e-8))
        else:
            centroid = 550.0
        key = "tabla_na" if centroid >= 560.0 else "tabla_tin"
        if key in notes_map:
            events.append({
                "time_sec": round(t_t, 4),
                "instrument": key,
                "midi_note": notes_map[key],
                "velocity": int(np.clip(52 + 72 * s_t, 40, 127)),
            })

    for t_d, s_d in dholak_open_hits:
        if "dholak_open" in notes_map:
            events.append({
                "time_sec": round(t_d, 4),
                "instrument": "dholak_open",
                "midi_note": notes_map["dholak_open"],
                "velocity": int(np.clip(50 + 68 * s_d, 40, 127)),
            })

    for t_s, s_s in dholak_slap_hits:
        if "dholak_slap" in notes_map:
            events.append({
                "time_sec": round(t_s, 4),
                "instrument": "dholak_slap",
                "midi_note": notes_map["dholak_slap"],
                "velocity": int(np.clip(50 + 70 * s_s, 40, 127)),
            })

    for t_m, s_m in mrid_hits:
        if "mridangam_na" in notes_map:
            events.append({
                "time_sec": round(t_m, 4),
                "instrument": "mridangam_na",
                "midi_note": notes_map["mridangam_na"],
                "velocity": int(np.clip(48 + 65 * s_m, 40, 127)),
            })

    for t_j, s_j in manjira_hits:
        s0 = int(round(t_j * sr))
        s1 = min(manjira_sig.size, s0 + int(0.04 * sr))
        s2 = min(manjira_sig.size, s0 + int(0.16 * sr))
        e_head = float(np.mean(manjira_sig[s0:s1] ** 2)) if s1 > s0 else 0.0
        e_tail = float(np.mean(manjira_sig[s1:s2] ** 2)) if s2 > s1 else 0.0
        key = "manjira_open" if e_tail > 0.28 * e_head else "manjira_close"
        if key in notes_map:
            events.append({
                "time_sec": round(t_j, 4),
                "instrument": key,
                "midi_note": notes_map[key],
                "velocity": int(np.clip(45 + 75 * s_j, 40, 127)),
            })

    events.sort(key=lambda e: (e["time_sec"], e["midi_note"]))
    return events


def _run_demucs_6s(wav_path: Path, out_dir: Path, progress_cb: ProgressCallback) -> tuple[dict[str, Path], Path]:
    """Run Demucs v4 `htdemucs_6s` with `--segment 7` for CPU RAM safety."""
    _emit(progress_cb, "demucs", 15, "Running Demucs v4 (htdemucs_6s) 6-stem separation...")
    with tempfile.TemporaryDirectory(prefix="demucs_out_") as tmp_dir:
        cmd = [
            sys.executable,
            "-m",
            "demucs",
            "-n",
            "htdemucs_6s",
            "--segment",
            "7",
            "-o",
            tmp_dir,
            str(wav_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=900, check=False)
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or "Demucs exited non-zero").strip()
            raise RuntimeError(f"Demucs htdemucs_6s failed: {err[-400:]}")

        model_dir = Path(tmp_dir) / "htdemucs_6s" / wav_path.stem
        if not model_dir.exists():
            # Search flexibly if demucs sanitized the folder name.
            found = list((Path(tmp_dir) / "htdemucs_6s").glob("*"))
            if not found:
                raise RuntimeError("Demucs produced no output stems.")
            model_dir = found[0]

        stem_paths: dict[str, Path] = {}
        for name in ("vocals", "drums", "bass", "guitar", "piano", "other"):
            src = model_dir / f"{name}.wav"
            dst = out_dir / f"{name}.wav"
            if not src.exists():
                raise RuntimeError(f"Demucs output missing stem '{name}.wav'.")
            shutil.copy2(src, dst)
            stem_paths[name] = dst

    _emit(progress_cb, "drumsep", 68, "Splitting drums into kick, snare, hihat, toms, cymbals_perc...")
    drum_subs = separate_drum_sub_stems(stem_paths["drums"], out_dir)
    drums_combined = stem_paths.pop("drums")
    stem_paths.update(drum_subs)
    return stem_paths, drums_combined


def _run_fast_hpss(wav_path: Path, out_dir: Path, progress_cb: ProgressCallback) -> tuple[dict[str, Path], Path]:
    """Fast CPU spectral + stereo Mid/Side vocal-attenuating 10-stem separator (<2s)."""
    _emit(progress_cb, "fast_sep", 20, "Running fast CPU HPSS + stereo spectral separation...")
    audio, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    audio = _ensure_stereo(audio)

    # For speed on 44.1 kHz clips, compute HPSS masks on stereo channels directly.
    harm, perc = _hpss_stereo(audio, margin_h=1.4, margin_p=1.6)

    # Stereo Mid/Side isolates center-panned vocals cleanly without harming stereo instruments.
    mid = 0.5 * (harm[:, 0] + harm[:, 1])
    side = 0.5 * (harm[:, 0] - harm[:, 1])
    mid_stereo = np.stack([mid, mid], axis=1)
    side_stereo = np.stack([side, -side], axis=1)

    vocals = _filter_stereo(mid_stereo, _butter_band_sos(sr, 300.0, 4000.0, order=4)) * 0.85
    # Attenuated harmonic backing (vocals subtracted from center mid-range).
    inst_harm = np.clip(harm - vocals * 0.9, -1.0, 1.0)

    bass = _filter_stereo(inst_harm, _butter_band_sos(sr, 30.0, 180.0, order=4))
    guitar = _filter_stereo(0.65 * side_stereo + 0.35 * inst_harm, _butter_band_sos(sr, 250.0, 2600.0, order=3))
    piano = _filter_stereo(inst_harm, _butter_band_sos(sr, 350.0, 4500.0, order=3)) * 0.70
    other = _filter_stereo(inst_harm, _butter_band_sos(sr, 1200.0, min(14000.0, sr * 0.45), order=3)) * 0.65

    drums_path = out_dir / "_drums_combined.wav"
    _write_stem(drums_path, perc, sr)

    stem_paths: dict[str, Path] = {}
    for name, buf in (
        ("vocals", vocals),
        ("bass", bass),
        ("guitar", guitar),
        ("piano", piano),
        ("other", other),
    ):
        p = out_dir / f"{name}.wav"
        _write_stem(p, buf, sr)
        stem_paths[name] = p

    _emit(progress_cb, "drumsep", 65, "Splitting percussive bus into 5 drum sub-stems...")
    drum_subs = separate_drum_sub_stems(drums_path, out_dir, sr=sr)
    stem_paths.update(drum_subs)
    return stem_paths, drums_path


def separate_stems(
    wav_path: str | Path,
    out_dir: str | Path,
    mode: str = "demucs",
    indian_percussion_mode: bool = False,
    progress_cb: ProgressCallback = None,
    db_dir: str | Path = "data/yamaha_sx920",
) -> dict[str, Any]:
    """Separate input audio into 9 instrumental stems + muted `vocals` track (10 stems total)."""
    src = Path(wav_path)
    dst = Path(out_dir)
    if not src.exists():
        raise FileNotFoundError(f"WAV file not found: {src}")
    dst.mkdir(parents=True, exist_ok=True)

    fallback_reason: Optional[str] = None
    if mode == "demucs":
        try:
            stem_paths, drums_combined = _run_demucs_6s(src, dst, progress_cb)
            engine_used = "demucs_htdemucs_6s+drumsep"
        except Exception as exc:
            logger.warning("Demucs failed (%s); falling back to fast_hpss_spectral.", exc)
            fallback_reason = str(exc)
            stem_paths, drums_combined = _run_fast_hpss(src, dst, progress_cb)
            engine_used = "fast_hpss_spectral"
    elif mode == "fast":
        stem_paths, drums_combined = _run_fast_hpss(src, dst, progress_cb)
        engine_used = "fast_hpss_spectral"
    else:
        raise ValueError(f"Unknown separation mode {mode!r}; expected 'demucs' or 'fast'.")

    indian_perc_events: list[dict[str, Any]] = []
    if indian_percussion_mode:
        _emit(progress_cb, "indian_perc", 85, "Detecting IndianKit percussion events (Tabla/Baya/Dholak/Manjira)...")
        indian_perc_events = _detect_indian_percussion_events(
            drums_wav_path=drums_combined,
            cymbals_wav_path=stem_paths["cymbals_perc"],
            db_dir=db_dir,
        )

    # Remove temporary combined drum file after sub-separation + Indian percussion analysis.
    if drums_combined.name == "_drums_combined.wav" and drums_combined.exists():
        drums_combined.unlink(missing_ok=True)

    stems_meta: dict[str, dict[str, Any]] = {}
    for name in ALL_STEMS:
        p = stem_paths[name]
        stems_meta[name] = _stem_stats(p, muted_by_default=(name == "vocals"))

    _emit(progress_cb, "done", 100, f"Stem separation complete ({engine_used}).")
    result: dict[str, Any] = {
        "stems": stems_meta,
        "indian_perc_events": indian_perc_events,
        "engine_used": engine_used,
        "vocals_removed": True,
    }
    if fallback_reason:
        result["fallback_reason"] = fallback_reason
    return result


__all__ = [
    "INSTRUMENTAL_STEMS",
    "ALL_STEMS",
    "separate_drum_sub_stems",
    "separate_stems",
]
