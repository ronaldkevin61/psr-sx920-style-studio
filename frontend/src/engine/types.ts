/**
 * Core TypeScript types and constants for Yamaha SFF2 / SFF GE styles
 * and the browser-side PSR-SX920 arranger engine.
 *
 * Clean-room MIT implementation aligned 1:1 with `backend/app/models/schemas.py`.
 */

export const DEFAULT_PPQ = 1920;

export const XG_SYSTEM_ON_SYSEX_HEX = "F043104C00007E00F7";
export const XG_SYSTEM_ON_SYSEX_BYTES = new Uint8Array([
  0xf0, 0x43, 0x10, 0x4c, 0x00, 0x00, 0x7e, 0x00, 0xf7,
]);

export const DEFAULT_TRAILING_BYTES_HEX = "00000000000000";

/**
 * 15 musical style sections in canonical Yamaha playback/layout order.
 * NOTE: The Break section marker is always `"Fill In BA"` — NEVER `"Break"`.
 */
export const CANONICAL_MUSICAL_SECTIONS = [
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
  "Fill In BA",
  "Ending A",
  "Ending B",
  "Ending C",
] as const;

export type CanonicalMusicalSection = (typeof CANONICAL_MUSICAL_SECTIONS)[number];

/** All 16 canonical Yamaha SFF style markers (`SInt` setup + 15 musical sections). */
export const CANONICAL_SECTIONS = [
  "SInt",
  ...CANONICAL_MUSICAL_SECTIONS,
] as const;

export type CanonicalSection = (typeof CANONICAL_SECTIONS)[number];

/** 0-based MIDI channels 8..15 corresponding to Yamaha style channels Ch 9..16. */
export const STYLE_CHANNELS = [8, 9, 10, 11, 12, 13, 14, 15] as const;

export type StyleChannelIndex = (typeof STYLE_CHANNELS)[number];

export const CANONICAL_CHANNEL_NAMES: Record<number, string> = {
  8: "Rhythm 1",
  9: "Rhythm 2",
  10: "Bass",
  11: "Chord 1",
  12: "Chord 2",
  13: "Pad",
  14: "Phrase 1",
  15: "Phrase 2",
};

export const NOTE_NAMES = [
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
] as const;

/** All 35 Yamaha SFF chord types (indices 0..34; index 34 is `"cancel"`). */
export const CHORD_TYPES = [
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
] as const;

export type ChordType = (typeof CHORD_TYPES)[number];

export const CHORD_TYPE_TO_INDEX: Record<ChordType, number> = CHORD_TYPES.reduce(
  (acc, name, idx) => {
    acc[name] = idx;
    return acc;
  },
  {} as Record<ChordType, number>
);

/**
 * Full 36-bit `chord_play_mask` (bits 0..33 = Maj..1+2+5, bit 34 = autostart, bit 35 = bit35).
 * Stored as a safe JS number (`68719476735`, well within `Number.MAX_SAFE_INTEGER`).
 */
export const FULL_CHORD_PLAY_MASK = 0x0fffffffff;

/** Full 12-bit `note_play_mask` (bit 0 = C .. bit 11 = B). */
export const FULL_NOTE_PLAY_MASK = 0x0fff;

export const STANDARD_NTT_RULES = [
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
] as const;

export const GUITAR_NTT_RULES = [
  "all-purpose",
  "stroke",
  "arpeggio",
] as const;

export const CTAB_NTT_RULES = [
  "bypass",
  "melody",
  "chord",
  "bass",
  "melodic-minor",
  "harmonic-minor",
] as const;

export const RETRIGGER_RULES = [
  "stop",
  "pitch-shift",
  "pitch-shift-to-root",
  "retrigger",
  "retrigger-to-root",
  "note-generator",
] as const;

export const VALID_TIME_SIG_DENOMS = [1, 2, 4, 8, 16, 32, 64, 128] as const;

export type NTRType = "root-trans" | "root-fixed" | "guitar";
export type StandardNTTRule = (typeof STANDARD_NTT_RULES)[number];
export type GuitarNTTRule = (typeof GUITAR_NTT_RULES)[number];
export type CtabNTTRule = (typeof CTAB_NTT_RULES)[number];
export type RetriggerRule = (typeof RETRIGGER_RULES)[number];
export type FormatVersion = "SFF2" | "SFF1";
export type OTSPartName = "right1" | "right2" | "right3" | "left";

