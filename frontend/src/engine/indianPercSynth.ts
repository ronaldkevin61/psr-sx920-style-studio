/**
 * Physical-modeling WebAudio synthesizer for Yamaha PSR-SX920 IndianKit
 * (MSB 126 / LSB 0 / PC 115 display, pc_midi 114).
 *
 * Clean-room MIT implementation using the verified key map from
 * data/yamaha_sx920/drum_kits.json (notes 13..90 plus sensible GM fallbacks).
 */

export type IndianPercFamily =
  | "baya"
  | "tabla"
  | "tablabaya"
  | "dhol"
  | "dholak"
  | "dholki"
  | "mridangam"
  | "khol"
  | "khanjira"
  | "frame"
  | "thavil"
  | "khomokh"
  | "metallic"
  | "stick"
  | "clap"
  | "scat"
  | "surdo"
  | "fallback_kick"
  | "fallback_snare"
  | "fallback_hat"
  | "fallback_tom"
  | "fallback_cymbal";

export interface IndianKitNoteSpec {
  midiNote: number;
  soundName: string;
  alternateGroup: number | null;
  family: IndianPercFamily;
  variant: string;
  baseFreqHz: number;
  decaySec: number;
  inheritedFromStandardKit?: boolean;
}

/**
 * Exact PSR-SX920 IndianKit mapping (MSB=126, LSB=0, PC_midi=114)
 * derived from Yamaha Data List via data/yamaha_sx920/drum_kits.json.
 */
export const INDIAN_KIT_MSB = 126;
export const INDIAN_KIT_LSB = 0;
export const INDIAN_KIT_PC_MIDI = 114;

