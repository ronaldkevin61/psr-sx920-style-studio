/**
 * Shared types, pure SFF2 <-> Wizard state converters, quantization/chord helpers,
 * and catalog-backed smart presets for the 6-phase PSR-SX920 Style Creation Wizard.
 */

import {
  CANONICAL_CHANNEL_NAMES,
  CANONICAL_MUSICAL_SECTIONS,
  CHORD_TYPES,
  DEFAULT_PPQ,
  DEFAULT_TRAILING_BYTES_HEX,
  FULL_CHORD_PLAY_MASK,
  FULL_NOTE_PLAY_MASK,
  NOTE_NAMES,
  STYLE_CHANNELS,
  XG_SYSTEM_ON_SYSEX_HEX,
  bytesToHex,
  createDefaultCasmRule,
  ticksPerBar,
  type CASMRule,
  type ChannelSetup,
  type ChordType,
  type OTSPart,
  type OTSPartName,
  type OTSPreset,
  type RetriggerRule,
  type StyleDocument,
  type StyleEvent,
  type StyleSection,
  type ValidationReport,
} from "../../engine/types";
import { CHORD_INTERVALS, mod12 } from "../../engine/casmTransposer";
import {
  findDrumKit,
  getEffects,
  getMegaVoiceMap,
  searchDrumKits,
  searchVoices,
} from "../../data/midiCatalog";
import { INDIAN_KIT_NOTE_MAP } from "../../engine/indianPercSynth";

export interface WizardNote {
  start_tick: number;
  end_tick: number;
  pitch: number;
  velocity: number;
  bar?: number;
  channel?: number;
}

export interface ChordBarEntry {
  bar: number;
  start_sec?: number;
  end_sec?: number;
  root: number;
  root_name: string;
  chord_type: ChordType | string;
  chord_type_id: number;
  label: string;
  confidence?: number;
  bass_note?: number;
}

export interface WaveformPeaks {
  mins: number[];
  maxs: number[];
  duration_sec: number;
  sample_rate?: number;
  channels?: number;
  buckets?: number;
  num_frames?: number;
}

export interface StemMetadata {
  name: string;
  rms_db: number;
  pan_est?: number;
  url?: string;
  path?: string;
  duration_sec?: number;
}

export interface SectionMapping {
  name: string;
  start_bar: number;
  bars: number;
  energy_label: string;
  confidence: number;
}

export interface EffectSpec {
  name: string;
  msb: number;
  lsb: number;
  return?: number;
  connection?: number;
}

export interface EffectsConfig {
  reverb: EffectSpec;
  chorus: EffectSpec;
  variation: EffectSpec;
  dsp?: EffectSpec | null;
}

export interface Phase1State {
  bpm: number;
  time_sig_num: number;
  time_sig_denom: number;
  beat1_offset_sec: number;
  total_bars: number;
  duration_sec: number;
  key_sig_sf: number;
  key_sig_mi: number;
  key_label: string;
  chords_per_bar: ChordBarEntry[];
  waveform_peaks: WaveformPeaks;
  beat_times_sec: number[];
  bar_boundaries_sec: number[];
  energy_per_bar: number[];
  engine_used?: string;
}

export interface Phase2State {
  mode: "fast" | "demucs";
  indian_percussion_mode: boolean;
  stems: Record<string, StemMetadata>;
  indian_perc_events: Array<Record<string, unknown>>;
  vocals_removed: boolean;
  engine_used: string;
}

export interface Phase3State {
  sections: SectionMapping[];
  genre: string;
  advisor_source: string;
}

export interface Phase4State {
  quantize_grid: string;
  quantize_strength: number;
  swing: number;
  ref_chord_root: number;
  ref_chord_type: string;
  /** sectionName -> channelStr("8".."15") -> WizardNote[] */
  section_notes: Record<string, Record<string, WizardNote[]>>;
  /** sectionName -> barIndexStr -> { root, chord_type } */
  chord_overrides: Record<string, Record<string, { root: number; chord_type: string }>>;
  use_onnx?: boolean;
  engine_used?: string;
  mix_estimates?: Record<string, { pan?: number; volume?: number; reverb?: number; rms_db?: number }>;
}

export interface Phase5State {
  genre: string;
  channels: ChannelSetup[];
  casm_rules: CASMRule[];
  ots_presets: OTSPreset[];
  effects: EffectsConfig;
  style_dynamics: number;
  advisor_source?: string;
}

export interface Phase6State {
  validation_report: ValidationReport | null;
  compiled_at: string | null;
  sty_filename?: string | null;
  mid_filename?: string | null;
  sxproj_filename?: string | null;
  sty_size_bytes?: number | null;
  mid_size_bytes?: number | null;
  downloads?: {
    sty?: string;
    mid?: string;
    sxproj?: string;
  } | null;
}

export interface WizardProject {
  id: string;
  name: string;
  source_type: "none" | "audio" | "youtube" | "url" | "mic" | "midi" | "sty";
  source_filename?: string | null;
  current_phase: number;
  approved_phases: Record<string, boolean>;
  phase1: Phase1State;
  phase2: Phase2State;
  phase3: Phase3State;
  phase4: Phase4State;
  phase5: Phase5State;
  phase6: Phase6State;
}

export const ALL_STEM_NAMES = [
  "kick",
  "snare",
  "hihat",
  "toms",
  "cymbals_perc",
  "bass",
  "guitar",
  "piano",
  "other",
  "vocals",
] as const;

export const STEM_DISPLAY_META: Record<
  string,
  { label: string; group: string; chHint: string; color: string }
> = {
  kick: { label: "Kick", group: "Drums", chHint: "Ch 9", color: "#f59e0b" },
  snare: { label: "Snare", group: "Drums", chHint: "Ch 9", color: "#f59e0b" },
  hihat: { label: "Hi-Hat", group: "Drums", chHint: "Ch 9", color: "#f59e0b" },
  toms: { label: "Toms", group: "Drums", chHint: "Ch 10", color: "#f59e0b" },
  cymbals_perc: { label: "Cymbals / Indian Perc", group: "Perc", chHint: "Ch 10", color: "#fb923c" },
  bass: { label: "Bass", group: "Harmonic", chHint: "Ch 11", color: "#38bdf8" },
  guitar: { label: "Guitar", group: "Harmonic", chHint: "Ch 12", color: "#22c55e" },
  piano: { label: "Piano / Keys", group: "Harmonic", chHint: "Ch 13", color: "#38bdf8" },
  other: { label: "Pad / Strings / Other", group: "Texture", chHint: "Ch 14", color: "#22c55e" },
  vocals: { label: "Vocals (Check / Muted)", group: "Excluded", chHint: "Muted", color: "#f43f5e" },
};

export const KEY_OPTIONS: Array<{ label: string; sf: number; mi: number }> = [
  { label: "C Major", sf: 0, mi: 0 },
  { label: "G Major", sf: 1, mi: 0 },
  { label: "D Major", sf: 2, mi: 0 },
  { label: "A Major", sf: 3, mi: 0 },
  { label: "E Major", sf: 4, mi: 0 },
  { label: "B Major", sf: 5, mi: 0 },
  { label: "F Major", sf: -1, mi: 0 },
  { label: "Bb Major", sf: -2, mi: 0 },
  { label: "Eb Major", sf: -3, mi: 0 },
  { label: "Ab Major", sf: -4, mi: 0 },
  { label: "Db Major", sf: -5, mi: 0 },
  { label: "Gb Major", sf: -6, mi: 0 },
  { label: "A Minor", sf: 0, mi: 1 },
  { label: "E Minor", sf: 1, mi: 1 },
  { label: "B Minor", sf: 2, mi: 1 },
  { label: "F# Minor", sf: 3, mi: 1 },
  { label: "C# Minor", sf: 4, mi: 1 },
  { label: "D Minor", sf: -1, mi: 1 },
  { label: "G Minor", sf: -2, mi: 1 },
  { label: "C Minor", sf: -3, mi: 1 },
  { label: "F Minor", sf: -4, mi: 1 },
  { label: "Bb Minor", sf: -5, mi: 1 },
  { label: "Eb Minor", sf: -6, mi: 1 },
];

