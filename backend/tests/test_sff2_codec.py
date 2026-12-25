"""Comprehensive tests for the clean-room Yamaha SFF2 / SFF GE codec and validator."""

from __future__ import annotations

import struct
from pathlib import Path

import pytest

from app.models.schemas import (
    CANONICAL_CHANNEL_NAMES,
    CANONICAL_MUSICAL_SECTIONS,
    CHORD_TYPES,
    DEFAULT_PPQ,
    FULL_CHORD_PLAY_MASK,
    FULL_NOTE_PLAY_MASK,
    XG_SYSTEM_ON_SYSEX,
    CASMRule,
    CASMSegment,
    ChannelSetup,
    CnttOverride,
    Ctb2Zone,
    MDBRecord,
    OTSPart,
    OTSPreset,
    StyleDocument,
    StyleEvent,
    StyleSection,
    ticks_per_bar,
)
from app.sff2.codec import (
    _encode_ctab,
    _encode_mtrk,
    decode_mtrk_events,
    decode_vlq,
    encode_midi_event,
    encode_vlq,
    read_sff2,
    write_sff2,
)
from app.sff2.validator import validate_sff2

REPO_ROOT = Path(__file__).resolve().parents[2]
DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"
SAMPLES_DIR = REPO_ROOT / "data" / "samples"


def _make_full_channels() -> list[ChannelSetup]:
    return [
        ChannelSetup(
            channel=ch,
            role=CANONICAL_CHANNEL_NAMES[ch],
            msb=0 if ch != 9 else 127,
            lsb=0,
            pc_midi=ch - 8,
            volume=100,
            pan=64,
            expression=127,
            reverb=40,
            chorus=16,
            variation=8,
            is_drum=(ch in (8, 9)),
        )
        for ch in range(8, 16)
    ]


def _make_minimal_note_pair(ch: int, note: int, start: int, end: int, vel: int = 90) -> list[StyleEvent]:
    return [
        StyleEvent(tick=start, event_type="note_on", channel=ch, note=note, velocity=vel),
        StyleEvent(tick=end, event_type="note_off", channel=ch, note=note, velocity=0),
    ]


def _make_full_casm(sections: list[str], guitar_ch: int | None = None) -> list[CASMSegment]:
    rules: list[CASMRule] = []
    for ch in range(8, 16):
        if guitar_ch is not None and ch == guitar_ch:
            zone = Ctb2Zone(
                ntr="guitar",
                ntt_bass=False,
                ntt_rule="stroke",
                high_key=11,
                note_low_limit=24,
                note_high_limit=96,
                retrigger_rule="pitch-shift",
            )
            hi_zone = zone.model_copy(update={"ntt_rule": "arpeggio"})
            lo_zone = zone.model_copy(update={"ntt_rule": "all-purpose"})
            rules.append(
                CASMRule(
                    rule_type="Ctb2",
                    source_channel=ch,
                    name=CANONICAL_CHANNEL_NAMES[ch],
                    dest_channel=ch,
                    editable=True,
                    note_play_mask=0x0ABC,
                    chord_play_mask=0x0A5A5A5A5A,
                    source_chord_key=2,
                    source_chord_type=8,
                    lowest_note_of_middle=36,
                    highest_note_of_middle=84,
                    low=lo_zone,
                    middle=zone,
                    high=hi_zone,
                    trailing_bytes=bytes([1, 2, 3, 4, 5, 6, 7]),
                )
            )
        else:
            is_drum = ch in (8, 9)
            zone = Ctb2Zone(
                ntr="root-fixed" if is_drum else "root-trans",
                ntt_bass=(ch == 10),
                ntt_rule="bypass" if is_drum else "melody",
                high_key=11,
                note_low_limit=0,
                note_high_limit=127,
                retrigger_rule="stop" if is_drum else "pitch-shift-to-root",
            )
            rules.append(
                CASMRule(
                    rule_type="Ctb2",
                    source_channel=ch,
                    name=CANONICAL_CHANNEL_NAMES[ch],
                    dest_channel=ch,
                    editable=True,
                    note_play_mask=FULL_NOTE_PLAY_MASK,
                    chord_play_mask=FULL_CHORD_PLAY_MASK,
                    source_chord_key=0,
                    source_chord_type=0,
                    lowest_note_of_middle=0,
                    highest_note_of_middle=127,
                    low=zone,
                    middle=zone.model_copy(),
                    high=zone.model_copy(),
                    trailing_bytes=b"\x00" * 7,
                )
            )
    return [
        CASMSegment(
            sections=sections,
            rules=rules,
            cntt_overrides=[CnttOverride(source_channel=10, ntt_bass=True, ntt_rule="harmonic-minor-5th")],
        )
    ]


