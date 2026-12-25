/**
 * Phase 2 — Real 10-Track Stem Separation (Vocals Cancelled) & Sample-Accurate Stem Mixer.
 * - On-device mode: WebAudio AudioBufferSourceNode + GainNode + AnalyserNode per stem (sample-synced + live RMS dB meters!).
 * - Backend mode: Synchronized HTMLAudioElement WAV streams from Demucs htdemucs_6s.
 * ZERO fake/simulated drum loops!
 */

import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Pause, Play, Sparkles, Volume2, VolumeX } from "lucide-react";
import { buildApiUrl } from "../../api/client";
import {
  ALL_STEM_NAMES,
  STEM_DISPLAY_META,
  type Phase2State,
  type WizardProject,
} from "./wizardTypes";

export interface Phase2StemsProps {
  project: WizardProject;
  apiBaseUrl: string;
  backendConnected: boolean;
  busy: boolean;
  stemBuffers?: Record<string, AudioBuffer>;
  stemBlobUrls?: Record<string, string>;
  onRunSeparation: (mode: "fast" | "demucs", indianMode: boolean) => void;
  onUpdatePhase2: (patch: Partial<Phase2State>) => void;
  onApprove: () => void;
}

interface StemMixState {
  muted: boolean;
  solo: boolean;
  volume: number;
}

