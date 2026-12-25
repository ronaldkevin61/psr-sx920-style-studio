/**
 * Pure browser-safe binary writer for Yamaha SFF2 / SFF GE (and legacy SFF1) `.sty`
 * files, standard SMF Format 0 `.mid` export, and client-side hardware safety validator.
 *
 * Clean-room MIT implementation matching `backend/app/sff2/codec.py` byte-for-byte.
 */

import {
  CANONICAL_MUSICAL_SECTIONS,
  CANONICAL_SECTIONS,
  CTAB_NTT_RULES,
  DEFAULT_PPQ,
  GUITAR_NTT_RULES,
  STANDARD_NTT_RULES,
  XG_SYSTEM_ON_SYSEX_HEX,
  bytesToHex,
  denomToSmfDd,
  hexToBytes,
  normalizeSysexPayload,
  ticksPerBar,
  type CASMRule,
  type CASMSegment,
  type CnttOverride,
  type Ctb2Zone,
  type MDBRecord,
  type OTSPreset,
  type RetriggerRule,
  type StyleDocument,
  type StyleEvent,
  type StyleSection,
  type ValidationReport,
} from "./types.ts";

const NTR_TO_BYTE: Record<string, number> = {
  "root-trans": 0,
  "root-fixed": 1,
  guitar: 2,
};

const STD_NTT_TO_BYTE: Record<string, number> = Object.fromEntries(
  STANDARD_NTT_RULES.map((name, idx) => [name, idx])
);

const GTR_NTT_TO_BYTE: Record<string, number> = Object.fromEntries(
  GUITAR_NTT_RULES.map((name, idx) => [name, idx])
);

const CTAB_NTT_TO_BYTE: Record<string, number> = Object.fromEntries(
  CTAB_NTT_RULES.map((name, idx) => [name, idx])
);

const RETRIGGER_TO_BYTE: Record<RetriggerRule, number> = {
  stop: 0,
  "pitch-shift": 1,
  "pitch-shift-to-root": 2,
  retrigger: 3,
  "retrigger-to-root": 4,
  "note-generator": 5,
};

const MUSICAL_SECTION_ORDER = new Map<string, number>(
  CANONICAL_MUSICAL_SECTIONS.map((name, idx) => [name, idx])
);
const CANONICAL_MUSICAL_SET = new Set<string>(CANONICAL_MUSICAL_SECTIONS);
const CANONICAL_ALL_SET = new Set<string>(CANONICAL_SECTIONS);

const EVENT_SORT_ORDER: Record<string, number> = {
  meta_marker: 0,
  meta_track_name: 1,
  sysex: 2,
  meta_tempo: 3,
  meta_time_sig: 4,
  meta_key_sig: 5,
  cc: 6,
  pc: 7,
  pitch_bend: 8,
  channel_pressure: 9,
  poly_aftertouch: 10,
  note_off: 11,
  note_on: 12,
};

const utf8Encoder = new TextEncoder();
const XG_ON_NORM = normalizeSysexPayload(XG_SYSTEM_ON_SYSEX_HEX);

// ---------------------------------------------------------------------------
// Low-level byte buffer helpers
// ---------------------------------------------------------------------------

function u16BE(val: number): Uint8Array {
  return new Uint8Array([(val >>> 8) & 0xff, val & 0xff]);
}

function u32BE(val: number): Uint8Array {
  return new Uint8Array([
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ]);
}

function u24BE(val: number): Uint8Array {
  const clamped = Math.max(1, Math.min(0xffffff, Math.trunc(val)));
  return new Uint8Array([
    (clamped >>> 16) & 0xff,
    (clamped >>> 8) & 0xff,
    clamped & 0xff,
  ]);
}

function u40BE(val: number): Uint8Array {
  // Exact 36-bit/40-bit encoding without 32-bit JS bitwise truncation.
  const n = Math.trunc(val) % 0x1000000000;
  const hi = Math.floor(n / 0x100000000) & 0xff;
  const lo = n >>> 0;
  return new Uint8Array([
    hi,
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  ]);
}

function tagBytes(tag: string): Uint8Array {
  const out = new Uint8Array(tag.length);
  for (let i = 0; i < tag.length; i++) {
    out[i] = tag.charCodeAt(i) & 0xff;
  }
  return out;
}