export const GENRE_PRESETS = [
  { id: "worship_ballad", label: "Worship Ballad" },
  { id: "indian_devotional", label: "Indian Devotional" },
  { id: "pop_rock", label: "Pop / Rock" },
  { id: "acoustic_folk", label: "Acoustic Folk" },
  { id: "jazz_swing", label: "Jazz Swing" },
  { id: "edm_synth", label: "EDM / Synth" },
] as const;

export const QUANTIZE_GRIDS: Array<{ value: string; label: string; divisor: number; triplet?: boolean }> = [
  { value: "1/8", label: "1/8", divisor: 2 },
  { value: "1/16", label: "1/16", divisor: 4 },
  { value: "1/32", label: "1/32", divisor: 8 },
  { value: "1/8T", label: "1/8T", divisor: 3, triplet: true },
  { value: "1/16T", label: "1/16T", divisor: 6, triplet: true },
];

export function midiNoteToLabel(note: number): string {
  const n = Math.max(0, Math.min(127, Math.round(note)));
  const octave = Math.floor(n / 12) - 2; // Yamaha C3 = 60 convention
  return `${NOTE_NAMES[n % 12]}${octave}`;
}

export function sectionDisplayName(name: string): string {
  if (name === "Fill In BA") return "Fill In BA [Break]";
  return name;
}

export function shortSectionLabel(name: string): string {
  switch (name) {
    case "Intro A": return "Int A";
    case "Intro B": return "Int B";
    case "Intro C": return "Int C";
    case "Main A": return "Main A";
    case "Main B": return "Main B";
    case "Main C": return "Main C";
    case "Main D": return "Main D";
    case "Fill In AA": return "Fill A";
    case "Fill In BB": return "Fill B";
    case "Fill In CC": return "Fill C";
    case "Fill In DD": return "Fill D";
    case "Fill In BA": return "Break";
    case "Ending A": return "End A";
    case "Ending B": return "End B";
    case "Ending C": return "End C";
    default: return name;
  }
}

export function keySigToLabel(sf: number, mi: number): string {
  const found = KEY_OPTIONS.find((k) => k.sf === sf && k.mi === mi);
  return found ? found.label : mi === 1 ? "A Minor" : "C Major";
}

export function chordTypeIndex(name: string): number {
  const idx = CHORD_TYPES.indexOf(name as ChordType);
  return idx >= 0 ? idx : 0;
}

export function formatChordShort(root: number, chordType: string): string {
  const r = NOTE_NAMES[mod12(root)];
  if (!chordType || chordType === "Maj") return r;
  if (chordType === "min") return `${r}m`;
  if (chordType === "7th") return `${r}7`;
  return `${r}${chordType}`;
}

export function createEmptyDefaultEffects(): EffectsConfig {
  return {
    reverb: { name: "Hall 1", msb: 1, lsb: 0, return: 64 },
    chorus: { name: "Chorus 1", msb: 66, lsb: 0, return: 48 },
    variation: { name: "Hall 1", msb: 1, lsb: 0, return: 64, connection: 1 },
    dsp: null,
  };
}

export function createDefaultChannels(): ChannelSetup[] {
  return STYLE_CHANNELS.map((ch) => ({
    channel: ch,
    role: CANONICAL_CHANNEL_NAMES[ch],
    msb: ch === 8 || ch === 9 ? 127 : 0,
    lsb: 0,
    pc_midi: ch === 8 || ch === 9 ? 0 : ch === 10 ? 33 : ch === 11 ? 25 : ch === 12 ? 0 : ch === 13 ? 89 : ch === 14 ? 48 : 81,
    volume: ch === 8 ? 112 : ch === 9 ? 96 : ch === 10 ? 108 : ch === 13 ? 78 : 94,
    pan: ch === 11 ? 48 : ch === 12 ? 78 : ch === 14 ? 44 : ch === 15 ? 84 : 64,
    expression: 127,
    reverb: ch === 8 || ch === 10 ? 18 : ch === 13 ? 72 : 42,
    chorus: ch === 13 ? 44 : ch === 11 || ch === 12 ? 24 : 8,
    variation: 0,
    voice_name:
      ch === 8 || ch === 9
        ? "StandardKit"
        : ch === 10
          ? "FingerBass"
          : ch === 11
            ? "SteelGuitar"
            : ch === 12
              ? "GrandPiano"
              : ch === 13
                ? "WarmPad"
                : ch === 14
                  ? "Strings"
                  : "CleanGuitar",
    is_drum: ch === 8 || ch === 9,
    is_megavoice: false,
    extra_events: [],
  }));
}

export function createDefaultOtsPresets(): OTSPreset[] {
  const specs: Array<Array<{ name: string; msb: number; lsb: number; pc: number; vol: number }>> = [
    [
      { name: "CFX ConcertGrand", msb: 104, lsb: 21, pc: 0, vol: 106 },
      { name: "WarmPad", msb: 0, lsb: 112, pc: 89, vol: 66 },
      { name: "Strings", msb: 0, lsb: 112, pc: 48, vol: 62 },
      { name: "FingerBass", msb: 0, lsb: 112, pc: 33, vol: 84 },
    ],
    [
      { name: "70sSuitcaseWarm1", msb: 8, lsb: 39, pc: 20, vol: 102 },
      { name: "Strings", msb: 0, lsb: 112, pc: 48, vol: 72 },
      { name: "WarmPad", msb: 0, lsb: 112, pc: 89, vol: 62 },
      { name: "FingerBass", msb: 0, lsb: 112, pc: 33, vol: 84 },
    ],
    [
      { name: "SteelGuitar", msb: 0, lsb: 112, pc: 25, vol: 100 },
      { name: "Flute", msb: 0, lsb: 112, pc: 73, vol: 78 },
      { name: "WarmPad", msb: 0, lsb: 112, pc: 89, vol: 64 },
      { name: "FingerBass", msb: 0, lsb: 112, pc: 33, vol: 84 },
    ],
    [
      { name: "Strings", msb: 0, lsb: 112, pc: 48, vol: 106 },
      { name: "CFX ConcertGrand", msb: 104, lsb: 21, pc: 0, vol: 88 },
      { name: "BrassSection", msb: 0, lsb: 112, pc: 61, vol: 76 },
      { name: "FingerBass", msb: 0, lsb: 112, pc: 33, vol: 88 },
    ],
  ];
  const partNames: OTSPartName[] = ["right1", "right2", "right3", "left"];
  return specs.map((parts, idx) => ({
    index: idx + 1,
    parts: parts.map((p, pidx): OTSPart => ({
      part_name: partNames[pidx],
      channel: pidx,
      msb: p.msb,
      lsb: p.lsb,
      pc_midi: p.pc,
      volume: p.vol,
      pan: 64,
      expression: 127,
      reverb: 48,
      chorus: 16,
      variation: 0,
      voice_name: p.name,
      extra_events: [],
    })),
    sysex_events: [],
  }));
}

