import { describe, expect, it } from "vitest";
import { ArrangerEngine } from "../arrangerClock.ts";
import { makeActiveChord } from "../casmTransposer.ts";
import {
  DEFAULT_PPQ,
  XG_SYSTEM_ON_SYSEX_HEX,
  createDefaultCasmRule,
  ticksPerBar,
  type MidiSink,
  type StyleDocument,
} from "../types.ts";

interface RecordedCall {
  type: string;
  args: unknown[];
}

function createMockSink(): { sink: MidiSink; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const sink: MidiSink = {
    noteOn: (ch, note, vel) => calls.push({ type: "noteOn", args: [ch, note, vel] }),
    noteOff: (ch, note) => calls.push({ type: "noteOff", args: [ch, note] }),
    controlChange: (ch, cc, val) => calls.push({ type: "cc", args: [ch, cc, val] }),
    programChange: (ch, pc) => calls.push({ type: "pc", args: [ch, pc] }),
    pitchBend: (ch, val) => calls.push({ type: "pb", args: [ch, val] }),
    sysex: (bytes) => calls.push({ type: "sysex", args: [bytes] }),
    allNotesOff: () => calls.push({ type: "allNotesOff", args: [] }),
  };
  return { sink, calls };
}

function createArrangerTestStyle(): StyleDocument {
  // 120 BPM in 4/4 at PPQ 1920 => 1 beat = 500 ms, 1 bar = 2000 ms (7680 ticks).
  const tpb = ticksPerBar(4, 4, DEFAULT_PPQ);
  const mkSec = (name: string, bars: number, drumNote: number, bassNote: number) => ({
    name,
    bars,
    length_ticks: bars * tpb,
    events: [
      { tick: 0, event_type: "note_on" as const, channel: 8, note: drumNote, velocity: 100 },
      { tick: 480, event_type: "note_off" as const, channel: 8, note: drumNote, velocity: 0 },
      { tick: 0, event_type: "note_on" as const, channel: 10, note: bassNote, velocity: 100 },
      { tick: 1920, event_type: "note_off" as const, channel: 10, note: bassNote, velocity: 0 },
    ],
  });

  const sections = [
    mkSec("Intro A", 1, 49, 36),
    mkSec("Main A", 2, 36, 36),
    mkSec("Main B", 2, 38, 36),
    mkSec("Fill In AA", 1, 45, 36),
    mkSec("Fill In BB", 1, 47, 36),
    mkSec("Fill In BA", 1, 51, 36),
    mkSec("Ending A", 1, 57, 36),
  ];

  return {
    name: "Clock Test Style",
    tempo_bpm: 120,
    time_sig_num: 4,
    time_sig_denom: 4,
    key_sig_sf: 0,
    key_sig_mi: 0,
    ppq: DEFAULT_PPQ,
    format_version: "SFF2",
    channels: [
      {
        channel: 8,
        role: "Rhythm 1",
        msb: 127,
        lsb: 0,
        pc_midi: 0,
        volume: 100,
        pan: 64,
        expression: 127,
        reverb: 30,
        chorus: 0,
        variation: 0,
        voice_name: "Kit",
        is_drum: true,
        is_megavoice: false,
        extra_events: [],
      },
      {
        channel: 10,
        role: "Bass",
        msb: 0,
        lsb: 112,
        pc_midi: 33,
        volume: 95,
        pan: 64,
        expression: 127,
        reverb: 15,
        chorus: 0,
        variation: 0,
        voice_name: "Bass",
        is_drum: false,
        is_megavoice: false,
        extra_events: [],
      },
    ],
    sections,
    casm_segments: [
      {
        sections: sections.map((s) => s.name),
        rules: [
          createDefaultCasmRule(8, "Rhythm 1"),
          createDefaultCasmRule(10, "Bass"),
        ],
        cntt_overrides: [],
      },
    ],
    ots_presets: [1, 2, 3, 4].map((idx) => ({
      index: idx,
      parts: (["right1", "right2", "right3", "left"] as const).map((part_name, ch) => ({
        part_name,
        channel: ch,
        msb: 104,
        lsb: 21,
        pc_midi: idx,
        volume: 90,
        pan: 64,
        expression: 127,
        reverb: 40,
        chorus: 0,
        variation: 0,
        voice_name: `OTS ${idx}`,
        extra_events: [],
      })),
      sysex_events: [],
    })),
    mdb_records: [],
    prologue_sysex: [XG_SYSTEM_ON_SYSEX_HEX],
    sint_sysex: [],
    extra_prologue_events: [],
  };
}

