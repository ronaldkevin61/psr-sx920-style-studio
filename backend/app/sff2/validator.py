"""Hardware safety validator for Yamaha PSR-SX920 SFF2 / SFF GE style files."""

from __future__ import annotations

import json
import struct
from pathlib import Path
from typing import Any, Optional, Union

from app.models.schemas import (
    CANONICAL_MUSICAL_SECTIONS,
    CANONICAL_SECTIONS,
    DEFAULT_PPQ,
    XG_SYSTEM_ON_SYSEX,
    StyleDocument,
    ValidationReport,
    ticks_per_bar,
)
from app.sff2.codec import _normalize_sysex_payload, read_sff2

_XG_ON_NORM = _normalize_sysex_payload(XG_SYSTEM_ON_SYSEX)
_CANONICAL_MUSICAL_SET = set(CANONICAL_MUSICAL_SECTIONS)
_CANONICAL_ALL_SET = set(CANONICAL_SECTIONS)


class _YamahaDB:
    """Lazy lightweight lookup index over `data/yamaha_sx920/*.json`."""

    def __init__(self, db_dir: Union[str, Path]) -> None:
        self.db_dir = Path(db_dir)
        self.loaded = False
        self.voices: dict[tuple[int, int, int], dict[str, Any]] = {}
        self.drum_kits: dict[tuple[int, int, int], dict[str, Any]] = {}
        self.megavoice_by_name: dict[str, dict[str, Any]] = {}
        self.megavoice_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {}
        self._load()

    def _read_json(self, filename: str) -> Any:
        path = self.db_dir / filename
        if not path.is_file():
            return None
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)

    @staticmethod
    def _extract_list(payload: Any, keys: tuple[str, ...]) -> list[dict[str, Any]]:
        if isinstance(payload, list):
            return [item for item in payload if isinstance(item, dict)]
        if isinstance(payload, dict):
            for key in keys:
                val = payload.get(key)
                if isinstance(val, list):
                    return [item for item in val if isinstance(item, dict)]
        return []

    def _load(self) -> None:
        voices_raw = self._read_json("voices.json")
        drums_raw = self._read_json("drum_kits.json")
        megas_raw = self._read_json("megavoice_maps.json")

        if voices_raw is None and drums_raw is None:
            return

        for rec in self._extract_list(voices_raw, ("voices", "items", "data")):
            key = self._tuple_from_rec(rec)
            if key is not None:
                self.voices[key] = rec
                if str(rec.get("voice_type", "")).lower().startswith("mega"):
                    self.megavoice_by_tuple[key] = rec

        for rec in self._extract_list(drums_raw, ("drum_kits", "kits", "items", "data")):
            key = self._tuple_from_rec(rec)
            if key is not None:
                self.drum_kits[key] = rec

        if isinstance(megas_raw, dict):
            # Support dict keyed by name or wrapped under "megavoices"/"maps"/"voices".
            items = None
            for k in ("megavoices", "maps", "megavoice_maps", "items", "voices"):
                if isinstance(megas_raw.get(k), list):
                    items = megas_raw[k]
                    break
            if items is not None:
                for rec in items:
                    if isinstance(rec, dict):
                        self._index_megavoice(rec)
            else:
                for k, v in megas_raw.items():
                    if isinstance(v, dict):
                        self.megavoice_by_name[k.strip().lower()] = v
                        tup = self._tuple_from_rec(v)
                        if tup is not None:
                            self.megavoice_by_tuple[tup] = v
        elif isinstance(megas_raw, list):
            for rec in megas_raw:
                if isinstance(rec, dict):
                    self._index_megavoice(rec)

        self.loaded = bool(self.voices or self.drum_kits)

    def _index_megavoice(self, rec: dict[str, Any]) -> None:
        name = str(rec.get("name") or rec.get("voice_name") or "").strip().lower()
        if name:
            self.megavoice_by_name[name] = rec
        tup = self._tuple_from_rec(rec)
        if tup is not None:
            self.megavoice_by_tuple[tup] = rec

    @staticmethod
    def _tuple_from_rec(rec: dict[str, Any]) -> Optional[tuple[int, int, int]]:
        msb = rec.get("msb")
        lsb = rec.get("lsb")
        pc = rec.get("pc_midi")
        if pc is None and rec.get("pc_display") is not None:
            pc = int(rec["pc_display"]) - 1
        if msb is None or lsb is None or pc is None:
            return None
        return (int(msb), int(lsb), int(pc))

    def lookup(self, msb: int, lsb: int, pc_midi: int) -> tuple[Optional[dict[str, Any]], bool]:
        key = (msb, lsb, pc_midi)
        if key in self.drum_kits:
            return self.drum_kits[key], True
        if key in self.voices:
            return self.voices[key], False
        return None, False

    def megavoice_info(self, msb: int, lsb: int, pc_midi: int, voice_name: str = "") -> Optional[dict[str, Any]]:
        key = (msb, lsb, pc_midi)
        if key in self.megavoice_by_tuple:
            return self.megavoice_by_tuple[key]
        if voice_name:
            norm = voice_name.strip().lower()
            if norm in self.megavoice_by_name:
                return self.megavoice_by_name[norm]
        return None


