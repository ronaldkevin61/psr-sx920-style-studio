"""Audio, YouTube, MIDI, and SFF2 style ingestion utilities.

All audio inputs are standardized to stereo 44.1 kHz 16-bit PCM WAV,
peak-normalized to -1.0 dBFS, ready for beat/chord tracking and stem separation.
"""

from __future__ import annotations

import ipaddress
import logging
import math
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import mido
import numpy as np
import soundfile as sf

from app.models.schemas import (
    DEFAULT_PPQ,
    NOTE_NAMES,
    ticks_per_bar,
)
from app.sff2.codec import read_sff2

logger = logging.getLogger(__name__)

TARGET_PEAK_DBFS = -1.0
TARGET_PEAK_LINEAR = 10.0 ** (TARGET_PEAK_DBFS / 20.0)

ALLOWED_MEDIA_HOST_SUFFIXES: tuple[str, ...] = (
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "soundcloud.com",
    "bandcamp.com",
    "vimeo.com",
    "dailymotion.com",
    "archive.org",
)

SUPPORTED_AUDIO_EXTENSIONS: tuple[str, ...] = (
    ".wav",
    ".mp3",
    ".flac",
    ".m4a",
    ".ogg",
    ".opus",
    ".aac",
    ".wma",
    ".aiff",
    ".aif",
)


def _require_ffmpeg() -> str:
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RuntimeError(
            "ffmpeg is required for audio conversion but was not found on PATH. "
            "Install ffmpeg (e.g. `apt-get install ffmpeg`)."
        )
    return ffmpeg_bin


def _peak_normalize_stereo(data: np.ndarray, target_linear: float = TARGET_PEAK_LINEAR) -> tuple[np.ndarray, float]:
    """Ensure shape (N, 2) float32 stereo audio and peak-normalize to target dBFS."""
    arr = np.asarray(data, dtype=np.float32)
    if arr.ndim == 1:
        arr = np.stack([arr, arr], axis=1)
    elif arr.shape[1] == 1:
        arr = np.repeat(arr, 2, axis=1)
    elif arr.shape[1] > 2:
        arr = arr[:, :2]

    if arr.size == 0:
        return np.zeros((0, 2), dtype=np.float32), -96.0

    peak = float(np.max(np.abs(arr)))
    if peak > 1e-6:
        arr = arr * (target_linear / peak)
        peak_after = float(np.max(np.abs(arr)))
        peak_db = 20.0 * math.log10(max(peak_after, 1e-9))
    else:
        peak_db = -96.0

    arr = np.clip(arr, -1.0, 1.0)
    return arr, round(peak_db, 2)


def ingest_audio_file(
    src_path: str | Path,
    dst_wav_path: str | Path,
    sr: int = 44100,
) -> dict[str, Any]:
    """Convert any supported audio file to stereo PCM-16 WAV peak-normalized to -1 dBFS."""
    src = Path(src_path)
    dst = Path(dst_wav_path)
    if not src.exists():
        raise FileNotFoundError(f"Source audio file not found: {src}")
    if sr < 8000:
        raise ValueError(f"Sample rate must be >= 8000 Hz, got {sr}")

    ffmpeg_bin = _require_ffmpeg()
    dst.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.NamedTemporaryFile(suffix=".wav", dir=dst.parent, delete=False) as tmp:
        tmp_path = Path(tmp.name)

    try:
        cmd = [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(src),
            "-vn",
            "-ac",
            "2",
            "-ar",
            str(sr),
            "-c:a",
            "pcm_f32le",
            str(tmp_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or "unknown ffmpeg error").strip()
            raise RuntimeError(f"ffmpeg failed to decode '{src.name}': {err}")

        audio, actual_sr = sf.read(str(tmp_path), dtype="float32", always_2d=True)
        norm_audio, peak_db = _peak_normalize_stereo(audio, TARGET_PEAK_LINEAR)
        sf.write(str(dst), norm_audio, actual_sr, subtype="PCM_16")
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)

    duration_sec = float(norm_audio.shape[0]) / float(actual_sr) if actual_sr > 0 else 0.0
    return {
        "wav_path": str(dst.resolve()),
        "src_path": str(src.resolve()),
        "sample_rate": int(actual_sr),
        "channels": 2,
        "duration_sec": round(duration_sec, 4),
        "peak_db": peak_db,
    }


