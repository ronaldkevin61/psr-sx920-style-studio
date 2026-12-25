import { describe, expect, it } from "vitest";
import type { MidiSink } from "../../engine/types";
import { SpessaAudioEngine, mapYamahaToGmProgram } from "../../engine/spessaAudioEngine";

describe("spessaAudioEngine", () => {
  it("maps iconic Yamaha PSR-SX920 voices and drum kits accurately to GM programs", () => {
    expect(mapYamahaToGmProgram(104, 21, 0, "CFX ConcertGrand")).toMatchObject({
      gmProgram: 0,
      isDrum: false,
      isIndianKit: false,
    });
    expect(mapYamahaToGmProgram(8, 39, 20, "70sSuitcaseWarm1")).toMatchObject({
      gmProgram: 4,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(0, 115, 89, "NeoWarmPad")).toMatchObject({
      gmProgram: 89,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(8, 0, 1, "SteelGuitar")).toMatchObject({
      gmProgram: 25,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(8, 0, 0, "NylonGuitar")).toMatchObject({
      gmProgram: 24,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(8, 64, 48, "JazzViolin")).toMatchObject({
      gmProgram: 40,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(12, 1, 49, "KinoStrings")).toMatchObject({
      gmProgram: 49,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(0, 114, 20, "Harmonium1")).toMatchObject({
      gmProgram: 20,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(104, 0, 104, "Sitar1")).toMatchObject({
      gmProgram: 104,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(8, 32, 73, "OrchestralFlute")).toMatchObject({
      gmProgram: 73,
      isDrum: false,
    });
    expect(mapYamahaToGmProgram(126, 0, 114, "IndianKit", true)).toMatchObject({
      isDrum: true,
      isIndianKit: true,
    });
    expect(mapYamahaToGmProgram(127, 0, 0, "StandardKit", true)).toMatchObject({
      isDrum: true,
      isIndianKit: false,
    });
  });

  it("falls back safely in jsdom without AudioContext or AudioWorklet", async () => {
    const engine = new SpessaAudioEngine();
    expect(engine.getState().status).toBe("idle");

    engine.setupChannel(8, {
      msb: 126,
      lsb: 0,
      pcMidi: 114,
      voiceName: "IndianKit",
      isDrum: true,
    });
    expect(engine.isIndianKitChannel(8)).toBe(true);

    engine.setupChannel(9, {
      msb: 127,
      lsb: 0,
      pcMidi: 0,
      voiceName: "StandardKit",
      isDrum: true,
    });
    expect(engine.isIndianKitChannel(9)).toBe(false);

    await engine.initSoundFont();
    expect(engine.getState().status).toBe("fallback");

    // Calling MIDI sink methods in fallback mode without AudioContext never throws.
    expect(() => {
      engine.noteOn(0, 60, 100);
      engine.noteOff(0, 60);
      engine.noteOn(8, 30, 110);
      engine.controlChange(0, 7, 90);
      engine.programChange(0, 4);
      engine.pitchBend(0, 8192);
      engine.allNotesOff();
    }).not.toThrow();

    engine.setMasterVolume(1.5);
    expect(engine.getState().masterVolume).toBe(1);
    engine.setMasterVolume(-0.2);
    expect(engine.getState().masterVolume).toBe(0);
    engine.dispose();
  });

  it("satisfies MidiSink structurally and honors snake_case setupChannel fields", () => {
    const engine = new SpessaAudioEngine();
    const sink: MidiSink = engine;
    sink.setupChannel?.(8, {
      msb: 126,
      lsb: 0,
      pc_midi: 114,
      is_drum: true,
      voice_name: "IndianKit",
      volume: 105,
    });
    expect(engine.isIndianKitChannel(8)).toBe(true);
    sink.setupChannel?.(9, {
      msb: 127,
      lsb: 0,
      pc_midi: 0,
      is_drum: true,
      voice_name: "StandardKit",
    });
    expect(engine.isIndianKitChannel(9)).toBe(false);
    engine.dispose();
  });
});
