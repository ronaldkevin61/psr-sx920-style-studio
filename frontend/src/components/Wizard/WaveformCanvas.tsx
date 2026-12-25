/**
 * Crisp DPR-aware HTML5 Canvas waveform renderer with beat/bar gridlines,
 * optional highlighted section bar range, playhead cursor + seek-on-tap,
 * REAL audio playback (WebAudio AudioBufferSourceNode or HTMLAudioElement URL),
 * and a toggleable WebAudio metronome click track synced to BPM & meter.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import type { WaveformPeaks } from "./wizardTypes";

export interface WaveformCanvasProps {
  peaks: WaveformPeaks;
  bpm: number;
  timeSigNum: number;
  timeSigDenom: number;
  totalBars: number;
  beat1OffsetSec?: number;
  /** Optional highlighted slice (e.g., Phase 3 section mapping). */
  highlightStartBar?: number;
  highlightBars?: number;
  /** Loop inside the highlighted bar range when playing. */
  loopHighlight?: boolean;
  /** Optional controlled playhead (in seconds). */
  playheadSec?: number;
  onSeekSec?: (sec: number) => void;
  showTransport?: boolean;
  /** Optional label shown in top corner of waveform box. */
  label?: string;
  /** Real decoded AudioBuffer (on-device mode). */
  audioBuffer?: AudioBuffer | null;
  /** Real audio URL (backend /api/projects/{id}/audio.wav or ObjectURL). */
  audioUrl?: string | null;
  /** Optional hint when no waveform has been loaded yet. */
  emptyHint?: string;
  /** Custom button label when paused. */
  playLabel?: string;
}

