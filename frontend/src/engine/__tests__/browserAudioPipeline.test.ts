import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_BROWSER_STEM_NAMES,
  INDIAN_KIT_DETECTOR_NOTES,
  analyzeAudioInBrowser,
  computeRealWaveformPeaks,
  detectSectionsInBrowser,
  encodeStereoWav,
  fftInPlace,
  parseWavBuffer,
  separateStemsInBrowser,
} from "../browserAudioPipeline";
import { transcribeProjectSectionsInBrowser } from "../browserMidiTranscriber";
import {
  extractYouTubeVideoId,
  fetchAudioFromUrlInBrowser,
  isYouTubeUrl,
} from "../browserUrlFetcher";
import { CANONICAL_MUSICAL_SECTIONS, CHORD_TYPES, DEFAULT_PPQ, ticksPerBar } from "../types";

/** Compute narrow-band DFT magnitude at `targetHz` for verifying vocal-band attenuation. */
function measureToneAmplitude(signal: Float32Array, sr: number, targetHz: number): number {
  let re = 0;
  let im = 0;
  const n = signal.length;
  const w = (2 * Math.PI * targetHz) / sr;
  for (let i = 0; i < n; i++) {
    const angle = w * i;
    re += signal[i] * Math.cos(angle);
    im -= signal[i] * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / n;
}

/** Deterministic PRNG so synthetic noise bursts (snare/hihat) are reproducible. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return (s / 0xffffffff) * 2 - 1;
  };
}

/**
 * Synthesize a realistic 12-second stereo test song:
 * 4/4, 120 BPM (6 bars x 2.0s), C - F - G - Am - C - G triads (stereo-spread),
 * bassline, kick/snare/hihat/toms/cymbal shimmer, + centered 440 Hz vocal tone.
 */
function synthesizeTestSongWav(): {
  wavBytes: Uint8Array;
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
} {
  const sr = 22050;
  const durSec = 12.0;
  const n = Math.floor(sr * durSec);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const rng = makeRng(42);

  // Progression per 2s bar: C, F, G, Am, C, G.
  const bars: Array<{ bassHz: number; chordHz: [number, number, number] }> = [
    { bassHz: 65.41, chordHz: [261.63, 329.63, 392.0] }, // C3->C4 E4 G4
    { bassHz: 87.31, chordHz: [174.61, 220.0, 261.63] }, // F2->F3 A3 C4
    { bassHz: 98.0, chordHz: [196.0, 246.94, 293.66] }, // G2->G3 B3 D4
    { bassHz: 110.0, chordHz: [220.0, 261.63, 329.63] }, // A2->A3 C4 E4
    { bassHz: 65.41, chordHz: [261.63, 329.63, 392.0] }, // C
    { bassHz: 98.0, chordHz: [196.0, 246.94, 293.66] }, // G
  ];

  // Lightweight state for simple high-pass noise (hi-hat) and band-pass noise (snare).
  let prevNoise = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const barIdx = Math.min(bars.length - 1, Math.floor(t / 2.0));
    const tBar = t - barIdx * 2.0;
    const beatIdx = Math.floor(t / 0.5);
    const tBeat = t - beatIdx * 0.5;
    const tEighth = t - Math.floor(t / 0.25) * 0.25;
    const { bassHz, chordHz } = bars[barIdx];

    // 1. Bassline on beats 1 & 3 (center-warm).
    const bassEnv =
      tBar < 0.9
        ? Math.exp(-tBar * 2.8)
        : tBar >= 1.0 && tBar < 1.9
          ? Math.exp(-(tBar - 1.0) * 2.8)
          : 0;
    const bassSig =
      0.22 *
      bassEnv *
      (Math.sin(2 * Math.PI * bassHz * t) + 0.25 * Math.sin(2 * Math.PI * bassHz * 2 * t));

    // 2. Stereo-spread chords (piano + side-panned guitar shimmer + upper harmonic pad).
    const chordEnv = 0.72 + 0.28 * Math.exp(-(tBar % 1.0) * 3.0);
    const ch0 = Math.sin(2 * Math.PI * chordHz[0] * t);
    const ch1 = Math.sin(2 * Math.PI * chordHz[1] * t);
    const ch2 = Math.sin(2 * Math.PI * chordHz[2] * t);
    // Avoid placing A4 (440 Hz) in chords so the 440 Hz centered vocal test is isolated.
    const shimmer = 0.05 * Math.sin(2 * Math.PI * chordHz[2] * 6.0 * t); // ~1.7–2.4 kHz for "other"
    const chordL = 0.14 * chordEnv * (ch0 * 0.8 + ch1 * 0.4 + ch2 * 0.7) + shimmer;
    const chordR = 0.14 * chordEnv * (ch0 * 0.4 + ch1 * 0.8 + ch2 * 0.7) - shimmer;

    // 3. Drums: Kick (beats 1 & 3), Snare (beats 2 & 4), Hi-hat (8th notes), Toms fill (end of bar 3).
    let kick = 0;
    if (beatIdx % 2 === 0 && tBeat < 0.16) {
      const fInst = 52 + 110 * Math.exp(-tBeat * 28);
      kick = 0.36 * Math.exp(-tBeat * 18) * Math.sin(2 * Math.PI * fInst * tBeat);
    }

    const rawN = rng();
    const hpN = rawN - prevNoise;
    prevNoise = rawN;

    let snare = 0;
    if (beatIdx % 2 === 1 && tBeat < 0.14) {
      const env = Math.exp(-tBeat * 24);
      snare = 0.24 * env * (0.55 * Math.sin(2 * Math.PI * 240 * tBeat) + 0.45 * rawN);
    }

    let hihat = 0;
    if (tEighth < 0.045) {
      hihat = 0.12 * Math.exp(-tEighth * 65) * hpN;
    }

    let tom = 0;
    if (barIdx === 2 && tBar >= 1.5 && tBar < 1.95) {
      const tt = tBar - 1.5;
      tom = 0.22 * Math.exp(-tt * 14) * Math.sin(2 * Math.PI * 190 * tt);
    }

    // 4. Centered 440 Hz vocal tone (identical L & R).
    const vocal = 0.32 * Math.sin(2 * Math.PI * 440 * t);

    // Slight bar-level dynamics (bars 0..1 softer, bars 4..5 louder) so section detector differentiates.
    const dyn = barIdx < 2 ? 0.8 : barIdx < 4 ? 0.95 : 1.0;

    left[i] = Math.max(-0.98, Math.min(0.98, dyn * (bassSig + chordL + kick + snare + hihat + tom + vocal)));
    right[i] = Math.max(-0.98, Math.min(0.98, dyn * (bassSig + chordR + kick + snare + hihat + tom + vocal)));
  }

  const wavBytes = encodeStereoWav(left, right, sr);
  return { wavBytes, left, right, sampleRate: sr };
}

