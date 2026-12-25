/**
 * Hybrid browser audio engine built on spessasynth_lib v4 (WorkletSynthesizer)
 * with:
 * - Lazy loading of MIT MuseScore_General_Lite (`gm.sf3`) on user gesture only
 * - Progress tracking (bytes loaded / total / ratio) and status machine
 * - Drop-in custom `.sf2` / `.sf3` SoundFont loading
 * - Zero-dependency WebAudio fallback synth + basic drum kit for instant playback
 * - Automatic routing of Yamaha IndianKit (MSB 126 / PC_midi 114) to IndianPercSynth
 * - Smart Yamaha MSB/LSB/PC -> GM Program mapping for rich browser auditioning
 */

import { WorkletSynthesizer } from "spessasynth_lib";
import {
  IndianPercSynth,
  isIndianKitProgram,
  lookupIndianKitNote,
} from "./indianPercSynth";

export type AudioEngineStatus = "idle" | "loading" | "ready" | "fallback" | "error";

export interface AudioEngineState {
  status: AudioEngineStatus;
  progressLoaded: number;
  progressTotal: number;
  progressRatio: number;
  activeSoundFontName: string;
  errorMessage: string | null;
  masterVolume: number;
  isAudioUnlocked: boolean;
  isWorkletSupported: boolean;
}

export interface ChannelSetupOptions {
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
  isIndianKit?: boolean;
  voice_name?: string;
  voiceName?: string;
}

export interface GmProgramMapping {
  gmProgram: number;
  isDrum: boolean;
  isIndianKit: boolean;
  family: string;
}

export interface AuditionVoiceTarget {
  msb: number;
  lsb: number;
  pc_midi: number;
  name?: string;
  category?: string;
  voice_type?: string;
}

interface ChannelState {
  msb: number;
  lsb: number;
  pcMidi: number;
  volume: number;
  pan: number;
  expression: number;
  reverb: number;
  chorus: number;
  variation: number;
  pitchBend: number;
  isDrum: boolean;
  isIndianKit: boolean;
  gmProgram: number;
  family: string;
  voiceName?: string;
}

interface FallbackVoice {
  stop: () => void;
}

type StateListener = (state: AudioEngineState) => void;

const EXACT_YAMAHA_TO_GM: Readonly<Record<string, { gm: number; family: string }>> = {
  // Iconic pianos & E.pianos
  "104:21:0": { gm: 0, family: "piano" }, // CFX ConcertGrand
  "104:10:0": { gm: 0, family: "piano" }, // CFX StageGrand
  "104:9:0": { gm: 0, family: "piano" }, // CFX AmbientGrand
  "104:22:0": { gm: 0, family: "piano" }, // C7 StudioGrand
  "8:39:20": { gm: 4, family: "epiano" }, // 70sSuitcaseWarm1
  "8:41:20": { gm: 4, family: "epiano" }, // 70sSuitcaseClean
  "8:46:20": { gm: 4, family: "epiano" }, // 70sSuitcaseAmped
  "8:47:20": { gm: 4, family: "epiano" }, // 70sSuitcasePhase
  "0:115:89": { gm: 89, family: "pad" }, // NeoWarmPad
  "0:114:20": { gm: 20, family: "organ" }, // Harmonium1
  "0:115:20": { gm: 20, family: "organ" }, // Harmonium2
  "104:0:104": { gm: 104, family: "plucked" }, // Sitar1
  "0:113:104": { gm: 104, family: "plucked" }, // Sitar2
  "8:32:73": { gm: 73, family: "woodwind" }, // OrchestralFlute
  "8:64:48": { gm: 40, family: "strings" }, // S.Art2 JazzViolin
  "12:1:49": { gm: 49, family: "strings" }, // S.Art+ KinoStrings
  // Yamaha MegaVoice bank (MSB 8 / LSB 0)
  "8:0:0": { gm: 24, family: "guitar" }, // NylonGuitar MegaVoice
  "8:0:1": { gm: 25, family: "guitar" }, // SteelGuitar MegaVoice
  "8:32:1": { gm: 25, family: "guitar" }, // SteelGuitar1
  "8:0:2": { gm: 25, family: "guitar" }, // HiStringGuitar
  "8:1:2": { gm: 25, family: "guitar" }, // 12StringGuitar
  "8:0:3": { gm: 27, family: "guitar" }, // CleanGuitar MegaVoice
  "8:0:4": { gm: 29, family: "guitar" }, // OverdriveGuitar MegaVoice
  "8:0:5": { gm: 30, family: "guitar" }, // DistortionGuitar MegaVoice
  "8:0:6": { gm: 26, family: "guitar" }, // JazzGuitar MegaVoice
  "8:0:16": { gm: 32, family: "bass" }, // AcousticBass MegaVoice
  "8:0:17": { gm: 33, family: "bass" }, // ElectricBass MegaVoice
  "8:0:18": { gm: 34, family: "bass" }, // PickBass MegaVoice
  "8:0:19": { gm: 35, family: "bass" }, // FretlessBass MegaVoice
  "8:0:48": { gm: 48, family: "strings" }, // SmallStrings MegaVoice
  "8:0:49": { gm: 49, family: "strings" }, // LargeStrings MegaVoice
  "8:0:51": { gm: 52, family: "choir" }, // MaleVoiceChoir MegaVoice
  "8:0:54": { gm: 52, family: "choir" }, // GospelChoir MegaVoice
  "8:0:56": { gm: 61, family: "brass" }, // Brass MegaVoice
  "8:0:64": { gm: 56, family: "brass" }, // Trumpet MegaVoice
  "8:0:82": { gm: 66, family: "woodwind" }, // TenorSax MegaVoice
};