def _validate_media_url(url: str) -> str:
    """Strictly validate http/https URL against allowed public media hosts."""
    cleaned = (url or "").strip()
    if not cleaned:
        raise ValueError("URL must not be empty.")

    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme {parsed.scheme!r}; only http/https are allowed.")
    if parsed.username or parsed.password:
        raise ValueError("URLs containing embedded credentials are not allowed.")

    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        raise ValueError("URL is missing a valid hostname.")

    if host in ("localhost", "0.0.0.0") or host.endswith(".local"):
        raise ValueError(f"Host {host!r} is not allowed.")

    # Reject raw IP addresses (private, loopback, link-local, or public literals).
    try:
        ipaddress.ip_address(host)
        raise ValueError(f"Raw IP address host {host!r} is not allowed; use a supported media URL.")
    except ValueError as exc:
        if "Raw IP address" in str(exc):
            raise

    allowed = any(
        host == suffix or host.endswith("." + suffix)
        for suffix in ALLOWED_MEDIA_HOST_SUFFIXES
    )
    if not allowed:
        allowed_str = ", ".join(ALLOWED_MEDIA_HOST_SUFFIXES)
        raise ValueError(
            f"Unsupported media host {host!r}. Allowed hosts: {allowed_str}."
        )
    return cleaned