def _max_velocity_from_megavoice_map(mv_info: dict[str, Any]) -> int:
    """Infer safe standard (non-SFX) velocity threshold from a MegaVoice map record."""
    explicit_max = mv_info.get("safe_open_velocity_max")
    if isinstance(explicit_max, int) and 0 < explicit_max <= 127:
        return explicit_max
    # Fallback for alternative map schemas.
    ranges = mv_info.get("velocity_layers") or mv_info.get("ranges") or mv_info.get("layers") or []
    if isinstance(ranges, list):
        safe_max = 0
        found_normal = False
        for layer in ranges:
            if not isinstance(layer, dict):
                continue
            label = str(layer.get("name") or layer.get("articulation") or layer.get("label") or "").lower()
            hi = layer.get("vel_high") or layer.get("max_velocity") or layer.get("high")
            lo = layer.get("vel_low") or layer.get("min_velocity") or layer.get("low")
            if isinstance(hi, int) and isinstance(lo, int):
                if any(tok in label for tok in ("sfx", "noise", "slide", "fret", "harm", "dead", "ghost", "body", "slap")):
                    continue
                if hi < 120:
                    safe_max = max(safe_max, hi)
                    found_normal = True
        if found_normal and safe_max > 0:
            return safe_max
    # Standard Yamaha MegaVoice convention: velocities >= 96..127 commonly trigger SFX/dead-note/slide layers.
    return 95


def _inspect_raw_chunks(
    data: bytes, errors: list[str], warnings: list[str]
) -> dict[str, Any]:
    """Validate raw binary chunk headers, SMF Format 0, PPQ=1920, and OTSc 4-track count."""
    info: dict[str, Any] = {
        "file_size_bytes": len(data),
        "chunks": [],
        "mthd_format": None,
        "mthd_num_tracks": None,
        "mthd_ppq": None,
        "ots_track_count": 0,
    }
    pos = 0
    end = len(data)
    if end < 14:
        errors.append(f"Binary too short to contain MThd header ({end} bytes).")
        return info

    saw_mthd = False
    saw_mtrk = False

    while pos < end:
        if pos + 8 > end:
            errors.append(f"Truncated chunk header at byte offset {pos}.")
            break
        cid = data[pos : pos + 4]
        clen = struct.unpack(">I", data[pos + 4 : pos + 8])[0]
        cid_str = cid.decode("ascii", errors="replace")
        info["chunks"].append(cid_str)
        pos += 8
        if pos + clen > end:
            errors.append(
                f"Chunk {cid_str!r} declares length {clen} but only {end - pos} bytes remain."
            )
            break
        payload = data[pos : pos + clen]
        pos += clen

        if cid == b"MThd":
            saw_mthd = True
            if clen != 6:
                errors.append(f"MThd chunk must be 6 bytes, got {clen}.")
            else:
                fmt, ntrks, ppq = struct.unpack(">HHH", payload)
                info["mthd_format"] = fmt
                info["mthd_num_tracks"] = ntrks
                info["mthd_ppq"] = ppq
                if fmt != 0:
                    errors.append(f"MThd must be SMF Format 0 for Yamaha SFF2, got Format {fmt}.")
                if ntrks != 1:
                    errors.append(f"MThd must declare 1 track, got {ntrks}.")
                if ppq != DEFAULT_PPQ:
                    errors.append(f"MThd PPQ must be {DEFAULT_PPQ}, got {ppq}.")
        elif cid == b"MTrk":
            saw_mtrk = True
            if b"SInt" not in payload:
                errors.append("Missing required 'SInt' setup marker in MTrk.")
            if b"SFF2" not in payload:
                if b"SFF1" in payload:
                    warnings.append("Style uses legacy 'SFF1' format marker instead of 'SFF2'.")
                else:
                    errors.append("Missing required 'SFF2' format marker in MTrk.")
            if b"Break" in payload:
                # Precise marker check happens on decoded AST too, but flag early for raw scans.
                pass
        elif cid == b"OTSc":
            opos = 0
            otrk_count = 0
            while opos < len(payload):
                if opos + 8 > len(payload):
                    errors.append("Truncated MTrk header inside OTSc chunk.")
                    break
                otag = payload[opos : opos + 4]
                olen = struct.unpack(">I", payload[opos + 4 : opos + 8])[0]
                opos += 8
                if opos + olen > len(payload):
                    errors.append("Truncated MTrk payload inside OTSc chunk.")
                    break
                if otag == b"MTrk":
                    otrk_count += 1
                else:
                    errors.append(f"Unexpected subchunk {otag!r} inside OTSc (expected b'MTrk').")
                opos += olen
            info["ots_track_count"] = otrk_count
            if otrk_count != 4:
                errors.append(f"OTSc chunk must contain exactly 4 MTrk tracks, got {otrk_count}.")

    if not saw_mthd:
        errors.append("Missing required MThd chunk.")
    if not saw_mtrk:
        errors.append("Missing required MTrk chunk.")
    return info


