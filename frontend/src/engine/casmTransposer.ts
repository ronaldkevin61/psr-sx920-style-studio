/**
 * Clean-room MIT Yamaha SFF2 / SFF GE CASM chord transposition and left-hand
 * chord recognition engine.
 *
 * Supports:
 * - All 35 Yamaha SFF chord types (`Maj` .. `1+2+5`, `cancel` index 34)
 * - 3 chord recognition modes: `single_finger`, `fingered`, `fingered_on_bass`
 * - NTR modes: `root-trans`, `root-fixed`, `guitar` (`all-purpose`, `stroke`, `arpeggio`)
 * - All 11 standard NTT rules (`bypass`, `melody`, `chord`, `melodic-minor`,
 *   `melodic-minor-5th`, `harmonic-minor`, `harmonic-minor-5th`,
 *   `natural-minor`, `natural-minor-5th`, `dorian`, `dorian-5th`)
 * - `note_play_mask` & `chord_play_mask` mute masks
 * - `high_key` octave folding
 * - `note_low_limit` / `note_high_limit` folding & clamping
 * - Slash-chord bass handling (`ntt_bass`)
 * - `CnttOverride` resolution
 */

import {
  CHORD_TYPES,
  CHORD_TYPE_TO_INDEX,
  NOTE_NAMES,
  isChordTypeEnabled,
  isNoteEnabled,
  type ActiveChord,
  type CASMRule,
  type ChordRecognitionMode,
  type ChordType,
  type Ctb2Zone,
  type StyleDocument,
} from "./types.ts";

// ---------------------------------------------------------------------------
// All 35 Yamaha chord type pitch-class intervals & display suffixes
// ---------------------------------------------------------------------------

/** Pitch-class interval sets (relative to root=0) indexed 0..34 matching `CHORD_TYPES`. */
export const CHORD_INTERVALS: readonly (readonly number[])[] = [
  [0, 4, 7], // 0: Maj
  [0, 4, 7, 9], // 1: Maj6
  [0, 4, 7, 11], // 2: Maj7
  [0, 4, 6, 7, 11], // 3: Maj7#11
  [0, 2, 4, 7], // 4: Maj(9)
  [0, 2, 4, 7, 11], // 5: Maj7(9)
  [0, 2, 4, 7, 9], // 6: Maj6(9)
  [0, 4, 8], // 7: aug
  [0, 3, 7], // 8: min
  [0, 3, 7, 9], // 9: min6
  [0, 3, 7, 10], // 10: min7
  [0, 3, 6, 10], // 11: m7b5
  [0, 2, 3, 7], // 12: min(9)
  [0, 2, 3, 7, 10], // 13: min7(9)
  [0, 3, 5, 7, 10], // 14: min7(11)
  [0, 3, 7, 11], // 15: minMaj7
  [0, 2, 3, 7, 11], // 16: minMaj7(9)
  [0, 3, 6], // 17: dim
  [0, 3, 6, 9], // 18: dim7
  [0, 4, 7, 10], // 19: 7th
  [0, 5, 7, 10], // 20: 7sus4
  [0, 4, 6, 10], // 21: 7b5
  [0, 2, 4, 7, 10], // 22: 7(9)
  [0, 4, 6, 7, 10], // 23: 7#11
  [0, 4, 7, 9, 10], // 24: 7(13)
  [0, 1, 4, 7, 10], // 25: 7(b9)
  [0, 4, 7, 8, 10], // 26: 7(b13)
  [0, 3, 4, 7, 10], // 27: 7(#9)
  [0, 4, 8, 11], // 28: Maj7aug
  [0, 4, 8, 10], // 29: 7aug
  [0], // 30: 1+8
  [0, 7], // 31: 1+5
  [0, 5, 7], // 32: sus4
  [0, 2, 7], // 33: 1+2+5
  [], // 34: cancel
];