def _make_ots_presets() -> list[OTSPreset]:
    presets: list[OTSPreset] = []
    part_names = ("right1", "right2", "right3", "left")
    for idx in range(1, 5):
        parts = [
            OTSPart(
                part_name=part_names[p],
                channel=p,
                msb=104 if p == 0 else 0,
                lsb=idx,
                pc_midi=(idx * 3 + p) % 128,
                volume=100 - p * 8,
                pan=64,
                expression=127,
                reverb=35 + idx,
                chorus=10 + p,
                variation=5,
            )
            for p in range(4)
        ]
        presets.append(OTSPreset(index=idx, parts=parts, sysex_events=[XG_SYSTEM_ON_SYSEX]))
    return presets


def _build_basic_style(
    num: int = 4,
    denom: int = 4,
    tempo: float = 120.0,
    sections: list[StyleSection] | None = None,
    channels: list[ChannelSetup] | None = None,
    casm_segments: list[CASMSegment] | None = None,
) -> StyleDocument:
    tpb = ticks_per_bar(num, denom, DEFAULT_PPQ)
    if sections is None:
        sections = [
            StyleSection(
                name="Main A",
                bars=2,
                events=_make_minimal_note_pair(8, 36, 0, tpb // 4, 100)
                + _make_minimal_note_pair(10, 48, 0, tpb // 2, 95)
                + _make_minimal_note_pair(11, 60, 0, tpb - 10, 80),
            ),
            StyleSection(
                name="Fill In BA",
                bars=1,
                events=_make_minimal_note_pair(8, 38, 0, tpb // 2, 105),
            ),
        ]
    ch_list = channels if channels is not None else _make_full_channels()
    casm = casm_segments if casm_segments is not None else _make_full_casm([s.name for s in sections])
    return StyleDocument(
        name=f"Test_{num}_{denom}",
        tempo_bpm=tempo,
        time_sig_num=num,
        time_sig_denom=denom,
        key_sig_sf=-1,
        key_sig_mi=0,
        ppq=DEFAULT_PPQ,
        format_version="SFF2",
        channels=ch_list,
        sections=sections,
        casm_segments=casm,
        ots_presets=_make_ots_presets(),
        mdb_records=[
            MDBRecord(
                tempo_bpm=tempo,
                time_num=num,
                time_denom=denom,
                song="Amazing Grace",
                genre="Worship",
                keyword1="Ballad",
                keyword2="Hymn",
            )
        ],
    )


# ---------------------------------------------------------------------------
# Helpers & VLQ
# ---------------------------------------------------------------------------


def test_ticks_per_bar_calculations() -> None:
    assert ticks_per_bar(4, 4, 1920) == 7680
    assert ticks_per_bar(3, 4, 1920) == 5760
    assert ticks_per_bar(6, 8, 1920) == 5760
    assert ticks_per_bar(7, 8, 1920) == 6720
    assert ticks_per_bar(5, 4, 1920) == 9600


@pytest.mark.parametrize("val", [0, 1, 127, 128, 1920, 7680, 16383, 16384, 2_097_151, 0x0FFFFFFF])
def test_vlq_roundtrip(val: int) -> None:
    encoded = encode_vlq(val)
    decoded, next_off = decode_vlq(encoded, 0)
    assert decoded == val
    assert next_off == len(encoded)


# ---------------------------------------------------------------------------
# Round-trip codec tests across meters, 15+1 sections, 35 chords, guitar mode
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "num,denom,tempo",
    [
        (4, 4, 120.0),
        (3, 4, 96.0),
        (6, 8, 92.0),
        (7, 8, 110.0),
        (5, 4, 104.0),
    ],
)
def test_roundtrip_time_signatures_and_metadata(num: int, denom: int, tempo: float) -> None:
    style = _build_basic_style(num=num, denom=denom, tempo=tempo)
    raw = write_sff2(style)

    # Check MThd framing directly
    assert raw[:4] == b"MThd"
    mthd_len, fmt, ntrks, ppq = struct.unpack(">IHHH", raw[4:14])
    assert (mthd_len, fmt, ntrks, ppq) == (6, 0, 1, 1920)

    decoded = read_sff2(raw)
    assert decoded.name == style.name
    assert decoded.format_version == "SFF2"
    assert decoded.time_sig_num == num
    assert decoded.time_sig_denom == denom
    assert decoded.key_sig_sf == -1
    assert decoded.key_sig_mi == 0
    assert decoded.ppq == 1920
    assert abs(decoded.tempo_bpm - tempo) < 0.01

    assert len(decoded.channels) == 8
    assert [c.channel for c in decoded.channels] == list(range(8, 16))
    assert decoded.channels[1].msb == 127

    assert len(decoded.sections) == 2
    tpb = ticks_per_bar(num, denom, 1920)
    assert decoded.sections[0].name == "Main A"
    assert decoded.sections[0].bars == 2
    assert decoded.sections[0].length_ticks == 2 * tpb
    assert decoded.sections[1].name == "Fill In BA"
    assert decoded.sections[1].bars == 1
    assert decoded.sections[1].length_ticks == tpb

    assert len(decoded.ots_presets) == 4
    assert decoded.ots_presets[2].parts[0].msb == 104
    assert decoded.ots_presets[2].parts[0].lsb == 3
    assert decoded.ots_presets[2].parts[0].pc_midi == (3 * 3) % 128

    assert len(decoded.mdb_records) == 1
    rec = decoded.mdb_records[0]
    assert abs(rec.tempo_bpm - tempo) < 0.01
    assert (rec.time_num, rec.time_denom) == (num, denom)
    assert rec.song == "Amazing Grace"
    assert rec.genre == "Worship"
    assert rec.keyword1 == "Ballad"
    assert rec.keyword2 == "Hymn"


def test_roundtrip_all_15_musical_sections_and_silent_section_length() -> None:
    tpb = ticks_per_bar(4, 4, 1920)
    sections = []
    for idx, name in enumerate(CANONICAL_MUSICAL_SECTIONS):
        bars = 2 if name.startswith("Main") else 1
        # Make "Ending B" completely silent to verify marker/EOT preserves exact length!
        evs = [] if name == "Ending B" else _make_minimal_note_pair(8, 36 + (idx % 5), 0, tpb // 2, 96)
        sections.append(StyleSection(name=name, bars=bars, events=evs))

    style = _build_basic_style(sections=sections)
    raw = write_sff2(style)
    assert b"SInt" in raw
    assert b"Fill In BA" in raw
    assert b"Break" not in raw

    decoded = read_sff2(raw)
    assert [s.name for s in decoded.sections] == list(CANONICAL_MUSICAL_SECTIONS)
    ending_b = next(s for s in decoded.sections if s.name == "Ending B")
    assert ending_b.bars == 1
    assert ending_b.length_ticks == tpb
    assert ending_b.events == []


def test_roundtrip_all_35_chord_types_and_sff_ge_guitar_mode() -> None:
    assert len(CHORD_TYPES) == 35
    assert CHORD_TYPES[0] == "Maj"
    assert CHORD_TYPES[34] == "cancel"

    rules = [
        CASMRule(
            rule_type="Ctb2",
            source_channel=11,
            name=f"Chrd{idx:02d}",
            dest_channel=11,
            editable=bool(idx % 2),
            note_play_mask=(1 << (idx % 12)),
            chord_play_mask=(1 << idx) if idx < 35 else FULL_CHORD_PLAY_MASK,
            source_chord_key=idx % 12,
            source_chord_type=idx,
            lowest_note_of_middle=36,
            highest_note_of_middle=84,
            low=Ctb2Zone(ntr="guitar", ntt_bass=False, ntt_rule="all-purpose", high_key=11, note_low_limit=24, note_high_limit=96, retrigger_rule="stop"),
            middle=Ctb2Zone(ntr="guitar", ntt_bass=True, ntt_rule="stroke", high_key=7, note_low_limit=28, note_high_limit=92, retrigger_rule="pitch-shift"),
            high=Ctb2Zone(ntr="guitar", ntt_bass=False, ntt_rule="arpeggio", high_key=11, note_low_limit=30, note_high_limit=100, retrigger_rule="note-generator"),
            trailing_bytes=bytes([idx, 1, 2, 3, 4, 5, 6]),
        )
        for idx in range(35)
    ]
    style = _build_basic_style(
        casm_segments=[
            CASMSegment(
                sections=["Main A", "Fill In BA"],
                rules=rules,
                cntt_overrides=[CnttOverride(source_channel=11, ntt_bass=True, ntt_rule="dorian-5th")],
            )
        ]
    )
    decoded = read_sff2(write_sff2(style))
    dec_rules = decoded.casm_segments[0].rules
    assert len(dec_rules) == 35
    for idx, rule in enumerate(dec_rules):
        assert rule.source_chord_type == idx
        assert rule.source_chord_type_name == CHORD_TYPES[idx]
        assert rule.source_chord_key == idx % 12
        assert rule.note_play_mask == (1 << (idx % 12))
        assert rule.chord_play_mask == ((1 << idx) if idx < 35 else FULL_CHORD_PLAY_MASK)
        assert rule.low.ntr == "guitar" and rule.low.ntt_rule == "all-purpose"
        assert rule.middle.ntr == "guitar" and rule.middle.ntt_rule == "stroke" and rule.middle.ntt_bass is True
        assert rule.high.ntr == "guitar" and rule.high.ntt_rule == "arpeggio"
        assert rule.trailing_bytes == bytes([idx, 1, 2, 3, 4, 5, 6])
    cntt = decoded.casm_segments[0].cntt_overrides[0]
    assert cntt.source_channel == 11
    assert cntt.ntt_bass is True
    assert cntt.ntt_rule == "dorian-5th"


def test_pitch_bend_sysex_and_events_roundtrip() -> None:
    tpb = ticks_per_bar(4, 4, 1920)
    custom_sx = bytes.fromhex("F0437E00020102F7")
    evs = [
        StyleEvent(tick=0, event_type="sysex", sysex_data=custom_sx),
        StyleEvent(tick=100, event_type="pitch_bend", channel=10, value=0),
        StyleEvent(tick=200, event_type="pitch_bend", channel=10, value=8192),
        StyleEvent(tick=300, event_type="pitch_bend", channel=10, value=16383),
        StyleEvent(tick=400, event_type="channel_pressure", channel=10, value=63),
        StyleEvent(tick=500, event_type="poly_aftertouch", channel=10, note=60, velocity=77),
        *_make_minimal_note_pair(10, 48, 0, tpb // 2, 92),
    ]
    style = _build_basic_style(sections=[StyleSection(name="Main A", bars=1, events=evs)])
    decoded = read_sff2(write_sff2(style))
    dec_evs = decoded.sections[0].events
    bends = [e.value for e in dec_evs if e.event_type == "pitch_bend"]
    assert bends == [0, 8192, 16383]
    assert any(e.event_type == "sysex" and e.sysex_data == custom_sx for e in dec_evs)
    assert any(e.event_type == "channel_pressure" and e.value == 63 for e in dec_evs)
    assert any(e.event_type == "poly_aftertouch" and e.note == 60 and e.velocity == 77 for e in dec_evs)


def test_decode_running_status_midi_stream() -> None:
    # Build MTrk body using MIDI running status (omit repeated 0x99 status byte)
    body = bytearray()
    body.extend(encode_vlq(0) + b"\x99\x24\x64")  # Note On ch 9, note 36, vel 100
    body.extend(encode_vlq(480) + b"\x26\x50")  # Running status: note 38, vel 80
    body.extend(encode_vlq(480) + b"\x24\x00")  # Running status: note 36, vel 0 (note off)
    body.extend(encode_vlq(0) + b"\x26\x00")  # Running status: note 38, vel 0 (note off)
    body.extend(encode_vlq(0) + b"\xFF\x2F\x00")  # EOT
    events, eot_tick = decode_mtrk_events(bytes(body))
    assert eot_tick == 960
    assert len(events) == 4
    assert [(e.tick, e.channel, e.note, e.velocity) for e in events] == [
        (0, 9, 36, 100),
        (480, 9, 38, 80),
        (960, 9, 36, 0),
        (960, 9, 38, 0),
    ]


def test_decode_legacy_sff1_ctab_chunk() -> None:
    sff1_rule = CASMRule(
        rule_type="Ctab",
        source_channel=10,
        name="Bass",
        dest_channel=10,
        editable=True,
        note_play_mask=FULL_NOTE_PLAY_MASK,
        chord_play_mask=FULL_CHORD_PLAY_MASK,
        source_chord_key=0,
        source_chord_type=0,
        middle=Ctb2Zone(ntr="root-trans", ntt_rule="melody", high_key=11, note_low_limit=24, note_high_limit=72, retrigger_rule="pitch-shift"),
        ctab_ntt="bass",
        special_features_type=1,
        special_features_data=bytes([0x01, 0x02, 0x03, 0x04]),
    )
    ctab_bytes = _encode_ctab(sff1_rule)
    sdec = b"Sdec" + struct.pack(">I", len(b"Main A")) + b"Main A"
    cseg = b"CSEG" + struct.pack(">I", len(sdec) + len(ctab_bytes)) + sdec + ctab_bytes
    casm = b"CASM" + struct.pack(">I", len(cseg)) + cseg

    mthd = b"MThd" + struct.pack(">IHHH", 6, 0, 1, 1920)
    track_evs = [
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_track_name", text="LegacySFF1"))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="sysex", sysex_data=XG_SYSTEM_ON_SYSEX))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text="SFF1"))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_tempo", value=500_000))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_time_sig", time_sig_num=4, time_sig_denom=4))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_key_sig", key_sig_sf=0, key_sig_mi=0))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text="SInt"))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text="Main A"))),
        (0, encode_midi_event(StyleEvent(tick=0, event_type="note_on", channel=10, note=36, velocity=90))),
        (1920, encode_midi_event(StyleEvent(tick=1920, event_type="note_off", channel=10, note=36, velocity=0))),
    ]
    mtrk = _encode_mtrk(track_evs, 7680)
    decoded = read_sff2(mthd + mtrk + casm)
    assert decoded.format_version == "SFF1"
    rule = decoded.casm_segments[0].rules[0]
    assert rule.rule_type == "Ctab"
    assert rule.ctab_ntt == "bass"
    assert rule.middle.ntt_bass is True
    assert rule.special_features_type == 1
    assert rule.special_features_data == bytes([0x01, 0x02, 0x03, 0x04])