export type StyleEventType =
  | "note_on"
  | "note_off"
  | "poly_aftertouch"
  | "cc"
  | "pc"
  | "channel_pressure"
  | "pitch_bend"
  | "sysex"
  | "meta_sequence"
  | "meta_text"
  | "meta_copyright"
  | "meta_track_name"
  | "meta_instrument"
  | "meta_lyric"
  | "meta_marker"
  | "meta_cue"
  | "meta_channel_prefix"
  | "meta_port"
  | "meta_tempo"
  | "meta_smpte_offset"
  | "meta_time_sig"
  | "meta_key_sig"
  | "meta_unknown";

export interface StyleEvent {
  tick: number;
  event_type: StyleEventType;
  channel?: number | null;
  note?: number | null;
  velocity?: number | null;
  controller?: number | null;
  value?: number | null;
  text?: string | null;
  /** Uppercase hex bytes (e.g. `"F043104C00007E00F7"`), matching FastAPI JSON. */
  sysex_data?: string | null;
  meta_type?: number | null;
  /** Uppercase hex bytes for raw meta payloads. */
  raw_data?: string | null;
  time_sig_num?: number | null;
  time_sig_denom?: number | null;
  time_sig_cc?: number | null;
  time_sig_bb?: number | null;
  key_sig_sf?: number | null;
  key_sig_mi?: number | null;
}

export interface ChannelSetup {
  /** 0-based MIDI channel (8..15 = Ch 9..16). */
  channel: number;
  role?: string | null;
  msb: number;
  lsb: number;
  pc_midi: number;
  volume: number;
  pan: number;
  expression: number;
  reverb: number;
  chorus: number;
  variation: number;
  voice_name: string;
  is_drum: boolean;
  is_megavoice: boolean;
  extra_events: StyleEvent[];
}

export interface StyleSection {
  name: string;
  bars: number;
  events: StyleEvent[];
  length_ticks?: number | null;
}

export interface Ctb2Zone {
  ntr: NTRType;
  ntt_bass: boolean;
  ntt_rule: StandardNTTRule | GuitarNTTRule | string;
  /** 0=C .. 11=B */
  high_key: number;
  note_low_limit: number;
  note_high_limit: number;
  retrigger_rule: RetriggerRule;
}

export interface CASMRule {
  rule_type: "Ctb2" | "Ctab";
  source_channel: number;
  name: string;
  dest_channel: number;
  editable: boolean;
  /** 12-bit mask (bit 0=C .. bit 11=B). */
  note_play_mask: number;
  /** 36-bit mask (bits 0..33 = chord types, bit 34 = autostart, bit 35 = bit35). */
  chord_play_mask: number;
  /** 0=C .. 11=B */
  source_chord_key: number;
  /** Yamaha chord type index 0..34 (0=Maj .. 33=1+2+5, 34=cancel). */
  source_chord_type: number;
  lowest_note_of_middle: number;
  highest_note_of_middle: number;
  low: Ctb2Zone;
  middle: Ctb2Zone;
  high: Ctb2Zone;
  /** Exact 7 trailing bytes as uppercase hex (14 hex chars) for Ctb2. */
  trailing_bytes: string;
  /** Legacy SFF1 Ctab fields. */
  ctab_ntt?: CtabNTTRule | null;
  special_features_type: number;
  /** Uppercase hex bytes. */
  special_features_data: string;
}

export interface CnttOverride {
  source_channel: number;
  ntt_bass: boolean;
  ntt_rule: StandardNTTRule;
}

export interface CASMSegment {
  sections: string[];
  rules: CASMRule[];
  cntt_overrides: CnttOverride[];
}

export interface OTSPart {
  part_name: OTSPartName;
  channel: number;
  msb: number;
  lsb: number;
  pc_midi: number;
  volume: number;
  pan: number;
  expression: number;
  reverb: number;
  chorus: number;
  variation: number;
  voice_name: string;
  extra_events: StyleEvent[];
}

export interface OTSPreset {
  index: number;
  parts: OTSPart[];
  /** Uppercase hex SysEx messages. */
  sysex_events: string[];
}