export const INDIAN_KIT_NOTE_MAP: Readonly<Record<number, IndianKitNoteSpec>> = {
  13: { midiNote: 13, soundName: "Surdo Mute", alternateGroup: 3, family: "surdo", variant: "mute", baseFreqHz: 84, decaySec: 0.16, inheritedFromStandardKit: true },
  14: { midiNote: 14, soundName: "Surdo Open", alternateGroup: 3, family: "surdo", variant: "open", baseFreqHz: 80, decaySec: 0.52, inheritedFromStandardKit: true },
  15: { midiNote: 15, soundName: "Indian Hand Clap", alternateGroup: null, family: "clap", variant: "clap", baseFreqHz: 1100, decaySec: 0.18 },
  16: { midiNote: 16, soundName: "Dafli Open", alternateGroup: null, family: "frame", variant: "open", baseFreqHz: 152, decaySec: 0.34 },
  17: { midiNote: 17, soundName: "Dafli Slap", alternateGroup: 1, family: "frame", variant: "slap", baseFreqHz: 235, decaySec: 0.16 },
  18: { midiNote: 18, soundName: "Dafli Rim", alternateGroup: 1, family: "frame", variant: "rim", baseFreqHz: 420, decaySec: 0.11 },
  19: { midiNote: 19, soundName: "Duff Open", alternateGroup: null, family: "frame", variant: "open", baseFreqHz: 128, decaySec: 0.38 },
  20: { midiNote: 20, soundName: "Duff Slap", alternateGroup: null, family: "frame", variant: "slap", baseFreqHz: 205, decaySec: 0.17 },
  21: { midiNote: 21, soundName: "Duff Rim", alternateGroup: null, family: "frame", variant: "rim", baseFreqHz: 380, decaySec: 0.12 },
  22: { midiNote: 22, soundName: "Hatheli Long", alternateGroup: 2, family: "clap", variant: "long", baseFreqHz: 950, decaySec: 0.24 },
  23: { midiNote: 23, soundName: "Hatheli Short", alternateGroup: 2, family: "clap", variant: "short", baseFreqHz: 1250, decaySec: 0.1 },
  24: { midiNote: 24, soundName: "Baya ge", alternateGroup: 3, family: "baya", variant: "ge", baseFreqHz: 96, decaySec: 0.56 },
  25: { midiNote: 25, soundName: "Baya ke", alternateGroup: 3, family: "baya", variant: "ke", baseFreqHz: 118, decaySec: 0.11 },
  26: { midiNote: 26, soundName: "Baya ghe", alternateGroup: 3, family: "baya", variant: "ghe", baseFreqHz: 88, decaySec: 0.68 },
  27: { midiNote: 27, soundName: "Baya ka", alternateGroup: 3, family: "baya", variant: "ka", baseFreqHz: 132, decaySec: 0.09 },
  28: { midiNote: 28, soundName: "Tabla na", alternateGroup: 4, family: "tabla", variant: "na", baseFreqHz: 311.1, decaySec: 0.42 },
  29: { midiNote: 29, soundName: "Tabla tin", alternateGroup: 4, family: "tabla", variant: "tin", baseFreqHz: 311.1, decaySec: 0.62 },
  30: { midiNote: 30, soundName: "Tablabaya dha", alternateGroup: 3, family: "tablabaya", variant: "dha", baseFreqHz: 311.1, decaySec: 0.62 },
  31: { midiNote: 31, soundName: "Dhol 1 Open", alternateGroup: null, family: "dhol", variant: "open", baseFreqHz: 82, decaySec: 0.46 },
  32: { midiNote: 32, soundName: "Dhol 1 Slap", alternateGroup: 5, family: "dhol", variant: "slap", baseFreqHz: 240, decaySec: 0.18 },
  33: { midiNote: 33, soundName: "Dhol 1 Mute", alternateGroup: 5, family: "dhol", variant: "mute", baseFreqHz: 120, decaySec: 0.12 },
  34: { midiNote: 34, soundName: "Dhol 1 Open Slap", alternateGroup: 5, family: "dhol", variant: "open_slap", baseFreqHz: 195, decaySec: 0.28 },
  35: { midiNote: 35, soundName: "Dhol 1 Roll", alternateGroup: null, family: "dhol", variant: "roll", baseFreqHz: 94, decaySec: 0.36 },
  36: { midiNote: 36, soundName: "Dandia Short", alternateGroup: 6, family: "stick", variant: "short", baseFreqHz: 1680, decaySec: 0.08 },
  37: { midiNote: 37, soundName: "Dandia Long", alternateGroup: 6, family: "stick", variant: "long", baseFreqHz: 1480, decaySec: 0.15 },
  38: { midiNote: 38, soundName: "Chutki", alternateGroup: null, family: "clap", variant: "snap", baseFreqHz: 2100, decaySec: 0.09 },
  39: { midiNote: 39, soundName: "Chipri", alternateGroup: null, family: "stick", variant: "clack", baseFreqHz: 1920, decaySec: 0.1 },
  40: { midiNote: 40, soundName: "Khanjira Open", alternateGroup: null, family: "khanjira", variant: "open", baseFreqHz: 210, decaySec: 0.32 },
  41: { midiNote: 41, soundName: "Khanjira Slap", alternateGroup: null, family: "khanjira", variant: "slap", baseFreqHz: 310, decaySec: 0.14 },
  42: { midiNote: 42, soundName: "Khanjira Mute", alternateGroup: null, family: "khanjira", variant: "mute", baseFreqHz: 250, decaySec: 0.09 },
  43: { midiNote: 43, soundName: "Khanjira Bendup", alternateGroup: null, family: "khanjira", variant: "bendup", baseFreqHz: 195, decaySec: 0.36 },
  44: { midiNote: 44, soundName: "Khanjira Benddown", alternateGroup: null, family: "khanjira", variant: "benddown", baseFreqHz: 280, decaySec: 0.34 },
  45: { midiNote: 45, soundName: "Dholak 1 Open", alternateGroup: null, family: "dholak", variant: "open", baseFreqHz: 108, decaySec: 0.42 },
  46: { midiNote: 46, soundName: "Dholak 1 Mute", alternateGroup: 7, family: "dholak", variant: "mute", baseFreqHz: 162, decaySec: 0.11 },
  47: { midiNote: 47, soundName: "Dholak 1 Slap", alternateGroup: 7, family: "dholak", variant: "slap", baseFreqHz: 315, decaySec: 0.17 },
  48: { midiNote: 48, soundName: "Dhol 2 Open", alternateGroup: null, family: "dhol", variant: "open", baseFreqHz: 96, decaySec: 0.42 },
  49: { midiNote: 49, soundName: "Dhol 2 Slap", alternateGroup: 8, family: "dhol", variant: "slap", baseFreqHz: 268, decaySec: 0.16 },
  50: { midiNote: 50, soundName: "Dhol 2 Rim", alternateGroup: 8, family: "dhol", variant: "rim", baseFreqHz: 460, decaySec: 0.13 },
  51: { midiNote: 51, soundName: "Mridangam na", alternateGroup: 9, family: "mridangam", variant: "na", baseFreqHz: 293.7, decaySec: 0.36 },
  52: { midiNote: 52, soundName: "Mridangam din", alternateGroup: 9, family: "mridangam", variant: "din", baseFreqHz: 261.6, decaySec: 0.48 },
  53: { midiNote: 53, soundName: "Mridangam ki", alternateGroup: 9, family: "mridangam", variant: "ki", baseFreqHz: 380, decaySec: 0.08 },
  54: { midiNote: 54, soundName: "Mridangam ta", alternateGroup: 9, family: "mridangam", variant: "ta", baseFreqHz: 430, decaySec: 0.09 },
  55: { midiNote: 55, soundName: "Mridangam Chapu", alternateGroup: 9, family: "mridangam", variant: "chapu", baseFreqHz: 349.2, decaySec: 0.56 },
  56: { midiNote: 56, soundName: "Mridangam Lo Closed", alternateGroup: 10, family: "mridangam", variant: "lo_closed", baseFreqHz: 112, decaySec: 0.13 },
  57: { midiNote: 57, soundName: "Mridangam Lo Open", alternateGroup: 10, family: "mridangam", variant: "lo_open", baseFreqHz: 92, decaySec: 0.44 },
  58: { midiNote: 58, soundName: "Chimta Normal", alternateGroup: 11, family: "metallic", variant: "chimta_short", baseFreqHz: 2850, decaySec: 0.2 },
  59: { midiNote: 59, soundName: "Chimta Ring", alternateGroup: 11, family: "metallic", variant: "chimta_open", baseFreqHz: 2650, decaySec: 0.65 },
  60: { midiNote: 60, soundName: "Dholki Hi Open", alternateGroup: 12, family: "dholki", variant: "open", baseFreqHz: 330, decaySec: 0.34 },
  61: { midiNote: 61, soundName: "Dholki Hi Mute", alternateGroup: 12, family: "dholki", variant: "mute", baseFreqHz: 360, decaySec: 0.1 },
  62: { midiNote: 62, soundName: "Dholki Lo Open", alternateGroup: 13, family: "dholki", variant: "lo_open", baseFreqHz: 134, decaySec: 0.4 },
  63: { midiNote: 63, soundName: "Dholki Hi Slap", alternateGroup: 12, family: "dholki", variant: "slap", baseFreqHz: 420, decaySec: 0.14 },
  64: { midiNote: 64, soundName: "Dholki Lo Slide", alternateGroup: 13, family: "dholki", variant: "slide", baseFreqHz: 122, decaySec: 0.48 },
  65: { midiNote: 65, soundName: "Khol Open", alternateGroup: 14, family: "khol", variant: "open", baseFreqHz: 360, decaySec: 0.36 },
  66: { midiNote: 66, soundName: "Khol Slide", alternateGroup: null, family: "khol", variant: "slide", baseFreqHz: 148, decaySec: 0.42 },
  67: { midiNote: 67, soundName: "Khol Mute", alternateGroup: 14, family: "khol", variant: "mute", baseFreqHz: 310, decaySec: 0.11 },
  68: { midiNote: 68, soundName: "Manjira Open", alternateGroup: 15, family: "metallic", variant: "manjira_open", baseFreqHz: 3650, decaySec: 1.05 },
  69: { midiNote: 69, soundName: "Manjira Close", alternateGroup: 15, family: "metallic", variant: "manjira_close", baseFreqHz: 3920, decaySec: 0.085 },
  70: { midiNote: 70, soundName: "Jhanji Open", alternateGroup: 16, family: "metallic", variant: "jhanji_open", baseFreqHz: 2950, decaySec: 0.92 },
  71: { midiNote: 71, soundName: "Jhanji Close", alternateGroup: 16, family: "metallic", variant: "jhanji_close", baseFreqHz: 3180, decaySec: 0.09 },
  72: { midiNote: 72, soundName: "Mondira Open", alternateGroup: 17, family: "metallic", variant: "mondira_open", baseFreqHz: 4280, decaySec: 0.95 },
  73: { midiNote: 73, soundName: "Mondira Close", alternateGroup: 17, family: "metallic", variant: "mondira_close", baseFreqHz: 4520, decaySec: 0.075 },
  74: { midiNote: 74, soundName: "Indian Bhangra Scat 1", alternateGroup: null, family: "scat", variant: "hoi", baseFreqHz: 220, decaySec: 0.24 },
  75: { midiNote: 75, soundName: "Indian Bhangra Scat 2", alternateGroup: null, family: "scat", variant: "balle", baseFreqHz: 280, decaySec: 0.28 },
  76: { midiNote: 76, soundName: "Indian Bhangra Scat 3", alternateGroup: null, family: "scat", variant: "chak", baseFreqHz: 340, decaySec: 0.2 },
  77: { midiNote: 77, soundName: "indian Bhangra Scat 4", alternateGroup: null, family: "scat", variant: "heya", baseFreqHz: 255, decaySec: 0.3 },
  78: { midiNote: 78, soundName: "Khomokh Normal", alternateGroup: null, family: "khomokh", variant: "normal", baseFreqHz: 112, decaySec: 0.34 },
  79: { midiNote: 79, soundName: "Khomokh Mute", alternateGroup: null, family: "khomokh", variant: "mute", baseFreqHz: 138, decaySec: 0.14 },
  80: { midiNote: 80, soundName: "Khomokh Flam", alternateGroup: null, family: "khomokh", variant: "flam", baseFreqHz: 108, decaySec: 0.4 },
  81: { midiNote: 81, soundName: "Thavil Open", alternateGroup: null, family: "thavil", variant: "open", baseFreqHz: 146, decaySec: 0.36 },
  82: { midiNote: 82, soundName: "Thavil Slap", alternateGroup: null, family: "thavil", variant: "slap", baseFreqHz: 340, decaySec: 0.15 },
  83: { midiNote: 83, soundName: "Thavil Mute", alternateGroup: null, family: "thavil", variant: "mute", baseFreqHz: 190, decaySec: 0.1 },
  84: { midiNote: 84, soundName: "Khartaal", alternateGroup: null, family: "stick", variant: "khartaal", baseFreqHz: 2450, decaySec: 0.22 },
  85: { midiNote: 85, soundName: "Dholak 2 Open", alternateGroup: 18, family: "dholak", variant: "open", baseFreqHz: 124, decaySec: 0.4 },
  86: { midiNote: 86, soundName: "Dholak 2 Slide", alternateGroup: 18, family: "dholak", variant: "slide", baseFreqHz: 108, decaySec: 0.5 },
  87: { midiNote: 87, soundName: "Dholak 2 Rim 1", alternateGroup: null, family: "dholak", variant: "rim", baseFreqHz: 495, decaySec: 0.12 },
  88: { midiNote: 88, soundName: "Dholak 2 Rim 2", alternateGroup: null, family: "dholak", variant: "rim2", baseFreqHz: 575, decaySec: 0.11 },
  89: { midiNote: 89, soundName: "Dholak 2 Ring", alternateGroup: null, family: "dholak", variant: "ring", baseFreqHz: 390, decaySec: 0.36 },
  90: { midiNote: 90, soundName: "Dholak 2 Slap", alternateGroup: null, family: "dholak", variant: "slap", baseFreqHz: 335, decaySec: 0.16 },
};