export const CHORD_DISPLAY_SUFFIX: readonly string[] = [
  "", // Maj
  "6", // Maj6
  "maj7", // Maj7
  "maj7#11", // Maj7#11
  "add9", // Maj(9)
  "maj9", // Maj7(9)
  "6(9)", // Maj6(9)
  "aug", // aug
  "m", // min
  "m6", // min6
  "m7", // min7
  "m7b5", // m7b5
  "m(add9)", // min(9)
  "m9", // min7(9)
  "m11", // min7(11)
  "mMaj7", // minMaj7
  "mMaj9", // minMaj7(9)
  "dim", // dim
  "dim7", // dim7
  "7", // 7th
  "7sus4", // 7sus4
  "7b5", // 7b5
  "9", // 7(9)
  "7#11", // 7#11
  "13", // 7(13)
  "7b9", // 7(b9)
  "7b13", // 7(b13)
  "7#9", // 7(#9)
  "maj7aug", // Maj7aug
  "7aug", // 7aug
  "(1+8)", // 1+8
  "5", // 1+5
  "sus4", // sus4
  "sus2", // 1+2+5
  "N.C.", // cancel
];

const BLACK_KEY_PCS = new Set([1, 3, 6, 8, 10]);

// Standard triad/7th preference tie-breaker for ambiguous voicings.
const CHORD_SIMPLICITY_ORDER = new Map<number, number>([
  [0, 10], // Maj
  [8, 10], // min
  [19, 9], // 7th
  [2, 9], // Maj7
  [10, 9], // min7
  [32, 8], // sus4
  [17, 8], // dim
  [7, 8], // aug
  [1, 7], // Maj6
  [9, 7], // min6
  [11, 7], // m7b5
  [18, 7], // dim7
  [20, 7], // 7sus4
  [15, 7], // minMaj7
  [33, 6], // 1+2+5
  [31, 6], // 1+5
  [30, 5], // 1+8
]);

export function mod12(n: number): number {
  return ((n % 12) + 12) % 12;
}

export function formatChordName(
  root: number,
  typeIndex: number,
  bass?: number
): string {
  const safeIdx = Math.max(0, Math.min(34, typeIndex));
  if (safeIdx === 34) return "N.C.";
  const r = mod12(root);
  const b = bass === undefined ? r : mod12(bass);
  const base = `${NOTE_NAMES[r]}${CHORD_DISPLAY_SUFFIX[safeIdx]}`;
  return b !== r ? `${base}/${NOTE_NAMES[b]}` : base;
}

export function makeActiveChord(
  root: number,
  type: ChordType | number,
  bass?: number
): ActiveChord {
  const typeIndex = typeof type === "number" ? type : CHORD_TYPE_TO_INDEX[type];
  const safeIdx = Math.max(0, Math.min(34, typeIndex));
  const r = mod12(root);
  const b = bass === undefined ? r : mod12(bass);
  return {
    root: r,
    typeIndex: safeIdx,
    typeName: CHORD_TYPES[safeIdx],
    bass: b,
    name: formatChordName(r, safeIdx, b),
  };
}

export const DEFAULT_C_MAJOR_CHORD: ActiveChord = makeActiveChord(0, "Maj", 0);

// ---------------------------------------------------------------------------
// Left-hand chord recognizer (single_finger / fingered / fingered_on_bass)
// ---------------------------------------------------------------------------

