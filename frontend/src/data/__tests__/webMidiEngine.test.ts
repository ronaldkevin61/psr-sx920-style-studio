import { afterEach, describe, expect, it, vi } from "vitest";
import type { MidiSink } from "../../engine/types";
import { XG_SYSTEM_ON_SYSEX, WebMidiEngine } from "../../engine/webMidiEngine";

interface MockPort {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
  onmidimessage: ((event: { data: Uint8Array }) => void) | null;
  send: ReturnType<typeof vi.fn>;
}

function createMockMidiAccess(
  inputs: MockPort[],
  outputs: MockPort[],
  sysexEnabled = true
) {
  return {
    sysexEnabled,
    inputs: new Map(inputs.map((p) => [p.id, p])),
    outputs: new Map(outputs.map((p) => [p.id, p])),
    onstatechange: null as (() => void) | null,
  };
}

function makePort(id: string, name: string, manufacturer = "Generic"): MockPort {
  return {
    id,
    name,
    manufacturer,
    state: "connected",
    onmidimessage: null,
    send: vi.fn(),
  };
}

describe("WebMidiEngine", () => {
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(
    navigator,
    "requestMIDIAccess"
  );

  afterEach(() => {
    if (originalNavigatorDesc) {
      Object.defineProperty(navigator, "requestMIDIAccess", originalNavigatorDesc);
    } else {
      delete (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess;
    }
    vi.restoreAllMocks();
  });

  it("reports supported: false cleanly when requestMIDIAccess is unavailable", async () => {
    delete (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess;
    const engine = new WebMidiEngine();
    const state = await engine.connect();
    expect(state.supported).toBe(false);
    expect(state.connected).toBe(false);
  });

  it("auto-prioritizes Yamaha PSR-SX920 and sends exact bank, mixer CCs, XG SysEx, PB, and panic", async () => {
    const genericIn = makePort("in-1", "Generic USB Keyboard");
    const sxIn = makePort("in-2", "Yamaha PSR-SX920", "Yamaha");
    const genericOut = makePort("out-1", "IAC Driver Bus 1");
    const sxOut = makePort("out-2", "Yamaha PSR-SX920", "Yamaha");

    const access = createMockMidiAccess([genericIn, sxIn], [genericOut, sxOut], true);
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: vi.fn().mockResolvedValue(access),
    });

    const engine = new WebMidiEngine();
    const state = await engine.connect(true);
    expect(state.connected).toBe(true);
    expect(state.sysexEnabled).toBe(true);
    expect(state.selectedInputId).toBe("in-2");
    expect(state.selectedOutputId).toBe("out-2");

    engine.sendXgSystemOn();
    expect(sxOut.send).toHaveBeenCalledWith(Array.from(XG_SYSTEM_ON_SYSEX));

    sxOut.send.mockClear();
    engine.setupChannel(2, {
      msb: 104,
      lsb: 21,
      pcMidi: 0,
      volume: 110,
      pan: 58,
      expression: 120,
      reverb: 45,
      chorus: 12,
      variation: 24,
    });
    expect(sxOut.send.mock.calls.map((c) => c[0])).toEqual([
      [0xb2, 0, 104], // CC0 MSB
      [0xb2, 32, 21], // CC32 LSB
      [0xc2, 0], // PC
      [0xb2, 7, 110], // CC7 Volume
      [0xb2, 10, 58], // CC10 Pan
      [0xb2, 11, 120], // CC11 Expression
      [0xb2, 91, 45], // CC91 Reverb
      [0xb2, 93, 12], // CC93 Chorus
      [0xb2, 94, 24], // CC94 Variation
    ]);

    sxOut.send.mockClear();
    engine.pitchBend(1, 8192);
    expect(sxOut.send).toHaveBeenCalledWith([0xe1, 0, 64]);

    sxOut.send.mockClear();
    engine.allNotesOff();
    expect(sxOut.send).toHaveBeenCalledTimes(32); // CC123 + CC120 across 16 channels
    expect(sxOut.send).toHaveBeenCalledWith([0xb0, 123, 0]);
    expect(sxOut.send).toHaveBeenCalledWith([0xbf, 120, 0]);
  });

  it("falls back to sysex: false when SysEx permission is denied", async () => {
    const out = makePort("out-sx", "Yamaha PSR-SX920");
    const requestMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("SysEx denied"))
      .mockResolvedValueOnce(createMockMidiAccess([], [out], false));

    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: requestMock,
    });

    const engine = new WebMidiEngine();
    const state = await engine.connect(true);
    expect(requestMock).toHaveBeenNthCalledWith(1, { sysex: true });
    expect(requestMock).toHaveBeenNthCalledWith(2, { sysex: false });
    expect(state.connected).toBe(true);
    expect(state.sysexEnabled).toBe(false);

    engine.sendXgSystemOn();
    expect(out.send).not.toHaveBeenCalled();
  });

  it("filters MIDI In held left-hand notes strictly below splitPoint (default 54)", async () => {
    const sxIn = makePort("in-sx", "Yamaha PSR-SX920");
    const access = createMockMidiAccess([sxIn], [], true);
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: vi.fn().mockResolvedValue(access),
    });

    const engine = new WebMidiEngine();
    const snapshots: number[][] = [];
    engine.onLeftHandNotesChange((notes) => snapshots.push(notes));
    await engine.connect();

    // Notes below 54 are left-hand; 54 and above are excluded.
    sxIn.onmidimessage?.({ data: new Uint8Array([0x90, 48, 100]) }); // C2
    sxIn.onmidimessage?.({ data: new Uint8Array([0x90, 52, 100]) }); // E2
    sxIn.onmidimessage?.({ data: new Uint8Array([0x90, 54, 100]) }); // F#2 (at splitPoint, excluded)
    sxIn.onmidimessage?.({ data: new Uint8Array([0x90, 60, 100]) }); // C3 (excluded)
    expect(snapshots[snapshots.length - 1]).toEqual([48, 52]);

    // Lowering splitPoint recomputes immediately.
    engine.setSplitPoint(50);
    expect(snapshots[snapshots.length - 1]).toEqual([48]);

    // Note-on with velocity 0 acts as note-off.
    sxIn.onmidimessage?.({ data: new Uint8Array([0x90, 48, 0]) });
    expect(snapshots[snapshots.length - 1]).toEqual([]);
  });

  it("satisfies MidiSink structurally and honors snake_case setupChannel fields", async () => {
    const sxOut = makePort("out-sx", "Yamaha PSR-SX920", "Yamaha");
    const access = createMockMidiAccess([], [sxOut], true);
    Object.defineProperty(navigator, "requestMIDIAccess", {
      configurable: true,
      value: vi.fn().mockResolvedValue(access),
    });

    const engine = new WebMidiEngine();
    const sink: MidiSink = engine;
    await engine.connect(true);

    sink.setupChannel?.(8, {
      msb: 126,
      lsb: 0,
      pc_midi: 114,
      is_drum: true,
      voice_name: "IndianKit",
      volume: 112,
    });
    expect(sxOut.send.mock.calls.map((c) => c[0])).toEqual([
      [0xb8, 0, 126],
      [0xb8, 32, 0],
      [0xc8, 114],
      [0xb8, 7, 112],
    ]);
  });
});
