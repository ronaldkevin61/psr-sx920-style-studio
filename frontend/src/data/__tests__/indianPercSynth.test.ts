import { describe, expect, it, vi } from "vitest";
import rawDrumKits from "../../../../data/yamaha_sx920/drum_kits.json";
import {
  INDIAN_KIT_NOTE_MAP,
  IndianPercSynth,
  isIndianKitProgram,
  lookupIndianKitNote,
} from "../../engine/indianPercSynth";

interface RawDrumKit {
  name: string;
  msb: number;
  lsb: number;
  pc_midi: number;
  notes: Record<
    string,
    {
      midi_note: number;
      sound_name: string;
      alternate_group: number | null;
      inherited_from_standard_kit?: boolean;
    }
  >;
}

function createFakeAudioContext() {
  const makeParam = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  });
  const makeNode = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
    gain: makeParam(),
    frequency: makeParam(),
    Q: makeParam(),
    type: "sine",
    buffer: null as AudioBuffer | null,
  });

  const createdNodes: ReturnType<typeof makeNode>[] = [];
  const ctx = {
    currentTime: 0,
    sampleRate: 44100,
    destination: {},
    createGain: vi.fn(() => {
      const n = makeNode();
      createdNodes.push(n);
      return n;
    }),
    createOscillator: vi.fn(() => {
      const n = makeNode();
      createdNodes.push(n);
      return n;
    }),
    createBiquadFilter: vi.fn(() => {
      const n = makeNode();
      createdNodes.push(n);
      return n;
    }),
    createBufferSource: vi.fn(() => {
      const n = makeNode();
      createdNodes.push(n);
      return n;
    }),
    createBuffer: vi.fn((_channels: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    })),
  };
  return { ctx: ctx as unknown as BaseAudioContext, createdNodes };
}

describe("indianPercSynth", () => {
  it("matches every IndianKit note name and alt-group in data/yamaha_sx920/drum_kits.json", () => {
    const kits = rawDrumKits as unknown as RawDrumKit[];
    const indianKit = kits.find((k) => k.name === "IndianKit");
    expect(indianKit).toBeDefined();
    expect(indianKit!.msb).toBe(126);
    expect(indianKit!.pc_midi).toBe(114);

    for (const [noteKey, info] of Object.entries(indianKit!.notes)) {
      const noteNum = Number(noteKey);
      const spec = INDIAN_KIT_NOTE_MAP[noteNum];
      expect(spec, `Missing mapping for IndianKit note ${noteNum} (${info.sound_name})`).toBeDefined();
      expect(spec.soundName).toBe(info.sound_name);
      expect(spec.alternateGroup).toBe(info.alternate_group);
    }

    expect(lookupIndianKitNote(24).soundName).toBe("Baya ge");
    expect(lookupIndianKitNote(26).soundName).toBe("Baya ghe");
    expect(lookupIndianKitNote(28).soundName).toBe("Tabla na");
    expect(lookupIndianKitNote(29).soundName).toBe("Tabla tin");
    expect(lookupIndianKitNote(30).soundName).toBe("Tablabaya dha");
    expect(lookupIndianKitNote(31).soundName).toBe("Dhol 1 Open");
    expect(lookupIndianKitNote(45).soundName).toBe("Dholak 1 Open");
    expect(lookupIndianKitNote(46).soundName).toBe("Dholak 1 Mute");
    expect(lookupIndianKitNote(47).soundName).toBe("Dholak 1 Slap");
    expect(lookupIndianKitNote(51).soundName).toBe("Mridangam na");
    expect(lookupIndianKitNote(68).soundName).toBe("Manjira Open");
    expect(lookupIndianKitNote(69).soundName).toBe("Manjira Close");
    expect(lookupIndianKitNote(68).alternateGroup).toBe(lookupIndianKitNote(69).alternateGroup);
  });

  it("provides sensible fallbacks for unmapped notes and detects IndianKit programs", () => {
    expect(lookupIndianKitNote(5).family).toBe("fallback_kick");
    expect(lookupIndianKitNote(100).family).toBe("fallback_hat");
    expect(isIndianKitProgram(126, 0, 114)).toBe(true);
    expect(isIndianKitProgram(126, 0, 36, "ArabicKit1")).toBe(false);
    expect(isIndianKitProgram(127, 0, 0, "Carnatic Tabla Kit")).toBe(true);
  });

  it("synthesizes notes and chokes prior voices in the same alternate group", () => {
    const { ctx, createdNodes } = createFakeAudioContext();
    const synth = new IndianPercSynth();
    synth.connect(ctx);

    const openSpec = synth.triggerNote(68, 100); // Manjira Open (alt 15)
    expect(openSpec.soundName).toBe("Manjira Open");
    const firstBatchStopCalls = createdNodes.map((n) => n.stop.mock.calls.length);

    synth.triggerNote(69, 95); // Manjira Close (alt 15) must choke Open
    const choked = createdNodes.some(
      (n, idx) => idx < firstBatchStopCalls.length && n.stop.mock.calls.length > firstBatchStopCalls[idx]
    );
    expect(choked).toBe(true);
    expect(() => synth.stopAll()).not.toThrow();
  });
});