# ---------------------------------------------------------------------------
# Negative validator tests
# ---------------------------------------------------------------------------


def test_validator_catches_hanging_note() -> None:
    style = _build_basic_style(
        sections=[
            StyleSection(
                name="Main A",
                bars=1,
                events=[StyleEvent(tick=0, event_type="note_on", channel=10, note=48, velocity=90)],
            )
        ],
        casm_segments=_make_full_casm(["Main A"]),
    )
    report = validate_sff2(write_sff2(style), db_dir="/nonexistent-db-dir")
    assert not report.valid
    assert any("Hanging note" in e for e in report.errors)


def test_validator_flags_break_marker_instead_of_fill_in_ba() -> None:
    style = _build_basic_style(
        sections=[
            StyleSection(
                name="Break",
                bars=1,
                events=_make_minimal_note_pair(8, 38, 0, 1920, 100),
            )
        ],
        casm_segments=_make_full_casm(["Break"]),
    )
    report = validate_sff2(write_sff2(style), db_dir="/nonexistent-db-dir")
    assert not report.valid
    assert any("Break" in e and "Fill In BA" in e for e in report.errors)


def test_validator_catches_unaligned_bar_tick_length() -> None:
    style = _build_basic_style(
        sections=[
            StyleSection(
                name="Main A",
                bars=1,
                length_ticks=7680 + 123,
                events=_make_minimal_note_pair(8, 36, 0, 1920, 100),
            )
        ],
        casm_segments=_make_full_casm(["Main A"]),
    )
    report = validate_sff2(write_sff2(style), db_dir="/nonexistent-db-dir")
    assert not report.valid
    assert any("not bar-aligned" in e for e in report.errors)


