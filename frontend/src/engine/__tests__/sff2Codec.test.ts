import { describe, expect, it } from "vitest";
import { decodeMtrkEvents, parseMidi, parseSff2 } from "../sff2Parser.ts";
import { encodeMidiEvent, encodeVlq, validateSff2Client, writeMidi, writeSff2 } from "../sff2Writer.ts";
import {
  CANONICAL_CHANNEL_NAMES,
  CANONICAL_MUSICAL_SECTIONS,
  DEFAULT_PPQ,
  DEFAULT_TRAILING_BYTES_HEX,
  FULL_CHORD_PLAY_MASK,
  FULL_NOTE_PLAY_MASK,
  XG_SYSTEM_ON_SYSEX_HEX,
  createDefaultCasmRule,
  ticksPerBar,
  type StyleDocument,
  type StyleEvent,
} from "../types.ts";

async function readSampleFixture(filename: string): Promise<Uint8Array> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const fs = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync(path: string): Uint8Array;
  };
  const path = (await import(/* @vite-ignore */ pathMod)) as {
    resolve(...parts: string[]): string;
  };
  const buf = fs.readFileSync(path.resolve("public/samples", filename));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function makeSyntheticStyle(
  num: number,
  denom: number,
  sectionsToInclude: readonly string[] = CANONICAL_MUSICAL_SECTIONS
): StyleDocument {
  const tpb = ticksPerBar(num, denom, DEFAULT_PPQ);
  const channels = [8, 9, 10, 11, 12, 13, 14, 15].map((ch) => ({
    channel: ch,
    role: CANONICAL_CHANNEL_NAMES[ch],
    msb: ch === 8 || ch === 9 ? 127 : 0,
    lsb: ch === 10 ? 112 : 0,
    pc_midi: ch === 10 ? 33 : 0,
    volume: 100,
    pan: 64,
    expression: 127,
    reverb: 40,
    chorus: 10,
    variation: 0,
    voice_name: CANONICAL_CHANNEL_NAMES[ch],
    is_drum: ch === 8 || ch === 9,
    is_megavoice: ch === 11,
    extra_events: [],
  }));

  const sections = sectionsToInclude.map((name) => {
    const bars = name.startsWith("Fill In") ? 1 : 2;
    const secLen = bars * tpb;
    const events: StyleEvent[] = [
      { tick: 0, event_type: "note_on", channel: 8, note: 36, velocity: 105 },
      { tick: 240, event_type: "note_off", channel: 8, note: 36, velocity: 0 },
      { tick: 0, event_type: "note_on", channel: 10, note: 36, velocity: 96 },
      { tick: tpb - 120, event_type: "note_off", channel: 10, note: 36, velocity: 0 },
      { tick: 0, event_type: "note_on", channel: 11, note: 60, velocity: 84 },
      { tick: 480, event_type: "pitch_bend", channel: 11, value: 9200 },
      { tick: 960, event_type: "pitch_bend", channel: 11, value: 8192 },
      { tick: tpb - 10, event_type: "note_off", channel: 11, note: 60, velocity: 0 },
    ];
    return { name, bars, events, length_ticks: secLen };
  });

  const rules = channels.map((c) =>
    createDefaultCasmRule(c.channel, c.role ?? `Ch ${c.channel + 1}`, {
      low: {
        ntr: c.channel === 11 ? "guitar" : c.is_drum ? "root-fixed" : "root-trans",
        ntt_bass: c.channel === 10,
        ntt_rule: c.channel === 11 ? "arpeggio" : c.is_drum ? "bypass" : "melody",
        high_key: 11,
        note_low_limit: 0,
        note_high_limit: 127,
        retrigger_rule: c.is_drum ? "stop" : "pitch-shift",
      },
      middle: {
        ntr: c.channel === 11 ? "guitar" : c.is_drum ? "root-fixed" : "root-trans",
        ntt_bass: c.channel === 10,
        ntt_rule: c.channel === 11 ? "arpeggio" : c.is_drum ? "bypass" : "melody",
        high_key: 11,
        note_low_limit: 0,
        note_high_limit: 127,
        retrigger_rule: c.is_drum ? "stop" : "pitch-shift",
      },
      high: {
        ntr: c.channel === 11 ? "guitar" : c.is_drum ? "root-fixed" : "root-trans",
        ntt_bass: c.channel === 10,
        ntt_rule: c.channel === 11 ? "arpeggio" : c.is_drum ? "bypass" : "melody",
        high_key: 11,
        note_low_limit: 0,
        note_high_limit: 127,
        retrigger_rule: c.is_drum ? "stop" : "pitch-shift",
      },
    })
  );

  const otsPresets = [1, 2, 3, 4].map((index) => ({
    index,
    parts: (["right1", "right2", "right3", "left"] as const).map((part_name, ch) => ({
      part_name,
      channel: ch,
      msb: 104,
      lsb: 21,
      pc_midi: index - 1,
      volume: 100 - ch * 5,
      pan: 64,
      expression: 127,
      reverb: 45,
      chorus: 12,
      variation: 0,
      voice_name: `OTS ${index} ${part_name}`,
      extra_events: [],
    })),
    sysex_events: [XG_SYSTEM_ON_SYSEX_HEX],
  }));

  return {
    name: `Test ${num}/${denom}`,
    tempo_bpm: 110,
    time_sig_num: num,
    time_sig_denom: denom,
    key_sig_sf: 0,
    key_sig_mi: 0,
    ppq: DEFAULT_PPQ,
    format_version: "SFF2",
    channels,
    sections,
    casm_segments: [
      {
        sections: [...sectionsToInclude],
        rules,
        cntt_overrides: [
          { source_channel: 12, ntt_bass: false, ntt_rule: "harmonic-minor-5th" },
        ],
      },
    ],
    ots_presets: otsPresets,
    mdb_records: [
      {
        tempo_bpm: 110,
        time_num: num,
        time_denom: denom,
        song: "Grace Song",
        genre: "Worship",
        keyword1: "Ballad",
        keyword2: "SX920",
      },
    ],
    prologue_sysex: [XG_SYSTEM_ON_SYSEX_HEX],
    sint_sysex: ["F0437E0000F7"],
    extra_prologue_events: [],
  };
}