def validate_sff2(
    data_or_style: Union[bytes, StyleDocument],
    db_dir: Union[str, Path] = "data/yamaha_sx920",
) -> ValidationReport:
    """Validate an SFF2 style (raw bytes or ``StyleDocument``) against Yamaha PSR-SX920 rules."""
    errors: list[str] = []
    warnings: list[str] = []
    stats: dict[str, Any] = {}

    is_raw = isinstance(data_or_style, (bytes, bytearray, memoryview))
    style: Optional[StyleDocument] = None

    if is_raw:
        raw_bytes = bytes(data_or_style)
        stats.update(_inspect_raw_chunks(raw_bytes, errors, warnings))
        try:
            style = read_sff2(raw_bytes)
        except Exception as exc:
            errors.append(f"Failed to parse SFF2 binary: {exc}")
            return ValidationReport(valid=False, errors=errors, warnings=warnings, stats=stats)
    else:
        style = data_or_style
        if style.ppq != DEFAULT_PPQ:
            errors.append(f"Style PPQ must be {DEFAULT_PPQ}, got {style.ppq}.")
        if style.format_version != "SFF2":
            if style.format_version == "SFF1":
                warnings.append("Style format_version is legacy 'SFF1'; PSR-SX920 prefers 'SFF2'.")
            else:
                errors.append(f"Invalid format_version {style.format_version!r}; expected 'SFF2'.")
        if style.ots_presets and len(style.ots_presets) != 4:
            errors.append(f"OTSc must contain exactly 4 presets when present, got {len(style.ots_presets)}.")
        stats["ots_track_count"] = len(style.ots_presets)

    # 1. Prologue checks: XG System On SysEx + SInt
    has_xg = any(
        _normalize_sysex_payload(sx) == _XG_ON_NORM for sx in style.prologue_sysex
    )
    if not has_xg:
        if is_raw:
            errors.append("Missing required XG System On SysEx (F0 43 10 4C 00 00 7E 00 F7).")
        else:
            # StyleDocument write_sff2 auto-injects XG On if absent, so treat as warning on AST.
            warnings.append("StyleDocument.prologue_sysex does not explicitly include XG System On SysEx.")

    if not style.channels:
        warnings.append("No channel setups defined in SInt.")

    # 2. Load official PSR-SX920 DB if present
    db = _YamahaDB(db_dir)
    stats["yamaha_db_loaded"] = db.loaded
    if not db.loaded:
        warnings.append(f"Yamaha PSR-SX920 DB not found or empty at '{db_dir}'; skipping voice lookup.")

    # 3. Validate channel setups & MIDI bounds
    active_setup_channels: set[int] = set()
    megavoice_channels: dict[int, int] = {}  # ch -> velocity threshold
    for ch_setup in style.channels:
        active_setup_channels.add(ch_setup.channel)
        for field_name in ("msb", "lsb", "pc_midi", "volume", "pan", "expression", "reverb", "chorus", "variation"):
            val = getattr(ch_setup, field_name)
            if not (0 <= val <= 127):
                errors.append(
                    f"Channel {ch_setup.channel + 1} field '{field_name}'={val} is outside MIDI range 0..127."
                )

        if db.loaded:
            rec, is_drum_kit = db.lookup(ch_setup.msb, ch_setup.lsb, ch_setup.pc_midi)
            if rec is None:
                errors.append(
                    f"Channel {ch_setup.channel + 1} voice ({ch_setup.msb}, {ch_setup.lsb}, {ch_setup.pc_midi}) "
                    f"not found in PSR-SX920 voices.json or drum_kits.json."
                )
            else:
                vtype = str(rec.get("voice_type", "")).lower()
                is_mv = ch_setup.is_megavoice or vtype.startswith("mega")
                if is_mv:
                    mv_info = db.megavoice_info(
                        ch_setup.msb,
                        ch_setup.lsb,
                        ch_setup.pc_midi,
                        ch_setup.voice_name or str(rec.get("name", "")),
                    )
                    megavoice_channels[ch_setup.channel] = (
                        _max_velocity_from_megavoice_map(mv_info) if mv_info else 95
                    )
                if ch_setup.is_drum and not is_drum_kit:
                    warnings.append(
                        f"Channel {ch_setup.channel + 1} marked is_drum=True but ({ch_setup.msb}, {ch_setup.lsb}, {ch_setup.pc_midi}) "
                        f"was matched in melodic voices.json."
                    )
        elif ch_setup.is_megavoice:
            megavoice_channels[ch_setup.channel] = 95

    # 4. Determine which channels have SFF GE Guitar NTR per section from CASM
    guitar_channels_by_section: dict[str, set[int]] = {}
    casm_covered_sections: set[str] = set()
    casm_channels_by_section: dict[str, set[int]] = {}
    for seg in style.casm_segments:
        seg_channels = {r.source_channel for r in seg.rules}
        seg_guitar = {
            r.source_channel
            for r in seg.rules
            if r.low.ntr == "guitar" or r.middle.ntr == "guitar" or r.high.ntr == "guitar"
        }
        for sname in seg.sections:
            casm_covered_sections.add(sname)
            casm_channels_by_section.setdefault(sname, set()).update(seg_channels)
            guitar_channels_by_section.setdefault(sname, set()).update(seg_guitar)

    # 5. Validate sections: canonical markers, bar alignment, MIDI bounds, hanging notes, MegaVoice velocity
    tpb = ticks_per_bar(style.time_sig_num, style.time_sig_denom, style.ppq)
    total_notes = 0
    hanging_note_count = 0
    section_names: list[str] = []
    channels_used_in_sections: dict[str, set[int]] = {}
    megavoice_warnings_emitted: set[tuple[str, int]] = set()

    for sec in style.sections:
        if sec.name == "SInt":
            continue
        section_names.append(sec.name)

        if sec.name == "Break":
            errors.append("Invalid section marker 'Break'; Yamaha SFF2 requires 'Fill In BA'.")
        elif sec.name not in _CANONICAL_MUSICAL_SET:
            if sec.name not in _CANONICAL_ALL_SET:
                errors.append(
                    f"Non-canonical section marker {sec.name!r}; expected one of {CANONICAL_MUSICAL_SECTIONS}."
                )

        sec_len = sec.length_ticks if sec.length_ticks is not None else sec.bars * tpb
        if sec_len <= 0:
            errors.append(f"Section {sec.name!r} has non-positive length ({sec_len} ticks).")
        elif tpb > 0 and sec_len % tpb != 0:
            errors.append(
                f"Section {sec.name!r} length {sec_len} ticks is not bar-aligned "
                f"(ticks_per_bar={tpb}, remainder={sec_len % tpb})."
            )

        sec_channels: set[int] = set()
        open_notes: dict[tuple[int, int], list[int]] = {}  # (ch, note) -> list of start ticks
        guitar_chs = guitar_channels_by_section.get(sec.name, set())

        for ev in sec.events:
            if ev.channel is not None:
                if not (0 <= ev.channel <= 15):
                    errors.append(f"Section {sec.name!r} event has out-of-range channel {ev.channel}.")
                else:
                    sec_channels.add(ev.channel)

            if ev.note is not None and not (0 <= ev.note <= 127):
                errors.append(f"Section {sec.name!r} event has out-of-range note {ev.note}.")
            if ev.velocity is not None and not (0 <= ev.velocity <= 127):
                errors.append(f"Section {sec.name!r} event has out-of-range velocity {ev.velocity}.")
            if ev.controller is not None and not (0 <= ev.controller <= 127):
                errors.append(f"Section {sec.name!r} event has out-of-range controller {ev.controller}.")
            if ev.event_type in ("cc", "pc", "channel_pressure") and ev.value is not None:
                if not (0 <= ev.value <= 127):
                    errors.append(f"Section {sec.name!r} {ev.event_type} value {ev.value} outside 0..127.")
            elif ev.event_type == "pitch_bend" and ev.value is not None:
                if not (0 <= ev.value <= 16383):
                    errors.append(f"Section {sec.name!r} pitch_bend value {ev.value} outside 0..16383.")

            if sec_len > 0 and ev.tick >= sec_len and ev.event_type in ("note_on", "note_off"):
                errors.append(
                    f"Section {sec.name!r} note event at tick {ev.tick} exceeds section end ({sec_len})."
                )

            if ev.event_type == "note_on" and ev.channel is not None and ev.note is not None:
                vel = ev.velocity if ev.velocity is not None else 0
                key = (ev.channel, ev.note)
                if vel == 0:
                    # MIDI Note On with velocity 0 is semantically a Note Off.
                    if open_notes.get(key):
                        open_notes[key].pop()
                        if not open_notes[key]:
                            del open_notes[key]
                else:
                    total_notes += 1
                    open_notes.setdefault(key, []).append(ev.tick)
                    if ev.channel in megavoice_channels and ev.channel not in guitar_chs:
                        thresh = megavoice_channels[ev.channel]
                        if vel > thresh and (sec.name, ev.channel) not in megavoice_warnings_emitted:
                            warnings.append(
                                f"MegaVoice safety warning in {sec.name!r} Ch {ev.channel + 1}: "
                                f"note velocity {vel} exceeds safe articulation threshold {thresh} "
                                f"without SFF GE ntr='guitar' (may trigger unintended SFX/slide layer)."
                            )
                            megavoice_warnings_emitted.add((sec.name, ev.channel))
            elif ev.event_type == "note_off" and ev.channel is not None and ev.note is not None:
                key = (ev.channel, ev.note)
                if open_notes.get(key):
                    open_notes[key].pop()
                    if not open_notes[key]:
                        del open_notes[key]

        for (ch, note), starts in sorted(open_notes.items()):
            hanging_note_count += len(starts)
            errors.append(
                f"Hanging note(s) in section {sec.name!r} Ch {ch + 1} note {note} "
                f"(started at ticks {starts}, no matching Note Off before section end {sec_len})."
            )

        channels_used_in_sections[sec.name] = sec_channels

    if not section_names:
        errors.append("Style contains no musical sections.")

    # 6. Validate CASM Sdec coverage for every section & active channel (Ch 9-16 = 8..15)
    if not style.casm_segments:
        errors.append("Missing required CASM chunk / segments.")
    else:
        for sname in section_names:
            if sname not in casm_covered_sections:
                errors.append(f"CASM Sdec does not cover section {sname!r}.")
            else:
                expected_chs = {
                    ch for ch in (channels_used_in_sections.get(sname, set()) | active_setup_channels) if 8 <= ch <= 15
                }
                covered_chs = casm_channels_by_section.get(sname, set())
                missing_chs = sorted(expected_chs - covered_chs)
                if missing_chs:
                    human = ", ".join(f"Ch {c + 1}" for c in missing_chs)
                    errors.append(
                        f"CASM rules for section {sname!r} missing active channel(s): {human}."
                    )

    # 7. Validate OTSc preset structure & voices (if present)
    if style.ots_presets:
        for preset in style.ots_presets:
            if len(preset.parts) != 4:
                errors.append(f"OTSc preset {preset.index} must contain 4 parts, got {len(preset.parts)}.")
            if db.loaded:
                for part in preset.parts:
                    if part.volume == 0 and part.msb == 0 and part.lsb == 0 and part.pc_midi == 0:
                        continue
                    rec, _ = db.lookup(part.msb, part.lsb, part.pc_midi)
                    if rec is None:
                        warnings.append(
                            f"OTSc preset {preset.index} {part.part_name} voice "
                            f"({part.msb}, {part.lsb}, {part.pc_midi}) not found in PSR-SX920 DB."
                        )

    stats.update(
        {
            "name": style.name,
            "format_version": style.format_version,
            "tempo_bpm": style.tempo_bpm,
            "time_sig": f"{style.time_sig_num}/{style.time_sig_denom}",
            "ppq": style.ppq,
            "ticks_per_bar": tpb,
            "channel_count": len(style.channels),
            "section_count": len(section_names),
            "sections": section_names,
            "total_notes": total_notes,
            "hanging_notes": hanging_note_count,
            "casm_segment_count": len(style.casm_segments),
            "ots_preset_count": len(style.ots_presets),
            "mdb_record_count": len(style.mdb_records),
            "error_count": len(errors),
            "warning_count": len(warnings),
        }
    )

    return ValidationReport(
        valid=len(errors) == 0,
        errors=errors,
        warnings=warnings,
        stats=stats,
    )