const NAME_RULES: ReadonlyArray<{ re: RegExp; gm: number; family: string }> = [
  { re: /harmonium/i, gm: 20, family: "organ" },
  { re: /sitar|sarod|veena|tanpura|tambura/i, gm: 104, family: "plucked" },
  { re: /oud|qanoon|kanun/i, gm: 105, family: "plucked" },
  { re: /shamisen/i, gm: 106, family: "plucked" },
  { re: /koto|santoor|dulcimer|zither/i, gm: 107, family: "plucked" },
  { re: /banjo/i, gm: 105, family: "plucked" },
  { re: /shehnai|shanai|nadaswaram/i, gm: 111, family: "woodwind" },
  { re: /bansuri|pan\s*flute|zampona/i, gm: 75, family: "woodwind" },
  { re: /shakuhachi/i, gm: 77, family: "woodwind" },
  { re: /piccolo/i, gm: 72, family: "woodwind" },
  { re: /recorder/i, gm: 74, family: "woodwind" },
  { re: /whistle/i, gm: 78, family: "woodwind" },
  { re: /flute/i, gm: 73, family: "woodwind" },
  { re: /oboe/i, gm: 68, family: "woodwind" },
  { re: /english\s*horn/i, gm: 69, family: "woodwind" },
  { re: /bassoon/i, gm: 70, family: "woodwind" },
  { re: /clarinet/i, gm: 71, family: "woodwind" },
  { re: /soprano\s*sax/i, gm: 64, family: "woodwind" },
  { re: /alto\s*sax/i, gm: 65, family: "woodwind" },
  { re: /baritone\s*sax|bari\s*sax/i, gm: 67, family: "woodwind" },
  { re: /tenor\s*sax|sax/i, gm: 66, family: "woodwind" },
  { re: /suitcase|rhodes|tine|wurlitzer|wurli|epiano|e\.piano|\bep\b/i, gm: 4, family: "epiano" },
  { re: /dx\s*modern|dx\s*ep|fm\s*ep|crystal\s*ep/i, gm: 5, family: "epiano" },
  { re: /harpsichord/i, gm: 6, family: "piano" },
  { re: /clav|clavin/i, gm: 7, family: "piano" },
  { re: /celesta/i, gm: 8, family: "bell" },
  { re: /glock/i, gm: 9, family: "bell" },
  { re: /vibe|vibraphone/i, gm: 11, family: "bell" },
  { re: /marimba/i, gm: 12, family: "bell" },
  { re: /xylophone/i, gm: 13, family: "bell" },
  { re: /kalimba/i, gm: 108, family: "bell" },
  { re: /grand|cfx|c7|upright|honky|piano/i, gm: 0, family: "piano" },
  { re: /accordion|bandoneon|concertina/i, gm: 21, family: "organ" },
  { re: /harmonica/i, gm: 22, family: "organ" },
  { re: /church\s*organ|pipe\s*organ|cathedral|chapel/i, gm: 19, family: "organ" },
  { re: /drawbar|hammond|jazz\s*organ|organ/i, gm: 16, family: "organ" },
  { re: /nylon|spanish|concert\s*guitar|classical\s*guitar/i, gm: 24, family: "guitar" },
  { re: /steel|12\s*str|folk\s*guitar|acoustic\s*guitar|resonator|mandolin/i, gm: 25, family: "guitar" },
  { re: /jazz\s*guitar|hollow/i, gm: 26, family: "guitar" },
  { re: /overdrive|crunch/i, gm: 29, family: "guitar" },
  { re: /distort|metal\s*guitar|power\s*chord/i, gm: 30, family: "guitar" },
  { re: /clean\s*guitar|strat|tele|single\s*coil|funk\s*guitar|pedal\s*steel/i, gm: 27, family: "guitar" },
  { re: /muted\s*guitar|palm\s*mute/i, gm: 28, family: "guitar" },
  { re: /acoustic\s*bass|upright\s*bass/i, gm: 32, family: "bass" },
  { re: /pick\s*bass/i, gm: 34, family: "bass" },
  { re: /fretless/i, gm: 35, family: "bass" },
  { re: /slap\s*bass/i, gm: 36, family: "bass" },
  { re: /synth\s*bass|sub\s*bass/i, gm: 38, family: "bass" },
  { re: /bass/i, gm: 33, family: "bass" },
  { re: /pizzicato|pizz/i, gm: 45, family: "strings" },
  { re: /violin|fiddle/i, gm: 40, family: "strings" },
  { re: /viola/i, gm: 41, family: "strings" },
  { re: /cello/i, gm: 42, family: "strings" },
  { re: /harp/i, gm: 46, family: "plucked" },
  { re: /slow\s*string|kino\s*string|large\s*string|seattle|warm\s*string/i, gm: 49, family: "strings" },
  { re: /string|orch/i, gm: 48, family: "strings" },
  { re: /choir|vocal|scat|aah|ooh|vox|boys\s*choir/i, gm: 52, family: "choir" },
  { re: /trumpet|cornet|flugel/i, gm: 56, family: "brass" },
  { re: /trombone/i, gm: 57, family: "brass" },
  { re: /tuba/i, gm: 58, family: "brass" },
  { re: /french\s*horn|\bhorn/i, gm: 60, family: "brass" },
  { re: /brass/i, gm: 61, family: "brass" },
  { re: /warm\s*pad|neowarm|analog\s*pad|atmosphere|shimmer|halo/i, gm: 89, family: "pad" },
  { re: /pad|sweep|bowed|glass/i, gm: 88, family: "pad" },
  { re: /square\s*lead/i, gm: 80, family: "lead" },
  { re: /saw\s*lead|lead/i, gm: 81, family: "lead" },
];