const INDIAN_KIT_NAME_RE =
  /\b(indian|tabla|dholak|dhol|mridangam|bhangra|carnatic|south\s*indian|khol|thavil|khanjira|manjira)\b/i;

export function isIndianKitProgram(
  msb?: number,
  _lsb?: number,
  pcMidi?: number,
  voiceName?: string
): boolean {
  if (voiceName && INDIAN_KIT_NAME_RE.test(voiceName)) {
    return true;
  }
  if (msb === INDIAN_KIT_MSB) {
    if (pcMidi === undefined || pcMidi === INDIAN_KIT_PC_MIDI) {
      return true;
    }
  }
  return false;
}

/**
 * Look up an exact IndianKit note definition, or return a sensible fallback
 * mapping for unmapped MIDI notes so every hit stays playable and musical.
 */
export function lookupIndianKitNote(midiNote: number): IndianKitNoteSpec {
  const clamped = Math.max(0, Math.min(127, Math.round(midiNote)));
  const exact = INDIAN_KIT_NOTE_MAP[clamped];
  if (exact) return exact;

  if (clamped < 13) {
    return {
      midiNote: clamped,
      soundName: `Baya Low (${clamped})`,
      alternateGroup: 3,
      family: "fallback_kick",
      variant: "low",
      baseFreqHz: 68 + clamped * 2,
      decaySec: 0.38,
    };
  }
  if (clamped <= 96) {
    return {
      midiNote: clamped,
      soundName: `Indian Perc Hi (${clamped})`,
      alternateGroup: null,
      family: "fallback_tom",
      variant: "hi",
      baseFreqHz: 220 + (clamped - 90) * 28,
      decaySec: 0.2,
    };
  }
  if (clamped <= 112) {
    return {
      midiNote: clamped,
      soundName: `Manjira Shimmer (${clamped})`,
      alternateGroup: null,
      family: "fallback_hat",
      variant: "shimmer",
      baseFreqHz: 3200 + (clamped - 96) * 140,
      decaySec: 0.14,
    };
  }
  return {
    midiNote: clamped,
    soundName: `Tabla FX (${clamped})`,
    alternateGroup: null,
    family: "fallback_cymbal",
    variant: "fx",
    baseFreqHz: 2600 + (clamped - 112) * 110,
    decaySec: 0.45,
  };
}