export function createEmptyWizardProject(name = "New PSR-SX920 Style"): WizardProject {
  const bpm = 120;
  const tsNum = 4;
  const tsDenom = 4;
  const totalBars = 16;
  const barSec = (60 / bpm) * tsNum * (4 / tsDenom);
  const barBounds = Array.from({ length: totalBars + 1 }, (_, i) => Number((i * barSec).toFixed(4)));
  const beatTimes = Array.from({ length: totalBars * tsNum }, (_, i) =>
    Number((i * (60 / bpm) * (4 / tsDenom)).toFixed(4))
  );

  return {
    id: `local_${Date.now()}`,
    name,
    source_type: "none",
    source_filename: null,
    current_phase: 1,
    approved_phases: { "1": false, "2": false, "3": false, "4": false, "5": false, "6": false },
    phase1: {
      bpm,
      time_sig_num: tsNum,
      time_sig_denom: tsDenom,
      beat1_offset_sec: 0,
      total_bars: totalBars,
      duration_sec: 0,
      key_sig_sf: 0,
      key_sig_mi: 0,
      key_label: "C Major",
      chords_per_bar: [],
      waveform_peaks: { mins: [], maxs: [], duration_sec: 0, buckets: 512 },
      beat_times_sec: beatTimes,
      bar_boundaries_sec: barBounds,
      energy_per_bar: [],
      engine_used: "pending",
    },
    phase2: {
      mode: "fast",
      indian_percussion_mode: false,
      stems: {},
      indian_perc_events: [],
      vocals_removed: false,
      engine_used: "pending",
    },
    phase3: {
      sections: defaultSectionMappings(),
      genre: "worship_ballad",
      advisor_source: "default",
    },
    phase4: {
      quantize_grid: "1/16",
      quantize_strength: 0.85,
      swing: 0,
      ref_chord_root: 0,
      ref_chord_type: "Maj",
      section_notes: Object.fromEntries(CANONICAL_MUSICAL_SECTIONS.map((s) => [s, {}])),
      chord_overrides: {},
    },
    phase5: {
      genre: "worship_ballad",
      channels: createDefaultChannels(),
      casm_rules: STYLE_CHANNELS.map((ch) => createDefaultCasmRule(ch)),
      ots_presets: createDefaultOtsPresets(),
      effects: createEmptyDefaultEffects(),
      style_dynamics: 100,
    },
    phase6: {
      validation_report: null,
      compiled_at: null,
    },
  };
}

export function defaultSectionMappings(): SectionMapping[] {
  let cursor = 0;
  return CANONICAL_MUSICAL_SECTIONS.map((name) => {
    const bars = name.startsWith("Fill In") ? 1 : 4;
    const item: SectionMapping = {
      name,
      start_bar: cursor,
      bars,
      energy_label:
        name === "Main C" || name === "Main D"
          ? "high"
          : name.startsWith("Intro") || name.startsWith("Ending")
            ? "low"
            : "medium",
      confidence: 1,
    };
    cursor += bars;
    return item;
  });
}

/** Compute note-density envelope bars for discrete .mid/.sty imports (no PCM waveform exists). */
export function computeMidiActivityPeaks(
  sectionNotes: Record<string, Record<string, WizardNote[]>>,
  sections: SectionMapping[],
  totalBars: number,
  bpm: number,
  tsNum: number,
  tsDenom: number,
  buckets = 512
): WaveformPeaks {
  const safeBars = Math.max(1, totalBars);
  const barSec = (60 / Math.max(20, bpm)) * tsNum * (4 / Math.max(1, tsDenom));
  const durationSec = safeBars * barSec;
  const tpb = ticksPerBar(tsNum, tsDenom, DEFAULT_PPQ);
  const mins = new Array<number>(buckets).fill(0);
  const maxs = new Array<number>(buckets).fill(0);
  const energy = new Array<number>(buckets).fill(0);

  for (const sec of sections) {
    const chMap = sectionNotes[sec.name] ?? {};
    const secLenTicks = Math.max(1, sec.bars * tpb);
    for (const notes of Object.values(chMap)) {
      for (const n of notes) {
        const relBar = n.start_tick / tpb;
        const absFrac = (sec.start_bar + relBar) / safeBars;
        const idx = Math.floor(absFrac * buckets);
        if (idx >= 0 && idx < buckets) {
          const amp = Math.max(0.08, Math.min(1, n.velocity / 127));
          energy[idx] = Math.min(1, energy[idx] + amp * 0.48);
          if (idx + 1 < buckets) energy[idx + 1] = Math.min(1, energy[idx + 1] + amp * 0.24);
          if (idx + 2 < buckets && n.end_tick - n.start_tick > secLenTicks / (sec.bars * 8)) {
            energy[idx + 2] = Math.min(1, energy[idx + 2] + amp * 0.14);
          }
        }
      }
    }
  }

  for (let i = 0; i < buckets; i++) {
    const val = Math.min(0.96, energy[i]);
    maxs[i] = Number(val.toFixed(3));
    mins[i] = Number((-val).toFixed(3));
  }

  return { mins, maxs, duration_sec: Number(durationSec.toFixed(4)), buckets };
}

/** Extract paired WizardNote[] arrays from raw StyleEvent[] in an SFF2 StyleSection. */
function eventsToChannelNotes(events: StyleEvent[], tpb: number): Record<string, WizardNote[]> {
  const active = new Map<string, Array<{ tick: number; velocity: number }>>();
  const out: Record<string, WizardNote[]> = {};

  for (const ev of events) {
    if (ev.channel == null || ev.note == null) continue;
    const ch = ev.channel;
    if (ch < 8 || ch > 15) continue;
    const note = ev.note;
    const key = `${ch}:${note}`;
    const isOn = ev.event_type === "note_on" && (ev.velocity ?? 0) > 0;
    const isOff = ev.event_type === "note_off" || (ev.event_type === "note_on" && (ev.velocity ?? 0) === 0);

    if (isOn) {
      const list = active.get(key) ?? [];
      list.push({ tick: ev.tick, velocity: ev.velocity ?? 90 });
      active.set(key, list);
    } else if (isOff) {
      const list = active.get(key);
      if (list && list.length > 0) {
        const started = list.shift()!;
        const endTick = Math.max(started.tick + 30, ev.tick);
        out[String(ch)] = out[String(ch)] ?? [];
        out[String(ch)].push({
          start_tick: started.tick,
          end_tick: endTick,
          pitch: note,
          velocity: started.velocity,
          bar: tpb > 0 ? Math.floor(started.tick / tpb) : 0,
          channel: ch,
        });
      }
    }
  }

  for (const arr of Object.values(out)) {
    arr.sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch);
  }
  return out;
}