function asciiPadded8(text: string): Uint8Array {
  const out = new Uint8Array(8);
  out.fill(0x20); // space padding
  const len = Math.min(8, text.length);
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    out[i] = code <= 0x7f ? code : 0x3f; // '?' for non-ASCII
  }
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function wrapChunk(tag: string, payload: Uint8Array): Uint8Array {
  return concatBytes([tagBytes(tag), u32BE(payload.length), payload]);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Variable-length quantities (MIDI VLQ)
// ---------------------------------------------------------------------------

/** Encode a non-negative integer as a MIDI variable-length quantity. */
export function encodeVlq(value: number): Uint8Array {
  if (value < 0) {
    throw new Error(`VLQ value must be >= 0, got ${value}`);
  }
  let v = Math.trunc(value);
  const rev: number[] = [v & 0x7f];
  v = Math.floor(v / 128);
  while (v > 0) {
    rev.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  rev.reverse();
  return new Uint8Array(rev);
}

// ---------------------------------------------------------------------------
// MIDI event encoder
// ---------------------------------------------------------------------------

function encodeMeta(metaType: number, payload: Uint8Array): Uint8Array {
  return concatBytes([
    new Uint8Array([0xff, metaType]),
    encodeVlq(payload.length),
    payload,
  ]);
}

/** Serialize a single `StyleEvent` (without delta time) into SMF wire bytes. */
export function encodeMidiEvent(event: StyleEvent): Uint8Array {
  const et = event.event_type;
  const ch = (event.channel ?? 0) & 0x0f;

  switch (et) {
    case "note_on":
      return new Uint8Array([
        0x90 | ch,
        (event.note ?? 0) & 0x7f,
        (event.velocity ?? 100) & 0x7f,
      ]);
    case "note_off":
      return new Uint8Array([
        0x80 | ch,
        (event.note ?? 0) & 0x7f,
        (event.velocity ?? 0) & 0x7f,
      ]);
    case "poly_aftertouch":
      return new Uint8Array([
        0xa0 | ch,
        (event.note ?? 0) & 0x7f,
        (event.velocity ?? 0) & 0x7f,
      ]);
    case "cc":
      return new Uint8Array([
        0xb0 | ch,
        (event.controller ?? 0) & 0x7f,
        (event.value ?? 0) & 0x7f,
      ]);
    case "pc":
      return new Uint8Array([0xc0 | ch, (event.value ?? 0) & 0x7f]);
    case "channel_pressure":
      return new Uint8Array([0xd0 | ch, (event.value ?? 0) & 0x7f]);
    case "pitch_bend": {
      const raw = event.value ?? 8192;
      if (raw < 0 || raw > 16383) {
        throw new Error(`pitch_bend value out of range 0..16383: ${raw}`);
      }
      const lsb = raw & 0x7f;
      const msb = (raw >> 7) & 0x7f;
      return new Uint8Array([0xe0 | ch, lsb, msb]);
    }
    case "sysex": {
      const payload = normalizeSysexPayload(event.sysex_data ?? "");
      return concatBytes([new Uint8Array([0xf0]), encodeVlq(payload.length), payload]);
    }
    case "meta_sequence": {
      const raw =
        event.raw_data != null
          ? hexToBytes(event.raw_data)
          : u16BE((event.value ?? 0) & 0xffff);
      return encodeMeta(0x00, raw);
    }
    case "meta_text":
      return encodeMeta(0x01, utf8Encoder.encode(event.text ?? ""));
    case "meta_copyright":
      return encodeMeta(0x02, utf8Encoder.encode(event.text ?? ""));
    case "meta_track_name":
      return encodeMeta(0x03, utf8Encoder.encode(event.text ?? ""));
    case "meta_instrument":
      return encodeMeta(0x04, utf8Encoder.encode(event.text ?? ""));
    case "meta_lyric":
      return encodeMeta(0x05, utf8Encoder.encode(event.text ?? ""));
    case "meta_marker":
      return encodeMeta(0x06, utf8Encoder.encode(event.text ?? ""));
    case "meta_cue":
      return encodeMeta(0x07, utf8Encoder.encode(event.text ?? ""));
    case "meta_channel_prefix":
      return encodeMeta(0x20, new Uint8Array([(event.value ?? 0) & 0xff]));
    case "meta_port":
      return encodeMeta(0x21, new Uint8Array([(event.value ?? 0) & 0xff]));
    case "meta_tempo":
      return encodeMeta(0x51, u24BE(event.value ?? 500_000));
    case "meta_smpte_offset": {
      const raw =
        event.raw_data != null ? hexToBytes(event.raw_data) : new Uint8Array(5);
      return encodeMeta(0x54, raw);
    }
    case "meta_time_sig": {
      const num = event.time_sig_num ?? 4;
      const dd = denomToSmfDd(event.time_sig_denom ?? 4);
      const cc = event.time_sig_cc ?? 24;
      const bb = event.time_sig_bb ?? 8;
      return encodeMeta(0x58, new Uint8Array([num, dd, cc, bb]));
    }
    case "meta_key_sig": {
      const sf = event.key_sig_sf ?? 0;
      const mi = event.key_sig_mi ?? 0;
      return encodeMeta(0x59, new Uint8Array([sf & 0xff, mi & 0xff]));
    }
    case "meta_unknown": {
      const metaType = event.meta_type ?? 0x7f;
      const raw = event.raw_data != null ? hexToBytes(event.raw_data) : new Uint8Array(0);
      return encodeMeta(metaType, raw);
    }
    default:
      throw new Error(`Unsupported event_type: ${String(et)}`);
  }
}

function encodeMtrk(
  eventsWithAbsTick: Array<[number, Uint8Array]>,
  eotTick: number
): Uint8Array {
  const parts: Uint8Array[] = [];
  let prevTick = 0;
  for (const [tick, raw] of eventsWithAbsTick) {
    const delta = Math.max(0, tick - prevTick);
    parts.push(encodeVlq(delta), raw);
    if (tick > prevTick) prevTick = tick;
  }
  const eotDelta = Math.max(0, eotTick - prevTick);
  parts.push(encodeVlq(eotDelta), new Uint8Array([0xff, 0x2f, 0x00]));
  return wrapChunk("MTrk", concatBytes(parts));
}

function compareEvents(a: StyleEvent, b: StyleEvent): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  const oa = EVENT_SORT_ORDER[a.event_type] ?? 13;
  const ob = EVENT_SORT_ORDER[b.event_type] ?? 13;
  if (oa !== ob) return oa - ob;
  return (a.channel ?? 0) - (b.channel ?? 0);
}

// ---------------------------------------------------------------------------
// CASM / CSEG / Sdec / Ctb2 / Ctab / Cntt encoders
// ---------------------------------------------------------------------------

function encodeCtCommon(rule: CASMRule): Uint8Array {
  const nameBytes = asciiPadded8(rule.name);
  const noteMask = rule.note_play_mask & 0x0fff;
  const chordBytes = u40BE(rule.chord_play_mask);
  return concatBytes([
    new Uint8Array([rule.source_channel & 0x0f]),
    nameBytes,
    new Uint8Array([rule.dest_channel & 0x0f, rule.editable ? 1 : 0]),
    u16BE(noteMask),
    chordBytes,
    new Uint8Array([rule.source_chord_key & 0x0f, rule.source_chord_type & 0xff]),
  ]);
}

function encodeCtb2Zone(zone: Ctb2Zone): Uint8Array {
  const ntrByte = NTR_TO_BYTE[zone.ntr];
  if (ntrByte === undefined) {
    throw new Error(`Invalid Ctb2Zone ntr: ${zone.ntr}`);
  }
  const ruleByte =
    zone.ntr === "guitar"
      ? GTR_NTT_TO_BYTE[zone.ntt_rule]
      : STD_NTT_TO_BYTE[zone.ntt_rule];
  if (ruleByte === undefined) {
    throw new Error(
      `Invalid ntt_rule '${zone.ntt_rule}' for ntr '${zone.ntr}'`
    );
  }
  const nttByte = ((zone.ntt_bass ? 1 : 0) << 7) | (ruleByte & 0x7f);
  const retrByte = RETRIGGER_TO_BYTE[zone.retrigger_rule];
  if (retrByte === undefined) {
    throw new Error(`Invalid retrigger_rule: ${zone.retrigger_rule}`);
  }
  return new Uint8Array([
    ntrByte,
    nttByte,
    zone.high_key & 0xff,
    zone.note_low_limit & 0xff,
    zone.note_high_limit & 0xff,
    retrByte,
  ]);
}

function encodeCtb2(rule: CASMRule): Uint8Array {
  const trailing = hexToBytes(rule.trailing_bytes);
  if (trailing.length !== 7) {
    throw new Error(
      `Ctb2 trailing_bytes must be exactly 7 bytes, got ${trailing.length}`
    );
  }
  const payload = concatBytes([
    encodeCtCommon(rule),
    new Uint8Array([
      rule.lowest_note_of_middle & 0xff,
      rule.highest_note_of_middle & 0xff,
    ]),
    encodeCtb2Zone(rule.low),
    encodeCtb2Zone(rule.middle),
    encodeCtb2Zone(rule.high),
    trailing,
  ]);
  return wrapChunk("Ctb2", payload);
}

function encodeCtab(rule: CASMRule): Uint8Array {
  let ntrByte = NTR_TO_BYTE[rule.middle.ntr] ?? 0;
  if (ntrByte > 1) ntrByte = 0;
  const ctabNttName =
    rule.ctab_ntt ??
    (rule.middle.ntt_rule in CTAB_NTT_TO_BYTE
      ? rule.middle.ntt_rule
      : "melody");
  const nttByte = CTAB_NTT_TO_BYTE[ctabNttName];
  const retrByte = RETRIGGER_TO_BYTE[rule.middle.retrigger_rule];
  const chunks: Uint8Array[] = [
    encodeCtCommon(rule),
    new Uint8Array([
      ntrByte,
      nttByte,
      rule.middle.high_key & 0xff,
      rule.middle.note_low_limit & 0xff,
      rule.middle.note_high_limit & 0xff,
      retrByte,
      rule.special_features_type & 0xff,
    ]),
  ];
  const specRaw = hexToBytes(rule.special_features_data);
  if (rule.special_features_type === 1) {
    const spec4 = new Uint8Array(4);
    spec4.set(specRaw.subarray(0, 4), 0);
    chunks.push(spec4);
  } else if (specRaw.length > 0) {
    chunks.push(specRaw);
  }
  return wrapChunk("Ctab", concatBytes(chunks));
}

function encodeCntt(cntt: CnttOverride): Uint8Array {
  const ruleByte = STD_NTT_TO_BYTE[cntt.ntt_rule];
  if (ruleByte === undefined) {
    throw new Error(`Invalid Cntt ntt_rule: ${cntt.ntt_rule}`);
  }
  const nttByte = ((cntt.ntt_bass ? 1 : 0) << 7) | (ruleByte & 0x7f);
  return wrapChunk(
    "Cntt",
    new Uint8Array([cntt.source_channel & 0x0f, nttByte])
  );
}

function encodeCasm(segments: CASMSegment[]): Uint8Array {
  const csegChunks: Uint8Array[] = [];
  for (const seg of segments) {
    const body: Uint8Array[] = [
      wrapChunk("Sdec", utf8Encoder.encode(seg.sections.join(","))),
    ];
    for (const rule of seg.rules) {
      body.push(rule.rule_type === "Ctab" ? encodeCtab(rule) : encodeCtb2(rule));
    }
    for (const cntt of seg.cntt_overrides) {
      body.push(encodeCntt(cntt));
    }
    csegChunks.push(wrapChunk("CSEG", concatBytes(body)));
  }
  return wrapChunk("CASM", concatBytes(csegChunks));
}

// ---------------------------------------------------------------------------
// OTSc & FNRc encoders
// ---------------------------------------------------------------------------

function encodeOtsc(presets: OTSPreset[]): Uint8Array {
  const ordered = [...presets].sort((a, b) => a.index - b.index);
  const tracks: Uint8Array[] = [];

  for (const preset of ordered) {
    const events: Array<[number, Uint8Array]> = [];
    for (const sx of preset.sysex_events) {
      events.push([
        0,
        encodeMidiEvent({ tick: 0, event_type: "sysex", sysex_data: sx }),
      ]);
    }
    for (const part of preset.parts) {
      const ch = part.channel;
      const setupEvs: StyleEvent[] = [
        { tick: 0, event_type: "cc", channel: ch, controller: 0, value: part.msb },
        { tick: 0, event_type: "cc", channel: ch, controller: 32, value: part.lsb },
        { tick: 0, event_type: "pc", channel: ch, value: part.pc_midi },
        { tick: 0, event_type: "cc", channel: ch, controller: 7, value: part.volume },
        { tick: 0, event_type: "cc", channel: ch, controller: 10, value: part.pan },
        {
          tick: 0,
          event_type: "cc",
          channel: ch,
          controller: 11,
          value: part.expression,
        },
        { tick: 0, event_type: "cc", channel: ch, controller: 91, value: part.reverb },
        { tick: 0, event_type: "cc", channel: ch, controller: 93, value: part.chorus },
        {
          tick: 0,
          event_type: "cc",
          channel: ch,
          controller: 94,
          value: part.variation,
        },
      ];
      for (const ev of setupEvs) {
        events.push([ev.tick, encodeMidiEvent(ev)]);
      }
      for (const ev of part.extra_events) {
        events.push([ev.tick, encodeMidiEvent(ev)]);
      }
    }
    events.sort((a, b) => a[0] - b[0]);
    const eotTick = events.reduce((max, item) => (item[0] > max ? item[0] : max), 0);
    tracks.push(encodeMtrk(events, eotTick));
  }
  return wrapChunk("OTSc", concatBytes(tracks));
}

function encodePascalStr(tag: string, text: string): Uint8Array {
  return wrapChunk(tag, utf8Encoder.encode(text));
}

function encodeFnrc(records: MDBRecord[]): Uint8Array {
  const fnrpChunks: Uint8Array[] = [];
  for (const rec of records) {
    const usPerQn = Math.round(60_000_000 / rec.tempo_bpm);
    const payload = concatBytes([
      u24BE(usPerQn),
      new Uint8Array([rec.time_num & 0xff, rec.time_denom & 0xff]),
      encodePascalStr("Mnam", rec.song),
      encodePascalStr("Gnam", rec.genre),
      encodePascalStr("Kwd1", rec.keyword1),
      encodePascalStr("Kwd2", rec.keyword2),
    ]);
    fnrpChunks.push(wrapChunk("FNRP", payload));
  }
  return wrapChunk("FNRc", concatBytes(fnrpChunks));
}

// ---------------------------------------------------------------------------
// Public API: writeSff2
// ---------------------------------------------------------------------------

/**
 * Serialize a `StyleDocument` into a binary Yamaha SFF2 (or SFF1) `.sty` byte array
 * matching `backend/app/sff2/codec.py` byte-for-byte.
 */
export function writeSff2(style: StyleDocument): Uint8Array {
  const tpb = ticksPerBar(style.time_sig_num, style.time_sig_denom, style.ppq);
  const mthd = wrapChunk(
    "MThd",
    concatBytes([u16BE(0), u16BE(1), u16BE(style.ppq)])
  );

  const trackEvents: Array<[number, Uint8Array]> = [];

  // 1. Prologue at tick 0
  const usPerQn = Math.round(60_000_000 / style.tempo_bpm);
  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_track_name",
      text: style.name,
    }),
  ]);

  const hasXgOn = style.prologue_sysex.some((sx) =>
    bytesEqual(normalizeSysexPayload(sx), XG_ON_NORM)
  );
  if (!hasXgOn) {
    trackEvents.push([
      0,
      encodeMidiEvent({
        tick: 0,
        event_type: "sysex",
        sysex_data: XG_SYSTEM_ON_SYSEX_HEX,
      }),
    ]);
  }
  for (const sx of style.prologue_sysex) {
    trackEvents.push([
      0,
      encodeMidiEvent({ tick: 0, event_type: "sysex", sysex_data: sx }),
    ]);
  }

  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_marker",
      text: style.format_version,
    }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({ tick: 0, event_type: "meta_tempo", value: usPerQn }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_time_sig",
      time_sig_num: style.time_sig_num,
      time_sig_denom: style.time_sig_denom,
      time_sig_cc: 24,
      time_sig_bb: 8,
    }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_key_sig",
      key_sig_sf: style.key_sig_sf,
      key_sig_mi: style.key_sig_mi,
    }),
  ]);
  for (const ev of [...style.extra_prologue_events].sort(compareEvents)) {
    trackEvents.push([ev.tick, encodeMidiEvent(ev)]);
  }

  // 2. SInt setup marker at tick 0
  trackEvents.push([
    0,
    encodeMidiEvent({ tick: 0, event_type: "meta_marker", text: "SInt" }),
  ]);
  const sortedChannels = [...style.channels].sort(
    (a, b) => a.channel - b.channel
  );
  for (const chSetup of sortedChannels) {
    const ch = chSetup.channel;
    const setupEvs: StyleEvent[] = [
      { tick: 0, event_type: "cc", channel: ch, controller: 0, value: chSetup.msb },
      { tick: 0, event_type: "cc", channel: ch, controller: 32, value: chSetup.lsb },
      { tick: 0, event_type: "pc", channel: ch, value: chSetup.pc_midi },
      { tick: 0, event_type: "cc", channel: ch, controller: 7, value: chSetup.volume },
      { tick: 0, event_type: "cc", channel: ch, controller: 10, value: chSetup.pan },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 11,
        value: chSetup.expression,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 91,
        value: chSetup.reverb,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 93,
        value: chSetup.chorus,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 94,
        value: chSetup.variation,
      },
    ];
    for (const ev of setupEvs) {
      trackEvents.push([0, encodeMidiEvent(ev)]);
    }
    for (const ev of chSetup.extra_events) {
      trackEvents.push([0, encodeMidiEvent(ev)]);
    }
  }
  for (const sx of style.sint_sysex) {
    trackEvents.push([
      0,
      encodeMidiEvent({ tick: 0, event_type: "sysex", sysex_data: sx }),
    ]);
  }

  const musicalSections: StyleSection[] = [];
  for (const sec of style.sections) {
    if (sec.name === "SInt") {
      for (const ev of sec.events) {
        if (ev.event_type === "meta_marker" && ev.text === "SInt") continue;
        trackEvents.push([0, encodeMidiEvent(ev)]);
      }
    } else {
      musicalSections.push(sec);
    }
  }

  // 3. Musical sections in canonical order at exact bar-aligned tick offsets
  musicalSections.sort(
    (a, b) =>
      (MUSICAL_SECTION_ORDER.get(a.name) ?? 999) -
      (MUSICAL_SECTION_ORDER.get(b.name) ?? 999)
  );
  let sectionStartTick = 0;
  for (const sec of musicalSections) {
    const secLen = sec.length_ticks != null ? sec.length_ticks : sec.bars * tpb;
    trackEvents.push([
      sectionStartTick,
      encodeMidiEvent({ tick: 0, event_type: "meta_marker", text: sec.name }),
    ]);
    const maxEventTick = secLen > 0 ? Math.max(0, secLen - 1) : 0;
    for (const ev of [...sec.events].sort(compareEvents)) {
      if (ev.event_type === "meta_marker" && ev.text === sec.name) continue;
      let clampedTick = ev.tick;
      if (
        (ev.event_type === "note_on" || ev.event_type === "note_off") &&
        secLen > 0
      ) {
        clampedTick = Math.min(Math.max(0, ev.tick), maxEventTick);
      } else if (secLen > 0) {
        clampedTick = Math.min(Math.max(0, ev.tick), secLen);
      }
      trackEvents.push([sectionStartTick + clampedTick, encodeMidiEvent(ev)]);
    }
    sectionStartTick += secLen;
  }

  const mtrk = encodeMtrk(trackEvents, sectionStartTick);
  const chunks: Uint8Array[] = [mthd, mtrk];
  if (style.casm_segments.length > 0) {
    chunks.push(encodeCasm(style.casm_segments));
  }
  if (style.ots_presets.length > 0) {
    chunks.push(encodeOtsc(style.ots_presets));
  }
  if (style.mdb_records.length > 0) {
    chunks.push(encodeFnrc(style.mdb_records));
  }
  return concatBytes(chunks);
}