interface ActiveVoiceHandle {
  stop: (atTime: number) => void;
}

const noiseBufferCache = new WeakMap<BaseAudioContext, AudioBuffer>();

function getWhiteNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const cached = noiseBufferCache.get(ctx);
  if (cached) return cached;
  const length = Math.max(1, Math.floor(ctx.sampleRate * 1.0));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBufferCache.set(ctx, buffer);
  return buffer;
}

export class IndianPercSynth {
  private ctx: BaseAudioContext | null = null;
  private destination: AudioNode | null = null;
  private outputGain: GainNode | null = null;
  private gainValue = 0.9;
  private activeAltGroups = new Map<number, ActiveVoiceHandle[]>();
  private activeAllVoices = new Set<ActiveVoiceHandle>();

  connect(ctx: BaseAudioContext, destination?: AudioNode): void {
    if (this.ctx === ctx && this.destination === (destination ?? ctx.destination)) {
      return;
    }
    this.stopAll();
    this.ctx = ctx;
    this.destination = destination ?? ctx.destination;
    const gain = ctx.createGain();
    gain.gain.value = this.gainValue;
    gain.connect(this.destination);
    this.outputGain = gain;
  }

  setGain(value: number): void {
    this.gainValue = Math.max(0, Math.min(2, value));
    if (this.outputGain && this.ctx) {
      this.outputGain.gain.setTargetAtTime(this.gainValue, this.ctx.currentTime, 0.01);
    }
  }

