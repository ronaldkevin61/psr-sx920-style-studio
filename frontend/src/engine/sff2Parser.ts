/**
 * Pure browser-safe binary parser for Yamaha SFF2 / SFF GE (and legacy SFF1) `.sty`
 * files and standard SMF Format 0/1 `.mid` files.
 *
 * Clean-room MIT implementation matching `backend/app/sff2/codec.py` byte-for-byte.
 * Uses only standard Web/ES typed arrays (`Uint8Array`, `ArrayBuffer`, `TextDecoder`).
 */

import {
  CANONICAL_CHANNEL_NAMES,
  CANONICAL_MUSICAL_SECTIONS,
  CTAB_NTT_RULES,
  DEFAULT_PPQ,
  DEFAULT_TRAILING_BYTES_HEX,
  GUITAR_NTT_RULES,
  STANDARD_NTT_RULES,
  XG_SYSTEM_ON_SYSEX_HEX,
  bytesToHex,
  createDefaultCasmRule,
  ticksPerBar,
  type CASMRule,
  type CASMSegment,
  type ChannelSetup,
  type CnttOverride,
  type CtabNTTRule,
  type Ctb2Zone,
  type FormatVersion,
  type MDBRecord,
  type NTRType,
  type OTSPart,
  type OTSPartName,
  type OTSPreset,
  type RetriggerRule,
  type StandardNTTRule,
  type StyleDocument,
  type StyleEvent,
  type StyleSection,
} from "./types.ts";

const NTR_BY_BYTE: readonly NTRType[] = ["root-trans", "root-fixed", "guitar"];
const RETRIGGER_BY_BYTE: readonly RetriggerRule[] = [
  "stop",
  "pitch-shift",
  "pitch-shift-to-root",
  "retrigger",
  "retrigger-to-root",
  "note-generator",
];
const OTS_PART_NAMES: readonly OTSPartName[] = [
  "right1",
  "right2",
  "right3",
  "left",
];
const MUSICAL_SECTION_SET = new Set<string>(CANONICAL_MUSICAL_SECTIONS);
const MUSICAL_SECTION_ORDER = new Map<string, number>(
  CANONICAL_MUSICAL_SECTIONS.map((name, idx) => [name, idx])
);

const SETUP_CC_MAP: Record<
  number,
  "msb" | "lsb" | "volume" | "pan" | "expression" | "reverb" | "chorus" | "variation"
> = {
  0: "msb",
  32: "lsb",
  7: "volume",
  10: "pan",
  11: "expression",
  91: "reverb",
  93: "chorus",
  94: "variation",
};

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("iso-8859-1");
const asciiDecoder = new TextDecoder("ascii");

function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

function readU16BE(data: Uint8Array, offset: number): number {
  return (data[offset] << 8) | data[offset + 1];
}

function readU32BE(data: Uint8Array, offset: number): number {
  return (
    ((data[offset] << 24) >>> 0) +
    (data[offset + 1] << 16) +
    (data[offset + 2] << 8) +
    data[offset + 3]
  );
}

function readU40BE(data: Uint8Array, offset: number): number {
  // Exact up to 40 bits (< Number.MAX_SAFE_INTEGER = 2^53 - 1).
  return (
    data[offset] * 0x100000000 +
    data[offset + 1] * 0x1000000 +
    data[offset + 2] * 0x10000 +
    data[offset + 3] * 0x100 +
    data[offset + 4]
  );
}

function readI8(data: Uint8Array, offset: number): number {
  const b = data[offset];
  return b >= 0x80 ? b - 0x100 : b;
}

function readTag(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset],
    data[offset + 1],
    data[offset + 2],
    data[offset + 3]
  );
}

function decodeTextSafe(raw: Uint8Array): string {
  try {
    return utf8FatalDecoder.decode(raw);
  } catch {
    return latin1Decoder.decode(raw);
  }
}