// ---------------------------------------------------------------------------
// Public API: writeMidi (standard SMF Format 0 `.mid` export)
// ---------------------------------------------------------------------------

/**
 * Export a `StyleDocument` as a standard playable SMF Format 0 `.mid` file
 * (no Yamaha `CASM`/`OTSc`/`FNRc` chunks, compatible with any DAW or player).
 */
export function writeMidi(style: StyleDocument): Uint8Array {
  const tpb = ticksPerBar(style.time_sig_num, style.time_sig_denom, style.ppq);
  const mthd = wrapChunk(
    "MThd",
    concatBytes([u16BE(0), u16BE(1), u16BE(style.ppq)])
  );

  const trackEvents: Array<[number, Uint8Array]> = [];
  const usPerQn = Math.round(60_000_000 / style.tempo_bpm);

  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_track_name",
      text: style.name,
    }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({ tick: 0, event_type: "meta_tempo", value: usPerQn }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_time_sig",
      time_sig_num: style.time_sig_num,
      time_sig_denom: style.time_sig_denom,
      time_sig_cc: 24,
      time_sig_bb: 8,
    }),
  ]);
  trackEvents.push([
    0,
    encodeMidiEvent({
      tick: 0,
      event_type: "meta_key_sig",
      key_sig_sf: style.key_sig_sf,
      key_sig_mi: style.key_sig_mi,
    }),
  ]);

  // Initial bank/program/mix setup
  for (const chSetup of [...style.channels].sort(
    (a, b) => a.channel - b.channel
  )) {
    const ch = chSetup.channel;
    const setupEvs: StyleEvent[] = [
      { tick: 0, event_type: "cc", channel: ch, controller: 0, value: chSetup.msb },
      { tick: 0, event_type: "cc", channel: ch, controller: 32, value: chSetup.lsb },
      { tick: 0, event_type: "pc", channel: ch, value: chSetup.pc_midi },
      { tick: 0, event_type: "cc", channel: ch, controller: 7, value: chSetup.volume },
      { tick: 0, event_type: "cc", channel: ch, controller: 10, value: chSetup.pan },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 11,
        value: chSetup.expression,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 91,
        value: chSetup.reverb,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 93,
        value: chSetup.chorus,
      },
      {
        tick: 0,
        event_type: "cc",
        channel: ch,
        controller: 94,
        value: chSetup.variation,
      },
    ];
    for (const ev of setupEvs) {
      trackEvents.push([0, encodeMidiEvent(ev)]);
    }
  }

  const musicalSections = style.sections
    .filter((s) => s.name !== "SInt")
    .sort(
      (a, b) =>
        (MUSICAL_SECTION_ORDER.get(a.name) ?? 999) -
        (MUSICAL_SECTION_ORDER.get(b.name) ?? 999)
    );

  let sectionStartTick = 0;
  for (const sec of musicalSections) {
    const secLen = sec.length_ticks != null ? sec.length_ticks : sec.bars * tpb;
    trackEvents.push([
      sectionStartTick,
      encodeMidiEvent({ tick: 0, event_type: "meta_marker", text: sec.name }),
    ]);
    const maxEventTick = secLen > 0 ? Math.max(0, secLen - 1) : 0;
    for (const ev of [...sec.events].sort(compareEvents)) {
      if (ev.event_type === "meta_marker" && ev.text === sec.name) continue;
      if (ev.event_type === "sysex") continue;
      const clampedTick =
        secLen > 0
          ? Math.min(
              Math.max(0, ev.tick),
              ev.event_type === "note_on" || ev.event_type === "note_off"
                ? maxEventTick
                : secLen
            )
          : Math.max(0, ev.tick);
      trackEvents.push([sectionStartTick + clampedTick, encodeMidiEvent(ev)]);
    }
    sectionStartTick += secLen;
  }

  return concatBytes([mthd, encodeMtrk(trackEvents, sectionStartTick)]);
}