/** Convert a parsed SFF2 / MIDI StyleDocument directly into editable WizardProject state. */
export function styleDocToWizardProject(
  style: StyleDocument,
  sourceType: "sty" | "midi",
  sourceFilename?: string,
  indianModeHint?: boolean
): WizardProject {
  const bpm = Math.max(30, Math.min(300, style.tempo_bpm || 120));
  const tsNum = style.time_sig_num || 4;
  const tsDenom = style.time_sig_denom || 4;
  const ppq = style.ppq || DEFAULT_PPQ;
  const tpb = ticksPerBar(tsNum, tsDenom, ppq);

  const sectionNotes: Record<string, Record<string, WizardNote[]>> = {};
  for (const s of CANONICAL_MUSICAL_SECTIONS) {
    sectionNotes[s] = {};
  }

  const byName = new Map<string, StyleSection>();
  for (const sec of style.sections) {
    byName.set(sec.name, sec);
  }

  const sections: SectionMapping[] = [];
  let cursorBar = 0;
  for (const name of CANONICAL_MUSICAL_SECTIONS) {
    const sec = byName.get(name);
    const bars = sec ? Math.max(1, sec.bars || Math.round((sec.length_ticks ?? tpb) / tpb) || 1) : name.startsWith("Fill In") ? 1 : 4;
    sections.push({
      name,
      start_bar: cursorBar,
      bars,
      energy_label:
        name === "Main C" || name === "Main D"
          ? "high"
          : name.startsWith("Intro") || name.startsWith("Ending")
            ? "low"
            : "medium",
      confidence: 1,
    });
    if (sec) {
      sectionNotes[name] = eventsToChannelNotes(sec.events, tpb);
    }
    cursorBar += bars;
  }

  const totalBars = Math.max(1, cursorBar);
  const barSec = (60 / bpm) * tsNum * (4 / tsDenom);
  const barBounds = Array.from({ length: totalBars + 1 }, (_, i) => Number((i * barSec).toFixed(4)));
  const beatTimes = Array.from({ length: totalBars * tsNum }, (_, i) =>
    Number((i * (60 / bpm) * (4 / tsDenom)).toFixed(4))
  );

  // Merge channels so all 8 slots (8..15) are always represented cleanly.
  const defaults = createDefaultChannels();
  const byCh = new Map<number, ChannelSetup>();
  for (const ch of style.channels) byCh.set(ch.channel, ch);
  const channels = STYLE_CHANNELS.map((ch) => {
    const found = byCh.get(ch);
    if (found) return { ...found, extra_events: [...(found.extra_events ?? [])] };
    return defaults.find((d) => d.channel === ch)!;
  });

  const detectedIndian =
    indianModeHint ??
    channels.some(
      (c) =>
        (c.msb === 126 && c.pc_midi === 114) ||
        /indian|tabla|dholak/i.test(c.voice_name)
    );

  // Flatten CASM rules (or generate defaults for missing channels).
  const rawRules = style.casm_segments?.[0]?.rules ?? [];
  const ruleByCh = new Map<number, CASMRule>();
  for (const r of rawRules) {
    if (!ruleByCh.has(r.source_channel)) ruleByCh.set(r.source_channel, r);
  }
  const casmRules = STYLE_CHANNELS.map((ch) => ruleByCh.get(ch) ?? createDefaultCasmRule(ch));

  const otsPresets =
    style.ots_presets && style.ots_presets.length === 4
      ? style.ots_presets
      : createDefaultOtsPresets();

  const energyPerBar = Array.from({ length: totalBars }, (_, b) => {
    const sec = sections.find((s) => b >= s.start_bar && b < s.start_bar + s.bars);
    if (!sec) return 0.5;
    const chMap = sectionNotes[sec.name] ?? {};
    const count = Object.values(chMap).reduce((sum, arr) => sum + arr.length, 0);
    return Number(Math.max(0.15, Math.min(1, count / Math.max(1, sec.bars * 24))).toFixed(2));
  });

  const peaks = computeMidiActivityPeaks(sectionNotes, sections, totalBars, bpm, tsNum, tsDenom);
  const genre = detectedIndian
    ? "indian_devotional"
    : /worship|ballad/i.test(style.name)
      ? "worship_ballad"
      : "pop_rock";

  return {
    id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: style.name || sourceFilename?.replace(/\.(S920\.)?(sty|mid|midi)$/i, "") || "Imported Style",
    source_type: sourceType,
    source_filename: sourceFilename ?? null,
    current_phase: 1,
    approved_phases: { "1": false, "2": false, "3": false, "4": false, "5": false, "6": false },
    phase1: {
      bpm,
      time_sig_num: tsNum,
      time_sig_denom: tsDenom,
      beat1_offset_sec: 0,
      total_bars: totalBars,
      duration_sec: barBounds[totalBars],
      key_sig_sf: style.key_sig_sf ?? 0,
      key_sig_mi: style.key_sig_mi ?? 0,
      key_label: keySigToLabel(style.key_sig_sf ?? 0, style.key_sig_mi ?? 0),
      chords_per_bar: Array.from({ length: totalBars }, (_, b) => ({
        bar: b,
        start_sec: barBounds[b],
        end_sec: barBounds[b + 1],
        root: 0,
        root_name: "C",
        chord_type: "Maj",
        chord_type_id: 0,
        label: "C",
        confidence: 1,
        bass_note: 0,
      })),
      waveform_peaks: peaks,
      beat_times_sec: beatTimes,
      bar_boundaries_sec: barBounds,
      energy_per_bar: energyPerBar,
      engine_used: sourceType === "midi" ? "midi_import" : "sff2_import",
    },
    phase2: {
      mode: "fast",
      indian_percussion_mode: detectedIndian,
      stems: {},
      indian_perc_events: [],
      vocals_removed: false,
      engine_used: "discrete_midi_tracks",
    },
    phase3: {
      sections,
      genre,
      advisor_source: sourceType === "midi" ? "midi_import" : "sff2_import",
    },
    phase4: {
      quantize_grid: "1/16",
      quantize_strength: 0.85,
      swing: 0,
      ref_chord_root: 0,
      ref_chord_type: "Maj",
      section_notes: sectionNotes,
      chord_overrides: {},
      engine_used: sourceType === "midi" ? "midi_import" : "sff2_import",
    },
    phase5: {
      genre,
      channels,
      casm_rules: casmRules,
      ots_presets: otsPresets,
      effects: createEmptyDefaultEffects(),
      style_dynamics: 100,
      advisor_source: sourceType === "midi" ? "midi_import" : "sff2_import",
    },
    phase6: {
      validation_report: null,
      compiled_at: null,
    },
  };
}

function clamp7(v: number): number {
  return Math.max(0, Math.min(127, Math.round(v)));
}

function xgParamSysexHex(addrH: number, addrM: number, addrL: number, ...dataBytes: number[]): string {
  const bytes = new Uint8Array([0xf0, 0x43, 0x10, 0x4c, addrH, addrM, addrL, ...dataBytes, 0xf7]);
  return bytesToHex(bytes);
}

/**
 * Compile WizardProject state cleanly into a hardware-valid Yamaha SFF2 StyleDocument.
 * - All 15 canonical musical sections (never "Break"!)
 * - Strict tick clamping `[0, secLen - 1]` & same-pitch overlap deduplication (0 hanging notes)
 * - MegaVoice safe-velocity clamping when channel rule is not SFF GE Guitar mode
 * - Complete XG Reverb/Chorus/Variation/Master Dynamics SysEx
 */