export interface MDBRecord {
  tempo_bpm: number;
  time_num: number;
  time_denom: number;
  song: string;
  genre: string;
  keyword1: string;
  keyword2: string;
}

export interface StyleDocument {
  name: string;
  tempo_bpm: number;
  time_sig_num: number;
  time_sig_denom: number;
  key_sig_sf: number;
  key_sig_mi: number;
  ppq: number;
  format_version: FormatVersion;
  channels: ChannelSetup[];
  sections: StyleSection[];
  casm_segments: CASMSegment[];
  ots_presets: OTSPreset[];
  mdb_records: MDBRecord[];
  /** Uppercase hex SysEx messages emitted before SInt. */
  prologue_sysex: string[];
  /** Uppercase hex SysEx messages emitted inside SInt. */
  sint_sysex: string[];
  extra_prologue_events: StyleEvent[];
}

export interface ValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  stats: Record<string, unknown>;
}

export interface ActiveChord {
  /** Root pitch class 0..11 (0=C .. 11=B). */
  root: number;
  /** Yamaha chord type index 0..34. */
  typeIndex: number;
  /** Canonical Yamaha chord type name. */
  typeName: ChordType;
  /** Bass pitch class 0..11 (equals root unless slash chord). */
  bass: number;
  /** Human-readable display name (e.g. `"C"`, `"Cm"`, `"Cmaj7"`, `"C/E"`). */
  name: string;
}

export type ChordRecognitionMode =
  | "single_finger"
  | "fingered"
  | "fingered_on_bass";

export type ArrangerState = "stopped" | "sync_wait" | "playing";

export interface ChannelMixState {
  muted: boolean;
  solo: boolean;
  volume: number;
  pan: number;
}

export interface ArrangerTelemetry {
  state: ArrangerState;
  activeSection: string;
  queuedSection: string | null;
  /** 1-indexed current bar inside the active section. */
  bar: number;
  /** 1-indexed current beat inside the current bar. */
  beat: number;
  tickInSection: number;
  totalBars: number;
  bpm: number;
  activeChord: ActiveChord;
  /** 8 normalized activity meters (0..1) for style channels Ch 9..16 (indices 0..7). */
  channelMeters: number[];
  /** Active OTS preset number (1..4). */
  activeOts: number;
  autoFill: boolean;
  syncStart: boolean;
  acmp: boolean;
}

export interface MidiChannelSetupOptions {
  msb: number;
  lsb: number;
  pc_midi: number;
  volume?: number;
  pan?: number;
  expression?: number;
  reverb?: number;
  chorus?: number;
  variation?: number;
  is_drum?: boolean;
  voice_name?: string;
}

export interface MidiSink {
  noteOn(channel: number, note: number, velocity: number): void;
  noteOff(channel: number, note: number): void;
  controlChange(channel: number, controller: number, value: number): void;
  programChange(channel: number, program: number): void;
  pitchBend(channel: number, value14bit: number): void;
  sysex(bytes: Uint8Array): void;
  allNotesOff(): void;
  setupChannel?(channel: number, opts: MidiChannelSetupOptions): void;
}

// ---------------------------------------------------------------------------
// Shared browser-safe utilities
// ---------------------------------------------------------------------------

/**
 * Exact MIDI ticks per bar for a time signature and PPQ.
 * Examples at `ppq = 1920`: 4/4 -> 7680, 3/4 -> 5760, 6/8 -> 5760, 7/8 -> 6720.
 */
export function ticksPerBar(
  num: number,
  denom: number,
  ppq: number = DEFAULT_PPQ
): number {
  if (num < 1) {
    throw new Error(`Time signature numerator must be >= 1, got ${num}`);
  }
  if (denom < 1) {
    throw new Error(`Time signature denominator must be >= 1, got ${denom}`);
  }
  if (ppq < 1) {
    throw new Error(`PPQ must be >= 1, got ${ppq}`);
  }
  return Math.round(num * (4 / denom) * ppq);
}

/** Validate power-of-two time signature denominator and return SMF meta 0x58 `dd` exponent. */
export function denomToSmfDd(denom: number): number {
  if (denom < 1 || (denom & (denom - 1)) !== 0 || denom > 128) {
    throw new Error(
      `Time signature denominator must be a power of 2 in [${VALID_TIME_SIG_DENOMS.join(", ")}], got ${denom}`
    );
  }
  return Math.round(Math.log2(denom));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0").toUpperCase();
  }
  return out;
}

