/**
 * Browser-side MIDI transcriber combining:
 * 1. Real Spotify Basic Pitch neural ONNX (`basic_pitch.onnx` via `onnxruntime-web/wasm`,
 *    single-threaded so it runs on GitHub Pages with ZERO COOP/COEP headers!)
 * 2. Pure-TS spectral-onset & YIN/FFT pitch tracker fallback (for Node/jsdom or constrained devices)
 * 3. Real 5-stem drum & verified Yamaha IndianKit onset-velocity transcriber
 * 4. C-root chord normalization, quantize/swing, section clamping, & zero-stuck-note deduplication.
 */

import * as ort from "onnxruntime-web/wasm";
import {
  detectBandOnsets,
  fftInPlace,
  getHannWindow,
  resampleMono,
  type BrowserAnalysisResult,
  type BrowserSeparationResult,
  type IndianPercHit,
  type StereoPcm,
} from "./browserAudioPipeline";
import { DEFAULT_PPQ, ticksPerBar } from "./types";

// Basic Pitch ICASSP 2022 constants (exact match to backend/app/services/transcribe.py).
const BP_SR = 22050;
const BP_N_SAMPLES = 43844;
const BP_FFT_HOP = 256;
const BP_FPS = BP_SR / BP_FFT_HOP;
const BP_OVERLAP_FRAMES = 30;
const BP_MIN_MIDI = 21; // A0

const INPUT_TENSOR_NAME = "serving_default_input_2:0";
const NOTE_OUTPUT_NAME = "StatefulPartitionedCall:1";
const ONSET_OUTPUT_NAME = "StatefulPartitionedCall:2";
const CONTOUR_OUTPUT_NAME = "StatefulPartitionedCall:0";

const GRID_DIVISORS: Record<string, number> = {
  "1/8": 2.0,
  "1/16": 4.0,
  "1/32": 8.0,
  "1/8T": 3.0,
  "1/16T": 6.0,
};

// Standard GM / Yamaha StandardKit MIDI notes.
const KICK_NOTE = 36;
const SNARE_NOTE = 38;
const HH_CLOSED_NOTE = 42;
const HH_OPEN_NOTE = 46;
const TOM_LOW_NOTE = 45;
const TOM_MID_NOTE = 47;
const TOM_HIGH_NOTE = 48;
const CRASH_NOTE = 49;
const RIDE_NOTE = 51;
const TAMB_NOTE = 54;

export interface BrowserTranscribedNote {
  pitch: number;
  start_tick: number;
  end_tick: number;
  velocity: number;
  bar: number;
  bend: number;
  channel?: number;
}

export interface BrowserTranscribeResult {
  sectionNotes: Record<string, Record<string, BrowserTranscribedNote[]>>;
  engineUsed: string;
  totalNotes: number;
}

export interface RawSecNote {
  start_sec: number;
  end_sec: number;
  pitch: number;
  velocity: number;
  bend: number;
}

export interface TranscribeMelodicOptions {
  monophonic?: boolean;
  useOnnx?: boolean;
  onsetThresh?: number;
  frameThresh?: number;
  minNoteFrames?: number;
}

export interface TranscribeDrumOptions {
  indianMode?: boolean;
  indianPercEvents?: IndianPercHit[];
  sliceStartSec?: number;
  sliceEndSec?: number;
}

export interface TranscribeProjectOptions {
  indianPercussionMode?: boolean;
  quantizeGrid?: string;
  quantizeStrength?: number;
  swing?: number;
  refChordRoot?: number;
  refChordType?: string;
  useOnnx?: boolean;
  ppq?: number;
  onProgress?: (stage: string, pct: number, msg: string) => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function getBaseUrl(): string {
  const raw =
    typeof import.meta !== "undefined" &&
    import.meta.env &&
    typeof import.meta.env.BASE_URL === "string"
      ? import.meta.env.BASE_URL
      : "./";
  const normalized = raw.endsWith("/") ? raw : `${raw}/`;
  if (
    typeof window !== "undefined" &&
    window.location &&
    /^https?:/i.test(window.location.href) &&
    normalized.startsWith(".")
  ) {
    try {
      return new URL(normalized, window.location.href).href;
    } catch {
      return normalized;
    }
  }
  return normalized;
}

function toMono(input: Float32Array | StereoPcm): Float32Array {
  if (input instanceof Float32Array) return input;
  const n = Math.min(input.left.length, input.right.length);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) mono[i] = 0.5 * (input.left[i] + input.right[i]);
  return mono;
}

function rmsOf(arr: Float32Array, start = 0, end = arr.length): number {
  const s0 = clamp(start, 0, arr.length);
  const s1 = clamp(end, s0, arr.length);
  if (s1 <= s0) return 0;
  let sq = 0;
  for (let i = s0; i < s1; i++) sq += arr[i] * arr[i];
  return Math.sqrt(sq / (s1 - s0));
}

// ---------------------------------------------------------------------------
// Singleton Spotify Basic Pitch ONNX Loader & Inference
// ---------------------------------------------------------------------------

let onnxSession: ort.InferenceSession | null = null;
let onnxLoadPromise: Promise<ort.InferenceSession | null> | null = null;
let onnxLoadFailed = false;

