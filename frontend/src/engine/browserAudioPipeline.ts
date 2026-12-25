/**
 * 100% client-side, MIT clean-room DSP audio analysis & 10-stem separation engine.
 *
 * Runs directly on stereo PCM (`Float32Array` L/R + sampleRate) with zero paid APIs
 * and zero backend required. Periodically yields to the event loop so mobile UI stays
 * responsive during STFT/HPSS/chord analysis.
 */

import {
  CANONICAL_MUSICAL_SECTIONS,
  CHORD_TYPES,
  CHORD_TYPE_TO_INDEX,
  NOTE_NAMES,
  type ChordType,
} from "./types";

export interface StereoPcm {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  durationSec: number;
}

export interface WaveformPeaks {
  mins: number[];
  maxs: number[];
  duration_sec: number;
  sample_rate: number;
  channels: number;
  buckets: number;
  num_frames: number;
}

export interface ChordBarInfo {
  bar: number;
  start_sec: number;
  end_sec: number;
  root: number;
  root_name: string;
  chord_type: ChordType;
  chord_type_id: number;
  label: string;
  confidence: number;
  bass_note: number | null;
}

export interface BrowserAnalysisResult {
  bpm: number;
  time_sig_num: number;
  time_sig_denom: number;
  beat_times_sec: number[];
  downbeat_times_sec: number[];
  bar_boundaries_sec: number[];
  beat1_offset_sec: number;
  duration_sec: number;
  total_bars: number;
  energy_per_bar: number[];
  chords_per_bar: ChordBarInfo[];
  dominant_chord: ChordBarInfo;
  key_sig_sf: number;
  key_sig_mi: number;
  key_label: string;
  waveform_peaks: WaveformPeaks;
  engine_used: string;
}

export interface IndianPercHit {
  time_sec: number;
  instrument: string;
  midi_note: number;
  velocity: number;
}

export interface StemMixParams {
  volume: number;
  pan: number;
  expression: number;
  reverb: number;
  chorus: number;
  variation: number;
}

export interface SeparatedStem {
  name: string;
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  duration_sec: number;
  rms_db: number;
  peak_db: number;
  pan_estimate: number;
  muted_by_default: boolean;
  mix_params: StemMixParams;
  readonly wavBytes: Uint8Array;
  getWavBytes: () => Uint8Array;
}

export interface BrowserSeparationResult {
  stems: Record<string, SeparatedStem>;
  vocalFreeMix: StereoPcm;
  sampleRate: number;
  duration_sec: number;
  original_duration_sec: number;
  truncated: boolean;
  vocals_removed: boolean;
  indian_perc_events: IndianPercHit[];
  engine_used: string;
  mix_estimates: Record<
    string,
    StemMixParams & { rms_db: number; peak_db: number; pan_estimate: number }
  >;
}

export interface SectionSuggestion {
  name: string;
  start_bar: number;
  bars: number;
  energy_label: "low" | "medium" | "high";
  confidence: number;
  advisor_source: string;
}

export interface AnalyzeAudioOptions {
  overrideBpm?: number;
  overrideMeter?: [number, number];
}

export interface SeparateStemsOptions {
  indianPercussionMode?: boolean;
  onProgress?: (stage: string, pct: number, msg: string) => void;
}

export const INSTRUMENTAL_STEM_NAMES = [
  "kick",
  "snare",
  "hihat",
  "toms",
  "cymbals_perc",
  "bass",
  "guitar",
  "piano",
  "other",
] as const;

export const ALL_BROWSER_STEM_NAMES = [
  ...INSTRUMENTAL_STEM_NAMES,
  "vocals",
] as const;

/** Verified PSR-SX920 IndianKit MIDI note IDs (matched to `drum_kits.json`). */
export const INDIAN_KIT_DETECTOR_NOTES = {
  baya_ge: 24,
  baya_ghe: 26,
  tabla_na: 28,
  tabla_tin: 29,
  tablabaya_dha: 30,
  dhol_open: 31,
  dholak_open: 45,
  dholak_mute: 46,
  dholak_slap: 47,
  mridangam_na: 51,
  manjira_open: 68,
  manjira_close: 69,
} as const;

const CANDIDATE_METERS: ReadonlyArray<[number, number]> = [
  [4, 4],
  [3, 4],
  [6, 8],
  [7, 8],
  [5, 4],
];

/** Exact 34 active Yamaha SFF chord pitch-class templates (matching `beat_chord.py`). */
export const YAMAHA_CHORD_INTERVALS: Record<string, readonly number[]> = {
  Maj: [0, 4, 7],
  Maj6: [0, 4, 7, 9],
  Maj7: [0, 4, 7, 11],
  "Maj7#11": [0, 4, 6, 7, 11],
  "Maj(9)": [0, 2, 4, 7],
  "Maj7(9)": [0, 2, 4, 7, 11],
  "Maj6(9)": [0, 2, 4, 7, 9],
  aug: [0, 4, 8],
  min: [0, 3, 7],
  min6: [0, 3, 7, 9],
  min7: [0, 3, 7, 10],
  m7b5: [0, 3, 6, 10],
  "min(9)": [0, 2, 3, 7],
  "min7(9)": [0, 2, 3, 7, 10],
  "min7(11)": [0, 3, 5, 7, 10],
  minMaj7: [0, 3, 7, 11],
  "minMaj7(9)": [0, 2, 3, 7, 11],
  dim: [0, 3, 6],
  dim7: [0, 3, 6, 9],
  "7th": [0, 4, 7, 10],
  "7sus4": [0, 5, 7, 10],
  "7b5": [0, 4, 6, 10],
  "7(9)": [0, 2, 4, 7, 10],
  "7#11": [0, 4, 6, 7, 10],
  "7(13)": [0, 4, 7, 9, 10],
  "7(b9)": [0, 1, 4, 7, 10],
  "7(b13)": [0, 4, 7, 8, 10],
  "7(#9)": [0, 3, 4, 7, 10],
  Maj7aug: [0, 4, 8, 11],
  "7aug": [0, 4, 8, 10],
  "1+8": [0],
  "1+5": [0, 7],
  sus4: [0, 5, 7],
  "1+2+5": [0, 2, 7],
};

const YAMAHA_CHORD_PRIORS: Record<string, number> = {
  Maj: 1.0,
  min: 0.99,
  "7th": 0.93,
  min7: 0.93,
  Maj7: 0.92,
  sus4: 0.88,
  "7sus4": 0.87,
  dim: 0.86,
  aug: 0.85,
  m7b5: 0.85,
  Maj6: 0.84,
  min6: 0.84,
  dim7: 0.82,
  "Maj(9)": 0.81,
  "min(9)": 0.81,
  "7(9)": 0.8,
  "Maj7(9)": 0.79,
  "min7(9)": 0.79,
  "min7(11)": 0.78,
  "Maj6(9)": 0.77,
  minMaj7: 0.77,
  "minMaj7(9)": 0.75,
  "Maj7#11": 0.75,
  "7b5": 0.75,
  "7#11": 0.74,
  "7(13)": 0.74,
  "7(b9)": 0.73,
  "7(b13)": 0.73,
  "7(#9)": 0.73,
  Maj7aug: 0.72,
  "7aug": 0.72,
  "1+5": 0.8,
  "1+8": 0.7,
  "1+2+5": 0.76,
};

const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const MAJOR_PC_TO_SF: Record<number, number> = {
  0: 0, 7: 1, 2: 2, 9: 3, 4: 4, 11: 5, 6: 6, 1: -5, 5: -1, 10: -2, 3: -3, 8: -4,
};
const MINOR_PC_TO_SF: Record<number, number> = {
  9: 0, 4: 1, 11: 2, 6: 3, 1: 4, 8: 5, 3: 6, 2: -1, 7: -2, 0: -3, 5: -4, 10: -5,
};

const DISPLAY_SUFFIX: Record<string, string> = {
  Maj: "",
  min: "m",
  "7th": "7",
  Maj7: "Maj7",
  min7: "m7",
  dim: "dim",
  dim7: "dim7",
  aug: "aug",
  sus4: "sus4",
  "7sus4": "7sus4",
  m7b5: "m7b5",
  "1+5": "5",
  "1+8": "1+8",
  cancel: "N.C.",
};

interface ChordTemplateMeta {
  root: number;
  chordType: ChordType;
  chordTypeId: number;
  prior: number;
  vec: Float32Array;
}

const CHORD_TEMPLATES: ChordTemplateMeta[] = (() => {
  const active = CHORD_TYPES.filter((ct) => ct !== "cancel");
  const out: ChordTemplateMeta[] = [];
  for (let root = 0; root < 12; root++) {
    for (const ct of active) {
      const intervals = YAMAHA_CHORD_INTERVALS[ct];
      const vec = new Float32Array(12);
      for (let i = 0; i < intervals.length; i++) {
        const iv = intervals[i];
        const w = i === 0 ? 1.0 : iv === 3 || iv === 4 || iv === 7 ? 0.92 : 0.78;
        const pc = (root + iv) % 12;
        if (w > vec[pc]) vec[pc] = w;
      }
      let normSq = 0;
      for (let i = 0; i < 12; i++) normSq += vec[i] * vec[i];
      const norm = Math.sqrt(normSq);
      if (norm > 0) {
        for (let i = 0; i < 12; i++) vec[i] /= norm;
      }
      out.push({
        root,
        chordType: ct,
        chordTypeId: CHORD_TYPE_TO_INDEX[ct],
        prior: YAMAHA_CHORD_PRIORS[ct] ?? 0.75,
        vec,
      });
    }
  }
  return out;
})();

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function roundTo(v: number, decimals: number): number {
  const p = 10 ** decimals;
  return Math.round(v * p) / p;
}

function chordLabel(root: number, chordType: ChordType): string {
  if (chordType === "cancel") return "N.C.";
  const suffix = DISPLAY_SUFFIX[chordType] ?? chordType;
  return `${NOTE_NAMES[((root % 12) + 12) % 12]}${suffix}`;
}

function emitProgress(
  cb: SeparateStemsOptions["onProgress"],
  stage: string,
  pct: number,
  msg: string
): void {
  if (!cb) return;
  try {
    cb(stage, Math.round(clamp(pct, 0, 100)), msg);
  } catch {
    // Ignore progress callback exceptions.
  }
}

// ---------------------------------------------------------------------------
// Fast Iterative Radix-2 Cooley-Tukey FFT / IFFT
// ---------------------------------------------------------------------------

interface FftCacheEntry {
  bitRev: Uint32Array;
  cosTable: Float32Array;
  sinTable: Float32Array;
}

const fftCache = new Map<number, FftCacheEntry>();

function getFftTables(n: number): FftCacheEntry {
  const cached = fftCache.get(n);
  if (cached) return cached;
  if (n < 2 || (n & (n - 1)) !== 0) {
    throw new Error(`FFT size must be a power of 2 >= 2, got ${n}`);
  }
  const bits = Math.round(Math.log2(n));
  const bitRev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>>= 1;
    }
    bitRev[i] = rev;
  }
  const half = n >> 1;
  const cosTable = new Float32Array(half);
  const sinTable = new Float32Array(half);
  for (let k = 0; k < half; k++) {
    const angle = (-2 * Math.PI * k) / n;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }
  const entry: FftCacheEntry = { bitRev, cosTable, sinTable };
  fftCache.set(n, entry);
  return entry;
}

const hannCache = new Map<number, Float32Array>();

