"""Pydantic v2 data models for Yamaha SFF2 / SFF GE style documents.

Clean-room MIT implementation aligned with the public Yamaha SFF2 / SFF GE
binary format specification (MThd/MTrk, CASM/CSEG/Sdec/Ctb2/Ctab/Cntt,
OTSc, and FNRc/FNRP).
"""

from __future__ import annotations

import math
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, field_serializer, field_validator, model_validator

DEFAULT_PPQ = 1920
XG_SYSTEM_ON_SYSEX = bytes.fromhex("F043104C00007E00F7")

# 15 musical style sections in canonical Yamaha playback/layout order.
CANONICAL_MUSICAL_SECTIONS: tuple[str, ...] = (
    "Intro A",
    "Intro B",
    "Intro C",
    "Main A",
    "Main B",
    "Main C",
    "Main D",
    "Fill In AA",
    "Fill In BB",
    "Fill In CC",
    "Fill In DD",
    "Fill In BA",  # Yamaha Break marker (must NOT be written as "Break")
    "Ending A",
    "Ending B",
    "Ending C",
)

# All 16 canonical Yamaha SFF style markers (SInt setup + 15 musical sections).
CANONICAL_SECTIONS: tuple[str, ...] = ("SInt",) + CANONICAL_MUSICAL_SECTIONS

CANONICAL_CHANNEL_NAMES: dict[int, str] = {
    8: "Rhythm 1",
    9: "Rhythm 2",
    10: "Bass",
    11: "Chord 1",
    12: "Chord 2",
    13: "Pad",
    14: "Phrase 1",
    15: "Phrase 2",
}

NOTE_NAMES: tuple[str, ...] = (
    "C",
    "C#",
    "D",
    "D#",
    "E",
    "F",
    "F#",
    "G",
    "G#",
    "A",
    "A#",
    "B",
)

# All 35 Yamaha SFF chord types (indices 0..34; index 34 is "cancel").
CHORD_TYPES: tuple[str, ...] = (
    "Maj",
    "Maj6",
    "Maj7",
    "Maj7#11",
    "Maj(9)",
    "Maj7(9)",
    "Maj6(9)",
    "aug",
    "min",
    "min6",
    "min7",
    "m7b5",
    "min(9)",
    "min7(9)",
    "min7(11)",
    "minMaj7",
    "minMaj7(9)",
    "dim",
    "dim7",
    "7th",
    "7sus4",
    "7b5",
    "7(9)",
    "7#11",
    "7(13)",
    "7(b9)",
    "7(b13)",
    "7(#9)",
    "Maj7aug",
    "7aug",
    "1+8",
    "1+5",
    "sus4",
    "1+2+5",
    "cancel",
)

CHORD_TYPE_TO_INDEX: dict[str, int] = {name: idx for idx, name in enumerate(CHORD_TYPES)}

# Full 36-bit chord_play_mask bits (bits 0..33 = Maj..1+2+5, bit 34 = autostart, bit 35 = bit35).
FULL_CHORD_PLAY_MASK = (1 << 36) - 1
FULL_NOTE_PLAY_MASK = (1 << 12) - 1

NTRType = Literal["root-trans", "root-fixed", "guitar"]

STANDARD_NTT_RULES: tuple[str, ...] = (
    "bypass",
    "melody",
    "chord",
    "melodic-minor",
    "melodic-minor-5th",
    "harmonic-minor",
    "harmonic-minor-5th",
    "natural-minor",
    "natural-minor-5th",
    "dorian",
    "dorian-5th",
)

GUITAR_NTT_RULES: tuple[str, ...] = (
    "all-purpose",
    "stroke",
    "arpeggio",
)

CTAB_NTT_RULES: tuple[str, ...] = (
    "bypass",
    "melody",
    "chord",
    "bass",
    "melodic-minor",
    "harmonic-minor",
)

StandardNTTRule = Literal[
    "bypass",
    "melody",
    "chord",
    "melodic-minor",
    "melodic-minor-5th",
    "harmonic-minor",
    "harmonic-minor-5th",
    "natural-minor",
    "natural-minor-5th",
    "dorian",
    "dorian-5th",
]