function createHarness() {
  let fakeNow = 0;
  const engine = new ArrangerEngine({
    lookaheadMs: 20,
    intervalMs: 20,
    now: () => fakeNow,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  const { sink, calls } = createMockSink();
  engine.addSink(sink);
  engine.loadStyle(createArrangerTestStyle());
  const advance = (ms: number) => {
    fakeNow += ms;
    engine.tick(fakeNow);
  };
  return { engine, calls, advance, setNow: (ms: number) => (fakeNow = ms) };
}

describe("ArrangerEngine state machine & transitions", () => {
  it("transitions Intro A -> Main A automatically at end of intro", () => {
    const { engine, advance } = createHarness();
    engine.selectSection("Intro A");
    engine.start();
    expect(engine.getTelemetry().activeSection).toBe("Intro A");

    advance(1950);
    expect(engine.getTelemetry().activeSection).toBe("Intro A");

    advance(100); // crosses 2000ms (1 bar at 120 BPM)
    expect(engine.getTelemetry().activeSection).toBe("Main A");
  });

  it("triggers Auto Fill (Fill In BB) on Main A -> Main B when autoFill=true", () => {
    const { engine, advance } = createHarness();
    engine.start();
    expect(engine.getTelemetry().activeSection).toBe("Main A");

    engine.selectSection("Main B");
    expect(engine.getTelemetry().activeSection).toBe("Fill In BB");
    expect(engine.getTelemetry().queuedSection).toBe("Main B");

    advance(2050); // finish 1-bar fill
    expect(engine.getTelemetry().activeSection).toBe("Main B");
    expect(engine.getTelemetry().queuedSection).toBeNull();
  });

  it("queues Main B seamlessly on next bar boundary when autoFill=false", () => {
    const { engine, advance } = createHarness();
    engine.setAutoFill(false);
    engine.start();
    engine.selectSection("Main B");

    expect(engine.getTelemetry().activeSection).toBe("Main A");
    expect(engine.getTelemetry().queuedSection).toBe("Main B");

    advance(1900);
    expect(engine.getTelemetry().activeSection).toBe("Main A");

    advance(150); // crosses bar 1 boundary (2000 ms)
    expect(engine.getTelemetry().activeSection).toBe("Main B");
    expect(engine.getTelemetry().queuedSection).toBeNull();
  });

  it("handles Break (Fill In BA) and returns to prior Main section", () => {
    const { engine, advance } = createHarness();
    engine.setAutoFill(false);
    engine.start();
    engine.selectSection("Main B", true);
    expect(engine.getTelemetry().activeSection).toBe("Main B");

    engine.triggerBreak();
    expect(engine.getTelemetry().activeSection).toBe("Fill In BA");
    expect(engine.getTelemetry().queuedSection).toBe("Main B");

    advance(2050);
    expect(engine.getTelemetry().activeSection).toBe("Main B");
  });

  it("plays Ending A to completion, stops, and sends allNotesOff", () => {
    const { engine, calls, advance } = createHarness();
    engine.start();
    engine.selectSection("Ending A");
    advance(2050); // finishes Main A bar 1 -> enters Ending A
    expect(engine.getTelemetry().activeSection).toBe("Ending A");

    advance(2050); // finishes Ending A -> stops
    expect(engine.getTelemetry().state).toBe("stopped");
    expect(calls.some((c) => c.type === "allNotesOff")).toBe(true);
  });

  it("supports Sync Start triggered by chord detection", () => {
    const { engine } = createHarness();
    engine.toggleSyncStart();
    expect(engine.getTelemetry().state).toBe("sync_wait");
    expect(engine.getTelemetry().syncStart).toBe(true);

    engine.setChord([60, 64, 67]); // C major
    expect(engine.getTelemetry().state).toBe("playing");
    expect(engine.getTelemetry().activeChord.name).toBe("C");
  });

  it("scales note velocity by Dynamics and honors Mute/Solo/Acmp", () => {
    const { engine, calls } = createHarness();
    calls.length = 0;

    engine.setDynamics(64); // ~50% velocity
    engine.start();
    const drumOn = calls.find((c) => c.type === "noteOn" && c.args[0] === 8);
    expect(drumOn?.args[2]).toBe(50);

    // Mute Bass (Ch 10) -> no new bass notes emitted & emits CC/noteOff
    engine.stop();
    calls.length = 0;
    engine.setDynamics(127);
    engine.setChannelMix(10, { muted: true });
    engine.start();
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 8)).toBe(true);
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 10)).toBe(false);

    // Solo Bass unmutes? No, muted overrides solo; unmute and solo Bass -> drums silenced
    engine.stop();
    calls.length = 0;
    engine.setChannelMix(10, { muted: false, solo: true });
    engine.start();
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 10)).toBe(true);
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 8)).toBe(false);

    // ACMP off silences accompaniment (Ch 10) while drums (Ch 8) continue
    engine.stop();
    calls.length = 0;
    engine.setChannelMix(10, { muted: false, solo: false });
    engine.setAcmp(false);
    engine.start();
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 8)).toBe(true);
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 10)).toBe(false);
  });

  it("retriggers sounding bass note cleanly on mid-note chord change with zero hanging notes", () => {
    const { engine, calls, advance } = createHarness();
    engine.start();
    calls.length = 0;

    // Change chord from C -> G while bass note C2 (36) is still held (ends at tick 1920 = 500ms)
    engine.setChord(makeActiveChord(7, "Maj"));
    expect(calls.some((c) => c.type === "noteOff" && c.args[0] === 10 && c.args[1] === 36)).toBe(true);
    expect(calls.some((c) => c.type === "noteOn" && c.args[0] === 10 && c.args[1] === 43)).toBe(true);

    calls.length = 0;
    advance(550); // original C2 note_off arrives -> must release retriggered G2 (43)!
    expect(calls.some((c) => c.type === "noteOff" && c.args[0] === 10 && c.args[1] === 43)).toBe(true);
  });

  it("switches OTS preset and computes tap tempo accurately", () => {
    const { engine, calls } = createHarness();
    calls.length = 0;
    engine.setOts(3);
    expect(engine.getTelemetry().activeOts).toBe(3);
    expect(calls.filter((c) => c.type === "pc" && c.args[1] === 3).length).toBe(4);

    engine.tapTempo(0);
    engine.tapTempo(500);
    engine.tapTempo(1000);
    expect(engine.getTelemetry().bpm).toBe(120);
  });
});
