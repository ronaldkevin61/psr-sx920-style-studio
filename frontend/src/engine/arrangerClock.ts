/**
 * Pure TypeScript lookahead Arranger Sequencer (`ArrangerEngine`) for
 * Yamaha PSR-SX920 SFF2 styles.
 *
 * Uses an injectable clock/timer interface so it runs smoothly in browsers
 * (`setInterval` 20 ms / lookahead 80 ms via `performance.now()`) and
 * deterministically in Vitest unit tests.
 */

import {
  DEFAULT_C_MAJOR_CHORD,
  recognizeChord,
  resolveEffectiveRule,
  transposeEventNote,
} from "./casmTransposer.ts";
import {
  STYLE_CHANNELS,
  XG_SYSTEM_ON_SYSEX_BYTES,
  hexToBytes,
  ticksPerBar,
  type ActiveChord,
  type ArrangerState,
  type ArrangerTelemetry,
  type CASMRule,
  type ChannelMixState,
  type ChordRecognitionMode,
  type MidiSink,
  type RetriggerRule,
  type StyleDocument,
  type StyleEvent,
  type StyleSection,
} from "./types.ts";

export interface ArrangerClockOptions {
  /** How far ahead (ms) events are scheduled on each tick. Default: `80`. */
  lookaheadMs?: number;
  /** Polling interval (ms) for the lookahead timer. Default: `20`. */
  intervalMs?: number;
  /** Injectable monotonic clock in ms. Default: `() => performance.now()`. */
  now?: () => number;
  /** Injectable repeating timer creator. Default: `setInterval`. */
  setTimer?: (cb: () => void, ms: number) => unknown;
  /** Injectable repeating timer canceller. Default: `clearInterval`. */
  clearTimer?: (handle: unknown) => void;
  /** Initial chord recognition mode. Default: `"fingered_on_bass"`. */
  chordMode?: ChordRecognitionMode;
}

interface ActiveNoteEntry {
  channel: number;
  origNote: number;
  soundedNote: number;
  velocity: number;
  isDrum: boolean;
  retriggerRule: RetriggerRule;
}

const EVENT_DISPATCH_ORDER: Record<string, number> = {
  sysex: 0,
  cc: 1,
  pc: 2,
  pitch_bend: 3,
  channel_pressure: 4,
  poly_aftertouch: 5,
  note_off: 6,
  note_on: 7,
};

const MAIN_TO_FILL: Record<string, string> = {
  "Main A": "Fill In AA",
  "Main B": "Fill In BB",
  "Main C": "Fill In CC",
  "Main D": "Fill In DD",
};

const FILL_TO_MAIN: Record<string, string> = {
  "Fill In AA": "Main A",
  "Fill In BB": "Main B",
  "Fill In CC": "Main C",
  "Fill In DD": "Main D",
};

function isMainSection(name: string): boolean {
  return name in MAIN_TO_FILL;
}

function isIntroSection(name: string): boolean {
  return name.startsWith("Intro ");
}

function isEndingSection(name: string): boolean {
  return name.startsWith("Ending ");
}

function isFillSection(name: string): boolean {
  return name in FILL_TO_MAIN;
}

function isBreakSection(name: string): boolean {
  return name === "Fill In BA";
}

function sortSectionEvents(events: StyleEvent[]): StyleEvent[] {
  return [...events].sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    const oa = EVENT_DISPATCH_ORDER[a.event_type] ?? 10;
    const ob = EVENT_DISPATCH_ORDER[b.event_type] ?? 10;
    if (oa !== ob) return oa - ob;
    return (a.channel ?? 0) - (b.channel ?? 0);
  });
}

function defaultMix(): ChannelMixState {
  return { muted: false, solo: false, volume: 100, pan: 64 };
}