  triggerNote(midiNote: number, velocity = 100, startTimeOffsetSec = 0): IndianKitNoteSpec {
    const spec = lookupIndianKitNote(midiNote);
    const vel = Math.max(0, Math.min(127, Math.round(velocity)));
    if (vel === 0) return spec;

    if (!this.ctx || !this.outputGain) {
      return spec;
    }

    const ctx = this.ctx;
    const now = ctx.currentTime + Math.max(0, startTimeOffsetSec);
    const velNorm = Math.pow(vel / 127, 1.35);

    if (spec.alternateGroup !== null) {
      this.chokeGroup(spec.alternateGroup, now);
    }

    const groupHandles: ActiveVoiceHandle[] = [];
    const register = (gainNode: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => {
      const handle: ActiveVoiceHandle = {
        stop: (atTime: number) => {
          try {
            gainNode.gain.cancelScheduledValues(atTime);
            const cur = Math.max(0.0001, gainNode.gain.value);
            gainNode.gain.setValueAtTime(cur, atTime);
            gainNode.gain.exponentialRampToValueAtTime(0.0001, atTime + 0.018);
            for (const node of nodes) {
              node.stop(atTime + 0.025);
            }
          } catch {
            // Node already stopped or garbage-collected.
          }
        },
      };
      groupHandles.push(handle);
      this.activeAllVoices.add(handle);

      const first = nodes[0];
      if (first) {
        first.onended = () => {
          this.activeAllVoices.delete(handle);
          if (spec.alternateGroup !== null) {
            const list = this.activeAltGroups.get(spec.alternateGroup);
            if (list) {
              const idx = list.indexOf(handle);
              if (idx >= 0) list.splice(idx, 1);
            }
          }
        };
      }
      for (const node of nodes) {
        node.stop(endTime);
      }
    };

    switch (spec.family) {
      case "baya":
      case "surdo":
      case "fallback_kick":
        this.synthBayaOrBass(ctx, now, spec, velNorm, register);
        break;
      case "tabla":
        this.synthTabla(ctx, now, spec, velNorm, register);
        break;
      case "tablabaya":
        this.synthBayaOrBass(ctx, now, { ...spec, variant: "ge", baseFreqHz: 96, decaySec: 0.56 }, velNorm * 0.85, register);
        this.synthTabla(ctx, now, { ...spec, variant: "na", baseFreqHz: 311.1, decaySec: 0.45 }, velNorm * 0.92, register);
        break;
      case "dhol":
      case "thavil":
        this.synthDhol(ctx, now, spec, velNorm, register);
        break;
      case "dholak":
      case "dholki":
        this.synthDholak(ctx, now, spec, velNorm, register);
        break;
      case "mridangam":
      case "khol":
        this.synthMridangamOrKhol(ctx, now, spec, velNorm, register);
        break;
      case "khanjira":
      case "frame":
        this.synthFrameDrum(ctx, now, spec, velNorm, register);
        break;
      case "khomokh":
        this.synthKhomokh(ctx, now, spec, velNorm, register);
        break;
      case "metallic":
      case "fallback_hat":
      case "fallback_cymbal":
        this.synthMetallic(ctx, now, spec, velNorm, register);
        break;
      case "stick":
        this.synthStick(ctx, now, spec, velNorm, register);
        break;
      case "clap":
      case "fallback_snare":
        this.synthClap(ctx, now, spec, velNorm, register);
        break;
      case "scat":
        this.synthScat(ctx, now, spec, velNorm, register);
        break;
      case "fallback_tom":
      default:
        this.synthDholak(ctx, now, spec, velNorm, register);
        break;
    }

    if (spec.alternateGroup !== null && groupHandles.length > 0) {
      const existing = this.activeAltGroups.get(spec.alternateGroup) ?? [];
      this.activeAltGroups.set(spec.alternateGroup, existing.concat(groupHandles));
    }
    return spec;
  }

  noteOff(_midiNote: number): void {
    // Indian percussion rings naturally unless choked by alt-group or stopAll().
  }

  chokeGroup(altGroup: number, atTime?: number): void {
    const list = this.activeAltGroups.get(altGroup);
    if (!list || list.length === 0) return;
    const t = atTime ?? (this.ctx ? this.ctx.currentTime : 0);
    for (const handle of list) {
      handle.stop(t);
      this.activeAllVoices.delete(handle);
    }
    this.activeAltGroups.set(altGroup, []);
  }

  stopAll(): void {
    const t = this.ctx ? this.ctx.currentTime : 0;
    for (const handle of this.activeAllVoices) {
      handle.stop(t);
    }
    this.activeAllVoices.clear();
    this.activeAltGroups.clear();
  }

  private get output(): GainNode {
    return this.outputGain!;
  }

  private synthBayaOrBass(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isMuted = spec.variant === "ke" || spec.variant === "ka" || spec.variant === "mute";
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.05, vel * (isMuted ? 0.55 : 0.9)), now + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(isMuted ? 420 : 620, now);
    filter.frequency.exponentialRampToValueAtTime(isMuted ? 160 : 210, now + spec.decaySec);
    filter.Q.value = spec.variant === "ghe" ? 3.2 : 1.8;

    const osc = ctx.createOscillator();
    osc.type = "sine";
    if (spec.variant === "ghe") {
      // Characteristic upward-then-downward wrist press on Baya.
      osc.frequency.setValueAtTime(spec.baseFreqHz * 0.95, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.48, now + 0.075);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.92, now + spec.decaySec * 0.85);
    } else if (spec.variant === "ge") {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 1.32, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.88, now + Math.min(0.22, spec.decaySec));
    } else {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 1.45, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.82, now + 0.08);
    }

    const tri = ctx.createOscillator();
    tri.type = "triangle";
    tri.frequency.setValueAtTime(spec.baseFreqHz * 1.98, now);
    tri.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.5, now + Math.min(0.18, spec.decaySec));
    const triGain = ctx.createGain();
    triGain.gain.value = isMuted ? 0.14 : 0.22;

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const nFilter = ctx.createBiquadFilter();
    nFilter.type = "bandpass";
    nFilter.frequency.value = isMuted ? 680 : 340;
    nFilter.Q.value = 1.6;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(vel * (isMuted ? 0.35 : 0.16), now);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + (isMuted ? 0.035 : 0.045));

    osc.connect(filter);
    tri.connect(triGain);
    triGain.connect(filter);
    filter.connect(env);
    noise.connect(nFilter);
    nFilter.connect(nGain);
    nGain.connect(this.output);
    env.connect(this.output);

    const end = now + spec.decaySec + 0.04;
    osc.start(now);
    tri.start(now);
    noise.start(now);
    register(env, [osc, tri, noise], end);
  }

  private synthTabla(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isTin = spec.variant === "tin";
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.04, vel * 0.72), now + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    // Syahi harmonic partials approximate the tabla's pitched bell-like ringing.
    const partials = isTin ? [1, 1.99, 2.98] : [1, 1.51, 2.02];
    const weights = isTin ? [0.78, 0.32, 0.14] : [0.72, 0.34, 0.18];
    const oscs: AudioScheduledSourceNode[] = [];

    partials.forEach((ratio, idx) => {
      const osc = ctx.createOscillator();
      osc.type = idx === 0 ? "sine" : "triangle";
      osc.frequency.setValueAtTime(spec.baseFreqHz * ratio * 1.03, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * ratio, now + 0.032);
      const pg = ctx.createGain();
      pg.gain.value = weights[idx];
      osc.connect(pg);
      pg.connect(env);
      osc.start(now);
      oscs.push(osc);
    });

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = isTin ? 1650 : 2150;
    bp.Q.value = 2.4;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.38, now);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.032);
    noise.connect(bp);
    bp.connect(ng);
    ng.connect(this.output);
    noise.start(now);
    oscs.push(noise);

    env.connect(this.output);
    register(env, oscs, now + spec.decaySec + 0.04);
  }

  private synthDhol(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isSlap = spec.variant === "slap" || spec.variant === "rim" || spec.variant === "open_slap";
    const isRoll = spec.variant === "roll";
    const strikes = isRoll ? [0, 0.048, 0.095, 0.145] : [0];

    for (let s = 0; s < strikes.length; s++) {
      const t = now + strikes[s];
      const strikeVel = isRoll ? vel * (0.55 + s * 0.12) : vel;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(Math.max(0.04, strikeVel * 0.88), t + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, t + spec.decaySec * (isRoll ? 0.52 : 1));

      const osc = ctx.createOscillator();
      osc.type = isSlap ? "triangle" : "sine";
      osc.frequency.setValueAtTime(spec.baseFreqHz * (isSlap ? 1.85 : 1.5), t);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.88, t + (isSlap ? 0.06 : 0.14));

      const noise = ctx.createBufferSource();
      noise.buffer = getWhiteNoiseBuffer(ctx);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = isSlap ? 1450 : 620;
      bp.Q.value = isSlap ? 1.8 : 1.2;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(strikeVel * (isSlap ? 0.62 : 0.25), t);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + (isSlap ? 0.055 : 0.04));

      osc.connect(env);
      noise.connect(bp);
      bp.connect(ng);
      ng.connect(this.output);
      env.connect(this.output);

      osc.start(t);
      noise.start(t);
      register(env, [osc, noise], t + spec.decaySec + 0.05);
    }
  }

  private synthDholak(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isSlap = spec.variant === "slap" || spec.variant === "rim" || spec.variant === "rim2";
    const isSlide = spec.variant === "slide";
    const isMute = spec.variant === "mute";

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.04, vel * (isMute ? 0.6 : 0.82)), now + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const osc = ctx.createOscillator();
    osc.type = isSlap ? "triangle" : "sine";
    if (isSlide) {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 0.9, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.62, now + 0.11);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.05, now + spec.decaySec);
    } else {
      osc.frequency.setValueAtTime(spec.baseFreqHz * (isSlap ? 1.55 : 1.38), now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.95, now + Math.min(0.11, spec.decaySec));
    }

    const overtone = ctx.createOscillator();
    overtone.type = "sine";
    overtone.frequency.setValueAtTime(spec.baseFreqHz * (spec.variant === "ring" ? 2.4 : 2.0), now);
    const og = ctx.createGain();
    og.gain.value = isMute ? 0.08 : spec.variant === "ring" ? 0.36 : 0.2;

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = isSlap ? 1850 : 920;
    bp.Q.value = isSlap ? 2.1 : 1.3;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * (isSlap ? 0.56 : 0.2), now);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + (isSlap ? 0.045 : 0.03));

    osc.connect(env);
    overtone.connect(og);
    og.connect(env);
    noise.connect(bp);
    bp.connect(ng);
    ng.connect(this.output);
    env.connect(this.output);

    osc.start(now);
    overtone.start(now);
    noise.start(now);
    register(env, [osc, overtone, noise], now + spec.decaySec + 0.04);
  }

  private synthMridangamOrKhol(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isLow = spec.variant === "lo_open" || spec.variant === "lo_closed" || spec.variant === "slide";
    const isDamped = spec.variant === "ki" || spec.variant === "ta" || spec.variant === "mute" || spec.variant === "lo_closed";

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.04, vel * (isDamped ? 0.62 : 0.78)), now + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const osc1 = ctx.createOscillator();
    osc1.type = "sine";
    if (spec.variant === "slide") {
      osc1.frequency.setValueAtTime(spec.baseFreqHz * 0.92, now);
      osc1.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.5, now + 0.12);
    } else {
      osc1.frequency.setValueAtTime(spec.baseFreqHz * (isLow ? 1.32 : 1.06), now);
      osc1.frequency.exponentialRampToValueAtTime(spec.baseFreqHz, now + 0.04);
    }

    const osc2 = ctx.createOscillator();
    osc2.type = "triangle";
    osc2.frequency.setValueAtTime(spec.baseFreqHz * (spec.variant === "chapu" ? 2.02 : 1.5), now);
    const o2g = ctx.createGain();
    o2g.gain.value = isLow ? 0.16 : isDamped ? 0.12 : 0.3;

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = isLow ? 520 : spec.family === "khol" ? 2250 : 1780;
    bp.Q.value = 2.0;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * (isDamped ? 0.44 : 0.24), now);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);

    osc1.connect(env);
    osc2.connect(o2g);
    o2g.connect(env);
    noise.connect(bp);
    bp.connect(ng);
    ng.connect(this.output);
    env.connect(this.output);

    osc1.start(now);
    osc2.start(now);
    noise.start(now);
    register(env, [osc1, osc2, noise], now + spec.decaySec + 0.04);
  }

  private synthFrameDrum(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.04, vel * 0.72), now + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const osc = ctx.createOscillator();
    osc.type = "triangle";
    if (spec.variant === "bendup") {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 0.85, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.65, now + spec.decaySec * 0.75);
    } else if (spec.variant === "benddown") {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 1.35, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.68, now + spec.decaySec * 0.75);
    } else {
      osc.frequency.setValueAtTime(spec.baseFreqHz * 1.35, now);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz, now + 0.055);
    }

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = spec.family === "khanjira" ? 3200 : 1800;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * (spec.family === "khanjira" ? 0.28 : 0.22), now);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + (spec.family === "khanjira" ? 0.14 : 0.045));

    osc.connect(env);
    noise.connect(hp);
    hp.connect(ng);
    ng.connect(this.output);
    env.connect(this.output);

    osc.start(now);
    noise.start(now);
    register(env, [osc, noise], now + spec.decaySec + 0.04);
  }

  private synthKhomokh(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const offsets = spec.variant === "flam" ? [0, 0.026] : [0];
    for (let i = 0; i < offsets.length; i++) {
      const t = now + offsets[i];
      const scale = i === 0 && offsets.length > 1 ? 0.52 : 1;
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(Math.max(0.04, vel * 0.72 * scale), t + 0.008);
      env.gain.exponentialRampToValueAtTime(0.0001, t + spec.decaySec);

      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(spec.baseFreqHz * 0.82, t);
      osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.95, t + spec.decaySec * 0.55);

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 980;
      lp.Q.value = 3.0;

      osc.connect(lp);
      lp.connect(env);
      env.connect(this.output);
      osc.start(t);
      register(env, [osc], t + spec.decaySec + 0.04);
    }
  }

  private synthMetallic(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const isClosed = spec.variant.includes("close") || spec.variant.includes("short");
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.03, vel * (isClosed ? 0.34 : 0.42)), now + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = Math.max(1800, spec.baseFreqHz * 0.65);

    const ratios = [1, 1.41, 1.98, 2.71];
    const oscs: AudioScheduledSourceNode[] = [];
    for (let i = 0; i < ratios.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(Math.min(12000, spec.baseFreqHz * ratios[i] * 0.7), now);
      const pg = ctx.createGain();
      pg.gain.value = 0.28 / (i + 1);
      osc.connect(pg);
      pg.connect(hp);
      osc.start(now);
      oscs.push(osc);
    }

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const ng = ctx.createGain();
    ng.gain.value = isClosed ? 0.28 : 0.14;
    noise.connect(ng);
    ng.connect(hp);
    noise.start(now);
    oscs.push(noise);

    hp.connect(env);
    env.connect(this.output);
    register(env, oscs, now + spec.decaySec + 0.04);
  }

  private synthStick(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.03, vel * 0.65), now + 0.0015);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = spec.baseFreqHz;
    bp.Q.value = spec.variant === "khartaal" ? 5.5 : 8.5;

    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(spec.baseFreqHz * 1.05, now);
    osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.92, now + spec.decaySec);

    const noise = ctx.createBufferSource();
    noise.buffer = getWhiteNoiseBuffer(ctx);
    const ng = ctx.createGain();
    ng.gain.value = spec.variant === "khartaal" ? 0.48 : 0.35;

    osc.connect(bp);
    noise.connect(ng);
    ng.connect(bp);
    bp.connect(env);
    env.connect(this.output);

    osc.start(now);
    noise.start(now);
    register(env, [osc, noise], now + spec.decaySec + 0.03);
  }

  private synthClap(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const bursts = spec.variant === "snap" ? [0] : [0, 0.011, 0.022];
    const oscs: AudioScheduledSourceNode[] = [];
    const masterEnv = ctx.createGain();
    masterEnv.gain.setValueAtTime(vel * 0.72, now);
    masterEnv.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = spec.baseFreqHz;
    bp.Q.value = spec.variant === "snap" ? 3.5 : 1.4;

    bursts.forEach((offset, idx) => {
      const noise = ctx.createBufferSource();
      noise.buffer = getWhiteNoiseBuffer(ctx);
      const bg = ctx.createGain();
      const t = now + offset;
      bg.gain.setValueAtTime(idx === bursts.length - 1 ? 1.0 : 0.65, t);
      bg.gain.exponentialRampToValueAtTime(0.001, t + (idx === bursts.length - 1 ? spec.decaySec : 0.018));
      noise.connect(bg);
      bg.connect(bp);
      noise.start(t);
      oscs.push(noise);
    });

    bp.connect(masterEnv);
    masterEnv.connect(this.output);
    register(masterEnv, oscs, now + spec.decaySec + 0.05);
  }

  private synthScat(
    ctx: BaseAudioContext,
    now: number,
    spec: IndianKitNoteSpec,
    vel: number,
    register: (gain: GainNode, nodes: AudioScheduledSourceNode[], endTime: number) => void
  ): void {
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(Math.max(0.04, vel * 0.55), now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, now + spec.decaySec);

    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(spec.baseFreqHz, now);
    osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 1.24, now + spec.decaySec * 0.45);
    osc.frequency.exponentialRampToValueAtTime(spec.baseFreqHz * 0.96, now + spec.decaySec);

    const f1 = ctx.createBiquadFilter();
    f1.type = "bandpass";
    f1.frequency.setValueAtTime(720, now);
    f1.frequency.linearRampToValueAtTime(1180, now + spec.decaySec * 0.5);
    f1.Q.value = 4.2;

    osc.connect(f1);
    f1.connect(env);
    env.connect(this.output);
    osc.start(now);
    register(env, [osc], now + spec.decaySec + 0.04);
  }
}

export const indianPercSynth = new IndianPercSynth();