def ingest_youtube_url(
    url: str,
    out_dir: str | Path,
    sr: int = 44100,
) -> dict[str, Any]:
    """Download best audio from a validated YouTube/media URL via yt-dlp and convert to WAV."""
    validated_url = _validate_media_url(url)
    target_dir = Path(out_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    try:
        import yt_dlp
    except ImportError as exc:
        raise RuntimeError("yt-dlp is not installed in this environment.") from exc

    raw_template = str(target_dir / "yt_source.%(ext)s")
    ydl_opts: dict[str, Any] = {
        "format": "bestaudio/best",
        "outtmpl": raw_template,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 20,
        "retries": 2,
        "max_filesize": 120 * 1024 * 1024,  # 120 MB safety cap
        "restrictfilenames": True,
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(validated_url, download=True)
            if not info:
                raise RuntimeError("yt-dlp returned no media metadata.")
            downloaded_path = Path(ydl.prepare_filename(info))
    except Exception as exc:
        msg = str(exc)
        low = msg.lower()
        if any(tok in low for tok in ("sign in", "bot", "captcha", "confirm you're not a bot", "403", "forbidden")):
            raise RuntimeError(
                "YouTube/media download was blocked by the remote host (bot check or auth required). "
                "Please upload a local MP3/WAV/FLAC/M4A/OGG file instead."
            ) from exc
        if any(tok in low for tok in ("urlopen error", "name or service not known", "network", "timed out", "connection", "proxy")):
            raise RuntimeError(
                f"Network error while downloading media URL (environment may be offline or blocked): {msg}"
            ) from exc
        raise RuntimeError(f"Failed to download audio from URL: {msg}") from exc

    if not downloaded_path.exists():
        # Fallback: look for any yt_source.* file created by yt-dlp.
        candidates = sorted(target_dir.glob("yt_source.*"))
        if not candidates:
            raise RuntimeError("yt-dlp completed but no audio file was found on disk.")
        downloaded_path = candidates[0]

    wav_dst = target_dir / "source.wav"
    ingested = ingest_audio_file(downloaded_path, wav_dst, sr=sr)

    # Clean up raw compressed download after successful WAV conversion.
    if downloaded_path.resolve() != wav_dst.resolve() and downloaded_path.exists():
        downloaded_path.unlink(missing_ok=True)

    return {
        "wav_path": ingested["wav_path"],
        "title": str(info.get("title") or "Imported Track"),
        "duration_sec": float(info.get("duration") or ingested["duration_sec"]),
        "sample_rate": ingested["sample_rate"],
        "channels": ingested["channels"],
        "peak_db": ingested["peak_db"],
        "uploader": str(info.get("uploader") or ""),
        "source_url": validated_url,
    }


def _smf_key_label(sf_val: int, mi_val: int) -> str:
    major_keys = {
        -7: "Cb", -6: "Gb", -5: "Db", -4: "Ab", -3: "Eb", -2: "Bb", -1: "F",
        0: "C", 1: "G", 2: "D", 3: "A", 4: "E", 5: "B", 6: "F#", 7: "C#",
    }
    minor_keys = {
        -7: "Ab", -6: "Eb", -5: "Bb", -4: "F", -3: "C", -2: "G", -1: "D",
        0: "A", 1: "E", 2: "B", 3: "F#", 4: "C#", 5: "G#", 6: "D#", 7: "A#",
    }
    if mi_val == 1:
        return f"{minor_keys.get(sf_val, 'A')} Minor"
    return f"{major_keys.get(sf_val, 'C')} Major"


def import_midi_file(src_path: str | Path) -> dict[str, Any]:
    """Parse a Standard MIDI File (.mid) into a structured timeline dictionary."""
    src = Path(src_path)
    if not src.exists():
        raise FileNotFoundError(f"MIDI file not found: {src}")

    mid = mido.MidiFile(str(src))
    ppq = int(mid.ticks_per_beat or DEFAULT_PPQ)
    bpm = 120.0
    time_sig_num = 4
    time_sig_denom = 4
    key_sig_sf = 0
    key_sig_mi = 0
    found_tempo = False
    found_ts = False
    found_ks = False

    markers: list[dict[str, Any]] = []
    channels: dict[str, list[dict[str, Any]]] = {}
    max_tick = 0

    for track in mid.tracks:
        abs_tick = 0
        open_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}
        for msg in track:
            abs_tick += int(msg.time)
            if abs_tick > max_tick:
                max_tick = abs_tick

            if msg.is_meta:
                if msg.type == "set_tempo" and not found_tempo:
                    bpm = round(float(mido.tempo2bpm(msg.tempo)), 2)
                    found_tempo = True
                elif msg.type == "time_signature" and not found_ts:
                    time_sig_num = int(msg.numerator)
                    time_sig_denom = int(msg.denominator)
                    found_ts = True
                elif msg.type == "key_signature" and not found_ks:
                    key_str = str(msg.key or "C")
                    if key_str.endswith("m"):
                        key_sig_mi = 1
                        tonic = key_str[:-1]
                    else:
                        key_sig_mi = 0
                        tonic = key_str
                    ks_map = {"C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F#": 6, "C#": 7,
                              "F": -1, "Bb": -2, "Eb": -3, "Ab": -4, "Db": -5, "Gb": -6, "Cb": -7}
                    if key_sig_mi == 1:
                        ks_map_min = {"A": 0, "E": 1, "B": 2, "F#": 3, "C#": 4, "G#": 5, "D#": 6, "A#": 7,
                                      "D": -1, "G": -2, "C": -3, "F": -4, "Bb": -5, "Eb": -6, "Ab": -7}
                        key_sig_sf = ks_map_min.get(tonic, 0)
                    else:
                        key_sig_sf = ks_map.get(tonic, 0)
                    found_ks = True
                elif msg.type == "marker":
                    markers.append({"name": str(msg.text), "tick": abs_tick})
            elif msg.type == "note_on" and msg.velocity > 0:
                key = (int(msg.channel), int(msg.note))
                open_notes.setdefault(key, []).append((abs_tick, int(msg.velocity)))
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                key = (int(msg.channel), int(msg.note))
                stack = open_notes.get(key)
                if stack:
                    start_tick, vel = stack.pop(0)
                    end_tick = max(start_tick + 1, abs_tick)
                    channels.setdefault(str(key[0]), []).append({
                        "pitch": key[1],
                        "start_tick": start_tick,
                        "end_tick": end_tick,
                        "velocity": vel,
                        "channel": key[0],
                    })

        # Flush any unclosed note-ons gracefully.
        for (ch, pitch), stack in open_notes.items():
            for start_tick, vel in stack:
                end_tick = max(start_tick + ppq // 4, max_tick)
                channels.setdefault(str(ch), []).append({
                    "pitch": pitch,
                    "start_tick": start_tick,
                    "end_tick": end_tick,
                    "velocity": vel,
                    "channel": ch,
                })

    tpb = ticks_per_bar(time_sig_num, time_sig_denom, ppq)
    total_bars = max(1, int(math.ceil(max_tick / tpb))) if max_tick > 0 else 1

    for ch_key, note_list in channels.items():
        note_list.sort(key=lambda n: (n["start_tick"], n["pitch"]))
        for n in note_list:
            n["bar"] = int(n["start_tick"] // tpb)

    return {
        "name": src.stem,
        "bpm": bpm,
        "time_sig_num": time_sig_num,
        "time_sig_denom": time_sig_denom,
        "key_sig_sf": key_sig_sf,
        "key_sig_mi": key_sig_mi,
        "key_label": _smf_key_label(key_sig_sf, key_sig_mi),
        "ppq": ppq,
        "total_bars": total_bars,
        "duration_sec": round(float(mid.length), 4),
        "markers": markers,
        "channels": channels,
    }


def _events_to_notes(events: list[Any], tpb: int) -> dict[str, list[dict[str, Any]]]:
    """Pair StyleEvent note_on/note_off lists into note dicts grouped by channel str."""
    open_notes: dict[tuple[int, int], list[tuple[int, int]]] = {}
    by_ch: dict[str, list[dict[str, Any]]] = {}

    for ev in events:
        if ev.event_type == "note_on" and (ev.velocity or 0) > 0:
            ch = int(ev.channel or 0)
            note = int(ev.note or 0)
            open_notes.setdefault((ch, note), []).append((int(ev.tick), int(ev.velocity or 0)))
        elif ev.event_type == "note_off" or (ev.event_type == "note_on" and (ev.velocity or 0) == 0):
            ch = int(ev.channel or 0)
            note = int(ev.note or 0)
            stack = open_notes.get((ch, note))
            if stack:
                start_tick, vel = stack.pop(0)
                end_tick = max(start_tick + 1, int(ev.tick))
                by_ch.setdefault(str(ch), []).append({
                    "pitch": note,
                    "start_tick": start_tick,
                    "end_tick": end_tick,
                    "velocity": vel,
                    "channel": ch,
                    "bar": int(start_tick // tpb) if tpb > 0 else 0,
                })

    for (ch, note), stack in open_notes.items():
        for start_tick, vel in stack:
            end_tick = start_tick + max(1, tpb // 8)
            by_ch.setdefault(str(ch), []).append({
                "pitch": note,
                "start_tick": start_tick,
                "end_tick": end_tick,
                "velocity": vel,
                "channel": ch,
                "bar": int(start_tick // tpb) if tpb > 0 else 0,
            })

    for notes in by_ch.values():
        notes.sort(key=lambda n: (n["start_tick"], n["pitch"]))
    return by_ch


def import_style_file(src_path: str | Path) -> dict[str, Any]:
    """Read a Yamaha SFF1/SFF2 `.sty` file via `read_sff2` into a structured timeline dict."""
    src = Path(src_path)
    if not src.exists():
        raise FileNotFoundError(f"Style file not found: {src}")

    doc = read_sff2(src.read_bytes())
    tpb = doc.ticks_per_bar()
    sec_cursor = 0
    sections_out: list[dict[str, Any]] = []
    agg_channels: dict[str, list[dict[str, Any]]] = {}

    for sec in doc.sections:
        sec_notes = _events_to_notes(sec.events, tpb)
        if sec.name == "SInt":
            continue
        sections_out.append({
            "name": sec.name,
            "bars": int(sec.bars),
            "start_bar": sec_cursor,
            "end_bar": sec_cursor + max(1, int(sec.bars)) - 1,
            "notes_by_channel": sec_notes,
        })
        offset_ticks = sec_cursor * tpb
        for ch_key, notes in sec_notes.items():
            for n in notes:
                agg_channels.setdefault(ch_key, []).append({
                    **n,
                    "start_tick": n["start_tick"] + offset_ticks,
                    "end_tick": n["end_tick"] + offset_ticks,
                    "bar": n["bar"] + sec_cursor,
                })
        sec_cursor += max(0, int(sec.bars))

    return {
        "name": doc.name,
        "bpm": round(float(doc.tempo_bpm), 2),
        "time_sig_num": int(doc.time_sig_num),
        "time_sig_denom": int(doc.time_sig_denom),
        "key_sig_sf": int(doc.key_sig_sf),
        "key_sig_mi": int(doc.key_sig_mi),
        "key_label": _smf_key_label(doc.key_sig_sf, doc.key_sig_mi),
        "ppq": int(doc.ppq),
        "format_version": doc.format_version,
        "total_bars": max(1, sec_cursor),
        "sections": sections_out,
        "channels": [ch.model_dump(mode="json") for ch in doc.channels],
        "casm_segments": [seg.model_dump(mode="json") for seg in doc.casm_segments],
        "ots_presets": [ots.model_dump(mode="json") for ots in doc.ots_presets],
        "notes_by_channel": agg_channels,
    }


def compute_waveform_peaks(wav_path: str | Path, buckets: int = 512) -> dict[str, Any]:
    """Compute compact min/max peak arrays for responsive mobile canvas waveforms."""
    path = Path(wav_path)
    if not path.exists():
        raise FileNotFoundError(f"WAV file not found: {path}")
    if buckets < 16:
        raise ValueError(f"buckets must be >= 16, got {buckets}")

    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    num_frames, num_channels = data.shape
    duration_sec = float(num_frames) / float(sr) if sr > 0 else 0.0

    if num_frames == 0:
        zeros = [0.0] * buckets
        return {
            "mins": zeros,
            "maxs": zeros,
            "duration_sec": 0.0,
            "sample_rate": int(sr),
            "channels": int(num_channels),
            "buckets": int(buckets),
            "num_frames": 0,
        }

    mono = np.mean(data, axis=1)
    edges = np.linspace(0, num_frames, num=buckets + 1, dtype=np.int64)
    mins = np.zeros(buckets, dtype=np.float32)
    maxs = np.zeros(buckets, dtype=np.float32)

    for i in range(buckets):
        lo = int(edges[i])
        hi = max(lo + 1, int(edges[i + 1]))
        hi = min(hi, num_frames)
        chunk = mono[lo:hi]
        if chunk.size:
            mins[i] = float(np.min(chunk))
            maxs[i] = float(np.max(chunk))

    return {
        "mins": [round(float(v), 4) for v in mins],
        "maxs": [round(float(v), 4) for v in maxs],
        "duration_sec": round(duration_sec, 4),
        "sample_rate": int(sr),
        "channels": int(num_channels),
        "buckets": int(buckets),
        "num_frames": int(num_frames),
    }


__all__ = [
    "ALLOWED_MEDIA_HOST_SUFFIXES",
    "SUPPORTED_AUDIO_EXTENSIONS",
    "NOTE_NAMES",
    "ingest_audio_file",
    "ingest_youtube_url",
    "import_midi_file",
    "import_style_file",
    "compute_waveform_peaks",
]