export function wizardProjectToStyleDocument(project: WizardProject): StyleDocument {
  const p1 = project.phase1;
  const p3 = project.phase3;
  const p4 = project.phase4;
  const p5 = project.phase5;

  const tsNum = Math.max(1, p1.time_sig_num || 4);
  const tsDenom = p1.time_sig_denom || 4;
  const bpm = Math.max(30, Math.min(300, p1.bpm || 120));
  const tpb = ticksPerBar(tsNum, tsDenom, DEFAULT_PPQ);

  // Ensure all 8 channels exist cleanly.
  const defaults = createDefaultChannels();
  const byCh = new Map<number, ChannelSetup>();
  for (const ch of p5.channels ?? []) byCh.set(ch.channel, ch);
  const channels: ChannelSetup[] = STYLE_CHANNELS.map((ch) => {
    const src = byCh.get(ch) ?? defaults.find((d) => d.channel === ch)!;
    return {
      ...src,
      channel: ch,
      msb: clamp7(src.msb),
      lsb: clamp7(src.lsb),
      pc_midi: clamp7(src.pc_midi),
      volume: clamp7(src.volume),
      pan: clamp7(src.pan),
      expression: clamp7(src.expression),
      reverb: clamp7(src.reverb),
      chorus: clamp7(src.chorus),
      variation: clamp7(src.variation),
      extra_events: src.extra_events ?? [],
    };
  });
  const chMap = new Map(channels.map((c) => [c.channel, c]));

  // Ensure all 8 CASM rules exist cleanly.
  const ruleByCh = new Map<number, CASMRule>();
  for (const r of p5.casm_rules ?? []) ruleByCh.set(r.source_channel, r);
  const rules: CASMRule[] = STYLE_CHANNELS.map((ch) => {
    const existing = ruleByCh.get(ch);
    if (existing) {
      return {
        ...existing,
        rule_type: "Ctb2",
        source_channel: ch,
        dest_channel: ch,
        note_play_mask: existing.note_play_mask ?? FULL_NOTE_PLAY_MASK,
        chord_play_mask: existing.chord_play_mask ?? FULL_CHORD_PLAY_MASK,
        trailing_bytes: existing.trailing_bytes || DEFAULT_TRAILING_BYTES_HEX,
      };
    }
    return createDefaultCasmRule(ch);
  });
  const ruleMap = new Map(rules.map((r) => [r.source_channel, r]));

  // Section bars lookup
  const barsBySec = new Map<string, number>();
  for (const s of p3.sections ?? []) {
    barsBySec.set(s.name, Math.max(1, Math.min(16, s.bars || 1)));
  }

  // Build musical sections with strict overlap removal & MegaVoice clamping.
  const sections: StyleSection[] = CANONICAL_MUSICAL_SECTIONS.map((sname) => {
    const bars = barsBySec.get(sname) ?? (sname.startsWith("Fill In") ? 1 : 4);
    const secLen = bars * tpb;
    const rawMap = p4.section_notes?.[sname] ?? {};
    const events: StyleEvent[] = [];

    for (const ch of STYLE_CHANNELS) {
      const chCfg = chMap.get(ch);
      const rule = ruleMap.get(ch);
      const isGuitarMode = rule?.middle?.ntr === "guitar";
      const mvMap = chCfg ? getMegaVoiceMap(chCfg.msb, chCfg.lsb, chCfg.pc_midi) : undefined;
      const shouldClampMega = Boolean(chCfg?.is_megavoice || mvMap) && !isGuitarMode;
      const safeMax = mvMap?.safe_open_velocity_max ?? 60;

      const noteList = [...(rawMap[String(ch)] ?? [])]
        .filter((n) => Number.isFinite(n.pitch) && Number.isFinite(n.start_tick))
        .map((n) => {
          const s = Math.max(0, Math.min(secLen - 2, Math.round(n.start_tick)));
          const e = Math.max(s + 1, Math.min(secLen - 1, Math.round(n.end_tick || s + 120)));
          let vel = Math.max(1, Math.min(127, Math.round(n.velocity || 80)));
          if (shouldClampMega) {
            vel = Math.max(20, Math.min(safeMax, vel));
          }
          return {
            start: s,
            end: e,
            pitch: clamp7(n.pitch),
            velocity: vel,
          };
        })
        .sort((a, b) => a.pitch - b.pitch || a.start - b.start);

      // Deduplicate / trim same-pitch overlaps so 0 hanging notes can ever occur.
      const deduped: Array<{ start: number; end: number; pitch: number; velocity: number }> = [];
      for (const item of noteList) {
        const prev = deduped[deduped.length - 1];
        if (prev && prev.pitch === item.pitch && item.start < prev.end) {
          if (item.start <= prev.start) {
            prev.velocity = Math.max(prev.velocity, item.velocity);
            prev.end = Math.max(prev.end, item.end);
            continue;
          }
          prev.end = item.start;
        }
        if (item.end > item.start) deduped.push(item);
      }

      for (const n of deduped) {
        events.push({
          tick: n.start,
          event_type: "note_on",
          channel: ch,
          note: n.pitch,
          velocity: n.velocity,
        });
        events.push({
          tick: n.end,
          event_type: "note_off",
          channel: ch,
          note: n.pitch,
          velocity: 0,
        });
      }
    }

    events.sort((a, b) => {
      if (a.tick !== b.tick) return a.tick - b.tick;
      const ord = (t: string) => (t === "note_off" ? 0 : 1);
      return ord(a.event_type) - ord(b.event_type);
    });

    return {
      name: sname,
      bars,
      events,
      length_ticks: secLen,
    };
  });

  // Authentic XG SysEx in SInt
  const fx = p5.effects ?? createEmptyDefaultEffects();
  const dynamics = clamp7(p5.style_dynamics ?? 100);
  const sintSysex = [
    XG_SYSTEM_ON_SYSEX_HEX,
    xgParamSysexHex(0x02, 0x01, 0x00, clamp7(fx.reverb?.msb ?? 1), clamp7(fx.reverb?.lsb ?? 0)),
    xgParamSysexHex(0x02, 0x01, 0x0c, clamp7(fx.reverb?.return ?? 64)),
    xgParamSysexHex(0x02, 0x01, 0x20, clamp7(fx.chorus?.msb ?? 66), clamp7(fx.chorus?.lsb ?? 0)),
    xgParamSysexHex(0x02, 0x01, 0x2c, clamp7(fx.chorus?.return ?? 48)),
    xgParamSysexHex(0x02, 0x01, 0x40, clamp7(fx.variation?.msb ?? 1), clamp7(fx.variation?.lsb ?? 0)),
    xgParamSysexHex(0x02, 0x01, 0x56, clamp7(fx.variation?.return ?? 64)),
    bytesToHex(new Uint8Array([0xf0, 0x7f, 0x7f, 0x04, 0x01, 0x00, dynamics, 0xf7])),
  ];

  const ots = p5.ots_presets && p5.ots_presets.length === 4 ? p5.ots_presets : createDefaultOtsPresets();

  return {
    name: project.name.trim() || "PSR-SX920 Style",
    tempo_bpm: bpm,
    time_sig_num: tsNum,
    time_sig_denom: tsDenom,
    key_sig_sf: p1.key_sig_sf ?? 0,
    key_sig_mi: p1.key_sig_mi ?? 0,
    ppq: DEFAULT_PPQ,
    format_version: "SFF2",
    channels,
    sections,
    casm_segments: [
      {
        sections: [...CANONICAL_MUSICAL_SECTIONS],
        rules,
        cntt_overrides: [],
      },
    ],
    ots_presets: ots,
    mdb_records: [
      {
        tempo_bpm: Math.round(bpm),
        time_num: tsNum,
        time_denom: tsDenom,
        song: project.name.slice(0, 32),
        genre: (p5.genre || "Style").slice(0, 20),
        keyword1: p3.genre || "PSR-SX920",
        keyword2: project.phase2.indian_percussion_mode ? "Indian" : "Studio",
      },
    ],
    prologue_sysex: [XG_SYSTEM_ON_SYSEX_HEX],
    sint_sysex: sintSysex,
    extra_prologue_events: [],
  };
}