GuitarNTTRule = Literal[
    "all-purpose",
    "stroke",
    "arpeggio",
]

CtabNTTRule = Literal[
    "bypass",
    "melody",
    "chord",
    "bass",
    "melodic-minor",
    "harmonic-minor",
]

RetriggerRule = Literal[
    "stop",
    "pitch-shift",
    "pitch-shift-to-root",
    "retrigger",
    "retrigger-to-root",
    "note-generator",
]

StyleEventType = Literal[
    "note_on",
    "note_off",
    "poly_aftertouch",
    "cc",
    "pc",
    "channel_pressure",
    "pitch_bend",
    "sysex",
    "meta_sequence",
    "meta_text",
    "meta_copyright",
    "meta_track_name",
    "meta_instrument",
    "meta_lyric",
    "meta_marker",
    "meta_cue",
    "meta_channel_prefix",
    "meta_port",
    "meta_tempo",
    "meta_smpte_offset",
    "meta_time_sig",
    "meta_key_sig",
    "meta_unknown",
]

OTSPartName = Literal["right1", "right2", "right3", "left"]

VALID_TIME_SIG_DENOMS: tuple[int, ...] = (1, 2, 4, 8, 16, 32, 64, 128)


def ticks_per_bar(num: int, denom: int, ppq: int = DEFAULT_PPQ) -> int:
    """Return exact MIDI ticks per bar for a time signature and PPQ.

    Examples at ``ppq=1920``:
      - 4/4 -> 7680
      - 3/4 -> 5760
      - 6/8 -> 5760
      - 7/8 -> 6720
      - 5/4 -> 9600
    """
    if num < 1:
        raise ValueError(f"Time signature numerator must be >= 1, got {num}")
    if denom < 1:
        raise ValueError(f"Time signature denominator must be >= 1, got {denom}")
    if ppq < 1:
        raise ValueError(f"PPQ must be >= 1, got {ppq}")
    return int(round(num * (4 / denom) * ppq))


def _coerce_bytes(value: Any) -> Optional[bytes]:
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value)
    if isinstance(value, list):
        return bytes(value)
    if isinstance(value, str):
        cleaned = value.replace(" ", "").replace("\n", "").replace("\t", "")
        return bytes.fromhex(cleaned)
    raise TypeError(f"Cannot convert {type(value).__name__} to bytes")


def _bytes_to_hex(value: Optional[bytes]) -> Optional[str]:
    if value is None:
        return None
    return value.hex().upper()


def _validate_power_of_two_denom(denom: int) -> int:
    if denom not in VALID_TIME_SIG_DENOMS:
        if denom < 1 or (denom & (denom - 1)) != 0:
            raise ValueError(
                f"Time signature denominator must be a power of 2 in {VALID_TIME_SIG_DENOMS}, got {denom}"
            )
    return denom


def denom_to_smf_dd(denom: int) -> int:
    """Convert musical denominator (e.g. 4, 8) to SMF meta 0x58 power-of-2 byte (2, 3)."""
    _validate_power_of_two_denom(denom)
    return int(round(math.log2(denom)))