function familyFromGmProgram(gm: number): string {
  if (gm <= 7) return "piano";
  if (gm <= 15) return "bell";
  if (gm <= 23) return "organ";
  if (gm <= 31) return "guitar";
  if (gm <= 39) return "bass";
  if (gm <= 51) return "strings";
  if (gm <= 55) return "choir";
  if (gm <= 63) return "brass";
  if (gm <= 79) return "woodwind";
  if (gm <= 87) return "lead";
  if (gm <= 95) return "pad";
  if (gm <= 111) return "plucked";
  return "synth";
}

function clamp7(val: number): number {
  return Math.max(0, Math.min(127, Math.round(val)));
}

function clamp14(val: number): number {
  return Math.max(0, Math.min(16383, Math.round(val)));
}

function midiToFreq(note: number, pitchBend14 = 8192): number {
  const bendSemis = ((pitchBend14 - 8192) / 8192) * 2;
  return 440 * Math.pow(2, (note + bendSemis - 69) / 12);
}

/**
 * Map a Yamaha PSR-SX920 `(MSB, LSB, pcMidi, voiceName?, isDrum?)` tuple
 * to the closest General MIDI program for the browser SoundFont while
 * flagging drum and IndianKit channels accurately.
 */
export function mapYamahaToGmProgram(
  msb: number,
  lsb: number,
  pcMidi: number,
  voiceName?: string,
  isDrum?: boolean
): GmProgramMapping {
  const m = clamp7(msb);
  const l = clamp7(lsb);
  const p = clamp7(pcMidi);

  const drumDetected =
    Boolean(isDrum) ||
    m === 127 ||
    m === 126 ||
    m === 120 ||
    Boolean(voiceName && /\b(drum\s*kit|sfx\s*kit|indiankit|standardkit)\b/i.test(voiceName));

  if (drumDetected) {
    const indian = isIndianKitProgram(m, l, p, voiceName);
    return {
      gmProgram: 0,
      isDrum: true,
      isIndianKit: indian,
      family: indian ? "indian_drums" : "drums",
    };
  }

  const exact = EXACT_YAMAHA_TO_GM[`${m}:${l}:${p}`];
  if (exact) {
    return {
      gmProgram: exact.gm,
      isDrum: false,
      isIndianKit: false,
      family: exact.family,
    };
  }

  if (voiceName) {
    for (const rule of NAME_RULES) {
      if (rule.re.test(voiceName)) {
        return {
          gmProgram: rule.gm,
          isDrum: false,
          isIndianKit: false,
          family: rule.family,
        };
      }
    }
  }

  return {
    gmProgram: p,
    isDrum: false,
    isIndianKit: false,
    family: familyFromGmProgram(p),
  };
}

function getBaseUrl(): string {
  const env = import.meta.env as { BASE_URL?: string } | undefined;
  const base = env?.BASE_URL ?? "./";
  return base.endsWith("/") ? base : `${base}/`;
}

function makeDefaultChannel(ch: number): ChannelState {
  const isDrum = ch === 9;
  return {
    msb: isDrum ? 127 : 0,
    lsb: 0,
    pcMidi: 0,
    volume: 100,
    pan: 64,
    expression: 127,
    reverb: 40,
    chorus: 0,
    variation: 0,
    pitchBend: 8192,
    isDrum,
    isIndianKit: false,
    gmProgram: 0,
    family: isDrum ? "drums" : "piano",
  };
}

function isAudioWorkletCapable(ctx: BaseAudioContext): boolean {
  return (
    typeof AudioWorkletNode !== "undefined" &&
    Boolean(ctx.audioWorklet && typeof ctx.audioWorklet.addModule === "function")
  );
}

function isNodeLikeNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const len = Math.max(1, Math.floor(ctx.sampleRate * 0.6));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  return buf;
}