/** Build a single-section looping StyleDocument for Phase 4 auditioning in browser synth / USB MIDI. */
export function buildSectionPreviewStyle(
  project: WizardProject,
  sectionName: string,
  channelsOverride?: ChannelSetup[]
): StyleDocument {
  const full = wizardProjectToStyleDocument(project);
  if (channelsOverride) {
    full.channels = channelsOverride;
  }
  const target = full.sections.find((s) => s.name === sectionName);
  if (target) {
    // Copy events into Main A so ArrangerEngine plays it immediately.
    full.sections = full.sections.map((s) =>
      s.name === "Main A" ? { ...target, name: "Main A" } : s
    );
  }
  return full;
}

/** Quantize and apply swing to a list of WizardNotes within a section. */
export function quantizeAndSwingNotes(
  notes: WizardNote[],
  grid: string,
  strength: number,
  swing: number,
  sectionLengthTicks: number,
  ppq = DEFAULT_PPQ
): WizardNote[] {
  const spec = QUANTIZE_GRIDS.find((g) => g.value === grid) ?? QUANTIZE_GRIDS[1];
  const stepTicks = Math.max(1, Math.round(ppq / spec.divisor));
  const safeStrength = Math.max(0, Math.min(1, strength));
  const safeSwing = Math.max(0, Math.min(0.75, swing));
  const maxTick = Math.max(2, sectionLengthTicks - 1);

  return notes.map((n) => {
    const dur = Math.max(20, n.end_tick - n.start_tick);
    const gridIdx = Math.round(n.start_tick / stepTicks);
    let target = gridIdx * stepTicks;
    if (!spec.triplet && gridIdx % 2 === 1 && safeSwing > 0) {
      target += Math.round(stepTicks * safeSwing * 0.5);
    }
    const newStart = Math.max(
      0,
      Math.min(maxTick - 1, Math.round(n.start_tick + (target - n.start_tick) * safeStrength))
    );
    const newEnd = Math.max(newStart + 20, Math.min(maxTick, newStart + dur));
    return {
      ...n,
      start_tick: newStart,
      end_tick: newEnd,
    };
  });
}

/** Re-normalize a list of melodic notes from source chord into C Major pitch classes. */
export function renormalizeNotesToC(
  notes: WizardNote[],
  sourceRoot: number,
  sourceType: string,
  isBass = false
): WizardNote[] {
  const rootShift = mod12(sourceRoot);
  const srcIdx = chordTypeIndex(sourceType);
  const srcIntervals = CHORD_INTERVALS[srcIdx] ?? [0, 4, 7];
  const majIntervals = [0, 4, 7, 11];

  return notes.map((n) => {
    let shifted = n.pitch - rootShift;
    if (isBass) {
      // Keep bass comfortably in C1..C3 range
      while (shifted < 24) shifted += 12;
      while (shifted > 60) shifted -= 12;
    } else {
      const pc = mod12(shifted);
      if (srcTypeIsMinorish(srcIntervals) && pc === 3) {
        shifted += 1; // minor 3rd -> major 3rd in C Maj reference
      } else if (!majIntervals.includes(pc) && srcIntervals.includes(pc)) {
        // Snap chromatic tension lightly toward C Major triad tone
        if (pc === 10) shifted += 1;
      }
      while (shifted < 36) shifted += 12;
      while (shifted > 96) shifted -= 12;
    }
    return {
      ...n,
      pitch: clamp7(shifted),
    };
  });
}

function srcTypeIsMinorish(intervals: readonly number[]): boolean {
  return intervals.includes(3) && !intervals.includes(4);
}

/** Trim overlapping same-pitch notes cleanly inside a note array. */
export function trimOverlaps(notes: WizardNote[], minGapTicks = 10): WizardNote[] {
  const sorted = [...notes].sort((a, b) => a.pitch - b.pitch || a.start_tick - b.start_tick);
  const out: WizardNote[] = [];
  for (const raw of sorted) {
    const item = { ...raw };
    const prev = out[out.length - 1];
    if (prev && prev.pitch === item.pitch && item.start_tick < prev.end_tick) {
      prev.end_tick = Math.max(prev.start_tick + 15, item.start_tick - minGapTicks);
    }
    out.push(item);
  }
  return out.sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch);
}

/** Resolve authentic Yamaha drum key name from catalog (or IndianKit fallback / GM). */
export function resolveDrumKeyName(
  msb: number,
  lsb: number,
  pcMidi: number,
  midiNote: number,
  voiceName?: string
): string {
  const kit = findDrumKit(msb, lsb, pcMidi);
  const info = kit?.notes?.[String(midiNote)];
  if (info?.sound_name) return info.sound_name;

  if ((msb === 126 && pcMidi === 114) || /indian|tabla|dholak/i.test(voiceName ?? "")) {
    const ind = INDIAN_KIT_NOTE_MAP[midiNote];
    if (ind?.soundName) return ind.soundName;
  }

  const gm: Record<number, string> = {
    35: "Kick 2",
    36: "Kick",
    37: "Side Stick",
    38: "Snare",
    39: "Hand Clap",
    40: "Snare Tight",
    41: "Low Floor Tom",
    42: "Hi-Hat Closed",
    43: "High Floor Tom",
    44: "Hi-Hat Pedal",
    45: "Low Tom",
    46: "Hi-Hat Open",
    47: "Mid Tom",
    48: "High Tom",
    49: "Crash Cymbal 1",
    50: "High Tom 2",
    51: "Ride Cymbal 1",
    52: "China Cymbal",
    53: "Ride Bell",
    54: "Tambourine",
    55: "Splash Cymbal",
    56: "Cowbell",
    57: "Crash Cymbal 2",
    60: "High Bongo",
    61: "Low Bongo",
    62: "Mute High Conga",
    63: "Open High Conga",
    64: "Low Conga",
    69: "Cabasa",
    70: "Maracas",
  };
  return gm[midiNote] ?? `Key ${midiNote}`;
}

/** Return sorted list of available drum keys for the currently assigned kit. */
export function getAvailableDrumKeys(
  msb: number,
  lsb: number,
  pcMidi: number,
  voiceName?: string
): Array<{ note: number; label: string; noteName: string }> {
  const kit = findDrumKit(msb, lsb, pcMidi);
  if (kit && kit.notes && Object.keys(kit.notes).length > 0) {
    return Object.entries(kit.notes)
      .map(([k, v]) => ({
        note: Number(k),
        label: v.sound_name,
        noteName: v.note_name || midiNoteToLabel(Number(k)),
      }))
      .filter((item) => Number.isFinite(item.note))
      .sort((a, b) => a.note - b.note);
  }
  if ((msb === 126 && pcMidi === 114) || /indian|tabla|dholak/i.test(voiceName ?? "")) {
    return Object.values(INDIAN_KIT_NOTE_MAP)
      .map((spec) => ({
        note: spec.midiNote,
        label: spec.soundName,
        noteName: midiNoteToLabel(spec.midiNote),
      }))
      .sort((a, b) => a.note - b.note);
  }
  return [36, 37, 38, 39, 41, 42, 43, 44, 45, 46, 47, 48, 49, 51, 53, 54, 56, 57].map((note) => ({
    note,
    label: resolveDrumKeyName(msb, lsb, pcMidi, note, voiceName),
    noteName: midiNoteToLabel(note),
  }));
}