/** Lazily load Spotify's `basic_pitch.onnx` model via single-threaded `onnxruntime-web/wasm`. */
export async function loadBasicPitchSession(): Promise<ort.InferenceSession | null> {
  if (onnxSession) return onnxSession;
  if (onnxLoadFailed) return null;
  if (onnxLoadPromise) return onnxLoadPromise;

  onnxLoadPromise = (async () => {
    try {
      if (typeof fetch !== "function" || typeof WebAssembly === "undefined") {
        onnxLoadFailed = true;
        return null;
      }
      const base = getBaseUrl();
      // Single-threaded WASM avoids SharedArrayBuffer/COOP-COEP requirements on GitHub Pages.
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = `${base}ort/`;

      const modelUrl = `${base}models/basic_pitch.onnx`;
      const res = await fetch(modelUrl);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${modelUrl}`);
      }
      const modelBytes = new Uint8Array(await res.arrayBuffer());
      if (modelBytes.byteLength < 1024) {
        throw new Error("Downloaded basic_pitch.onnx appears truncated.");
      }

      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ["wasm"],
      });
      onnxSession = session;
      return session;
    } catch (err) {
      onnxLoadFailed = true;
      if (typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn(
          "[browserMidiTranscriber] Basic Pitch ONNX unavailable; using spectral-onset fallback:",
          err instanceof Error ? err.message : String(err)
        );
      }
      return null;
    } finally {
      onnxLoadPromise = null;
    }
  })();

  return onnxLoadPromise;
}

interface BasicPitchOutputs {
  note: Float32Array;
  onset: Float32Array;
  contour: Float32Array;
  nFrames: number;
}

async function runBasicPitchOnnx(
  session: ort.InferenceSession,
  audio22k: Float32Array
): Promise<BasicPitchOutputs> {
  const origLen = audio22k.length;
  if (origLen === 0) {
    return {
      note: new Float32Array(0),
      onset: new Float32Array(0),
      contour: new Float32Array(0),
      nFrames: 0,
    };
  }

  const overlapLen = BP_OVERLAP_FRAMES * BP_FFT_HOP;
  const hopSize = BP_N_SAMPLES - overlapLen;
  const nOlapHalf = BP_OVERLAP_FRAMES >> 1;
  const frontPad = overlapLen >> 1;

  const minPaddedLen = frontPad + origLen;
  const nWindows = Math.max(
    1,
    Math.ceil(Math.max(0, minPaddedLen - BP_N_SAMPLES) / hopSize) + 1
  );
  const totalLen = (nWindows - 1) * hopSize + BP_N_SAMPLES;
  const padded = new Float32Array(totalLen);
  padded.set(audio22k, frontPad);

  const nOrigFrames = Math.max(0, Math.floor(origLen * (BP_FPS / BP_SR)));
  const noteChunks: Float32Array[] = [];
  const onsetChunks: Float32Array[] = [];
  const contourChunks: Float32Array[] = [];
  let totalUnwrappedFrames = 0;

  const windowData = new Float32Array(BP_N_SAMPLES);

  for (let w = 0; w < nWindows; w++) {
    const start = w * hopSize;
    windowData.set(padded.subarray(start, start + BP_N_SAMPLES));

    const inputTensor = new ort.Tensor("float32", windowData.slice(), [1, BP_N_SAMPLES, 1]);
    let results: ort.InferenceSession.OnnxValueMapType | null = null;
    try {
      results = await session.run(
        { [INPUT_TENSOR_NAME]: inputTensor },
        [NOTE_OUTPUT_NAME, ONSET_OUTPUT_NAME, CONTOUR_OUTPUT_NAME]
      );
      const noteT = results[NOTE_OUTPUT_NAME];
      const onsetT = results[ONSET_OUTPUT_NAME];
      const contourT = results[CONTOUR_OUTPUT_NAME];

      const rawNote = noteT.data as Float32Array;
      const rawOnset = onsetT.data as Float32Array;
      const rawContour = contourT.data as Float32Array;

      const framesInWin = noteT.dims[1] ?? 172;
      const trimStart = framesInWin > 2 * nOlapHalf ? nOlapHalf : 0;
      const trimEnd = framesInWin > 2 * nOlapHalf ? framesInWin - nOlapHalf : framesInWin;
      const keptFrames = trimEnd - trimStart;

      noteChunks.push(rawNote.slice(trimStart * 88, trimEnd * 88));
      onsetChunks.push(rawOnset.slice(trimStart * 88, trimEnd * 88));
      contourChunks.push(rawContour.slice(trimStart * 264, trimEnd * 264));
      totalUnwrappedFrames += keptFrames;
    } finally {
      (inputTensor as { dispose?: () => void }).dispose?.();
      if (results) {
        for (const tensor of Object.values(results)) {
          (tensor as { dispose?: () => void }).dispose?.();
        }
      }
    }

    await yieldToUi();
  }

  const finalFrames = Math.min(nOrigFrames, totalUnwrappedFrames);
  const noteOut = new Float32Array(finalFrames * 88);
  const onsetOut = new Float32Array(finalFrames * 88);
  const contourOut = new Float32Array(finalFrames * 264);

  let writeFrame = 0;
  for (let c = 0; c < noteChunks.length && writeFrame < finalFrames; c++) {
    const chunkFrames = Math.floor(noteChunks[c].length / 88);
    const copyFrames = Math.min(chunkFrames, finalFrames - writeFrame);
    noteOut.set(noteChunks[c].subarray(0, copyFrames * 88), writeFrame * 88);
    onsetOut.set(onsetChunks[c].subarray(0, copyFrames * 88), writeFrame * 88);
    contourOut.set(contourChunks[c].subarray(0, copyFrames * 264), writeFrame * 264);
    writeFrame += copyFrames;
  }

  return {
    note: noteOut,
    onset: onsetOut,
    contour: contourOut,
    nFrames: finalFrames,
  };
}

function findLocalPeaks1D(
  arr: Float32Array,
  height: number,
  distance: number
): number[] {
  const candidates: Array<{ idx: number; val: number }> = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < height) continue;
    const prev = i > 0 ? arr[i - 1] : -Infinity;
    const next = i < arr.length - 1 ? arr[i + 1] : -Infinity;
    if (v >= prev && v >= next) {
      candidates.push({ idx: i, val: v });
    }
  }
  // Greedy peak suppression by tallest height first (matches scipy.signal.find_peaks distance behavior).
  candidates.sort((a, b) => b.val - a.val || a.idx - b.idx);
  const kept: number[] = [];
  for (const cand of candidates) {
    if (kept.every((k) => Math.abs(k - cand.idx) >= distance)) {
      kept.push(cand.idx);
    }
  }
  kept.sort((a, b) => a - b);
  return kept;
}

function decodeBasicPitchNotes(
  outputs: BasicPitchOutputs,
  onsetThresh = 0.45,
  frameThresh = 0.28,
  minNoteFrames = 5,
  monophonic = false
): RawSecNote[] {
  const { note, onset, contour, nFrames } = outputs;
  if (nFrames < 2) return [];

  interface RawTuple {
    sF: number;
    eF: number;
    pitch: number;
    amp: number;
    bend: number;
  }

  let rawNotes: RawTuple[] = [];
  const onsetCol = new Float32Array(nFrames);
  const frameCol = new Float32Array(nFrames);

  for (let keyIdx = 0; keyIdx < 88; keyIdx++) {
    const midiPitch = BP_MIN_MIDI + keyIdx;
    let maxFrame = 0;
    for (let f = 0; f < nFrames; f++) {
      onsetCol[f] = onset[f * 88 + keyIdx];
      const fv = note[f * 88 + keyIdx];
      frameCol[f] = fv;
      if (fv > maxFrame) maxFrame = fv;
    }

    let starts = findLocalPeaks1D(onsetCol, onsetThresh, 4);
    if (starts.length === 0 && maxFrame >= Math.max(0.55, frameThresh + 0.2)) {
      for (let f = 0; f < nFrames; f++) {
        if (frameCol[f] >= frameThresh) {
          starts = [f];
          break;
        }
      }
    }

    for (const sF of starts) {
      let eF = sF + 1;
      while (eF < nFrames && frameCol[eF] >= frameThresh) {
        if (
          eF > sF + 4 &&
          onsetCol[eF] >= onsetThresh &&
          onsetCol[eF] >= onsetCol[eF - 1] &&
          onsetCol[eF] >= onsetCol[Math.min(nFrames - 1, eF + 1)]
        ) {
          break;
        }
        eF++;
      }
      if (eF - sF < minNoteFrames) continue;

      let segSum = 0;
      for (let f = sF; f < eF; f++) segSum += frameCol[f];
      const segProb = segSum / (eF - sF);

      let peakProb = 0;
      const p0 = Math.max(0, sF - 1);
      const p1 = Math.min(nFrames, sF + 2);
      for (let f = p0; f < p1; f++) {
        if (onsetCol[f] > peakProb) peakProb = onsetCol[f];
      }
      const amp = 0.55 * segProb + 0.45 * peakProb;

      // Subtle pitch bend from 3-bins-per-semitone contour around key center.
      let bendVal = 0;
      const cCenter = keyIdx * 3 + 1;
      if (cCenter >= 1 && cCenter < 263) {
        let w0 = 0, w1 = 0, w2 = 0;
        for (let f = sF; f < eF; f++) {
          const row = f * 264;
          w0 += contour[row + cCenter - 1];
          w1 += contour[row + cCenter];
          w2 += contour[row + cCenter + 1];
        }
        const totalW = w0 + w1 + w2;
        if (totalW > 1e-4) {
          const offsetBins = (w2 - w0) / totalW;
          bendVal = Math.round(offsetBins * 1365);
        }
      }

      rawNotes.push({ sF, eF, pitch: midiPitch, amp, bend: bendVal });
    }
  }

  rawNotes.sort((a, b) => a.sF - b.sF || b.amp - a.amp);

  if (monophonic && rawNotes.length > 0) {
    const monoOut: RawTuple[] = [];
    for (const item of rawNotes) {
      if (monoOut.length === 0) {
        monoOut.push({ ...item });
        continue;
      }
      const prev = monoOut[monoOut.length - 1];
      if (item.sF < prev.eF) {
        if (item.amp > prev.amp + 0.05) {
          if (item.sF > prev.sF + minNoteFrames) {
            prev.eF = item.sF;
            monoOut.push({ ...item });
          } else {
            monoOut[monoOut.length - 1] = { ...item };
          }
        } else if (item.eF > prev.eF + minNoteFrames) {
          monoOut.push({ ...item, sF: prev.eF });
        }
      } else {
        monoOut.push({ ...item });
      }
    }
    rawNotes = monoOut;
  }

  return rawNotes.map((r) => ({
    start_sec: r.sF / BP_FPS,
    end_sec: r.eF / BP_FPS,
    pitch: r.pitch,
    velocity: clamp(Math.round(42 + r.amp * 85), 35, 127),
    bend: r.bend,
  }));
}

// ---------------------------------------------------------------------------
// Pure-TS Spectral Pitch-Onset Fallback Transcriber
// ---------------------------------------------------------------------------

function estimateBassPitchYin(frame: Float32Array, sr: number): { midi: number; conf: number } | null {
  const minHz = 41.2; // E1
  const maxHz = 523.25; // C5
  const minLag = Math.max(2, Math.floor(sr / maxHz));
  const maxLag = Math.min(frame.length >> 1, Math.ceil(sr / minHz));
  if (maxLag <= minLag + 2) return null;

  const wLen = Math.min(frame.length - maxLag, maxLag);
  if (wLen < 32) return null;

  const d = new Float32Array(maxLag + 1);
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    let diffSq = 0;
    for (let i = 0; i < wLen; i++) {
      const delta = frame[i] - frame[i + tau];
      diffSq += delta * delta;
    }
    runningSum += diffSq;
    d[tau] = runningSum > 1e-12 ? (diffSq * tau) / runningSum : 1;
  }

  // Pick first dip below threshold 0.18, otherwise global minimum.
  let bestLag = -1;
  for (let tau = minLag; tau < maxLag; tau++) {
    if (d[tau] < 0.18) {
      while (tau + 1 <= maxLag && d[tau + 1] < d[tau]) tau++;
      bestLag = tau;
      break;
    }
  }
  if (bestLag < 0) {
    bestLag = minLag;
    for (let tau = minLag + 1; tau <= maxLag; tau++) {
      if (d[tau] < d[bestLag]) bestLag = tau;
    }
  }
  const conf = clamp(1 - d[bestLag], 0, 1);
  if (conf < 0.35) return null;

  // Parabolic interpolation for fractional lag.
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const y0 = d[bestLag - 1];
    const y1 = d[bestLag];
    const y2 = d[bestLag + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-9) {
      refinedLag += clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5);
    }
  }

  const freq = sr / Math.max(1e-4, refinedLag);
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  if (midi < 21 || midi > 84) return null;
  return { midi, conf };
}

function spectralFallbackTranscribe(
  audio22k: Float32Array,
  monophonic: boolean
): RawSecNote[] {
  const n = audio22k.length;
  if (n < 1024) return [];
  const overallRms = rmsOf(audio22k);
  if (overallRms < 1e-4) return [];

  if (monophonic) {
    const winSize = 2048;
    const hop = 512;
    const nFrames = Math.max(1, Math.floor((Math.max(n, winSize) - winSize) / hop) + 1);
    const frameBuf = new Float32Array(winSize);
    const pitches = new Int16Array(nFrames).fill(-1);
    const frameRms = new Float32Array(nFrames);

    for (let f = 0; f < nFrames; f++) {
      const start = f * hop;
      for (let i = 0; i < winSize; i++) {
        frameBuf[i] = start + i < n ? audio22k[start + i] : 0;
      }
      const r = rmsOf(frameBuf);
      frameRms[f] = r;
      if (r < overallRms * 0.16) continue;
      const res = estimateBassPitchYin(frameBuf, BP_SR);
      if (res) pitches[f] = res.midi;
    }

    const out: RawSecNote[] = [];
    let i = 0;
    while (i < nFrames) {
      const p = pitches[i];
      if (p < 0) {
        i++;
        continue;
      }
      let j = i + 1;
      let rmsSum = frameRms[i];
      while (j < nFrames && pitches[j] >= 0 && Math.abs(pitches[j] - p) <= 0.5) {
        rmsSum += frameRms[j];
        j++;
      }
      if (j - i >= 2) {
        const t0 = (i * hop) / BP_SR;
        const t1 = Math.max(t0 + 0.08, (j * hop) / BP_SR);
        const avgR = rmsSum / (j - i);
        const vel = clamp(Math.round(45 + 75 * (avgR / Math.max(overallRms * 1.8, 1e-5))), 35, 127);
        out.push({ start_sec: t0, end_sec: t1, pitch: clamp(p, 21, 108), velocity: vel, bend: 0 });
      }
      i = j;
    }
    if (out.length > 0) return out;
  }

  // Polyphonic STFT spectral-flux onset slicer + MIDI peak picker (4096-pt for crisp pitch resolution).
  const fftSize = 4096;
  const hop = 512;
  const bins = (fftSize >> 1) + 1;
  const hann = getHannWindow(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const nFrames = Math.max(1, Math.floor((Math.max(n, fftSize) - fftSize) / hop) + 1);

  const onsetEnv = new Float32Array(nFrames);
  const prevMag = new Float32Array(bins);
  // Store compact 72-bin MIDI energy matrix (C2=36 .. B7=107).
  const nMidiBins = 72;
  const minMidi = 36;
  const midiSpec = new Float32Array(nFrames * nMidiBins);
  let maxMidiVal = 0;

  const minBin = Math.max(1, Math.floor((60 * fftSize) / BP_SR));
  const maxBin = Math.min(bins - 1, Math.ceil((4200 * fftSize) / BP_SR));

  for (let f = 0; f < nFrames; f++) {
    const start = f * hop;
    for (let i = 0; i < fftSize; i++) {
      re[i] = (start + i < n ? audio22k[start + i] : 0) * hann[i];
      im[i] = 0;
    }
    fftInPlace(re, im, false);

    let flux = 0;
    const row = f * nMidiBins;
    for (let b = minBin; b <= maxBin; b++) {
      const mag = Math.hypot(re[b], im[b]);
      const logM = Math.log1p(50 * mag);
      const diff = logM - prevMag[b];
      if (diff > 0) flux += diff;
      prevMag[b] = logM;

      const freq = (b * BP_SR) / fftSize;
      const midi = Math.round(69 + 12 * Math.log2(freq / 440));
      const idx = midi - minMidi;
      if (idx >= 0 && idx < nMidiBins && mag > midiSpec[row + idx]) {
        midiSpec[row + idx] = mag;
        if (mag > maxMidiVal) maxMidiVal = mag;
      }
    }
    onsetEnv[f] = flux;
  }

  if (maxMidiVal < 1e-6) return [];

  let maxFlux = 0;
  for (let f = 0; f < nFrames; f++) {
    if (onsetEnv[f] > maxFlux) maxFlux = onsetEnv[f];
  }
  const waitFrames = Math.max(2, Math.round((0.12 * BP_SR) / hop));
  let starts = maxFlux > 1e-5 ? findLocalPeaks1D(onsetEnv, 0.2 * maxFlux, waitFrames) : [];
  if (starts.length === 0) {
    // Sustained pad/chord with gentle attack: slice every ~0.5s.
    const step = Math.max(4, Math.round((0.5 * BP_SR) / hop));
    starts = [];
    for (let f = 0; f < nFrames; f += step) starts.push(f);
  }

  const out: RawSecNote[] = [];
  const col = new Float32Array(nMidiBins);

  for (let sIdx = 0; sIdx < starts.length; sIdx++) {
    const f0 = starts[sIdx];
    const f1 = sIdx + 1 < starts.length ? starts[sIdx + 1] : nFrames;
    const span = Math.max(1, f1 - f0);
    col.fill(0);
    for (let f = f0; f < f1; f++) {
      const row = f * nMidiBins;
      for (let m = 0; m < nMidiBins; m++) col[m] += midiSpec[row + m];
    }
    let colMax = 0;
    for (let m = 0; m < nMidiBins; m++) {
      col[m] /= span;
      if (col[m] > colMax) colMax = col[m];
    }
    if (colMax < 0.1 * maxMidiVal) continue;

    let topBins: number[];
    if (monophonic) {
      let best = 0;
      for (let m = 1; m < nMidiBins; m++) {
        if (col[m] > col[best]) best = m;
      }
      topBins = [best];
    } else {
      const peaks = findLocalPeaks1D(col, 0.32 * colMax, 2);
      if (peaks.length === 0) {
        let best = 0;
        for (let m = 1; m < nMidiBins; m++) {
          if (col[m] > col[best]) best = m;
        }
        topBins = [best];
      } else {
        peaks.sort((a, b) => col[b] - col[a]);
        topBins = peaks.slice(0, 4);
      }
    }

    const t0 = (f0 * hop) / BP_SR;
    const t1 = Math.max(t0 + 0.08, (f1 * hop) / BP_SR);
    for (const m of topBins) {
      const vel = clamp(Math.round(45 + 80 * (col[m] / maxMidiVal)), 35, 127);
      out.push({
        start_sec: t0,
        end_sec: t1,
        pitch: clamp(minMidi + m, 21, 108),
        velocity: vel,
        bend: 0,
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Public Melodic & Drum Slice Transcribers
// ---------------------------------------------------------------------------

/** Transcribe a melodic/bass/chord audio slice via Basic Pitch ONNX (with pure-TS spectral fallback). */
export async function transcribeMelodicSliceInBrowser(
  monoOrPcm: Float32Array | StereoPcm,
  sr: number,
  opts: TranscribeMelodicOptions = {}
): Promise<{ notes: RawSecNote[]; engineUsed: string }> {
  const srcSr = Math.max(1, sr);
  const rawMono = toMono(monoOrPcm);
  if (rawMono.length < 512 || rmsOf(rawMono) < 1e-4) {
    return { notes: [], engineUsed: "silent" };
  }

  const audio22k = srcSr === BP_SR ? rawMono : resampleMono(rawMono, srcSr, BP_SR);
  const useOnnx = opts.useOnnx !== false;

  if (useOnnx) {
    const session = await loadBasicPitchSession();
    if (session) {
      try {
        const outputs = await runBasicPitchOnnx(session, audio22k);
        const decoded = decodeBasicPitchNotes(
          outputs,
          opts.onsetThresh ?? 0.45,
          opts.frameThresh ?? 0.28,
          opts.minNoteFrames ?? 5,
          Boolean(opts.monophonic)
        );
        if (decoded.length > 0) {
          return { notes: decoded, engineUsed: "basic-pitch-onnx" };
        }
      } catch (err) {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn(
            "[browserMidiTranscriber] ONNX inference failed, using spectral-onset fallback:",
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }
  }

  return {
    notes: spectralFallbackTranscribe(audio22k, Boolean(opts.monophonic)),
    engineUsed: "spectral-onset",
  };
}

function spectralCentroid(y: Float32Array, sr: number, startIdx: number, fftSize: number): number {
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const hann = getHannWindow(fftSize);
  for (let i = 0; i < fftSize; i++) {
    const idx = startIdx + i;
    re[i] = (idx >= 0 && idx < y.length ? y[idx] : 0) * hann[i];
  }
  fftInPlace(re, im, false);
  let num = 0;
  let den = 0;
  const bins = (fftSize >> 1) + 1;
  for (let b = 1; b < bins; b++) {
    const mag = Math.hypot(re[b], im[b]);
    num += ((b * sr) / fftSize) * mag;
    den += mag;
  }
  return den > 1e-8 ? num / den : 0;
}

/** Transcribe 5 drum sub-stem slices into GM StandardKit OR verified Yamaha IndianKit hits. */
export function transcribeDrumSliceInBrowser(
  stemSlices: Record<string, StereoPcm | Float32Array>,
  sr: number,
  opts: TranscribeDrumOptions = {}
): RawSecNote[] {
  const safeSr = Math.max(1, sr);
  const notes: RawSecNote[] = [];

  if (opts.indianMode) {
    if (opts.indianPercEvents && opts.indianPercEvents.length > 0) {
      const s0 = opts.sliceStartSec ?? 0;
      const s1 = opts.sliceEndSec ?? Infinity;
      for (const ev of opts.indianPercEvents) {
        if (ev.time_sec < s0 || ev.time_sec >= s1) continue;
        const rel = Math.max(0, ev.time_sec - s0);
        notes.push({
          start_sec: rel,
          end_sec: rel + 0.08,
          pitch: clamp(Math.round(ev.midi_note), 0, 127),
          velocity: clamp(Math.round(ev.velocity), 35, 127),
          bend: 0,
        });
      }
      notes.sort((a, b) => a.start_sec - b.start_sec || a.pitch - b.pitch);
      return notes;
    }

    const indianMap: ReadonlyArray<[string, number]> = [
      ["kick", 24], // Baya ge
      ["snare", 28], // Tabla na
      ["toms", 45], // Dholak 1 Open
      ["hihat", 69], // Manjira Close
      ["cymbals_perc", 68], // Manjira Open
    ];
    for (const [stemName, pitch] of indianMap) {
      const raw = stemSlices[stemName];
      if (!raw) continue;
      const y = toMono(raw);
      const hits = detectBandOnsets(y, safeSr, 0.09, 0.22);
      for (const h of hits) {
        notes.push({
          start_sec: h.timeSec,
          end_sec: h.timeSec + 0.08,
          pitch,
          velocity: clamp(Math.round(45 + 80 * h.strength), 40, 127),
          bend: 0,
        });
      }
    }
    notes.sort((a, b) => a.start_sec - b.start_sec || a.pitch - b.pitch);
    return notes;
  }

  for (const stemName of ["kick", "snare", "hihat", "toms", "cymbals_perc"] as const) {
    const raw = stemSlices[stemName];
    if (!raw) continue;
    const y = toMono(raw);
    const hits = detectBandOnsets(y, safeSr, 0.07, 0.22);
    for (const h of hits) {
      const vel = clamp(Math.round(42 + 84 * h.strength), 40, 127);
      let pitch = SNARE_NOTE;
      if (stemName === "kick") {
        pitch = KICK_NOTE;
      } else if (stemName === "snare") {
        pitch = SNARE_NOTE;
      } else if (stemName === "hihat") {
        const s0 = h.sampleIdx;
        const h1 = Math.min(y.length, s0 + Math.round(0.04 * safeSr));
        const t0 = Math.min(y.length, s0 + Math.round(0.06 * safeSr));
        const t1 = Math.min(y.length, s0 + Math.round(0.18 * safeSr));
        const eHead = rmsOf(y, s0, h1);
        const eTail = rmsOf(y, t0, t1);
        pitch = eTail / Math.max(eHead, 1e-6) > 0.58 ? HH_OPEN_NOTE : HH_CLOSED_NOTE;
      } else if (stemName === "toms") {
        const cent = spectralCentroid(y, safeSr, h.sampleIdx, 2048);
        pitch = cent < 140 ? TOM_LOW_NOTE : cent < 230 ? TOM_MID_NOTE : TOM_HIGH_NOTE;
      } else {
        const cent = spectralCentroid(y, safeSr, h.sampleIdx, 2048);
        if (h.strength >= 0.78 && cent >= 3500) pitch = CRASH_NOTE;
        else if (cent >= 3800) pitch = RIDE_NOTE;
        else pitch = TAMB_NOTE;
      }
      notes.push({
        start_sec: h.timeSec,
        end_sec: h.timeSec + 0.08,
        pitch,
        velocity: vel,
        bend: 0,
      });
    }
  }

  notes.sort((a, b) => a.start_sec - b.start_sec || a.pitch - b.pitch);
  return notes;
}

// ---------------------------------------------------------------------------
// C-Root Normalization & Quantize / Swing / Stuck-Note Deduplication
// ---------------------------------------------------------------------------

function normalizeNotesToC(
  notes: BrowserTranscribedNote[],
  sourceRoot: number,
  sourceType: string,
  channel: number
): BrowserTranscribedNote[] {
  if (channel === 8 || channel === 9 || notes.length === 0) return notes;

  let shift = -(sourceRoot % 12);
  if (shift < -6) shift += 12;

  const srcMinor = /^(min|m7b5|dim)/i.test(sourceType);
  let lo = 48;
  let hi = 76;
  if (channel === 10) {
    lo = 28;
    hi = 55;
  } else if (channel === 14) {
    lo = 55;
    hi = 88;
  } else if (channel === 15) {
    lo = 60;
    hi = 92;
  }

  return notes.map((n) => {
    let pitch = n.pitch + shift;
    const relPc = ((pitch % 12) + 12) % 12;
    // Map minor source chords cleanly to Yamaha's C Major template.
    if (srcMinor && relPc === 3) pitch += 1;
    while (pitch < lo) pitch += 12;
    while (pitch > hi) pitch -= 12;
    return {
      ...n,
      pitch: clamp(pitch, lo, hi),
    };
  });
}

function secToTick(
  tSec: number,
  sliceStartSec: number,
  barBoundariesSec: number[],
  startBar: number,
  bars: number,
  tpb: number
): number {
  const absSec = sliceStartSec + tSec;
  const endBar = Math.min(barBoundariesSec.length - 1, startBar + bars);
  for (let b = startBar; b < endBar; b++) {
    const t0 = barBoundariesSec[b];
    const t1 = barBoundariesSec[b + 1];
    if (absSec <= t1 || b === endBar - 1) {
      const dur = Math.max(1e-4, t1 - t0);
      const frac = clamp((absSec - t0) / dur, 0, 1);
      return Math.max(0, Math.round((b - startBar + frac) * tpb));
    }
  }
  return Math.max(0, bars * tpb);
}

/** Quantize notes with optional swing, clamp inside `[0, sectionLengthTicks - 1]`, & prevent overlaps. */
export function quantizeAndSwingBrowserNotes(
  notes: BrowserTranscribedNote[],
  ppq: number = DEFAULT_PPQ,
  grid: string = "1/16",
  strength: number = 0.85,
  swing: number = 0.0,
  sectionLengthTicks?: number
): BrowserTranscribedNote[] {
  if (notes.length === 0) return [];
  const div = GRID_DIVISORS[grid] ?? 4.0;
  const gridTicks = Math.max(1, Math.round(ppq / div));
  const qStrength = clamp(strength, 0, 1);
  const sw = clamp(swing, 0, 1);
  const maxTick =
    sectionLengthTicks !== undefined ? Math.max(0, Math.round(sectionLengthTicks) - 1) : null;

  const quantized: BrowserTranscribedNote[] = [];
  for (const raw of notes) {
    const origStart = Math.round(raw.start_tick);
    const origEnd = Math.round(raw.end_tick ?? origStart + gridTicks);
    const dur = Math.max(1, origEnd - origStart);

    const slotIdx = Math.round(origStart / gridTicks);
    let target = slotIdx * gridTicks;
    if (sw > 0 && slotIdx % 2 === 1) {
      target += Math.round(gridTicks * 0.33 * sw);
    }

    let newStart = Math.max(0, Math.round(origStart + qStrength * (target - origStart)));
    let newEnd = newStart + dur;

    if (maxTick !== null) {
      if (maxTick <= 0) continue;
      newStart = Math.min(newStart, maxTick - 1);
      newEnd = Math.min(maxTick, newStart + dur);
      if (newEnd <= newStart) {
        newEnd = Math.min(maxTick, newStart + 1);
      }
    }

    quantized.push({
      ...raw,
      pitch: clamp(Math.round(raw.pitch), 0, 127),
      start_tick: newStart,
      end_tick: newEnd,
      velocity: clamp(Math.round(raw.velocity), 1, 127),
    });
  }

  // Deduplicate overlapping same-pitch notes (zero stuck notes!).
  const byPitch = new Map<number, BrowserTranscribedNote[]>();
  for (const n of quantized) {
    let arr = byPitch.get(n.pitch);
    if (!arr) {
      arr = [];
      byPitch.set(n.pitch, arr);
    }
    arr.push(n);
  }

  const clean: BrowserTranscribedNote[] = [];
  for (const items of byPitch.values()) {
    items.sort((a, b) => a.start_tick - b.start_tick || b.velocity - a.velocity);
    const deduped: BrowserTranscribedNote[] = [];
    for (const cur of items) {
      if (deduped.length === 0) {
        deduped.push(cur);
        continue;
      }
      const prev = deduped[deduped.length - 1];
      if (cur.start_tick === prev.start_tick) {
        if (cur.velocity > prev.velocity) {
          deduped[deduped.length - 1] = cur;
        }
        continue;
      }
      if (prev.end_tick >= cur.start_tick) {
        const trimmed = cur.start_tick - 1;
        if (trimmed > prev.start_tick) {
          prev.end_tick = trimmed;
        } else {
          deduped.pop();
        }
      }
      deduped.push(cur);
    }
    clean.push(...deduped);
  }

  clean.sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch);
  return clean;
}

const INDIAN_HIGH_PERC_NOTES = new Set<number>([46, 47, 51, 68, 69]);

function rawToTickNotes(
  rawNotes: RawSecNote[],
  sliceStartSec: number,
  barBoundariesSec: number[],
  startBar: number,
  bars: number,
  tpb: number,
  ppq: number,
  channel: number
): BrowserTranscribedNote[] {
  const minDur = Math.max(1, Math.round(ppq / 16));
  return rawNotes.map((r) => {
    const sTick = secToTick(r.start_sec, sliceStartSec, barBoundariesSec, startBar, bars, tpb);
    const eTick = Math.max(
      sTick + minDur,
      secToTick(r.end_sec, sliceStartSec, barBoundariesSec, startBar, bars, tpb)
    );
    return {
      pitch: clamp(Math.round(r.pitch), 0, 127),
      start_tick: sTick,
      end_tick: eTick,
      velocity: clamp(Math.round(r.velocity), 1, 127),
      bar: tpb > 0 ? Math.floor(sTick / tpb) : 0,
      bend: Math.round(r.bend),
      channel,
    };
  });
}

function buildPadFromMelodic(
  source: BrowserTranscribedNote[],
  sectionLenTicks: number,
  tpb: number
): BrowserTranscribedNote[] {
  if (source.length === 0) return [];
  // Keep stronger, sustained voices and gently elongate into smooth chord pads.
  const sorted = [...source].sort((a, b) => b.velocity - a.velocity || a.start_tick - b.start_tick);
  const chosen = sorted.slice(0, Math.min(24, sorted.length));
  const minPadLen = Math.max(tpb >> 1, 240);
  return chosen.map((n) => ({
    ...n,
    channel: 13,
    velocity: clamp(Math.round(n.velocity * 0.78), 35, 105),
    end_tick: Math.min(Math.max(1, sectionLenTicks - 1), Math.max(n.end_tick, n.start_tick + minPadLen)),
  }));
}

/**
 * Transcribe ONLY the unique `(start_bar, bars)` slices referenced by `sections`
 * across all 8 Yamaha style channels (`8..15` = Ch 9..16), returning quantized,
 * C-normalized, overlap-free notes ready for the Wizard Phase 4 editor & SFF2 compiler.
 */
export async function transcribeProjectSectionsInBrowser(
  separation: BrowserSeparationResult,
  analysis: BrowserAnalysisResult,
  sections: Array<{ name: string; start_bar: number; bars: number }>,
  opts: TranscribeProjectOptions = {}
): Promise<BrowserTranscribeResult> {
  const sr = separation.sampleRate;
  const ppq = opts.ppq ?? DEFAULT_PPQ;
  const tpb = ticksPerBar(analysis.time_sig_num, analysis.time_sig_denom, ppq);
  const grid = opts.quantizeGrid ?? "1/16";
  const strength = opts.quantizeStrength ?? 0.85;
  const swing = opts.swing ?? 0.0;
  const indianMode = Boolean(opts.indianPercussionMode);
  const useOnnx = opts.useOnnx !== false;

  const refRoot = opts.refChordRoot ?? analysis.dominant_chord?.root ?? 0;
  const refType = opts.refChordType ?? analysis.dominant_chord?.chord_type ?? "Maj";

  const barBounds = analysis.bar_boundaries_sec;
  const maxAvailableBar = Math.max(0, barBounds.length - 2);

  // Deduplicate unique (start_bar, bars) slices so mobile CPU doesn't re-run Basic Pitch redundantly.
  const uniqueRanges = new Map<
    string,
    { startBar: number; bars: number; sectionNames: string[] }
  >();
  for (const sec of sections) {
    const startBar = clamp(Math.round(sec.start_bar), 0, maxAvailableBar);
    const maxLen = Math.max(1, barBounds.length - 1 - startBar);
    const bars = clamp(Math.round(sec.bars), 1, maxLen);
    const key = `${startBar}:${bars}`;
    let entry = uniqueRanges.get(key);
    if (!entry) {
      entry = { startBar, bars, sectionNames: [] };
      uniqueRanges.set(key, entry);
    }
    entry.sectionNames.push(sec.name);
  }

  const sliceCache = new Map<string, Record<string, BrowserTranscribedNote[]>>();
  const rangeEntries = Array.from(uniqueRanges.entries());
  const usedEngines = new Set<string>();

  const sliceStem = (name: string, sIdx: number, eIdx: number): Float32Array => {
    const stem = separation.stems[name];
    if (!stem) return new Float32Array(0);
    const n = Math.min(stem.left.length, stem.right.length);
    const a = clamp(sIdx, 0, n);
    const b = clamp(eIdx, a, n);
    const mono = new Float32Array(b - a);
    for (let i = a; i < b; i++) {
      mono[i - a] = 0.5 * (stem.left[i] + stem.right[i]);
    }
    return mono;
  };

  for (let r = 0; r < rangeEntries.length; r++) {
    const [key, range] = rangeEntries[r];
    const startSec = barBounds[range.startBar] ?? 0;
    const endSec = barBounds[Math.min(barBounds.length - 1, range.startBar + range.bars)] ?? startSec + 2;
    const sIdx = Math.round(startSec * sr);
    const eIdx = Math.round(endSec * sr);
    const sectionLenTicks = Math.max(tpb, range.bars * tpb);

    opts.onProgress?.(
      "transcribe",
      Math.round(10 + (r / Math.max(1, rangeEntries.length)) * 85),
      `Transcribing bars ${range.startBar + 1}–${range.startBar + range.bars} (${range.sectionNames[0]})...`
    );

    // 1. Drums -> split cleanly into Ch 9 (R1 perc/hihat) and Ch 10 (R2 main drums).
    const drumSlices: Record<string, Float32Array> = {
      kick: sliceStem("kick", sIdx, eIdx),
      snare: sliceStem("snare", sIdx, eIdx),
      hihat: sliceStem("hihat", sIdx, eIdx),
      toms: sliceStem("toms", sIdx, eIdx),
      cymbals_perc: sliceStem("cymbals_perc", sIdx, eIdx),
    };

    const allDrumRaw = transcribeDrumSliceInBrowser(drumSlices, sr, {
      indianMode,
      indianPercEvents: separation.indian_perc_events,
      sliceStartSec: startSec,
      sliceEndSec: endSec,
    });

    const r1Raw: RawSecNote[] = [];
    const r2Raw: RawSecNote[] = [];
    for (const d of allDrumRaw) {
      const isR1 = indianMode
        ? INDIAN_HIGH_PERC_NOTES.has(d.pitch)
        : d.pitch === HH_CLOSED_NOTE ||
          d.pitch === HH_OPEN_NOTE ||
          d.pitch === CRASH_NOTE ||
          d.pitch === RIDE_NOTE ||
          d.pitch === TAMB_NOTE;
      if (isR1) r1Raw.push(d);
      else r2Raw.push(d);
    }

    // 2. Melodic stems -> Basic Pitch ONNX (with pure-TS fallback).
    const bassRes = await transcribeMelodicSliceInBrowser(
      sliceStem("bass", sIdx, eIdx),
      sr,
      { monophonic: true, useOnnx }
    );
    const guitarRes = await transcribeMelodicSliceInBrowser(
      sliceStem("guitar", sIdx, eIdx),
      sr,
      { monophonic: false, useOnnx }
    );
    const pianoRes = await transcribeMelodicSliceInBrowser(
      sliceStem("piano", sIdx, eIdx),
      sr,
      { monophonic: false, useOnnx }
    );
    const otherRes = await transcribeMelodicSliceInBrowser(
      sliceStem("other", sIdx, eIdx),
      sr,
      { monophonic: false, useOnnx }
    );

    for (const eng of [bassRes.engineUsed, guitarRes.engineUsed, pianoRes.engineUsed, otherRes.engineUsed]) {
      if (eng && eng !== "silent") usedEngines.add(eng);
    }

    const r1Ticks = rawToTickNotes(r1Raw, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 8);
    const r2Ticks = rawToTickNotes(r2Raw, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 9);
    const bassTicks = normalizeNotesToC(
      rawToTickNotes(bassRes.notes, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 10),
      refRoot,
      refType,
      10
    );
    const guitarTicks = normalizeNotesToC(
      rawToTickNotes(guitarRes.notes, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 11),
      refRoot,
      refType,
      11
    );
    const pianoTicks = normalizeNotesToC(
      rawToTickNotes(pianoRes.notes, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 12),
      refRoot,
      refType,
      12
    );
    const otherTicks = rawToTickNotes(otherRes.notes, startSec, barBounds, range.startBar, range.bars, tpb, ppq, 14);

    // Ch 14 Pad: sustained tones from `other` (or `piano` if `other` is sparse).
    const padSource = otherTicks.length >= 2 ? otherTicks : pianoTicks;
    const padTicks = normalizeNotesToC(
      buildPadFromMelodic(padSource, sectionLenTicks, tpb),
      refRoot,
      refType,
      13
    );

    // Ch 15 Phrase 1: melodic lead/texture from `other` (or `guitar`).
    const phrase1Source = otherTicks.length > 0 ? otherTicks : guitarTicks;
    const phrase1Ticks = normalizeNotesToC(
      phrase1Source.map((n) => ({ ...n, channel: 14 })),
      refRoot,
      refType,
      14
    );

    // Ch 16 Phrase 2: higher accent notes from `other` (or top octave slice of `piano`).
    const highOther = otherTicks.filter((n) => n.pitch >= 64);
    const phrase2Source =
      highOther.length > 0
        ? highOther
        : otherTicks.slice(0, Math.ceil(otherTicks.length / 2));
    const phrase2Ticks = normalizeNotesToC(
      phrase2Source.map((n) => ({
        ...n,
        channel: 15,
        velocity: clamp(Math.round(n.velocity * 0.9), 35, 120),
      })),
      refRoot,
      refType,
      15
    );

    const finalize = (notes: BrowserTranscribedNote[], ch: number): BrowserTranscribedNote[] =>
      quantizeAndSwingBrowserNotes(notes, ppq, grid, strength, swing, sectionLenTicks).map((n) => ({
        ...n,
        bar: tpb > 0 ? Math.floor(n.start_tick / tpb) : 0,
        channel: ch,
      }));

    sliceCache.set(key, {
      "8": finalize(r1Ticks, 8),
      "9": finalize(r2Ticks, 9),
      "10": finalize(bassTicks, 10),
      "11": finalize(guitarTicks, 11),
      "12": finalize(pianoTicks, 12),
      "13": finalize(padTicks, 13),
      "14": finalize(phrase1Ticks, 14),
      "15": finalize(phrase2Ticks, 15),
    });

    await yieldToUi();
  }

  const sectionNotes: Record<string, Record<string, BrowserTranscribedNote[]>> = {};
  let totalNotes = 0;

  for (const sec of sections) {
    const startBar = clamp(Math.round(sec.start_bar), 0, maxAvailableBar);
    const maxLen = Math.max(1, barBounds.length - 1 - startBar);
    const bars = clamp(Math.round(sec.bars), 1, maxLen);
    const cached = sliceCache.get(`${startBar}:${bars}`);
    const cloned: Record<string, BrowserTranscribedNote[]> = {};
    for (let ch = 8; ch <= 15; ch++) {
      const chKey = String(ch);
      const list = cached?.[chKey] ?? [];
      cloned[chKey] = list.map((n) => ({ ...n }));
      totalNotes += list.length;
    }
    sectionNotes[sec.name] = cloned;
  }

  opts.onProgress?.("done", 100, `Transcribed ${totalNotes} real MIDI notes across ${sections.length} sections.`);

  let engineUsed = "spectral-onset";
  if (usedEngines.has("basic-pitch-onnx")) engineUsed = "basic-pitch-onnx";
  else if (usedEngines.size === 0 && totalNotes > 0) engineUsed = "drum-onset";

  return {
    sectionNotes,
    engineUsed,
    totalNotes,
  };
}