export const WaveformCanvas: React.FC<WaveformCanvasProps> = ({
  peaks,
  bpm,
  timeSigNum,
  timeSigDenom,
  totalBars,
  beat1OffsetSec = 0,
  highlightStartBar,
  highlightBars,
  loopHighlight = true,
  playheadSec,
  onSeekSec,
  showTransport = true,
  label,
  audioBuffer = null,
  audioUrl = null,
  emptyHint = "Load an audio file, link, or recording to inspect its real waveform.",
  playLabel,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [internalPlaying, setInternalPlaying] = useState(false);
  const [internalSec, setInternalSec] = useState(0);
  const [metronomeOn, setMetronomeOn] = useState(true);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 340, h: 112 });

  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const htmlAudioRef = useRef<HTMLAudioElement | null>(null);
  const playStartCtxTimeRef = useRef<number>(0);
  const playStartOffsetRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const lastBeatIndexRef = useRef<number>(-1);

  const safeBpm = Math.max(30, Math.min(300, bpm || 120));
  const safeNum = Math.max(1, timeSigNum || 4);
  const safeDenom = Math.max(1, timeSigDenom || 4);
  const beatDurSec = (60 / safeBpm) * (4 / safeDenom);
  const barDurSec = beatDurSec * safeNum;
  const safeTotalBars = Math.max(1, totalBars || 16);
  const durationSec = Math.max(
    barDurSec,
    audioBuffer?.duration || 0,
    peaks.duration_sec || safeTotalBars * barDurSec
  );
  const currentSec = playheadSec !== undefined ? playheadSec : internalSec;
  const hasRealAudio = Boolean(audioBuffer || audioUrl);

  const hasSlice =
    loopHighlight &&
    highlightStartBar !== undefined &&
    highlightBars !== undefined &&
    highlightBars > 0;
  const sliceStartSec = hasSlice
    ? Math.max(0, Math.min(durationSec - 0.1, beat1OffsetSec + highlightStartBar * barDurSec))
    : 0;
  const sliceEndSec = hasSlice
    ? Math.max(sliceStartSec + 0.1, Math.min(durationSec, sliceStartSec + highlightBars * barDurSec))
    : durationSec;

  const ensureAudioCtx = useCallback((): AudioContext | null => {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
        audioCtxRef.current = new Ctx();
      }
      if (audioCtxRef.current.state === "suspended") {
        audioCtxRef.current.resume().catch(() => {});
      }
      return audioCtxRef.current;
    } catch {
      return null;
    }
  }, []);

  const stopAudioNodes = useCallback(() => {
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.stop();
        sourceNodeRef.current.disconnect();
      } catch {
        // Ignore already-stopped source errors.
      }
      sourceNodeRef.current = null;
    }
    if (htmlAudioRef.current) {
      htmlAudioRef.current.pause();
    }
  }, []);

  const startAudioAt = useCallback(
    (offsetSec: number) => {
      stopAudioNodes();
      const clampedStart = hasSlice
        ? Math.max(sliceStartSec, Math.min(sliceEndSec - 0.05, offsetSec))
        : Math.max(0, Math.min(durationSec - 0.05, offsetSec));

      if (audioBuffer) {
        const ctx = ensureAudioCtx();
        if (!ctx) return;
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        const gain = gainNodeRef.current ?? ctx.createGain();
        gain.gain.value = 0.92;
        gainNodeRef.current = gain;
        gain.connect(ctx.destination);
        src.connect(gain);

        const maxBufEnd = audioBuffer.duration;
        const loopA = Math.max(0, Math.min(maxBufEnd - 0.05, sliceStartSec));
        const loopB = Math.max(loopA + 0.05, Math.min(maxBufEnd, sliceEndSec));
        src.loop = true;
        src.loopStart = hasSlice ? loopA : 0;
        src.loopEnd = hasSlice ? loopB : maxBufEnd;

        const safeOffset = Math.max(src.loopStart, Math.min(src.loopEnd - 0.02, clampedStart));
        src.start(0, safeOffset);
        sourceNodeRef.current = src;
        playStartCtxTimeRef.current = ctx.currentTime;
        playStartOffsetRef.current = safeOffset;
        return;
      }

      if (audioUrl) {
        let el = htmlAudioRef.current;
        if (!el || el.dataset.src !== audioUrl) {
          el = new Audio(audioUrl);
          el.preload = "auto";
          el.dataset.src = audioUrl;
          htmlAudioRef.current = el;
        }
        el.loop = !hasSlice;
        try {
          el.currentTime = clampedStart;
        } catch {
          // Wait until metadata is ready if seek fails before load.
        }
        el.play().catch(() => {});
        playStartOffsetRef.current = clampedStart;
      }
    },
    [audioBuffer, audioUrl, durationSec, ensureAudioCtx, hasSlice, sliceEndSec, sliceStartSec, stopAudioNodes]
  );

  // Stop playback cleanly if underlying audio source changes.
  useEffect(() => {
    stopAudioNodes();
    setInternalPlaying(false);
    setInternalSec(hasSlice ? sliceStartSec : 0);
    lastBeatIndexRef.current = -1;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioBuffer, audioUrl]);

  // Observe container resize so canvas stays sharp in phone & wide modes.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        setSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const playClick = useCallback(
    (isDownbeat: boolean) => {
      try {
        const ctx = ensureAudioCtx();
        if (!ctx) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(isDownbeat ? 1320 : 880, ctx.currentTime);
        gain.gain.setValueAtTime(isDownbeat ? 0.2 : 0.1, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.055);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.06);
      } catch {
        // Ignore WebAudio restriction errors in headless/muted environments.
      }
    },
    [ensureAudioCtx]
  );

  // Cleanup audio on unmount.
  useEffect(() => {
    return () => {
      stopAudioNodes();
      if (htmlAudioRef.current) {
        htmlAudioRef.current.src = "";
        htmlAudioRef.current = null;
      }
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        audioCtxRef.current.close().catch(() => {});
      }
    };
  }, [stopAudioNodes]);

  // Playhead & metronome click loop synced to real audio clock when playing.
  useEffect(() => {
    if (!internalPlaying) {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastBeatIndexRef.current = -1;
      return;
    }

    lastFrameRef.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastFrameRef.current) / 1000);
      lastFrameRef.current = now;

      let nextSec = internalSec;
      if (audioBuffer && audioCtxRef.current && sourceNodeRef.current) {
        const loopStart = sourceNodeRef.current.loopStart;
        const loopEnd = sourceNodeRef.current.loopEnd || audioBuffer.duration;
        const loopLen = Math.max(0.05, loopEnd - loopStart);
        const elapsed = Math.max(0, audioCtxRef.current.currentTime - playStartCtxTimeRef.current);
        nextSec = loopStart + ((playStartOffsetRef.current - loopStart + elapsed) % loopLen);
        setInternalSec(nextSec);
      } else if (audioUrl && htmlAudioRef.current) {
        const el = htmlAudioRef.current;
        nextSec = el.currentTime || 0;
        if (hasSlice && (nextSec < sliceStartSec - 0.05 || nextSec >= sliceEndSec)) {
          el.currentTime = sliceStartSec;
          nextSec = sliceStartSec;
          lastBeatIndexRef.current = -1;
        }
        setInternalSec(nextSec);
      } else {
        setInternalSec((prev) => {
          let next = prev + dt;
          if (hasSlice) {
            if (next < sliceStartSec || next >= sliceEndSec) {
              next = sliceStartSec;
              lastBeatIndexRef.current = -1;
            }
          } else if (next >= durationSec) {
            next = 0;
            lastBeatIndexRef.current = -1;
          }
          nextSec = next;
          return next;
        });
      }

      const rel = nextSec - beat1OffsetSec;
      if (rel >= 0) {
        const beatIdx = Math.floor(rel / beatDurSec);
        if (beatIdx !== lastBeatIndexRef.current) {
          lastBeatIndexRef.current = beatIdx;
          if (metronomeOn) {
            playClick(beatIdx % safeNum === 0);
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    audioBuffer,
    audioUrl,
    beat1OffsetSec,
    beatDurSec,
    durationSec,
    hasSlice,
    internalPlaying,
    metronomeOn,
    playClick,
    safeNum,
    sliceEndSec,
    sliceStartSec,
  ]);

  // If slice bounds move while playing real audio, re-lock loop points smoothly.
  useEffect(() => {
    if (internalPlaying && hasRealAudio) {
      startAudioAt(hasSlice ? sliceStartSec : internalSec);
      if (hasSlice) setInternalSec(sliceStartSec);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sliceStartSec, sliceEndSec]);

  const togglePlay = () => {
    if (internalPlaying) {
      stopAudioNodes();
      setInternalPlaying(false);
      return;
    }
    const startAt = hasSlice
      ? internalSec >= sliceStartSec && internalSec < sliceEndSec - 0.05
        ? internalSec
        : sliceStartSec
      : internalSec >= durationSec - 0.05
        ? 0
        : internalSec;
    setInternalSec(startAt);
    lastBeatIndexRef.current = -1;
    if (hasRealAudio) {
      startAudioAt(startAt);
    } else {
      ensureAudioCtx();
    }
    setInternalPlaying(true);
  };

  // Draw waveform, gridlines, section slice highlight, and playhead.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.floor(size.w * dpr));
    canvas.height = Math.max(1, Math.floor(size.h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const w = size.w;
    const h = size.h;
    const midY = h / 2;

    // Background
    ctx.fillStyle = "#09131a";
    ctx.fillRect(0, 0, w, h);

    // Highlight active section slice
    if (highlightStartBar !== undefined && highlightBars !== undefined && highlightBars > 0) {
      const startSec = beat1OffsetSec + highlightStartBar * barDurSec;
      const endSec = startSec + highlightBars * barDurSec;
      const x0 = Math.max(0, (startSec / durationSec) * w);
      const x1 = Math.min(w, (endSec / durationSec) * w);
      ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
      ctx.strokeStyle = "rgba(245, 158, 11, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0, h);
      ctx.moveTo(x1, 0);
      ctx.lineTo(x1, h);
      ctx.stroke();
    }

    // Center hairline
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Real waveform peaks
    const mins = peaks.mins ?? [];
    const maxs = peaks.maxs ?? [];
    const count = Math.min(mins.length, maxs.length);
    if (count > 0) {
      const barW = w / count;
      ctx.fillStyle = "rgba(56, 189, 248, 0.78)";
      for (let i = 0; i < count; i++) {
        const x = i * barW;
        const yTop = midY - Math.max(0.015, Math.abs(maxs[i])) * (midY - 10);
        const yBot = midY + Math.max(0.015, Math.abs(mins[i])) * (midY - 10);
        ctx.fillRect(x, yTop, Math.max(1, barW * 0.85), Math.max(1.5, yBot - yTop));
      }
    } else {
      ctx.fillStyle = "rgba(148, 163, 184, 0.7)";
      ctx.font = "11px 'Inter', system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(emptyHint, w / 2, midY + 4);
      ctx.textAlign = "start";
    }

    // Beat & bar gridlines (only when peaks exist or audio present)
    if (count > 0 || hasRealAudio) {
      const labelEvery = safeTotalBars > 48 ? 8 : safeTotalBars > 24 ? 4 : safeTotalBars > 12 ? 2 : 1;
      ctx.font = "10px 'JetBrains Mono', ui-monospace, monospace";
      for (let bar = 0; bar <= safeTotalBars; bar++) {
        const barSec = beat1OffsetSec + bar * barDurSec;
        const x = (barSec / durationSec) * w;
        if (x < -1 || x > w + 1) continue;

        ctx.strokeStyle = "rgba(255, 255, 255, 0.24)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();

        if (bar < safeTotalBars && bar % labelEvery === 0) {
          ctx.fillStyle = "rgba(241, 245, 249, 0.78)";
          ctx.fillText(String(bar + 1), x + 3, 11);
        }

        if ((barDurSec / durationSec) * w > 28) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
          for (let b = 1; b < safeNum; b++) {
            const bx = ((barSec + b * beatDurSec) / durationSec) * w;
            ctx.beginPath();
            ctx.moveTo(bx, h * 0.22);
            ctx.lineTo(bx, h * 0.78);
            ctx.stroke();
          }
        }
      }

      // Playhead cursor
      const px = Math.max(0, Math.min(w, (currentSec / durationSec) * w));
      ctx.strokeStyle = "#22c55e";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
    }
  }, [
    barDurSec,
    beat1OffsetSec,
    beatDurSec,
    currentSec,
    durationSec,
    emptyHint,
    hasRealAudio,
    highlightBars,
    highlightStartBar,
    peaks,
    safeNum,
    safeTotalBars,
    size,
  ]);

  const handlePointerSeek = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const sec = frac * durationSec;
    setInternalSec(sec);
    onSeekSec?.(sec);
    lastBeatIndexRef.current = -1;
    if (internalPlaying && hasRealAudio) {
      startAudioAt(sec);
    }
  };

  const curBar = Math.min(
    safeTotalBars,
    Math.max(1, Math.floor(Math.max(0, currentSec - beat1OffsetSec) / barDurSec) + 1)
  );
  const curBeat =
    (Math.floor(Math.max(0, currentSec - beat1OffsetSec) / beatDurSec) % safeNum) + 1;
  const resolvedPlayLabel =
    playLabel ?? (hasRealAudio ? (hasSlice ? "Play Slice" : "Play Song") : "Play Click");

  return (
    <div className="wz-waveform-box">
      <div
        ref={wrapRef}
        className="wz-waveform-canvas-wrap"
        onPointerDown={handlePointerSeek}
        role="img"
        aria-label="Waveform timeline with beat and bar grid"
      >
        <canvas ref={canvasRef} className="wz-waveform-canvas" />
      </div>

      {showTransport && (
        <div className="wz-row" style={{ justifyContent: "space-between" }}>
          <div className="wz-row-nowrap">
            <button
              type="button"
              className={`wz-btn wz-btn-sm ${internalPlaying ? "wz-btn-emerald" : ""}`}
              onClick={togglePlay}
            >
              {internalPlaying ? <Pause size={14} /> : <Play size={14} />}
              {internalPlaying ? "Stop" : resolvedPlayLabel}
            </button>
            <button
              type="button"
              className={`wz-btn wz-btn-sm ${metronomeOn ? "wz-btn-active" : ""}`}
              onClick={() => setMetronomeOn((m) => !m)}
              title="Toggle audible WebAudio metronome click synced to BPM & meter"
            >
              {metronomeOn ? <Volume2 size={14} /> : <VolumeX size={14} />}
              Click
            </button>
          </div>
          <span className="wz-badge wz-badge-cyan">
            {label ? `${label} · ` : ""}
            Bar {curBar}:{curBeat} · {currentSec.toFixed(1)}s
          </span>
        </div>
      )}
    </div>
  );
};