/** Starter drum rows shown even if a section is currently sparse. */
export function getStarterDrumNotes(
  msb: number,
  lsb: number,
  pcMidi: number,
  voiceName?: string
): number[] {
  if ((msb === 126 && pcMidi === 114) || /indian|tabla|dholak/i.test(voiceName ?? "")) {
    return [30, 28, 29, 26, 45, 47, 68, 69];
  }
  if (lsb >= 0) {
    return [36, 38, 42, 46, 49, 51];
  }
  return [36, 38, 42, 46];
}

export interface StemMixEstimate {
  volume?: number;
  pan?: number;
  reverb?: number;
  chorus?: number;
  rms_db?: number;
}

/** Derive real MIDI CC7/CC10/CC91 values for Yamaha Ch 9–16 from separated stem RMS dB & pan estimates. */
export function extractStemMixEstimates(
  stems: Record<string, StemMetadata>,
  existing?: Record<string, StemMixEstimate>
): Record<number, { volume: number; pan: number; reverb: number }> {
  const stemToDb = (name: string) => {
    const raw = stems[name]?.rms_db ?? existing?.[name]?.rms_db;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  };
  const stemToPan = (name: string) => {
    const est = existing?.[name]?.pan;
    if (typeof est === "number" && Number.isFinite(est)) {
      return est >= 0 && est <= 127 ? Math.round(est) : clamp7(64 + est * 48);
    }
    const p = stems[name]?.pan_est;
    if (typeof p === "number" && Number.isFinite(p)) {
      return clamp7(64 + p * 48);
    }
    return undefined;
  };
  const dbToCc7 = (db: number | undefined, fallback: number): number => {
    if (db === undefined) return fallback;
    if (db <= -55) return 72;
    const norm = Math.max(0, Math.min(1, (db + 42) / 36));
    return clamp7(68 + norm * 54);
  };
  const dbToReverb = (db: number | undefined, fallback: number): number => {
    if (db === undefined) return fallback;
    // Quieter atmospheric stems get slightly richer hall depth; punchy low-end stays tight.
    return clamp7(fallback + (db < -24 ? 10 : db > -10 ? -6 : 0));
  };

  const drum1Db = Math.max(stemToDb("kick") ?? -60, stemToDb("snare") ?? -60, stemToDb("hihat") ?? -60);
  const drum2Db = Math.max(stemToDb("toms") ?? -60, stemToDb("cymbals_perc") ?? -60);
  const hasDrum1 = drum1Db > -60;
  const hasDrum2 = drum2Db > -60;

  return {
    8: {
      volume: hasDrum1 ? dbToCc7(drum1Db, 112) : 112,
      pan: stemToPan("kick") ?? 64,
      reverb: hasDrum1 ? dbToReverb(drum1Db, 20) : 20,
    },
    9: {
      volume: hasDrum2 ? dbToCc7(drum2Db, 98) : 98,
      pan: stemToPan("cymbals_perc") ?? 66,
      reverb: hasDrum2 ? dbToReverb(drum2Db, 28) : 28,
    },
    10: {
      volume: dbToCc7(stemToDb("bass"), 108),
      pan: 64,
      reverb: dbToReverb(stemToDb("bass"), 14),
    },
    11: {
      volume: dbToCc7(stemToDb("guitar"), 92),
      pan: stemToPan("guitar") ?? 44,
      reverb: dbToReverb(stemToDb("guitar"), 44),
    },
    12: {
      volume: dbToCc7(stemToDb("piano"), 96),
      pan: stemToPan("piano") ?? 78,
      reverb: dbToReverb(stemToDb("piano"), 48),
    },
    13: {
      volume: dbToCc7(stemToDb("other"), 80),
      pan: stemToPan("other") ?? 64,
      reverb: dbToReverb(stemToDb("other"), 72),
    },
    14: {
      volume: dbToCc7(stemToDb("other") ?? stemToDb("guitar"), 88),
      pan: 46,
      reverb: dbToReverb(stemToDb("other"), 56),
    },
    15: {
      volume: dbToCc7(stemToDb("guitar") ?? stemToDb("piano"), 84),
      pan: 82,
      reverb: dbToReverb(stemToDb("guitar"), 48),
    },
  };
}

