"""Comprehensive unit & integration tests for the PSR-SX920 Style Studio audio/AI pipeline.

Synthesizes deterministic stereo 4/4 Worship (~12s) and 6/8 Indian (~12s) WAV fixtures
using pure NumPy + SoundFile so tests run cleanly offline and fast.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import mido
import numpy as np
import pytest
import soundfile as sf

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.models.schemas import (
    CANONICAL_MUSICAL_SECTIONS,
    CHORD_TYPES,
    DEFAULT_PPQ,
    ticks_per_bar,
)
from app.services.beat_chord import (
    YAMAHA_CHORD_INTERVALS,
    analyze_tempo_meter_beats,
    detect_chords_and_key,
    normalize_notes_to_c,
)
from app.services.gemini_advisor import (
    detect_genre,
    suggest_sections,
    suggest_voices_and_casm,
)
from app.services.ingest import (
    compute_waveform_peaks,
    import_midi_file,
    import_style_file,
    ingest_audio_file,
    ingest_youtube_url,
)
from app.services.stems import (
    ALL_STEMS,
    INSTRUMENTAL_STEMS,
    separate_stems,
)
from app.services.transcribe import (
    extract_mix_params,
    find_basic_pitch_onnx_path,
    quantize_and_swing,
    transcribe_drum_stem,
    transcribe_melodic_stem,
)


def _midi_to_hz(midi_note: int) -> float:
    return 440.0 * (2.0 ** ((midi_note - 69) / 12.0))


def _add_tone(buf: np.ndarray, sr: int, start_sec: float, dur_sec: float, freq: float, amp: float, pan: float = 0.0, harm2: float = 0.25) -> None:
    s0 = max(0, int(round(start_sec * sr)))
    n = int(round(dur_sec * sr))
    s1 = min(buf.shape[0], s0 + n)
    if s1 <= s0:
        return
    t = np.arange(s1 - s0, dtype=np.float32) / float(sr)
    env = np.minimum(1.0, t / 0.015) * np.exp(-t * (2.5 / max(dur_sec, 0.1)))
    sig = amp * env * (np.sin(2.0 * math.pi * freq * t) + harm2 * np.sin(4.0 * math.pi * freq * t))
    l_gain = math.sqrt(0.5 * (1.0 - max(-1.0, min(1.0, pan))))
    r_gain = math.sqrt(0.5 * (1.0 + max(-1.0, min(1.0, pan))))
    buf[s0:s1, 0] += sig * l_gain
    buf[s0:s1, 1] += sig * r_gain


def _add_kick(buf: np.ndarray, sr: int, start_sec: float, amp: float = 0.75) -> None:
    s0 = max(0, int(round(start_sec * sr)))
    dur = 0.22
    s1 = min(buf.shape[0], s0 + int(dur * sr))
    if s1 <= s0:
        return
    t = np.arange(s1 - s0, dtype=np.float32) / float(sr)
    freq = 130.0 * np.exp(-t * 20.0) + 48.0
    phase = 2.0 * math.pi * np.cumsum(freq) / float(sr)
    sig = amp * np.exp(-t * 14.0) * np.sin(phase)
    buf[s0:s1, 0] += sig * 0.707
    buf[s0:s1, 1] += sig * 0.707


def _add_snare(buf: np.ndarray, sr: int, start_sec: float, rng: np.random.Generator, amp: float = 0.45) -> None:
    s0 = max(0, int(round(start_sec * sr)))
    dur = 0.16
    s1 = min(buf.shape[0], s0 + int(dur * sr))
    if s1 <= s0:
        return
    t = np.arange(s1 - s0, dtype=np.float32) / float(sr)
    noise = rng.standard_normal(s1 - s0).astype(np.float32)
    body = np.sin(2.0 * math.pi * 210.0 * t)
    sig = amp * (0.65 * noise * np.exp(-t * 26.0) + 0.35 * body * np.exp(-t * 22.0))
    buf[s0:s1, 0] += sig * 0.707
    buf[s0:s1, 1] += sig * 0.707


def _add_hihat(buf: np.ndarray, sr: int, start_sec: float, rng: np.random.Generator, amp: float = 0.22, open_hat: bool = False) -> None:
    s0 = max(0, int(round(start_sec * sr)))
    dur = 0.20 if open_hat else 0.05
    s1 = min(buf.shape[0], s0 + int(dur * sr))
    if s1 <= s0:
        return
    t = np.arange(s1 - s0, dtype=np.float32) / float(sr)
    noise = rng.standard_normal(s1 - s0).astype(np.float32)
    # Simple high-pass via first difference emphasizes crisp HF hat energy.
    hp = np.diff(noise, prepend=0.0)
    decay = 11.0 if open_hat else 65.0
    sig = amp * hp * np.exp(-t * decay)
    buf[s0:s1, 0] += sig * 0.65
    buf[s0:s1, 1] += sig * 0.75


def _add_tabla_or_baya(buf: np.ndarray, sr: int, start_sec: float, kind: str, amp: float = 0.55) -> None:
    s0 = max(0, int(round(start_sec * sr)))
    dur = 0.24 if kind == "baya" else (0.18 if kind == "tabla" else 0.22)
    s1 = min(buf.shape[0], s0 + int(dur * sr))
    if s1 <= s0:
        return
    t = np.arange(s1 - s0, dtype=np.float32) / float(sr)
    if kind == "baya":
        freq = 120.0 * np.exp(-t * 4.0) + 70.0
        phase = 2.0 * math.pi * np.cumsum(freq) / float(sr)
        sig = amp * np.exp(-t * 9.0) * np.sin(phase)
    elif kind == "tabla":
        sig = amp * np.exp(-t * 16.0) * (np.sin(2.0 * math.pi * 520.0 * t) + 0.4 * np.sin(2.0 * math.pi * 1040.0 * t))
    else:  # manjira metallic shimmer at ~8.2 kHz
        sig = amp * 0.45 * np.exp(-t * 10.0) * (np.sin(2.0 * math.pi * 8200.0 * t) + 0.6 * np.sin(2.0 * math.pi * 9650.0 * t))
    buf[s0:s1, 0] += sig * 0.7
    buf[s0:s1, 1] += sig * 0.7


def synthesize_worship_4_4_wav(path: Path, sr: int = 44100, bpm: float = 80.0, bars: int = 4) -> Path:
    """Deterministic stereo 4/4 Worship WAV (~12s at 80 BPM, C - G - Am - F)."""
    rng = np.random.default_rng(42)
    beat_sec = 60.0 / bpm
    bar_sec = 4.0 * beat_sec
    total_sec = bars * bar_sec
    buf = np.zeros((int(round(total_sec * sr)), 2), dtype=np.float32)

    chords = [
        (36, [60, 64, 67], 72),  # C
        (43, [59, 62, 67], 74),  # G
        (45, [57, 60, 64], 72),  # Am
        (41, [57, 60, 65], 69),  # F
    ]

    for b in range(bars):
        t_bar = b * bar_sec
        bass_midi, chord_midis, lead_midi = chords[b % len(chords)]
        # Build dynamic energy from bar 0 to bar 3.
        dyn = 0.6 + 0.4 * (b / max(1, bars - 1))

        # Drums: kick on 1 & 3, snare on 2 & 4, 8th-note hi-hats.
        _add_kick(buf, sr, t_bar + 0.0 * beat_sec, amp=0.78 * dyn)
        _add_kick(buf, sr, t_bar + 2.0 * beat_sec, amp=0.68 * dyn)
        _add_snare(buf, sr, t_bar + 1.0 * beat_sec, rng, amp=0.45 * dyn)
        _add_snare(buf, sr, t_bar + 3.0 * beat_sec, rng, amp=0.48 * dyn)
        for e in range(8):
            _add_hihat(buf, sr, t_bar + e * 0.5 * beat_sec, rng, amp=0.22 * dyn, open_hat=(e == 7))

        # Bassline (centered).
        _add_tone(buf, sr, t_bar, bar_sec * 0.48, _midi_to_hz(bass_midi), 0.34, pan=0.0, harm2=0.35)
        _add_tone(buf, sr, t_bar + 2.0 * beat_sec, bar_sec * 0.45, _midi_to_hz(bass_midi), 0.30, pan=0.0, harm2=0.35)

        # Stereo chord pad / piano.
        for idx, cm in enumerate(chord_midis):
            _add_tone(buf, sr, t_bar, bar_sec * 0.96, _midi_to_hz(cm), 0.14, pan=-0.5 + 0.5 * idx, harm2=0.15)

        # Lead melodic phrase (distinct clear notes for ONNX transcription).
        _add_tone(buf, sr, t_bar + 0.0 * beat_sec, beat_sec * 0.85, _midi_to_hz(lead_midi), 0.24, pan=0.3, harm2=0.2)
        _add_tone(buf, sr, t_bar + 1.0 * beat_sec, beat_sec * 0.85, _midi_to_hz(lead_midi + 2), 0.24, pan=0.3, harm2=0.2)
        _add_tone(buf, sr, t_bar + 2.0 * beat_sec, beat_sec * 0.85, _midi_to_hz(lead_midi + 4), 0.26, pan=0.3, harm2=0.2)

    peak = float(np.max(np.abs(buf)))
    if peak > 0:
        buf = buf * (0.88 / peak)
    sf.write(str(path), buf, sr, subtype="PCM_16")
    return path


def synthesize_indian_6_8_wav(path: Path, sr: int = 44100, quarter_bpm: float = 90.0, bars: int = 6) -> Path:
    """Deterministic stereo 6/8 Indian WAV (12.0s at quarter=90 BPM -> bar=2.0s, 6 eighths/bar)."""
    eighth_sec = 60.0 / (quarter_bpm * 2.0)  # 0.3333s
    bar_sec = 6.0 * eighth_sec               # 2.0s
    total_sec = bars * bar_sec
    buf = np.zeros((int(round(total_sec * sr)), 2), dtype=np.float32)

    # Drone root = D (MIDI 38 / 50 / 62) with gentle melodic phrase.
    for b in range(bars):
        t_bar = b * bar_sec
        # Baya on pulses 1 and 4 (strong 6/8 feel), Tabla on 2, 3, 5, 6, Manjira on 1 & 4.
        _add_tabla_or_baya(buf, sr, t_bar + 0 * eighth_sec, "baya", amp=0.80)
        _add_tabla_or_baya(buf, sr, t_bar + 0 * eighth_sec, "manjira", amp=0.35)
        _add_tabla_or_baya(buf, sr, t_bar + 1 * eighth_sec, "tabla", amp=0.45)
        _add_tabla_or_baya(buf, sr, t_bar + 2 * eighth_sec, "tabla", amp=0.50)
        _add_tabla_or_baya(buf, sr, t_bar + 3 * eighth_sec, "baya", amp=0.68)
        _add_tabla_or_baya(buf, sr, t_bar + 3 * eighth_sec, "manjira", amp=0.32)
        _add_tabla_or_baya(buf, sr, t_bar + 4 * eighth_sec, "tabla", amp=0.48)
        _add_tabla_or_baya(buf, sr, t_bar + 5 * eighth_sec, "tabla", amp=0.52)

        # Bass / drone D + A.
        _add_tone(buf, sr, t_bar, bar_sec * 0.96, _midi_to_hz(38), 0.28, pan=0.0, harm2=0.25)
        _add_tone(buf, sr, t_bar, bar_sec * 0.96, _midi_to_hz(57), 0.14, pan=-0.45, harm2=0.15)
        _add_tone(buf, sr, t_bar, bar_sec * 0.96, _midi_to_hz(62), 0.14, pan=0.45, harm2=0.15)
        # Modal lead (D - F# - G - A).
        mel = [62, 66, 67, 69][b % 4]
        _add_tone(buf, sr, t_bar + eighth_sec, bar_sec * 0.65, _midi_to_hz(mel), 0.22, pan=0.25, harm2=0.2)

    peak = float(np.max(np.abs(buf)))
    if peak > 0:
        buf = buf * (0.88 / peak)
    sf.write(str(path), buf, sr, subtype="PCM_16")
    return path


def _load_all_valid_yamaha_tuples() -> set[tuple[int, int, int]]:
    tuples: set[tuple[int, int, int]] = set()
    for fname in ("voices.json", "drum_kits.json", "megavoice_maps.json"):
        data = json.loads((DB_DIR / fname).read_text(encoding="utf-8"))
        for row in data:
            tuples.add((int(row["msb"]), int(row["lsb"]), int(row["pc_midi"])))
    return tuples


def _load_indian_kit_note_set() -> set[int]:
    kits = json.loads((DB_DIR / "drum_kits.json").read_text(encoding="utf-8"))
    ik = next(k for k in kits if k["name"] == "IndianKit")
    notes = ik["notes"]
    if isinstance(notes, list):
        return {int(n["midi_note"]) for n in notes}
    return {int(k) for k in notes.keys() if str(k).isdigit()}


@pytest.fixture(scope="module")
def fixtures_dir(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    base = tmp_path_factory.mktemp("audio_fixtures")
    worship = synthesize_worship_4_4_wav(base / "worship_4_4_80bpm.wav", bpm=80.0, bars=4)
    indian = synthesize_indian_6_8_wav(base / "indian_6_8_90bpm.wav", quarter_bpm=90.0, bars=6)
    return {"base": base, "worship": worship, "indian": indian}


def test_ingest_audio_and_waveform_peaks(fixtures_dir: dict[str, Path], tmp_path: Path) -> None:
    dst = tmp_path / "normalized.wav"
    res = ingest_audio_file(fixtures_dir["worship"], dst, sr=44100)
    assert dst.exists()
    assert res["sample_rate"] == 44100
    assert res["channels"] == 2
    assert abs(res["duration_sec"] - 12.0) < 0.25
    assert -1.5 <= res["peak_db"] <= -0.8

    peaks = compute_waveform_peaks(dst, buckets=256)
    assert len(peaks["mins"]) == 256
    assert len(peaks["maxs"]) == 256
    assert peaks["sample_rate"] == 44100
    assert peaks["channels"] == 2
    assert max(peaks["maxs"]) > 0.2
    assert min(peaks["mins"]) < -0.2


def test_ingest_youtube_url_validation(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="scheme"):
        ingest_youtube_url("file:///etc/passwd", tmp_path)
    with pytest.raises(ValueError, match="not allowed"):
        ingest_youtube_url("http://localhost:8000/audio.mp3", tmp_path)
    with pytest.raises(ValueError, match="IP address"):
        ingest_youtube_url("http://127.0.0.1/test.mp3", tmp_path)
    with pytest.raises(ValueError, match="Unsupported media host"):
        ingest_youtube_url("https://evil.example.com/track.mp3", tmp_path)


def test_import_midi_and_style(tmp_path: Path) -> None:
    mid_path = tmp_path / "sample.mid"
    mid = mido.MidiFile(ticks_per_beat=480)
    trk = mido.MidiTrack()
    mid.tracks.append(trk)
    trk.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(92), time=0))
    trk.append(mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0))
    trk.append(mido.Message("note_on", channel=2, note=36, velocity=100, time=0))
    trk.append(mido.Message("note_off", channel=2, note=36, velocity=0, time=480))
    mid.save(str(mid_path))

    parsed_mid = import_midi_file(mid_path)
    assert abs(parsed_mid["bpm"] - 92.0) < 0.2
    assert parsed_mid["time_sig_num"] == 4
    assert parsed_mid["time_sig_denom"] == 4
    assert len(parsed_mid["channels"]["2"]) == 1
    assert parsed_mid["channels"]["2"][0]["pitch"] == 36

    sty_files = sorted((REPO_ROOT / "data").rglob("*.sty"))
    if sty_files:
        parsed_sty = import_style_file(sty_files[0])
        assert parsed_sty["bpm"] > 0
        assert len(parsed_sty["sections"]) >= 1
        assert len(parsed_sty["channels"]) >= 1


def test_analyze_tempo_meter_beats_accuracy(fixtures_dir: dict[str, Path]) -> None:
    w_res = analyze_tempo_meter_beats(fixtures_dir["worship"])
    assert abs(w_res["bpm"] - 80.0) <= 4.0, f"4/4 BPM off: {w_res['bpm']}"
    assert w_res["total_bars"] >= 3
    assert len(w_res["bar_boundaries_sec"]) == w_res["total_bars"] + 1
    assert all(b1 > b0 for b0, b1 in zip(w_res["bar_boundaries_sec"][:-1], w_res["bar_boundaries_sec"][1:]))
    assert all(0.0 <= e <= 1.0 for e in w_res["energy_per_bar"])

    # 6/8 Indian track: override_meter=(6,8) and auto check.
    i_res = analyze_tempo_meter_beats(fixtures_dir["indian"], override_meter=(6, 8))
    assert abs(i_res["bpm"] - 90.0) <= 4.0 or abs(i_res["bpm"] - 180.0) <= 6.0, f"6/8 BPM off: {i_res['bpm']}"
    assert i_res["time_sig_num"] == 6 and i_res["time_sig_denom"] == 8
    assert i_res["total_bars"] >= 4

    # Auto-detect 6/8 on pure quarter=90 (8th=180, dotted=60) verifies meter/tempo stability.
    i_auto = analyze_tempo_meter_beats(fixtures_dir["indian"])
    assert abs(i_auto["bpm"] - 90.0) <= 4.0 or abs(i_auto["bpm"] - 180.0) <= 6.0 or abs(i_auto["bpm"] - 60.0) <= 4.0


def test_detect_chords_all_35_templates_and_normalize_to_c(fixtures_dir: dict[str, Path]) -> None:
    # Verify all 34 active Yamaha chord templates + cancel = 35 total chord types.
    assert len(CHORD_TYPES) == 35
    assert len(YAMAHA_CHORD_INTERVALS) == 34

    w_beat = analyze_tempo_meter_beats(fixtures_dir["worship"], override_bpm=80.0, override_meter=(4, 4))
    ch = detect_chords_and_key(fixtures_dir["worship"], w_beat["bar_boundaries_sec"], w_beat["bpm"])
    assert len(ch["chords_per_bar"]) == w_beat["total_bars"]
    for item in ch["chords_per_bar"]:
        assert item["chord_type"] in CHORD_TYPES
        assert 0 <= item["chord_type_id"] <= 34
        assert 0 <= item["root"] <= 11
        assert 0.0 <= item["confidence"] <= 1.0
    assert -7 <= ch["key_sig_sf"] <= 7
    assert ch["key_sig_mi"] in (0, 1)
    assert ch["dominant_chord"]["label"]

    # Normalize notes from G (root=7) to C (root=0) with octave-smart clamping + drum preservation.
    raw = [
        {"pitch": 36, "start_tick": 0, "end_tick": 240, "velocity": 110, "channel": 8},   # drum -> untouched
        {"pitch": 43, "start_tick": 0, "end_tick": 480, "velocity": 100, "channel": 10},  # G2 bass -> C2/C3 (36)
        {"pitch": 67, "start_tick": 0, "end_tick": 960, "velocity": 90, "channel": 11},   # G4 chord -> C4 (60)
        {"pitch": 79, "start_tick": 0, "end_tick": 480, "velocity": 85, "channel": 14},   # G5 phrase -> C5 (72)
    ]
    norm = normalize_notes_to_c(raw, source_root=7, source_type="Maj", target_mode="Maj")
    assert norm[0]["pitch"] == 36
    assert norm[1]["pitch"] % 12 == 0 and 28 <= norm[1]["pitch"] <= 55
    assert norm[2]["pitch"] % 12 == 0 and 48 <= norm[2]["pitch"] <= 76
    assert norm[3]["pitch"] % 12 == 0 and 55 <= norm[3]["pitch"] <= 88


def test_separate_stems_fast_and_indian_perc(fixtures_dir: dict[str, Path], tmp_path: Path) -> None:
    out_w = tmp_path / "stems_worship"
    res_w = separate_stems(fixtures_dir["worship"], out_w, mode="fast", indian_percussion_mode=False)
    assert res_w["engine_used"] == "fast_hpss_spectral"
    assert res_w["vocals_removed"] is True
    assert set(res_w["stems"].keys()) == set(ALL_STEMS)
    assert len(res_w["stems"]) == 10
    assert res_w["stems"]["vocals"]["muted_by_default"] is True
    for name in INSTRUMENTAL_STEMS:
        info = res_w["stems"][name]
        assert info["muted_by_default"] is False
        assert Path(info["path"]).exists()

    out_i = tmp_path / "stems_indian"
    res_i = separate_stems(
        fixtures_dir["indian"],
        out_i,
        mode="fast",
        indian_percussion_mode=True,
        db_dir=DB_DIR,
    )
    assert len(res_i["indian_perc_events"]) > 0
    valid_indian_notes = _load_indian_kit_note_set()
    for ev in res_i["indian_perc_events"]:
        assert ev["midi_note"] in valid_indian_notes, f"Invalid IndianKit note {ev}"


def test_basic_pitch_onnx_and_transcription(fixtures_dir: dict[str, Path], tmp_path: Path) -> None:
    onnx_path = find_basic_pitch_onnx_path()
    assert onnx_path is not None and onnx_path.exists(), "basic-pitch nmp.onnx model not found!"

    import onnxruntime as ort
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    assert len(sess.get_inputs()) == 1
    assert len(sess.get_outputs()) == 3

    stems_dir = tmp_path / "stems"
    sep = separate_stems(fixtures_dir["indian"], stems_dir, mode="fast", indian_percussion_mode=True, db_dir=DB_DIR)
    beats = analyze_tempo_meter_beats(fixtures_dir["indian"], override_bpm=90.0, override_meter=(6, 8))

    # Melodic transcription using real basic-pitch ONNX!
    mel_notes = transcribe_melodic_stem(
        sep["stems"]["other"]["path"],
        beats["bar_boundaries_sec"],
        time_sig_num=6,
        time_sig_denom=8,
        ppq=DEFAULT_PPQ,
        monophonic=False,
        use_onnx=True,
    )
    assert len(mel_notes) > 0
    for n in mel_notes:
        assert 0 <= n["pitch"] <= 127
        assert n["end_tick"] > n["start_tick"]
        assert 1 <= n["velocity"] <= 127

    # Also verify librosa fallback path cleanly.
    fb_notes = transcribe_melodic_stem(
        sep["stems"]["bass"]["path"],
        beats["bar_boundaries_sec"],
        time_sig_num=6,
        time_sig_denom=8,
        ppq=DEFAULT_PPQ,
        monophonic=True,
        use_onnx=False,
    )
    assert len(fb_notes) > 0

    # Drum transcription (standard GM + Indian mode).
    stem_wavs = {k: v["path"] for k, v in sep["stems"].items()}
    gm_drums = transcribe_drum_stem(stem_wavs, beats["bar_boundaries_sec"], 6, 8, DEFAULT_PPQ, indian_mode=False)
    assert len(gm_drums) > 0

    in_drums = transcribe_drum_stem(
        stem_wavs,
        beats["bar_boundaries_sec"],
        6,
        8,
        DEFAULT_PPQ,
        indian_mode=True,
        indian_perc_events=sep["indian_perc_events"],
    )
    assert len(in_drums) > 0
    valid_indian = _load_indian_kit_note_set()
    assert all(n["pitch"] in valid_indian for n in in_drums)


def test_quantize_and_swing_all_grids_and_overlap_safety() -> None:
    tpb = ticks_per_bar(4, 4, DEFAULT_PPQ)
    raw = [
        {"pitch": 60, "start_tick": 15, "end_tick": 2000, "velocity": 90},
        {"pitch": 60, "start_tick": 490, "end_tick": 1200, "velocity": 100},   # overlaps note 0
        {"pitch": 60, "start_tick": 492, "end_tick": 900, "velocity": 70},     # same quantized slot -> dedupe keeps vel 100
        {"pitch": 64, "start_tick": tpb - 10, "end_tick": tpb + 600, "velocity": 85},  # past section end -> clamped
    ]
    for grid in ("1/8", "1/16", "1/32", "1/8T", "1/16T"):
        q = quantize_and_swing(raw, ppq=DEFAULT_PPQ, grid=grid, strength=1.0, swing=0.4, section_length_ticks=tpb)
        assert len(q) >= 2
        for n in q:
            assert 0 <= n["start_tick"] < n["end_tick"] <= tpb - 1
        # Verify zero same-pitch overlaps.
        p60 = [n for n in q if n["pitch"] == 60]
        for a, b in zip(p60[:-1], p60[1:]):
            assert a["end_tick"] < b["start_tick"], f"Overlap on grid {grid}: {a} vs {b}"


def test_extract_mix_params() -> None:
    kick_mix = extract_mix_params({"name": "kick", "rms_db": -12.0, "peak_db": -2.0, "pan_estimate": 0.0})
    pad_mix = extract_mix_params({"name": "pad", "rms_db": -28.0, "peak_db": -16.0, "pan_estimate": 0.5})
    for m in (kick_mix, pad_mix):
        for k in ("volume", "pan", "expression", "reverb", "chorus", "variation"):
            assert 0 <= m[k] <= 127
    assert kick_mix["volume"] > pad_mix["volume"]
    assert pad_mix["reverb"] > kick_mix["reverb"]
    assert pad_mix["pan"] > 64


def test_gemini_advisor_sections_and_verified_voices() -> None:
    assert detect_genre(72, 4, 4) == "worship_ballad"
    assert detect_genre(90, 6, 8, indian_mode=True) == "indian_devotional"
    assert detect_genre(126, 4, 4, indian_mode=True) == "indian_film"
    assert detect_genre(102, 4, 4) == "pop_rock"
    assert detect_genre(128, 4, 4) == "dance_latin"

    energies = [0.25, 0.3, 0.45, 0.5, 0.7, 0.85, 0.95, 0.6, 0.4, 0.2]
    sections = suggest_sections(energies, total_bars=len(energies), time_sig_num=4, time_sig_denom=4, bpm=80.0)
    assert len(sections) == 15
    assert [s["name"] for s in sections] == list(CANONICAL_MUSICAL_SECTIONS)
    assert any(s["name"] == "Fill In BA" for s in sections)
    for s in sections:
        assert 0 <= s["start_bar"] < len(energies)
        assert s["bars"] >= 1
        assert s["start_bar"] + s["bars"] <= len(energies)
        assert s["advisor_source"] == "heuristic"

    # Graceful fallback on mocked Gemini API failure.
    with patch("google.genai.Client", side_effect=RuntimeError("quota exceeded")):
        fb_secs = suggest_sections(energies, total_bars=10, time_sig_num=4, time_sig_denom=4, bpm=80.0, gemini_api_key="fake-key")
        assert len(fb_secs) == 15
        assert fb_secs[0]["advisor_source"] == "heuristic"

    # Every returned MSB/LSB/PC tuple MUST exist in official PSR-SX920 DB!
    valid_tuples = _load_all_valid_yamaha_tuples()
    for genre, ind in (("worship_ballad", False), ("indian_devotional", True), ("pop_rock", False), ("dance_latin", False)):
        advice = suggest_voices_and_casm(genre, indian_mode=ind, db_dir=DB_DIR)
        assert len(advice["channels"]) == 8
        assert len(advice["casm_rules"]) == 8
        assert len(advice["ots_presets"]) == 4
        assert advice["effects"]["reverb"]["name"]
        assert advice["effects"]["chorus"]["name"]
        assert advice["effects"]["variation_dsp"]["name"]
        for ch in advice["channels"]:
            assert (ch["msb"], ch["lsb"], ch["pc_midi"]) in valid_tuples, f"Unverified channel voice: {ch}"
        for ots in advice["ots_presets"]:
            for p in ots["parts"]:
                assert (p["msb"], p["lsb"], p["pc_midi"]) in valid_tuples, f"Unverified OTS voice: {p}"
        # MegaVoice guitar Chord 1 track must enable SFF GE guitar NTR.
        ch1 = advice["channels"][3]
        rule1 = advice["casm_rules"][3]
        if ch1["is_megavoice"] and "guitar" in ch1["voice_name"].lower():
            assert rule1["middle"]["ntr"] == "guitar"