function matchFingeredVoicing(
  pcs: number[],
  lowestPc: number,
  mode: "fingered" | "fingered_on_bass"
): ActiveChord {
  const pcSet = new Set(pcs);

  if (pcs.length === 1) {
    return makeActiveChord(lowestPc, "1+8", lowestPc);
  }

  if (pcs.length === 2) {
    const a = pcs[0];
    const b = pcs[1];
    const interval = mod12(b - a);
    // Check common intervals from lowest note first
    const fromLow = mod12((a === lowestPc ? b : a) - lowestPc);
    if (fromLow === 7) {
      return makeActiveChord(lowestPc, "1+5", lowestPc);
    }
    if (fromLow === 5) {
      const root = mod12(lowestPc + 5);
      return makeActiveChord(
        root,
        "1+5",
        mode === "fingered_on_bass" ? lowestPc : root
      );
    }
    if (fromLow === 4) {
      return makeActiveChord(lowestPc, "Maj", lowestPc);
    }
    if (fromLow === 8) {
      const root = mod12(lowestPc + 8);
      return makeActiveChord(
        root,
        "Maj",
        mode === "fingered_on_bass" ? lowestPc : root
      );
    }
    if (fromLow === 3) {
      return makeActiveChord(lowestPc, "min", lowestPc);
    }
    if (fromLow === 9) {
      const root = mod12(lowestPc + 9);
      return makeActiveChord(
        root,
        "min",
        mode === "fingered_on_bass" ? lowestPc : root
      );
    }
    if (interval === 7) {
      return makeActiveChord(a, "1+5", mode === "fingered_on_bass" ? lowestPc : a);
    }
    return makeActiveChord(lowestPc, "1+8", lowestPc);
  }

  let bestRoot = lowestPc;
  let bestType = 0;
  let bestScore = -Infinity;

  for (let root = 0; root < 12; root++) {
    for (let typeIdx = 0; typeIdx < 34; typeIdx++) {
      const template = CHORD_INTERVALS[typeIdx];
      // Avoid degenerate 1/2-note templates outscoring full 3+ note chords
      if (template.length < 3) continue;

      let matched = 0;
      let missing = 0;
      for (const iv of template) {
        const pc = mod12(root + iv);
        if (pcSet.has(pc)) {
          matched += 1;
        } else {
          // Omitting the perfect 5th is common in keyboard voicings.
          missing += iv === 7 ? 0.5 : 1;
        }
      }
      const extra = pcs.length - matched;
      let score = matched * 10 - extra * 12 - missing * 8;
      if (extra === 0 && missing === 0) {
        score += 20; // exact pitch-class match bonus
      }
      if (root === lowestPc) {
        score += 2.5;
      }
      score += (CHORD_SIMPLICITY_ORDER.get(typeIdx) ?? 0) * 0.1;

      if (score > bestScore) {
        bestScore = score;
        bestRoot = root;
        bestType = typeIdx;
      }
    }
  }

  const bass = mode === "fingered_on_bass" ? lowestPc : bestRoot;
  return makeActiveChord(bestRoot, bestType, bass);
}

/**
 * Recognize a chord from held left-hand MIDI note numbers.
 * Returns `null` if `midiNotes` is empty.
 */
export function recognizeChord(
  midiNotes: number[],
  mode: ChordRecognitionMode = "fingered_on_bass"
): ActiveChord | null {
  if (!midiNotes || midiNotes.length === 0) return null;

  const sorted = Array.from(
    new Set(midiNotes.map((n) => Math.max(0, Math.min(127, Math.round(n)))))
  ).sort((a, b) => a - b);

  if (sorted.length === 0) return null;

  const lowestNote = sorted[0];
  const lowestPc = mod12(lowestNote);
  const highestNote = sorted[sorted.length - 1];
  const topPc = mod12(highestNote);
  const pcs = Array.from(new Set(sorted.map((n) => mod12(n)))).sort(
    (a, b) => a - b
  );

  if (mode === "single_finger") {
    if (sorted.length === 1) {
      return makeActiveChord(lowestPc, "Maj", lowestPc);
    }
    const span = highestNote - lowestNote;
    if (sorted.length === 2 && span <= 3) {
      const hasBlack = BLACK_KEY_PCS.has(lowestPc);
      return makeActiveChord(topPc, hasBlack ? "min" : "7th", topPc);
    }
    if (sorted.length === 3 && span <= 3) {
      const lowerPcs = sorted.slice(0, 2).map((n) => mod12(n));
      const hasBlack = lowerPcs.some((pc) => BLACK_KEY_PCS.has(pc));
      const hasWhite = lowerPcs.some((pc) => !BLACK_KEY_PCS.has(pc));
      if (hasBlack && hasWhite) {
        return makeActiveChord(topPc, "min7", topPc);
      }
    }
    // Wide intervals or 4+ notes fall back naturally to fingered recognition.
    return matchFingeredVoicing(pcs, lowestPc, "fingered");
  }

  return matchFingeredVoicing(pcs, lowestPc, mode);
}