// ---------------------------------------------------------------------------
// Public API: validateSff2Client
// ---------------------------------------------------------------------------

function containsAscii(haystack: Uint8Array, needle: string): boolean {
  const nLen = needle.length;
  if (nLen === 0 || haystack.length < nLen) return false;
  outer: for (let i = 0; i <= haystack.length - nLen; i++) {
    for (let j = 0; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

function inspectRawChunksClient(
  data: Uint8Array,
  errors: string[],
  warnings: string[]
): Record<string, unknown> {
  const info: Record<string, unknown> = {
    file_size_bytes: data.length,
    chunks: [] as string[],
    mthd_format: null,
    mthd_num_tracks: null,
    mthd_ppq: null,
    ots_track_count: 0,
  };
  if (data.length < 14) {
    errors.push(`Binary too short to contain MThd header (${data.length} bytes).`);
    return info;
  }

  const chunkNames: string[] = [];
  let pos = 0;
  let sawMthd = false;
  let sawMtrk = false;

  while (pos < data.length) {
    if (pos + 8 > data.length) {
      errors.push(`Truncated chunk header at byte offset ${pos}.`);
      break;
    }
    const cid = String.fromCharCode(
      data[pos],
      data[pos + 1],
      data[pos + 2],
      data[pos + 3]
    );
    const clen =
      ((data[pos + 4] << 24) >>> 0) +
      (data[pos + 5] << 16) +
      (data[pos + 6] << 8) +
      data[pos + 7];
    chunkNames.push(cid);
    pos += 8;
    if (pos + clen > data.length) {
      errors.push(
        `Chunk '${cid}' declares length ${clen} but only ${data.length - pos} bytes remain.`
      );
      break;
    }
    const payload = data.subarray(pos, pos + clen);
    pos += clen;

    if (cid === "MThd") {
      sawMthd = true;
      if (clen !== 6) {
        errors.push(`MThd chunk must be 6 bytes, got ${clen}.`);
      } else {
        const fmt = (payload[0] << 8) | payload[1];
        const ntrks = (payload[2] << 8) | payload[3];
        const ppq = (payload[4] << 8) | payload[5];
        info.mthd_format = fmt;
        info.mthd_num_tracks = ntrks;
        info.mthd_ppq = ppq;
        if (fmt !== 0) {
          errors.push(
            `MThd must be SMF Format 0 for Yamaha SFF2, got Format ${fmt}.`
          );
        }
        if (ntrks !== 1) {
          errors.push(`MThd must declare 1 track, got ${ntrks}.`);
        }
        if (ppq !== DEFAULT_PPQ) {
          errors.push(`MThd PPQ must be ${DEFAULT_PPQ}, got ${ppq}.`);
        }
      }
    } else if (cid === "MTrk") {
      sawMtrk = true;
      if (!containsAscii(payload, "SInt")) {
        errors.push("Missing required 'SInt' setup marker in MTrk.");
      }
      if (!containsAscii(payload, "SFF2")) {
        if (containsAscii(payload, "SFF1")) {
          warnings.push(
            "Style uses legacy 'SFF1' format marker instead of 'SFF2'."
          );
        } else {
          errors.push("Missing required 'SFF2' format marker in MTrk.");
        }
      }
    } else if (cid === "OTSc") {
      let opos = 0;
      let otrkCount = 0;
      while (opos < payload.length) {
        if (opos + 8 > payload.length) {
          errors.push("Truncated MTrk header inside OTSc chunk.");
          break;
        }
        const otag = String.fromCharCode(
          payload[opos],
          payload[opos + 1],
          payload[opos + 2],
          payload[opos + 3]
        );
        const olen =
          ((payload[opos + 4] << 24) >>> 0) +
          (payload[opos + 5] << 16) +
          (payload[opos + 6] << 8) +
          payload[opos + 7];
        opos += 8;
        if (opos + olen > payload.length) {
          errors.push("Truncated MTrk payload inside OTSc chunk.");
          break;
        }
        if (otag === "MTrk") {
          otrkCount += 1;
        } else {
          errors.push(
            `Unexpected subchunk '${otag}' inside OTSc (expected 'MTrk').`
          );
        }
        opos += olen;
      }
      info.ots_track_count = otrkCount;
      if (otrkCount !== 4) {
        errors.push(
          `OTSc chunk must contain exactly 4 MTrk tracks, got ${otrkCount}.`
        );
      }
    }
  }

  info.chunks = chunkNames;
  if (!sawMthd) errors.push("Missing required MThd chunk.");
  if (!sawMtrk) errors.push("Missing required MTrk chunk.");
  return info;
}

/**
 * Client-side PSR-SX920 SFF2 hardware safety validator matching `backend/app/sff2/validator.py`.
 * Checks Format 0, PPQ=1920, `SFF2`/`SInt`/XG On, bar alignment, canonical marker names
 * (flags `"Break"`), hanging notes, MIDI bounds, MegaVoice safety, OTSc count, and CASM coverage.
 */
export function validateSff2Client(
  style: StyleDocument,
  rawBytes?: Uint8Array
): ValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const stats: Record<string, unknown> = {};

  if (rawBytes) {
    Object.assign(stats, inspectRawChunksClient(rawBytes, errors, warnings));
  } else {
    if (style.ppq !== DEFAULT_PPQ) {
      errors.push(`Style PPQ must be ${DEFAULT_PPQ}, got ${style.ppq}.`);
    }
    if (style.format_version !== "SFF2") {
      if (style.format_version === "SFF1") {
        warnings.push(
          "Style format_version is legacy 'SFF1'; PSR-SX920 prefers 'SFF2'."
        );
      } else {
        errors.push(
          `Invalid format_version '${String(style.format_version)}'; expected 'SFF2'.`
        );
      }
    }
    if (style.ots_presets.length > 0 && style.ots_presets.length !== 4) {
      errors.push(
        `OTSc must contain exactly 4 presets when present, got ${style.ots_presets.length}.`
      );
    }
    stats.ots_track_count = style.ots_presets.length;
  }

  // 1. XG System On SysEx check
  const hasXg = style.prologue_sysex.some((sx) =>
    bytesEqual(normalizeSysexPayload(sx), XG_ON_NORM)
  );
  if (!hasXg) {
    if (rawBytes) {
      errors.push(
        "Missing required XG System On SysEx (F0 43 10 4C 00 00 7E 00 F7)."
      );
    } else {
      warnings.push(
        "StyleDocument.prologue_sysex does not explicitly include XG System On SysEx."
      );
    }
  }

  if (style.channels.length === 0) {
    warnings.push("No channel setups defined in SInt.");
  }

  // 2. Channel setups & MIDI bounds
  const activeSetupChannels = new Set<number>();
  const megavoiceChannels = new Set<number>();
  for (const chSetup of style.channels) {
    activeSetupChannels.add(chSetup.channel);
    const fields: Array<[string, number]> = [
      ["msb", chSetup.msb],
      ["lsb", chSetup.lsb],
      ["pc_midi", chSetup.pc_midi],
      ["volume", chSetup.volume],
      ["pan", chSetup.pan],
      ["expression", chSetup.expression],
      ["reverb", chSetup.reverb],
      ["chorus", chSetup.chorus],
      ["variation", chSetup.variation],
    ];
    for (const [fname, val] of fields) {
      if (val < 0 || val > 127) {
        errors.push(
          `Channel ${chSetup.channel + 1} field '${fname}'=${val} is outside MIDI range 0..127.`
        );
      }
    }
    if (chSetup.is_megavoice) {
      megavoiceChannels.add(chSetup.channel);
    }
  }

  // 3. CASM coverage indices
  const guitarChannelsBySection = new Map<string, Set<number>>();
  const casmCoveredSections = new Set<string>();
  const casmChannelsBySection = new Map<string, Set<number>>();

  for (const seg of style.casm_segments) {
    const segChannels = seg.rules.map((r) => r.source_channel);
    const segGuitar = seg.rules
      .filter(
        (r) =>
          r.low.ntr === "guitar" ||
          r.middle.ntr === "guitar" ||
          r.high.ntr === "guitar"
      )
      .map((r) => r.source_channel);

    for (const sname of seg.sections) {
      casmCoveredSections.add(sname);
      let chSet = casmChannelsBySection.get(sname);
      if (!chSet) {
        chSet = new Set<number>();
        casmChannelsBySection.set(sname, chSet);
      }
      for (const ch of segChannels) chSet.add(ch);

      let gSet = guitarChannelsBySection.get(sname);
      if (!gSet) {
        gSet = new Set<number>();
        guitarChannelsBySection.set(sname, gSet);
      }
      for (const ch of segGuitar) gSet.add(ch);
    }
  }

  // 4. Sections, bar alignment, canonical markers, hanging notes, MIDI bounds
  const tpb = ticksPerBar(style.time_sig_num, style.time_sig_denom, style.ppq);
  let totalNotes = 0;
  let hangingNotes = 0;
  const sectionNames: string[] = [];
  const channelsUsedInSections = new Map<string, Set<number>>();
  const mvWarningsEmitted = new Set<string>();

  for (const sec of style.sections) {
    if (sec.name === "SInt") continue;
    sectionNames.push(sec.name);

    if (sec.name === "Break") {
      errors.push(
        "Invalid section marker 'Break'; Yamaha SFF2 requires 'Fill In BA'."
      );
    } else if (!CANONICAL_MUSICAL_SET.has(sec.name) && !CANONICAL_ALL_SET.has(sec.name)) {
      errors.push(
        `Non-canonical section marker '${sec.name}'; expected one of [${CANONICAL_MUSICAL_SECTIONS.join(", ")}].`
      );
    }

    const secLen = sec.length_ticks != null ? sec.length_ticks : sec.bars * tpb;
    if (secLen <= 0) {
      errors.push(`Section '${sec.name}' has non-positive length (${secLen} ticks).`);
    } else if (tpb > 0 && secLen % tpb !== 0) {
      errors.push(
        `Section '${sec.name}' length ${secLen} ticks is not bar-aligned (ticks_per_bar=${tpb}, remainder=${secLen % tpb}).`
      );
    }

    const secChannels = new Set<number>();
    const openNotes = new Map<string, number[]>();
    const guitarChs = guitarChannelsBySection.get(sec.name);

    for (const ev of sec.events) {
      if (ev.channel != null) {
        if (ev.channel < 0 || ev.channel > 15) {
          errors.push(
            `Section '${sec.name}' event has out-of-range channel ${ev.channel}.`
          );
        } else {
          secChannels.add(ev.channel);
        }
      }
      if (ev.note != null && (ev.note < 0 || ev.note > 127)) {
        errors.push(`Section '${sec.name}' event has out-of-range note ${ev.note}.`);
      }
      if (ev.velocity != null && (ev.velocity < 0 || ev.velocity > 127)) {
        errors.push(
          `Section '${sec.name}' event has out-of-range velocity ${ev.velocity}.`
        );
      }
      if (ev.controller != null && (ev.controller < 0 || ev.controller > 127)) {
        errors.push(
          `Section '${sec.name}' event has out-of-range controller ${ev.controller}.`
        );
      }
      if (
        (ev.event_type === "cc" ||
          ev.event_type === "pc" ||
          ev.event_type === "channel_pressure") &&
        ev.value != null &&
        (ev.value < 0 || ev.value > 127)
      ) {
        errors.push(
          `Section '${sec.name}' ${ev.event_type} value ${ev.value} outside 0..127.`
        );
      } else if (
        ev.event_type === "pitch_bend" &&
        ev.value != null &&
        (ev.value < 0 || ev.value > 16383)
      ) {
        errors.push(
          `Section '${sec.name}' pitch_bend value ${ev.value} outside 0..16383.`
        );
      }

      if (
        secLen > 0 &&
        ev.tick >= secLen &&
        (ev.event_type === "note_on" || ev.event_type === "note_off")
      ) {
        errors.push(
          `Section '${sec.name}' note event at tick ${ev.tick} exceeds section end (${secLen}).`
        );
      }

      if (ev.event_type === "note_on" && ev.channel != null && ev.note != null) {
        const vel = ev.velocity ?? 0;
        const key = `${ev.channel}:${ev.note}`;
        if (vel === 0) {
          const list = openNotes.get(key);
          if (list && list.length > 0) {
            list.pop();
            if (list.length === 0) openNotes.delete(key);
          }
        } else {
          totalNotes += 1;
          let list = openNotes.get(key);
          if (!list) {
            list = [];
            openNotes.set(key, list);
          }
          list.push(ev.tick);

          if (
            megavoiceChannels.has(ev.channel) &&
            !guitarChs?.has(ev.channel) &&
            vel > 95
          ) {
            const wkey = `${sec.name}:${ev.channel}`;
            if (!mvWarningsEmitted.has(wkey)) {
              warnings.push(
                `MegaVoice safety warning in '${sec.name}' Ch ${ev.channel + 1}: note velocity ${vel} exceeds safe articulation threshold 95 without SFF GE ntr='guitar'.`
              );
              mvWarningsEmitted.add(wkey);
            }
          }
        }
      } else if (
        ev.event_type === "note_off" &&
        ev.channel != null &&
        ev.note != null
      ) {
        const key = `${ev.channel}:${ev.note}`;
        const list = openNotes.get(key);
        if (list && list.length > 0) {
          list.pop();
          if (list.length === 0) openNotes.delete(key);
        }
      }
    }

    for (const [key, starts] of [...openNotes.entries()].sort()) {
      const [chStr, noteStr] = key.split(":");
      hangingNotes += starts.length;
      errors.push(
        `Hanging note(s) in section '${sec.name}' Ch ${Number(chStr) + 1} note ${noteStr} (started at ticks [${starts.join(", ")}], no matching Note Off before section end ${secLen}).`
      );
    }

    channelsUsedInSections.set(sec.name, secChannels);
  }

  if (sectionNames.length === 0) {
    errors.push("Style contains no musical sections.");
  }

  // 5. CASM Sdec & channel coverage
  if (style.casm_segments.length === 0) {
    errors.push("Missing required CASM chunk / segments.");
  } else {
    for (const sname of sectionNames) {
      if (!casmCoveredSections.has(sname)) {
        errors.push(`CASM Sdec does not cover section '${sname}'.`);
      } else {
        const expected = new Set<number>();
        const used = channelsUsedInSections.get(sname);
        if (used) {
          for (const ch of used) if (ch >= 8 && ch <= 15) expected.add(ch);
        }
        for (const ch of activeSetupChannels) {
          if (ch >= 8 && ch <= 15) expected.add(ch);
        }
        const covered = casmChannelsBySection.get(sname) ?? new Set<number>();
        const missing = Array.from(expected)
          .filter((ch) => !covered.has(ch))
          .sort((a, b) => a - b);
        if (missing.length > 0) {
          errors.push(
            `CASM rules for section '${sname}' missing active channel(s): ${missing.map((c) => `Ch ${c + 1}`).join(", ")}.`
          );
        }
      }
    }
  }

  // 6. OTSc preset structure
  for (const preset of style.ots_presets) {
    if (preset.parts.length !== 4) {
      errors.push(
        `OTSc preset ${preset.index} must contain 4 parts, got ${preset.parts.length}.`
      );
    }
  }

  Object.assign(stats, {
    name: style.name,
    format_version: style.format_version,
    tempo_bpm: style.tempo_bpm,
    time_sig: `${style.time_sig_num}/${style.time_sig_denom}`,
    ppq: style.ppq,
    ticks_per_bar: tpb,
    channel_count: style.channels.length,
    section_count: sectionNames.length,
    sections: sectionNames,
    total_notes: totalNotes,
    hanging_notes: hangingNotes,
    casm_segment_count: style.casm_segments.length,
    ots_preset_count: style.ots_presets.length,
    mdb_record_count: style.mdb_records.length,
    error_count: errors.length,
    warning_count: warnings.length,
  });

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    stats,
  };
}

// Re-export bytesToHex for callers who inspect hex strings from raw chunks.
export { bytesToHex };
