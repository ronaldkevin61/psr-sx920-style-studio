/**
 * Bidirectional Web MIDI API wrapper for Yamaha PSR-SX920 hardware control.
 *
 * - Safe in environments without navigator.requestMIDIAccess (Safari, iOS, jsdom).
 * - Requests { sysex: true }, automatically falling back to { sysex: false }.
 * - Hot-plug statechange handling + auto-prioritization of /psr.?sx920|yamaha/i.
 * - Tracks held left-hand chord-recognition notes strictly below splitPoint (default 54 / F#2).
 */

export const XG_SYSTEM_ON_SYSEX = new Uint8Array([
  0xf0, 0x43, 0x10, 0x4c, 0x00, 0x00, 0x7e, 0x00, 0xf7,
]);

export const DEFAULT_SPLIT_POINT = 54; // F#2 (Yamaha MIDI note 54)

const SX920_RE = /psr.?sx920/i;
const YAMAHA_RE = /psr.?sx920|yamaha/i;

export interface MidiPortSummary {
  id: string;
  name: string;
  manufacturer: string;
  state: string;
}

export interface WebMidiState {
  supported: boolean;
  connected: boolean;
  sysexEnabled: boolean;
  inputs: MidiPortSummary[];
  outputs: MidiPortSummary[];
  selectedInputId: string | null;
  selectedOutputId: string | null;
  splitPoint: number;
  thruEnabled: boolean;
  leftHandNotes: number[];
  error: string | null;
}

export interface MidiChannelSetupOptions {
  msb?: number;
  lsb?: number;
  pc_midi?: number;
  pcMidi?: number;
  volume?: number;
  pan?: number;
  expression?: number;
  reverb?: number;
  chorus?: number;
  variation?: number;
  is_drum?: boolean;
  isDrum?: boolean;
  voice_name?: string;
  voiceName?: string;
}

export interface MidiActivityEvent {
  direction: "in" | "out";
  data: Uint8Array;
  timestamp: number;
}

export interface AuditionVoiceTarget {
  msb: number;
  lsb: number;
  pc_midi: number;
  name?: string;
  category?: string;
}

type StateListener = (state: WebMidiState) => void;
type LeftHandNotesListener = (notes: number[]) => void;
type ActivityListener = (event: MidiActivityEvent) => void;

function clamp7(val: number): number {
  return Math.max(0, Math.min(127, Math.round(val)));
}

function clamp14(val: number): number {
  return Math.max(0, Math.min(16383, Math.round(val)));
}

function scorePortName(name: string): number {
  if (SX920_RE.test(name)) return 2;
  if (YAMAHA_RE.test(name)) return 1;
  return 0;
}

function pickPreferredPort<T extends { id: string; name?: string | null }>(
  ports: T[],
  currentId: string | null
): T | null {
  if (ports.length === 0) return null;
  if (currentId) {
    const existing = ports.find((p) => p.id === currentId);
    if (existing) return existing;
  }
  let best = ports[0];
  let bestScore = scorePortName(best.name ?? "");
  for (let i = 1; i < ports.length; i++) {
    const score = scorePortName(ports[i].name ?? "");
    if (score > bestScore) {
      best = ports[i];
      bestScore = score;
    }
  }
  return best;
}

function toPortSummary(port: MIDIInput | MIDIOutput): MidiPortSummary {
  return {
    id: port.id,
    name: port.name ?? "Unknown MIDI Port",
    manufacturer: port.manufacturer ?? "",
    state: port.state ?? "connected",
  };
}

export class WebMidiEngine {
  private midiAccess: MIDIAccess | null = null;
  private selectedInput: MIDIInput | null = null;
  private selectedOutput: MIDIOutput | null = null;
  private heldLeftHandNotes = new Set<number>();
  private heldNotesByChannel = new Map<number, Set<number>>();
  private activeTimers = new Set<ReturnType<typeof setTimeout>>();

  private stateListeners = new Set<StateListener>();
  private leftHandListeners = new Set<LeftHandNotesListener>();
  private activityListeners = new Set<ActivityListener>();

  private state: WebMidiState = {
    supported: this.checkSupport(),
    connected: false,
    sysexEnabled: false,
    inputs: [],
    outputs: [],
    selectedInputId: null,
    selectedOutputId: null,
    splitPoint: DEFAULT_SPLIT_POINT,
    thruEnabled: false,
    leftHandNotes: [],
    error: null,
  };