// ---------------------------------------------------------------------------
// Chord quality helpers & NTT interval tables
// ---------------------------------------------------------------------------

function hasInterval(typeIndex: number, iv: number): boolean {
  return CHORD_INTERVALS[typeIndex]?.includes(iv) ?? false;
}

function nearestInSet(value: number, candidates: readonly number[]): number {
  let best = candidates[0];
  let bestDist = Infinity;
  for (const c of candidates) {
    const dist = Math.abs(c - value);
    // Prefer lower note on exact ties for stable voice leading.
    if (dist < bestDist || (dist === bestDist && c < best)) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

function targetFifth(typeIndex: number): number {
  if (hasInterval(typeIndex, 6) && !hasInterval(typeIndex, 7)) return 6;
  if (hasInterval(typeIndex, 8) && !hasInterval(typeIndex, 7)) return 8;
  return 7;
}

function targetThird(typeIndex: number): number {
  if (hasInterval(typeIndex, 3)) return 3;
  if (hasInterval(typeIndex, 4)) return 4;
  if (hasInterval(typeIndex, 5) && !hasInterval(typeIndex, 4) && !hasInterval(typeIndex, 3)) {
    return 5;
  }
  if (hasInterval(typeIndex, 2) && !hasInterval(typeIndex, 4) && !hasInterval(typeIndex, 3)) {
    return 2;
  }
  return 0; // 1+5 or 1+8
}

function targetSeventh(typeIndex: number): number | null {
  if (hasInterval(typeIndex, 11)) return 11;
  if (hasInterval(typeIndex, 10)) return 10;
  if (hasInterval(typeIndex, 9)) return 9;
  return null;
}

function isMinorQuality(typeIndex: number): boolean {
  return hasInterval(typeIndex, 3) && !hasInterval(typeIndex, 4);
}

const SCALE_MELODIC_MINOR = [0, 2, 3, 5, 7, 9, 11] as const;
const SCALE_HARMONIC_MINOR = [0, 2, 3, 5, 7, 8, 11] as const;
const SCALE_NATURAL_MINOR = [0, 2, 3, 5, 7, 8, 10] as const;
const SCALE_DORIAN = [0, 2, 3, 5, 7, 9, 10] as const;

/**
 * Compute target pitch-class offset (0..11 relative to chord root) for a source
 * pitch-class interval `srcRel` using the specified Yamaha standard NTT rule.
 */
function applyStandardNtt(
  srcRel: number,
  targetTypeIndex: number,
  rule: string
): number {
  if (rule === "bypass") return srcRel;

  const chordTones = CHORD_INTERVALS[targetTypeIndex];
  if (!chordTones || chordTones.length === 0) return srcRel;

  const third = targetThird(targetTypeIndex);
  const fifth = targetFifth(targetTypeIndex);
  const seventh = targetSeventh(targetTypeIndex);
  const minor = isMinorQuality(targetTypeIndex);

  if (rule === "chord") {
    // Snap every source interval strictly to the closest target chord tone.
    if (srcRel === 0) return 0;
    if (srcRel === 4 || srcRel === 3) return third;
    if (srcRel === 7) return fifth;
    if (srcRel === 11 || srcRel === 10) {
      if (seventh !== null) return seventh;
      return nearestInSet(srcRel, chordTones);
    }
    return nearestInSet(srcRel, chordTones);
  }

  if (rule === "melody") {
    switch (srcRel) {
      case 0:
        return 0;
      case 3:
      case 4:
        if (hasInterval(targetTypeIndex, 4)) return 4;
        if (hasInterval(targetTypeIndex, 3)) return 3;
        return srcRel === 4 ? third : nearestInSet(srcRel, chordTones);
      case 7:
        return fifth;
      case 9:
        if (hasInterval(targetTypeIndex, 8)) return 8;
        return 9;
      case 10:
      case 11:
        if (seventh !== null) return seventh;
        return srcRel === 11 && minor ? 10 : srcRel;
      case 2:
        return hasInterval(targetTypeIndex, 1) ? 1 : 2;
      case 5:
        return hasInterval(targetTypeIndex, 6) && !hasInterval(targetTypeIndex, 5)
          ? 6
          : 5;
      case 6:
        return hasInterval(targetTypeIndex, 6) ? 6 : 5;
      case 8:
        return hasInterval(targetTypeIndex, 8) ? 8 : minor ? 8 : 9;
      default:
        return srcRel;
    }
  }

  // Modal / minor NTT rules and their `-5th` variants.
  const isFifthVariant = rule.endsWith("-5th");
  const baseRule = isFifthVariant ? rule.slice(0, -4) : rule;

  let scale: readonly number[];
  switch (baseRule) {
    case "melodic-minor":
      scale = SCALE_MELODIC_MINOR;
      break;
    case "harmonic-minor":
      scale = SCALE_HARMONIC_MINOR;
      break;
    case "natural-minor":
      scale = SCALE_NATURAL_MINOR;
      break;
    case "dorian":
      scale = SCALE_DORIAN;
      break;
    default:
      return srcRel;
  }

  if (srcRel === 0) return 0;

  if (srcRel === 7) {
    if (isFifthVariant) return fifth;
    return fifth === 6 ? 6 : 7;
  }

  if (minor) {
    if (srcRel === 4) return 3;
    if (srcRel === 3) return 3;
    if (srcRel === 6 && isFifthVariant) return fifth;
    if (srcRel === 8 || srcRel === 9) {
      return scale[5]; // 6th degree: 9 (melodic/dorian) or 8 (harmonic/natural)
    }
    if (srcRel === 10 || srcRel === 11) {
      if (seventh !== null) return seventh;
      return scale[6]; // 7th degree: 11 (melodic/harmonic) or 10 (natural/dorian)
    }
    return nearestInSet(srcRel, scale);
  }

  // Non-minor target chord: preserve chord tones, adapt 6th/7th only if altered.
  if (srcRel === 4 || srcRel === 3) return third;
  if (srcRel === 11 || srcRel === 10) {
    return seventh !== null ? seventh : srcRel;
  }
  if (isFifthVariant && (srcRel === 6 || srcRel === 8)) return fifth;
  return nearestInSet(srcRel, chordTones.length >= 3 ? chordTones : scale);
}

// ---------------------------------------------------------------------------
// SFF GE Guitar voicing generator (standard tuning E2-A2-D3-G3-B3-E4)
// ---------------------------------------------------------------------------

const GUITAR_OPEN_STRINGS = [40, 45, 50, 55, 59, 64] as const;

function buildGuitarVoicing(
  root: number,
  typeIndex: number,
  bass: number,
  style: string
): number[] {
  const intervals = CHORD_INTERVALS[typeIndex];
  const chordPcs = new Set(intervals.map((iv) => mod12(root + iv)));
  if (chordPcs.size === 0) return [...GUITAR_OPEN_STRINGS];

  // Choose preferred lowest bass pitch class (slash bass takes precedence).
  const targetBassPc = mod12(bass);
  const rootFretE = mod12(targetBassPc - 4); // open E2 = 40 (pc 4)
  const rootFretA = mod12(targetBassPc - 9); // open A2 = 45 (pc 9)

  // Favor lower fret positions (0..5) for natural acoustic/electric voicings.
  const baseFret =
    style === "stroke"
      ? Math.min(rootFretE, rootFretA) <= 5
        ? Math.min(rootFretE, rootFretA)
        : Math.min(rootFretE, 7)
      : Math.min(rootFretE, rootFretA, 5);

  const minFret = baseFret <= 1 ? 0 : Math.max(0, baseFret - 1);
  const maxFret = Math.min(12, baseFret + 4);

  const voicing: number[] = [];
  for (let s = 0; s < GUITAR_OPEN_STRINGS.length; s++) {
    const openNote = GUITAR_OPEN_STRINGS[s];
    const desiredPc = s === 0 ? targetBassPc : null;
    let bestNote: number = openNote;
    let bestDist = Infinity;

    for (let fret = minFret; fret <= maxFret; fret++) {
      const midi = openNote + fret;
      const pc = mod12(midi);
      const matches = desiredPc !== null ? pc === desiredPc : chordPcs.has(pc);
      if (!matches) continue;
      // Arpeggio prefers compact middle-fret clustering; stroke prefers open strings.
      const center = style === "arpeggio" ? openNote + baseFret + 1 : openNote + baseFret;
      const dist = Math.abs(midi - center);
      if (dist < bestDist) {
        bestDist = dist;
        bestNote = midi;
      }
    }

    if (bestDist === Infinity) {
      // Fallback: nearest chord tone on this string in frets 0..12
      for (let fret = 0; fret <= 12; fret++) {
        const midi = openNote + fret;
        if (chordPcs.has(mod12(midi))) {
          bestNote = midi;
          break;
        }
      }
    }
    voicing.push(bestNote);
  }
  return voicing;
}

function applyGuitarNtr(
  note: number,
  srcRoot: number,
  srcTypeIndex: number,
  targetChord: ActiveChord,
  zone: Ctb2Zone
): number {
  const srcVoicing = buildGuitarVoicing(
    srcRoot,
    srcTypeIndex,
    srcRoot,
    zone.ntt_rule
  );
  const dstVoicing = buildGuitarVoicing(
    targetChord.root,
    targetChord.typeIndex,
    zone.ntt_bass ? targetChord.bass : targetChord.root,
    zone.ntt_rule
  );

  // Find which string index (0..5) the source note corresponds to.
  let bestString = 0;
  let bestDist = Infinity;
  for (let s = 0; s < srcVoicing.length; s++) {
    const d = Math.abs(note - srcVoicing[s]);
    if (d < bestDist) {
      bestDist = d;
      bestString = s;
    }
  }

  let mapped = dstVoicing[bestString];

  if (zone.ntt_rule === "arpeggio") {
    // Keep arpeggio octave contour close to source note for smooth voice leading.
    while (mapped - note > 6 && mapped - 12 >= 0) mapped -= 12;
    while (note - mapped > 6 && mapped + 12 <= 127) mapped += 12;
  } else if (zone.ntt_rule === "all-purpose") {
    const octaveShift = Math.round((note - srcVoicing[bestString]) / 12) * 12;
    mapped += octaveShift;
  } else if (zone.ntt_rule === "stroke") {
    // Preserve compact strummed chord position; fold high_key down if exceeded.
    if (mod12(targetChord.root) > zone.high_key && mapped - 12 >= 0) {
      mapped -= 12;
    }
  }

  return mapped;
}

// ---------------------------------------------------------------------------
// Rule resolution (incl. CnttOverride)
// ---------------------------------------------------------------------------

/**
 * Look up the active `CASMRule` for `(sectionName, channel)` and apply any
 * matching `CnttOverride` from the same `CSEG`.
 */
export function resolveEffectiveRule(
  style: StyleDocument,
  sectionName: string,
  channel: number
): CASMRule | undefined {
  for (const seg of style.casm_segments) {
    if (!seg.sections.includes(sectionName)) continue;
    const rule = seg.rules.find((r) => r.source_channel === channel);
    if (!rule) continue;
    const override = seg.cntt_overrides.find(
      (c) => c.source_channel === channel
    );
    if (!override) return rule;
    const applyOverride = (z: Ctb2Zone): Ctb2Zone =>
      z.ntr === "guitar"
        ? z
        : { ...z, ntt_bass: override.ntt_bass, ntt_rule: override.ntt_rule };
    return {
      ...rule,
      low: applyOverride(rule.low),
      middle: applyOverride(rule.middle),
      high: applyOverride(rule.high),
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API: transposeEventNote
// ---------------------------------------------------------------------------

function selectZone(rule: CASMRule, note: number): Ctb2Zone {
  if (note < rule.lowest_note_of_middle) return rule.low;
  if (note > rule.highest_note_of_middle) return rule.high;
  return rule.middle;
}

function applyHighKeyFold(
  rawDelta: number,
  effectiveRoot: number,
  highKey: number
): number {
  const rootPc = mod12(effectiveRoot);
  if (rootPc > highKey) {
    return rawDelta - 12;
  }
  return rawDelta;
}

function foldToLimits(note: number, lowLim: number, highLim: number): number {
  let out = Math.round(note);
  const lo = Math.max(0, Math.min(127, lowLim));
  const hi = Math.max(lo, Math.min(127, highLim));
  while (out < lo && out + 12 <= 127) {
    out += 12;
  }
  while (out > hi && out - 12 >= 0) {
    out -= 12;
  }
  if (out < lo) out = lo;
  if (out > hi) out = hi;
  return out;
}

/**
 * Transpose a single MIDI note according to Yamaha SFF2 / SFF GE CASM rules.
 *
 * Returns `null` when muted by `note_play_mask`, `chord_play_mask`, or `cancel` chord.
 * Drum notes (`isDrum === true`) are always returned unmodified.
 */
export function transposeEventNote(
  note: number,
  velocity: number,
  channel: number,
  _sectionName: string,
  rule: CASMRule | undefined,
  targetChord: ActiveChord,
  isDrum: boolean
): { note: number; velocity: number } | null {
  if (isDrum) {
    return { note, velocity };
  }
  if (!rule) {
    return { note, velocity };
  }

  // Silence non-drum tracks on N.C. / cancel chord.
  if (targetChord.typeIndex === 34) {
    return null;
  }

  // Enforce CASM chord_play_mask (36-bit) & note_play_mask (12-bit).
  if (!isChordTypeEnabled(rule.chord_play_mask, targetChord.typeIndex)) {
    return null;
  }
  if (!isNoteEnabled(rule.note_play_mask, targetChord.root)) {
    return null;
  }

  const zone = selectZone(rule, note);
  const srcRoot = mod12(rule.source_chord_key);
  const srcRel = mod12(note - srcRoot);
  const isSlash = targetChord.bass !== targetChord.root;

  let outNote = note;

  if (zone.ntr === "guitar") {
    outNote = applyGuitarNtr(
      note,
      srcRoot,
      rule.source_chord_type,
      targetChord,
      zone
    );
  } else if (zone.ntr === "root-fixed") {
    if (zone.ntt_rule === "bypass") {
      if (zone.ntt_bass && isSlash && srcRel === 0) {
        outNote = note + applyHighKeyFold(mod12(targetChord.bass - srcRoot), targetChord.bass, zone.high_key);
      } else {
        outNote = note;
      }
    } else {
      const targetRel = applyStandardNtt(
        srcRel,
        targetChord.typeIndex,
        zone.ntt_rule
      );
      outNote = note - srcRel + targetRel;
    }
  } else {
    // root-trans
    if (zone.ntt_bass && isSlash && srcRel === 0) {
      const delta = applyHighKeyFold(
        mod12(targetChord.bass - srcRoot),
        targetChord.bass,
        zone.high_key
      );
      outNote = note + delta;
    } else {
      const targetRel =
        zone.ntt_rule === "bypass"
          ? srcRel
          : applyStandardNtt(srcRel, targetChord.typeIndex, zone.ntt_rule);
      const rootDelta = applyHighKeyFold(
        mod12(targetChord.root - srcRoot),
        targetChord.root,
        zone.high_key
      );
      outNote = note - srcRel + targetRel + rootDelta;
    }
  }

  const finalNote = foldToLimits(outNote, zone.note_low_limit, zone.note_high_limit);
  return {
    note: finalNote,
    velocity: Math.max(0, Math.min(127, Math.round(velocity))),
  };
}