class StyleEvent(BaseModel):
    """A single timestamped MIDI, SysEx, or Meta event inside a style section."""

    tick: int = Field(ge=0, description="Tick offset from start of section (or prologue).")
    event_type: StyleEventType
    channel: Optional[int] = Field(default=None, ge=0, le=15)
    note: Optional[int] = Field(default=None, ge=0, le=127)
    velocity: Optional[int] = Field(default=None, ge=0, le=127)
    controller: Optional[int] = Field(default=None, ge=0, le=127)
    value: Optional[int] = Field(
        default=None,
        description=(
            "CC value (0..127), PC (0..127), channel pressure (0..127), "
            "pitch bend 14-bit unsigned (0..16383, center=8192), "
            "meta tempo (microseconds/quarter), or sequence/prefix/port number."
        ),
    )
    text: Optional[str] = None
    sysex_data: Optional[bytes] = None
    meta_type: Optional[int] = Field(default=None, ge=0, le=127)
    raw_data: Optional[bytes] = None
    time_sig_num: Optional[int] = Field(default=None, ge=1, le=255)
    time_sig_denom: Optional[int] = Field(default=None, ge=1, le=128)
    time_sig_cc: Optional[int] = Field(default=None, ge=0, le=255)
    time_sig_bb: Optional[int] = Field(default=None, ge=0, le=255)
    key_sig_sf: Optional[int] = Field(default=None, ge=-7, le=7)
    key_sig_mi: Optional[int] = Field(default=None, ge=0, le=1)

    @field_validator("sysex_data", "raw_data", mode="before")
    @classmethod
    def _parse_bytes(cls, v: Any) -> Optional[bytes]:
        return _coerce_bytes(v)

    @field_serializer("sysex_data", "raw_data", when_used="json")
    def _ser_bytes(self, v: Optional[bytes]) -> Optional[str]:
        return _bytes_to_hex(v)

    @model_validator(mode="after")
    def _check_ranges(self) -> "StyleEvent":
        if self.event_type == "pitch_bend" and self.value is not None:
            if not (0 <= self.value <= 16383):
                raise ValueError(f"pitch_bend value must be in 0..16383, got {self.value}")
        elif self.event_type in ("cc", "pc", "channel_pressure") and self.value is not None:
            if not (0 <= self.value <= 127):
                raise ValueError(f"{self.event_type} value must be in 0..127, got {self.value}")
        elif self.event_type == "meta_time_sig" and self.time_sig_denom is not None:
            _validate_power_of_two_denom(self.time_sig_denom)
        return self


class ChannelSetup(BaseModel):
    """Setup parameters emitted inside the SInt section for style channels 9..16 (0-based 8..15)."""

    channel: int = Field(ge=8, le=15, description="0-based MIDI channel (8..15 = Ch 9..16).")
    role: Optional[str] = Field(default=None, description="Canonical Yamaha role name.")
    msb: int = Field(default=0, ge=0, le=127)
    lsb: int = Field(default=0, ge=0, le=127)
    pc_midi: int = Field(default=0, ge=0, le=127)
    volume: int = Field(default=100, ge=0, le=127)
    pan: int = Field(default=64, ge=0, le=127)
    expression: int = Field(default=127, ge=0, le=127)
    reverb: int = Field(default=40, ge=0, le=127)
    chorus: int = Field(default=0, ge=0, le=127)
    variation: int = Field(default=0, ge=0, le=127)
    voice_name: str = ""
    is_drum: bool = False
    is_megavoice: bool = False
    extra_events: list[StyleEvent] = Field(default_factory=list)

    @model_validator(mode="after")
    def _populate_role(self) -> "ChannelSetup":
        if not self.role:
            self.role = CANONICAL_CHANNEL_NAMES[self.channel]
        return self


class StyleSection(BaseModel):
    """A single named section inside an SFF2 style track."""

    name: str
    bars: int = Field(ge=0)
    events: list[StyleEvent] = Field(default_factory=list)
    length_ticks: Optional[int] = Field(
        default=None,
        ge=0,
        description="Optional exact tick length preserved from binary decode for alignment checks.",
    )


class Ctb2Zone(BaseModel):
    """A single 6-byte note range zone (low / middle / high) inside a CASM Ctb2 block."""

    ntr: NTRType = "root-trans"
    ntt_bass: bool = False
    ntt_rule: str = "melody"
    high_key: int = Field(default=11, ge=0, le=11, description="0=C .. 11=B")
    note_low_limit: int = Field(default=0, ge=0, le=127)
    note_high_limit: int = Field(default=127, ge=0, le=127)
    retrigger_rule: RetriggerRule = "pitch-shift"

    @model_validator(mode="after")
    def _validate_ntt_for_ntr(self) -> "Ctb2Zone":
        if self.ntr == "guitar":
            if self.ntt_rule not in GUITAR_NTT_RULES:
                raise ValueError(
                    f"Guitar NTR requires ntt_rule in {GUITAR_NTT_RULES}, got {self.ntt_rule!r}"
                )
        else:
            if self.ntt_rule not in STANDARD_NTT_RULES:
                raise ValueError(
                    f"NTR {self.ntr!r} requires ntt_rule in {STANDARD_NTT_RULES}, got {self.ntt_rule!r}"
                )
        return self