function decodeAsciiName(raw: Uint8Array): string {
  const decoded = asciiDecoder.decode(raw).replace(/[\x80-\xff]/g, "?");
  return decoded.replace(/[\x00 ]+$/, "");
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Variable-length quantities (MIDI VLQ)
// ---------------------------------------------------------------------------

/** Decode a MIDI variable-length quantity starting at `offset`. */
export function decodeVlq(data: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let pos = offset;
  const length = data.length;
  for (let i = 0; i < 5; i++) {
    if (pos >= length) {
      throw new Error(`Truncated VLQ at offset ${offset}`);
    }
    const byte = data[pos++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      return [value >>> 0, pos];
    }
  }
  throw new Error(`VLQ exceeds 5 bytes at offset ${offset}`);
}

// ---------------------------------------------------------------------------
// MTrk event decoder
// ---------------------------------------------------------------------------

export interface DecodedMtrk {
  events: StyleEvent[];
  eotTick: number;
}

/**
 * Decode an `MTrk` body into timestamped `StyleEvent` entries and `eotTick`.
 * Handles full MIDI Running Status, SysEx (`0xF0` / `0xF7`), 14-bit pitch bend,
 * and all standard SMF Meta events (preserving unknown meta payloads verbatim).
 */
export function decodeMtrkEvents(trackData: Uint8Array): DecodedMtrk {
  let pos = 0;
  const end = trackData.length;
  let absTick = 0;
  let runningStatus: number | null = null;
  const events: StyleEvent[] = [];
  let eotTick = 0;

  while (pos < end) {
    let delta: number;
    [delta, pos] = decodeVlq(trackData, pos);
    absTick += delta;

    if (pos >= end) {
      throw new Error("Unexpected end of MTrk data after delta time");
    }

    const first = trackData[pos];
    let status: number;
    if (first < 0x80) {
      if (runningStatus === null) {
        throw new Error(
          `Data byte 0x${first.toString(16).toUpperCase().padStart(2, "0")} encountered with no active running status at offset ${pos}`
        );
      }
      status = runningStatus;
    } else {
      status = first;
      pos += 1;
      if (status >= 0x80 && status <= 0xef) {
        runningStatus = status;
      } else {
        runningStatus = null;
      }
    }

    if (status === 0xff) {
      if (pos >= end) {
        throw new Error(`Truncated meta event type at offset ${pos}`);
      }
      const metaType = trackData[pos++];
      let metaLen: number;
      [metaLen, pos] = decodeVlq(trackData, pos);
      if (pos + metaLen > end) {
        throw new Error(
          `Truncated meta event 0x${metaType.toString(16).toUpperCase().padStart(2, "0")} payload (need ${metaLen} bytes at ${pos})`
        );
      }
      const payload = trackData.subarray(pos, pos + metaLen);
      pos += metaLen;

      if (metaType === 0x2f) {
        eotTick = absTick;
        break;
      }
      if (metaType === 0x00 && metaLen === 2) {
        events.push({
          tick: absTick,
          event_type: "meta_sequence",
          value: readU16BE(payload, 0),
          raw_data: bytesToHex(payload),
        });
      } else if (metaType === 0x01) {
        events.push({
          tick: absTick,
          event_type: "meta_text",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x02) {
        events.push({
          tick: absTick,
          event_type: "meta_copyright",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x03) {
        events.push({
          tick: absTick,
          event_type: "meta_track_name",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x04) {
        events.push({
          tick: absTick,
          event_type: "meta_instrument",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x05) {
        events.push({
          tick: absTick,
          event_type: "meta_lyric",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x06) {
        events.push({
          tick: absTick,
          event_type: "meta_marker",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x07) {
        events.push({
          tick: absTick,
          event_type: "meta_cue",
          text: decodeTextSafe(payload),
        });
      } else if (metaType === 0x20 && metaLen >= 1) {
        events.push({
          tick: absTick,
          event_type: "meta_channel_prefix",
          value: payload[0],
        });
      } else if (metaType === 0x21 && metaLen >= 1) {
        events.push({
          tick: absTick,
          event_type: "meta_port",
          value: payload[0],
        });
      } else if (metaType === 0x51 && metaLen === 3) {
        const usPerQn = (payload[0] << 16) | (payload[1] << 8) | payload[2];
        events.push({
          tick: absTick,
          event_type: "meta_tempo",
          value: usPerQn,
        });
      } else if (metaType === 0x54 && metaLen === 5) {
        events.push({
          tick: absTick,
          event_type: "meta_smpte_offset",
          raw_data: bytesToHex(payload),
        });
      } else if (metaType === 0x58 && metaLen === 4) {
        const num = payload[0];
        const dd = payload[1];
        const cc = payload[2];
        const bb = payload[3];
        events.push({
          tick: absTick,
          event_type: "meta_time_sig",
          time_sig_num: num,
          time_sig_denom: 1 << dd,
          time_sig_cc: cc,
          time_sig_bb: bb,
        });
      } else if (metaType === 0x59 && metaLen === 2) {
        events.push({
          tick: absTick,
          event_type: "meta_key_sig",
          key_sig_sf: readI8(payload, 0),
          key_sig_mi: payload[1] ? 1 : 0,
        });
      } else {
        events.push({
          tick: absTick,
          event_type: "meta_unknown",
          meta_type: metaType,
          raw_data: bytesToHex(payload),
        });
      }
      continue;
    }

    if (status === 0xf0 || status === 0xf7) {
      let sysexLen: number;
      [sysexLen, pos] = decodeVlq(trackData, pos);
      if (pos + sysexLen > end) {
        throw new Error(`Truncated SysEx event (need ${sysexLen} bytes at ${pos})`);
      }
      const payload = trackData.subarray(pos, pos + sysexLen);
      pos += sysexLen;
      let full: Uint8Array;
      if (status === 0xf0) {
        full = new Uint8Array(payload.length + 1);
        full[0] = 0xf0;
        full.set(payload, 1);
      } else {
        full = payload;
      }
      events.push({
        tick: absTick,
        event_type: "sysex",
        sysex_data: bytesToHex(full),
      });
      continue;
    }

    const msgType = status & 0xf0;
    const channel = status & 0x0f;

    if (msgType === 0xc0 || msgType === 0xd0) {
      if (pos + 1 > end) {
        throw new Error(
          `Truncated 1-byte channel message 0x${status.toString(16).toUpperCase()} at ${pos}`
        );
      }
      const d1 = trackData[pos++];
      if (d1 > 127) {
        throw new Error(
          `Invalid MIDI data byte 0x${d1.toString(16).toUpperCase()} (>127) at offset ${pos - 1}`
        );
      }
      if (msgType === 0xc0) {
        events.push({ tick: absTick, event_type: "pc", channel, value: d1 });
      } else {
        events.push({
          tick: absTick,
          event_type: "channel_pressure",
          channel,
          value: d1,
        });
      }
    } else if (
      msgType === 0x80 ||
      msgType === 0x90 ||
      msgType === 0xa0 ||
      msgType === 0xb0 ||
      msgType === 0xe0
    ) {
      if (pos + 2 > end) {
        throw new Error(
          `Truncated 2-byte channel message 0x${status.toString(16).toUpperCase()} at ${pos}`
        );
      }
      const d1 = trackData[pos];
      const d2 = trackData[pos + 1];
      pos += 2;
      if (d1 > 127 || d2 > 127) {
        throw new Error(
          `Invalid MIDI data bytes (0x${d1.toString(16)}, 0x${d2.toString(16)}) (>127) at offset ${pos - 2}`
        );
      }
      if (msgType === 0x80) {
        events.push({
          tick: absTick,
          event_type: "note_off",
          channel,
          note: d1,
          velocity: d2,
        });
      } else if (msgType === 0x90) {
        events.push({
          tick: absTick,
          event_type: "note_on",
          channel,
          note: d1,
          velocity: d2,
        });
      } else if (msgType === 0xa0) {
        events.push({
          tick: absTick,
          event_type: "poly_aftertouch",
          channel,
          note: d1,
          velocity: d2,
        });
      } else if (msgType === 0xb0) {
        events.push({
          tick: absTick,
          event_type: "cc",
          channel,
          controller: d1,
          value: d2,
        });
      } else {
        const val14 = (d2 << 7) | d1;
        events.push({
          tick: absTick,
          event_type: "pitch_bend",
          channel,
          value: val14,
        });
      }
    } else {
      throw new Error(
        `Unsupported MIDI status byte 0x${status.toString(16).toUpperCase()} at offset ${pos - 1}`
      );
    }
  }

  if (eotTick === 0 && absTick > 0) {
    eotTick = absTick;
  }
  return { events, eotTick };
}

// ---------------------------------------------------------------------------
// CASM / CSEG / Sdec / Ctb2 / Ctab / Cntt decoders
// ---------------------------------------------------------------------------

function decodeCtCommon(data: Uint8Array) {
  if (data.length < 20) {
    throw new Error(`CASM common header too short (${data.length} < 20 bytes)`);
  }
  return {
    source_channel: data[0],
    name: decodeAsciiName(data.subarray(1, 9)),
    dest_channel: data[9],
    editable: data[10] !== 0,
    note_play_mask: readU16BE(data, 11) & 0x0fff,
    chord_play_mask: readU40BE(data, 13) % 0x1000000000,
    source_chord_key: data[18],
    source_chord_type: data[19],
  };
}

function decodeCtb2Zone(data: Uint8Array): Ctb2Zone {
  const ntrByte = data[0];
  const nttByte = data[1];
  const highKey = data[2];
  const lowLim = data[3];
  const highLim = data[4];
  const retrByte = data[5];

  const ntr = NTR_BY_BYTE[ntrByte];
  if (!ntr) {
    throw new Error(`Unknown Ctb2 NTR byte: ${ntrByte}`);
  }
  const nttBass = (nttByte & 0x80) !== 0;
  const ruleCode = nttByte & 0x7f;
  const nttRule =
    ntr === "guitar" ? GUITAR_NTT_RULES[ruleCode] : STANDARD_NTT_RULES[ruleCode];
  if (!nttRule) {
    throw new Error(`Unknown Ctb2 ${ntr === "guitar" ? "guitar" : "standard"} NTT rule byte: ${ruleCode}`);
  }
  const retrigger = RETRIGGER_BY_BYTE[retrByte];
  if (!retrigger) {
    throw new Error(`Unknown Ctb2 retrigger rule byte: ${retrByte}`);
  }
  return {
    ntr,
    ntt_bass: nttBass,
    ntt_rule: nttRule,
    high_key: highKey,
    note_low_limit: lowLim,
    note_high_limit: highLim,
    retrigger_rule: retrigger,
  };
}

function decodeCtb2(payload: Uint8Array): CASMRule {
  if (payload.length !== 47) {
    throw new Error(`Expected 47-byte Ctb2 payload, got ${payload.length}`);
  }
  const common = decodeCtCommon(payload.subarray(0, 20));
  return {
    rule_type: "Ctb2",
    ...common,
    lowest_note_of_middle: payload[20],
    highest_note_of_middle: payload[21],
    low: decodeCtb2Zone(payload.subarray(22, 28)),
    middle: decodeCtb2Zone(payload.subarray(28, 34)),
    high: decodeCtb2Zone(payload.subarray(34, 40)),
    trailing_bytes: bytesToHex(payload.subarray(40, 47)),
    ctab_ntt: null,
    special_features_type: 0,
    special_features_data: "",
  };
}

function decodeCtab(payload: Uint8Array): CASMRule {
  if (payload.length < 27) {
    throw new Error(`Expected >= 27-byte Ctab payload, got ${payload.length}`);
  }
  const common = decodeCtCommon(payload.subarray(0, 20));
  const ntrByte = payload[20];
  const nttByte = payload[21];
  const highKey = payload[22];
  const lowLim = payload[23];
  const highLim = payload[24];
  const retrByte = payload[25];
  const specType = payload[26];

  let ntr: NTRType = NTR_BY_BYTE[ntrByte] ?? "root-trans";
  if (ntr === "guitar") {
    ntr = "root-trans";
  }
  const ctabNtt: CtabNTTRule | undefined = CTAB_NTT_RULES[nttByte];
  if (!ctabNtt) {
    throw new Error(`Unknown legacy Ctab NTT byte: ${nttByte}`);
  }
  const retrigger = RETRIGGER_BY_BYTE[retrByte];
  if (!retrigger) {
    throw new Error(`Unknown Ctab retrigger rule byte: ${retrByte}`);
  }
  const zone: Ctb2Zone = {
    ntr,
    ntt_bass: ctabNtt === "bass",
    ntt_rule: ctabNtt === "bass" ? "melody" : ctabNtt,
    high_key: highKey,
    note_low_limit: lowLim,
    note_high_limit: highLim,
    retrigger_rule: retrigger,
  };
  return {
    rule_type: "Ctab",
    ...common,
    lowest_note_of_middle: 0,
    highest_note_of_middle: 127,
    low: { ...zone },
    middle: { ...zone },
    high: { ...zone },
    trailing_bytes: DEFAULT_TRAILING_BYTES_HEX,
    ctab_ntt: ctabNtt,
    special_features_type: specType,
    special_features_data: bytesToHex(payload.subarray(27)),
  };
}

function decodeCntt(payload: Uint8Array): CnttOverride {
  if (payload.length !== 2) {
    throw new Error(`Expected 2-byte Cntt payload, got ${payload.length}`);
  }
  const sourceChannel = payload[0];
  const nttByte = payload[1];
  const nttBass = (nttByte & 0x80) !== 0;
  const ruleCode = nttByte & 0x7f;
  const nttRule: StandardNTTRule | undefined = STANDARD_NTT_RULES[ruleCode];
  if (!nttRule) {
    throw new Error(`Unknown Cntt NTT rule byte: ${ruleCode}`);
  }
  return {
    source_channel: sourceChannel,
    ntt_bass: nttBass,
    ntt_rule: nttRule,
  };
}

function decodeCasm(payload: Uint8Array): CASMSegment[] {
  const segments: CASMSegment[] = [];
  let pos = 0;
  const end = payload.length;

  while (pos < end) {
    if (pos + 8 > end) {
      throw new Error(`Truncated CASM subchunk header at offset ${pos}`);
    }
    const tag = readTag(payload, pos);
    const length = readU32BE(payload, pos + 4);
    pos += 8;
    if (pos + length > end) {
      throw new Error(`Truncated '${tag}' block inside CASM`);
    }
    if (tag !== "CSEG") {
      pos += length;
      continue;
    }
    const csegData = payload.subarray(pos, pos + length);
    pos += length;

    const sections: string[] = [];
    const rules: CASMRule[] = [];
    const cntts: CnttOverride[] = [];
    let cpos = 0;
    const cend = csegData.length;

    while (cpos < cend) {
      if (cpos + 8 > cend) {
        throw new Error(`Truncated CSEG subchunk header at offset ${cpos}`);
      }
      const stag = readTag(csegData, cpos);
      const slen = readU32BE(csegData, cpos + 4);
      cpos += 8;
      if (cpos + slen > cend) {
        throw new Error(`Truncated '${stag}' payload inside CSEG`);
      }
      const spayload = csegData.subarray(cpos, cpos + slen);
      cpos += slen;

      if (stag === "Sdec") {
        const text = decodeTextSafe(spayload);
        for (const part of text.split(",")) {
          const trimmed = part.trim();
          if (trimmed) sections.push(trimmed);
        }
      } else if (stag === "Ctb2") {
        rules.push(decodeCtb2(spayload));
      } else if (stag === "Ctab") {
        rules.push(decodeCtab(spayload));
      } else if (stag === "Cntt") {
        cntts.push(decodeCntt(spayload));
      }
    }

    if (sections.length > 0) {
      segments.push({ sections, rules, cntt_overrides: cntts });
    }
  }
  return segments;
}

// ---------------------------------------------------------------------------
// OTSc decoder
// ---------------------------------------------------------------------------

function makeEmptyOtsPart(partName: OTSPartName, channel: number): OTSPart {
  return {
    part_name: partName,
    channel,
    msb: 0,
    lsb: 0,
    pc_midi: 0,
    volume: 100,
    pan: 64,
    expression: 127,
    reverb: 40,
    chorus: 0,
    variation: 0,
    voice_name: "",
    extra_events: [],
  };
}

function decodeOtsc(payload: Uint8Array): OTSPreset[] {
  const presets: OTSPreset[] = [];
  let pos = 0;
  const end = payload.length;
  let idx = 1;

  while (pos < end) {
    if (pos + 8 > end) {
      throw new Error(`Truncated OTSc MTrk header at offset ${pos}`);
    }
    const tag = readTag(payload, pos);
    const length = readU32BE(payload, pos + 4);
    pos += 8;
    if (pos + length > end) {
      throw new Error(`Truncated OTSc MTrk payload at offset ${pos}`);
    }
    if (tag !== "MTrk") {
      pos += length;
      continue;
    }
    const trackData = payload.subarray(pos, pos + length);
    pos += length;

    const { events } = decodeMtrkEvents(trackData);
    const sysexEvents: string[] = [];
    const partsByCh = new Map<number, OTSPart>();

    for (const ev of events) {
      if (ev.event_type === "sysex" && ev.sysex_data != null) {
        sysexEvents.push(ev.sysex_data);
      } else if (ev.channel != null && (ev.event_type === "cc" || ev.event_type === "pc")) {
        let part = partsByCh.get(ev.channel);
        if (!part) {
          const partIdx = partsByCh.size;
          const pname =
            partIdx < OTS_PART_NAMES.length ? OTS_PART_NAMES[partIdx] : "left";
          part = makeEmptyOtsPart(pname, ev.channel);
          partsByCh.set(ev.channel, part);
        }
        if (ev.event_type === "pc" && ev.value != null) {
          part.pc_midi = ev.value;
        } else if (
          ev.event_type === "cc" &&
          ev.controller != null &&
          ev.controller in SETUP_CC_MAP &&
          ev.value != null
        ) {
          part[SETUP_CC_MAP[ev.controller]] = ev.value;
        } else {
          part.extra_events.push(ev);
        }
      } else if (ev.channel != null) {
        let part = partsByCh.get(ev.channel);
        if (!part) {
          const partIdx = partsByCh.size;
          const pname =
            partIdx < OTS_PART_NAMES.length ? OTS_PART_NAMES[partIdx] : "left";
          part = makeEmptyOtsPart(pname, ev.channel);
          partsByCh.set(ev.channel, part);
        }
        part.extra_events.push(ev);
      }
    }

    let orderedParts = Array.from(partsByCh.keys())
      .sort((a, b) => a - b)
      .map((ch) => partsByCh.get(ch)!);

    if (orderedParts.length === 0) {
      orderedParts = [0, 1, 2, 3].map((p) => makeEmptyOtsPart(OTS_PART_NAMES[p], p));
    }
    orderedParts = orderedParts.slice(0, 4);
    for (let i = 0; i < orderedParts.length; i++) {
      if (orderedParts[i].channel === i) {
        orderedParts[i].part_name = OTS_PART_NAMES[i];
      }
    }
    if (idx <= 4) {
      presets.push({ index: idx, parts: orderedParts, sysex_events: sysexEvents });
    }
    idx += 1;
  }

  return presets;
}

// ---------------------------------------------------------------------------
// FNRc / FNRP decoder
// ---------------------------------------------------------------------------

function decodePascalStr(
  data: Uint8Array,
  offset: number,
  expectedTag: string
): [string, number] {
  if (offset + 8 > data.length) {
    throw new Error(`Truncated '${expectedTag}' field in FNRP at offset ${offset}`);
  }
  const tag = readTag(data, offset);
  if (tag !== expectedTag) {
    throw new Error(`Expected '${expectedTag}' inside FNRP, got '${tag}'`);
  }
  const slen = readU32BE(data, offset + 4);
  const start = offset + 8;
  const end = start + slen;
  if (end > data.length) {
    throw new Error(`Truncated '${expectedTag}' string value in FNRP`);
  }
  return [decodeTextSafe(data.subarray(start, end)), end];
}

function decodeFnrc(payload: Uint8Array): MDBRecord[] {
  const records: MDBRecord[] = [];
  let pos = 0;
  const end = payload.length;

  while (pos < end) {
    if (pos + 8 > end) {
      throw new Error(`Truncated FNRP header in FNRc at offset ${pos}`);
    }
    const tag = readTag(payload, pos);
    const length = readU32BE(payload, pos + 4);
    pos += 8;
    if (pos + length > end) {
      throw new Error(`Truncated FNRP payload in FNRc at offset ${pos}`);
    }
    const recData = payload.subarray(pos, pos + length);
    pos += length;
    if (tag !== "FNRP") {
      continue;
    }
    if (recData.length < 5) {
      throw new Error(`FNRP payload too short (${recData.length} bytes)`);
    }
    const usPerQn = (recData[0] << 16) | (recData[1] << 8) | recData[2];
    const tempoBpm = usPerQn > 0 ? 60_000_000 / usPerQn : 120.0;
    const timeNum = recData[3];
    const timeDenom = recData[4];
    let cursor = 5;
    let song: string;
    let genre: string;
    let keyword1: string;
    let keyword2: string;
    [song, cursor] = decodePascalStr(recData, cursor, "Mnam");
    [genre, cursor] = decodePascalStr(recData, cursor, "Gnam");
    [keyword1, cursor] = decodePascalStr(recData, cursor, "Kwd1");
    [keyword2, cursor] = decodePascalStr(recData, cursor, "Kwd2");
    records.push({
      tempo_bpm: round4(tempoBpm),
      time_num: timeNum,
      time_denom: timeDenom,
      song,
      genre,
      keyword1,
      keyword2,
    });
  }
  return records;
}

// ---------------------------------------------------------------------------
// Public API: parseSff2
// ---------------------------------------------------------------------------

function makeDefaultChannelSetup(channel: number, isDrum = false): ChannelSetup {
  return {
    channel,
    role: CANONICAL_CHANNEL_NAMES[channel] ?? `Ch ${channel + 1}`,
    msb: isDrum ? 127 : 0,
    lsb: 0,
    pc_midi: 0,
    volume: 100,
    pan: 64,
    expression: 127,
    reverb: 40,
    chorus: 0,
    variation: 0,
    voice_name: "",
    is_drum: isDrum,
    is_megavoice: false,
    extra_events: [],
  };
}

/**
 * Parse a binary Yamaha SFF2 / SFF GE (or legacy SFF1) `.sty` file into a `StyleDocument`.
 */
export function parseSff2(input: ArrayBuffer | Uint8Array): StyleDocument {
  const data = toUint8Array(input);
  let pos = 0;
  const end = data.length;
  if (end < 14) {
    throw new Error(`SFF2 file too short (${end} bytes)`);
  }

  let ppq = DEFAULT_PPQ;
  let mtrkPayload: Uint8Array | null = null;
  let casmSegments: CASMSegment[] = [];
  let otsPresets: OTSPreset[] = [];
  let mdbRecords: MDBRecord[] = [];

  while (pos < end) {
    if (pos + 8 > end) {
      throw new Error(`Truncated top-level chunk header at offset ${pos}`);
    }
    const chunkId = readTag(data, pos);
    const chunkLen = readU32BE(data, pos + 4);
    pos += 8;
    if (pos + chunkLen > end) {
      throw new Error(
        `Truncated chunk '${chunkId}' (need ${chunkLen} bytes at offset ${pos})`
      );
    }
    const payload = data.subarray(pos, pos + chunkLen);
    pos += chunkLen;

    if (chunkId === "MThd") {
      if (chunkLen !== 6) {
        throw new Error(`Expected 6-byte MThd payload, got ${chunkLen}`);
      }
      ppq = readU16BE(payload, 4);
    } else if (chunkId === "MTrk") {
      if (mtrkPayload === null) {
        mtrkPayload = payload;
      }
    } else if (chunkId === "CASM") {
      casmSegments = decodeCasm(payload);
    } else if (chunkId === "OTSc") {
      otsPresets = decodeOtsc(payload);
    } else if (chunkId === "FNRc") {
      mdbRecords = decodeFnrc(payload);
    }
  }

  if (mtrkPayload === null) {
    throw new Error("Missing MTrk chunk in SFF2 file");
  }

  const { events, eotTick } = decodeMtrkEvents(mtrkPayload);

  let name = "Untitled Style";
  let formatVersion: FormatVersion = "SFF2";
  let tempoBpm = 120.0;
  let timeSigNum = 4;
  let timeSigDenom = 4;
  let keySigSf = 0;
  let keySigMi = 0;
  const prologueSysex: string[] = [];
  const sintSysex: string[] = [];
  const extraPrologueEvents: StyleEvent[] = [];
  const channelsMap = new Map<number, ChannelSetup>();

  let currentMode: "prologue" | "sint" | "section" = "prologue";
  let currentSecName = "";
  let currentSecStart = 0;
  let currentSecEvents: StyleEvent[] = [];
  const rawSections: Array<{
    name: string;
    lengthTicks: number;
    events: StyleEvent[];
  }> = [];

  const isSectionMarker = (markerText: string): boolean =>
    MUSICAL_SECTION_SET.has(markerText) || markerText === "Break";

  for (const ev of events) {
    if (ev.event_type === "meta_marker" && ev.text != null) {
      const marker = ev.text;
      if ((marker === "SFF2" || marker === "SFF1") && currentMode === "prologue") {
        formatVersion = marker;
        continue;
      }
      if (marker === "SInt") {
        currentMode = "sint";
        continue;
      }
      if (isSectionMarker(marker)) {
        if (currentMode === "section") {
          rawSections.push({
            name: currentSecName,
            lengthTicks: Math.max(0, ev.tick - currentSecStart),
            events: currentSecEvents,
          });
        }
        currentMode = "section";
        currentSecName = marker;
        currentSecStart = ev.tick;
        currentSecEvents = [];
        continue;
      }
    }

    if (currentMode === "prologue") {
      if (ev.event_type === "meta_track_name" && ev.text != null) {
        name = ev.text;
      } else if (ev.event_type === "meta_tempo" && ev.value) {
        tempoBpm = round4(60_000_000 / ev.value);
      } else if (
        ev.event_type === "meta_time_sig" &&
        ev.time_sig_num &&
        ev.time_sig_denom
      ) {
        timeSigNum = ev.time_sig_num;
        timeSigDenom = ev.time_sig_denom;
      } else if (ev.event_type === "meta_key_sig") {
        keySigSf = ev.key_sig_sf ?? 0;
        keySigMi = ev.key_sig_mi ?? 0;
      } else if (ev.event_type === "sysex" && ev.sysex_data != null) {
        prologueSysex.push(ev.sysex_data);
      } else {
        extraPrologueEvents.push(ev);
      }
    } else if (currentMode === "sint") {
      if (ev.event_type === "sysex" && ev.sysex_data != null) {
        sintSysex.push(ev.sysex_data);
      } else if (ev.channel != null && ev.channel >= 8 && ev.channel <= 15) {
        const ch = ev.channel;
        let setup = channelsMap.get(ch);
        if (!setup) {
          setup = makeDefaultChannelSetup(ch, false);
          channelsMap.set(ch, setup);
        }
        if (ev.event_type === "pc" && ev.value != null) {
          setup.pc_midi = ev.value;
        } else if (
          ev.event_type === "cc" &&
          ev.controller != null &&
          ev.controller in SETUP_CC_MAP &&
          ev.value != null
        ) {
          setup[SETUP_CC_MAP[ev.controller]] = ev.value;
        } else {
          setup.extra_events.push({ ...ev, tick: 0 });
        }
      } else {
        extraPrologueEvents.push(ev);
      }
    } else {
      const relTick = Math.max(0, ev.tick - currentSecStart);
      currentSecEvents.push({ ...ev, tick: relTick });
    }
  }

  if (currentMode === "section") {
    rawSections.push({
      name: currentSecName,
      lengthTicks: Math.max(0, eotTick - currentSecStart),
      events: currentSecEvents,
    });
  }

  const tpb = ticksPerBar(timeSigNum, timeSigDenom, ppq);
  const sections: StyleSection[] = rawSections.map((sec) => ({
    name: sec.name,
    bars: tpb > 0 ? Math.floor(sec.lengthTicks / tpb) : 0,
    events: sec.events,
    length_ticks: sec.lengthTicks,
  }));

  const channels = Array.from(channelsMap.keys())
    .sort((a, b) => a - b)
    .map((ch) => channelsMap.get(ch)!);

  return {
    name,
    tempo_bpm: tempoBpm,
    time_sig_num: timeSigNum,
    time_sig_denom: timeSigDenom,
    key_sig_sf: keySigSf,
    key_sig_mi: keySigMi,
    ppq,
    format_version: formatVersion,
    channels,
    sections,
    casm_segments: casmSegments,
    ots_presets: otsPresets,
    mdb_records: mdbRecords,
    prologue_sysex: prologueSysex,
    sint_sysex: sintSysex,
    extra_prologue_events: extraPrologueEvents,
  };
}

// ---------------------------------------------------------------------------
// Public API: parseMidi (SMF Format 0 or 1 -> StyleDocument)
// ---------------------------------------------------------------------------

interface MidiTrackInfo {
  trackIndex: number;
  name: string;
  events: StyleEvent[];
}

function classifySlot(
  srcChannel: number,
  pcMidi: number | null,
  trackName: string,
  usedSlots: Set<number>
): number {
  const lower = trackName.toLowerCase();
  const isDrum =
    srcChannel === 9 || /drum|perc|tabla|dhol|rhythm|kit/.test(lower);
  if (isDrum) {
    if (!usedSlots.has(8)) return 8;
    if (!usedSlots.has(9)) return 9;
  }
  const isBass =
    (pcMidi !== null && pcMidi >= 32 && pcMidi <= 39) || /bass/.test(lower);
  if (isBass && !usedSlots.has(10)) return 10;

  const isPad =
    (pcMidi !== null &&
      ((pcMidi >= 48 && pcMidi <= 55) || (pcMidi >= 88 && pcMidi <= 95))) ||
    /pad|string|choir|atmos|warm/.test(lower);
  if (isPad && !usedSlots.has(13)) return 13;

  const isChord =
    (pcMidi !== null &&
      ((pcMidi >= 0 && pcMidi <= 31) || (pcMidi >= 40 && pcMidi <= 47))) ||
    /piano|guitar|chord|clav|organ|ep\b|rhodes/.test(lower);
  if (isChord) {
    if (!usedSlots.has(11)) return 11;
    if (!usedSlots.has(12)) return 12;
  }

  const fallbackOrder = [11, 12, 13, 14, 15, 10, 9, 8];
  for (const slot of fallbackOrder) {
    if (!usedSlots.has(slot)) return slot;
  }
  return 8 + (srcChannel % 8);
}

/**
 * Convert a standard SMF Format 0 or Format 1 `.mid` file into an editable,
 * playable SFF2 `StyleDocument` mapped onto style channels Ch 9..16 (0-based 8..15).
 */
export function parseMidi(
  input: ArrayBuffer | Uint8Array,
  name?: string
): StyleDocument {
  const data = toUint8Array(input);
  let pos = 0;
  const end = data.length;
  if (end < 14) {
    throw new Error(`MIDI file too short (${end} bytes)`);
  }

  let srcPpq = 480;
  let fmt = 0;
  const tracks: MidiTrackInfo[] = [];

  while (pos < end) {
    if (pos + 8 > end) {
      throw new Error(`Truncated MIDI chunk header at offset ${pos}`);
    }
    const chunkId = readTag(data, pos);
    const chunkLen = readU32BE(data, pos + 4);
    pos += 8;
    if (pos + chunkLen > end) {
      throw new Error(`Truncated MIDI chunk '${chunkId}' at offset ${pos}`);
    }
    const payload = data.subarray(pos, pos + chunkLen);
    pos += chunkLen;

    if (chunkId === "MThd") {
      if (chunkLen !== 6) {
        throw new Error(`Expected 6-byte MThd payload, got ${chunkLen}`);
      }
      fmt = readU16BE(payload, 0);
      if (fmt !== 0 && fmt !== 1) {
        throw new Error(`Unsupported SMF format ${fmt}; expected Format 0 or 1`);
      }
      srcPpq = readU16BE(payload, 4);
      if (srcPpq <= 0 || (srcPpq & 0x8000) !== 0) {
        throw new Error(`Unsupported MIDI time division: ${srcPpq}`);
      }
    } else if (chunkId === "MTrk") {
      const { events } = decodeMtrkEvents(payload);
      const nameEv = events.find(
        (ev) => ev.event_type === "meta_track_name" && ev.text
      );
      tracks.push({
        trackIndex: tracks.length,
        name: nameEv?.text?.trim() || "",
        events,
      });
    }
  }

  if (tracks.length === 0) {
    throw new Error("MIDI file contains no MTrk chunks");
  }

  const scaleTick = (t: number): number =>
    srcPpq === DEFAULT_PPQ ? t : Math.round((t * DEFAULT_PPQ) / srcPpq);

  let styleName = name?.trim() || "";
  let tempoBpm = 120.0;
  let sawTempo = false;
  let timeSigNum = 4;
  let timeSigDenom = 4;
  let sawTimeSig = false;
  let keySigSf = 0;
  let keySigMi = 0;
  let sawKeySig = false;

  // Gather per-(track, srcChannel) streams so Format 0 multi-channel and Format 1 multi-track both work.
  interface SourceStream {
    key: string;
    trackName: string;
    srcChannel: number;
    pcMidi: number | null;
    events: StyleEvent[];
  }
  const streamsMap = new Map<string, SourceStream>();
  const markers: Array<{ tick: number; text: string }> = [];

  for (const track of tracks) {
    if (!styleName && track.name && (fmt === 0 || track.trackIndex === 0)) {
      styleName = track.name;
    }
    for (const ev of track.events) {
      const scaledTick = scaleTick(ev.tick);
      if (ev.event_type === "meta_tempo" && ev.value && !sawTempo) {
        tempoBpm = round4(60_000_000 / ev.value);
        sawTempo = true;
      } else if (
        ev.event_type === "meta_time_sig" &&
        ev.time_sig_num &&
        ev.time_sig_denom &&
        !sawTimeSig
      ) {
        timeSigNum = ev.time_sig_num;
        timeSigDenom = ev.time_sig_denom;
        sawTimeSig = true;
      } else if (ev.event_type === "meta_key_sig" && !sawKeySig) {
        keySigSf = ev.key_sig_sf ?? 0;
        keySigMi = ev.key_sig_mi ?? 0;
        sawKeySig = true;
      } else if (ev.event_type === "meta_marker" && ev.text) {
        if (MUSICAL_SECTION_SET.has(ev.text)) {
          markers.push({ tick: scaledTick, text: ev.text });
        }
      } else if (ev.channel != null) {
        const key = `${track.trackIndex}:${ev.channel}`;
        let stream = streamsMap.get(key);
        if (!stream) {
          stream = {
            key,
            trackName: track.name,
            srcChannel: ev.channel,
            pcMidi: null,
            events: [],
          };
          streamsMap.set(key, stream);
        }
        if (ev.event_type === "pc" && ev.value != null && stream.pcMidi === null) {
          stream.pcMidi = ev.value;
        }
        stream.events.push({ ...ev, tick: scaledTick });
      }
    }
  }

  // Only keep streams that actually contain notes (or setup messages if all are empty).
  const allStreams = Array.from(streamsMap.values());
  const activeStreams = allStreams.filter((s) =>
    s.events.some((ev) => ev.event_type === "note_on" && (ev.velocity ?? 0) > 0)
  );
  const chosenStreams = activeStreams.length > 0 ? activeStreams : allStreams;

  // Map each source stream onto a unique style slot in 8..15 (Ch 9..16).
  const usedSlots = new Set<number>();
  const channelSetupsMap = new Map<number, ChannelSetup>();
  const mappedEvents: StyleEvent[] = [];
  let maxTick = 0;

  // Prioritize drums and bass first so they claim canonical slots 8/9 and 10.
  const orderedStreams = [...chosenStreams].sort((a, b) => {
    const aDrum = a.srcChannel === 9 ? 0 : 1;
    const bDrum = b.srcChannel === 9 ? 0 : 1;
    if (aDrum !== bDrum) return aDrum - bDrum;
    return a.srcChannel - b.srcChannel;
  });

  for (const stream of orderedStreams) {
    const dstCh = classifySlot(
      stream.srcChannel,
      stream.pcMidi,
      stream.trackName,
      usedSlots
    );
    usedSlots.add(dstCh);
    const isDrum = stream.srcChannel === 9 || dstCh === 8 || dstCh === 9;
    let setup = channelSetupsMap.get(dstCh);
    if (!setup) {
      setup = makeDefaultChannelSetup(dstCh, isDrum);
      setup.voice_name = stream.trackName || CANONICAL_CHANNEL_NAMES[dstCh];
      channelSetupsMap.set(dstCh, setup);
    }

    for (const ev of stream.events) {
      if (ev.tick > maxTick) maxTick = ev.tick;
      if (ev.event_type === "pc" && ev.value != null && ev.tick === 0) {
        setup.pc_midi = ev.value;
      } else if (
        ev.event_type === "cc" &&
        ev.controller != null &&
        ev.controller in SETUP_CC_MAP &&
        ev.value != null &&
        ev.tick === 0
      ) {
        setup[SETUP_CC_MAP[ev.controller]] = ev.value;
      } else {
        mappedEvents.push({ ...ev, channel: dstCh });
        if (ev.event_type === "pc" && ev.value != null && setup.pc_midi === 0) {
          setup.pc_midi = ev.value;
        }
      }
    }
  }

  mappedEvents.sort((a, b) => a.tick - b.tick);

  const tpb = ticksPerBar(timeSigNum, timeSigDenom, DEFAULT_PPQ);
  const sections: StyleSection[] = [];

  if (markers.length > 0) {
    markers.sort((a, b) => a.tick - b.tick);
    const totalBars = Math.max(1, Math.ceil((maxTick + 1) / tpb));
    const endTick = totalBars * tpb;
    for (let i = 0; i < markers.length; i++) {
      const start = markers[i].tick;
      const next = i + 1 < markers.length ? markers[i + 1].tick : endTick;
      const rawLen = Math.max(tpb, next - start);
      const secBars = Math.max(1, Math.ceil(rawLen / tpb));
      const secLen = secBars * tpb;
      const secEvents = mappedEvents
        .filter((ev) => ev.tick >= start && ev.tick < next)
        .map((ev) => ({ ...ev, tick: ev.tick - start }));
      closeHangingNotes(secEvents, secLen);
      sections.push({
        name: markers[i].text,
        bars: secBars,
        events: secEvents,
        length_ticks: secLen,
      });
    }
    sections.sort(
      (a, b) =>
        (MUSICAL_SECTION_ORDER.get(a.name) ?? 999) -
        (MUSICAL_SECTION_ORDER.get(b.name) ?? 999)
    );
  } else {
    const bars = Math.max(1, Math.ceil((maxTick + 1) / tpb));
    const secLen = bars * tpb;
    closeHangingNotes(mappedEvents, secLen);
    sections.push({
      name: "Main A",
      bars,
      events: mappedEvents,
      length_ticks: secLen,
    });
  }

  const channels = Array.from(channelSetupsMap.keys())
    .sort((a, b) => a - b)
    .map((ch) => channelSetupsMap.get(ch)!);

  const sectionNames = sections.map((s) => s.name);
  const casmSegments: CASMSegment[] =
    channels.length > 0
      ? [
          {
            sections: sectionNames,
            rules: channels.map((ch) =>
              createDefaultCasmRule(
                ch.channel,
                CANONICAL_CHANNEL_NAMES[ch.channel] ?? `Ch ${ch.channel + 1}`
              )
            ),
            cntt_overrides: [],
          },
        ]
      : [];

  return {
    name: styleName || "Imported MIDI Style",
    tempo_bpm: tempoBpm,
    time_sig_num: timeSigNum,
    time_sig_denom: timeSigDenom,
    key_sig_sf: keySigSf,
    key_sig_mi: keySigMi,
    ppq: DEFAULT_PPQ,
    format_version: "SFF2",
    channels,
    sections,
    casm_segments: casmSegments,
    ots_presets: [],
    mdb_records: [],
    prologue_sysex: [XG_SYSTEM_ON_SYSEX_HEX],
    sint_sysex: [],
    extra_prologue_events: [],
  };
}

function closeHangingNotes(events: StyleEvent[], secLen: number): void {
  const open = new Map<string, { ch: number; note: number; count: number }>();
  for (const ev of events) {
    if (ev.channel == null || ev.note == null) continue;
    const key = `${ev.channel}:${ev.note}`;
    if (ev.event_type === "note_on" && (ev.velocity ?? 0) > 0) {
      const entry = open.get(key);
      if (entry) entry.count += 1;
      else open.set(key, { ch: ev.channel, note: ev.note, count: 1 });
    } else if (
      ev.event_type === "note_off" ||
      (ev.event_type === "note_on" && (ev.velocity ?? 0) === 0)
    ) {
      const entry = open.get(key);
      if (entry) {
        entry.count -= 1;
        if (entry.count <= 0) open.delete(key);
      }
    }
  }
  const endTick = Math.max(0, secLen - 1);
  for (const { ch, note, count } of open.values()) {
    for (let i = 0; i < count; i++) {
      events.push({
        tick: endTick,
        event_type: "note_off",
        channel: ch,
        note,
        velocity: 0,
      });
    }
  }
}