  private checkSupport(): boolean {
    return typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function";
  }

  getState(): WebMidiState {
    return {
      ...this.state,
      inputs: [...this.state.inputs],
      outputs: [...this.state.outputs],
      leftHandNotes: [...this.state.leftHandNotes],
    };
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.getState());
    return () => this.stateListeners.delete(listener);
  }

  onLeftHandNotesChange(listener: LeftHandNotesListener): () => void {
    this.leftHandListeners.add(listener);
    return () => this.leftHandListeners.delete(listener);
  }

  onMidiActivity(listener: ActivityListener): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  async connect(requestSysex = true): Promise<WebMidiState> {
    if (!this.checkSupport()) {
      this.state = {
        ...this.state,
        supported: false,
        connected: false,
        sysexEnabled: false,
        error: "Web MIDI API is not supported in this browser.",
      };
      this.emitState();
      return this.getState();
    }

    let access: MIDIAccess;
    let sysexEnabled = false;

    if (requestSysex) {
      try {
        access = await navigator.requestMIDIAccess({ sysex: true });
        sysexEnabled = Boolean((access as { sysexEnabled?: boolean }).sysexEnabled ?? true);
      } catch {
        // Fallback when user or browser denies SysEx permission.
        try {
          access = await navigator.requestMIDIAccess({ sysex: false });
          sysexEnabled = false;
        } catch (err) {
          this.state = {
            ...this.state,
            supported: true,
            connected: false,
            sysexEnabled: false,
            error: err instanceof Error ? err.message : String(err),
          };
          this.emitState();
          return this.getState();
        }
      }
    } else {
      try {
        access = await navigator.requestMIDIAccess({ sysex: false });
        sysexEnabled = false;
      } catch (err) {
        this.state = {
          ...this.state,
          supported: true,
          connected: false,
          sysexEnabled: false,
          error: err instanceof Error ? err.message : String(err),
        };
        this.emitState();
        return this.getState();
      }
    }

    this.detachAccess();
    this.midiAccess = access;
    this.midiAccess.onstatechange = () => this.syncPorts();
    this.state = {
      ...this.state,
      supported: true,
      connected: true,
      sysexEnabled,
      error: null,
    };
    this.syncPorts();
    return this.getState();
  }

  disconnect(): void {
    this.clearTimers();
    this.detachAccess();
    this.heldLeftHandNotes.clear();
    this.heldNotesByChannel.clear();
    this.state = {
      ...this.state,
      connected: false,
      sysexEnabled: false,
      inputs: [],
      outputs: [],
      selectedInputId: null,
      selectedOutputId: null,
      leftHandNotes: [],
    };
    this.emitLeftHandNotes();
    this.emitState();
  }

  selectInput(id: string | null): void {
    if (this.selectedInput) {
      this.selectedInput.onmidimessage = null;
    }
    this.selectedInput = null;
    if (id && this.midiAccess) {
      const port = Array.from(this.midiAccess.inputs.values()).find((p) => p.id === id) ?? null;
      if (port) {
        this.selectedInput = port;
        this.selectedInput.onmidimessage = (evt) => this.handleMidiMessage(evt);
      }
    }
    this.heldLeftHandNotes.clear();
    this.heldNotesByChannel.clear();
    this.state = {
      ...this.state,
      selectedInputId: this.selectedInput?.id ?? null,
      leftHandNotes: [],
    };
    this.emitLeftHandNotes();
    this.emitState();
  }

  selectOutput(id: string | null): void {
    this.selectedOutput = null;
    if (id && this.midiAccess) {
      this.selectedOutput =
        Array.from(this.midiAccess.outputs.values()).find((p) => p.id === id) ?? null;
    }
    this.state = {
      ...this.state,
      selectedOutputId: this.selectedOutput?.id ?? null,
    };
    this.emitState();
  }

  setSplitPoint(midiNote: number): void {
    const next = clamp7(midiNote);
    if (next === this.state.splitPoint) return;
    this.state = { ...this.state, splitPoint: next };
    this.recomputeLeftHandNotes();
    this.emitState();
  }

  setThruEnabled(enabled: boolean): void {
    this.state = { ...this.state, thruEnabled: enabled };
    this.emitState();
  }

  // ---- MidiSink-compatible MIDI Out API ----

  noteOn(channel: number, note: number, velocity: number): void {
    const ch = channel & 0x0f;
    this.sendRaw([0x90 | ch, clamp7(note), clamp7(velocity)]);
  }

  noteOff(channel: number, note: number): void {
    const ch = channel & 0x0f;
    this.sendRaw([0x80 | ch, clamp7(note), 0]);
  }

  controlChange(channel: number, cc: number, value: number): void {
    const ch = channel & 0x0f;
    this.sendRaw([0xb0 | ch, clamp7(cc), clamp7(value)]);
  }

  programChange(channel: number, pc: number): void {
    const ch = channel & 0x0f;
    this.sendRaw([0xc0 | ch, clamp7(pc)]);
  }

  pitchBend(channel: number, value14bit: number): void {
    const ch = channel & 0x0f;
    const v = clamp14(value14bit);
    this.sendRaw([0xe0 | ch, v & 0x7f, (v >> 7) & 0x7f]);
  }

  sysex(bytes: Uint8Array | number[]): void {
    if (!this.state.sysexEnabled) return;
    const raw = Array.from(bytes, (b) => b & 0xff);
    if (raw.length === 0) return;
    if (raw[0] !== 0xf0) raw.unshift(0xf0);
    if (raw[raw.length - 1] !== 0xf7) raw.push(0xf7);
    this.sendRaw(raw);
  }

  sendXgSystemOn(): void {
    this.sysex(XG_SYSTEM_ON_SYSEX);
  }

  allNotesOff(): void {
    this.clearTimers();
    for (let ch = 0; ch < 16; ch++) {
      this.controlChange(ch, 123, 0);
      this.controlChange(ch, 120, 0);
    }
  }

  setupChannel(channel: number, opts: MidiChannelSetupOptions): void {
    const ch = channel & 0x0f;
    const pcMidi = opts.pc_midi ?? opts.pcMidi;
    if (opts.msb !== undefined) this.controlChange(ch, 0, opts.msb);
    if (opts.lsb !== undefined) this.controlChange(ch, 32, opts.lsb);
    if (pcMidi !== undefined) this.programChange(ch, pcMidi);
    if (opts.volume !== undefined) this.controlChange(ch, 7, opts.volume);
    if (opts.pan !== undefined) this.controlChange(ch, 10, opts.pan);
    if (opts.expression !== undefined) this.controlChange(ch, 11, opts.expression);
    if (opts.reverb !== undefined) this.controlChange(ch, 91, opts.reverb);
    if (opts.chorus !== undefined) this.controlChange(ch, 93, opts.chorus);
    if (opts.variation !== undefined) this.controlChange(ch, 94, opts.variation);
  }

  auditionVoice(voice: AuditionVoiceTarget, isDrum = false): void {
    if (!this.selectedOutput) return;
    this.clearTimers();
    const channel = isDrum ? 9 : 0;
    this.setupChannel(channel, {
      msb: voice.msb,
      lsb: voice.lsb,
      pcMidi: voice.pc_midi,
      volume: 108,
      expression: 120,
      reverb: 48,
      isDrum,
    });

    if (isDrum) {
      const pattern = [
        { note: 36, vel: 106, at: 0, dur: 140 },
        { note: 42, vel: 82, at: 180, dur: 90 },
        { note: 38, vel: 100, at: 360, dur: 120 },
        { note: 42, vel: 86, at: 540, dur: 90 },
      ];
      for (const hit of pattern) {
        this.schedule(() => {
          this.noteOn(channel, hit.note, hit.vel);
          this.schedule(() => this.noteOff(channel, hit.note), hit.dur);
        }, hit.at);
      }
      return;
    }

    const arp = [60, 64, 67, 72];
    arp.forEach((note, idx) => {
      const at = idx * 130;
      this.schedule(() => {
        this.noteOn(channel, note, 98);
        this.schedule(() => this.noteOff(channel, note), 480);
      }, at);
    });
  }

  auditionDrumNote(kit: AuditionVoiceTarget, noteNum: number, velocity = 108): void {
    if (!this.selectedOutput) return;
    const channel = 9;
    this.setupChannel(channel, {
      msb: kit.msb,
      lsb: kit.lsb,
      pcMidi: kit.pc_midi,
      volume: 112,
      expression: 127,
      isDrum: true,
    });
    const note = clamp7(noteNum);
    this.noteOn(channel, note, clamp7(velocity));
    this.schedule(() => this.noteOff(channel, note), 320);
  }

  // ---- Internals ----

  private sendRaw(bytes: number[]): void {
    const out = this.selectedOutput;
    if (!out) return;
    out.send(bytes);
    this.emitActivity("out", new Uint8Array(bytes));
  }

  private schedule(fn: () => void, delayMs: number): void {
    if (delayMs <= 0) {
      fn();
      return;
    }
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      fn();
    }, delayMs);
    this.activeTimers.add(timer);
  }

  private clearTimers(): void {
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }

  private detachAccess(): void {
    if (this.selectedInput) {
      this.selectedInput.onmidimessage = null;
      this.selectedInput = null;
    }
    this.selectedOutput = null;
    if (this.midiAccess) {
      this.midiAccess.onstatechange = null;
      this.midiAccess = null;
    }
  }

  private syncPorts(): void {
    if (!this.midiAccess) return;
    const rawInputs = Array.from(this.midiAccess.inputs.values());
    const rawOutputs = Array.from(this.midiAccess.outputs.values());

    const preferredInput = pickPreferredPort(rawInputs, this.state.selectedInputId);
    const preferredOutput = pickPreferredPort(rawOutputs, this.state.selectedOutputId);

    if (this.selectedInput && this.selectedInput.id !== preferredInput?.id) {
      this.selectedInput.onmidimessage = null;
    }
    this.selectedInput = preferredInput;
    if (this.selectedInput) {
      this.selectedInput.onmidimessage = (evt) => this.handleMidiMessage(evt);
    }
    this.selectedOutput = preferredOutput;

    this.state = {
      ...this.state,
      inputs: rawInputs.map(toPortSummary),
      outputs: rawOutputs.map(toPortSummary),
      selectedInputId: this.selectedInput?.id ?? null,
      selectedOutputId: this.selectedOutput?.id ?? null,
    };
    this.emitState();
  }

  private handleMidiMessage(event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length === 0) return;

    this.emitActivity("in", new Uint8Array(data));

    const status = data[0];
    const type = status & 0xf0;
    const channel = status & 0x0f;

    if (type === 0x90 && data.length >= 3) {
      const note = clamp7(data[1]);
      const vel = data[2];
      const chSet = this.heldNotesByChannel.get(channel) ?? new Set<number>();
      if (vel > 0) {
        chSet.add(note);
        this.heldNotesByChannel.set(channel, chSet);
      } else {
        chSet.delete(note);
      }
      this.recomputeLeftHandNotes();
    } else if (type === 0x80 && data.length >= 2) {
      const note = clamp7(data[1]);
      this.heldNotesByChannel.get(channel)?.delete(note);
      this.recomputeLeftHandNotes();
    } else if (type === 0xb0 && data.length >= 2 && (data[1] === 123 || data[1] === 120)) {
      this.heldNotesByChannel.get(channel)?.clear();
      this.recomputeLeftHandNotes();
    }

    if (this.state.thruEnabled && status < 0xf8 && this.selectedOutput) {
      this.sendRaw(Array.from(data));
    }
  }

  private recomputeLeftHandNotes(): void {
    const next = new Set<number>();
    for (const notes of this.heldNotesByChannel.values()) {
      for (const note of notes) {
        if (note < this.state.splitPoint) {
          next.add(note);
        }
      }
    }
    const prevSorted = Array.from(this.heldLeftHandNotes).sort((a, b) => a - b);
    const nextSorted = Array.from(next).sort((a, b) => a - b);
    if (
      prevSorted.length === nextSorted.length &&
      prevSorted.every((n, i) => n === nextSorted[i])
    ) {
      return;
    }
    this.heldLeftHandNotes = next;
    this.state = { ...this.state, leftHandNotes: nextSorted };
    this.emitLeftHandNotes();
    this.emitState();
  }

  private emitState(): void {
    const snap = this.getState();
    for (const listener of this.stateListeners) {
      listener(snap);
    }
  }

  private emitLeftHandNotes(): void {
    const notes = [...this.state.leftHandNotes];
    for (const listener of this.leftHandListeners) {
      listener(notes);
    }
  }

  private emitActivity(direction: "in" | "out", data: Uint8Array): void {
    if (this.activityListeners.size === 0) return;
    const evt: MidiActivityEvent = { direction, data, timestamp: Date.now() };
    for (const listener of this.activityListeners) {
      listener(evt);
    }
  }
}

export const webMidiEngine = new WebMidiEngine();