/** Client-side DB-verified PSR-SX920 Voice, CASM, Effects, Stem Mix & OTS preset generator. */
export function smartSuggestVoices(
  genre: string,
  indianMode: boolean,
  stems?: Record<string, StemMetadata>,
  mixEstimates?: Record<string, StemMixEstimate>
): {
  genre: string;
  channels: ChannelSetup[];
  casm_rules: CASMRule[];
  ots_presets: OTSPreset[];
  effects: EffectsConfig;
  style_dynamics: number;
  advisor_source: string;
} {
  const pickVoice = (queries: string[], fallback: { name: string; msb: number; lsb: number; pc_midi: number }) => {
    for (const q of queries) {
      const res = searchVoices({ query: q, limit: 8 });
      const exact = res.items.find((v) => v.name.toLowerCase() === q.toLowerCase());
      if (exact) return exact;
      if (res.items.length > 0) return res.items[0];
    }
    return {
      ...fallback,
      id: "fallback",
      category: "Other",
      voice_type: "Regular",
      pc_display: fallback.pc_midi + 1,
      bank_label: "",
    };
  };

  const pickKit = (query: string, fallback: { name: string; msb: number; lsb: number; pc_midi: number }) => {
    const found = searchDrumKits(query);
    if (found.length > 0) return found[0];
    return fallback;
  };

  const g = genre || (indianMode ? "indian_devotional" : "worship_ballad");
  const isIndian = indianMode || g === "indian_devotional";
  const isJazz = g === "jazz_swing";
  const isEdm = g === "edm_synth";
  const isFolk = g === "acoustic_folk";

  const kit1 = isIndian
    ? pickKit("IndianKit", { name: "IndianKit", msb: 126, lsb: 0, pc_midi: 114 })
    : isJazz
      ? pickKit("BrushKit", { name: "BrushKit", msb: 127, lsb: 0, pc_midi: 40 })
      : isEdm
        ? pickKit("AnalogKit", { name: "AnalogKit", msb: 127, lsb: 0, pc_midi: 25 })
        : pickKit("StandardKit", { name: "StandardKit", msb: 127, lsb: 0, pc_midi: 0 });

  const kit2 = isIndian
    ? pickKit("IndianKit", { name: "IndianKit", msb: 126, lsb: 0, pc_midi: 114 })
    : pickKit("StandardKit", { name: "StandardKit", msb: 127, lsb: 0, pc_midi: 0 });

  const bass = isEdm
    ? pickVoice(["SynthBass", "SubBass", "FingerBass"], { name: "FingerBass", msb: 0, lsb: 112, pc_midi: 33 })
    : isJazz || isFolk
      ? pickVoice(["AcousticBass", "UprightBass", "FingerBass"], { name: "AcousticBass", msb: 0, lsb: 112, pc_midi: 32 })
      : pickVoice(["FingerBass", "ElectricBass"], { name: "FingerBass", msb: 0, lsb: 112, pc_midi: 33 });

  const ch1 = isIndian
    ? pickVoice(["Sitar", "Tanpura", "NylonGuitar"], { name: "NylonGuitar", msb: 0, lsb: 112, pc_midi: 24 })
    : isEdm
      ? pickVoice(["SawLead", "BrightPiano", "Synth"], { name: "GrandPiano", msb: 0, lsb: 112, pc_midi: 0 })
      : pickVoice(["SteelGuitar", "NylonGuitar"], { name: "SteelGuitar", msb: 0, lsb: 112, pc_midi: 25 });

  const ch2 = isIndian
    ? pickVoice(["Harmonium", "Accordion", "WarmPad"], { name: "WarmPad", msb: 0, lsb: 112, pc_midi: 89 })
    : isJazz
      ? pickVoice(["Suitcase", "ElectricPiano", "CFX ConcertGrand"], { name: "70sSuitcaseWarm1", msb: 8, lsb: 39, pc_midi: 20 })
      : pickVoice(["CFX ConcertGrand", "GrandPiano", "BalladPiano"], { name: "CFX ConcertGrand", msb: 104, lsb: 21, pc_midi: 0 });

  const pad = isIndian
    ? pickVoice(["WarmPad", "Strings", "Choir"], { name: "WarmPad", msb: 0, lsb: 112, pc_midi: 89 })
    : pickVoice(["WarmPad", "Atmosphere", "Strings"], { name: "WarmPad", msb: 0, lsb: 112, pc_midi: 89 });

  const ph1 = isIndian
    ? pickVoice(["Bansuri", "Flute", "Shehnai"], { name: "Flute", msb: 0, lsb: 112, pc_midi: 73 })
    : isJazz
      ? pickVoice(["TenorSax", "Sax", "Brass"], { name: "Flute", msb: 0, lsb: 112, pc_midi: 73 })
      : pickVoice(["Strings", "Violin", "Chamber"], { name: "Strings", msb: 0, lsb: 112, pc_midi: 48 });

  const ph2 = isEdm
    ? pickVoice(["SynthBrass", "Square", "Saw"], { name: "Brass", msb: 0, lsb: 112, pc_midi: 61 })
    : pickVoice(["CleanGuitar", "70sSuitcaseWarm1", "Strings"], { name: "CleanGuitar", msb: 0, lsb: 112, pc_midi: 27 });

  const hasExtractedMix = Boolean(
    (stems && Object.keys(stems).length > 0) ||
      (mixEstimates && Object.keys(mixEstimates).length > 0)
  );
  const stemMix = hasExtractedMix ? extractStemMixEstimates(stems ?? {}, mixEstimates) : null;

  const entries = [
    { ch: 8, item: kit1, drum: true, vol: stemMix?.[8]?.volume ?? 112, pan: stemMix?.[8]?.pan ?? 64, rev: stemMix?.[8]?.reverb ?? 20, cho: 4 },
    { ch: 9, item: kit2, drum: true, vol: stemMix?.[9]?.volume ?? 98, pan: stemMix?.[9]?.pan ?? 66, rev: stemMix?.[9]?.reverb ?? 28, cho: 8 },
    { ch: 10, item: bass, drum: false, vol: stemMix?.[10]?.volume ?? 108, pan: stemMix?.[10]?.pan ?? 64, rev: stemMix?.[10]?.reverb ?? 14, cho: 0 },
    { ch: 11, item: ch1, drum: false, vol: stemMix?.[11]?.volume ?? 92, pan: stemMix?.[11]?.pan ?? 44, rev: stemMix?.[11]?.reverb ?? 44, cho: 22 },
    { ch: 12, item: ch2, drum: false, vol: stemMix?.[12]?.volume ?? 96, pan: stemMix?.[12]?.pan ?? 78, rev: stemMix?.[12]?.reverb ?? 48, cho: 18 },
    { ch: 13, item: pad, drum: false, vol: stemMix?.[13]?.volume ?? 76, pan: stemMix?.[13]?.pan ?? 64, rev: stemMix?.[13]?.reverb ?? 72, cho: 42 },
    { ch: 14, item: ph1, drum: false, vol: stemMix?.[14]?.volume ?? 90, pan: stemMix?.[14]?.pan ?? 46, rev: stemMix?.[14]?.reverb ?? 56, cho: 24 },
    { ch: 15, item: ph2, drum: false, vol: stemMix?.[15]?.volume ?? 84, pan: stemMix?.[15]?.pan ?? 82, rev: stemMix?.[15]?.reverb ?? 48, cho: 20 },
  ];

  const channels: ChannelSetup[] = entries.map((e) => {
    const isMega =
      !e.drum &&
      (("voice_type" in e.item && String(e.item.voice_type) === "MegaVoice") ||
        Boolean(getMegaVoiceMap(e.item.msb, e.item.lsb, e.item.pc_midi)));
    return {
      channel: e.ch,
      role: CANONICAL_CHANNEL_NAMES[e.ch],
      msb: e.item.msb,
      lsb: e.item.lsb,
      pc_midi: e.item.pc_midi,
      volume: clamp7(e.vol),
      pan: clamp7(e.pan),
      expression: 127,
      reverb: clamp7(e.rev),
      chorus: clamp7(e.cho),
      variation: 0,
      voice_name: e.item.name,
      is_drum: e.drum,
      is_megavoice: isMega,
      extra_events: [],
    };
  });

  const casm_rules: CASMRule[] = channels.map((c) => {
    const rule = createDefaultCasmRule(c.channel, c.role ?? CANONICAL_CHANNEL_NAMES[c.channel]);
    if (c.is_megavoice && c.channel === 11) {
      rule.low.ntr = "guitar";
      rule.low.ntt_rule = "stroke";
      rule.middle.ntr = "guitar";
      rule.middle.ntt_rule = "stroke";
      rule.high.ntr = "guitar";
      rule.high.ntt_rule = "stroke";
    }
    return rule;
  });

  const fxData = getEffects();
  const findFx = (list: Array<Record<string, unknown>> | undefined, match: string, fb: EffectSpec): EffectSpec => {
    const hit = list?.find((r) => String(r.name ?? "").toLowerCase().includes(match));
    if (!hit) return fb;
    return {
      name: String(hit.name),
      msb: Number(hit.msb ?? fb.msb),
      lsb: Number(hit.lsb ?? fb.lsb),
      return: fb.return,
      connection: fb.connection,
    };
  };

  const effects: EffectsConfig = {
    reverb: findFx(fxData?.reverb_block, isIndian ? "hall" : "real large hall", {
      name: "Hall 1",
      msb: 1,
      lsb: 0,
      return: isIndian ? 68 : 62,
    }),
    chorus: findFx(fxData?.chorus_block, "chorus 1", {
      name: "Chorus 1",
      msb: 66,
      lsb: 0,
      return: 42,
    }),
    variation: findFx(fxData?.variation_insertion_block, isIndian ? "delay" : "hall", {
      name: "Hall 1",
      msb: 1,
      lsb: 0,
      return: 56,
      connection: 1,
    }),
    dsp: null,
  };

  return {
    genre: g,
    channels,
    casm_rules,
    ots_presets: createDefaultOtsPresets(),
    effects,
    style_dynamics: isIndian ? 104 : isEdm ? 112 : 98,
    advisor_source: hasExtractedMix ? "db_verified+stem_mix" : "db_verified_catalog",
  };
}

export function getRetriggerRuleOptions(): readonly RetriggerRule[] {
  return ["stop", "pitch-shift", "pitch-shift-to-root", "retrigger", "retrigger-to-root", "note-generator"];
}
