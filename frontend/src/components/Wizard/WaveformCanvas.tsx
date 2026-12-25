/**
 * Crisp DPR-aware HTML5 Canvas waveform renderer with beat/bar gridlines,
 * optional highlighted section bar range, playhead cursor + seek-on-tap,
 * and an optional WebAudio metronome click track synced to BPM & meter.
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
  /** Optional controlled playhead (in seconds). */
  playheadSec?: number;
  onSeekSec?: (sec: number) => void;
  showTransport?: boolean;
  /** Optional label shown in top corner of waveform box. */
  label?: string;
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
  playheadSec,
  onSeekSec,
  showTransport = true,
  label,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [internalPlaying, setInternalPlaying] = useState(false);
  const [internalSec, setInternalSec] = useState(0);
  const [metronomeOn, setMetronomeOn] = useState(true);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 340, h: 112 });

  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const lastBeatIndexRef = useRef<number>(-1);

  const safeBpm = Math.max(30, Math.min(300, bpm || 120));
  const safeNum = Math.max(1, timeSigNum || 4);
  const safeDenom = Math.max(1, timeSigDenom || 4);
  const beatDurSec = (60 / safeBpm) * (4 / safeDenom);
  const barDurSec = beatDurSec * safeNum;
  const safeTotalBars = Math.max(1, totalBars || 16);
  const durationSec = Math.max(barDurSec, peaks.duration_sec || safeTotalBars * barDurSec);
  const currentSec = playheadSec !== undefined ? playheadSec : internalSec;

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

  const playClick = useCallback((isDownbeat: boolean) => {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtxRef.current) audioCtxRef.current = new Ctx();
      const ctx = audioCtxRef.current;
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(isDownbeat ? 1320 : 880, ctx.currentTime);
      gain.gain.setValueAtTime(isDownbeat ? 0.22 : 0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.055);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.06);
    } catch {
      // Ignore WebAudio restriction errors in headless/muted environments.
    }
  }, []);

  // Internal metronome preview loop.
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

      setInternalSec((prev) => {
        let next = prev + dt;
        // If highlight range is set, loop inside slice when playing.
        if (highlightStartBar !== undefined && highlightBars !== undefined) {
          const sliceStart = Math.max(0, beat1OffsetSec + highlightStartBar * barDurSec);
          const sliceEnd = Math.min(durationSec, sliceStart + highlightBars * barDurSec);
          if (next < sliceStart || next >= sliceEnd) {
            next = sliceStart;
            lastBeatIndexRef.current = -1;
          }
        } else if (next >= durationSec) {
          next = 0;
          lastBeatIndexRef.current = -1;
        }

        const rel = next - beat1OffsetSec;
        if (rel >= 0) {
          const beatIdx = Math.floor(rel / beatDurSec);
          if (beatIdx !== lastBeatIndexRef.current) {
            lastBeatIndexRef.current = beatIdx;
            if (metronomeOn) {
              playClick(beatIdx % safeNum === 0);
            }
          }
        }
        return next;
      });
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    };
  }, [
    barDurSec,
    beat1OffsetSec,
    beatDurSec,
    durationSec,
    highlightBars,
    highlightStartBar,
    internalPlaying,
    metronomeOn,
    playClick,
    safeNum,
  ]);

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
      ctx.strokeStyle = "rgba(245, 158, 11, 0.8)";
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

    // Waveform peaks
    const mins = peaks.mins ?? [];
    const maxs = peaks.maxs ?? [];
    const count = Math.min(mins.length, maxs.length);
    if (count > 0) {
      const barW = w / count;
      ctx.fillStyle = "rgba(56, 189, 248, 0.72)";
      for (let i = 0; i < count; i++) {
        const x = i * barW;
        const yTop = midY - Math.max(0.02, Math.abs(maxs[i])) * (midY - 10);
        const yBot = midY + Math.max(0.02, Math.abs(mins[i])) * (midY - 10);
        ctx.fillRect(x, yTop, Math.max(1, barW * 0.85), Math.max(1.5, yBot - yTop));
      }
    } else {
      // Subtle placeholder bars when audio has not been analyzed yet.
      const bars = 64;
      const bw = w / bars;
      ctx.fillStyle = "rgba(56, 189, 248, 0.25)";
      for (let i = 0; i < bars; i++) {
        const amp = 0.12 + 0.28 * Math.abs(Math.sin(i * 0.55));
        ctx.fillRect(i * bw + 1, midY - amp * midY, Math.max(1, bw - 2), amp * h);
      }
    }

    // Beat & bar gridlines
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
        ctx.fillStyle = "rgba(241, 245, 249, 0.72)";
        ctx.fillText(String(bar + 1), x + 3, 11);
      }

      // Subtle beat ticks inside bar when zoomed enough.
      if (barDurSec / durationSec * w > 28) {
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
  }, [
    barDurSec,
    beat1OffsetSec,
    beatDurSec,
    currentSec,
    durationSec,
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
  };

  const curBar = Math.min(
    safeTotalBars,
    Math.max(1, Math.floor(Math.max(0, currentSec - beat1OffsetSec) / barDurSec) + 1)
  );
  const curBeat =
    (Math.floor(Math.max(0, currentSec - beat1OffsetSec) / beatDurSec) % safeNum) + 1;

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
              onClick={() => setInternalPlaying((p) => !p)}
            >
              {internalPlaying ? <Pause size={14} /> : <Play size={14} />}
              {internalPlaying ? "Stop Grid" : "Play Click"}
            </button>
            <button
              type="button"
              className={`wz-btn wz-btn-sm ${metronomeOn ? "wz-btn-active" : ""}`}
              onClick={() => setMetronomeOn((m) => !m)}
              title="Toggle audible WebAudio metronome click"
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