function buildSmfFormat1Fixture(): Uint8Array {
  // Build a valid 3-track SMF Format 1 file at PPQ=480:
  // Track 0: tempo 96 BPM, time sig 4/4, name "Demo Song"
  // Track 1: Drums on channel 9 (GM ch 10)
  // Track 2: Bass on channel 0 ("Acoustic Bass", PC 32)
  const concat = (...arrs: Uint8Array[]) => {
    const total = arrs.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const a of arrs) {
      out.set(a, p);
      p += a.length;
    }
    return out;
  };
  const u32 = (n: number) =>
    new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  const mtrk = (body: Uint8Array) =>
    concat(new Uint8Array([0x4d, 0x54, 0x72, 0x6b]), u32(body.length), body);

  const mthd = new Uint8Array([
    0x4d, 0x54, 0x68, 0x64,
    0x00, 0x00, 0x00, 0x06,
    0x00, 0x01, // Format 1
    0x00, 0x03, // 3 tracks
    0x01, 0xe0, // PPQ 480
  ]);

  const trk0 = mtrk(
    concat(
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "meta_track_name", text: "Demo Song" }),
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "meta_tempo", value: 625000 }),
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "meta_time_sig", time_sig_num: 4, time_sig_denom: 4 }),
      encodeVlq(0), new Uint8Array([0xff, 0x2f, 0x00])
    )
  );

  const trk1 = mtrk(
    concat(
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "meta_track_name", text: "Drums" }),
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "note_on", channel: 9, note: 36, velocity: 100 }),
      encodeVlq(240), encodeMidiEvent({ tick: 240, event_type: "note_off", channel: 9, note: 36, velocity: 0 }),
      encodeVlq(240), encodeMidiEvent({ tick: 480, event_type: "note_on", channel: 9, note: 38, velocity: 90 }),
      encodeVlq(240), encodeMidiEvent({ tick: 720, event_type: "note_off", channel: 9, note: 38, velocity: 0 }),
      encodeVlq(0), new Uint8Array([0xff, 0x2f, 0x00])
    )
  );

  const trk2 = mtrk(
    concat(
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "meta_track_name", text: "Finger Bass" }),
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "pc", channel: 0, value: 33 }),
      encodeVlq(0), encodeMidiEvent({ tick: 0, event_type: "note_on", channel: 0, note: 36, velocity: 95 }),
      encodeVlq(960), encodeMidiEvent({ tick: 960, event_type: "note_off", channel: 0, note: 36, velocity: 0 }),
      encodeVlq(0), new Uint8Array([0xff, 0x2f, 0x00])
    )
  );

  return concat(mthd, trk0, trk1, trk2);
}

describe("ticksPerBar", () => {
  it("computes exact Yamaha PPQ=1920 bar lengths", () => {
    expect(ticksPerBar(4, 4, 1920)).toBe(7680);
    expect(ticksPerBar(3, 4, 1920)).toBe(5760);
    expect(ticksPerBar(6, 8, 1920)).toBe(5760);
    expect(ticksPerBar(7, 8, 1920)).toBe(6720);
    expect(ticksPerBar(5, 4, 1920)).toBe(9600);
  });
});

