"""Generate two hardware-ready PSR-SX920 `.S920.sty` demo styles from the official DB.

Styles generated:
- ``data/samples/WorshipBallad_4_4.S920.sty`` (4/4, 74 BPM, all 15 musical sections + SInt)
- ``data/samples/IndianDevotional_6_8.S920.sty`` (6/8 Dadra, 92 BPM, all 15 musical sections + SInt)

All MSB/LSB/PC tuples and drum kit note numbers are looked up programmatically from
``data/yamaha_sx920/voices.json``, ``drum_kits.json``, and ``megavoice_maps.json``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.models.schemas import (
    CANONICAL_CHANNEL_NAMES,
    CANONICAL_MUSICAL_SECTIONS,
    DEFAULT_PPQ,
    FULL_CHORD_PLAY_MASK,
    FULL_NOTE_PLAY_MASK,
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

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"
DEFAULT_SAMPLES_DIR = REPO_ROOT / "data" / "samples"


# ---------------------------------------------------------------------------
# Authentic PSR-SX920 DB Lookup Helpers
# ---------------------------------------------------------------------------


class _DBLookup:
    def __init__(self, db_dir: Path = DEFAULT_DB_DIR) -> None:
        self.voices: list[dict[str, Any]] = json.loads((db_dir / "voices.json").read_text("utf-8"))
        self.drum_kits: list[dict[str, Any]] = json.loads((db_dir / "drum_kits.json").read_text("utf-8"))
        self.megavoices: list[dict[str, Any]] = json.loads((db_dir / "megavoice_maps.json").read_text("utf-8"))
        self._mv_tuples = {(m["msb"], m["lsb"], m["pc_midi"]) for m in self.megavoices}

    def voice(self, *preferred_names: str, prefer_non_mega: bool = True) -> dict[str, Any]:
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
        raise KeyError(f"Could not find PSR-SX920 voice matching any of {preferred_names}")

    def megavoice(self, *preferred_names: str) -> dict[str, Any]:
        for name in preferred_names:
            target = name.lower()
            matches = [
                v
                for v in self.voices
                if v["name"].lower() == target and (v["msb"], v["lsb"], v["pc_midi"]) in self._mv_tuples
            ]
            if matches:
                return matches[0]
        for name in preferred_names:
            target = name.lower()
            matches = [
                v
                for v in self.voices
                if target in v["name"].lower() and (v["msb"], v["lsb"], v["pc_midi"]) in self._mv_tuples
            ]
            if matches:
                return matches[0]
        raise KeyError(f"Could not find PSR-SX920 MegaVoice matching any of {preferred_names}")

    def drum_kit(self, *preferred_names: str) -> dict[str, Any]:
        for name in preferred_names:
            target = name.lower()
            exact = [d for d in self.drum_kits if d["name"].lower() == target and d.get("notes")]
            if exact:
                return exact[0]
        for name in preferred_names:
            target = name.lower()
            partial = [d for d in self.drum_kits if target in d["name"].lower() and d.get("notes")]
            if partial:
                return partial[0]
        raise KeyError(f"Could not find mapped PSR-SX920 drum kit matching any of {preferred_names}")

    @staticmethod
    def verify_drum_note(kit: dict[str, Any], midi_note: int, expected_substring: str = "") -> int:
        info = kit["notes"].get(str(midi_note))
        if info is None:
            raise KeyError(f"Drum kit {kit['name']} has no mapping for MIDI note {midi_note}")
        if expected_substring and expected_substring.lower() not in info["sound_name"].lower():
            raise ValueError(
                f"Drum kit {kit['name']} note {midi_note} is '{info['sound_name']}', "
                f"expected substring '{expected_substring}'"
            )
        return midi_note


# ---------------------------------------------------------------------------
# Musical Event Builder Helpers (guaranteed zero hanging notes)
# ---------------------------------------------------------------------------


def _add_note(
    events: list[StyleEvent],
    ch: int,
    note: int,
    start_tick: int,
    duration_ticks: int,
    velocity: int,
    section_len: int,
) -> None:
    if start_tick < 0 or start_tick >= section_len - 1:
        return
    end_tick = min(start_tick + max(20, duration_ticks), section_len - 1)
    if end_tick <= start_tick:
        return
    vel = max(1, min(127, int(velocity)))
    n = max(0, min(127, int(note)))
    events.append(StyleEvent(tick=start_tick, event_type="note_on", channel=ch, note=n, velocity=vel))
    events.append(StyleEvent(tick=end_tick, event_type="note_off", channel=ch, note=n, velocity=0))


def _add_chord(
    events: list[StyleEvent],
    ch: int,
    notes: list[int],
    start_tick: int,
    duration_ticks: int,
    velocity: int,
    section_len: int,
    strum_ticks: int = 0,
) -> None:
    for idx, n in enumerate(notes):
        offset = idx * strum_ticks
        _add_note(events, ch, n, start_tick + offset, duration_ticks - offset, velocity, section_len)


def _ch_setup(
    ch: int,
    rec: dict[str, Any],
    *,
    volume: int,
    pan: int = 64,
    expression: int = 127,
    reverb: int = 40,
    chorus: int = 0,
    variation: int = 0,
    is_drum: bool = False,
    is_megavoice: bool = False,
) -> ChannelSetup:
    return ChannelSetup(
        channel=ch,
        role=CANONICAL_CHANNEL_NAMES[ch],
        msb=int(rec["msb"]),
        lsb=int(rec["lsb"]),
        pc_midi=int(rec["pc_midi"]),
        volume=volume,
        pan=pan,
        expression=expression,
        reverb=reverb,
        chorus=chorus,
        variation=variation,
        voice_name=str(rec["name"]),
        is_drum=is_drum,
        is_megavoice=is_megavoice,
    )


def _ots_part(
    part_name: OTSPartName,
    channel: int,
    rec: dict[str, Any],
    *,
    volume: int,
    pan: int = 64,
    reverb: int = 44,
    chorus: int = 12,
    variation: int = 0,
) -> OTSPart:
    return OTSPart(
        part_name=part_name,
        channel=channel,
        msb=int(rec["msb"]),
        lsb=int(rec["lsb"]),
        pc_midi=int(rec["pc_midi"]),
        volume=volume,
        pan=pan,
        expression=127,
        reverb=reverb,
        chorus=chorus,
        variation=variation,
        voice_name=str(rec["name"]),
    )


def _make_standard_casm(
    sections: list[str],
    guitar_channels: set[int] | None = None,
    guitar_rule: str = "arpeggio",
) -> list[CASMSegment]:
    guitar_chs = guitar_channels or set()
    rules: list[CASMRule] = []
    for ch in range(8, 16):
        is_drum = ch in (8, 9)
        is_bass = ch == 10
        is_guitar = ch in guitar_chs
        if is_drum:
            zone = Ctb2Zone(
                ntr="root-fixed",
                ntt_bass=False,
                ntt_rule="bypass",
                high_key=11,
                note_low_limit=0,
                note_high_limit=127,
                retrigger_rule="stop",
            )
            low_z, mid_z, high_z = zone, zone.model_copy(), zone.model_copy()
        elif is_guitar:
            low_z = Ctb2Zone(
                ntr="guitar",
                ntt_bass=False,
                ntt_rule="all-purpose",
                high_key=11,
                note_low_limit=28,
                note_high_limit=96,
                retrigger_rule="pitch-shift",
            )
            mid_z = Ctb2Zone(
                ntr="guitar",
                ntt_bass=False,
                ntt_rule=guitar_rule,
                high_key=11,
                note_low_limit=28,
                note_high_limit=96,
                retrigger_rule="pitch-shift",
            )
            high_z = Ctb2Zone(
                ntr="guitar",
                ntt_bass=False,
                ntt_rule="stroke" if guitar_rule == "arpeggio" else "arpeggio",
                high_key=11,
                note_low_limit=28,
                note_high_limit=96,
                retrigger_rule="pitch-shift",
            )
        elif is_bass:
            zone = Ctb2Zone(
                ntr="root-trans",
                ntt_bass=True,
                ntt_rule="melody",
                high_key=11,
                note_low_limit=28,
                note_high_limit=67,
                retrigger_rule="pitch-shift-to-root",
            )
            low_z, mid_z, high_z = zone, zone.model_copy(), zone.model_copy()
        elif ch in (12, 13):  # Chord 2 / Pad
            zone = Ctb2Zone(
                ntr="root-trans",
                ntt_bass=False,
                ntt_rule="chord",
                high_key=11,
                note_low_limit=43,
                note_high_limit=91,
                retrigger_rule="pitch-shift",
            )
            low_z, mid_z, high_z = zone, zone.model_copy(), zone.model_copy()
        else:  # Chord 1 (non-guitar) / Phrase 1 / Phrase 2
            zone = Ctb2Zone(
                ntr="root-trans",
                ntt_bass=False,
                ntt_rule="melody",
                high_key=11,
                note_low_limit=48,
                note_high_limit=96,
                retrigger_rule="pitch-shift",
            )
            low_z, mid_z, high_z = zone, zone.model_copy(), zone.model_copy()

        rules.append(
            CASMRule(
                rule_type="Ctb2",
                source_channel=ch,
                name=CANONICAL_CHANNEL_NAMES[ch],
                dest_channel=ch,
                editable=True,
                note_play_mask=FULL_NOTE_PLAY_MASK,
                chord_play_mask=FULL_CHORD_PLAY_MASK,
                source_chord_key=0,  # C
                source_chord_type=0,  # Maj
                lowest_note_of_middle=36,
                highest_note_of_middle=84,
                low=low_z,
                middle=mid_z,
                high=high_z,
                trailing_bytes=b"\x00" * 7,
            )
        )
    return [CASMSegment(sections=sections, rules=rules)]


# ---------------------------------------------------------------------------
# Demo 1: WorshipBallad_4_4 (4/4, 74 BPM, C Major)
# ---------------------------------------------------------------------------


def build_worship_ballad_4_4(db_dir: Path = DEFAULT_DB_DIR) -> StyleDocument:
    db = _DBLookup(db_dir)
    q = DEFAULT_PPQ  # 1920 ticks = 1 quarter note
    tpb = ticks_per_bar(4, 4, q)  # 7680 ticks = 1 bar

    std_kit = db.drum_kit("StandardKit", "StandardKit1")
    brush_kit = db.drum_kit("BrushKit", "RealBrushesKit")
    bass = db.voice("MellowFingerBass")
    gtr_mv = db.megavoice("SteelGuitar", "NylonGuitar")
    piano = db.voice("CFX ConcertGrand")
    pad = db.voice("NeoWarmPad")
    ep = db.voice("70sSuitcaseWarm1")
    strings = db.voice("KinoStringsWarm", "KinoStrings")
    flute = db.voice("OrchestralFlute", "JazzFlute")
    steel_sa = db.voice("SteelAcousticFinger")

    # Verify StandardKit drum key numbers directly against drum_kits.json
    kick = db.verify_drum_note(std_kit, 36, "Kick")
    sidestick = db.verify_drum_note(std_kit, 37, "Side Stick")
    snare = db.verify_drum_note(std_kit, 38, "Snare")
    hh_closed = db.verify_drum_note(std_kit, 42, "Hi-Hat Closed")
    hh_open = db.verify_drum_note(std_kit, 46, "Hi-Hat Open")
    low_tom = db.verify_drum_note(std_kit, 45, "Low Tom")
    mid_tom_l = db.verify_drum_note(std_kit, 47, "Mid Tom")
    mid_tom_h = db.verify_drum_note(std_kit, 48, "Mid Tom")
    crash = db.verify_drum_note(std_kit, 49, "Crash")
    hi_tom = db.verify_drum_note(std_kit, 50, "High Tom")
    ride = db.verify_drum_note(std_kit, 51, "Ride")
    tamb = db.verify_drum_note(std_kit, 54, "Tambourine")

    # Verify BrushKit notes
    br_kick = db.verify_drum_note(brush_kit, 36)
    br_snare = db.verify_drum_note(brush_kit, 38)
    br_hat = db.verify_drum_note(brush_kit, 42)
    br_tamb = db.verify_drum_note(brush_kit, 54)

    channels = [
        _ch_setup(8, std_kit, volume=102, pan=64, reverb=32, chorus=0, is_drum=True),
        _ch_setup(9, brush_kit, volume=76, pan=60, reverb=38, chorus=0, is_drum=True),
        _ch_setup(10, bass, volume=98, pan=64, reverb=16, chorus=0),
        _ch_setup(11, gtr_mv, volume=86, pan=48, reverb=46, chorus=12, is_megavoice=True),
        _ch_setup(12, piano, volume=94, pan=72, reverb=54, chorus=8),
        _ch_setup(13, pad, volume=72, pan=64, reverb=78, chorus=28),
        _ch_setup(14, ep, volume=78, pan=82, reverb=58, chorus=22),
        _ch_setup(15, strings, volume=74, pan=56, reverb=72, chorus=18),
    ]

    # Source chords in C major (C: [48,52,55,60,64,67])
    c_piano = [48, 55, 60, 64, 67]
    c_pad = [48, 55, 64, 67]
    c_gtr_arp = [48, 55, 60, 64, 67, 64, 60, 55]

    section_bars: dict[str, int] = {
        "Intro A": 2,
        "Intro B": 4,
        "Intro C": 4,
        "Main A": 2,
        "Main B": 2,
        "Main C": 4,
        "Main D": 4,
        "Fill In AA": 1,
        "Fill In BB": 1,
        "Fill In CC": 1,
        "Fill In DD": 1,
        "Fill In BA": 1,
        "Ending A": 2,
        "Ending B": 4,
        "Ending C": 4,
    }

    sections: list[StyleSection] = []
    for name in CANONICAL_MUSICAL_SECTIONS:
        bars = section_bars[name]
        sec_len = bars * tpb
        evs: list[StyleEvent] = []

        if name in ("Main A", "Main B", "Main C", "Main D"):
            level = {"Main A": 1, "Main B": 2, "Main C": 3, "Main D": 4}[name]
            for b in range(bars):
                bs = b * tpb

                # Ch 14 Pad — sustained atmospheric bed
                _add_chord(evs, 13, c_pad, bs, tpb - 80, 54 + level * 7, sec_len)

                # Ch 13 Piano — expressive worship ballad voicings
                if level == 1:
                    _add_chord(evs, 12, c_piano, bs, q * 2 - 60, 66, sec_len, strum_ticks=25)
                    _add_chord(evs, 12, [55, 60, 64], bs + q * 2, q * 2 - 60, 58, sec_len, strum_ticks=20)
                else:
                    for beat in range(4):
                        vel = 74 + level * 5 if beat in (0, 2) else 62 + level * 4
                        voicing = c_piano if beat == 0 else [55, 60, 64, 67]
                        _add_chord(evs, 12, voicing, bs + beat * q, q - 60, vel, sec_len, strum_ticks=15)

                # Ch 11 Bass — warm root + fifth anchoring
                _add_note(evs, 10, 36, bs, int(q * 1.9), 84 + level * 4, sec_len)
                if level >= 2:
                    _add_note(evs, 10, 43, bs + q * 2, q - 60, 74 + level * 4, sec_len)
                    _add_note(evs, 10, 36, bs + q * 3, q - 60, 78 + level * 4, sec_len)
                else:
                    _add_note(evs, 10, 43, bs + q * 2, int(q * 1.9), 70, sec_len)

                # Ch 12 SteelGuitar MegaVoice (SFF GE ntr='guitar', safe velocity <= 58)
                if level >= 2:
                    for eighth in range(8):
                        note = c_gtr_arp[eighth]
                        vel = 54 if eighth % 2 == 0 else 44
                        _add_note(evs, 11, note, bs + eighth * (q // 2), (q // 2) - 40, vel, sec_len)

                # Ch 15 EP shimmer (Main B/C/D)
                if level >= 2:
                    ep_pat = [72, 67, 64, 67] if b % 2 == 0 else [74, 72, 67, 64]
                    for beat, note in enumerate(ep_pat):
                        _add_note(evs, 14, note, bs + beat * q + (q // 2 if beat % 2 else 0), q - 80, 56 + level * 4, sec_len)

                # Ch 16 Strings swell (Main C/D)
                if level >= 3:
                    high_line = [72, 76] if b % 2 == 0 else [74, 79]
                    _add_note(evs, 15, high_line[0], bs, q * 2 - 80, 62 + level * 5, sec_len)
                    _add_note(evs, 15, high_line[1], bs + q * 2, q * 2 - 80, 66 + level * 5, sec_len)

                # Ch 9 StandardKit + Ch 10 BrushKit
                if level == 1:
                    _add_note(evs, 8, kick, bs, q // 2, 78, sec_len)
                    _add_note(evs, 8, sidestick, bs + q * 2, q // 3, 66, sec_len)
                    _add_note(evs, 9, br_hat, bs + q, q // 4, 48, sec_len)
                    _add_note(evs, 9, br_hat, bs + q * 3, q // 4, 52, sec_len)
                elif level == 2:
                    _add_note(evs, 8, kick, bs, q // 2, 92, sec_len)
                    _add_note(evs, 8, kick, bs + q * 2 + q // 2, q // 3, 76, sec_len)
                    _add_note(evs, 8, sidestick, bs + q, q // 3, 74, sec_len)
                    _add_note(evs, 8, sidestick, bs + q * 3, q // 3, 78, sec_len)
                    for e in range(8):
                        _add_note(evs, 8, hh_closed, bs + e * (q // 2), q // 4, 62 if e % 2 == 0 else 48, sec_len)
                    _add_note(evs, 9, br_snare, bs + q, q // 2, 54, sec_len)
                    _add_note(evs, 9, br_snare, bs + q * 3, q // 2, 56, sec_len)
                elif level == 3:
                    if b == 0:
                        _add_note(evs, 8, crash, bs, q * 2, 86, sec_len)
                    for kt in (0, int(q * 1.5), q * 2, int(q * 3.5)):
                        _add_note(evs, 8, kick, bs + kt, q // 2, 98 if kt in (0, q * 2) else 80, sec_len)
                    _add_note(evs, 8, snare, bs + q, q // 2, 90, sec_len)
                    _add_note(evs, 8, snare, bs + q * 3, q // 2, 94, sec_len)
                    for e in range(8):
                        hit = hh_open if (e == 7 and b % 2 == 1) else hh_closed
                        _add_note(evs, 8, hit, bs + e * (q // 2), q // 3, 74 if e % 2 == 0 else 56, sec_len)
                    _add_note(evs, 9, br_tamb, bs + q, q // 3, 62, sec_len)
                    _add_note(evs, 9, br_tamb, bs + q * 3, q // 3, 64, sec_len)
                else:  # Main D peak
                    if b == 0:
                        _add_note(evs, 8, crash, bs, q * 2, 98, sec_len)
                    for kt in (0, int(q * 1.5), q * 2, int(q * 2.5)):
                        _add_note(evs, 8, kick, bs + kt, q // 2, 108 if kt == 0 else 92, sec_len)
                    _add_note(evs, 8, snare, bs + q, q // 2, 104, sec_len)
                    _add_note(evs, 8, snare, bs + q * 3, q // 2, 106, sec_len)
                    for e in range(8):
                        _add_note(evs, 8, ride, bs + e * (q // 2), q // 2, 82 if e % 2 == 0 else 64, sec_len)
                    _add_note(evs, 8, tamb, bs + q, q // 3, 70, sec_len)
                    _add_note(evs, 8, tamb, bs + q * 3, q // 3, 72, sec_len)
                    if b == bars - 1:
                        _add_note(evs, 8, mid_tom_h, bs + q * 3 + q // 2, q // 4, 88, sec_len)
                    _add_note(evs, 9, br_kick, bs, q // 2, 66, sec_len)

        elif name.startswith("Fill In"):
            if name == "Fill In BA":
                # Classic Yamaha Break: dramatic hit + airy breath before next beat 1
                _add_note(evs, 8, crash, 0, q * 2, 102, sec_len)
                _add_note(evs, 8, kick, 0, q // 2, 104, sec_len)
                _add_note(evs, 10, 36, 0, q * 2, 96, sec_len)
                _add_chord(evs, 12, c_piano, 0, q * 2, 84, sec_len, strum_ticks=20)
                _add_chord(evs, 13, c_pad, 0, q * 3, 66, sec_len)
                _add_note(evs, 8, snare, q * 3 + q // 2, q // 4, 84, sec_len)
            else:
                intensity = {"Fill In AA": 1, "Fill In BB": 2, "Fill In CC": 3, "Fill In DD": 4}[name]
                _add_note(evs, 8, kick, 0, q // 2, 88 + intensity * 4, sec_len)
                _add_note(evs, 10, 36, 0, q * 2, 84 + intensity * 4, sec_len)
                _add_chord(evs, 12, c_piano, 0, q * 2, 72 + intensity * 4, sec_len)
                _add_chord(evs, 13, c_pad, 0, sec_len - 80, 62 + intensity * 4, sec_len)
                toms = [snare, hi_tom, mid_tom_h, mid_tom_l, low_tom, snare]
                step = q // 2
                for idx in range(2, 8):
                    drum = toms[(idx - 2) % len(toms)]
                    vel = 68 + idx * 5 + intensity * 2
                    _add_note(evs, 8, drum, idx * step, step - 40, min(116, vel), sec_len)
                _add_note(evs, 8, kick, q * 3 + step, q // 4, 96, sec_len)

        elif name.startswith("Intro"):
            for b in range(bars):
                bs = b * tpb
                _add_chord(evs, 13, c_pad, bs, tpb - 80, 56 + b * 4, sec_len)
                _add_chord(evs, 12, c_piano, bs, q * 2 - 60, 68, sec_len, strum_ticks=30)
                _add_note(evs, 10, 36, bs, q * 3, 78, sec_len)
                _add_note(evs, 14, 72 - b * 2 if b < 2 else 67, bs + q, q * 2 - 60, 62, sec_len)
                if name in ("Intro B", "Intro C"):
                    _add_note(evs, 15, 76 if b % 2 == 0 else 72, bs, q * 3, 64, sec_len)
                    _add_note(evs, 8, kick, bs, q // 2, 80, sec_len)
                    _add_note(evs, 8, hh_closed, bs + q, q // 3, 52, sec_len)
                    _add_note(evs, 8, sidestick, bs + q * 2, q // 3, 68, sec_len)
                    _add_note(evs, 8, hh_closed, bs + q * 3, q // 3, 56, sec_len)
                if name == "Intro C":
                    for e in range(4):
                        _add_note(evs, 11, c_gtr_arp[e], bs + e * q, q - 60, 52, sec_len)
            # Pickup hit into Main on final beat of Intro
            _add_note(evs, 8, snare, sec_len - q // 2, q // 4, 82, sec_len)

        else:  # Ending A / B / C
            for b in range(bars):
                bs = b * tpb
                is_final = b == bars - 1
                if is_final:
                    _add_chord(evs, 13, c_pad, bs, tpb - 120, 58, sec_len)
                    _add_chord(evs, 12, c_piano, bs, tpb - 120, 66, sec_len, strum_ticks=40)
                    _add_note(evs, 10, 36, bs, tpb - 120, 80, sec_len)
                    _add_note(evs, 11, 60, bs, tpb - 120, 48, sec_len)
                    _add_note(evs, 15, 72, bs, tpb - 120, 60, sec_len)
                    _add_note(evs, 8, crash, bs, q * 3, 76, sec_len)
                    _add_note(evs, 8, kick, bs, q, 82, sec_len)
                else:
                    _add_chord(evs, 13, c_pad, bs, tpb - 80, 60, sec_len)
                    _add_chord(evs, 12, c_piano, bs, q * 2 - 60, 68, sec_len, strum_ticks=20)
                    _add_chord(evs, 12, [55, 60, 64], bs + q * 2, q * 2 - 60, 62, sec_len, strum_ticks=20)
                    _add_note(evs, 10, 36, bs, q * 2 - 60, 82, sec_len)
                    _add_note(evs, 10, 43, bs + q * 2, q * 2 - 60, 76, sec_len)
                    _add_note(evs, 8, kick, bs, q // 2, 84, sec_len)
                    _add_note(evs, 8, sidestick, bs + q * 2, q // 3, 70, sec_len)
                    if name in ("Ending B", "Ending C"):
                        _add_note(evs, 14, 67 + (b % 3) * 2, bs + q, q * 2 - 60, 60, sec_len)

        sections.append(StyleSection(name=name, bars=bars, events=evs))

    ots_presets = [
        OTSPreset(
            index=1,
            parts=[
                _ots_part("right1", 0, piano, volume=106, reverb=56),
                _ots_part("right2", 1, pad, volume=68, reverb=78, chorus=28),
                _ots_part("right3", 2, ep, volume=0, reverb=50),
                _ots_part("left", 3, pad, volume=60, reverb=76),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=2,
            parts=[
                _ots_part("right1", 0, ep, volume=108, reverb=60, chorus=24),
                _ots_part("right2", 1, pad, volume=74, reverb=76),
                _ots_part("right3", 2, piano, volume=62, reverb=52),
                _ots_part("left", 3, pad, volume=62, reverb=74),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=3,
            parts=[
                _ots_part("right1", 0, steel_sa, volume=104, reverb=54),
                _ots_part("right2", 1, strings, volume=82, reverb=74),
                _ots_part("right3", 2, pad, volume=64, reverb=78),
                _ots_part("left", 3, strings, volume=58, reverb=72),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=4,
            parts=[
                _ots_part("right1", 0, piano, volume=110, reverb=60),
                _ots_part("right2", 1, strings, volume=92, reverb=76),
                _ots_part("right3", 2, flute, volume=76, reverb=64),
                _ots_part("left", 3, strings, volume=68, reverb=74),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
    ]

    return StyleDocument(
        name="WorshipBallad 4/4",
        tempo_bpm=74.0,
        time_sig_num=4,
        time_sig_denom=4,
        key_sig_sf=0,
        key_sig_mi=0,
        ppq=DEFAULT_PPQ,
        format_version="SFF2",
        channels=channels,
        sections=sections,
        casm_segments=_make_standard_casm(
            list(CANONICAL_MUSICAL_SECTIONS),
            guitar_channels={11},
            guitar_rule="arpeggio",
        ),
        ots_presets=ots_presets,
        mdb_records=[
            MDBRecord(
                tempo_bpm=74.0,
                time_num=4,
                time_denom=4,
                song="Worship Ballad",
                genre="Ballad",
                keyword1="Worship",
                keyword2="Piano",
            )
        ],
        prologue_sysex=[XG_SYSTEM_ON_SYSEX],
    )


# ---------------------------------------------------------------------------
# Demo 2: IndianDevotional_6_8 (6/8 Dadra, 92 BPM, C Major)
# ---------------------------------------------------------------------------


def build_indian_devotional_6_8(db_dir: Path = DEFAULT_DB_DIR) -> StyleDocument:
    db = _DBLookup(db_dir)
    e = DEFAULT_PPQ // 2  # 960 ticks = 1 eighth note
    tpb = ticks_per_bar(6, 8, DEFAULT_PPQ)  # 5760 ticks = 6 eighth notes

    indian_kit = db.drum_kit("IndianKit")
    bass = db.voice("MellowFingerBass")
    gtr_mv = db.megavoice("NylonGuitar", "SteelGuitar")
    harmonium = db.voice("Harmonium1", "Harmonium2")
    pad = db.voice("NeoWarmPad")
    sitar = db.voice("Sitar1", "Sitar2")
    flute = db.voice("OrchestralFlute", "JazzFlute")
    strings = db.voice("KinoStringsWarm", "KinoStrings")
    piano = db.voice("CFX ConcertGrand")

    # Verify authentic IndianKit keys directly against drum_kits.json
    baya_ge = db.verify_drum_note(indian_kit, 24, "Baya ge")
    baya_ghe = db.verify_drum_note(indian_kit, 26, "Baya ghe")
    tabla_na = db.verify_drum_note(indian_kit, 28, "Tabla na")
    tabla_tin = db.verify_drum_note(indian_kit, 29, "Tabla tin")
    dha = db.verify_drum_note(indian_kit, 30, "Tablabaya dha")
    dhol_open = db.verify_drum_note(indian_kit, 31, "Dhol 1 Open")
    dholak_open = db.verify_drum_note(indian_kit, 45, "Dholak 1 Open")
    dholak_mute = db.verify_drum_note(indian_kit, 46, "Dholak 1 Mute")
    dholak_slap = db.verify_drum_note(indian_kit, 47, "Dholak 1 Slap")
    mrid_na = db.verify_drum_note(indian_kit, 51, "Mridangam na")
    mrid_din = db.verify_drum_note(indian_kit, 52, "Mridangam din")
    manjira_open = db.verify_drum_note(indian_kit, 68, "Manjira Open")
    manjira_close = db.verify_drum_note(indian_kit, 69, "Manjira Close")
    jhanji_open = db.verify_drum_note(indian_kit, 70, "Jhanji Open")
    jhanji_close = db.verify_drum_note(indian_kit, 71, "Jhanji Close")
    khartaal = db.verify_drum_note(indian_kit, 84, "Khartaal")

    channels = [
        _ch_setup(8, indian_kit, volume=106, pan=64, reverb=34, chorus=0, is_drum=True),
        _ch_setup(9, indian_kit, volume=80, pan=58, reverb=38, chorus=0, is_drum=True),
        _ch_setup(10, bass, volume=96, pan=64, reverb=18, chorus=0),
        _ch_setup(11, gtr_mv, volume=82, pan=46, reverb=46, chorus=10, is_megavoice=True),
        _ch_setup(12, harmonium, volume=86, pan=74, reverb=50, chorus=16),
        _ch_setup(13, pad, volume=68, pan=64, reverb=78, chorus=26),
        _ch_setup(14, sitar, volume=84, pan=84, reverb=60, chorus=12),
        _ch_setup(15, flute, volume=76, pan=52, reverb=66, chorus=14),
    ]

    # Source C major / Bhupali-inspired devotional motifs
    c_harm = [48, 55, 60, 64]
    c_drone = [48, 55, 60]
    c_gtr_68 = [48, 55, 64, 67, 64, 55]

    section_bars: dict[str, int] = {
        "Intro A": 2,
        "Intro B": 4,
        "Intro C": 4,
        "Main A": 2,
        "Main B": 2,
        "Main C": 4,
        "Main D": 4,
        "Fill In AA": 1,
        "Fill In BB": 1,
        "Fill In CC": 1,
        "Fill In DD": 1,
        "Fill In BA": 1,
        "Ending A": 2,
        "Ending B": 4,
        "Ending C": 4,
    }

    sections: list[StyleSection] = []
    for name in CANONICAL_MUSICAL_SECTIONS:
        bars = section_bars[name]
        sec_len = bars * tpb
        evs: list[StyleEvent] = []

        if name in ("Main A", "Main B", "Main C", "Main D"):
            level = {"Main A": 1, "Main B": 2, "Main C": 3, "Main D": 4}[name]
            for b in range(bars):
                bs = b * tpb

                # Ch 14 Pad — tanpura-inspired Sa-Pa drone bed
                _add_chord(evs, 13, c_drone, bs, tpb - 80, 52 + level * 6, sec_len)

                # Ch 13 Harmonium — warm breathing devotional chords
                _add_chord(evs, 12, c_harm, bs, e * 3 - 60, 66 + level * 5, sec_len)
                _add_chord(evs, 12, [55, 60, 64], bs + e * 3, e * 3 - 60, 58 + level * 5, sec_len)

                # Ch 11 Bass — grounded 6/8 Sa-Pa pulse
                _add_note(evs, 10, 36, bs, e * 3 - 60, 86 + level * 4, sec_len)
                _add_note(evs, 10, 43, bs + e * 3, e * 3 - 60, 74 + level * 4, sec_len)

                # Ch 12 NylonGuitar MegaVoice (SFF GE ntr='guitar', safe vel <= 56)
                for step, note in enumerate(c_gtr_68):
                    vel = 54 if step in (0, 3) else 42
                    _add_note(evs, 11, note, bs + step * e, e - 50, vel, sec_len)

                # Ch 9 IndianKit — authentic Dadra (6/8) Tabla + Dholak + Manjira theka: Dha Dhin Na | Dha Tin Na
                dadra = [
                    (0, dha, 94 + level * 4),
                    (1, tabla_tin, 68 + level * 3),
                    (2, tabla_na, 76 + level * 3),
                    (3, baya_ge if level == 1 else dha, 88 + level * 4),
                    (4, tabla_tin, 72 + level * 3),
                    (5, tabla_na, 78 + level * 3),
                ]
                for step, note, vel in dadra:
                    _add_note(evs, 8, note, bs + step * e, e // 2, min(116, vel), sec_len)

                # Manjira / Khartaal shimmer
                _add_note(evs, 8, manjira_open, bs, e // 2, 62 + level * 4, sec_len)
                _add_note(evs, 8, manjira_close, bs + e * 2, e // 3, 52 + level * 3, sec_len)
                _add_note(evs, 8, manjira_open, bs + e * 3, e // 2, 58 + level * 4, sec_len)
                _add_note(evs, 8, manjira_close, bs + e * 5, e // 3, 52 + level * 3, sec_len)

                if level >= 2:
                    # Dholak reinforcement
                    _add_note(evs, 8, dholak_open, bs, e // 2, 82 + level * 5, sec_len)
                    _add_note(evs, 8, dholak_mute, bs + e * 2, e // 3, 72 + level * 4, sec_len)
                    _add_note(evs, 8, dholak_slap, bs + e * 3, e // 3, 84 + level * 5, sec_len)
                    _add_note(evs, 8, dholak_mute, bs + e * 5, e // 3, 72 + level * 4, sec_len)

                if level >= 3:
                    # Ch 10 secondary IndianKit: Mridangam + Jhanji + Khartaal layer
                    _add_note(evs, 9, mrid_din, bs, e // 2, 74, sec_len)
                    _add_note(evs, 9, mrid_na, bs + e * 3, e // 2, 70, sec_len)
                    _add_note(evs, 9, jhanji_open if level == 4 else jhanji_close, bs, e // 2, 64, sec_len)
                    _add_note(evs, 9, khartaal, bs + e * 3, e // 2, 66, sec_len)
                    if level == 4:
                        _add_note(evs, 9, dhol_open, bs, e, 86, sec_len)
                        _add_note(evs, 9, khartaal, bs + e * 5, e // 3, 62, sec_len)

                # Ch 15 Sitar1 — Bhupali pentatonic motif (C, D, E, G, A)
                if level >= 2:
                    motif = [72, 74, 76, 79] if b % 2 == 0 else [76, 74, 72, 67]
                    _add_note(evs, 14, motif[0], bs, e - 50, 68 + level * 4, sec_len)
                    _add_note(evs, 14, motif[1], bs + e, e - 50, 62 + level * 4, sec_len)
                    _add_note(evs, 14, motif[2], bs + e * 3, e - 50, 70 + level * 4, sec_len)
                    _add_note(evs, 14, motif[3], bs + e * 4, e * 2 - 60, 66 + level * 4, sec_len)

                # Ch 16 Flute counter-melody (Main C/D)
                if level >= 3:
                    fl_notes = (76, 79) if b % 2 == 0 else (81, 79)
                    _add_note(evs, 15, fl_notes[0], bs, e * 3 - 80, 66 + level * 4, sec_len)
                    _add_note(evs, 15, fl_notes[1], bs + e * 3, e * 3 - 80, 62 + level * 4, sec_len)

        elif name.startswith("Fill In"):
            if name == "Fill In BA":
                # Sam emphasis + dramatic breath before returning on beat 1
                _add_note(evs, 8, dha, 0, e * 2, 108, sec_len)
                _add_note(evs, 8, dhol_open, 0, e * 2, 98, sec_len)
                _add_note(evs, 8, manjira_open, 0, e * 2, 82, sec_len)
                _add_note(evs, 10, 36, 0, e * 2, 94, sec_len)
                _add_chord(evs, 12, c_harm, 0, e * 3, 82, sec_len)
                _add_chord(evs, 13, c_drone, 0, e * 4, 62, sec_len)
                _add_note(evs, 8, tabla_na, e * 5, e // 2, 84, sec_len)
            else:
                # Tirakita-style 6/8 Tabla & Dholak fill into Sam
                _add_note(evs, 10, 36, 0, e * 3, 88, sec_len)
                _add_chord(evs, 12, c_harm, 0, sec_len - 80, 72, sec_len)
                _add_chord(evs, 13, c_drone, 0, sec_len - 80, 60, sec_len)
                sub = e // 2
                fill_seq = [dha, baya_ghe, tabla_na, tabla_tin, dholak_open, dholak_slap, tabla_na, tabla_tin, dha, tabla_na, baya_ge, tabla_na]
                for idx, drum in enumerate(fill_seq):
                    _add_note(evs, 8, drum, idx * sub, sub - 40, min(114, 68 + idx * 4), sec_len)

        elif name.startswith("Intro"):
            for b in range(bars):
                bs = b * tpb
                _add_chord(evs, 13, c_drone, bs, tpb - 80, 56, sec_len)
                _add_chord(evs, 12, c_harm, bs, tpb - 80, 66, sec_len)
                _add_note(evs, 10, 36, bs, e * 3, 76, sec_len)
                _add_note(evs, 14, [67, 72, 74, 76][b % 4], bs + e, e * 4, 68, sec_len)
                if name in ("Intro B", "Intro C"):
                    _add_note(evs, 8, dha, bs, e // 2, 84, sec_len)
                    _add_note(evs, 8, manjira_open, bs, e // 2, 58, sec_len)
                    _add_note(evs, 8, tabla_tin, bs + e * 3, e // 2, 72, sec_len)
                    _add_note(evs, 15, [76, 74, 72, 79][b % 4], bs, e * 5, 64, sec_len)
                if name == "Intro C":
                    for s, note in enumerate(c_gtr_68):
                        _add_note(evs, 11, note, bs + s * e, e - 50, 50, sec_len)
            _add_note(evs, 8, tabla_na, sec_len - e, e // 2, 82, sec_len)

        else:  # Ending A / B / C (traditional tihai-flavored cadence ending on Sa)
            for b in range(bars):
                bs = b * tpb
                if b == bars - 1:
                    _add_chord(evs, 13, c_drone, bs, tpb - 120, 60, sec_len)
                    _add_chord(evs, 12, c_harm, bs, tpb - 120, 72, sec_len)
                    _add_note(evs, 10, 36, bs, tpb - 120, 86, sec_len)
                    _add_note(evs, 14, 72, bs, tpb - 120, 74, sec_len)
                    _add_note(evs, 15, 72, bs, tpb - 120, 68, sec_len)
                    _add_note(evs, 8, dha, bs, e * 2, 102, sec_len)
                    _add_note(evs, 8, manjira_open, bs, e * 2, 78, sec_len)
                    _add_note(evs, 9, dhol_open, bs, e * 2, 88, sec_len)
                else:
                    _add_chord(evs, 13, c_drone, bs, tpb - 80, 58, sec_len)
                    _add_chord(evs, 12, c_harm, bs, e * 3 - 60, 68, sec_len)
                    _add_note(evs, 10, 36, bs, e * 3, 82, sec_len)
                    _add_note(evs, 10, 43, bs + e * 3, e * 3 - 60, 72, sec_len)
                    _add_note(evs, 8, dha, bs, e // 2, 90, sec_len)
                    _add_note(evs, 8, tabla_tin, bs + e * 2, e // 2, 72, sec_len)
                    _add_note(evs, 8, dha, bs + e * 3, e // 2, 86, sec_len)
                    _add_note(evs, 8, tabla_na, bs + e * 5, e // 2, 74, sec_len)
                    if name in ("Ending B", "Ending C"):
                        _add_note(evs, 14, [76, 74, 72][b % 3], bs, e * 4, 70, sec_len)

        sections.append(StyleSection(name=name, bars=bars, events=evs))

    ots_presets = [
        OTSPreset(
            index=1,
            parts=[
                _ots_part("right1", 0, harmonium, volume=102, reverb=52),
                _ots_part("right2", 1, pad, volume=66, reverb=78, chorus=26),
                _ots_part("right3", 2, sitar, volume=0, reverb=58),
                _ots_part("left", 3, pad, volume=58, reverb=76),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=2,
            parts=[
                _ots_part("right1", 0, flute, volume=106, reverb=66),
                _ots_part("right2", 1, pad, volume=70, reverb=78),
                _ots_part("right3", 2, harmonium, volume=60, reverb=50),
                _ots_part("left", 3, pad, volume=60, reverb=74),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=3,
            parts=[
                _ots_part("right1", 0, sitar, volume=104, reverb=60),
                _ots_part("right2", 1, strings, volume=78, reverb=74),
                _ots_part("right3", 2, pad, volume=64, reverb=76),
                _ots_part("left", 3, harmonium, volume=62, reverb=54),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
        OTSPreset(
            index=4,
            parts=[
                _ots_part("right1", 0, piano, volume=104, reverb=58),
                _ots_part("right2", 1, flute, volume=86, reverb=66),
                _ots_part("right3", 2, strings, volume=80, reverb=74),
                _ots_part("left", 3, strings, volume=66, reverb=74),
            ],
            sysex_events=[XG_SYSTEM_ON_SYSEX],
        ),
    ]

    return StyleDocument(
        name="IndianDevotional 6/8",
        tempo_bpm=92.0,
        time_sig_num=6,
        time_sig_denom=8,
        key_sig_sf=0,
        key_sig_mi=0,
        ppq=DEFAULT_PPQ,
        format_version="SFF2",
        channels=channels,
        sections=sections,
        casm_segments=_make_standard_casm(
            list(CANONICAL_MUSICAL_SECTIONS),
            guitar_channels={11},
            guitar_rule="arpeggio",
        ),
        ots_presets=ots_presets,
        mdb_records=[
            MDBRecord(
                tempo_bpm=92.0,
                time_num=6,
                time_denom=8,
                song="Indian Devotional",
                genre="World",
                keyword1="Bhajan",
                keyword2="Dadra",
            )
        ],
        prologue_sysex=[XG_SYSTEM_ON_SYSEX],
    )


def generate_demo_styles(
    db_dir: Path = DEFAULT_DB_DIR,
    out_dir: Path = DEFAULT_SAMPLES_DIR,
) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    generated: list[Path] = []
    specs = [
        ("WorshipBallad_4_4.S920.sty", build_worship_ballad_4_4(db_dir)),
        ("IndianDevotional_6_8.S920.sty", build_indian_devotional_6_8(db_dir)),
    ]
    for filename, doc in specs:
        target = out_dir / filename
        target.write_bytes(write_sff2(doc))
        generated.append(target)
    return generated


if __name__ == "__main__":
    paths = generate_demo_styles()
    for p in paths:
        print(f"Generated {p} ({p.stat().st_size} bytes)")