export function getHannWindow(size: number): Float32Array {
  const cached = hannCache.get(size);
  if (cached) return cached;
  const w = new Float32Array(size);
  const denom = Math.max(1, size); // Periodic Hann window for exact COLA.
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  }
  hannCache.set(size, w);
  return w;
}

/** Iterative in-place Radix-2 Cooley-Tukey FFT/IFFT (`re.length === im.length`, power of 2). */
export function fftInPlace(
  re: Float32Array,
  im: Float32Array,
  inverse: boolean = false
): void {
  const n = re.length;
  const { bitRev, cosTable, sinTable } = getFftTables(n);

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      let tableIdx = 0;
      for (let k = 0; k < half; k++) {
        const c = cosTable[tableIdx];
        const s = sign * sinTable[tableIdx];
        tableIdx += step;

        const i0 = start + k;
        const i1 = i0 + half;
        const tRe = c * re[i1] - s * im[i1];
        const tIm = s * re[i1] + c * im[i1];
        re[i1] = re[i0] - tRe;
        im[i1] = im[i0] - tIm;
        re[i0] += tRe;
        im[i0] += tIm;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

// ---------------------------------------------------------------------------
// Zero-phase Biquad Filtering & Resampling
// ---------------------------------------------------------------------------

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function designLowpassBiquad(sr: number, cutoffHz: number, q = Math.SQRT1_2): BiquadCoeffs {
  const fc = clamp(cutoffHz, 5, sr * 0.48);
  const w0 = (2 * Math.PI * fc) / sr;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cosW0) * 0.5) / a0,
    b1: (1 - cosW0) / a0,
    b2: ((1 - cosW0) * 0.5) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function designHighpassBiquad(sr: number, cutoffHz: number, q = Math.SQRT1_2): BiquadCoeffs {
  const fc = clamp(cutoffHz, 5, sr * 0.48);
  const w0 = (2 * Math.PI * fc) / sr;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW0) * 0.5) / a0,
    b1: -(1 + cosW0) / a0,
    b2: ((1 + cosW0) * 0.5) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function applyBiquadForward(src: Float32Array, c: BiquadCoeffs, dst: Float32Array): void {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < src.length; i++) {
    const x0 = src[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    dst[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
}

function applyZeroPhaseBiquad(src: Float32Array, c: BiquadCoeffs): Float32Array {
  const n = src.length;
  const tmp = new Float32Array(n);
  applyBiquadForward(src, c, tmp);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const out = new Float32Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const x0 = tmp[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function bandpassZeroPhase(
  src: Float32Array,
  sr: number,
  lowHz: number,
  highHz: number
): Float32Array {
  const hp = designHighpassBiquad(sr, lowHz);
  const lp = designLowpassBiquad(sr, highHz);
  return applyZeroPhaseBiquad(applyZeroPhaseBiquad(src, hp), lp);
}

/** Resample mono Float32Array with zero-phase anti-alias lowpass when downsampling. */
export function resampleMono(
  samples: Float32Array,
  srcSr: number,
  dstSr: number
): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  if (srcSr <= 0 || dstSr <= 0) {
    throw new Error(`Invalid sample rates: srcSr=${srcSr}, dstSr=${dstSr}`);
  }
  if (srcSr === dstSr) return samples.slice();

  let input = samples;
  if (dstSr < srcSr) {
    const lp = designLowpassBiquad(srcSr, 0.45 * dstSr);
    input = applyZeroPhaseBiquad(samples, lp);
  }

  const ratio = srcSr / dstSr;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  const lastIdx = input.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = i0 < lastIdx ? i0 + 1 : lastIdx;
    const frac = pos - i0;
    out[i] = input[i0] + (input[i1] - input[i0]) * frac;
  }
  return out;
}

export function resampleStereo(pcm: StereoPcm, dstSr: number): StereoPcm {
  if (pcm.sampleRate === dstSr) return pcm;
  const left = resampleMono(pcm.left, pcm.sampleRate, dstSr);
  const right = resampleMono(pcm.right, pcm.sampleRate, dstSr);
  return {
    left,
    right,
    sampleRate: dstSr,
    durationSec: left.length / dstSr,
  };
}

// ---------------------------------------------------------------------------
// Pure-TS WAV Decoder & Encoder + Browser File Decode
// ---------------------------------------------------------------------------

/** Decode RIFF/WAVE bytes (PCM 8/16/24/32-bit, float 32/64-bit, mono/stereo/multi) into StereoPcm. */
export function parseWavBuffer(buf: ArrayBuffer): StereoPcm {
  if (buf.byteLength < 12) {
    throw new Error("Invalid WAV buffer: too short.");
  }
  const view = new DataView(buf);
  const readTag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );

  if (readTag(0) !== "RIFF" || readTag(8) !== "WAVE") {
    throw new Error("Invalid WAV header: missing RIFF/WAVE signature.");
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const chunkId = readTag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = Math.min(buf.byteLength, chunkStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = view.getUint16(chunkStart, true);
      numChannels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      blockAlign = view.getUint16(chunkStart + 12, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
      if (audioFormat === 0xfffe && chunkSize >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: check SubFormat GUID first 2 bytes (1=PCM, 3=IEEE Float).
        audioFormat = view.getUint16(chunkStart + 24, true);
      }
    } else if (chunkId === "data") {
      dataOffset = chunkStart;
      dataLength = chunkEnd - chunkStart;
      if (sampleRate > 0) break;
    }

    offset = chunkStart + chunkSize + (chunkSize & 1);
  }

  if (dataOffset < 0 || numChannels < 1 || sampleRate < 1 || bitsPerSample < 8) {
    throw new Error("Invalid WAV file: missing fmt or data chunk.");
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV encoding format tag: ${audioFormat}`);
  }

  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameSize = blockAlign > 0 ? blockAlign : numChannels * bytesPerSample;
  const numFrames = Math.floor(dataLength / frameSize);
  const left = new Float32Array(numFrames);
  const right = new Float32Array(numFrames);

  const decodeSample = (bytePos: number): number => {
    if (audioFormat === 3) {
      if (bitsPerSample === 32) return clamp(view.getFloat32(bytePos, true), -1, 1);
      if (bitsPerSample === 64) return clamp(view.getFloat64(bytePos, true), -1, 1);
      throw new Error(`Unsupported IEEE float bit depth: ${bitsPerSample}`);
    }
    switch (bitsPerSample) {
      case 8:
        return (view.getUint8(bytePos) - 128) / 128;
      case 16:
        return view.getInt16(bytePos, true) / 32768;
      case 24: {
        const b0 = view.getUint8(bytePos);
        const b1 = view.getUint8(bytePos + 1);
        const b2 = view.getUint8(bytePos + 2);
        let val = b0 | (b1 << 8) | (b2 << 16);
        if (val & 0x800000) val -= 0x1000000;
        return val / 8388608;
      }
      case 32:
        return view.getInt32(bytePos, true) / 2147483648;
      default:
        throw new Error(`Unsupported PCM bit depth: ${bitsPerSample}`);
    }
  };

  for (let i = 0; i < numFrames; i++) {
    const base = dataOffset + i * frameSize;
    if (numChannels === 1) {
      const s = decodeSample(base);
      left[i] = s;
      right[i] = s;
    } else {
      left[i] = decodeSample(base);
      right[i] = decodeSample(base + bytesPerSample);
    }
  }

  return {
    left,
    right,
    sampleRate,
    durationSec: numFrames / sampleRate,
  };
}

/** Encode stereo Float32Array PCM to 16-bit signed LE RIFF/WAVE bytes. */
export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sr: number
): Uint8Array {
  const numFrames = Math.min(left.length, right.length);
  const sampleRate = Math.max(1, Math.round(sr));
  const dataBytes = numFrames * 4; // 2 channels * 2 bytes
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // Stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < numFrames; i++) {
    const l = clamp(left[i], -1, 1);
    const r = clamp(right[i], -1, 1);
    view.setInt16(pos, l < 0 ? Math.round(l * 32768) : Math.round(l * 32767), true);
    view.setInt16(pos + 2, r < 0 ? Math.round(r * 32768) : Math.round(r * 32767), true);
    pos += 4;
  }

  return new Uint8Array(buf);
}

/** Decode File or ArrayBuffer via browser AudioContext (MP3/WAV/FLAC/M4A/OGG/AAC/WebM) with pure-TS WAV fallback. */
export async function decodeAudioFileInBrowser(
  fileOrBuf: File | ArrayBuffer,
  audioCtx?: AudioContext
): Promise<StereoPcm> {
  const rawBuf =
    fileOrBuf instanceof ArrayBuffer ? fileOrBuf : await fileOrBuf.arrayBuffer();
  if (rawBuf.byteLength === 0) {
    throw new Error("Audio file is empty.");
  }

  const g = globalThis as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  let ctx = audioCtx;
  let createdCtx = false;
  if (!ctx && (g.AudioContext || g.webkitAudioContext)) {
    const Ctor = g.AudioContext || g.webkitAudioContext;
    try {
      ctx = Ctor ? new Ctor() : undefined;
      createdCtx = Boolean(ctx);
    } catch {
      ctx = undefined;
    }
  }

  if (ctx && typeof ctx.decodeAudioData === "function") {
    try {
      // Slice before decode because WebAudio detaches the passed ArrayBuffer.
      const audioBuffer = await ctx.decodeAudioData(rawBuf.slice(0));
      const left = audioBuffer.getChannelData(0).slice();
      const right =
        audioBuffer.numberOfChannels > 1
          ? audioBuffer.getChannelData(1).slice()
          : left.slice();
      return {
        left,
        right,
        sampleRate: audioBuffer.sampleRate,
        durationSec: audioBuffer.duration,
      };
    } catch (decodeErr) {
      try {
        return parseWavBuffer(rawBuf);
      } catch {
        const msg =
          decodeErr instanceof Error ? decodeErr.message : String(decodeErr);
        throw new Error(
          `Could not decode audio file (${msg}). Try WAV, MP3, M4A, OGG, FLAC, AAC, or WebM.`
        );
      }
    } finally {
      if (createdCtx && ctx && typeof ctx.close === "function") {
        void ctx.close().catch(() => undefined);
      }
    }
  }

  return parseWavBuffer(rawBuf);
}

/** Compute real min/max waveform peaks across `buckets` intervals from stereo PCM. */
export function computeRealWaveformPeaks(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  buckets: number = 512
): WaveformPeaks {
  const numFrames = Math.min(left.length, right.length);
  const safeSr = Math.max(1, sr);
  const durationSec = numFrames / safeSr;
  const nBuckets = Math.max(16, Math.min(4096, Math.round(buckets)));

  if (numFrames === 0) {
    return {
      mins: new Array<number>(nBuckets).fill(0),
      maxs: new Array<number>(nBuckets).fill(0),
      duration_sec: 0,
      sample_rate: safeSr,
      channels: 2,
      buckets: nBuckets,
      num_frames: 0,
    };
  }

  const mins = new Array<number>(nBuckets);
  const maxs = new Array<number>(nBuckets);
  const samplesPerBucket = numFrames / nBuckets;

  for (let b = 0; b < nBuckets; b++) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(numFrames, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    let lo = 1.0;
    let hi = -1.0;
    for (let i = start; i < end; i++) {
      const m = 0.5 * (left[i] + right[i]);
      if (m < lo) lo = m;
      if (m > hi) hi = m;
    }
    mins[b] = roundTo(clamp(lo, -1, 1), 4);
    maxs[b] = roundTo(clamp(hi, -1, 1), 4);
  }

  return {
    mins,
    maxs,
    duration_sec: roundTo(durationSec, 4),
    sample_rate: safeSr,
    channels: 2,
    buckets: nBuckets,
    num_frames: numFrames,
  };
}

// ---------------------------------------------------------------------------
// Audio Analysis: Tempo, Meter, Downbeats, 35-Template Chords & Key
// ---------------------------------------------------------------------------

function autocorrScore(signal: Float32Array, lag: number): number {
  const n = signal.length;
  if (lag <= 0 || lag >= n) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const limit = n - lag;
  for (let i = 0; i < limit; i++) {
    const a = signal[i];
    const b = signal[i + lag];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA * normB);
  return denom < 1e-8 ? 0 : dot / denom;
}

function autocorrScoreFloatLag(signal: Float32Array, lag: number): number {
  if (lag < 1 || lag >= signal.length - 1) return 0;
  const lo = Math.floor(lag);
  const frac = lag - lo;
  return (1 - frac) * autocorrScore(signal, lo) + frac * autocorrScore(signal, lo + 1);
}

function smoothMovingAverageSubtract(env: Float32Array, halfWin: number): Float32Array {
  const n = env.length;
  const out = new Float32Array(n);
  if (n === 0) return out;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + env[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - halfWin);
    const b = Math.min(n, i + halfWin + 1);
    const mean = (prefix[b] - prefix[a]) / (b - a);
    const v = env[i] - mean * 0.75;
    out[i] = v > 0 ? v : 0;
  }
  return out;
}

function estimateBpmFromOnsetEnv(
  env: Float32Array,
  frameRate: number,
  overrideBpm?: number
): number {
  if (overrideBpm && Number.isFinite(overrideBpm) && overrideBpm > 0) {
    return roundTo(clamp(overrideBpm, 30, 300), 2);
  }
  const n = env.length;
  if (n < 16) return 120;

  const minBpm = 60;
  const maxBpm = 190;
  const bpmStep = 0.5;
  const nSteps = Math.floor((maxBpm - minBpm) / bpmStep) + 1;
  const scores = new Float64Array(nSteps);

  let bestScore = -Infinity;
  let bestIdx = 0;

  for (let i = 0; i < nSteps; i++) {
    const bpm = minBpm + i * bpmStep;
    const lag = (60 / bpm) * frameRate;
    if (lag >= n - 2) continue;

    // Harmonic autocorrelation combines 1x beat lag with 2x (half-bar) and 4x (bar) support.
    const r1 = autocorrScoreFloatLag(env, lag);
    const r2 = lag * 2 < n - 2 ? autocorrScoreFloatLag(env, lag * 2) : 0;
    const r4 = lag * 4 < n - 2 ? autocorrScoreFloatLag(env, lag * 4) : 0;
    const raw = 0.58 * r1 + 0.27 * r2 + 0.15 * r4;

    // Gentle log-Gaussian prior centered at 118 BPM for octave disambiguation.
    const octDist = Math.log2(bpm / 118);
    const prior = Math.exp(-0.5 * (octDist / 0.65) ** 2);
    const score = raw * (0.72 + 0.28 * prior);
    scores[i] = score;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  let bestBpm = minBpm + bestIdx * bpmStep;
  // Parabolic refinement around peak.
  if (bestIdx > 0 && bestIdx < nSteps - 1) {
    const y0 = scores[bestIdx - 1];
    const y1 = scores[bestIdx];
    const y2 = scores[bestIdx + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-8) {
      const delta = clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5);
      bestBpm += delta * bpmStep;
    }
  }

  // Octave disambiguation via phase-locked pulse energy across [0.5x, 1x, 2x].
  const combScore = (candBpm: number): number => {
    const period = (60 / candBpm) * frameRate;
    if (period < 4 || period > n / 2) return -1;
    const nPhases = Math.min(24, Math.max(4, Math.round(period)));
    let maxEnergy = 0;
    for (let ph = 0; ph < nPhases; ph++) {
      const start = (ph / nPhases) * period;
      let sum = 0;
      let count = 0;
      for (let t = start; t < n; t += period) {
        const idx = Math.round(t);
        let loc = 0;
        for (let d = -1; d <= 1; d++) {
          const j = idx + d;
          if (j >= 0 && j < n && env[j] > loc) loc = env[j];
        }
        sum += loc;
        count++;
      }
      const avg = count > 0 ? sum / count : 0;
      if (avg > maxEnergy) maxEnergy = avg;
    }
    return maxEnergy;
  };

  const c1 = combScore(bestBpm);
  if (bestBpm < 95 && bestBpm * 2 <= 185) {
    const c2 = combScore(bestBpm * 2);
    if (c2 > c1 * 1.04) bestBpm *= 2;
  } else if (bestBpm > 155 && bestBpm * 0.5 >= 65) {
    const ch = combScore(bestBpm * 0.5);
    if (ch >= c1 * 0.96) bestBpm *= 0.5;
  }

  return roundTo(clamp(bestBpm, minBpm, maxBpm), 2);
}

function estimateMeter(
  onsetEnv: Float32Array,
  lowOnsetEnv: Float32Array,
  frameRate: number,
  bpm: number,
  durationSec: number,
  overrideMeter?: [number, number]
): [number, number] {
  if (overrideMeter) {
    return [Math.max(1, Math.round(overrideMeter[0])), Math.max(1, Math.round(overrideMeter[1]))];
  }
  if (durationSec <= 0.1 || onsetEnv.length < 16) return [4, 4];

  const len = Math.min(onsetEnv.length, lowOnsetEnv.length);
  const combined = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    combined[i] = 0.55 * onsetEnv[i] + 0.45 * lowOnsetEnv[i];
  }

  const beatPeriodSec = 60 / Math.max(bpm, 20);
  let dupletEnergy = 0;
  let tripletEnergy = 0;
  let count = 0;
  for (let t = 0; t + beatPeriodSec < durationSec; t += beatPeriodSec) {
    const i2 = Math.round((t + beatPeriodSec / 2) * frameRate);
    const i3a = Math.round((t + beatPeriodSec / 3) * frameRate);
    const i3b = Math.round((t + (2 * beatPeriodSec) / 3) * frameRate);
    if (i2 >= 0 && i2 < len && i3a >= 0 && i3a < len && i3b >= 0 && i3b < len) {
      dupletEnergy += onsetEnv[i2];
      tripletEnergy += 0.5 * (onsetEnv[i3a] + onsetEnv[i3b]);
      count++;
    }
  }
  const tripletRatio = count > 0 ? tripletEnergy / (dupletEnergy + 1e-6) : 0;

  const lagScore = (beats: number) => autocorrScore(combined, Math.round(beats * beatPeriodSec * frameRate));
  const l3 = lagScore(3);
  const l4 = lagScore(4);
  const l5 = lagScore(5);
  const l6 = lagScore(6);
  const l7 = lagScore(7);

  const scores: Record<string, number> = {
    "4/4": l4 + 0.1,
    "3/4": l3,
    "6/8": l6 + (tripletRatio > 1.18 ? 0.28 : 0),
    "5/4": l5 - 0.04,
    "7/8": l7 - 0.04,
  };

  let bestMeter: [number, number] = [4, 4];
  let bestVal = -Infinity;
  for (const m of CANDIDATE_METERS) {
    const sc = scores[`${m[0]}/${m[1]}`];
    if (sc > bestVal) {
      bestVal = sc;
      bestMeter = m;
    }
  }

  if (bestMeter[0] === 6 && bestMeter[1] === 8 && tripletRatio <= 1.1 && l4 >= l6 - 0.08) {
    bestMeter = [4, 4];
  }
  return bestMeter;
}

function buildBarGrid(
  lowOnsetEnv: Float32Array,
  onsetEnv: Float32Array,
  frameRate: number,
  bpm: number,
  timeSigNum: number,
  timeSigDenom: number,
  durationSec: number
): {
  beat1OffsetSec: number;
  beatTimesSec: number[];
  downbeatTimesSec: number[];
  barBoundariesSec: number[];
} {
  const barDurSec = timeSigNum * (4 / timeSigDenom) * (60 / Math.max(bpm, 20));
  const beatDurSec =
    timeSigNum === 6 && timeSigDenom === 8
      ? barDurSec / 2
      : timeSigDenom === 4
        ? 60 / Math.max(bpm, 20)
        : barDurSec / Math.max(1, timeSigNum);

  const envLen = Math.min(lowOnsetEnv.length, onsetEnv.length);
  const combined = new Float32Array(envLen);
  for (let i = 0; i < envLen; i++) {
    combined[i] = 0.65 * lowOnsetEnv[i] + 0.35 * onsetEnv[i];
  }

  let beat1Offset = 0;
  if (envLen > 0 && barDurSec > 0.2 && durationSec > 0.2) {
    const nSteps = Math.max(1, Math.min(120, Math.round(barDurSec / 0.02)));
    const maxPhase = Math.min(barDurSec, Math.max(0, durationSec - 0.1));
    let bestScore = -1;
    let bestPhase = 0;
    for (let s = 0; s < nSteps; s++) {
      const ph = (s / nSteps) * maxPhase;
      let sum = 0;
      let count = 0;
      for (let t = ph; t < durationSec; t += barDurSec) {
        const idx = clamp(Math.round(t * frameRate), 0, envLen - 1);
        let locMax = 0;
        for (let k = Math.max(0, idx - 1); k <= Math.min(envLen - 1, idx + 1); k++) {
          if (combined[k] > locMax) locMax = combined[k];
        }
        sum += locMax;
        count++;
      }
      const avg = count > 0 ? sum / count : 0;
      if (avg > bestScore) {
        bestScore = avg;
        bestPhase = ph;
      }
    }
    beat1Offset = bestPhase;
  }

  if (beat1Offset < 0.06) beat1Offset = 0;

  const barBoundaries: number[] = [];
  for (let t = beat1Offset; t < durationSec - 0.05; t += barDurSec) {
    barBoundaries.push(roundTo(t, 4));
  }
  if (barBoundaries.length === 0) {
    barBoundaries.push(0, roundTo(Math.max(durationSec, barDurSec), 4));
  } else {
    const last = barBoundaries[barBoundaries.length - 1];
    if (last < durationSec) {
      if (durationSec - last >= 0.35 * barDurSec || barBoundaries.length === 1) {
        barBoundaries.push(roundTo(durationSec, 4));
      } else {
        barBoundaries[barBoundaries.length - 1] = roundTo(durationSec, 4);
      }
    }
  }

  const downbeats = barBoundaries.slice(0, -1);
  const beats: number[] = [];
  for (let bt = beat1Offset; bt < durationSec; bt += beatDurSec) {
    beats.push(roundTo(bt, 4));
  }

  return {
    beat1OffsetSec: roundTo(beat1Offset, 4),
    beatTimesSec: beats,
    downbeatTimesSec: downbeats,
    barBoundariesSec: barBoundaries,
  };
}

function pearsonCorr(a: Float64Array, b: number[], rollB: number): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < 12; i++) {
    meanA += a[i];
    meanB += b[(i - rollB + 12) % 12];
  }
  meanA /= 12;
  meanB /= 12;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < 12; i++) {
    const da = a[i] - meanA;
    const db = b[(i - rollB + 12) % 12] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den < 1e-12 ? 0 : num / den;
}

function estimateKeyKrumhansl(chromaMean: Float64Array): {
  sf: number;
  mi: number;
  label: string;
} {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += chromaMean[i];
  if (sum < 1e-8) return { sf: 0, mi: 0, label: "C Major" };

  let bestCorr = -2;
  let bestRoot = 0;
  let bestMi = 0;
  for (let root = 0; root < 12; root++) {
    const cMaj = pearsonCorr(chromaMean, KS_MAJOR, root);
    if (cMaj > bestCorr) {
      bestCorr = cMaj;
      bestRoot = root;
      bestMi = 0;
    }
    const cMin = pearsonCorr(chromaMean, KS_MINOR, root);
    if (cMin > bestCorr) {
      bestCorr = cMin;
      bestRoot = root;
      bestMi = 1;
    }
  }

  if (bestMi === 0) {
    return {
      sf: MAJOR_PC_TO_SF[bestRoot] ?? 0,
      mi: 0,
      label: `${NOTE_NAMES[bestRoot]} Major`,
    };
  }
  return {
    sf: MINOR_PC_TO_SF[bestRoot] ?? 0,
    mi: 1,
    label: `${NOTE_NAMES[bestRoot]} Minor`,
  };
}

function viterbiSmoothChords(barScores: Float64Array[]): number[] {
  const nBars = barScores.length;
  const nStates = CHORD_TEMPLATES.length;
  if (nBars === 0) return [];
  if (nBars === 1) {
    let best = 0;
    for (let s = 1; s < nStates; s++) {
      if (barScores[0][s] > barScores[0][best]) best = s;
    }
    return [best];
  }

  const stayBonus = 0.08;
  const sameRootBonus = 0.03;

  const dpPrev = new Float64Array(barScores[0]);
  const dpCurr = new Float64Array(nStates);
  const back: Int32Array[] = [];

  for (let t = 1; t < nBars; t++) {
    const rowBack = new Int32Array(nStates);
    let bestGlobalIdx = 0;
    let bestGlobalVal = dpPrev[0];
    for (let s = 1; s < nStates; s++) {
      if (dpPrev[s] > bestGlobalVal) {
        bestGlobalVal = dpPrev[s];
        bestGlobalIdx = s;
      }
    }

    const bestRootIdx = new Int32Array(12);
    const bestRootVal = new Float64Array(12).fill(-Infinity);
    for (let s = 0; s < nStates; s++) {
      const r = CHORD_TEMPLATES[s].root;
      if (dpPrev[s] > bestRootVal[r]) {
        bestRootVal[r] = dpPrev[s];
        bestRootIdx[r] = s;
      }
    }

    const em = barScores[t];
    for (let s = 0; s < nStates; s++) {
      let candVal = bestGlobalVal;
      let candSrc = bestGlobalIdx;

      const stayVal = dpPrev[s] + stayBonus;
      if (stayVal > candVal) {
        candVal = stayVal;
        candSrc = s;
      }

      const r = CHORD_TEMPLATES[s].root;
      const rootVal = bestRootVal[r] + sameRootBonus;
      if (rootVal > candVal) {
        candVal = rootVal;
        candSrc = bestRootIdx[r];
      }

      dpCurr[s] = em[s] + candVal;
      rowBack[s] = candSrc;
    }

    back.push(rowBack);
    dpPrev.set(dpCurr);
  }

  const path = new Array<number>(nBars);
  let last = 0;
  for (let s = 1; s < nStates; s++) {
    if (dpPrev[s] > dpPrev[last]) last = s;
  }
  path[nBars - 1] = last;
  for (let t = nBars - 2; t >= 0; t--) {
    path[t] = back[t][path[t + 1]];
  }
  return path;
}

/**
 * Analyze stereo PCM directly in the browser:
 * tempo (BPM), meter, downbeats, bar boundaries, per-bar energy,
 * 35-template Yamaha chord progression + Viterbi smoothing, Krumhansl-Schmuckler key,
 * and real waveform peaks.
 */
export async function analyzeAudioInBrowser(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  opts: AnalyzeAudioOptions = {}
): Promise<BrowserAnalysisResult> {
  const numFrames = Math.min(left.length, right.length);
  const origSr = Math.max(1, sr);
  const durationSec = numFrames / origSr;
  const waveformPeaks = computeRealWaveformPeaks(left, right, origSr, 512);

  if (numFrames < 512) {
    const fallbackBar: ChordBarInfo = {
      bar: 0,
      start_sec: 0,
      end_sec: roundTo(Math.max(durationSec, 2), 4),
      root: 0,
      root_name: "C",
      chord_type: "Maj",
      chord_type_id: 0,
      label: "C",
      confidence: 0,
      bass_note: 0,
    };
    return {
      bpm: opts.overrideBpm ?? 120,
      time_sig_num: opts.overrideMeter?.[0] ?? 4,
      time_sig_denom: opts.overrideMeter?.[1] ?? 4,
      beat_times_sec: [0],
      downbeat_times_sec: [0],
      bar_boundaries_sec: [0, roundTo(Math.max(durationSec, 2), 4)],
      beat1_offset_sec: 0,
      duration_sec: roundTo(durationSec, 4),
      total_bars: 1,
      energy_per_bar: [0],
      chords_per_bar: [fallbackBar],
      dominant_chord: fallbackBar,
      key_sig_sf: 0,
      key_sig_mi: 0,
      key_label: "C Major",
      waveform_peaks: waveformPeaks,
      engine_used: "browser-dsp-stft",
    };
  }

  // Mix to mono & downsample to 22050 Hz for fast, accurate STFT analysis.
  const rawMono = new Float32Array(numFrames);
  for (let i = 0; i < numFrames; i++) rawMono[i] = 0.5 * (left[i] + right[i]);
  const anaSr = 22050;
  const y = origSr === anaSr ? rawMono : resampleMono(rawMono, origSr, anaSr);

  const fftSize = 2048;
  const hopSize = 512;
  const bins = (fftSize >> 1) + 1;
  const frameRate = anaSr / hopSize;
  const hann = getHannWindow(fftSize);
  const nStftFrames = Math.max(1, Math.floor((y.length - fftSize) / hopSize) + 1);

  const onsetEnv = new Float32Array(nStftFrames);
  const lowOnsetEnv = new Float32Array(nStftFrames);
  const prevLogMag = new Float32Array(bins);
  const lowMaxBin = Math.min(bins - 1, Math.ceil((200 * fftSize) / anaSr));

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);

  for (let f = 0; f < nStftFrames; f++) {
    const start = f * hopSize;
    for (let i = 0; i < fftSize; i++) {
      re[i] = (start + i < y.length ? y[start + i] : 0) * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im, false);

    let flux = 0;
    let lowFlux = 0;
    for (let b = 0; b < bins; b++) {
      const mag = Math.hypot(re[b], im[b]);
      const logMag = Math.log1p(100 * mag);
      const diff = logMag - prevLogMag[b];
      if (diff > 0) {
        flux += diff;
        if (b <= lowMaxBin) lowFlux += diff;
      }
      prevLogMag[b] = logMag;
    }
    onsetEnv[f] = flux;
    lowOnsetEnv[f] = lowFlux;

    if (f > 0 && f % 256 === 0) await yieldToUi();
  }

  const onsetClean = smoothMovingAverageSubtract(onsetEnv, 6);
  const lowOnsetClean = smoothMovingAverageSubtract(lowOnsetEnv, 6);

  const bpm = estimateBpmFromOnsetEnv(onsetClean, frameRate, opts.overrideBpm);
  const [tsNum, tsDenom] = estimateMeter(
    onsetClean,
    lowOnsetClean,
    frameRate,
    bpm,
    durationSec,
    opts.overrideMeter
  );

  const { beat1OffsetSec, beatTimesSec, downbeatTimesSec, barBoundariesSec } =
    buildBarGrid(lowOnsetClean, onsetClean, frameRate, bpm, tsNum, tsDenom, durationSec);

  const totalBars = Math.max(1, barBoundariesSec.length - 1);
  const barRms: number[] = [];
  for (let b = 0; b < totalBars; b++) {
    const s0 = clamp(Math.round(barBoundariesSec[b] * anaSr), 0, y.length);
    const s1 = clamp(Math.round(barBoundariesSec[b + 1] * anaSr), 0, y.length);
    if (s1 > s0) {
      let sq = 0;
      for (let i = s0; i < s1; i++) sq += y[i] * y[i];
      barRms.push(Math.sqrt(sq / (s1 - s0)));
    } else {
      barRms.push(0);
    }
  }
  const maxRms = barRms.reduce((m, v) => (v > m ? v : m), 0);
  const energyPerBar = barRms.map((r) => (maxRms > 1e-6 ? roundTo(r / maxRms, 4) : 0));

  await yieldToUi();

  // Higher-resolution 4096-pt FFT chromagram (5.38 Hz bins) for crisp chord & bass root tracking.
  const cFft = 4096;
  const cHop = 1024;
  const cBins = (cFft >> 1) + 1;
  const cHann = getHannWindow(cFft);
  const cRe = new Float32Array(cFft);
  const cIm = new Float32Array(cFft);
  const cFrameRate = anaSr / cHop;
  const nCFrames = Math.max(1, Math.floor((Math.max(y.length, cFft) - cFft) / cHop) + 1);

  const barChroma: Float64Array[] = Array.from({ length: totalBars }, () => new Float64Array(12));
  const barBassChroma: Float64Array[] = Array.from({ length: totalBars }, () => new Float64Array(12));
  const overallChroma = new Float64Array(12);

  // Precompute bin -> pitch-class fractional weights across 55 Hz..2100 Hz.
  const minChromaBin = Math.max(1, Math.floor((55 * cFft) / anaSr));
  const maxChromaBin = Math.min(cBins - 1, Math.ceil((2100 * cFft) / anaSr));
  const bassMaxBin = Math.min(maxChromaBin, Math.ceil((260 * cFft) / anaSr));
  const binPc = new Int8Array(cBins).fill(-1);
  for (let b = minChromaBin; b <= maxChromaBin; b++) {
    const freq = (b * anaSr) / cFft;
    const midi = 69 + 12 * Math.log2(freq / 440);
    const pc = ((Math.round(midi) % 12) + 12) % 12;
    binPc[b] = pc;
  }

  let curBar = 0;
  for (let f = 0; f < nCFrames; f++) {
    const tSec = (f * cHop + cFft * 0.5) / anaSr;
    while (curBar < totalBars - 1 && tSec >= barBoundariesSec[curBar + 1]) {
      curBar++;
    }
    const start = f * cHop;
    for (let i = 0; i < cFft; i++) {
      cRe[i] = (start + i < y.length ? y[start + i] : 0) * cHann[i];
      cIm[i] = 0;
    }
    fftInPlace(cRe, cIm, false);

    // Suppress broadband percussive spikes slightly via power compression.
    for (let b = minChromaBin; b <= maxChromaBin; b++) {
      const pc = binPc[b];
      if (pc < 0) continue;
      const mag = Math.hypot(cRe[b], cIm[b]);
      if (mag <= 1e-6) continue;
      const e = Math.pow(mag, 0.85);
      barChroma[curBar][pc] += e;
      overallChroma[pc] += e;
      if (b <= bassMaxBin) {
        barBassChroma[curBar][pc] += e;
      }
    }

    if (f > 0 && f % 128 === 0) await yieldToUi();
  }
  void cFrameRate;

  const nTemplates = CHORD_TEMPLATES.length;
  const barScores: Float64Array[] = [];
  const rawCosines: Float64Array[] = [];
  const bassNotes: Array<number | null> = [];

  for (let b = 0; b < totalBars; b++) {
    const vec = barChroma[b];
    let normSq = 0;
    for (let i = 0; i < 12; i++) normSq += vec[i] * vec[i];
    const norm = Math.sqrt(normSq);

    const scoreRow = new Float64Array(nTemplates);
    const cosRow = new Float64Array(nTemplates);

    if (norm < 1e-6) {
      bassNotes.push(null);
      barScores.push(scoreRow);
      rawCosines.push(cosRow);
      continue;
    }

    const bVec = barBassChroma[b];
    let bNormSq = 0;
    let bassPc = 0;
    for (let i = 0; i < 12; i++) {
      bNormSq += bVec[i] * bVec[i];
      if (bVec[i] > bVec[bassPc]) bassPc = i;
    }
    const bNorm = Math.sqrt(bNormSq);
    const hasBass = bNorm > 1e-6;
    const bassUnitPeak = hasBass ? bVec[bassPc] / bNorm : 0;
    bassNotes.push(hasBass ? bassPc : null);

    for (let s = 0; s < nTemplates; s++) {
      const tmpl = CHORD_TEMPLATES[s];
      let dot = 0;
      for (let i = 0; i < 12; i++) dot += tmpl.vec[i] * (vec[i] / norm);
      cosRow[s] = dot;
      const bassBonus = hasBass && tmpl.root === bassPc ? 0.08 * bassUnitPeak : 0;
      scoreRow[s] = dot * tmpl.prior + bassBonus;
    }

    barScores.push(scoreRow);
    rawCosines.push(cosRow);
  }

  const chosen = viterbiSmoothChords(barScores);
  const chordsPerBar: ChordBarInfo[] = [];
  const chordCounts = new Map<string, number>();

  for (let b = 0; b < totalBars; b++) {
    const idx = chosen[b] ?? 0;
    const tmpl = CHORD_TEMPLATES[idx];
    let maxCos = 0;
    for (let s = 0; s < nTemplates; s++) {
      if (rawCosines[b][s] > maxCos) maxCos = rawCosines[b][s];
    }

    let root = tmpl.root;
    let chordType: ChordType = tmpl.chordType;
    let chordTypeId = tmpl.chordTypeId;
    let conf = clamp(rawCosines[b][idx], 0, 1);

    if (maxCos < 1e-5) {
      root = 0;
      chordType = "cancel";
      chordTypeId = CHORD_TYPE_TO_INDEX.cancel;
      conf = 0;
    }

    const label = chordLabel(root, chordType);
    if (chordType !== "cancel") {
      chordCounts.set(label, (chordCounts.get(label) ?? 0) + 1);
    }

    chordsPerBar.push({
      bar: b,
      start_sec: roundTo(barBoundariesSec[b], 4),
      end_sec: roundTo(barBoundariesSec[b + 1], 4),
      root,
      root_name: NOTE_NAMES[root],
      chord_type: chordType,
      chord_type_id: chordTypeId,
      label,
      confidence: roundTo(conf, 4),
      bass_note: bassNotes[b],
    });
  }

  let dominantChord: ChordBarInfo = chordsPerBar[0] ?? {
    bar: 0,
    start_sec: 0,
    end_sec: roundTo(durationSec, 4),
    root: 0,
    root_name: "C",
    chord_type: "Maj",
    chord_type_id: 0,
    label: "C",
    confidence: 0,
    bass_note: 0,
  };
  if (chordCounts.size > 0) {
    let bestLabel = "";
    let bestCount = -1;
    for (const [label, count] of chordCounts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestLabel = label;
      }
    }
    dominantChord = chordsPerBar.find((c) => c.label === bestLabel) ?? dominantChord;
  }

  const keyInfo = estimateKeyKrumhansl(overallChroma);

  return {
    bpm,
    time_sig_num: tsNum,
    time_sig_denom: tsDenom,
    beat_times_sec: beatTimesSec,
    downbeat_times_sec: downbeatTimesSec,
    bar_boundaries_sec: barBoundariesSec,
    beat1_offset_sec: beat1OffsetSec,
    duration_sec: roundTo(durationSec, 4),
    total_bars: totalBars,
    energy_per_bar: energyPerBar,
    chords_per_bar: chordsPerBar,
    dominant_chord: dominantChord,
    key_sig_sf: keyInfo.sf,
    key_sig_mi: keyInfo.mi,
    key_label: keyInfo.label,
    waveform_peaks: waveformPeaks,
    engine_used: "browser-dsp-stft",
  };
}

// ---------------------------------------------------------------------------
// Real 10-Stem Separation (M/S Vocal Removal + Median-Filter HPSS + Sub-Bands)
// ---------------------------------------------------------------------------

function bandRamp(freq: number, loZero: number, loFull: number, hiFull: number, hiZero: number): number {
  if (freq <= loZero || freq >= hiZero) return 0;
  if (freq >= loFull && freq <= hiFull) return 1;
  if (freq < loFull) {
    const t = (freq - loZero) / Math.max(1e-6, loFull - loZero);
    return 0.5 * (1 - Math.cos(Math.PI * t));
  }
  const t = (hiZero - freq) / Math.max(1e-6, hiZero - hiFull);
  return 0.5 * (1 - Math.cos(Math.PI * t));
}

/** Fast insertion-sort median for small odd windows (length <= 15). */
function smallMedian(buf: Float32Array, len: number): number {
  for (let i = 1; i < len; i++) {
    const key = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > key) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = key;
  }
  return buf[len >> 1];
}

export function extractStemMixParams(
  name: string,
  rmsDb: number,
  peakDb: number,
  panEstimate: number
): StemMixParams {
  const role = name.toLowerCase();
  const normRms = (clamp(rmsDb, -45, -6) + 45) / 39;
  const volume = Math.round(38 + normRms * 84);
  const pan = clamp(Math.round(64 + panEstimate * 56), 0, 127);
  const crest = Math.max(0, peakDb - rmsDb);
  const expression = clamp(Math.round(127 - Math.min(12, crest * 0.4)), 112, 127);

  let reverb = 32;
  let chorus = 0;
  const variation = 0;
  if (role.includes("kick") || role.includes("bass")) {
    reverb = 8;
    chorus = 0;
  } else if (role.includes("snare") || role.includes("toms")) {
    reverb = 36;
    chorus = 0;
  } else if (role.includes("hihat") || role.includes("cymbal") || role.includes("perc")) {
    reverb = 28;
    chorus = 8;
  } else if (role.includes("guitar")) {
    reverb = 40;
    chorus = 18;
  } else if (
    role.includes("piano") ||
    role.includes("pad") ||
    role.includes("chord") ||
    role.includes("other")
  ) {
    reverb = 54;
    chorus = 24;
  }

  return {
    volume: clamp(volume, 0, 127),
    pan,
    expression,
    reverb,
    chorus,
    variation,
  };
}

function makeSeparatedStem(
  name: string,
  left: Float32Array,
  right: Float32Array,
  sr: number
): SeparatedStem {
  const n = Math.min(left.length, right.length);
  let sumSq = 0;
  let lSq = 0;
  let rSq = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    const m = 0.5 * (l + r);
    sumSq += m * m;
    lSq += l * l;
    rSq += r * r;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
  const lRms = n > 0 ? Math.sqrt(lSq / n) : 0;
  const rRms = n > 0 ? Math.sqrt(rSq / n) : 0;
  const rmsDb = rms > 1e-6 ? roundTo(20 * Math.log10(rms), 2) : -96;
  const peakDb = peak > 1e-6 ? roundTo(20 * Math.log10(peak), 2) : -96;
  const panEst = lRms + rRms > 1e-6 ? roundTo(clamp((rRms - lRms) / (lRms + rRms), -1, 1), 3) : 0;
  const mixParams = extractStemMixParams(name, rmsDb, peakDb, panEst);

  let cachedWav: Uint8Array | null = null;
  const getWavBytes = (): Uint8Array => {
    if (!cachedWav) {
      cachedWav = encodeStereoWav(left, right, sr);
    }
    return cachedWav;
  };

  const stemObj = {
    name,
    left,
    right,
    sampleRate: sr,
    duration_sec: roundTo(n / sr, 4),
    rms_db: rmsDb,
    peak_db: peakDb,
    pan_estimate: panEst,
    muted_by_default: name === "vocals",
    mix_params: mixParams,
    getWavBytes,
  } as SeparatedStem;

  Object.defineProperty(stemObj, "wavBytes", {
    enumerable: true,
    get: getWavBytes,
  });

  return stemObj;
}

/**
 * Pure-TS bandpass onset detector used by the Indian percussion detector
 * and reused by drum transcription.
 */
export function detectBandOnsets(
  signal: Float32Array,
  sr: number,
  waitSec: number = 0.08,
  relThresh: number = 0.25
): Array<{ timeSec: number; strength: number; sampleIdx: number }> {
  const n = signal.length;
  if (n < 512) return [];
  let sq = 0;
  for (let i = 0; i < n; i++) sq += signal[i] * signal[i];
  const rms = Math.sqrt(sq / n);
  if (rms < 1e-4) return [];

  const hop = 256;
  const win = 512;
  const nFrames = Math.max(1, Math.floor((n - win) / hop) + 1);
  const energy = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    const start = f * hop;
    let e = 0;
    for (let i = 0; i < win; i++) {
      const s = signal[start + i];
      e += s * s;
    }
    energy[f] = Math.sqrt(e / win);
  }

  const env = new Float32Array(nFrames);
  let maxEnv = 0;
  for (let f = 1; f < nFrames; f++) {
    const diff = energy[f] - energy[f - 1];
    env[f] = diff > 0 ? diff : 0;
    if (env[f] > maxEnv) maxEnv = env[f];
  }
  if (maxEnv < 1e-5) return [];

  const waitFrames = Math.max(1, Math.round((waitSec * sr) / hop));
  const thresh = relThresh * maxEnv;
  const hits: Array<{ timeSec: number; strength: number; sampleIdx: number }> = [];
  let lastIdx = -waitFrames - 1;

  for (let f = 1; f < nFrames - 1; f++) {
    const v = env[f];
    if (v < thresh) continue;
    if (v >= env[f - 1] && v >= env[f + 1]) {
      if (f - lastIdx >= waitFrames) {
        hits.push({
          timeSec: (f * hop) / sr,
          strength: clamp(v / maxEnv, 0, 1),
          sampleIdx: f * hop,
        });
        lastIdx = f;
      } else if (hits.length > 0 && v / maxEnv > hits[hits.length - 1].strength) {
        hits[hits.length - 1] = {
          timeSec: (f * hop) / sr,
          strength: clamp(v / maxEnv, 0, 1),
          sampleIdx: f * hop,
        };
        lastIdx = f;
      }
    }
  }
  return hits;
}

function spectralCentroidAt(
  y: Float32Array,
  sr: number,
  sampleIdx: number,
  fftSize: number
): number {
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const hann = getHannWindow(fftSize);
  for (let i = 0; i < fftSize; i++) {
    const idx = sampleIdx + i;
    re[i] = (idx >= 0 && idx < y.length ? y[idx] : 0) * hann[i];
  }
  fftInPlace(re, im, false);
  let num = 0;
  let den = 0;
  const bins = (fftSize >> 1) + 1;
  for (let b = 1; b < bins; b++) {
    const mag = Math.hypot(re[b], im[b]);
    const freq = (b * sr) / fftSize;
    num += freq * mag;
    den += mag;
  }
  return den > 1e-8 ? num / den : 0;
}

async function detectIndianPercussionInBrowser(
  drumMixMono: Float32Array,
  cymbalsMono: Float32Array,
  sr: number
): Promise<IndianPercHit[]> {
  if (drumMixMono.length < 1024) return [];

  const nyqCap = sr * 0.46;
  const bayaSig = bandpassZeroPhase(drumMixMono, sr, 55, Math.min(160, nyqCap));
  const dholakLo = bandpassZeroPhase(drumMixMono, sr, 110, Math.min(250, nyqCap));
  const mridSig = bandpassZeroPhase(drumMixMono, sr, 200, Math.min(650, nyqCap));
  const tablaSig = bandpassZeroPhase(drumMixMono, sr, 280, Math.min(900, nyqCap));
  const dholakSlap = bandpassZeroPhase(drumMixMono, sr, 700, Math.min(1800, nyqCap));
  const manjiraSig = bandpassZeroPhase(
    cymbalsMono,
    sr,
    Math.min(5500, nyqCap * 0.7),
    Math.min(10500, nyqCap)
  );
  await yieldToUi();

  const bayaHits = detectBandOnsets(bayaSig, sr, 0.12, 0.22);
  const tablaHits = detectBandOnsets(tablaSig, sr, 0.09, 0.22);
  const dholakOpenHits = detectBandOnsets(dholakLo, sr, 0.11, 0.28);
  const dholakSlapHits = detectBandOnsets(dholakSlap, sr, 0.09, 0.28);
  const mridHits = detectBandOnsets(mridSig, sr, 0.12, 0.35);
  const manjiraHits = detectBandOnsets(manjiraSig, sr, 0.1, 0.25);

  const events: IndianPercHit[] = [];
  const usedTabla = new Set<number>();

  for (const bh of bayaHits) {
    let matchedIdx = -1;
    for (let i = 0; i < tablaHits.length; i++) {
      if (!usedTabla.has(i) && Math.abs(tablaHits[i].timeSec - bh.timeSec) <= 0.035) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx >= 0) {
      usedTabla.add(matchedIdx);
      events.push({
        time_sec: roundTo(bh.timeSec, 4),
        instrument: "tablabaya_dha",
        midi_note: INDIAN_KIT_DETECTOR_NOTES.tablabaya_dha,
        velocity: clamp(Math.round(55 + 70 * bh.strength), 40, 127),
      });
    } else {
      const s0 = Math.round(bh.timeSec * sr);
      const s1 = Math.min(bayaSig.length, s0 + Math.round(0.06 * sr));
      const s2 = Math.min(bayaSig.length, s0 + Math.round(0.18 * sr));
      let eEarly = 0, eLate = 0;
      for (let i = s0; i < s1; i++) eEarly += bayaSig[i] * bayaSig[i];
      for (let i = s1; i < s2; i++) eLate += bayaSig[i] * bayaSig[i];
      eEarly /= Math.max(1, s1 - s0);
      eLate /= Math.max(1, s2 - s1);
      const isGhe = eLate > 0.35 * eEarly;
      events.push({
        time_sec: roundTo(bh.timeSec, 4),
        instrument: isGhe ? "baya_ghe" : "baya_ge",
        midi_note: isGhe
          ? INDIAN_KIT_DETECTOR_NOTES.baya_ghe
          : INDIAN_KIT_DETECTOR_NOTES.baya_ge,
        velocity: clamp(Math.round(55 + 68 * bh.strength), 40, 127),
      });
    }
  }

  for (let i = 0; i < tablaHits.length; i++) {
    if (usedTabla.has(i)) continue;
    const th = tablaHits[i];
    const centroid = spectralCentroidAt(tablaSig, sr, th.sampleIdx, 1024);
    const isNa = centroid >= 560;
    events.push({
      time_sec: roundTo(th.timeSec, 4),
      instrument: isNa ? "tabla_na" : "tabla_tin",
      midi_note: isNa
        ? INDIAN_KIT_DETECTOR_NOTES.tabla_na
        : INDIAN_KIT_DETECTOR_NOTES.tabla_tin,
      velocity: clamp(Math.round(52 + 72 * th.strength), 40, 127),
    });
  }

  for (const dh of dholakOpenHits) {
    events.push({
      time_sec: roundTo(dh.timeSec, 4),
      instrument: "dholak_open",
      midi_note: INDIAN_KIT_DETECTOR_NOTES.dholak_open,
      velocity: clamp(Math.round(50 + 68 * dh.strength), 40, 127),
    });
  }

  for (const ds of dholakSlapHits) {
    events.push({
      time_sec: roundTo(ds.timeSec, 4),
      instrument: "dholak_slap",
      midi_note: INDIAN_KIT_DETECTOR_NOTES.dholak_slap,
      velocity: clamp(Math.round(50 + 70 * ds.strength), 40, 127),
    });
  }

  for (const mh of mridHits) {
    events.push({
      time_sec: roundTo(mh.timeSec, 4),
      instrument: "mridangam_na",
      midi_note: INDIAN_KIT_DETECTOR_NOTES.mridangam_na,
      velocity: clamp(Math.round(48 + 65 * mh.strength), 40, 127),
    });
  }

  for (const jh of manjiraHits) {
    const s0 = Math.round(jh.timeSec * sr);
    const s1 = Math.min(manjiraSig.length, s0 + Math.round(0.04 * sr));
    const s2 = Math.min(manjiraSig.length, s0 + Math.round(0.16 * sr));
    let eHead = 0, eTail = 0;
    for (let i = s0; i < s1; i++) eHead += manjiraSig[i] * manjiraSig[i];
    for (let i = s1; i < s2; i++) eTail += manjiraSig[i] * manjiraSig[i];
    eHead /= Math.max(1, s1 - s0);
    eTail /= Math.max(1, s2 - s1);
    const isOpen = eTail > 0.28 * eHead;
    events.push({
      time_sec: roundTo(jh.timeSec, 4),
      instrument: isOpen ? "manjira_open" : "manjira_close",
      midi_note: isOpen
        ? INDIAN_KIT_DETECTOR_NOTES.manjira_open
        : INDIAN_KIT_DETECTOR_NOTES.manjira_close,
      velocity: clamp(Math.round(45 + 75 * jh.strength), 40, 127),
    });
  }

  events.sort((a, b) => a.time_sec - b.time_sec || a.midi_note - b.midi_note);
  return events;
}

/**
 * Separate a real stereo chunk using STFT M/S vocal extraction + median-filter HPSS
 * + 4 melodic sub-stems + 5 drum sub-stems into real inverse-STFT stereo PCM.
 */
async function separateChunkStft(
  srcL: Float32Array,
  srcR: Float32Array,
  sr: number,
  chunkStartPct: number,
  chunkSpanPct: number,
  onProgress?: SeparateStemsOptions["onProgress"]
): Promise<Record<string, { left: Float32Array; right: Float32Array }>> {
  const len = srcL.length;
  const fftSize = 2048;
  const hopSize = 512;
  const bins = (fftSize >> 1) + 1;
  const hann = getHannWindow(fftSize);
  const pad = fftSize;
  const paddedLen = len + pad * 2;
  const nFrames = Math.max(1, Math.ceil((paddedLen - fftSize) / hopSize) + 1);

  // Allocate compact STFT buffers for this chunk.
  const totalBins = nFrames * bins;
  const reL = new Float32Array(totalBins);
  const imL = new Float32Array(totalBins);
  const reR = new Float32Array(totalBins);
  const imR = new Float32Array(totalBins);
  const magM = new Float32Array(totalBins);
  const magS = new Float32Array(totalBins);

  const tmpReL = new Float32Array(fftSize);
  const tmpImL = new Float32Array(fftSize);
  const tmpReR = new Float32Array(fftSize);
  const tmpImR = new Float32Array(fftSize);

  for (let f = 0; f < nFrames; f++) {
    const start = f * hopSize - pad;
    for (let i = 0; i < fftSize; i++) {
      const idx = start + i;
      const w = hann[i];
      if (idx >= 0 && idx < len) {
        tmpReL[i] = srcL[idx] * w;
        tmpReR[i] = srcR[idx] * w;
      } else {
        tmpReL[i] = 0;
        tmpReR[i] = 0;
      }
      tmpImL[i] = 0;
      tmpImR[i] = 0;
    }
    fftInPlace(tmpReL, tmpImL, false);
    fftInPlace(tmpReR, tmpImR, false);

    const row = f * bins;
    for (let b = 0; b < bins; b++) {
      const lr = tmpReL[b], li = tmpImL[b];
      const rr = tmpReR[b], ri = tmpImR[b];
      reL[row + b] = lr;
      imL[row + b] = li;
      reR[row + b] = rr;
      imR[row + b] = ri;

      const mr = 0.5 * (lr + rr);
      const mi = 0.5 * (li + ri);
      const srRe = 0.5 * (lr - rr);
      const srIm = 0.5 * (li - ri);
      magM[row + b] = Math.hypot(mr, mi);
      magS[row + b] = Math.hypot(srRe, srIm);
    }

    if (f > 0 && f % 128 === 0) await yieldToUi();
  }

  emitProgress(
    onProgress,
    "vocals",
    chunkStartPct + chunkSpanPct * 0.28,
    "Extracting & cancelling center-panned vocals (Mid/Side STFT)..."
  );

  // Precompute frequency-domain soft band weights.
  const nyqCap = sr * 0.48;
  const vocalBand = new Float32Array(bins);
  const wBass = new Float32Array(bins);
  const wPiano = new Float32Array(bins);
  const wGuitar = new Float32Array(bins);
  const wOther = new Float32Array(bins);
  const wKick = new Float32Array(bins);
  const wSnare = new Float32Array(bins);
  const wToms = new Float32Array(bins);
  const wHihat = new Float32Array(bins);
  const wCymbals = new Float32Array(bins);

  for (let b = 0; b < bins; b++) {
    const freq = (b * sr) / fftSize;
    vocalBand[b] = bandRamp(freq, 120, 180, 4500, 6200);

    wBass[b] = bandRamp(freq, 20, 28, 190, 260);
    wPiano[b] = bandRamp(freq, 170, 220, 2100, 2600);
    wGuitar[b] = bandRamp(freq, 210, 280, 4200, 5200);
    wOther[b] = bandRamp(freq, 1200, 1600, Math.min(12500, nyqCap * 0.92), nyqCap);

    wKick[b] = bandRamp(freq, 25, 35, 125, 165);
    wToms[b] = bandRamp(freq, 78, 100, 280, 360) * 0.9;
    wSnare[b] =
      bandRamp(freq, 130, 165, 380, 480) * 0.85 +
      bandRamp(freq, 1400, 1800, 5000, 6200) * 0.95;
    const hhLo = Math.min(6500, nyqCap * 0.62);
    wHihat[b] = bandRamp(freq, Math.max(4500, hhLo - 1000), hhLo, Math.min(15500, nyqCap * 0.96), nyqCap);
    wCymbals[b] =
      bandRamp(freq, 2800, 3500, Math.min(13000, nyqCap * 0.92), nyqCap) * 0.85 +
      bandRamp(freq, 360, 500, 1500, 2000) * 0.45;
  }

  // Compute harmonic vs percussive Wiener soft masks on stereo-averaged instrumental magnitude.
  // First perform vocal extraction/attenuation using Mid/Side coherence * vocalBand * harmonicity.
  const hWin = 9; // ~150-210 ms horizontal median for harmonic sustain.
  const vWin = 9; // ~120-160 Hz vertical median for percussive transients.
  const hHalf = hWin >> 1;
  const vHalf = vWin >> 1;
  const medBuf = new Float32Array(Math.max(hWin, vWin));

  const vocMag = new Float32Array(totalBins); // Vocal mask stored in [0..1]
  const instMag = new Float32Array(totalBins);

  for (let f = 0; f < nFrames; f++) {
    const row = f * bins;
    for (let b = 0; b < bins; b++) {
      const m = magM[row + b];
      const s = magS[row + b];
      const m2 = m * m;
      const s2 = s * s;
      const coh = m2 / (m2 + s2 + 1e-12);
      const vb = vocalBand[b];

      // Raw Mid/Side vocal likelihood weighted toward strongly centered energy.
      let vMask = 0;
      if (vb > 0.001 && coh > 0.25) {
        const sharpCoh = coh * coh * (coh > 0.7 ? 1.0 : 0.75);
        vMask = clamp(vb * sharpCoh, 0, 0.95);
      }
      vocMag[row + b] = vMask;

      const ilRe = reL[row + b] - vMask * (0.5 * (reL[row + b] + reR[row + b]));
      const ilIm = imL[row + b] - vMask * (0.5 * (imL[row + b] + imR[row + b]));
      const irRe = reR[row + b] - vMask * (0.5 * (reL[row + b] + reR[row + b]));
      const irIm = imR[row + b] - vMask * (0.5 * (imL[row + b] + imR[row + b]));
      instMag[row + b] = 0.5 * (Math.hypot(ilRe, ilIm) + Math.hypot(irRe, irIm));
    }
    if (f > 0 && f % 128 === 0) await yieldToUi();
  }

  emitProgress(
    onProgress,
    "hpss",
    chunkStartPct + chunkSpanPct * 0.55,
    "Running median-filter HPSS harmonic/percussive separation..."
  );

  // Run horizontal & vertical median filters across instrumental magnitude to derive Wiener masks.
  const maskH = new Float32Array(totalBins);
  const maskP = new Float32Array(totalBins);
  const harmTmp = new Float32Array(bins);

  // Precompute horizontal median per frame? Iterating bin-major improves cache for time medians.
  const hMed = new Float32Array(totalBins);
  for (let b = 0; b < bins; b++) {
    for (let f = 0; f < nFrames; f++) {
      let k = 0;
      for (let d = -hHalf; d <= hHalf; d++) {
        const ff = f + d;
        medBuf[k++] = ff >= 0 && ff < nFrames ? instMag[ff * bins + b] : 0;
      }
      hMed[f * bins + b] = smallMedian(medBuf, k);
    }
    if (b > 0 && b % 128 === 0) await yieldToUi();
  }

  for (let f = 0; f < nFrames; f++) {
    const row = f * bins;
    for (let b = 0; b < bins; b++) {
      let k = 0;
      for (let d = -vHalf; d <= vHalf; d++) {
        const bb = b + d;
        medBuf[k++] = bb >= 0 && bb < bins ? instMag[row + bb] : 0;
      }
      const pVal = smallMedian(medBuf, k);
      const hVal = hMed[row + b];
      harmTmp[b] = hVal;
      const h2 = hVal * hVal;
      const p2 = pVal * pVal;
      const denom = h2 + p2 + 1e-12;
      maskH[row + b] = h2 / denom;
      maskP[row + b] = p2 / denom;
    }
    if (f > 0 && f % 128 === 0) await yieldToUi();
  }
  void harmTmp;

  emitProgress(
    onProgress,
    "subbands",
    chunkStartPct + chunkSpanPct * 0.78,
    "Reconstructing 9 instrumental stems + vocals via inverse STFT..."
  );

  // Allocate OLA stereo outputs for all 10 stems.
  const outStems: Record<string, { left: Float32Array; right: Float32Array }> = {};
  for (const name of ALL_BROWSER_STEM_NAMES) {
    outStems[name] = {
      left: new Float32Array(paddedLen),
      right: new Float32Array(paddedLen),
    };
  }
  const winSum = new Float32Array(paddedLen);

  // Reconstruct each stem from complex STFT frames with exact COLA Hann synthesis window.
  const ifftReL = new Float32Array(fftSize);
  const ifftImL = new Float32Array(fftSize);
  const ifftReR = new Float32Array(fftSize);
  const ifftImR = new Float32Array(fftSize);

  const reconstructStem = async (
    name: string,
    fillFrame: (row: number, outReL: Float32Array, outImL: Float32Array, outReR: Float32Array, outImR: Float32Array) => void,
    trackWinSum: boolean
  ) => {
    const dstL = outStems[name].left;
    const dstR = outStems[name].right;
    for (let f = 0; f < nFrames; f++) {
      const start = f * hopSize;
      fillFrame(f * bins, ifftReL, ifftImL, ifftReR, ifftImR);

      // Mirror positive bins to negative frequencies for real inverse FFT.
      for (let b = 1; b < bins - 1; b++) {
        const mir = fftSize - b;
        ifftReL[mir] = ifftReL[b];
        ifftImL[mir] = -ifftImL[b];
        ifftReR[mir] = ifftReR[b];
        ifftImR[mir] = -ifftImR[b];
      }
      ifftImL[0] = 0;
      ifftImL[bins - 1] = 0;
      ifftImR[0] = 0;
      ifftImR[bins - 1] = 0;

      fftInPlace(ifftReL, ifftImL, true);
      fftInPlace(ifftReR, ifftImR, true);

      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        if (idx >= paddedLen) break;
        const w = hann[i];
        dstL[idx] += ifftReL[i] * w;
        dstR[idx] += ifftReR[i] * w;
        if (trackWinSum) winSum[idx] += w * w;
      }
      if (f > 0 && f % 192 === 0) await yieldToUi();
    }
  };

  // Vocals: Mid-channel center-coherent energy in vocal band.
  await reconstructStem(
    "vocals",
    (row, oRL, oIL, oRR, oIR) => {
      for (let b = 0; b < bins; b++) {
        const vm = vocMag[row + b];
        const mr = 0.5 * (reL[row + b] + reR[row + b]) * vm;
        const mi = 0.5 * (imL[row + b] + imR[row + b]) * vm;
        oRL[b] = mr;
        oIL[b] = mi;
        oRR[b] = mr;
        oIR[b] = mi;
      }
    },
    true
  );

  // Helper returning vocal-attenuated harmonic/percussive complex weights.
  const melodicSpecs: Array<{
    name: string;
    weights: Float32Array;
    mode: "all" | "center" | "side";
  }> = [
    { name: "bass", weights: wBass, mode: "all" },
    { name: "piano", weights: wPiano, mode: "center" },
    { name: "guitar", weights: wGuitar, mode: "side" },
    { name: "other", weights: wOther, mode: "all" },
  ];

  // Precompute normalized harmonic band denominators so melodic stems sum cleanly without gain buildup.
  const melNorm = new Float32Array(bins);
  for (let b = 0; b < bins; b++) {
    const s = wBass[b] + Math.max(wPiano[b], wGuitar[b]) + wOther[b];
    melNorm[b] = s > 1 ? 1 / s : 1;
  }

  for (const spec of melodicSpecs) {
    await reconstructStem(
      spec.name,
      (row, oRL, oIL, oRR, oIR) => {
        for (let b = 0; b < bins; b++) {
          const w = spec.weights[b] * melNorm[b];
          if (w < 1e-4) {
            oRL[b] = 0; oIL[b] = 0; oRR[b] = 0; oIR[b] = 0;
            continue;
          }
          const vm = vocMag[row + b];
          const mr = 0.5 * (reL[row + b] + reR[row + b]);
          const mi = 0.5 * (imL[row + b] + imR[row + b]);
          const ilR = reL[row + b] - vm * mr;
          const ilI = imL[row + b] - vm * mi;
          const irR = reR[row + b] - vm * mr;
          const irI = imR[row + b] - vm * mi;

          let spatial = 1;
          if (spec.mode !== "all") {
            const mR = 0.5 * (ilR + irR);
            const mI = 0.5 * (ilI + irI);
            const sR = 0.5 * (ilR - irR);
            const sI = 0.5 * (ilI - irI);
            const m2 = mR * mR + mI * mI;
            const s2 = sR * sR + sI * sI;
            const coh = m2 / (m2 + s2 + 1e-12);
            // Complementary weighting ensures piano & guitar stay distinct yet non-empty on mono/centered mixes.
            spatial = spec.mode === "center" ? 0.35 + 0.65 * coh : 0.35 + 0.65 * (1 - coh);
          }

          // Blend slight soft percussive bleed floor (0.08) for crisp piano/guitar attacks.
          const hpW = maskH[row + b] * 0.92 + 0.08;
          const g = w * spatial * hpW;
          oRL[b] = ilR * g;
          oIL[b] = ilI * g;
          oRR[b] = irR * g;
          oIR[b] = irI * g;
        }
      },
      false
    );
  }

  const drumNorm = new Float32Array(bins);
  for (let b = 0; b < bins; b++) {
    const s = wKick[b] + wSnare[b] + wToms[b] + wHihat[b] + wCymbals[b];
    drumNorm[b] = s > 1 ? 1 / s : 1;
  }

  const drumSpecs: Array<{ name: string; weights: Float32Array }> = [
    { name: "kick", weights: wKick },
    { name: "snare", weights: wSnare },
    { name: "toms", weights: wToms },
    { name: "hihat", weights: wHihat },
    { name: "cymbals_perc", weights: wCymbals },
  ];

  for (const spec of drumSpecs) {
    await reconstructStem(
      spec.name,
      (row, oRL, oIL, oRR, oIR) => {
        for (let b = 0; b < bins; b++) {
          const w = spec.weights[b] * drumNorm[b];
          if (w < 1e-4) {
            oRL[b] = 0; oIL[b] = 0; oRR[b] = 0; oIR[b] = 0;
            continue;
          }
          const vm = vocMag[row + b];
          const mr = 0.5 * (reL[row + b] + reR[row + b]);
          const mi = 0.5 * (imL[row + b] + imR[row + b]);
          const ilR = reL[row + b] - vm * mr;
          const ilI = imL[row + b] - vm * mi;
          const irR = reR[row + b] - vm * mr;
          const irI = imR[row + b] - vm * mi;

          // Boost percussive mask clearly for tight drum sub-stems.
          const g = w * (maskP[row + b] * 0.94 + 0.06);
          oRL[b] = ilR * g;
          oIL[b] = ilI * g;
          oRR[b] = irR * g;
          oIR[b] = irI * g;
        }
      },
      false
    );
  }

  // Exact COLA normalization and trim padding.
  const trimmed: Record<string, { left: Float32Array; right: Float32Array }> = {};
  for (const name of ALL_BROWSER_STEM_NAMES) {
    const outL = new Float32Array(len);
    const outR = new Float32Array(len);
    const srcOutL = outStems[name].left;
    const srcOutR = outStems[name].right;
    for (let i = 0; i < len; i++) {
      const ws = winSum[pad + i];
      const norm = ws > 1e-6 ? 1 / ws : 0;
      outL[i] = clamp(srcOutL[pad + i] * norm, -1.5, 1.5);
      outR[i] = clamp(srcOutR[pad + i] * norm, -1.5, 1.5);
    }
    trimmed[name] = { left: outL, right: outR };
  }

  return trimmed;
}

/**
 * Separate real stereo audio into 10 real stems (`vocals` muted by default +
 * 4 melodic + 5 drum sub-stems) plus a normalized `vocalFreeMix` and optional
 * Indian percussion detection.
 *
 * Uses `32000 Hz` for tracks <= 60s and `22050 Hz` for longer tracks, capping
 * smoothly at 180s for mobile RAM safety. Processes in 30s crossfaded chunks
 * for long tracks to keep peak STFT heap usage modest on phones.
 */
export async function separateStemsInBrowser(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  opts: SeparateStemsOptions = {}
): Promise<BrowserSeparationResult> {
  const origSr = Math.max(1, sr);
  const origFrames = Math.min(left.length, right.length);
  const origDurationSec = origFrames / origSr;
  const maxDurationSec = 180;
  const truncated = origDurationSec > maxDurationSec;
  const usableOrigFrames = truncated
    ? Math.floor(maxDurationSec * origSr)
    : origFrames;

  const usableDuration = usableOrigFrames / origSr;
  const targetSr = origSr <= 22050 ? origSr : usableDuration <= 60 ? Math.min(origSr, 32000) : 22050;

  emitProgress(
    opts.onProgress,
    "prepare",
    5,
    truncated
      ? `Capping separation at first 180s (${Math.round(origDurationSec)}s song) for mobile RAM safety...`
      : `Preparing stereo audio at ${targetSr} Hz...`
  );

  const subL = left.subarray(0, usableOrigFrames);
  const subR = right.subarray(0, usableOrigFrames);
  const workL = origSr === targetSr ? subL.slice() : resampleMono(subL, origSr, targetSr);
  const workR = origSr === targetSr ? subR.slice() : resampleMono(subR, origSr, targetSr);
  const totalLen = Math.min(workL.length, workR.length);

  await yieldToUi();

  const merged: Record<string, { left: Float32Array; right: Float32Array }> = {};
  for (const name of ALL_BROWSER_STEM_NAMES) {
    merged[name] = {
      left: new Float32Array(totalLen),
      right: new Float32Array(totalLen),
    };
  }

  const singlePassLimit = Math.floor(45 * targetSr);
  if (totalLen <= singlePassLimit) {
    const part = await separateChunkStft(workL, workR, targetSr, 10, 75, opts.onProgress);
    for (const name of ALL_BROWSER_STEM_NAMES) {
      merged[name].left.set(part[name].left.subarray(0, totalLen));
      merged[name].right.set(part[name].right.subarray(0, totalLen));
    }
  } else {
    const chunkLen = Math.floor(30 * targetSr);
    const overlap = Math.floor(0.5 * targetSr);
    const nChunks = Math.ceil(totalLen / chunkLen);
    for (let c = 0; c < nChunks; c++) {
      const innerStart = c * chunkLen;
      const innerEnd = Math.min(totalLen, innerStart + chunkLen);
      const padStart = Math.max(0, innerStart - overlap);
      const padEnd = Math.min(totalLen, innerEnd + overlap);
      const part = await separateChunkStft(
        workL.subarray(padStart, padEnd),
        workR.subarray(padStart, padEnd),
        targetSr,
        10 + (c / nChunks) * 75,
        75 / nChunks,
        opts.onProgress
      );
      const copyOffset = innerStart - padStart;
      const copyLen = innerEnd - innerStart;
      for (const name of ALL_BROWSER_STEM_NAMES) {
        merged[name].left.set(part[name].left.subarray(copyOffset, copyOffset + copyLen), innerStart);
        merged[name].right.set(part[name].right.subarray(copyOffset, copyOffset + copyLen), innerStart);
      }
    }
  }

  emitProgress(opts.onProgress, "mix", 88, "Summing vocal-free instrumental mix & stem stats...");

  // Build real vocalFreeMix from all 9 instrumental stems (safe gain normalized to prevent clipping).
  const mixL = new Float32Array(totalLen);
  const mixR = new Float32Array(totalLen);
  for (const name of INSTRUMENTAL_STEM_NAMES) {
    const sl = merged[name].left;
    const srArr = merged[name].right;
    for (let i = 0; i < totalLen; i++) {
      mixL[i] += sl[i];
      mixR[i] += srArr[i];
    }
  }
  let mixPeak = 0;
  for (let i = 0; i < totalLen; i++) {
    const al = Math.abs(mixL[i]);
    const ar = Math.abs(mixR[i]);
    if (al > mixPeak) mixPeak = al;
    if (ar > mixPeak) mixPeak = ar;
  }
  if (mixPeak > 0.98) {
    const gain = 0.95 / mixPeak;
    for (let i = 0; i < totalLen; i++) {
      mixL[i] *= gain;
      mixR[i] *= gain;
    }
  }

  // Clamp individual stems cleanly to [-1, 1] and build metadata + lazy WAV encoders.
  const stems: Record<string, SeparatedStem> = {};
  const mixEstimates: BrowserSeparationResult["mix_estimates"] = {};

  for (const name of ALL_BROWSER_STEM_NAMES) {
    const sl = merged[name].left;
    const srArr = merged[name].right;
    let sPeak = 0;
    for (let i = 0; i < totalLen; i++) {
      const al = Math.abs(sl[i]);
      const ar = Math.abs(srArr[i]);
      if (al > sPeak) sPeak = al;
      if (ar > sPeak) sPeak = ar;
    }
    if (sPeak > 0.99) {
      const g = 0.97 / sPeak;
      for (let i = 0; i < totalLen; i++) {
        sl[i] *= g;
        srArr[i] *= g;
      }
    }
    const stem = makeSeparatedStem(name, sl, srArr, targetSr);
    stems[name] = stem;
    mixEstimates[name] = {
      ...stem.mix_params,
      rms_db: stem.rms_db,
      peak_db: stem.peak_db,
      pan_estimate: stem.pan_estimate,
    };
  }

  // Optional real Indian Percussion Detector on percussive sub-stems.
  let indianPercEvents: IndianPercHit[] = [];
  if (opts.indianPercussionMode) {
    emitProgress(opts.onProgress, "indian", 94, "Detecting Tabla, Baya, Dholak, Mridangam & Manjira hits...");
    const drumMono = new Float32Array(totalLen);
    const cymMono = new Float32Array(totalLen);
    for (const dName of ["kick", "snare", "toms", "cymbals_perc", "hihat"] as const) {
      const sl = merged[dName].left;
      const srArr = merged[dName].right;
      for (let i = 0; i < totalLen; i++) {
        drumMono[i] += 0.5 * (sl[i] + srArr[i]);
      }
    }
    for (const cName of ["cymbals_perc", "hihat"] as const) {
      const sl = merged[cName].left;
      const srArr = merged[cName].right;
      for (let i = 0; i < totalLen; i++) {
        cymMono[i] += 0.5 * (sl[i] + srArr[i]);
      }
    }
    indianPercEvents = await detectIndianPercussionInBrowser(drumMono, cymMono, targetSr);
  }

  emitProgress(opts.onProgress, "done", 100, "10 real stems separated on-device.");

  return {
    stems,
    vocalFreeMix: {
      left: mixL,
      right: mixR,
      sampleRate: targetSr,
      durationSec: roundTo(totalLen / targetSr, 4),
    },
    sampleRate: targetSr,
    duration_sec: roundTo(totalLen / targetSr, 4),
    original_duration_sec: roundTo(origDurationSec, 4),
    truncated,
    vocals_removed: true,
    indian_perc_events: indianPercEvents,
    engine_used: "browser-dsp-ms-hpss-10stem",
    mix_estimates: mixEstimates,
  };
}

// ---------------------------------------------------------------------------
// 15 Canonical Yamaha Section Detection
// ---------------------------------------------------------------------------

function energyLabel(val: number): "low" | "medium" | "high" {
  if (val >= 0.78) return "high";
  if (val >= 0.45) return "medium";
  return "low";
}

/** Map all 15 canonical Yamaha style sections (incl. `Fill In BA`) to real bar ranges inside `[0, totalBars - 1]`. */
export function detectSectionsInBrowser(
  energyPerBar: number[],
  totalBars: number,
  timeSigNum: number = 4,
  timeSigDenom: number = 4,
  bpm: number = 120
): SectionSuggestion[] {
  void timeSigNum;
  void timeSigDenom;
  void bpm;

  const n = Math.max(1, Math.round(totalBars));
  const energies = energyPerBar.length > 0 ? energyPerBar.slice(0, n) : new Array<number>(n).fill(0.5);
  while (energies.length < n) energies.push(energies[energies.length - 1] ?? 0.5);
  for (let i = 0; i < n; i++) energies[i] = clamp(energies[i], 0, 1);

  const novelty = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    novelty[i] = Math.abs(energies[i] - energies[i - 1]);
  }

  const clampSpan = (start: number, length: number): [number, number] => {
    const s = clamp(Math.round(start), 0, n - 1);
    const maxLen = Math.max(1, n - s);
    const ln = clamp(Math.round(length), 1, maxLen);
    return [s, ln];
  };

  const orderAsc = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => energies[a] - energies[b] || a - b
  );
  const pickAtFrac = (frac: number, length: number): [number, number] => {
    if (n <= length) return [0, n];
    const rankIdx = clamp(Math.round(frac * (orderAsc.length - 1)), 0, orderAsc.length - 1);
    const bar = orderAsc[rankIdx];
    const s = Math.min(bar, Math.max(0, n - length));
    return clampSpan(s, length);
  };

  const introLen = n >= 4 ? 2 : 1;
  const mainLen = n >= 8 ? 4 : n >= 4 ? 2 : 1;
  const endingLen = n >= 4 ? 2 : 1;

  const novDesc = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => novelty[b] - novelty[a] || energies[b] - energies[a] || a - b
  );
  const pickFill = (slot: number) => novDesc[slot % novDesc.length];

  const [mainAS, mainAL] = pickAtFrac(0.25, mainLen);
  const [mainBS, mainBL] = pickAtFrac(0.5, mainLen);
  const [mainCS, mainCL] = pickAtFrac(0.75, mainLen);
  const [mainDS, mainDL] = pickAtFrac(0.95, mainLen);

  const [introAS, introAL] = clampSpan(0, Math.min(1, introLen));
  const [introBS, introBL] = clampSpan(0, introLen);
  const [introCS, introCL] = clampSpan(0, Math.min(n, Math.max(introLen, mainLen)));

  const [endAS, endAL] = clampSpan(Math.max(0, n - 1), 1);
  const [endBS, endBL] = clampSpan(Math.max(0, n - endingLen), endingLen);
  const endCLen = Math.min(n, Math.max(endingLen, mainLen));
  const [endCS, endCL] = clampSpan(Math.max(0, n - endCLen), endCLen);

  const specs: Record<string, [number, number, number]> = {
    "Intro A": [introAS, introAL, 0.8],
    "Intro B": [introBS, introBL, 0.78],
    "Intro C": [introCS, introCL, 0.74],
    "Main A": [mainAS, mainAL, 0.84],
    "Main B": [mainBS, mainBL, 0.82],
    "Main C": [mainCS, mainCL, 0.85],
    "Main D": [mainDS, mainDL, 0.88],
    "Fill In AA": [pickFill(0), 1, 0.72],
    "Fill In BB": [pickFill(1), 1, 0.72],
    "Fill In CC": [pickFill(2), 1, 0.74],
    "Fill In DD": [pickFill(3), 1, 0.76],
    "Fill In BA": [pickFill(4), 1, 0.75], // Canonical Yamaha Break marker.
    "Ending A": [endAS, endAL, 0.8],
    "Ending B": [endBS, endBL, 0.78],
    "Ending C": [endCS, endCL, 0.74],
  };

  return CANONICAL_MUSICAL_SECTIONS.map((name) => {
    const [sBar, bLen, conf] = specs[name];
    let sum = 0;
    for (let i = sBar; i < sBar + bLen; i++) sum += energies[i] ?? 0.5;
    const meanE = bLen > 0 ? sum / bLen : 0.5;
    return {
      name,
      start_bar: sBar,
      bars: bLen,
      energy_label: energyLabel(meanE),
      confidence: roundTo(conf, 2),
      advisor_source: "browser-energy-novelty",
    };
  });
}