describe("real .S920.sty fixtures", () => {
  it("parses and byte-for-byte round-trips WorshipBallad_4_4.S920.sty", async () => {
    const raw = await readSampleFixture("WorshipBallad_4_4.S920.sty");
    const doc = parseSff2(raw);

    expect(doc.name).toBe("WorshipBallad 4/4");
    expect(doc.format_version).toBe("SFF2");
    expect(doc.ppq).toBe(1920);
    expect(doc.tempo_bpm).toBe(74);
    expect(doc.time_sig_num).toBe(4);
    expect(doc.time_sig_denom).toBe(4);
    expect(doc.channels.length).toBe(8);
    expect(doc.sections.map((s) => s.name)).toEqual([...CANONICAL_MUSICAL_SECTIONS]);
    expect(doc.sections.some((s) => s.name === "Break")).toBe(false);
    expect(doc.sections.some((s) => s.name === "Fill In BA")).toBe(true);
    expect(doc.ots_presets.length).toBe(4);
    expect(doc.mdb_records[0]?.song).toBe("Worship Ballad");
    expect(doc.prologue_sysex).toContain(XG_SYSTEM_ON_SYSEX_HEX);

    const rewritten = writeSff2(doc);
    expect(rewritten).toEqual(raw);

    const report = validateSff2Client(doc, rewritten);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("parses and byte-for-byte round-trips IndianDevotional_6_8.S920.sty", async () => {
    const raw = await readSampleFixture("IndianDevotional_6_8.S920.sty");
    const doc = parseSff2(raw);

    expect(doc.name).toBe("IndianDevotional 6/8");
    expect(doc.tempo_bpm).toBe(92);
    expect(doc.time_sig_num).toBe(6);
    expect(doc.time_sig_denom).toBe(8);
    expect(doc.channels[0]?.msb).toBe(126); // IndianKit MSB=126
    expect(doc.channels[0]?.pc_midi).toBe(114);
    expect(doc.sections.map((s) => s.name)).toEqual([...CANONICAL_MUSICAL_SECTIONS]);
    expect(doc.ots_presets.length).toBe(4);
    expect(doc.mdb_records[0]?.genre).toBe("World");

    const rewritten = writeSff2(doc);
    expect(rewritten).toEqual(raw);

    const report = validateSff2Client(doc, rewritten);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
  });
});

describe("SFF2 round-trip across time signatures & chunks", () => {
  it.each([
    [4, 4],
    [6, 8],
    [3, 4],
    [7, 8],
  ])("round-trips all 15 sections + SInt + OTSc + FNRc + Cntt in %i/%i", (num, denom) => {
    const style = makeSyntheticStyle(num, denom);
    const bytes = writeSff2(style);
    const parsed = parseSff2(bytes);

    expect(parsed.time_sig_num).toBe(num);
    expect(parsed.time_sig_denom).toBe(denom);
    expect(parsed.sections.map((s) => s.name)).toEqual([...CANONICAL_MUSICAL_SECTIONS]);
    expect(parsed.sint_sysex).toEqual(["F0437E0000F7"]);
    expect(parsed.casm_segments[0]?.cntt_overrides).toEqual([
      { source_channel: 12, ntt_bass: false, ntt_rule: "harmonic-minor-5th" },
    ]);
    expect(parsed.ots_presets.length).toBe(4);
    expect(parsed.ots_presets[2]?.parts.length).toBe(4);
    expect(parsed.mdb_records[0]?.song).toBe("Grace Song");

    // Verify 14-bit pitch bend preserved exactly
    const mainA = parsed.sections.find((s) => s.name === "Main A")!;
    const pb = mainA.events.find((e) => e.event_type === "pitch_bend");
    expect(pb?.value).toBe(9200);

    // Verify 36-bit chord_play_mask preserved without JS 32-bit truncation
    expect(parsed.casm_segments[0]?.rules[0]?.chord_play_mask).toBe(FULL_CHORD_PLAY_MASK);
    expect(parsed.casm_segments[0]?.rules[0]?.note_play_mask).toBe(FULL_NOTE_PLAY_MASK);

    // Re-encode must be idempotent
    expect(writeSff2(parsed)).toEqual(bytes);
    expect(validateSff2Client(parsed, bytes).valid).toBe(true);
  });

  it("round-trips legacy SFF1 Ctab rules cleanly", () => {
    const style = makeSyntheticStyle(4, 4, ["Main A"]);
    style.format_version = "SFF1";
    style.casm_segments[0].rules[2] = createDefaultCasmRule(10, "Bass", {
      rule_type: "Ctab",
      ctab_ntt: "bass",
      special_features_type: 1,
      special_features_data: "01020304",
      trailing_bytes: DEFAULT_TRAILING_BYTES_HEX,
    });
    const bytes = writeSff2(style);
    const parsed = parseSff2(bytes);
    const bassRule = parsed.casm_segments[0].rules[2];
    expect(parsed.format_version).toBe("SFF1");
    expect(bassRule.rule_type).toBe("Ctab");
    expect(bassRule.ctab_ntt).toBe("bass");
    expect(bassRule.middle.ntt_bass).toBe(true);
    expect(bassRule.special_features_data).toBe("01020304");
  });

  it("decodes MIDI running status properly", () => {
    // Delta 0, Note On Ch 8 (0x98) 36 100, Delta 120, running status 36 0, EOT
    const track = new Uint8Array([
      0x00, 0x98, 0x24, 0x64,
      0x78, 0x24, 0x00,
      0x00, 0xff, 0x2f, 0x00,
    ]);
    const { events, eotTick } = decodeMtrkEvents(track);
    expect(events.length).toBe(2);
    expect(events[0]).toMatchObject({ tick: 0, event_type: "note_on", channel: 8, note: 36, velocity: 100 });
    expect(events[1]).toMatchObject({ tick: 120, event_type: "note_on", channel: 8, note: 36, velocity: 0 });
    expect(eotTick).toBe(120);
  });
});

describe("parseMidi & writeMidi", () => {
  it("imports SMF Format 1 MIDI into style channels Ch 9-16 with CASM Ctb2 rules", () => {
    const smf1 = buildSmfFormat1Fixture();
    const doc = parseMidi(smf1, "Imported Worship");

    expect(doc.name).toBe("Imported Worship");
    expect(doc.ppq).toBe(1920);
    expect(doc.tempo_bpm).toBe(96);
    expect(doc.channels.some((c) => c.channel === 8 && c.is_drum)).toBe(true);
    expect(doc.channels.some((c) => c.channel === 10)).toBe(true);
    expect(doc.sections[0]?.name).toBe("Main A");
    // 480 PPQ -> 1920 PPQ scales tick 480 -> 1920
    const snare = doc.sections[0].events.find(
      (e) => e.event_type === "note_on" && e.channel === 8 && e.note === 38
    );
    expect(snare?.tick).toBe(1920);
    expect(doc.casm_segments.length).toBe(1);
    expect(validateSff2Client(doc).valid).toBe(true);
  });

  it("exports standard playable SMF Format 0 MIDI via writeMidi and re-imports cleanly", () => {
    const style = makeSyntheticStyle(4, 4, ["Intro A", "Main A"]);
    const midiBytes = writeMidi(style);

    // Header must be Format 0, 1 track, PPQ 1920, NO CASM chunk
    expect(String.fromCharCode(...midiBytes.subarray(0, 4))).toBe("MThd");
    expect(midiBytes[9]).toBe(0); // Format 0
    expect(midiBytes[11]).toBe(1); // 1 track
    const asAscii = new TextDecoder("latin1").decode(midiBytes);
    expect(asAscii.includes("CASM")).toBe(false);
    expect(asAscii.includes("OTSc")).toBe(false);

    const reimported = parseMidi(midiBytes);
    expect(reimported.sections.map((s) => s.name)).toEqual(["Intro A", "Main A"]);
  });
});

describe("validateSff2Client", () => {
  it("flags Break marker, hanging notes, bad bar alignment, missing CASM, and MegaVoice vel>95", () => {
    const style = makeSyntheticStyle(4, 4, ["Break"]);
    style.sections[0].length_ticks = 5000; // not multiple of 7680
    style.sections[0].events = [
      { tick: 0, event_type: "note_on", channel: 11, note: 60, velocity: 120 }, // hanging + MegaVoice vel>95
    ];
    style.casm_segments = [
      {
        sections: ["Break"],
        rules: [createDefaultCasmRule(8, "Rhythm 1")], // missing Ch 10..16 + guitar NTR
        cntt_overrides: [],
      },
    ];
    const report = validateSff2Client(style);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.includes("'Break'") && e.includes("Fill In BA"))).toBe(true);
    expect(report.errors.some((e) => e.includes("not bar-aligned"))).toBe(true);
    expect(report.errors.some((e) => e.includes("Hanging note"))).toBe(true);
    expect(report.errors.some((e) => e.includes("missing active channel"))).toBe(true);
    expect(report.warnings.some((w) => w.includes("MegaVoice safety warning"))).toBe(true);
  });
});
