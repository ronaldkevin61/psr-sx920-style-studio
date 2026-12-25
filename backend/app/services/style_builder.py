"""Phase 5/6 SFF2 Style builder, MegaVoice safety clamper, XG SysEx emitter & exporter."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional, Union

import mido

from app.models.schemas import (
    CANONICAL_CHANNEL_NAMES,
    CANONICAL_MUSICAL_SECTIONS,
    DEFAULT_PPQ,
    FULL_CHORD_PLAY_MASK,
    FULL_NOTE_PLAY_MASK,
    GUITAR_NTT_RULES,
    STANDARD_NTT_RULES,
    XG_SYSTEM_ON_SYSEX,
    CASMRule,
    CASMSegment,
    ChannelSetup,
    Ctb2Zone,
    MDBRecord,
    OTSPart,
    OTSPartName,
    OTSPreset,
    StyleDocument,
    StyleEvent,
    StyleSection,
    ticks_per_bar,
)
from app.sff2.codec import write_sff2
from app.sff2.validator import validate_sff2

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"

_OTS_PARTS_ORDER: tuple[tuple[OTSPartName, int], ...] = (
    ("right1", 0),
    ("right2", 1),
    ("right3", 2),
    ("left", 3),
)

_DB_CACHE: dict[str, "_CachedYamahaDB"] = {}


class _CachedYamahaDB:
    """In-memory index over ``data/yamaha_sx920/*.json`` for fast lookups."""

    def __init__(self, db_dir: Path) -> None:
        self.db_dir = db_dir
        self.voices: list[dict[str, Any]] = self._load_json("voices.json", [])
        self.drum_kits: list[dict[str, Any]] = self._load_json("drum_kits.json", [])
        self.megavoices: list[dict[str, Any]] = self._load_json("megavoice_maps.json", [])
        self.effects: dict[str, Any] = self._load_json("effects.json", {})

        self.voices_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {
            (int(v["msb"]), int(v["lsb"]), int(v["pc_midi"])): v for v in self.voices
        }
        self.kits_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {
            (int(k["msb"]), int(k["lsb"]), int(k["pc_midi"])): k for k in self.drum_kits
        }
        self.mv_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {
            (int(m["msb"]), int(m["lsb"]), int(m["pc_midi"])): m for m in self.megavoices
        }
        self.mv_by_name: dict[str, dict[str, Any]] = {
            str(m.get("name", "")).strip().lower(): m for m in self.megavoices
        }

    def _load_json(self, name: str, default: Any) -> Any:
        path = self.db_dir / name
        if not path.is_file():
            return default
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)

    def find_voice(self, *preferred_names: str, prefer_non_mega: bool = True) -> dict[str, Any]:
        for name in preferred_names:
            target = name.lower()
            exact = [v for v in self.voices if v["name"].lower() == target]
            if exact:
                if prefer_non_mega:
                    non_mv = [v for v in exact if not str(v.get("voice_type", "")).lower().startswith("mega")]
                    if non_mv:
                        return non_mv[0]
                return exact[0]
        for name in preferred_names:
            target = name.lower()
            partial = [v for v in self.voices if target in v["name"].lower()]
            if partial:
                if prefer_non_mega:
                    non_mv = [v for v in partial if not str(v.get("voice_type", "")).lower().startswith("mega")]
                    if non_mv:
                        return non_mv[0]
                return partial[0]
        return self.voices[0]

    def find_megavoice(self, *preferred_names: str) -> Optional[dict[str, Any]]:
        for name in preferred_names:
            target = name.lower()
            matches = [
                v for v in self.voices
                if v["name"].lower() == target and (int(v["msb"]), int(v["lsb"]), int(v["pc_midi"])) in self.mv_by_tuple
            ]
            if matches:
                return matches[0]
        for name in preferred_names:
            target = name.lower()
            matches = [
                v for v in self.voices
                if target in v["name"].lower() and (int(v["msb"]), int(v["lsb"]), int(v["pc_midi"])) in self.mv_by_tuple
            ]
            if matches:
                return matches[0]
        return None

    def find_drum_kit(self, *preferred_names: str) -> dict[str, Any]:
        for name in preferred_names:
            target = name.lower()
            exact = [k for k in self.drum_kits if k["name"].lower() == target]
            if exact:
                return exact[0]
        for name in preferred_names:
            target = name.lower()
            partial = [k for k in self.drum_kits if target in k["name"].lower()]
            if partial:
                return partial[0]
        return self.drum_kits[0]

    def is_megavoice(self, msb: int, lsb: int, pc_midi: int, voice_name: str = "") -> bool:
        key = (msb, lsb, pc_midi)
        if key in self.mv_by_tuple:
            return True
        rec = self.voices_by_tuple.get(key)
        if rec and str(rec.get("voice_type", "")).lower().startswith("mega"):
            return True
        if voice_name and voice_name.strip().lower() in self.mv_by_name:
            return True
        return False

    def safe_open_velocity_max(self, msb: int, lsb: int, pc_midi: int, voice_name: str = "") -> int:
        mv = self.mv_by_tuple.get((msb, lsb, pc_midi))
        if mv is None and voice_name:
            mv = self.mv_by_name.get(voice_name.strip().lower())
        if mv and isinstance(mv.get("safe_open_velocity_max"), int):
            return max(20, min(127, int(mv["safe_open_velocity_max"])))
        return 60

    def lookup_effect(self, block_key: str, spec: Optional[dict[str, Any]], fallback_msb: int, fallback_lsb: int) -> tuple[int, int]:
        if isinstance(spec, dict):
            if spec.get("msb") is not None and spec.get("lsb") is not None:
                return _clamp7(int(spec["msb"])), _clamp7(int(spec["lsb"]))
            name = str(spec.get("name", "")).strip().lower()
            if name:
                entries = self.effects.get(block_key) or []
                for entry in entries:
                    if str(entry.get("name", "")).strip().lower() == name:
                        return _clamp7(int(entry["msb"])), _clamp7(int(entry["lsb"]))
                for entry in entries:
                    if name in str(entry.get("name", "")).strip().lower():
                        return _clamp7(int(entry["msb"])), _clamp7(int(entry["lsb"]))
        return _clamp7(fallback_msb), _clamp7(fallback_lsb)


def _get_db(db_dir: Union[str, Path]) -> _CachedYamahaDB:
    resolved = str(Path(db_dir).resolve())
    cached = _DB_CACHE.get(resolved)
    if cached is None:
        cached = _CachedYamahaDB(Path(resolved))
        _DB_CACHE[resolved] = cached
    return cached


def _clamp7(value: int) -> int:
    return max(0, min(127, int(value)))


def _safe_slug(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", name.strip()).strip("_")
    return cleaned[:64] or "PSR_SX920_Style"


def _xg_param_change(addr_h: int, addr_m: int, addr_l: int, *data_bytes: int) -> bytes:
    """Build authentic Yamaha XG Parameter Change SysEx (F0 43 10 4C hh mm ll dd... F7)."""
    payload = [0xF0, 0x43, 0x10, 0x4C, _clamp7(addr_h), _clamp7(addr_m), _clamp7(addr_l)]
    payload.extend(_clamp7(b) for b in data_bytes)
    payload.append(0xF7)
    return bytes(payload)


def _build_xg_effects_sysex(
    effects_cfg: dict[str, Any],
    style_dynamics: Optional[int],
    db: _CachedYamahaDB,
) -> list[bytes]:
    """Emit XG Reverb/Chorus/Variation/Insertion Type SysEx grounded in effects.json."""
    sysex_list: list[bytes] = []

    rev_cfg = effects_cfg.get("reverb") if isinstance(effects_cfg.get("reverb"), dict) else {}
    rev_msb, rev_lsb = db.lookup_effect("reverb_block", rev_cfg, 1, 0)  # Hall 1
    sysex_list.append(_xg_param_change(0x02, 0x01, 0x00, rev_msb, rev_lsb))
    if rev_cfg.get("return") is not None:
        sysex_list.append(_xg_param_change(0x02, 0x01, 0x0C, int(rev_cfg["return"])))

    cho_cfg = effects_cfg.get("chorus") if isinstance(effects_cfg.get("chorus"), dict) else {}
    cho_msb, cho_lsb = db.lookup_effect("chorus_block", cho_cfg, 66, 0)  # Chorus 1
    sysex_list.append(_xg_param_change(0x02, 0x01, 0x20, cho_msb, cho_lsb))
    if cho_cfg.get("return") is not None:
        sysex_list.append(_xg_param_change(0x02, 0x01, 0x2C, int(cho_cfg["return"])))

    var_cfg = (
        effects_cfg.get("variation")
        if isinstance(effects_cfg.get("variation"), dict)
        else effects_cfg.get("variation_dsp")
        if isinstance(effects_cfg.get("variation_dsp"), dict)
        else {}
    )
    var_msb, var_lsb = db.lookup_effect("variation_insertion_block", var_cfg, 1, 0)
    sysex_list.append(_xg_param_change(0x02, 0x01, 0x40, var_msb, var_lsb))
    if var_cfg.get("return") is not None:
        sysex_list.append(_xg_param_change(0x02, 0x01, 0x56, int(var_cfg["return"])))
    if var_cfg.get("connection") is not None:
        sysex_list.append(_xg_param_change(0x02, 0x01, 0x5A, 1 if int(var_cfg["connection"]) else 0))

    dsp_cfg = effects_cfg.get("dsp")
    if isinstance(dsp_cfg, dict) and (dsp_cfg.get("msb") is not None or dsp_cfg.get("name")):
        dsp_msb, dsp_lsb = db.lookup_effect("variation_insertion_block", dsp_cfg, 1, 0)
        slot = max(0, min(3, int(dsp_cfg.get("slot", 0))))
        sysex_list.append(_xg_param_change(0x03, slot, 0x00, dsp_msb, dsp_lsb))
        if dsp_cfg.get("part") is not None:
            part = max(0, min(15, int(dsp_cfg["part"])))
            sysex_list.append(_xg_param_change(0x03, slot, 0x0C, part))

    if style_dynamics is not None:
        dyn = _clamp7(int(style_dynamics))
        # Universal Real Time Master Volume SysEx (F0 7F 7F 04 01 ll mm F7) verified in midi_protocol.json
        sysex_list.append(bytes([0xF0, 0x7F, 0x7F, 0x04, 0x01, 0x00, dyn, 0xF7]))

    return sysex_list


def _default_channels(db: _CachedYamahaDB, indian_mode: bool = False) -> list[ChannelSetup]:
    if indian_mode:
        kit1 = db.find_drum_kit("IndianKit", "StandardKit")
        kit2 = db.find_drum_kit("IndianKit", "StandardKit")
        bass = db.find_voice("MellowFingerBass", "FingerBass")
        gtr = db.find_megavoice("NylonGuitar", "SteelGuitar") or db.find_voice("NylonGuitar", "ClassicGuitar")
        chd2 = db.find_voice("Harmonium1", "Harmonium", "CFX ConcertGrand")
        pad = db.find_voice("NeoWarmPad", "WarmPad")
        phr1 = db.find_voice("Sitar1", "Sitar", "SteelGuitar")
        phr2 = db.find_voice("OrchestralFlute", "Flute")
    else:
        kit1 = db.find_drum_kit("StandardKit", "StandardKit1")
        kit2 = db.find_drum_kit("BrushKit", "StandardKit")
        bass = db.find_voice("MellowFingerBass", "FingerBass")
        gtr = db.find_megavoice("SteelGuitar", "NylonGuitar") or db.find_voice("SteelGuitar", "AcousticGuitar")
        chd2 = db.find_voice("CFX ConcertGrand", "ConcertGrand", "GrandPiano")
        pad = db.find_voice("NeoWarmPad", "WarmPad")
        phr1 = db.find_voice("70sSuitcaseWarm1", "EP", "ElectricPiano")
        phr2 = db.find_voice("KinoStringsWarm", "Strings")

    specs = [
        (8, kit1, 102, 64, 34, 0, True),
        (9, kit2, 88, 64, 36, 0, True),
        (10, bass, 104, 64, 18, 0, False),
        (11, gtr, 84, 48, 44, 10, False),
        (12, chd2, 92, 76, 48, 12, False),
        (13, pad, 68, 64, 72, 24, False),
        (14, phr1, 78, 52, 54, 16, False),
        (15, phr2, 72, 74, 66, 18, False),
    ]
    out: list[ChannelSetup] = []
    for ch, rec, vol, pan, rev, cho, is_drum in specs:
        msb, lsb, pc = int(rec["msb"]), int(rec["lsb"]), int(rec["pc_midi"])
        is_mv = False if is_drum else db.is_megavoice(msb, lsb, pc, str(rec.get("name", "")))
        out.append(
            ChannelSetup(
                channel=ch,
                role=CANONICAL_CHANNEL_NAMES[ch],
                msb=msb,
                lsb=lsb,
                pc_midi=pc,
                volume=vol,
                pan=pan,
                expression=127,
                reverb=rev,
                chorus=cho,
                variation=0,
                voice_name=str(rec.get("name", "")),
                is_drum=is_drum,
                is_megavoice=is_mv,
            )
        )
    return out


def _build_channels(project: dict[str, Any], db: _CachedYamahaDB) -> list[ChannelSetup]:
    indian_mode = bool((project.get("phase2") or {}).get("indian_percussion_mode", False))
    defaults = {c.channel: c for c in _default_channels(db, indian_mode=indian_mode)}
    raw_channels = (project.get("phase5") or {}).get("channels") or []

    parsed: dict[int, ChannelSetup] = {}
    for raw in raw_channels:
        if not isinstance(raw, dict):
            continue
        ch = raw.get("channel")
        if ch is None or not (8 <= int(ch) <= 15):
            continue
        ch_int = int(ch)
        msb = _clamp7(int(raw.get("msb", defaults[ch_int].msb)))
        lsb = _clamp7(int(raw.get("lsb", defaults[ch_int].lsb)))
        pc_midi = _clamp7(int(raw.get("pc_midi", defaults[ch_int].pc_midi)))
        is_drum = bool(raw.get("is_drum", ch_int in (8, 9)))
        voice_name = str(raw.get("voice_name") or "")
        if not voice_name:
            rec = db.kits_by_tuple.get((msb, lsb, pc_midi)) if is_drum else db.voices_by_tuple.get((msb, lsb, pc_midi))
            voice_name = str((rec or {}).get("name") or defaults[ch_int].voice_name)
        is_mv = bool(raw.get("is_megavoice", False)) or (
            not is_drum and db.is_megavoice(msb, lsb, pc_midi, voice_name)
        )
        parsed[ch_int] = ChannelSetup(
            channel=ch_int,
            role=str(raw.get("role") or CANONICAL_CHANNEL_NAMES[ch_int]),
            msb=msb,
            lsb=lsb,
            pc_midi=pc_midi,
            volume=_clamp7(int(raw.get("volume", defaults[ch_int].volume))),
            pan=_clamp7(int(raw.get("pan", defaults[ch_int].pan))),
            expression=_clamp7(int(raw.get("expression", 127))),
            reverb=_clamp7(int(raw.get("reverb", defaults[ch_int].reverb))),
            chorus=_clamp7(int(raw.get("chorus", defaults[ch_int].chorus))),
            variation=_clamp7(int(raw.get("variation", 0))),
            voice_name=voice_name,
            is_drum=is_drum,
            is_megavoice=is_mv,
        )

    for ch_int in range(8, 16):
        if ch_int not in parsed:
            parsed[ch_int] = defaults[ch_int]
    return [parsed[ch] for ch in range(8, 16)]


def _normalize_zone(zone_raw: Optional[dict[str, Any]], fallback: Ctb2Zone) -> Ctb2Zone:
    if not isinstance(zone_raw, dict):
        return fallback.model_copy()
    ntr = str(zone_raw.get("ntr", fallback.ntr))
    if ntr not in ("root-trans", "root-fixed", "guitar"):
        ntr = fallback.ntr
    ntt_rule = str(zone_raw.get("ntt_rule", fallback.ntt_rule))
    if ntr == "guitar" and ntt_rule not in GUITAR_NTT_RULES:
        ntt_rule = "stroke"
    elif ntr != "guitar" and ntt_rule not in STANDARD_NTT_RULES:
        ntt_rule = "melody" if ntr == "root-trans" else "bypass"
    retrigger = str(zone_raw.get("retrigger_rule", fallback.retrigger_rule))
    if retrigger not in (
        "stop",
        "pitch-shift",
        "pitch-shift-to-root",
        "retrigger",
        "retrigger-to-root",
        "note-generator",
    ):
        retrigger = fallback.retrigger_rule
    return Ctb2Zone(
        ntr=ntr,  # type: ignore[arg-type]
        ntt_bass=bool(zone_raw.get("ntt_bass", fallback.ntt_bass)),
        ntt_rule=ntt_rule,
        high_key=max(0, min(11, int(zone_raw.get("high_key", fallback.high_key)))),
        note_low_limit=_clamp7(int(zone_raw.get("note_low_limit", fallback.note_low_limit))),
        note_high_limit=_clamp7(int(zone_raw.get("note_high_limit", fallback.note_high_limit))),
        retrigger_rule=retrigger,  # type: ignore[arg-type]
    )


def _default_rule_for_channel(ch: int, is_drum: bool, use_guitar_ntr: bool = False, guitar_rule: str = "stroke") -> CASMRule:
    if is_drum or ch in (8, 9):
        z = Ctb2Zone(
            ntr="root-fixed",
            ntt_bass=False,
            ntt_rule="bypass",
            high_key=11,
            note_low_limit=0,
            note_high_limit=127,
            retrigger_rule="stop",
        )
        return CASMRule(
            rule_type="Ctb2",
            source_channel=ch,
            name=CANONICAL_CHANNEL_NAMES[ch][:8],
            dest_channel=ch,
            editable=True,
            note_play_mask=FULL_NOTE_PLAY_MASK,
            chord_play_mask=FULL_CHORD_PLAY_MASK,
            source_chord_key=0,
            source_chord_type=0,
            lowest_note_of_middle=0,
            highest_note_of_middle=127,
            low=z,
            middle=z.model_copy(),
            high=z.model_copy(),
        )
    if use_guitar_ntr:
        rule_name = guitar_rule if guitar_rule in GUITAR_NTT_RULES else "stroke"
        low_z = Ctb2Zone(
            ntr="guitar",
            ntt_bass=False,
            ntt_rule="all-purpose",
            high_key=11,
            note_low_limit=28,
            note_high_limit=83,
            retrigger_rule="retrigger",
        )
        mid_z = Ctb2Zone(
            ntr="guitar",
            ntt_bass=False,
            ntt_rule=rule_name,
            high_key=11,
            note_low_limit=28,
            note_high_limit=83,
            retrigger_rule="retrigger",
        )
        high_z = mid_z.model_copy()
        return CASMRule(
            rule_type="Ctb2",
            source_channel=ch,
            name=CANONICAL_CHANNEL_NAMES[ch][:8],
            dest_channel=ch,
            editable=True,
            note_play_mask=FULL_NOTE_PLAY_MASK,
            chord_play_mask=FULL_CHORD_PLAY_MASK,
            source_chord_key=0,
            source_chord_type=0,
            lowest_note_of_middle=0,
            highest_note_of_middle=127,
            low=low_z,
            middle=mid_z,
            high=high_z,
        )
    if ch == 10:  # Bass
        z = Ctb2Zone(
            ntr="root-trans",
            ntt_bass=True,
            ntt_rule="melody",
            high_key=5,
            note_low_limit=28,
            note_high_limit=55,
            retrigger_rule="pitch-shift-to-root",
        )
    elif ch in (11, 12, 13):  # Chord 1/2, Pad
        z = Ctb2Zone(
            ntr="root-trans",
            ntt_bass=False,
            ntt_rule="chord",
            high_key=11,
            note_low_limit=43,
            note_high_limit=84,
            retrigger_rule="pitch-shift",
        )
    else:  # Phrase 1/2
        z = Ctb2Zone(
            ntr="root-trans",
            ntt_bass=False,
            ntt_rule="melody",
            high_key=11,
            note_low_limit=48,
            note_high_limit=96,
            retrigger_rule="pitch-shift",
        )
    return CASMRule(
        rule_type="Ctb2",
        source_channel=ch,
        name=CANONICAL_CHANNEL_NAMES[ch][:8],
        dest_channel=ch,
        editable=True,
        note_play_mask=FULL_NOTE_PLAY_MASK,
        chord_play_mask=FULL_CHORD_PLAY_MASK,
        source_chord_key=0,
        source_chord_type=0,
        lowest_note_of_middle=0,
        highest_note_of_middle=127,
        low=z,
        middle=z.model_copy(),
        high=z.model_copy(),
    )


def _parse_casm_rule(raw: dict[str, Any], ch_map: dict[int, ChannelSetup]) -> Optional[CASMRule]:
    src = raw.get("source_channel", raw.get("channel"))
    if src is None or not (8 <= int(src) <= 15):
        return None
    ch = int(src)
    ch_setup = ch_map.get(ch)
    is_drum = ch_setup.is_drum if ch_setup else ch in (8, 9)
    shorthand_ntr = str(raw.get("ntr", "")).lower()
    use_guitar = (shorthand_ntr == "guitar") or bool(raw.get("guitar_mode", False))
    shorthand_ntt = str(raw.get("ntt_rule", "stroke" if use_guitar else ("bypass" if is_drum else "melody")))
    base = _default_rule_for_channel(ch, is_drum=is_drum, use_guitar_ntr=use_guitar, guitar_rule=shorthand_ntt)

    # Shorthand dict without explicit low/middle/high overrides all three zones cleanly.
    if not any(k in raw for k in ("low", "middle", "high")) and ("ntr" in raw or "ntt_rule" in raw):
        zone_spec = {
            "ntr": shorthand_ntr or base.middle.ntr,
            "ntt_rule": shorthand_ntt,
            "ntt_bass": raw.get("ntt_bass", base.middle.ntt_bass),
            "high_key": raw.get("high_key", base.middle.high_key),
            "note_low_limit": raw.get("note_low_limit", base.middle.note_low_limit),
            "note_high_limit": raw.get("note_high_limit", base.middle.note_high_limit),
            "retrigger_rule": raw.get("retrigger_rule", base.middle.retrigger_rule),
        }
        low_z = _normalize_zone(zone_spec, base.low)
        mid_z = _normalize_zone(zone_spec, base.middle)
        high_z = _normalize_zone(zone_spec, base.high)
    else:
        low_z = _normalize_zone(raw.get("low"), base.low)
        mid_z = _normalize_zone(raw.get("middle"), base.middle)
        high_z = _normalize_zone(raw.get("high"), base.high)

    # Safety: MegaVoice guitar chord track with guitar_rule explicitly requested.
    if ch_setup and ch_setup.is_megavoice and shorthand_ntr == "guitar":
        mid_z = mid_z.model_copy(update={"ntr": "guitar", "ntt_rule": shorthand_ntt if shorthand_ntt in GUITAR_NTT_RULES else "stroke"})

    return CASMRule(
        rule_type="Ctb2",
        source_channel=ch,
        name=str(raw.get("name") or base.name)[:8],
        dest_channel=max(8, min(15, int(raw.get("dest_channel", ch)))),
        editable=bool(raw.get("editable", True)),
        note_play_mask=int(raw.get("note_play_mask", FULL_NOTE_PLAY_MASK)) & FULL_NOTE_PLAY_MASK,
        chord_play_mask=int(raw.get("chord_play_mask", FULL_CHORD_PLAY_MASK)) & FULL_CHORD_PLAY_MASK,
        source_chord_key=max(0, min(11, int(raw.get("source_chord_key", 0)))),
        source_chord_type=max(0, min(34, int(raw.get("source_chord_type", 0)))),
        lowest_note_of_middle=_clamp7(int(raw.get("lowest_note_of_middle", 0))),
        highest_note_of_middle=_clamp7(int(raw.get("highest_note_of_middle", 127))),
        low=low_z,
        middle=mid_z,
        high=high_z,
    )


def _build_casm_segments(
    section_names: list[str],
    channels: list[ChannelSetup],
    raw_casm: list[dict[str, Any]],
) -> list[CASMSegment]:
    ch_map = {c.channel: c for c in channels}

    # Check if raw_casm is already segmented (`[{"sections": [...], "rules": [...]}]`).
    if raw_casm and isinstance(raw_casm[0], dict) and "rules" in raw_casm[0] and "sections" in raw_casm[0]:
        segments: list[CASMSegment] = []
        covered_sections: set[str] = set()
        for seg_raw in raw_casm:
            secs = [str(s) for s in (seg_raw.get("sections") or []) if s in section_names]
            if not secs:
                continue
            rules_by_ch: dict[int, CASMRule] = {}
            for r_raw in seg_raw.get("rules") or []:
                parsed = _parse_casm_rule(r_raw, ch_map) if isinstance(r_raw, dict) else None
                if parsed:
                    rules_by_ch[parsed.source_channel] = parsed
            for ch in range(8, 16):
                if ch not in rules_by_ch:
                    rules_by_ch[ch] = _default_rule_for_channel(ch, is_drum=ch_map[ch].is_drum)
            segments.append(
                CASMSegment(sections=secs, rules=[rules_by_ch[ch] for ch in range(8, 16)])
            )
            covered_sections.update(secs)
        uncovered = [s for s in section_names if s not in covered_sections]
        if uncovered:
            segments.append(
                CASMSegment(
                    sections=uncovered,
                    rules=[_default_rule_for_channel(ch, is_drum=ch_map[ch].is_drum) for ch in range(8, 16)],
                )
            )
        return segments

    # Flat rule list covering all sections.
    rules_by_ch = {}
    for r_raw in raw_casm:
        if isinstance(r_raw, dict):
            parsed = _parse_casm_rule(r_raw, ch_map)
            if parsed:
                rules_by_ch[parsed.source_channel] = parsed
    for ch in range(8, 16):
        if ch not in rules_by_ch:
            # Automatically enable SFF GE guitar mode only if explicitly configured via casm_rules;
            # otherwise default to safe standard chord/melody rules (and MegaVoice clamping protects safety!).
            rules_by_ch[ch] = _default_rule_for_channel(ch, is_drum=ch_map[ch].is_drum)
    return [
        CASMSegment(
            sections=list(section_names),
            rules=[rules_by_ch[ch] for ch in range(8, 16)],
        )
    ]


def _build_ots_presets(
    raw_ots: list[dict[str, Any]],
    channels: list[ChannelSetup],
    db: _CachedYamahaDB,
) -> list[OTSPreset]:
    # Fall back cleanly to 4 authentic PSR-SX920 OTS presets if user/advisor didn't supply all 4.
    piano = db.find_voice("CFX ConcertGrand", "GrandPiano")
    ep = db.find_voice("70sSuitcaseWarm1", "ElectricPiano", "EP")
    pad = db.find_voice("NeoWarmPad", "WarmPad")
    strings = db.find_voice("KinoStringsWarm", "Strings")
    flute = db.find_voice("OrchestralFlute", "Flute")
    ch12 = next((c for c in channels if c.channel == 12), None)

    def _rec_to_part(pname: OTSPartName, ch: int, rec: dict[str, Any], vol: int, rev: int = 48, cho: int = 12) -> OTSPart:
        return OTSPart(
            part_name=pname,
            channel=ch,
            msb=int(rec["msb"]),
            lsb=int(rec["lsb"]),
            pc_midi=int(rec["pc_midi"]),
            volume=vol,
            pan=64,
            expression=127,
            reverb=rev,
            chorus=cho,
            variation=0,
            voice_name=str(rec.get("name", "")),
        )

    lead_voice = piano
    if ch12 and not ch12.is_drum and (ch12.msb, ch12.lsb, ch12.pc_midi) in db.voices_by_tuple:
        lead_voice = db.voices_by_tuple[(ch12.msb, ch12.lsb, ch12.pc_midi)]

    defaults = [
        OTSPreset(
            index=1,
            parts=[
                _rec_to_part("right1", 0, lead_voice, 102, 50, 8),
                _rec_to_part("right2", 1, pad, 62, 74, 24),
                _rec_to_part("right3", 2, strings, 0, 68, 16),
                _rec_to_part("left", 3, pad, 56, 72, 20),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=2,
            parts=[
                _rec_to_part("right1", 0, ep, 104, 54, 20),
                _rec_to_part("right2", 1, pad, 68, 76, 26),
                _rec_to_part("right3", 2, piano, 56, 52, 8),
                _rec_to_part("left", 3, pad, 58, 72, 20),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=3,
            parts=[
                _rec_to_part("right1", 0, flute, 104, 64, 14),
                _rec_to_part("right2", 1, strings, 78, 72, 18),
                _rec_to_part("right3", 2, pad, 60, 74, 24),
                _rec_to_part("left", 3, strings, 64, 72, 18),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=4,
            parts=[
                _rec_to_part("right1", 0, piano, 106, 58, 10),
                _rec_to_part("right2", 1, strings, 84, 74, 20),
                _rec_to_part("right3", 2, ep, 64, 56, 18),
                _rec_to_part("left", 3, strings, 68, 72, 18),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
    ]

    by_idx: dict[int, OTSPreset] = {p.index: p for p in defaults}
    for pos, raw in enumerate(raw_ots[:4]):
        if not isinstance(raw, dict):
            continue
        idx = int(raw.get("index", pos + 1))
        if not (1 <= idx <= 4):
            continue
        raw_parts = raw.get("parts") or []
        parts_by_ch: dict[int, OTSPart] = {}
        for p_idx, rp in enumerate(raw_parts[:4]):
            if not isinstance(rp, dict):
                continue
            pname: OTSPartName = _OTS_PARTS_ORDER[p_idx][0]
            ch = int(rp.get("channel", _OTS_PARTS_ORDER[p_idx][1]))
            ch = max(0, min(15, ch))
            msb = _clamp7(int(rp.get("msb", by_idx[idx].parts[p_idx].msb)))
            lsb = _clamp7(int(rp.get("lsb", by_idx[idx].parts[p_idx].lsb)))
            pc_midi = _clamp7(int(rp.get("pc_midi", by_idx[idx].parts[p_idx].pc_midi)))
            # Resolve valid part name safely.
            rp_name = str(rp.get("part_name", pname))
            if rp_name not in ("right1", "right2", "right3", "left"):
                rp_name = pname
            parts_by_ch[ch] = OTSPart(
                part_name=rp_name,  # type: ignore[arg-type]
                channel=ch,
                msb=msb,
                lsb=lsb,
                pc_midi=pc_midi,
                volume=_clamp7(int(rp.get("volume", by_idx[idx].parts[p_idx].volume))),
                pan=_clamp7(int(rp.get("pan", 64))),
                expression=_clamp7(int(rp.get("expression", 127))),
                reverb=_clamp7(int(rp.get("reverb", 52))),
                chorus=_clamp7(int(rp.get("chorus", 16))),
                variation=_clamp7(int(rp.get("variation", 0))),
                voice_name=str(rp.get("voice_name") or ""),
            )
        final_parts: list[OTSPart] = []
        for p_idx, (pname, default_ch) in enumerate(_OTS_PARTS_ORDER):
            if default_ch in parts_by_ch:
                final_parts.append(parts_by_ch[default_ch])
            elif p_idx < len(by_idx[idx].parts):
                final_parts.append(by_idx[idx].parts[p_idx])
        by_idx[idx] = OTSPreset(
            index=idx,
            parts=final_parts[:4],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        )

    return [by_idx[i] for i in range(1, 5)]


def _normalize_section_notes(
    raw_ch_notes: dict[Any, Any],
    sec_len: int,
    ch_map: dict[int, ChannelSetup],
    guitar_channels: set[int],
    db: _CachedYamahaDB,
) -> list[StyleEvent]:
    """Clamp notes strictly inside [0, sec_len - 1], dedup overlaps, and clamp MegaVoice velocity."""
    if sec_len <= 1:
        return []

    events: list[StyleEvent] = []
    max_tick = sec_len - 1

    for raw_ch_key, note_list in (raw_ch_notes or {}).items():
        try:
            ch = int(raw_ch_key)
        except (TypeError, ValueError):
            continue
        if not (0 <= ch <= 15) or not isinstance(note_list, list):
            continue

        ch_setup = ch_map.get(ch)
        is_mv = bool(ch_setup and ch_setup.is_megavoice and not ch_setup.is_drum)
        is_guitar_ntr = ch in guitar_channels
        mv_safe_max = (
            db.safe_open_velocity_max(ch_setup.msb, ch_setup.lsb, ch_setup.pc_midi, ch_setup.voice_name)
            if (is_mv and ch_setup and not is_guitar_ntr)
            else 127
        )

        # Group notes per pitch so identical overlapping notes are deduplicated safely.
        by_pitch: dict[int, list[tuple[int, int, int]]] = {}
        for nd in note_list:
            if not isinstance(nd, dict):
                continue
            pitch_raw = nd.get("pitch", nd.get("note"))
            if pitch_raw is None:
                continue
            pitch = _clamp7(int(pitch_raw))
            start_raw = int(nd.get("start_tick", 0))
            end_raw = int(nd.get("end_tick", start_raw + 120))
            if start_raw < 0:
                start_raw = 0
            if start_raw >= max_tick:
                continue
            end_tick = min(max_tick, max(start_raw + 1, end_raw))
            vel = _clamp7(int(nd.get("velocity", 80)))
            if is_mv and not is_guitar_ntr:
                lo_vel = min(20, mv_safe_max)
                vel = max(lo_vel, min(mv_safe_max, vel))
            else:
                vel = max(1, vel)
            by_pitch.setdefault(pitch, []).append((start_raw, end_tick, vel))

        for pitch, items in sorted(by_pitch.items()):
            # Sort by start tick ascending, velocity descending so duplicates keep stronger hit.
            items.sort(key=lambda t: (t[0], -t[2]))
            deduped: list[tuple[int, int, int]] = []
            for start_tick, end_tick, vel in items:
                if deduped:
                    prev_start, prev_end, prev_vel = deduped[-1]
                    if start_tick == prev_start:
                        # Exact same start tick & pitch: keep stronger (first) note, extend end if shorter.
                        if end_tick > prev_end:
                            deduped[-1] = (prev_start, end_tick, prev_vel)
                        continue
                    if prev_end >= start_tick:
                        # Trim previous overlapping note cleanly before new attack.
                        trimmed_end = max(prev_start + 1, start_tick - 1)
                        if trimmed_end >= start_tick:
                            # Adjacent ticks (prev_start == start_tick - 1): release at start_tick (codec orders note_off before note_on).
                            trimmed_end = start_tick
                        deduped[-1] = (prev_start, trimmed_end, prev_vel)
                deduped.append((start_tick, end_tick, vel))

            for start_tick, end_tick, vel in deduped:
                events.append(
                    StyleEvent(tick=start_tick, event_type="note_on", channel=ch, note=pitch, velocity=vel)
                )
                events.append(
                    StyleEvent(tick=end_tick, event_type="note_off", channel=ch, note=pitch, velocity=0)
                )

    events.sort(key=lambda e: (e.tick, 0 if e.event_type == "note_off" else 1, e.channel or 0, e.note or 0))
    return events


def build_style_document(
    project: dict[str, Any],
    db_dir: Union[str, Path] = DEFAULT_DB_DIR,
) -> StyleDocument:
    """Build a complete hardware-ready ``StyleDocument`` from a ``ProjectState`` dict."""
    db = _get_db(db_dir)
    p1 = project.get("phase1") or {}
    p3 = project.get("phase3") or {}
    p4 = project.get("phase4") or {}
    p5 = project.get("phase5") or {}

    bpm = max(20.0, min(300.0, float(p1.get("bpm") or 120.0)))
    ts_num = max(1, min(32, int(p1.get("time_sig_num") or 4)))
    ts_denom = int(p1.get("time_sig_denom") or 4)
    if ts_denom not in (1, 2, 4, 8, 16, 32):
        ts_denom = 4
    key_sf = max(-7, min(7, int(p1.get("key_sig_sf") or 0)))
    key_mi = 1 if int(p1.get("key_sig_mi") or 0) else 0
    tpb = ticks_per_bar(ts_num, ts_denom, DEFAULT_PPQ)

    channels = _build_channels(project, db)
    ch_map = {c.channel: c for c in channels}

    # Resolve bar lengths for all 15 canonical musical sections.
    bars_by_section: dict[str, int] = {
        name: (1 if name.startswith("Fill In") else 4) for name in CANONICAL_MUSICAL_SECTIONS
    }
    for sec_cfg in p3.get("sections") or []:
        if isinstance(sec_cfg, dict) and sec_cfg.get("name") in bars_by_section:
            bars_by_section[sec_cfg["name"]] = max(1, min(16, int(sec_cfg.get("bars") or bars_by_section[sec_cfg["name"]])))

    section_names = list(CANONICAL_MUSICAL_SECTIONS)
    casm_segments = _build_casm_segments(section_names, channels, p5.get("casm_rules") or [])

    guitar_chs_by_section: dict[str, set[int]] = {}
    for seg in casm_segments:
        g_chs = {
            r.source_channel
            for r in seg.rules
            if r.low.ntr == "guitar" or r.middle.ntr == "guitar" or r.high.ntr == "guitar"
        }
        for sname in seg.sections:
            guitar_chs_by_section.setdefault(sname, set()).update(g_chs)

    raw_sec_notes = p4.get("section_notes") or {}
    sections: list[StyleSection] = []
    for sname in section_names:
        bars = bars_by_section[sname]
        sec_len = bars * tpb
        events = _normalize_section_notes(
            raw_sec_notes.get(sname) or {},
            sec_len,
            ch_map,
            guitar_chs_by_section.get(sname, set()),
            db,
        )
        sections.append(StyleSection(name=sname, bars=bars, events=events, length_ticks=sec_len))

    effects_cfg = p5.get("effects") if isinstance(p5.get("effects"), dict) else {}
    style_dynamics = p5.get("style_dynamics")
    sint_sysex = _build_xg_effects_sysex(
        effects_cfg,
        int(style_dynamics) if style_dynamics is not None else None,
        db,
    )
    ots_presets = _build_ots_presets(p5.get("ots_presets") or [], channels, db)

    genre_label = str(p5.get("genre") or p3.get("genre") or "Pop")
    mdb_record = MDBRecord(
        tempo_bpm=bpm,
        time_num=ts_num,
        time_denom=ts_denom,
        song=str(project.get("name") or "Untitled Style"),
        genre=genre_label.replace("_", " ").title(),
        keyword1="PSR-SX920",
        keyword2="Indian" if (project.get("phase2") or {}).get("indian_percussion_mode") else "StyleStudio",
    )

    return StyleDocument(
        name=str(project.get("name") or "Untitled Style"),
        tempo_bpm=bpm,
        time_sig_num=ts_num,
        time_sig_denom=ts_denom,
        key_sig_sf=key_sf,
        key_sig_mi=key_mi,
        ppq=DEFAULT_PPQ,
        format_version="SFF2",
        channels=channels,
        sections=sections,
        casm_segments=casm_segments,
        ots_presets=ots_presets,
        mdb_records=[mdb_record],
        prologue_sysex=[XG_SYSTEM_ON_SYSEX],
        sint_sysex=sint_sysex,
    )


def style_document_to_smf0(style: StyleDocument) -> bytes:
    """Export a ``StyleDocument`` as a standard playable SMF Format 0 ``.mid`` via ``mido``."""
    import io

    mid = mido.MidiFile(type=0, ticks_per_beat=style.ppq)
    track = mido.MidiTrack()
    mid.tracks.append(track)

    us_per_qn = int(round(60_000_000 / style.tempo_bpm))
    abs_msgs: list[tuple[int, int, mido.MetaMessage | mido.Message]] = [
        (0, 0, mido.MetaMessage("track_name", name=style.name, time=0)),
        (0, 1, mido.Message("sysex", data=list(XG_SYSTEM_ON_SYSEX[1:-1]), time=0)),
        (0, 2, mido.MetaMessage("set_tempo", tempo=us_per_qn, time=0)),
        (
            0,
            3,
            mido.MetaMessage(
                "time_signature",
                numerator=style.time_sig_num,
                denominator=style.time_sig_denom,
                clocks_per_click=24,
                notated_32nd_notes_per_beat=8,
                time=0,
            ),
        ),
    ]
    for sx in style.sint_sysex:
        if len(sx) >= 3:
            body = sx[1:-1] if sx.startswith(b"\xF0") and sx.endswith(b"\xF7") else sx
            abs_msgs.append((0, 4, mido.Message("sysex", data=list(body), time=0)))

    for ch_setup in sorted(style.channels, key=lambda c: c.channel):
        ch = ch_setup.channel
        for order, msg in enumerate(
            [
                mido.Message("control_change", channel=ch, control=0, value=ch_setup.msb, time=0),
                mido.Message("control_change", channel=ch, control=32, value=ch_setup.lsb, time=0),
                mido.Message("program_change", channel=ch, program=ch_setup.pc_midi, time=0),
                mido.Message("control_change", channel=ch, control=7, value=ch_setup.volume, time=0),
                mido.Message("control_change", channel=ch, control=10, value=ch_setup.pan, time=0),
                mido.Message("control_change", channel=ch, control=11, value=ch_setup.expression, time=0),
                mido.Message("control_change", channel=ch, control=91, value=ch_setup.reverb, time=0),
                mido.Message("control_change", channel=ch, control=93, value=ch_setup.chorus, time=0),
                mido.Message("control_change", channel=ch, control=94, value=ch_setup.variation, time=0),
            ]
        ):
            abs_msgs.append((0, 10 + order, msg))

    tpb = ticks_per_bar(style.time_sig_num, style.time_sig_denom, style.ppq)
    cursor = 0
    seq = 100
    for sec in style.sections:
        if sec.name == "SInt":
            continue
        sec_len = sec.length_ticks if sec.length_ticks is not None else sec.bars * tpb
        abs_msgs.append((cursor, 20, mido.MetaMessage("marker", text=sec.name, time=0)))
        for ev in sec.events:
            seq += 1
            tick = cursor + max(0, ev.tick)
            if ev.event_type == "note_on" and ev.channel is not None and ev.note is not None:
                abs_msgs.append(
                    (
                        tick,
                        40,
                        mido.Message("note_on", channel=ev.channel, note=ev.note, velocity=ev.velocity or 0, time=0),
                    )
                )
            elif ev.event_type == "note_off" and ev.channel is not None and ev.note is not None:
                abs_msgs.append(
                    (
                        tick,
                        30,
                        mido.Message("note_off", channel=ev.channel, note=ev.note, velocity=ev.velocity or 0, time=0),
                    )
                )
        cursor += max(0, sec_len)

    abs_msgs.append((cursor, 999, mido.MetaMessage("end_of_track", time=0)))
    abs_msgs.sort(key=lambda item: (item[0], item[1]))

    prev = 0
    for abs_tick, _prio, msg in abs_msgs:
        msg.time = max(0, abs_tick - prev)
        track.append(msg)
        prev = max(prev, abs_tick)

    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()


def compile_and_validate(
    project: dict[str, Any],
    out_dir: Union[str, Path],
    db_dir: Union[str, Path] = DEFAULT_DB_DIR,
) -> dict[str, Any]:
    """Compile `.S920.sty`, `.mid`, and `.sxproj.json`, then run full PSR-SX920 validation."""
    target_dir = Path(out_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    slug = _safe_slug(str(project.get("name") or project.get("id") or "PSR_SX920_Style"))

    style_doc = build_style_document(project, db_dir=db_dir)
    sty_bytes = write_sff2(style_doc)
    mid_bytes = style_document_to_smf0(style_doc)
    report = validate_sff2(sty_bytes, db_dir=db_dir)

    sty_path = target_dir / f"{slug}.S920.sty"
    mid_path = target_dir / f"{slug}.mid"
    sxproj_path = target_dir / f"{slug}.sxproj.json"

    sty_path.write_bytes(sty_bytes)
    mid_path.write_bytes(mid_bytes)

    compiled_at = datetime.now(timezone.utc).isoformat()
    sxproj_payload = {
        "schema_version": "0.5.0",
        "compiled_at": compiled_at,
        "project": project,
        "style_document": style_doc.model_dump(mode="json"),
        "validation_report": report.model_dump(mode="json"),
    }
    sxproj_path.write_text(json.dumps(sxproj_payload, indent=2, ensure_ascii=False), encoding="utf-8")

    return {
        "sty_path": str(sty_path),
        "mid_path": str(mid_path),
        "sxproj_path": str(sxproj_path),
        "sty_filename": sty_path.name,
        "mid_filename": mid_path.name,
        "sxproj_filename": sxproj_path.name,
        "sty_size_bytes": len(sty_bytes),
        "mid_size_bytes": len(mid_bytes),
        "compiled_at": compiled_at,
        "validation_report": report.model_dump(mode="json"),
    }
