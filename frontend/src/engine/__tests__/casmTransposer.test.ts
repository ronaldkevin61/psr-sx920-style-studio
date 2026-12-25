import { describe, expect, it } from "vitest";
import {
  CHORD_DISPLAY_SUFFIX,
  CHORD_INTERVALS,
  formatChordName,
  makeActiveChord,
  recognizeChord,
  resolveEffectiveRule,
  transposeEventNote,
} from "../casmTransposer.ts";
import {
  CHORD_TYPES,
  FULL_CHORD_PLAY_MASK,
  FULL_NOTE_PLAY_MASK,
  STANDARD_NTT_RULES,
  createDefaultCasmRule,
  type StyleDocument,
} from "../types.ts";

describe("CASM chord catalog (all 35 Yamaha chord types)", () => {
  it("defines pitch-class interval sets and display suffixes for indices 0..34", () => {
    expect(CHORD_TYPES.length).toBe(35);
    expect(CHORD_INTERVALS.length).toBe(35);
    expect(CHORD_DISPLAY_SUFFIX.length).toBe(35);
    expect(CHORD_TYPES[34]).toBe("cancel");
    expect(CHORD_INTERVALS[34]).toEqual([]);

    expect(formatChordName(0, 0)).toBe("C");
    expect(formatChordName(0, 8)).toBe("Cm");
    expect(formatChordName(0, 19)).toBe("C7");
    expect(formatChordName(0, 2)).toBe("Cmaj7");
    expect(formatChordName(0, 32)).toBe("Csus4");
    expect(formatChordName(0, 0, 4)).toBe("C/E");
    expect(formatChordName(0, 34)).toBe("N.C.");
  });

  it("handles transposition across every chord type 0..33 and silences on cancel (34)", () => {
    const rule = createDefaultCasmRule(12, "Chord 2", {
      source_chord_key: 0,
      source_chord_type: 0,
      middle: {
        ntr: "root-trans",
        ntt_bass: false,
        ntt_rule: "chord",
        high_key: 11,
        note_low_limit: 0,
        note_high_limit: 127,
        retrigger_rule: "pitch-shift",
      },
    });

    for (let idx = 0; idx < 34; idx++) {
      const chord = makeActiveChord(2, idx); // D root
      const out = transposeEventNote(60, 90, 12, "Main A", rule, chord, false);
      expect(out).not.toBeNull();
      expect(out!.note).toBeGreaterThanOrEqual(0);
      expect(out!.note).toBeLessThanOrEqual(127);
      // Root note C4 (60) transposed to D (2) must land on D pitch class
      expect(out!.note % 12).toBe(2);
    }

    const cancelChord = makeActiveChord(0, "cancel");
    expect(transposeEventNote(60, 90, 12, "Main A", rule, cancelChord, false)).toBeNull();
  });
});

describe("recognizeChord (all 3 Yamaha modes)", () => {
  it("recognizes Single Finger chords", () => {
    expect(recognizeChord([], "single_finger")).toBeNull();
    expect(recognizeChord([60], "single_finger")?.name).toBe("C");
    expect(recognizeChord([58, 60], "single_finger")?.name).toBe("Cm"); // Bb black + C
    expect(recognizeChord([59, 60], "single_finger")?.name).toBe("C7"); // B white + C
    expect(recognizeChord([58, 59, 60], "single_finger")?.name).toBe("Cm7"); // Bb + B + C
    expect(recognizeChord([60, 67], "single_finger")?.name).toBe("C5");
  });

  it("recognizes Fingered chords (inversions normalize bass to root)", () => {
    expect(recognizeChord([60, 64, 67], "fingered")?.name).toBe("C");
    expect(recognizeChord([64, 67, 72], "fingered")?.name).toBe("C");
    expect(recognizeChord([60, 63, 67], "fingered")?.name).toBe("Cm");
    expect(recognizeChord([60, 64, 67, 70], "fingered")?.name).toBe("C7");
    expect(recognizeChord([60, 64, 67, 71], "fingered")?.name).toBe("Cmaj7");
    expect(recognizeChord([60, 65, 67], "fingered")?.name).toBe("Csus4");
    expect(recognizeChord([60, 63, 66, 70], "fingered")?.name).toBe("Cm7b5");
  });

  it("recognizes Fingered On Bass slash chords", () => {
    const cOverE = recognizeChord([52, 55, 60], "fingered_on_bass");
    expect(cOverE?.name).toBe("C/E");
    expect(cOverE?.root).toBe(0);
    expect(cOverE?.bass).toBe(4);

    const gOverB = recognizeChord([59, 62, 67], "fingered_on_bass");
    expect(gOverB?.name).toBe("G/B");
    expect(gOverB?.root).toBe(7);
    expect(gOverB?.bass).toBe(11);
  });
});