function measureRms(left: Float32Array, right: Float32Array): number {
  const n = Math.min(left.length, right.length);
  if (n === 0) return 0;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const m = 0.5 * (left[i] + right[i]);
    sq += m * m;
  }
  return Math.sqrt(sq / n);
}

describe("browserAudioPipeline", () => {
  const song = synthesizeTestSongWav();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("round-trips stereo WAV via encodeStereoWav and parseWavBuffer", () => {
    const exactBuf = song.wavBytes.buffer.slice(
      song.wavBytes.byteOffset,
      song.wavBytes.byteOffset + song.wavBytes.byteLength
    ) as ArrayBuffer;
    const decoded = parseWavBuffer(exactBuf);
    expect(decoded.sampleRate).toBe(song.sampleRate);
    expect(decoded.left.length).toBe(song.left.length);
    expect(decoded.right.length).toBe(song.right.length);
    expect(decoded.durationSec).toBeCloseTo(12.0, 2);

    // 16-bit quantization error must stay tiny.
    let maxErr = 0;
    for (let i = 0; i < 2000; i++) {
      maxErr = Math.max(maxErr, Math.abs(decoded.left[i] - song.left[i]));
    }
    expect(maxErr).toBeLessThan(0.001);
  });

  it("round-trips Radix-2 Cooley-Tukey FFT/IFFT accurately", () => {
    const n = 256;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    const orig = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = Math.sin((2 * Math.PI * 5 * i) / n) + 0.5 * Math.cos((2 * Math.PI * 19 * i) / n);
      re[i] = v;
      orig[i] = v;
    }
    fftInPlace(re, im, false);
    fftInPlace(re, im, true);
    for (let i = 0; i < n; i++) {
      expect(re[i]).toBeCloseTo(orig[i], 4);
      expect(im[i]).toBeCloseTo(0, 4);
    }
  });

  it("computes real waveform peaks matching audio duration and amplitude", () => {
    const peaks = computeRealWaveformPeaks(song.left, song.right, song.sampleRate, 256);
    expect(peaks.buckets).toBe(256);
    expect(peaks.mins.length).toBe(256);
    expect(peaks.maxs.length).toBe(256);
    expect(peaks.duration_sec).toBeCloseTo(12.0, 2);
    expect(Math.max(...peaks.maxs)).toBeGreaterThan(0.3);
    expect(Math.min(...peaks.mins)).toBeLessThan(-0.3);
  });

  it("analyzes real BPM (~120), meter, key, and valid Yamaha chords", async () => {
    const analysis = await analyzeAudioInBrowser(song.left, song.right, song.sampleRate);
    expect(Math.abs(analysis.bpm - 120)).toBeLessThanOrEqual(4);
    expect(analysis.total_bars).toBeGreaterThanOrEqual(5);
    expect(analysis.chords_per_bar.length).toBe(analysis.total_bars);
    expect(analysis.bar_boundaries_sec.length).toBe(analysis.total_bars + 1);
    expect(analysis.energy_per_bar.length).toBe(analysis.total_bars);
    expect(analysis.key_label).toMatch(/Major|Minor/);
    for (const ch of analysis.chords_per_bar) {
      expect(CHORD_TYPES).toContain(ch.chord_type);
      expect(ch.root).toBeGreaterThanOrEqual(0);
      expect(ch.root).toBeLessThanOrEqual(11);
    }
  }, 15000);

  it("separates 10 real stems, attenuates centered 440 Hz vocal tone, and detects Indian perc hits", async () => {
    const sep = await separateStemsInBrowser(song.left, song.right, song.sampleRate, {
      indianPercussionMode: true,
    });

    expect(sep.vocals_removed).toBe(true);
    expect(sep.stems.vocals.muted_by_default).toBe(true);
    expect(Object.keys(sep.stems).sort()).toEqual([...ALL_BROWSER_STEM_NAMES].sort());

    for (const name of ALL_BROWSER_STEM_NAMES) {
      const stem = sep.stems[name];
      expect(stem.left.length).toBeGreaterThan(0);
      expect(measureRms(stem.left, stem.right)).toBeGreaterThan(1e-4);
      expect(stem.rms_db).toBeGreaterThan(-80);
      expect(stem.mix_params.volume).toBeGreaterThanOrEqual(0);
      expect(stem.mix_params.volume).toBeLessThanOrEqual(127);
    }

    // Verify lazy WAV encoder produces valid RIFF/WAVE bytes.
    const kickWav = sep.stems.kick.wavBytes;
    expect(kickWav.byteLength).toBeGreaterThan(1000);
    expect(String.fromCharCode(...kickWav.slice(0, 4))).toBe("RIFF");

    // Verify centered 440 Hz vocal tone is strongly attenuated in vocalFreeMix.
    const origMono = new Float32Array(song.left.length);
    const mixMono = new Float32Array(sep.vocalFreeMix.left.length);
    for (let i = 0; i < origMono.length; i++) origMono[i] = 0.5 * (song.left[i] + song.right[i]);
    for (let i = 0; i < mixMono.length; i++) {
      mixMono[i] = 0.5 * (sep.vocalFreeMix.left[i] + sep.vocalFreeMix.right[i]);
    }
    const orig440 = measureToneAmplitude(origMono, song.sampleRate, 440);
    const mix440 = measureToneAmplitude(mixMono, sep.vocalFreeMix.sampleRate, 440);
    expect(mix440).toBeLessThan(orig440 * 0.35);

    // Verify Indian percussion detector finds real hits mapped to verified IndianKit MIDI notes.
    const allowedNotes = new Set<number>(Object.values(INDIAN_KIT_DETECTOR_NOTES));
    expect(sep.indian_perc_events.length).toBeGreaterThan(0);
    for (const ev of sep.indian_perc_events) {
      expect(allowedNotes.has(ev.midi_note)).toBe(true);
      expect(ev.velocity).toBeGreaterThanOrEqual(35);
      expect(ev.velocity).toBeLessThanOrEqual(127);
    }
  }, 20000);

  it("maps all 15 canonical Yamaha sections including Fill In BA inside track bounds", async () => {
    const analysis = await analyzeAudioInBrowser(song.left, song.right, song.sampleRate, {
      overrideBpm: 120,
      overrideMeter: [4, 4],
    });
    const sections = detectSectionsInBrowser(
      analysis.energy_per_bar,
      analysis.total_bars,
      analysis.time_sig_num,
      analysis.time_sig_denom,
      analysis.bpm
    );

    expect(sections.length).toBe(15);
    expect(sections.map((s) => s.name)).toEqual([...CANONICAL_MUSICAL_SECTIONS]);
    expect(sections.some((s) => s.name === "Fill In BA")).toBe(true);
    expect(sections.some((s) => s.name === "Break")).toBe(false);

    for (const s of sections) {
      expect(s.start_bar).toBeGreaterThanOrEqual(0);
      expect(s.bars).toBeGreaterThanOrEqual(1);
      expect(s.start_bar + s.bars).toBeLessThanOrEqual(analysis.total_bars);
    }
  });

  it("transcribes real melodic + drum MIDI notes with zero stuck or out-of-bounds notes", async () => {
    const analysis = await analyzeAudioInBrowser(song.left, song.right, song.sampleRate, {
      overrideBpm: 120,
      overrideMeter: [4, 4],
    });
    const sep = await separateStemsInBrowser(song.left, song.right, song.sampleRate, {
      indianPercussionMode: false,
    });
    const sections = detectSectionsInBrowser(
      analysis.energy_per_bar,
      analysis.total_bars,
      analysis.time_sig_num,
      analysis.time_sig_denom,
      analysis.bpm
    );

    const tx = await transcribeProjectSectionsInBrowser(sep, analysis, sections, {
      useOnnx: false, // Exercise pure-TS spectral fallback deterministically in Node/jsdom.
      quantizeGrid: "1/16",
      quantizeStrength: 0.85,
      swing: 0.1,
    });

    expect(tx.totalNotes).toBeGreaterThan(0);
    expect(tx.engineUsed).toBe("spectral-onset");

    const tpb = ticksPerBar(analysis.time_sig_num, analysis.time_sig_denom, DEFAULT_PPQ);
    let drumCount = 0;
    let melodicCount = 0;

    for (const sec of sections) {
      const chMap = tx.sectionNotes[sec.name];
      expect(chMap).toBeDefined();
      const maxTick = sec.bars * tpb - 1;

      for (let ch = 8; ch <= 15; ch++) {
        const list = chMap[String(ch)] ?? [];
        if (ch <= 9) drumCount += list.length;
        else melodicCount += list.length;

        // Track last end_tick per pitch to guarantee zero overlapping same-pitch stuck notes.
        const lastEndByPitch = new Map<number, number>();
        for (const n of list) {
          expect(n.start_tick).toBeGreaterThanOrEqual(0);
          expect(n.end_tick).toBeGreaterThan(n.start_tick);
          expect(n.end_tick).toBeLessThanOrEqual(maxTick);
          expect(n.pitch).toBeGreaterThanOrEqual(0);
          expect(n.pitch).toBeLessThanOrEqual(127);
          expect(n.velocity).toBeGreaterThanOrEqual(1);
          expect(n.velocity).toBeLessThanOrEqual(127);

          const prevEnd = lastEndByPitch.get(n.pitch);
          if (prevEnd !== undefined) {
            expect(n.start_tick).toBeGreaterThan(prevEnd);
          }
          lastEndByPitch.set(n.pitch, n.end_tick);
        }
      }
    }

    expect(drumCount).toBeGreaterThan(0);
    expect(melodicCount).toBeGreaterThan(0);
  }, 25000);

  it("extracts YouTube video IDs and fetches direct audio URLs cleanly", async () => {
    expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?t=12")).toBe("dQw4w9WgXcQ");
    expect(extractYouTubeVideoId("https://music.youtube.com/watch?v=abcDEF_1234")).toBe("abcDEF_1234");
    expect(extractYouTubeVideoId("https://youtube.com/shorts/xyz12345678")).toBe("xyz12345678");
    expect(isYouTubeUrl("https://example.com/song.mp3")).toBe(false);
    expect(isYouTubeUrl("https://youtu.be/dQw4w9WgXcQ")).toBe(true);

    // Mock direct audio fetch returning our synthetic WAV bytes.
    const exactBuf = song.wavBytes.buffer.slice(
      song.wavBytes.byteOffset,
      song.wavBytes.byteOffset + song.wavBytes.byteLength
    ) as ArrayBuffer;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(exactBuf, {
        status: 200,
        headers: { "content-type": "audio/wav" },
      })
    );

    const fetched = await fetchAudioFromUrlInBrowser("https://example.org/tracks/My%20Hymn.wav");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetched.sourceType).toBe("url");
    expect(fetched.filename).toBe("My_Hymn.wav");
    expect(fetched.title).toBe("My Hymn");
    expect(fetched.arrayBuffer.byteLength).toBe(exactBuf.byteLength);

    // Confirm blocked YouTube mirrors return clear actionable FREE guidance.
    fetchSpy.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(
      fetchAudioFromUrlInBrowser("https://www.youtube.com/watch?v=dQw4w9WgXcQ", { timeoutMs: 200 })
    ).rejects.toThrow(/Audio File.*Google Colab/i);
  });
});