export class ArrangerEngine {
  private readonly lookaheadMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: (cb: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private readonly sinks = new Set<MidiSink>();
  private readonly telemetryListeners = new Set<(t: ArrangerTelemetry) => void>();

  private style: StyleDocument | null = null;
  private sectionMap = new Map<string, StyleSection>();
  private sortedEventsMap = new Map<string, StyleEvent[]>();

  private state: ArrangerState = "stopped";
  private activeSection = "Main A";
  private queuedSection: string | null = null;
  private queueAtBarBoundary = false;
  private returnMainSection = "Main A";

  private bpm = 120;
  private tickInSection = 0;
  private eventCursor = 0;
  private cursorTimeMs = 0;
  private timerHandle: unknown = null;

  private activeChord: ActiveChord = { ...DEFAULT_C_MAJOR_CHORD };
  private chordMode: ChordRecognitionMode;
  private dynamics = 127;
  private activeOts = 1;
  private autoFill = true;
  private syncStart = false;
  private acmp = true;

  private channelMix = new Map<number, ChannelMixState>();
  private channelMeters: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  private activeNotes = new Map<string, ActiveNoteEntry[]>();
  private tapTimesMs: number[] = [];

  constructor(options: ArrangerClockOptions = {}) {
    this.lookaheadMs = options.lookaheadMs ?? 80;
    this.intervalMs = options.intervalMs ?? 20;
    this.now = options.now ?? (() => performance.now());
    this.setTimer =
      options.setTimer ?? ((cb, ms) => globalThis.setInterval(cb, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
    this.chordMode = options.chordMode ?? "fingered_on_bass";

    for (const ch of STYLE_CHANNELS) {
      this.channelMix.set(ch, defaultMix());
    }
  }

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  addSink(sink: MidiSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  removeSink(sink: MidiSink): void {
    this.sinks.delete(sink);
  }

  onTelemetry(listener: (t: ArrangerTelemetry) => void): () => void {
    this.telemetryListeners.add(listener);
    listener(this.getTelemetry());
    return () => this.telemetryListeners.delete(listener);
  }

  // -------------------------------------------------------------------------
  // Style & Setup
  // -------------------------------------------------------------------------

  loadStyle(style: StyleDocument): void {
    const wasPlaying = this.state === "playing";
    if (wasPlaying) {
      this.releaseAllActiveNotes();
    }

    this.style = style;
    this.bpm = Math.max(40, Math.min(280, style.tempo_bpm || 120));
    this.sectionMap.clear();
    this.sortedEventsMap.clear();

    for (const sec of style.sections) {
      if (sec.name === "SInt") continue;
      this.sectionMap.set(sec.name, sec);
      this.sortedEventsMap.set(sec.name, sortSectionEvents(sec.events));
    }

    for (const ch of STYLE_CHANNELS) {
      const setup = style.channels.find((c) => c.channel === ch);
      this.channelMix.set(ch, {
        muted: false,
        solo: false,
        volume: setup?.volume ?? 100,
        pan: setup?.pan ?? 64,
      });
    }

    const firstMain =
      this.findFirstSection(["Main A", "Main B", "Main C", "Main D"]) ??
      Array.from(this.sectionMap.keys())[0] ??
      "Main A";
    this.activeSection = firstMain;
    this.returnMainSection = firstMain;
    this.queuedSection = null;
    this.queueAtBarBoundary = false;
    this.tickInSection = 0;
    this.eventCursor = 0;
    this.channelMeters = [0, 0, 0, 0, 0, 0, 0, 0];

    this.emitStyleSetup(style);

    if (wasPlaying) {
      this.cursorTimeMs = this.now();
      this.tick(this.cursorTimeMs);
    }
    this.emitTelemetry();
  }

  private emitStyleSetup(style: StyleDocument): void {
    if (style.prologue_sysex.length > 0) {
      for (const sx of style.prologue_sysex) {
        const bytes = hexToBytes(sx);
        if (bytes.length > 0) this.forEachSink((s) => s.sysex(bytes));
      }
    } else {
      this.forEachSink((s) => s.sysex(XG_SYSTEM_ON_SYSEX_BYTES));
    }

    for (const chSetup of style.channels) {
      this.forEachSink((sink) => {
        if (sink.setupChannel) {
          sink.setupChannel(chSetup.channel, {
            msb: chSetup.msb,
            lsb: chSetup.lsb,
            pc_midi: chSetup.pc_midi,
            volume: chSetup.volume,
            pan: chSetup.pan,
            expression: chSetup.expression,
            reverb: chSetup.reverb,
            chorus: chSetup.chorus,
            variation: chSetup.variation,
            is_drum: chSetup.is_drum,
            voice_name: chSetup.voice_name,
          });
        } else {
          sink.controlChange(chSetup.channel, 0, chSetup.msb);
          sink.controlChange(chSetup.channel, 32, chSetup.lsb);
          sink.programChange(chSetup.channel, chSetup.pc_midi);
          sink.controlChange(chSetup.channel, 7, chSetup.volume);
          sink.controlChange(chSetup.channel, 10, chSetup.pan);
          sink.controlChange(chSetup.channel, 11, chSetup.expression);
          sink.controlChange(chSetup.channel, 91, chSetup.reverb);
          sink.controlChange(chSetup.channel, 93, chSetup.chorus);
          sink.controlChange(chSetup.channel, 94, chSetup.variation);
        }
      });
    }

    for (const sx of style.sint_sysex) {
      const bytes = hexToBytes(sx);
      if (bytes.length > 0) this.forEachSink((s) => s.sysex(bytes));
    }
  }

  // -------------------------------------------------------------------------
  // Transport & Section Controls
  // -------------------------------------------------------------------------

  start(): void {
    if (!this.style || !this.sectionMap.has(this.activeSection)) return;
    if (this.state === "playing") return;

    this.state = "playing";
    this.syncStart = false;
    this.tickInSection = 0;
    this.eventCursor = 0;
    this.cursorTimeMs = this.now();

    this.stopTimer();
    this.timerHandle = this.setTimer(() => this.tick(), this.intervalMs);

    // Emit downbeat immediately at start.
    this.tick(this.cursorTimeMs);
    this.emitTelemetry();
  }

  stop(): void {
    this.stopTimer();
    this.releaseAllActiveNotes();
    this.forEachSink((s) => s.allNotesOff());

    this.state = "stopped";
    this.syncStart = false;
    this.queuedSection = null;
    this.queueAtBarBoundary = false;
    this.tickInSection = 0;
    this.eventCursor = 0;
    this.channelMeters = [0, 0, 0, 0, 0, 0, 0, 0];
    this.emitTelemetry();
  }

  toggleSyncStart(): void {
    if (this.state === "stopped") {
      this.syncStart = true;
      this.state = "sync_wait";
    } else if (this.state === "sync_wait") {
      this.syncStart = false;
      this.state = "stopped";
    } else {
      this.syncStart = !this.syncStart;
    }
    this.emitTelemetry();
  }

  selectSection(name: string, immediate = false): void {
    if (!this.sectionMap.has(name)) return;

    if (this.state !== "playing") {
      this.activeSection = name;
      if (isMainSection(name)) this.returnMainSection = name;
      this.queuedSection = null;
      this.queueAtBarBoundary = false;
      this.tickInSection = 0;
      this.eventCursor = 0;
      this.emitTelemetry();
      return;
    }

    if (immediate) {
      this.switchToSection(name, 0);
      this.queuedSection = null;
      this.queueAtBarBoundary = false;
      this.emitTelemetry();
      return;
    }

    // Auto Fill when switching between Main A-D (or re-triggering current Main).
    if (this.autoFill && isMainSection(this.activeSection) && isMainSection(name)) {
      const fillName = MAIN_TO_FILL[name];
      if (fillName && this.sectionMap.has(fillName)) {
        this.returnMainSection = name;
        this.enterFillPreservingPhase(fillName, name);
        this.emitTelemetry();
        return;
      }
    }

    // Remember desired destination Main if coming from Intro/Fill/Break.
    if (isMainSection(name)) {
      this.returnMainSection = name;
    }

    this.queuedSection = name;
    // Queue seamlessly on next bar boundary during Main loops; let Intros/Fills finish naturally.
    this.queueAtBarBoundary = isMainSection(this.activeSection);
    this.emitTelemetry();
  }

  /** Trigger Yamaha Break (`Fill In BA`), returning cleanly to the active Main section. */
  triggerBreak(): void {
    if (!this.sectionMap.has("Fill In BA")) return;

    if (this.state !== "playing") {
      this.activeSection = "Fill In BA";
      this.queuedSection = this.returnMainSection;
      this.queueAtBarBoundary = false;
      this.tickInSection = 0;
      this.eventCursor = 0;
      this.emitTelemetry();
      return;
    }

    const returnTarget = isMainSection(this.activeSection)
      ? this.activeSection
      : this.queuedSection && isMainSection(this.queuedSection)
        ? this.queuedSection
        : this.returnMainSection;

    this.returnMainSection = returnTarget;
    this.enterFillPreservingPhase("Fill In BA", returnTarget);
    this.emitTelemetry();
  }

  setAutoFill(enabled: boolean): void {
    this.autoFill = enabled;
    this.emitTelemetry();
  }

  setTempo(bpm: number): void {
    this.bpm = Math.max(40, Math.min(280, bpm));
    this.emitTelemetry();
  }

  tapTempo(timestampMs?: number): number {
    const t = timestampMs ?? this.now();
    if (
      this.tapTimesMs.length > 0 &&
      t - this.tapTimesMs[this.tapTimesMs.length - 1] > 2500
    ) {
      this.tapTimesMs = [];
    }
    this.tapTimesMs.push(t);
    if (this.tapTimesMs.length > 4) {
      this.tapTimesMs = this.tapTimesMs.slice(-4);
    }
    if (this.tapTimesMs.length >= 2) {
      let sum = 0;
      for (let i = 1; i < this.tapTimesMs.length; i++) {
        sum += this.tapTimesMs[i] - this.tapTimesMs[i - 1];
      }
      const avgMs = sum / (this.tapTimesMs.length - 1);
      if (avgMs > 0) {
        this.bpm = Math.max(40, Math.min(280, Math.round(60_000 / avgMs)));
        this.emitTelemetry();
      }
    }
    return this.bpm;
  }

  setChordMode(mode: ChordRecognitionMode): void {
    this.chordMode = mode;
  }

  /**
   * Set the active accompaniment chord either directly via an `ActiveChord` or
   * via held left-hand MIDI note numbers. Triggers Sync Start when waiting.
   */
  setChord(input: ActiveChord | number[] | null): void {
    const nextChord = Array.isArray(input)
      ? recognizeChord(input, this.chordMode)
      : input;

    if (!nextChord) {
      return;
    }

    const changed =
      nextChord.root !== this.activeChord.root ||
      nextChord.typeIndex !== this.activeChord.typeIndex ||
      nextChord.bass !== this.activeChord.bass;

    this.activeChord = nextChord;

    if (this.state === "sync_wait" && nextChord.typeIndex !== 34) {
      this.start();
      return;
    }

    if (changed && this.state === "playing" && this.acmp) {
      this.handleChordChangeRetrigger();
    }

    this.emitTelemetry();
  }

  setDynamics(value: number): void {
    this.dynamics = Math.max(0, Math.min(127, Math.round(value)));
    this.emitTelemetry();
  }

  setOts(presetIndex: 1 | 2 | 3 | 4): void {
    this.activeOts = Math.max(1, Math.min(4, presetIndex));
    const preset = this.style?.ots_presets.find(
      (p) => p.index === this.activeOts
    );
    if (preset) {
      for (const sx of preset.sysex_events) {
        const bytes = hexToBytes(sx);
        if (bytes.length > 0) this.forEachSink((s) => s.sysex(bytes));
      }
      for (const part of preset.parts) {
        this.forEachSink((sink) => {
          if (sink.setupChannel) {
            sink.setupChannel(part.channel, {
              msb: part.msb,
              lsb: part.lsb,
              pc_midi: part.pc_midi,
              volume: part.volume,
              pan: part.pan,
              expression: part.expression,
              reverb: part.reverb,
              chorus: part.chorus,
              variation: part.variation,
              voice_name: part.voice_name,
            });
          } else {
            sink.controlChange(part.channel, 0, part.msb);
            sink.controlChange(part.channel, 32, part.lsb);
            sink.programChange(part.channel, part.pc_midi);
            sink.controlChange(part.channel, 7, part.volume);
            sink.controlChange(part.channel, 10, part.pan);
            sink.controlChange(part.channel, 11, part.expression);
            sink.controlChange(part.channel, 91, part.reverb);
            sink.controlChange(part.channel, 93, part.chorus);
            sink.controlChange(part.channel, 94, part.variation);
          }
        });
      }
    }
    this.emitTelemetry();
  }

  setChannelMix(ch: number, patch: Partial<ChannelMixState>): void {
    const prev = this.channelMix.get(ch) ?? defaultMix();
    const next: ChannelMixState = { ...prev, ...patch };
    if (patch.volume !== undefined) {
      next.volume = Math.max(0, Math.min(127, Math.round(patch.volume)));
      this.forEachSink((s) => s.controlChange(ch, 7, next.volume));
    }
    if (patch.pan !== undefined) {
      next.pan = Math.max(0, Math.min(127, Math.round(patch.pan)));
      this.forEachSink((s) => s.controlChange(ch, 10, next.pan));
    }
    this.channelMix.set(ch, next);

    // Immediately silence sounding notes on channels that became inaudible.
    for (const stCh of STYLE_CHANNELS) {
      if (!this.isChannelAudible(stCh)) {
        this.releaseChannelNotes(stCh);
      }
    }
    this.emitTelemetry();
  }

  setAcmp(enabled: boolean): void {
    this.acmp = enabled;
    if (!enabled) {
      for (let ch = 10; ch <= 15; ch++) {
        this.releaseChannelNotes(ch);
      }
    }
    this.emitTelemetry();
  }

  getTelemetry(): ArrangerTelemetry {
    const sec = this.sectionMap.get(this.activeSection);
    const tpb = this.getTicksPerBar();
    const ticksPerBeat = this.getTicksPerBeat();
    const totalBars = sec
      ? sec.bars > 0
        ? sec.bars
        : Math.max(1, Math.round(this.getSectionLength(sec) / tpb))
      : 1;
    const bar = Math.min(totalBars, Math.floor(this.tickInSection / tpb) + 1);
    const tickInBar = this.tickInSection % tpb;
    const beat = Math.floor(tickInBar / ticksPerBeat) + 1;

    return {
      state: this.state,
      activeSection: this.activeSection,
      queuedSection: this.queuedSection,
      bar,
      beat,
      tickInSection: this.tickInSection,
      totalBars,
      bpm: this.bpm,
      activeChord: { ...this.activeChord },
      channelMeters: [...this.channelMeters],
      activeOts: this.activeOts,
      autoFill: this.autoFill,
      syncStart: this.syncStart,
      acmp: this.acmp,
    };
  }

  destroy(): void {
    this.stop();
    this.sinks.clear();
    this.telemetryListeners.clear();
  }

  // -------------------------------------------------------------------------
  // Lookahead Scheduler (callable deterministically in tests)
  // -------------------------------------------------------------------------

  /** Advance the lookahead scheduler up to `nowMs + lookaheadMs`. */
  tick(nowMs?: number): void {
    if (this.state !== "playing" || !this.style) return;

    const currentNow = nowMs ?? this.now();
    // Decay meters on each scheduler pass.
    for (let i = 0; i < this.channelMeters.length; i++) {
      this.channelMeters[i] =
        this.channelMeters[i] < 0.01 ? 0 : this.channelMeters[i] * 0.88;
    }

    // Clamp catch-up only after long browser tab suspension (> 10s).
    if (currentNow - this.cursorTimeMs > 10_000) {
      this.cursorTimeMs = currentNow;
    }

    const horizonMs = currentNow + this.lookaheadMs;
    let safety = 0;

    while (this.state === "playing" && this.cursorTimeMs <= horizonMs) {
      if (++safety > 50_000) break;

      const sec = this.sectionMap.get(this.activeSection);
      if (!sec) {
        this.stop();
        return;
      }

      const tpb = this.getTicksPerBar();
      const secLen = this.getSectionLength(sec);
      if (secLen <= 0) {
        this.stop();
        return;
      }

      const events = this.sortedEventsMap.get(this.activeSection) ?? [];
      const msPerTick = 60_000 / (this.bpm * this.style.ppq);

      // Next bar boundary strictly ahead of tickInSection.
      const nextBarTick = Math.min(
        secLen,
        (Math.floor(this.tickInSection / tpb) + 1) * tpb
      );

      // Find next event at or after tickInSection.
      while (
        this.eventCursor < events.length &&
        events[this.eventCursor].tick < this.tickInSection
      ) {
        this.eventCursor += 1;
      }

      const nextEvTick =
        this.eventCursor < events.length
          ? events[this.eventCursor].tick
          : Infinity;

      const targetTick = Math.min(nextEvTick, nextBarTick, secLen);
      const dtMs = Math.max(0, targetTick - this.tickInSection) * msPerTick;

      if (this.cursorTimeMs + dtMs > horizonMs) {
        break;
      }

      this.cursorTimeMs += dtMs;
      this.tickInSection = targetTick;

      // Dispatch all events at this exact tick.
      while (
        this.eventCursor < events.length &&
        events[this.eventCursor].tick === this.tickInSection
      ) {
        this.dispatchEvent(events[this.eventCursor], this.activeSection);
        this.eventCursor += 1;
      }

      // Check end-of-section transition.
      if (this.tickInSection >= secLen) {
        this.handleSectionEnd();
        continue;
      }

      // Check mid-section bar-boundary transition (e.g. Main A -> Main B or Ending A).
      if (
        this.tickInSection === nextBarTick &&
        this.queuedSection !== null &&
        this.queueAtBarBoundary
      ) {
        const nextSec = this.queuedSection;
        this.queuedSection = null;
        this.queueAtBarBoundary = false;
        this.switchToSection(nextSec, 0);
      }
    }

    this.emitTelemetry();
  }

  // -------------------------------------------------------------------------
  // Internal transition & MIDI dispatch helpers
  // -------------------------------------------------------------------------

  private getTicksPerBar(): number {
    if (!this.style) return 7680;
    return ticksPerBar(
      this.style.time_sig_num,
      this.style.time_sig_denom,
      this.style.ppq
    );
  }

  private getTicksPerBeat(): number {
    if (!this.style) return 1920;
    const denom = this.style.time_sig_denom;
    const ppq = this.style.ppq;
    // Compound meter (6/8, 9/8, 12/8): beat is dotted quarter (3 eighth notes).
    if (denom === 8 && this.style.time_sig_num % 3 === 0) {
      return Math.round(ppq * 1.5);
    }
    return Math.round(ppq * (4 / denom));
  }

  private getSectionLength(sec: StyleSection): number {
    if (sec.length_ticks != null && sec.length_ticks > 0) {
      return sec.length_ticks;
    }
    return Math.max(0, sec.bars * this.getTicksPerBar());
  }

  private findFirstSection(candidates: string[]): string | undefined {
    return candidates.find((c) => this.sectionMap.has(c));
  }

  private enterFillPreservingPhase(fillName: string, destinationMain: string): void {
    const fillSec = this.sectionMap.get(fillName);
    if (!fillSec) return;
    const tpb = this.getTicksPerBar();
    const fillLen = this.getSectionLength(fillSec);
    const barOffset = this.tickInSection % tpb;
    const startTick = barOffset < fillLen ? barOffset : 0;

    this.switchToSection(fillName, startTick);
    this.queuedSection = destinationMain;
    this.queueAtBarBoundary = false;
  }

  private switchToSection(nextName: string, startTick: number): void {
    this.releaseAllActiveNotes();
    this.activeSection = nextName;
    if (isMainSection(nextName)) {
      this.returnMainSection = nextName;
    }
    this.tickInSection = startTick;
    const events = this.sortedEventsMap.get(nextName) ?? [];
    let idx = 0;
    while (idx < events.length && events[idx].tick < startTick) {
      idx += 1;
    }
    this.eventCursor = idx;
  }

  private handleSectionEnd(): void {
    const current = this.activeSection;

    if (isEndingSection(current)) {
      this.stop();
      return;
    }

    if (this.queuedSection !== null && this.sectionMap.has(this.queuedSection)) {
      const target = this.queuedSection;
      this.queuedSection = null;
      this.queueAtBarBoundary = false;
      this.switchToSection(target, 0);
      return;
    }

    if (isIntroSection(current)) {
      const nextMain =
        this.findFirstSection([
          this.returnMainSection,
          "Main A",
          "Main B",
          "Main C",
          "Main D",
        ]) ?? this.activeSection;
      this.switchToSection(nextMain, 0);
      return;
    }

    if (isFillSection(current)) {
      const nextMain =
        this.findFirstSection([
          FILL_TO_MAIN[current],
          this.returnMainSection,
          "Main A",
        ]) ?? this.activeSection;
      this.switchToSection(nextMain, 0);
      return;
    }

    if (isBreakSection(current)) {
      const nextMain =
        this.findFirstSection([this.returnMainSection, "Main A"]) ??
        this.activeSection;
      this.switchToSection(nextMain, 0);
      return;
    }

    // Default: loop the active Main section smoothly.
    this.switchToSection(current, 0);
  }

  private isDrumChannel(ch: number): boolean {
    if (ch === 8 || ch === 9) return true;
    const setup = this.style?.channels.find((c) => c.channel === ch);
    return setup?.is_drum ?? false;
  }

  private isChannelAudible(ch: number): boolean {
    if (ch < 8 || ch > 15) return true;
    if (!this.acmp && ch >= 10 && ch <= 15) return false;

    const mix = this.channelMix.get(ch);
    if (!mix) return true;
    if (mix.muted) return false;

    let anySolo = false;
    for (const c of this.channelMix.values()) {
      if (c.solo) {
        anySolo = true;
        break;
      }
    }
    if (anySolo) return mix.solo;
    return true;
  }

  private scaleVelocity(vel: number): number {
    if (this.dynamics <= 0) return 0;
    return Math.max(1, Math.min(127, Math.round(vel * (this.dynamics / 127))));
  }

  private getRuleForChannel(
    sectionName: string,
    channel: number
  ): CASMRule | undefined {
    if (!this.style) return undefined;
    return resolveEffectiveRule(this.style, sectionName, channel);
  }

  private getRetriggerRule(rule: CASMRule | undefined, note: number): RetriggerRule {
    if (!rule) return "pitch-shift";
    if (note < rule.lowest_note_of_middle) return rule.low.retrigger_rule;
    if (note > rule.highest_note_of_middle) return rule.high.retrigger_rule;
    return rule.middle.retrigger_rule;
  }

  private dispatchEvent(ev: StyleEvent, sectionName: string): void {
    const ch = ev.channel;

    switch (ev.event_type) {
      case "note_on": {
        if (ch == null || ev.note == null) return;
        const rawVel = ev.velocity ?? 100;
        if (rawVel === 0) {
          this.releaseNote(ch, ev.note);
          return;
        }
        if (!this.isChannelAudible(ch)) return;

        const isDrum = this.isDrumChannel(ch);
        const rule = this.getRuleForChannel(sectionName, ch);
        const transposed = this.acmp || isDrum
          ? transposeEventNote(
              ev.note,
              rawVel,
              ch,
              sectionName,
              rule,
              this.activeChord,
              isDrum
            )
          : { note: ev.note, velocity: rawVel };

        if (!transposed) return;
        const scaledVel = this.scaleVelocity(transposed.velocity);
        if (scaledVel <= 0) return;

        const key = `${ch}:${ev.note}`;
        let stack = this.activeNotes.get(key);
        if (!stack) {
          stack = [];
          this.activeNotes.set(key, stack);
        }
        stack.push({
          channel: ch,
          origNote: ev.note,
          soundedNote: transposed.note,
          velocity: rawVel,
          isDrum,
          retriggerRule: this.getRetriggerRule(rule, ev.note),
        });

        this.forEachSink((s) => s.noteOn(ch, transposed.note, scaledVel));
        if (ch >= 8 && ch <= 15) {
          const idx = ch - 8;
          this.channelMeters[idx] = Math.max(
            this.channelMeters[idx],
            scaledVel / 127
          );
        }
        return;
      }

      case "note_off": {
        if (ch == null || ev.note == null) return;
        this.releaseNote(ch, ev.note);
        return;
      }

      case "cc": {
        if (ch == null || ev.controller == null || ev.value == null) return;
        this.forEachSink((s) => s.controlChange(ch, ev.controller!, ev.value!));
        return;
      }

      case "pc": {
        if (ch == null || ev.value == null) return;
        this.forEachSink((s) => s.programChange(ch, ev.value!));
        return;
      }

      case "pitch_bend": {
        if (ch == null || ev.value == null) return;
        this.forEachSink((s) => s.pitchBend(ch, ev.value!));
        return;
      }

      case "sysex": {
        if (!ev.sysex_data) return;
        const bytes = hexToBytes(ev.sysex_data);
        if (bytes.length > 0) this.forEachSink((s) => s.sysex(bytes));
        return;
      }

      default:
        return;
    }
  }

  private handleChordChangeRetrigger(): void {
    const entriesToProcess: ActiveNoteEntry[] = [];
    for (const stack of this.activeNotes.values()) {
      for (const entry of stack) {
        if (!entry.isDrum) entriesToProcess.push(entry);
      }
    }

    for (const entry of entriesToProcess) {
      const rule = this.getRuleForChannel(this.activeSection, entry.channel);
      if (entry.retriggerRule === "stop") {
        this.removeNoteEntry(entry);
        this.forEachSink((s) => s.noteOff(entry.channel, entry.soundedNote));
        continue;
      }

      const sourceNote =
        entry.retriggerRule === "pitch-shift-to-root" ||
        entry.retriggerRule === "retrigger-to-root"
          ? (() => {
              const srcKey = rule?.source_chord_key ?? 0;
              const octave = Math.floor(entry.origNote / 12);
              return Math.max(0, Math.min(127, octave * 12 + srcKey));
            })()
          : entry.origNote;

      const transposed = transposeEventNote(
        sourceNote,
        entry.velocity,
        entry.channel,
        this.activeSection,
        rule,
        this.activeChord,
        false
      );

      if (!transposed) {
        this.removeNoteEntry(entry);
        this.forEachSink((s) => s.noteOff(entry.channel, entry.soundedNote));
        continue;
      }

      if (transposed.note === entry.soundedNote && (
        entry.retriggerRule === "pitch-shift" ||
        entry.retriggerRule === "pitch-shift-to-root"
      )) {
        continue;
      }

      this.forEachSink((s) => s.noteOff(entry.channel, entry.soundedNote));
      entry.soundedNote = transposed.note;
      const isRetrigger =
        entry.retriggerRule === "retrigger" ||
        entry.retriggerRule === "retrigger-to-root" ||
        entry.retriggerRule === "note-generator";
      const baseVel = isRetrigger
        ? transposed.velocity
        : Math.max(1, Math.round(transposed.velocity * 0.85));
      const scaledVel = this.scaleVelocity(baseVel);
      if (scaledVel > 0 && this.isChannelAudible(entry.channel)) {
        this.forEachSink((s) =>
          s.noteOn(entry.channel, entry.soundedNote, scaledVel)
        );
      } else {
        this.removeNoteEntry(entry);
      }
    }
  }

  private removeNoteEntry(target: ActiveNoteEntry): void {
    const key = `${target.channel}:${target.origNote}`;
    const stack = this.activeNotes.get(key);
    if (!stack) return;
    const idx = stack.indexOf(target);
    if (idx !== -1) stack.splice(idx, 1);
    if (stack.length === 0) this.activeNotes.delete(key);
  }

  private releaseNote(ch: number, origNote: number): void {
    const key = `${ch}:${origNote}`;
    const stack = this.activeNotes.get(key);
    if (!stack || stack.length === 0) return;
    const entry = stack.shift()!;
    if (stack.length === 0) this.activeNotes.delete(key);
    this.forEachSink((s) => s.noteOff(ch, entry.soundedNote));
  }

  private releaseChannelNotes(ch: number): void {
    for (const [key, stack] of [...this.activeNotes.entries()]) {
      if (!key.startsWith(`${ch}:`)) continue;
      for (const entry of stack) {
        this.forEachSink((s) => s.noteOff(entry.channel, entry.soundedNote));
      }
      this.activeNotes.delete(key);
    }
  }

  private releaseAllActiveNotes(): void {
    for (const stack of this.activeNotes.values()) {
      for (const entry of stack) {
        this.forEachSink((s) => s.noteOff(entry.channel, entry.soundedNote));
      }
    }
    this.activeNotes.clear();
  }

  private stopTimer(): void {
    if (this.timerHandle !== null) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = null;
    }
  }

  private forEachSink(fn: (sink: MidiSink) => void): void {
    for (const sink of this.sinks) {
      fn(sink);
    }
  }

  private emitTelemetry(): void {
    if (this.telemetryListeners.size === 0) return;
    const t = this.getTelemetry();
    for (const listener of this.telemetryListeners) {
      listener(t);
    }
  }
}