function dbToPercent(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

export const Phase2Stems: React.FC<Phase2StemsProps> = ({
  project,
  apiBaseUrl,
  backendConnected,
  busy,
  stemBuffers = {},
  stemBlobUrls = {},
  onRunSeparation,
  onUpdatePhase2,
  onApprove,
}) => {
  const p2 = project.phase2;
  const [mix, setMix] = useState<Record<string, StemMixState>>(() =>
    Object.fromEntries(
      ALL_STEM_NAMES.map((name) => [
        name,
        { muted: name === "vocals", solo: false, volume: name === "vocals" ? 0.45 : 0.85 },
      ])
    )
  );
  const [playing, setPlaying] = useState(false);
  const [liveDb, setLiveDb] = useState<Record<string, number>>({});

  // WebAudio graph for sample-accurate multi-stem playback (on-device mode).
  const audioCtxRef = useRef<AudioContext | null>(null);
  const nodesRef = useRef<
    Record<string, { src: AudioBufferSourceNode; gain: GainNode; analyser: AnalyserNode }>
  >({});
  const meterRafRef = useRef<number | null>(null);
  const meterBufRef = useRef<Float32Array<ArrayBuffer>>(
    new Float32Array(new ArrayBuffer(512 * 4))
  );

  // HTMLAudioElement pool for backend WAV streams.
  const audioElsRef = useRef<Record<string, HTMLAudioElement>>({});

  const stemsMap = p2.stems ?? {};
  const isAudioProject =
    project.source_type === "audio" ||
    project.source_type === "youtube" ||
    project.source_type === "url" ||
    project.source_type === "mic";

  const hasWebAudioStems = ALL_STEM_NAMES.some((n) => Boolean(stemBuffers[n]));
  const hasBackendAudioStems =
    !hasWebAudioStems &&
    ALL_STEM_NAMES.some((n) => Boolean(stemsMap[n]?.url || stemBlobUrls[n]));
  const hasRealAudioStems = hasWebAudioStems || hasBackendAudioStems;
  const anySolo = ALL_STEM_NAMES.some((n) => mix[n]?.solo);

  // Sync Mute/Solo/Volume to active WebAudio GainNodes & HTMLAudioElements in real time.
  useEffect(() => {
    for (const name of ALL_STEM_NAMES) {
      const st = mix[name];
      const audible = st ? (anySolo ? st.solo : !st.muted) : false;
      const targetVol = audible ? Math.max(0, Math.min(1, st?.volume ?? 0.85)) : 0;

      const node = nodesRef.current[name];
      if (node && audioCtxRef.current) {
        node.gain.gain.setTargetAtTime(targetVol, audioCtxRef.current.currentTime, 0.015);
      }

      const el = audioElsRef.current[name];
      if (el) {
        el.muted = !audible;
        el.volume = Math.max(0, Math.min(1, st?.volume ?? 0.85));
      }
    }
  }, [anySolo, mix]);

  const stopAll = () => {
    if (meterRafRef.current != null) {
      cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = null;
    }
    for (const { src, gain, analyser } of Object.values(nodesRef.current)) {
      try {
        src.stop();
        src.disconnect();
        gain.disconnect();
        analyser.disconnect();
      } catch {
        // Ignore already-stopped source errors.
      }
    }
    nodesRef.current = {};
    Object.values(audioElsRef.current).forEach((el) => {
      el.pause();
    });
    setPlaying(false);
    setLiveDb({});
  };

  // Stop cleanly on unmount or when underlying stem buffers change.
  useEffect(() => {
    return () => {
      stopAll();
      Object.values(audioElsRef.current).forEach((el) => {
        el.src = "";
      });
      audioElsRef.current = {};
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        audioCtxRef.current.close().catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (playing) stopAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stemBuffers]);

  const startLiveMeters = () => {
    const step = () => {
      const next: Record<string, number> = {};
      const buf = meterBufRef.current;
      for (const [name, { analyser }] of Object.entries(nodesRef.current)) {
        analyser.getFloatTimeDomainData(buf);
        let sumSq = 0;
        for (let i = 0; i < buf.length; i++) {
          sumSq += buf[i] * buf[i];
        }
        const rms = Math.sqrt(sumSq / buf.length);
        next[name] = rms > 1e-5 ? Math.max(-60, Math.min(0, 20 * Math.log10(rms))) : -60;
      }
      setLiveDb(next);
      meterRafRef.current = requestAnimationFrame(step);
    };
    meterRafRef.current = requestAnimationFrame(step);
  };

  const togglePlayStems = () => {
    if (playing) {
      stopAll();
      return;
    }

    if (hasWebAudioStems) {
      try {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
          audioCtxRef.current = new Ctx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === "suspended") {
          ctx.resume().catch(() => {});
        }
        const startAt = ctx.currentTime + 0.04;
        const created: Record<
          string,
          { src: AudioBufferSourceNode; gain: GainNode; analyser: AnalyserNode }
        > = {};

        for (const name of ALL_STEM_NAMES) {
          const buf = stemBuffers[name];
          if (!buf) continue;
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.loop = true;

          const gain = ctx.createGain();
          const st = mix[name];
          const audible = st ? (anySolo ? st.solo : !st.muted) : false;
          gain.gain.value = audible ? Math.max(0, Math.min(1, st?.volume ?? 0.85)) : 0;

          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;

          src.connect(gain);
          gain.connect(analyser);
          analyser.connect(ctx.destination);
          src.start(startAt);
          created[name] = { src, gain, analyser };
        }

        nodesRef.current = created;
        setPlaying(true);
        startLiveMeters();
      } catch {
        stopAll();
      }
      return;
    }

    if (hasBackendAudioStems) {
      for (const name of ALL_STEM_NAMES) {
        const blobUrl = stemBlobUrls[name];
        const meta = stemsMap[name];
        const fullUrl = blobUrl || (meta?.url ? buildApiUrl(meta.url, apiBaseUrl) : "");
        if (!fullUrl) continue;
        let el = audioElsRef.current[name];
        if (!el || el.dataset.src !== fullUrl) {
          el = new Audio(fullUrl);
          el.loop = true;
          el.dataset.src = fullUrl;
          audioElsRef.current[name] = el;
        }
        el.currentTime = 0;
        const st = mix[name];
        const audible = st ? (anySolo ? st.solo : !st.muted) : false;
        el.muted = !audible;
        el.volume = Math.max(0, Math.min(1, st?.volume ?? 0.85));
        el.play().catch(() => {});
      }
      setPlaying(true);
    }
  };

  const toggleMute = (name: string) => {
    setMix((prev) => ({
      ...prev,
      [name]: { ...prev[name], muted: !prev[name].muted },
    }));
  };

  const toggleSolo = (name: string) => {
    setMix((prev) => ({
      ...prev,
      [name]: { ...prev[name], solo: !prev[name].solo },
    }));
  };

  const setVol = (name: string, vol: number) => {
    setMix((prev) => ({
      ...prev,
      [name]: { ...prev[name], volume: vol },
    }));
  };

  const engineBadge = hasWebAudioStems
    ? `On-Device · ${p2.engine_used || "10-Stem DSP"}`
    : hasBackendAudioStems
      ? `Backend · ${p2.engine_used || "Demucs 6-Stem"}`
      : isAudioProject
        ? "Ready to Separate"
        : "MIDI / STY Discrete Tracks";

  return (
    <>
      {/* Separation Engine Controls */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">2. Real 10-Stem Separation</h3>
          <span
            className={`wz-badge ${
              hasRealAudioStems && p2.vocals_removed ? "wz-badge-emerald" : "wz-badge-amber"
            }`}
          >
            {hasRealAudioStems && p2.vocals_removed ? "Vocals Cancelled" : engineBadge}
          </span>
        </div>

        {backendConnected ? (
          <div className="wz-grid-2">
            <button
              type="button"
              className={`wz-btn ${p2.mode === "demucs" ? "wz-btn-active" : ""}`}
              onClick={() => onUpdatePhase2({ mode: "demucs" })}
            >
              Demucs htdemucs_6s
            </button>
            <button
              type="button"
              className={`wz-btn ${p2.mode === "fast" ? "wz-btn-active" : ""}`}
              onClick={() => onUpdatePhase2({ mode: "fast" })}
            >
              Fast Spectral DSP
            </button>
          </div>
        ) : (
          <div className="wz-engine-pill">
            <span>On-Device 10-Stem DSP · Mid/Side Vocal Cancel + Median HPSS</span>
          </div>
        )}

        <label className="wz-toggle-switch">
          <input
            type="checkbox"
            checked={p2.indian_percussion_mode}
            onChange={(e) => onUpdatePhase2({ indian_percussion_mode: e.target.checked })}
          />
          <span>
            <strong>Indian Percussion Mode</strong> (Tabla / Dholak / Mridangam → IndianKit 126/0/114)
          </span>
        </label>

        {isAudioProject ? (
          <div className="wz-grid-2">
            <button
              id="wizard-run-separation"
              type="button"
              className="wz-btn wz-btn-amber"
              disabled={busy}
              onClick={() => onRunSeparation(backendConnected ? p2.mode : "fast", p2.indian_percussion_mode)}
            >
              <Sparkles size={14} /> {hasRealAudioStems ? "Re-Separate Stems" : "Separate Stems"}
            </button>

            <button
              id="wizard-play-stems"
              type="button"
              className={`wz-btn ${playing ? "wz-btn-emerald" : ""}`}
              disabled={!hasRealAudioStems}
              onClick={togglePlayStems}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
              {playing ? "Stop Mixer" : "Play 10 Stems"}
            </button>
          </div>
        ) : (
          <div className="wz-banner">
            <span className="wz-banner-body">
              Imported <code>.{project.source_type}</code> file already contains discrete MIDI tracks across Ch 9–16 (no audio waveform to separate). Toggle Indian Percussion Mode if desired, then proceed to Section Mapping.
            </span>
          </div>
        )}
      </section>

      {/* 10-Track Real Stem Mixer */}
      {isAudioProject && (
        <section className="wz-panel">
          <div className="wz-panel-header">
            <h3 className="wz-panel-title">10-Track Stem Mixer</h3>
            <span className={`wz-badge ${hasRealAudioStems ? "wz-badge-emerald" : "wz-badge-amber"}`}>
              {hasRealAudioStems ? engineBadge : "Click Separate Stems"}
            </span>
          </div>

          <div className="wz-stem-list">
            {ALL_STEM_NAMES.map((name) => {
              const meta = STEM_DISPLAY_META[name];
              const stem = stemsMap[name];
              const st = mix[name] ?? { muted: name === "vocals", solo: false, volume: 0.85 };
              const isEffectivelyMuted = anySolo ? !st.solo : st.muted;
              const displayDb =
                playing && name in liveDb
                  ? liveDb[name]
                  : stem
                    ? stem.rms_db
                    : -60;
              const rmsLabel = stem || (playing && name in liveDb) ? `${displayDb.toFixed(1)} dB` : "—";
              const meterPct = dbToPercent(displayDb);
              const downloadUrl = stemBlobUrls[name] || (stem?.url ? buildApiUrl(stem.url, apiBaseUrl) : "");

              return (
                <div
                  key={name}
                  className={`wz-stem-row ${isEffectivelyMuted ? "wz-stem-muted" : ""}`}
                >
                  <div className="wz-stem-info">
                    <span className="wz-stem-dot" style={{ background: meta.color }} />
                    <span className="wz-stem-name">{meta.label}</span>
                    <span className="wz-badge">{meta.chHint}</span>
                    <span className={`wz-badge ${name === "vocals" ? "wz-badge-rose" : "wz-badge-cyan"}`}>
                      {rmsLabel}
                    </span>
                  </div>

                  <div className="wz-stem-controls">
                    <button
                      type="button"
                      className={`wz-btn wz-btn-xs ${st.muted ? "wz-btn-rose" : ""}`}
                      onClick={() => toggleMute(name)}
                      aria-label={`Mute ${meta.label}`}
                    >
                      {st.muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                      M
                    </button>
                    <button
                      type="button"
                      className={`wz-btn wz-btn-xs ${st.solo ? "wz-btn-amber" : ""}`}
                      onClick={() => toggleSolo(name)}
                      aria-label={`Solo ${meta.label}`}
                    >
                      S
                    </button>
                    {downloadUrl && (
                      <a
                        className="wz-btn wz-btn-xs"
                        href={downloadUrl}
                        download={`${name}.wav`}
                        title={`Download ${meta.label} WAV`}
                        aria-label={`Download ${meta.label} WAV`}
                      >
                        <Download size={12} />
                      </a>
                    )}
                  </div>

                  <div className="wz-stem-slider-row">
                    <input
                      type="range"
                      className="wz-range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={st.volume}
                      onChange={(e) => setVol(name, Number(e.target.value))}
                      aria-label={`${meta.label} volume`}
                    />
                    <div className="wz-meter-track" aria-hidden="true">
                      <div
                        className="wz-meter-fill"
                        style={{
                          width: `${isEffectivelyMuted ? 0 : meterPct}%`,
                          background: name === "vocals" ? "var(--accent-rose)" : meta.color,
                        }}
                      />
                    </div>
                    <span
                      style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: 10,
                        width: 34,
                        textAlign: "right",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {Math.round(st.volume * 100)}%
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <button
        id="wizard-approve-2"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy || (isAudioProject && !hasRealAudioStems)}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} />{" "}
        {isAudioProject && !hasRealAudioStems
          ? "Separate Stems to Continue"
          : "Approve Phase 2 → Map Sections"}
      </button>
    </>
  );
};