export function hexToBytes(hex: string | Uint8Array | null | undefined): Uint8Array {
  if (!hex) return new Uint8Array(0);
  if (hex instanceof Uint8Array) return hex;
  const cleaned = hex.replace(/[\s\n\t]+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length % 2 !== 0) {
    throw new Error(`Invalid hex string length (${cleaned.length}): ${hex}`);
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`Invalid hex byte at index ${i * 2}: ${cleaned.slice(i * 2, i * 2 + 2)}`);
    }
    out[i] = byte;
  }
  return out;
}

/** Return raw SysEx payload without leading 0xF0 and guaranteed trailing 0xF7. */
export function normalizeSysexPayload(input: string | Uint8Array): Uint8Array {
  const raw = typeof input === "string" ? hexToBytes(input) : input;
  const start = raw.length > 0 && raw[0] === 0xf0 ? 1 : 0;
  const body = raw.subarray(start);
  if (body.length > 0 && body[body.length - 1] === 0xf7) {
    return body;
  }
  const out = new Uint8Array(body.length + 1);
  out.set(body, 0);
  out[body.length] = 0xf7;
  return out;
}

/** Safe 36-bit chord_play_mask bit reader (avoids JS 32-bit bitwise truncation). */
export function isChordTypeEnabled(mask: number, chordTypeIndex: number): boolean {
  if (chordTypeIndex < 0 || chordTypeIndex > 35) return false;
  return (BigInt(Math.trunc(mask)) & (1n << BigInt(chordTypeIndex))) !== 0n;
}

/** Safe 12-bit note_play_mask bit reader (bit 0 = C .. bit 11 = B). */
export function isNoteEnabled(mask: number, pitchClass: number): boolean {
  const pc = ((pitchClass % 12) + 12) % 12;
  return (mask & (1 << pc)) !== 0;
}

/** Create a default `Ctb2Zone`. */
export function createDefaultCtb2Zone(overrides: Partial<Ctb2Zone> = {}): Ctb2Zone {
  return {
    ntr: "root-trans",
    ntt_bass: false,
    ntt_rule: "melody",
    high_key: 11,
    note_low_limit: 0,
    note_high_limit: 127,
    retrigger_rule: "pitch-shift",
    ...overrides,
  };
}

/** Create a default `CASMRule` (`Ctb2`) for a style channel. */
export function createDefaultCasmRule(
  channel: number,
  name: string = CANONICAL_CHANNEL_NAMES[channel] ?? `Ch ${channel + 1}`,
  overrides: Partial<CASMRule> = {}
): CASMRule {
  const isDrum = channel === 8 || channel === 9;
  const isBass = channel === 10;
  const isChordOrPad = channel === 11 || channel === 12 || channel === 13;

  const zoneDefaults: Ctb2Zone = isDrum
    ? createDefaultCtb2Zone({
        ntr: "root-fixed",
        ntt_rule: "bypass",
        retrigger_rule: "stop",
      })
    : isBass
      ? createDefaultCtb2Zone({
          ntr: "root-trans",
          ntt_bass: true,
          ntt_rule: "melody",
          retrigger_rule: "pitch-shift-to-root",
        })
      : isChordOrPad
        ? createDefaultCtb2Zone({
            ntr: "root-trans",
            ntt_rule: "chord",
            retrigger_rule: "pitch-shift",
          })
        : createDefaultCtb2Zone({
            ntr: "root-trans",
            ntt_rule: "melody",
            retrigger_rule: "pitch-shift",
          });

  return {
    rule_type: "Ctb2",
    source_channel: channel,
    name,
    dest_channel: channel,
    editable: true,
    note_play_mask: FULL_NOTE_PLAY_MASK,
    chord_play_mask: FULL_CHORD_PLAY_MASK,
    source_chord_key: 0,
    source_chord_type: 0,
    lowest_note_of_middle: 0,
    highest_note_of_middle: 127,
    low: { ...zoneDefaults },
    middle: { ...zoneDefaults },
    high: { ...zoneDefaults },
    trailing_bytes: DEFAULT_TRAILING_BYTES_HEX,
    ctab_ntt: null,
    special_features_type: 0,
    special_features_data: "",
    ...overrides,
  };
}