def test_validator_catches_missing_casm_section_coverage() -> None:
    style = _build_basic_style(
        sections=[
            StyleSection(name="Main A", bars=1, events=_make_minimal_note_pair(8, 36, 0, 1920, 100)),
            StyleSection(name="Main B", bars=1, events=_make_minimal_note_pair(8, 36, 0, 1920, 100)),
        ],
        casm_segments=_make_full_casm(["Main A"]),
    )
    report = validate_sff2(write_sff2(style), db_dir="/nonexistent-db-dir")
    assert not report.valid
    assert any("Main B" in e and "CASM" in e for e in report.errors)


def test_validator_catches_wrong_ppq_and_format_1() -> None:
    style = _build_basic_style()
    raw = bytearray(write_sff2(style))
    # Mutate MThd format -> 1, division -> 480
    raw[8:14] = struct.pack(">HHH", 1, 1, 480)
    report = validate_sff2(bytes(raw), db_dir="/nonexistent-db-dir")
    assert not report.valid
    assert any("Format 1" in e for e in report.errors)
    assert any("PPQ must be 1920" in e for e in report.errors)


def test_validator_catches_nonexistent_voice_against_sx920_db() -> None:
    if not (DB_DIR / "voices.json").is_file():
        pytest.skip("PSR-SX920 DB not yet populated")
    channels = _make_full_channels()
    # Impossible MSB/LSB/PC tuple not present in Yamaha PSR-SX920 DB
    channels[2].msb = 123
    channels[2].lsb = 123
    channels[2].pc_midi = 123
    style = _build_basic_style(channels=channels)
    report = validate_sff2(write_sff2(style), db_dir=DB_DIR)
    assert not report.valid
    assert any("not found in PSR-SX920" in e for e in report.errors)