class CASMRule(BaseModel):
    """A CASM channel table entry (`Ctb2` for SFF2/SFF GE or legacy SFF1 `Ctab`)."""

    rule_type: Literal["Ctb2", "Ctab"] = "Ctb2"
    source_channel: int = Field(ge=0, le=15)
    name: str = ""
    dest_channel: int = Field(ge=0, le=15)
    editable: bool = True
    note_play_mask: int = Field(
        default=FULL_NOTE_PLAY_MASK,
        ge=0,
        le=FULL_NOTE_PLAY_MASK,
        description="12-bit mask (bit 0=C .. bit 11=B).",
    )
    chord_play_mask: int = Field(
        default=FULL_CHORD_PLAY_MASK,
        ge=0,
        le=FULL_CHORD_PLAY_MASK,
        description="36-bit mask (bits 0..33 = chord types, bit 34 = autostart, bit 35 = bit35).",
    )
    source_chord_key: int = Field(default=0, ge=0, le=11, description="0=C .. 11=B")
    source_chord_type: int = Field(
        default=0,
        ge=0,
        le=34,
        description="Yamaha chord type index 0..34 (0=Maj .. 33=1+2+5, 34=cancel).",
    )
    lowest_note_of_middle: int = Field(default=0, ge=0, le=127)
    highest_note_of_middle: int = Field(default=127, ge=0, le=127)
    low: Ctb2Zone = Field(default_factory=Ctb2Zone)
    middle: Ctb2Zone = Field(default_factory=Ctb2Zone)
    high: Ctb2Zone = Field(default_factory=Ctb2Zone)
    trailing_bytes: bytes = Field(
        default=b"\x00" * 7,
        description="Exact 7 trailing bytes of a Ctb2 block.",
    )
    # Legacy SFF1 Ctab fields.
    ctab_ntt: Optional[CtabNTTRule] = None
    special_features_type: int = Field(default=0, ge=0, le=255)
    special_features_data: bytes = b""

    @field_validator("trailing_bytes", "special_features_data", mode="before")
    @classmethod
    def _parse_bytes(cls, v: Any) -> bytes:
        coerced = _coerce_bytes(v)
        return b"" if coerced is None else coerced

    @field_serializer("trailing_bytes", "special_features_data", when_used="json")
    def _ser_bytes(self, v: bytes) -> str:
        return v.hex().upper()

    @model_validator(mode="after")
    def _validate_trailing(self) -> "CASMRule":
        if self.rule_type == "Ctb2" and len(self.trailing_bytes) != 7:
            raise ValueError(
                f"Ctb2 trailing_bytes must be exactly 7 bytes, got {len(self.trailing_bytes)}"
            )
        return self

    @property
    def source_chord_type_name(self) -> str:
        return CHORD_TYPES[self.source_chord_type]


class CnttOverride(BaseModel):
    """Optional `Cntt` NTT override subchunk inside a CASM `CSEG`."""

    source_channel: int = Field(ge=0, le=15)
    ntt_bass: bool = False
    ntt_rule: StandardNTTRule = "melody"


class CASMSegment(BaseModel):
    """A single `CSEG` block inside the `CASM` chunk."""

    sections: list[str] = Field(min_length=1)
    rules: list[CASMRule] = Field(default_factory=list)
    cntt_overrides: list[CnttOverride] = Field(default_factory=list)