export class SpessaAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private synth: WorkletSynthesizer | null = null;
  private workletLoaded = false;
  private indianSynth = new IndianPercSynth();
  private fallbackNoise: AudioBuffer | null = null;
  private initPromise: Promise<void> | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  private channels: ChannelState[] = Array.from({ length: 16 }, (_, ch) => makeDefaultChannel(ch));
  private activeFallbackVoices = new Map<string, FallbackVoice>();
  private stateListeners = new Set<StateListener>();

  private state: AudioEngineState = {
    status: "idle",
    progressLoaded: 0,
    progressTotal: 0,
    progressRatio: 0,
    activeSoundFontName: "None (Instant Synth)",
    errorMessage: null,
    masterVolume: 0.85,
    isAudioUnlocked: false,
    isWorkletSupported: typeof AudioWorkletNode !== "undefined",
  };

  getState(): AudioEngineState {
    return { ...this.state };
  }

  onStateChange(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.getState());
    return () => this.stateListeners.delete(listener);
  }

  isIndianKitChannel(channel: number): boolean {
    const ch = channel & 0x0f;
    return this.channels[ch]?.isIndianKit ?? false;
  }

  /**
   * Ensure AudioContext exists and is resumed (safe to call on any user gesture).
   * Immediately activates fallback synthesis and IndianPercSynth so taps sound instantly.
   */
  unlockAudio(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.state.masterVolume;
      this.masterGain.connect(this.ctx.destination);
      this.indianSynth.connect(this.ctx, this.masterGain);
      this.fallbackNoise = isNodeLikeNoiseBuffer(this.ctx);
      this.state = {
        ...this.state,
        isWorkletSupported: isAudioWorkletCapable(this.ctx),
      };
    }

    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {
        // Browsers may block resume outside a direct user gesture.
      });
    }

    if (!this.state.isAudioUnlocked) {
      this.state = { ...this.state, isAudioUnlocked: true };
      this.emitState();
    }

    return this.ctx;
  }

  /**
   * Lazy-load the AudioWorklet and gm.sf3 SoundFont on user gesture.
   * Falls back cleanly to zero-dependency WebAudio synthesis on failure or missing AudioWorklet.
   */
  async initSoundFont(options?: { url?: string; name?: string }): Promise<void> {
    if (this.state.status === "ready") return;
    if (this.initPromise) return this.initPromise;

    const url = options?.url ?? `${getBaseUrl()}soundfonts/gm.sf3`;
    const name = options?.name ?? "MuseScore General Lite (SF3)";

    this.initPromise = (async () => {
      const ctx = this.unlockAudio();
      if (!ctx || !this.masterGain) {
        this.state = {
          ...this.state,
          status: "fallback",
          activeSoundFontName: "Instant WebAudio Synth",
          errorMessage: "AudioContext is unavailable in this environment.",
        };
        this.emitState();
        return;
      }

      if (!isAudioWorkletCapable(ctx)) {
        this.state = {
          ...this.state,
          status: "fallback",
          isWorkletSupported: false,
          activeSoundFontName: "Instant WebAudio Synth",
          errorMessage: "AudioWorklet is unavailable; using built-in WebAudio synth.",
        };
        this.emitState();
        return;
      }

      this.state = {
        ...this.state,
        status: "loading",
        progressLoaded: 0,
        progressTotal: 0,
        progressRatio: 0,
        errorMessage: null,
      };
      this.emitState();

      try {
        await this.ensureWorkletSynth(ctx, this.masterGain);
        const buffer = await this.fetchWithProgress(url);
        await this.synth!.soundBankManager.addSoundBank(buffer, "main");
        this.replayAllChannelsToSynth();
        this.state = {
          ...this.state,
          status: "ready",
          progressRatio: 1,
          activeSoundFontName: name,
          errorMessage: null,
        };
        this.emitState();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.state = {
          ...this.state,
          status: "fallback",
          activeSoundFontName: "Instant WebAudio Synth",
          errorMessage: msg,
        };
        this.emitState();
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  /**
   * Load a user-provided `.sf2` or `.sf3` SoundFont and promote it to top priority.
   */
  async loadCustomSoundFont(source: File | ArrayBuffer, name?: string): Promise<void> {
    const label = name ?? (source instanceof File ? source.name : "Custom SoundFont");
    const ctx = this.unlockAudio();
    if (!ctx || !this.masterGain || !isAudioWorkletCapable(ctx)) {
      this.state = {
        ...this.state,
        status: "fallback",
        errorMessage: "AudioWorklet is unavailable; cannot load custom SoundFont.",
      };
      this.emitState();
      return;
    }

    this.state = {
      ...this.state,
      status: "loading",
      progressLoaded: 0,
      progressTotal: 0,
      progressRatio: 0,
      errorMessage: null,
    };
    this.emitState();

    try {
      const rawBuffer =
        source instanceof ArrayBuffer ? source.slice(0) : await source.arrayBuffer();
      const total = rawBuffer.byteLength;
      this.state = {
        ...this.state,
        progressLoaded: total,
        progressTotal: total,
        progressRatio: 0.5,
      };
      this.emitState();

      await this.ensureWorkletSynth(ctx, this.masterGain);
      await this.synth!.soundBankManager.addSoundBank(rawBuffer, "custom");
      const currentOrder = this.synth!.soundBankManager.priorityOrder;
      this.synth!.soundBankManager.priorityOrder = [
        "custom",
        ...currentOrder.filter((id) => id !== "custom"),
      ];
      this.replayAllChannelsToSynth();

      this.state = {
        ...this.state,
        status: "ready",
        progressLoaded: total,
        progressTotal: total,
        progressRatio: 1,
        activeSoundFontName: label,
        errorMessage: null,
      };
      this.emitState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state = {
        ...this.state,
        status: this.synth ? "error" : "fallback",
        errorMessage: msg,
      };
      this.emitState();
    }
  }

  setMasterVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.state = { ...this.state, masterVolume: clamped };
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
    }
    this.emitState();
  }

  // ---- MidiSink-compatible API ----

  setupChannel(channel: number, opts: ChannelSetupOptions): void {
    const ch = channel & 0x0f;
    const prev = this.channels[ch];
    const msb = opts.msb !== undefined ? clamp7(opts.msb) : prev.msb;
    const lsb = opts.lsb !== undefined ? clamp7(opts.lsb) : prev.lsb;
    const pcMidiInput = opts.pc_midi ?? opts.pcMidi;
    const pcMidi = pcMidiInput !== undefined ? clamp7(pcMidiInput) : prev.pcMidi;
    const isDrumInput = opts.is_drum ?? opts.isDrum;
    const patchChanged =
      opts.msb !== undefined || opts.lsb !== undefined || pcMidiInput !== undefined;
    const explicitVoiceName = opts.voice_name ?? opts.voiceName;
    const voiceName =
      explicitVoiceName !== undefined ? explicitVoiceName : patchChanged ? undefined : prev.voiceName;
    const mapped = mapYamahaToGmProgram(msb, lsb, pcMidi, voiceName, isDrumInput ?? prev.isDrum);
    const isIndianKit = opts.isIndianKit !== undefined ? opts.isIndianKit : mapped.isIndianKit;
    const isDrum = isDrumInput !== undefined ? isDrumInput || isIndianKit : mapped.isDrum || isIndianKit;

    const next: ChannelState = {
      msb,
      lsb,
      pcMidi,
      volume: opts.volume !== undefined ? clamp7(opts.volume) : prev.volume,
      pan: opts.pan !== undefined ? clamp7(opts.pan) : prev.pan,
      expression: opts.expression !== undefined ? clamp7(opts.expression) : prev.expression,
      reverb: opts.reverb !== undefined ? clamp7(opts.reverb) : prev.reverb,
      chorus: opts.chorus !== undefined ? clamp7(opts.chorus) : prev.chorus,
      variation: opts.variation !== undefined ? clamp7(opts.variation) : prev.variation,
      pitchBend: prev.pitchBend,
      isDrum,
      isIndianKit,
      gmProgram: mapped.gmProgram,
      family: isIndianKit ? "indian_drums" : mapped.family,
      voiceName,
    };
    this.channels[ch] = next;

    if (this.synth && this.state.status === "ready") {
      this.applyChannelToSynth(ch, next);
    }
  }

  noteOn(channel: number, note: number, velocity: number): void {
    const ch = channel & 0x0f;
    const n = clamp7(note);
    const v = clamp7(velocity);
    if (v === 0) {
      this.noteOff(ch, n);
      return;
    }

    const chState = this.channels[ch];
    if (chState.isIndianKit) {
      this.unlockAudio();
      const chGain = (chState.volume / 127) * (chState.expression / 127);
      this.indianSynth.setGain(Math.max(0.05, chGain));
      this.indianSynth.triggerNote(n, v);
      return;
    }

    if (this.synth && this.state.status === "ready") {
      this.synth.noteOn(ch, n, v);
      return;
    }

    this.playFallbackNoteOn(ch, n, v, chState);
  }

  noteOff(channel: number, note: number): void {
    const ch = channel & 0x0f;
    const n = clamp7(note);
    const chState = this.channels[ch];

    if (chState.isIndianKit) {
      this.indianSynth.noteOff(n);
      return;
    }

    if (this.synth && this.state.status === "ready") {
      this.synth.noteOff(ch, n);
      return;
    }

    this.stopFallbackNote(ch, n);
  }

  controlChange(channel: number, cc: number, value: number): void {
    const ch = channel & 0x0f;
    const controller = clamp7(cc);
    const val = clamp7(value);
    const st = this.channels[ch];

    if (controller === 0) {
      st.msb = val;
      this.refreshChannelMapping(ch);
      return;
    }
    if (controller === 32) {
      st.lsb = val;
      this.refreshChannelMapping(ch);
      return;
    }
    if (controller === 7) st.volume = val;
    else if (controller === 10) st.pan = val;
    else if (controller === 11) st.expression = val;
    else if (controller === 91) st.reverb = val;
    else if (controller === 93) st.chorus = val;
    else if (controller === 94) st.variation = val;
    else if (controller === 120 || controller === 123) {
      this.stopChannelFallbackNotes(ch);
    }

    if (this.synth && this.state.status === "ready") {
      this.synth.controllerChange(ch, controller as never, val);
    }
  }

  programChange(channel: number, program: number): void {
    const ch = channel & 0x0f;
    const pc = clamp7(program);
    const st = this.channels[ch];
    st.pcMidi = pc;
    this.refreshChannelMapping(ch);

    if (this.synth && this.state.status === "ready" && !st.isIndianKit) {
      if (st.isDrum && this.synth.midiChannels[ch]) {
        this.synth.midiChannels[ch].setDrums(true);
      }
      this.synth.controllerChange(ch, 0 as never, 0);
      this.synth.controllerChange(ch, 32 as never, 0);
      this.synth.programChange(ch, st.gmProgram);
      if (st.isDrum && this.synth.midiChannels[ch]) {
        this.synth.midiChannels[ch].setDrums(true);
      }
    }
  }

  pitchBend(channel: number, value14bit: number): void {
    const ch = channel & 0x0f;
    const v = clamp14(value14bit);
    this.channels[ch].pitchBend = v;
    if (this.synth && this.state.status === "ready") {
      this.synth.pitchWheel(ch, v);
    }
  }

  sysex(bytes: Uint8Array | number[]): void {
    if (!this.synth || this.state.status !== "ready") return;
    const arr = Array.from(bytes, (b) => b & 0xff);
    if (arr.length === 0) return;
    // spessasynth_lib expects data excluding leading 0xF0 and including trailing 0xF7.
    if (arr[0] === 0xf0) arr.shift();
    if (arr[arr.length - 1] !== 0xf7) arr.push(0xf7);
    this.synth.systemExclusive(arr);
  }

  allNotesOff(): void {
    this.clearTimers();
    this.indianSynth.stopAll();
    for (const voice of this.activeFallbackVoices.values()) {
      voice.stop();
    }
    this.activeFallbackVoices.clear();
    if (this.synth && this.state.status === "ready") {
      this.synth.stopAll(false);
    }
  }

  async auditionVoice(voice: AuditionVoiceTarget, isDrum = false): Promise<void> {
    this.unlockAudio();
    this.clearTimers();
    const mapped = mapYamahaToGmProgram(voice.msb, voice.lsb, voice.pc_midi, voice.name, isDrum);
    const ch = mapped.isDrum ? 9 : 0;
    this.setupChannel(ch, {
      msb: voice.msb,
      lsb: voice.lsb,
      pcMidi: voice.pc_midi,
      voiceName: voice.name,
      volume: 108,
      expression: 124,
      reverb: 52,
      isDrum: mapped.isDrum,
      isIndianKit: mapped.isIndianKit,
    });

    if (mapped.isIndianKit) {
      // Short authentic tabla/dholak groove: Dha - Tin - Na - Ge - Manjira.
      const phrase = [
        { note: 30, vel: 112, at: 0 }, // Tablabaya dha
        { note: 68, vel: 72, at: 0 }, // Manjira Open
        { note: 29, vel: 92, at: 190 }, // Tabla tin
        { note: 28, vel: 98, at: 360 }, // Tabla na
        { note: 69, vel: 68, at: 360 }, // Manjira Close (chokes open!)
        { note: 26, vel: 104, at: 520 }, // Baya ghe
        { note: 45, vel: 108, at: 700 }, // Dholak 1 Open
      ];
      for (const hit of phrase) {
        this.schedule(() => this.noteOn(ch, hit.note, hit.vel), hit.at);
      }
      return;
    }

    if (mapped.isDrum) {
      const pattern = [
        { note: 36, vel: 110, at: 0, dur: 140 },
        { note: 42, vel: 82, at: 160, dur: 90 },
        { note: 38, vel: 102, at: 320, dur: 120 },
        { note: 42, vel: 86, at: 480, dur: 90 },
        { note: 36, vel: 104, at: 640, dur: 140 },
      ];
      for (const hit of pattern) {
        this.schedule(() => {
          this.noteOn(ch, hit.note, hit.vel);
          this.schedule(() => this.noteOff(ch, hit.note), hit.dur);
        }, hit.at);
      }
      return;
    }

    const notes = mapped.family === "bass" ? [36, 43, 48] : [60, 64, 67, 72];
    notes.forEach((n, idx) => {
      const at = idx * (mapped.family === "pad" ? 60 : 120);
      this.schedule(() => {
        this.noteOn(ch, n, 96);
        this.schedule(() => this.noteOff(ch, n), mapped.family === "pad" ? 900 : 520);
      }, at);
    });
  }

  async auditionDrumNote(
    kit: AuditionVoiceTarget,
    noteNum: number,
    velocity = 110
  ): Promise<void> {
    this.unlockAudio();
    const mapped = mapYamahaToGmProgram(kit.msb, kit.lsb, kit.pc_midi, kit.name, true);
    const ch = 9;
    this.setupChannel(ch, {
      msb: kit.msb,
      lsb: kit.lsb,
      pcMidi: kit.pc_midi,
      voiceName: kit.name,
      volume: 114,
      expression: 127,
      isDrum: true,
      isIndianKit: mapped.isIndianKit,
    });
    const note = clamp7(noteNum);
    this.noteOn(ch, note, clamp7(velocity));
    if (!mapped.isIndianKit) {
      this.schedule(() => this.noteOff(ch, note), 300);
    }
    if (mapped.isIndianKit) {
      lookupIndianKitNote(note);
    }
  }

  dispose(): void {
    this.allNotesOff();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.synth = null;
    this.masterGain = null;
    this.workletLoaded = false;
  }

  // ---- Internals ----

  private async ensureWorkletSynth(ctx: AudioContext, destination: AudioNode): Promise<void> {
    if (!this.workletLoaded) {
      await ctx.audioWorklet.addModule(`${getBaseUrl()}spessasynth_processor.min.js`);
      this.workletLoaded = true;
    }
    if (!this.synth) {
      this.synth = new WorkletSynthesizer(ctx);
      this.synth.connect(destination);
      await this.synth.isReady;
    }
  }

  private async fetchWithProgress(url: string): Promise<ArrayBuffer> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch SoundFont (${res.status} ${res.statusText}): ${url}`);
    }
    const contentLength = Number(res.headers.get("content-length") ?? 0);
    if (!res.body || typeof res.body.getReader !== "function") {
      const buf = await res.arrayBuffer();
      this.state = {
        ...this.state,
        progressLoaded: buf.byteLength,
        progressTotal: buf.byteLength,
        progressRatio: 1,
      };
      this.emitState();
      return buf;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        const ratio = contentLength > 0 ? Math.min(0.98, loaded / contentLength) : 0;
        this.state = {
          ...this.state,
          progressLoaded: loaded,
          progressTotal: contentLength || loaded,
          progressRatio: ratio,
        };
        this.emitState();
      }
    }

    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged.buffer;
  }

  private refreshChannelMapping(ch: number): void {
    const st = this.channels[ch];
    const mapped = mapYamahaToGmProgram(st.msb, st.lsb, st.pcMidi, st.voiceName, st.isDrum);
    st.isIndianKit = mapped.isIndianKit;
    st.isDrum = st.isDrum || mapped.isDrum;
    st.gmProgram = mapped.gmProgram;
    st.family = mapped.family;
  }

  private applyChannelToSynth(ch: number, st: ChannelState): void {
    if (!this.synth) return;
    const channelObj = this.synth.midiChannels[ch];
    if (channelObj && typeof channelObj.setDrums === "function") {
      channelObj.setDrums(st.isDrum);
    }
    this.synth.controllerChange(ch, 0 as never, 0);
    this.synth.controllerChange(ch, 32 as never, 0);
    this.synth.programChange(ch, st.gmProgram);
    if (st.isDrum && channelObj && typeof channelObj.setDrums === "function") {
      channelObj.setDrums(true);
    }
    this.synth.controllerChange(ch, 7 as never, st.volume);
    this.synth.controllerChange(ch, 10 as never, st.pan);
    this.synth.controllerChange(ch, 11 as never, st.expression);
    this.synth.controllerChange(ch, 91 as never, st.reverb);
    this.synth.controllerChange(ch, 93 as never, st.chorus);
    this.synth.controllerChange(ch, 94 as never, st.variation);
  }

  private replayAllChannelsToSynth(): void {
    for (let ch = 0; ch < this.channels.length; ch++) {
      this.applyChannelToSynth(ch, this.channels[ch]);
    }
  }

  private playFallbackNoteOn(ch: number, note: number, velocity: number, st: ChannelState): void {
    const ctx = this.unlockAudio();
    if (!ctx || !this.masterGain) return;

    const velGain = Math.pow(velocity / 127, 1.3) * (st.volume / 127) * (st.expression / 127);
    if (st.isDrum) {
      this.playFallbackDrum(ctx, note, velGain);
      return;
    }

    this.stopFallbackNote(ch, note);
    const now = ctx.currentTime;
    const freq = midiToFreq(note, st.pitchBend);

    const osc = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();
    const osc2Gain = ctx.createGain();

    filter.type = "lowpass";
    let attack = 0.008;
    let decay = 0.45;
    let sustain = 0.25;
    let release = 0.16;

    switch (st.family) {
      case "piano":
        osc.type = "triangle";
        osc2.type = "sine";
        osc2.frequency.setValueAtTime(freq * 2, now);
        osc2Gain.gain.value = 0.25;
        filter.frequency.setValueAtTime(2800, now);
        filter.frequency.exponentialRampToValueAtTime(900, now + 0.6);
        attack = 0.005;
        decay = 0.85;
        sustain = 0.12;
        release = 0.22;
        break;
      case "epiano":
        osc.type = "sine";
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq * 3, now);
        osc2Gain.gain.value = 0.14;
        filter.frequency.value = 2200;
        attack = 0.006;
        decay = 0.65;
        sustain = 0.28;
        release = 0.26;
        break;
      case "organ":
        osc.type = "sawtooth";
        osc2.type = "square";
        osc2.frequency.setValueAtTime(freq * 2, now);
        osc2Gain.gain.value = 0.2;
        filter.frequency.value = 1800;
        attack = 0.012;
        decay = 0.08;
        sustain = 0.72;
        release = 0.08;
        break;
      case "pad":
      case "strings":
      case "choir":
        osc.type = "sawtooth";
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq * 1.004, now);
        osc2Gain.gain.value = 0.35;
        filter.frequency.value = st.family === "strings" ? 2100 : 1200;
        attack = st.family === "pad" ? 0.22 : 0.12;
        decay = 0.3;
        sustain = 0.68;
        release = 0.42;
        break;
      case "bass":
        osc.type = "triangle";
        osc2.type = "sawtooth";
        osc2.frequency.setValueAtTime(freq, now);
        osc2Gain.gain.value = 0.22;
        filter.frequency.setValueAtTime(750, now);
        filter.frequency.exponentialRampToValueAtTime(280, now + 0.28);
        attack = 0.005;
        decay = 0.34;
        sustain = 0.3;
        release = 0.12;
        break;
      case "guitar":
      case "plucked":
        osc.type = "sawtooth";
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq * 2, now);
        osc2Gain.gain.value = 0.16;
        filter.frequency.setValueAtTime(3200, now);
        filter.frequency.exponentialRampToValueAtTime(680, now + 0.32);
        attack = 0.003;
        decay = 0.46;
        sustain = 0.08;
        release = 0.18;
        break;
      case "woodwind":
        osc.type = "triangle";
        osc2.type = "sine";
        osc2.frequency.setValueAtTime(freq, now);
        osc2Gain.gain.value = 0.18;
        filter.frequency.value = 1850;
        attack = 0.04;
        decay = 0.12;
        sustain = 0.72;
        release = 0.12;
        break;
      default:
        osc.type = "sawtooth";
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq * 1.003, now);
        osc2Gain.gain.value = 0.25;
        filter.frequency.value = 2000;
        attack = 0.015;
        decay = 0.22;
        sustain = 0.55;
        release = 0.18;
        break;
    }

    osc.frequency.setValueAtTime(freq, now);
    const peak = Math.max(0.02, velGain * 0.28);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(peak, now + attack);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * sustain), now + attack + decay);

    osc.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);
    filter.connect(env);
    env.connect(this.masterGain);

    osc.start(now);
    osc2.start(now);

    const key = `${ch}:${note}`;
    const voice: FallbackVoice = {
      stop: () => {
        try {
          const t = ctx.currentTime;
          env.gain.cancelScheduledValues(t);
          env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), t);
          env.gain.exponentialRampToValueAtTime(0.0001, t + release);
          osc.stop(t + release + 0.02);
          osc2.stop(t + release + 0.02);
        } catch {
          // Ignore already stopped oscillators.
        }
      },
    };
    this.activeFallbackVoices.set(key, voice);
  }

  private playFallbackDrum(ctx: AudioContext, note: number, velGain: number): void {
    if (!this.masterGain) return;
    const now = ctx.currentTime;
    const gain = Math.max(0.04, velGain * 0.55);

    if (note === 35 || note === 36) {
      // Kick
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(145, now);
      osc.frequency.exponentialRampToValueAtTime(46, now + 0.14);
      env.gain.setValueAtTime(gain, now);
      env.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
      osc.connect(env);
      env.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.26);
      return;
    }

    if (note === 38 || note === 40 || note === 39) {
      // Snare / Clap
      const noise = ctx.createBufferSource();
      noise.buffer = this.fallbackNoise;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = note === 39 ? 1400 : 1850;
      const env = ctx.createGain();
      env.gain.setValueAtTime(gain * 0.8, now);
      env.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      noise.connect(bp);
      bp.connect(env);
      env.connect(this.masterGain);
      noise.start(now);
      noise.stop(now + 0.18);
      return;
    }

    if (note === 42 || note === 44 || note === 46 || note >= 49) {
      // Hi-hat / cymbal
      const dur = note === 42 || note === 44 ? 0.06 : note === 46 ? 0.26 : 0.65;
      const noise = ctx.createBufferSource();
      noise.buffer = this.fallbackNoise;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 6500;
      const env = ctx.createGain();
      env.gain.setValueAtTime(gain * 0.42, now);
      env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      noise.connect(hp);
      hp.connect(env);
      env.connect(this.masterGain);
      noise.start(now);
      noise.stop(now + dur + 0.02);
      return;
    }

    // Toms & miscellaneous percussion
    const base = 95 + (note - 41) * 18;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(Math.max(80, Math.min(900, base * 1.4)), now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(60, Math.min(600, base)), now + 0.12);
    env.gain.setValueAtTime(gain * 0.65, now);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(env);
    env.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.24);
  }

  private stopFallbackNote(ch: number, note: number): void {
    const key = `${ch}:${note}`;
    const existing = this.activeFallbackVoices.get(key);
    if (existing) {
      existing.stop();
      this.activeFallbackVoices.delete(key);
    }
  }

  private stopChannelFallbackNotes(ch: number): void {
    const prefix = `${ch}:`;
    for (const [key, voice] of this.activeFallbackVoices.entries()) {
      if (key.startsWith(prefix)) {
        voice.stop();
        this.activeFallbackVoices.delete(key);
      }
    }
  }

  private schedule(fn: () => void, delayMs: number): void {
    if (delayMs <= 0) {
      fn();
      return;
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, delayMs);
    this.timers.add(t);
  }

  private clearTimers(): void {
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
  }

  private emitState(): void {
    const snap = this.getState();
    for (const listener of this.stateListeners) {
      listener(snap);
    }
  }
}

export const spessaAudioEngine = new SpessaAudioEngine();