def test_validator_warns_megavoice_high_velocity_without_guitar_ntr() -> None:
    channels = _make_full_channels()
    channels[3].is_megavoice = True  # Ch 12 (0-based 11)
    style = _build_basic_style(
        channels=channels,
        sections=[
            StyleSection(
                name="Main A",
                bars=1,
                events=_make_minimal_note_pair(11, 60, 0, 1920, 120),
            )
        ],
        casm_segments=_make_full_casm(["Main A"], guitar_ch=None),
    )
    report = validate_sff2(style, db_dir="/nonexistent-db-dir")
    assert any("MegaVoice safety warning" in w for w in report.warnings)

    # Same velocity with SFF GE ntr='guitar' suppresses the warning.
    style_guitar = _build_basic_style(
        channels=channels,
        sections=[
            StyleSection(
                name="Main A",
                bars=1,
                events=_make_minimal_note_pair(11, 60, 0, 1920, 120),
            )
        ],
        casm_segments=_make_full_casm(["Main A"], guitar_ch=11),
    )
    report_guitar = validate_sff2(style_guitar, db_dir="/nonexistent-db-dir")
    assert not any("MegaVoice safety warning" in w for w in report_guitar.warnings)


# ---------------------------------------------------------------------------
# Hardware-ready generated demo styles validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "filename,expected_time_sig",
    [
        ("WorshipBallad_4_4.S920.sty", "4/4"),
        ("IndianDevotional_6_8.S920.sty", "6/8"),
    ],
)
def test_demo_styles_pass_full_sx920_validation(filename: str, expected_time_sig: str) -> None:
    path = SAMPLES_DIR / filename
    assert path.is_file(), f"Missing generated sample style: {path}"
    raw = path.read_bytes()
    report = validate_sff2(raw, db_dir=DB_DIR)
    assert report.valid, f"{filename} failed validation: {report.errors}"
    assert report.errors == []
    assert report.stats["time_sig"] == expected_time_sig
    assert report.stats["ppq"] == 1920
    assert report.stats["mthd_format"] == 0
    assert report.stats["section_count"] == 15
    assert "Fill In BA" in report.stats["sections"]
    assert "Break" not in report.stats["sections"]
    assert report.stats["ots_track_count"] == 4
    assert report.stats["yamaha_db_loaded"] is True
    assert report.stats["hanging_notes"] == 0