class OTSPart(BaseModel):
    """Voice and mixer settings for one OTS keyboard part (Right 1/2/3 or Left)."""

    part_name: OTSPartName = "right1"
    channel: int = Field(default=0, ge=0, le=15)
    msb: int = Field(default=0, ge=0, le=127)
    lsb: int = Field(default=0, ge=0, le=127)
    pc_midi: int = Field(default=0, ge=0, le=127)
    volume: int = Field(default=100, ge=0, le=127)
    pan: int = Field(default=64, ge=0, le=127)
    expression: int = Field(default=127, ge=0, le=127)
    reverb: int = Field(default=40, ge=0, le=127)
    chorus: int = Field(default=0, ge=0, le=127)
    variation: int = Field(default=0, ge=0, le=127)
    voice_name: str = ""
    extra_events: list[StyleEvent] = Field(default_factory=list)


class OTSPreset(BaseModel):
    """One of the 4 One Touch Setting presets stored as MTrk tracks inside `OTSc`."""

    index: int = Field(ge=1, le=4)
    parts: list[OTSPart] = Field(min_length=1, max_length=4)
    sysex_events: list[bytes] = Field(default_factory=list)

    @field_validator("sysex_events", mode="before")
    @classmethod
    def _parse_sysex_list(cls, v: Any) -> list[bytes]:
        if not v:
            return []
        return [_coerce_bytes(item) or b"" for item in v]

    @field_serializer("sysex_events", when_used="json")
    def _ser_sysex_list(self, v: list[bytes]) -> list[str]:
        return [item.hex().upper() for item in v]


class MDBRecord(BaseModel):
    """Music Finder / MDB metadata record (`FNRc` / `FNRP`)."""

    tempo_bpm: float = Field(gt=0)
    time_num: int = Field(default=4, ge=1, le=255)
    time_denom: int = Field(default=4, ge=1, le=255)
    song: str = ""
    genre: str = ""
    keyword1: str = ""
    keyword2: str = ""

    @property
    def tempo_us_per_qn(self) -> int:
        return int(round(60_000_000 / self.tempo_bpm))


class StyleDocument(BaseModel):
    """Complete AST representing a Yamaha SFF2 / SFF GE (or legacy SFF1) style."""

    name: str
    tempo_bpm: float = Field(default=120.0, gt=0)
    time_sig_num: int = Field(default=4, ge=1, le=255)
    time_sig_denom: int = Field(default=4, ge=1, le=128)
    key_sig_sf: int = Field(default=0, ge=-7, le=7)
    key_sig_mi: int = Field(default=0, ge=0, le=1)
    ppq: int = Field(default=DEFAULT_PPQ, ge=1)
    format_version: Literal["SFF2", "SFF1"] = "SFF2"
    channels: list[ChannelSetup] = Field(default_factory=list)
    sections: list[StyleSection] = Field(default_factory=list)
    casm_segments: list[CASMSegment] = Field(default_factory=list)
    ots_presets: list[OTSPreset] = Field(default_factory=list)
    mdb_records: list[MDBRecord] = Field(default_factory=list)
    prologue_sysex: list[bytes] = Field(default_factory=list)
    sint_sysex: list[bytes] = Field(default_factory=list)
    extra_prologue_events: list[StyleEvent] = Field(default_factory=list)

    @field_validator("prologue_sysex", "sint_sysex", mode="before")
    @classmethod
    def _parse_sysex_list(cls, v: Any) -> list[bytes]:
        if not v:
            return []
        return [_coerce_bytes(item) or b"" for item in v]

    @field_serializer("prologue_sysex", "sint_sysex", when_used="json")
    def _ser_sysex_list(self, v: list[bytes]) -> list[str]:
        return [item.hex().upper() for item in v]

    @model_validator(mode="after")
    def _validate_time_sig(self) -> "StyleDocument":
        _validate_power_of_two_denom(self.time_sig_denom)
        return self

    def ticks_per_bar(self) -> int:
        return ticks_per_bar(self.time_sig_num, self.time_sig_denom, self.ppq)


class ValidationReport(BaseModel):
    """Result returned by `validate_sff2()`."""

    valid: bool
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    stats: dict[str, Any] = Field(default_factory=dict)