describe("transposeEventNote", () => {
  it("never transposes or mutes drum notes", () => {
    const mutedRule = createDefaultCasmRule(8, "Rhythm 1", {
      note_play_mask: 0,
      chord_play_mask: 0,
    });
    const out = transposeEventNote(
      36,
      110,
      8,
      "Main A",
      mutedRule,
      makeActiveChord(5, "min7"),
      true
    );
    expect(out).toEqual({ note: 36, velocity: 110 });
  });

  it("handles slash-chord bass via ntt_bass while preserving chord tones", () => {
    const bassRule = createDefaultCasmRule(10, "Bass", {
      source_chord_key: 0,
      source_chord_type: 0,
      middle: {
        ntr: "root-trans",
        ntt_bass: true,
        ntt_rule: "melody",
        high_key: 11,
        note_low_limit: 24,
        note_high_limit: 60,
        retrigger_rule: "pitch-shift-to-root",
      },
    });
    const cOverE = makeActiveChord(0, "Maj", 4);
    const rootOut = transposeEventNote(36, 100, 10, "Main A", bassRule, cOverE, false);
    const fifthOut = transposeEventNote(43, 95, 10, "Main A", bassRule, cOverE, false);
    expect(rootOut?.note).toBe(40); // E2 bass
    expect(fifthOut?.note).toBe(43); // G2 fifth stays anchored to C Maj
  });

  it("supports Root Fixed, all 11 standard NTT rules, and Guitar NTR preserving MegaVoice velocity", () => {
    const cMin = makeActiveChord(0, "min");
    const fMin = makeActiveChord(5, "min");

    // Root Fixed adapts major 3rd E4 (64) -> Eb4 (63) even when target root is F
    const fixedRule = createDefaultCasmRule(12, "Chord 2", {
      middle: {
        ntr: "root-fixed",
        ntt_bass: false,
        ntt_rule: "chord",
        high_key: 11,
        note_low_limit: 0,
        note_high_limit: 127,
        retrigger_rule: "pitch-shift",
      },
    });
    expect(transposeEventNote(64, 90, 12, "Main A", fixedRule, fMin, false)?.note).toBe(63);

    // Every single one of the 11 standard NTT rules runs cleanly
    for (const nttRule of STANDARD_NTT_RULES) {
      const rule = createDefaultCasmRule(14, "Phrase 1", {
        middle: {
          ntr: "root-trans",
          ntt_bass: false,
          ntt_rule: nttRule,
          high_key: 11,
          note_low_limit: 0,
          note_high_limit: 127,
          retrigger_rule: "pitch-shift",
        },
      });
      const res = transposeEventNote(64, 88, 14, "Main A", rule, cMin, false);
      expect(res).not.toBeNull();
      if (nttRule === "bypass") {
        expect(res!.note).toBe(64);
      } else {
        expect(res!.note).toBe(63); // E4 adapts to Eb4 for C minor
      }
    }

    // Guitar NTR modes preserve MegaVoice velocity byte verbatim
    for (const gtrRule of ["all-purpose", "stroke", "arpeggio"] as const) {
      const rule = createDefaultCasmRule(11, "Chord 1", {
        middle: {
          ntr: "guitar",
          ntt_bass: false,
          ntt_rule: gtrRule,
          high_key: 11,
          note_low_limit: 40,
          note_high_limit: 84,
          retrigger_rule: "pitch-shift",
        },
      });
      const out = transposeEventNote(52, 77, 11, "Main A", rule, makeActiveChord(7, "7th"), false);
      expect(out).not.toBeNull();
      expect(out!.velocity).toBe(77);
      expect(out!.note).toBeGreaterThanOrEqual(40);
      expect(out!.note).toBeLessThanOrEqual(84);
    }
  });

  it("applies high_key octave folding and note_low/high limits", () => {
    const rule = createDefaultCasmRule(10, "Bass", {
      source_chord_key: 0,
      middle: {
        ntr: "root-trans",
        ntt_bass: false,
        ntt_rule: "bypass",
        high_key: 5, // F is highest key without dropping an octave
        note_low_limit: 36,
        note_high_limit: 55,
        retrigger_rule: "pitch-shift",
      },
    });
    // C (0) -> 48, F (5) -> 53, G (7 > 5) folds down -12 -> 43
    expect(transposeEventNote(48, 100, 10, "Main A", rule, makeActiveChord(0, "Maj"), false)?.note).toBe(48);
    expect(transposeEventNote(48, 100, 10, "Main A", rule, makeActiveChord(5, "Maj"), false)?.note).toBe(53);
    expect(transposeEventNote(48, 100, 10, "Main A", rule, makeActiveChord(7, "Maj"), false)?.note).toBe(43);

    // Note limit folds notes above 55 down an octave
    const lowLimitRule = createDefaultCasmRule(12, "Chord 2", {
      middle: {
        ntr: "root-trans",
        ntt_bass: false,
        ntt_rule: "bypass",
        high_key: 11,
        note_low_limit: 48,
        note_high_limit: 60,
        retrigger_rule: "pitch-shift",
      },
    });
    expect(transposeEventNote(64, 90, 12, "Main A", lowLimitRule, makeActiveChord(0, "Maj"), false)?.note).toBe(52);
  });

  it("enforces note_play_mask and 36-bit chord_play_mask (including bits >= 32)", () => {
    // Enable only C root (bit 0) and only sus4 (bit 32)
    const sus4Bit = Number(1n << 32n);
    const rule = createDefaultCasmRule(13, "Pad", {
      note_play_mask: 1 << 0,
      chord_play_mask: sus4Bit,
    });
    expect(transposeEventNote(60, 80, 13, "Main A", rule, makeActiveChord(0, "sus4"), false)).not.toBeNull();
    expect(transposeEventNote(60, 80, 13, "Main A", rule, makeActiveChord(0, "Maj"), false)).toBeNull();
    expect(transposeEventNote(60, 80, 13, "Main A", rule, makeActiveChord(2, "sus4"), false)).toBeNull();

    // Sanity check full masks don't drop sus4/1+2+5
    const fullRule = createDefaultCasmRule(13, "Pad", {
      note_play_mask: FULL_NOTE_PLAY_MASK,
      chord_play_mask: FULL_CHORD_PLAY_MASK,
    });
    expect(transposeEventNote(60, 80, 13, "Main A", fullRule, makeActiveChord(11, "1+2+5"), false)).not.toBeNull();
  });

  it("applies CnttOverride via resolveEffectiveRule", () => {
    const style = {
      name: "Override Test",
      tempo_bpm: 100,
      time_sig_num: 4,
      time_sig_denom: 4,
      key_sig_sf: 0,
      key_sig_mi: 0,
      ppq: 1920,
      format_version: "SFF2",
      channels: [],
      sections: [],
      casm_segments: [
        {
          sections: ["Main A"],
          rules: [createDefaultCasmRule(12, "Chord 2")],
          cntt_overrides: [
            { source_channel: 12, ntt_bass: true, ntt_rule: "dorian-5th" },
          ],
        },
      ],
      ots_presets: [],
      mdb_records: [],
      prologue_sysex: [],
      sint_sysex: [],
      extra_prologue_events: [],
    } satisfies StyleDocument;

    const effective = resolveEffectiveRule(style, "Main A", 12);
    expect(effective?.middle.ntt_bass).toBe(true);
    expect(effective?.middle.ntt_rule).toBe("dorian-5th");
  });
});
