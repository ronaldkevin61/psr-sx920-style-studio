/**
 * Phase 2 — 7–10+ Stem Separation (Vocals Removed) & Synchronized Stem Mixer.
 * Plays real HTMLAudioElement WAV stems in Backend Mode, or previews synthesized
 * drum/melodic stems in Static Mobile Mode!
 */

import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, Pause, Play, Sparkles, Volume2, VolumeX } from "lucide-react";
import { buildApiUrl } from "../../api/client";
import { ArrangerEngine } from "../../engine/arrangerClock";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import {
  ALL_STEM_NAMES,
  STEM_DISPLAY_META,
  buildSectionPreviewStyle,
  buildSimulatedStems,
  type Phase2State,
  type WizardProject,
} from "./wizardTypes";

export interface Phase2StemsProps {
  project: WizardProject;
  apiBaseUrl: string;
  backendConnected: boolean;
  busy: boolean;
  onRunSeparation: (mode: "fast" | "demucs", indianMode: boolean) => void;
  onUpdatePhase2: (patch: Partial<Phase2State>) => void;
  onApprove: () => void;
}

interface StemMixState {
  muted: boolean;
  solo: boolean;
  volume: number;
}

export const Phase2Stems: React.FC<Phase2StemsProps> = ({
  project,
  apiBaseUrl,
  backendConnected,
  busy,
  onRunSeparation,
  onUpdatePhase2,
  onApprove,
}) => {
  const p2 = project.phase2;
  const [mix, setMix] = useState<Record<string, StemMixState>>(() =>
    Object.fromEntries(
      ALL_STEM_NAMES.map((name) => [
        name,
        { muted: name === "vocals", solo: false, volume: name === "vocals" ? 0.3 : 0.85 },
      ])
    )
  );
  const [playing, setPlaying] = useState(false);
  const audioElsRef = useRef<Record<string, HTMLAudioElement>>({});
  const previewEngineRef = useRef<ArrangerEngine | null>(null);

  const stemsMap =
    Object.keys(p2.stems ?? {}).length > 0
      ? p2.stems
      : buildSimulatedStems(project.phase4.section_notes, p2.indian_percussion_mode);

  const hasRealAudioStems =
    backendConnected &&
    ALL_STEM_NAMES.some((n) => Boolean(stemsMap[n]?.url));

  const anySolo = ALL_STEM_NAMES.some((n) => mix[n]?.solo);

  // Sync HTMLAudioElement volumes whenever Mute/Solo/Volume changes.
  useEffect(() => {
    for (const name of ALL_STEM_NAMES) {
      const el = audioElsRef.current[name];
      if (!el) continue;
      const st = mix[name];
      const audible = st ? (anySolo ? st.solo : !st.muted) : false;
      el.muted = !audible;
      el.volume = Math.max(0, Math.min(1, st?.volume ?? 0.8));
    }
  }, [anySolo, mix]);

  // Cleanup audio on unmount.
  useEffect(() => {
    return () => {
      Object.values(audioElsRef.current).forEach((el) => {
        el.pause();
        el.src = "";
      });
      previewEngineRef.current?.stop();
    };
  }, []);

  const togglePlayStems = () => {
    if (playing) {
      Object.values(audioElsRef.current).forEach((el) => el.pause());
      previewEngineRef.current?.stop();
      setPlaying(false);
      return;
    }

    if (hasRealAudioStems) {
      // Real synchronized HTMLAudioElement stem playback.
      for (const name of ALL_STEM_NAMES) {
        const meta = stemsMap[name];
        if (!meta?.url) continue;
        let el = audioElsRef.current[name];
        const fullUrl = buildApiUrl(meta.url, apiBaseUrl);
        if (!el || el.dataset.src !== fullUrl) {
          el = new Audio(fullUrl);
          el.loop = true;
          el.dataset.src = fullUrl;
          audioElsRef.current[name] = el;
        }
        el.currentTime = 0;
        const st = mix[name];
        el.muted = !(st ? (anySolo ? st.solo : !st.muted) : false);
        el.volume = Math.max(0, Math.min(1, st?.volume ?? 0.8));
        el.play().catch(() => {});
      }
      setPlaying(true);
      return;
    }

    // Static Mobile Mode preview: play synthesized Main A groove reflecting drum/melodic mix!
    spessaAudioEngine.unlockAudio();
    const style = buildSectionPreviewStyle(project, "Main A");
    const eng = previewEngineRef.current ?? new ArrangerEngine();
    previewEngineRef.current = eng;
    eng.addSink(spessaAudioEngine);
    eng.loadStyle(style);
    eng.selectSection("Main A");
    eng.setChannelMix(8, {
      muted: anySolo ? !(mix.kick?.solo || mix.snare?.solo || mix.hihat?.solo) : Boolean(mix.kick?.muted && mix.snare?.muted && mix.hihat?.muted),
      volume: Math.round(((mix.kick?.volume ?? 0.85) + (mix.snare?.volume ?? 0.85)) * 60),
    });
    eng.setChannelMix(9, {
      muted: anySolo ? !(mix.toms?.solo || mix.cymbals_perc?.solo) : Boolean(mix.toms?.muted && mix.cymbals_perc?.muted),
      volume: Math.round((mix.cymbals_perc?.volume ?? 0.85) * 115),
    });
    eng.setChannelMix(10, {
      muted: anySolo ? !mix.bass?.solo : Boolean(mix.bass?.muted),
      volume: Math.round((mix.bass?.volume ?? 0.85) * 115),
    });
    eng.setChannelMix(11, {
      muted: anySolo ? !mix.guitar?.solo : Boolean(mix.guitar?.muted),
      volume: Math.round((mix.guitar?.volume ?? 0.85) * 110),
    });
    eng.setChannelMix(12, {
      muted: anySolo ? !mix.piano?.solo : Boolean(mix.piano?.muted),
      volume: Math.round((mix.piano?.volume ?? 0.85) * 110),
    });
    eng.setChannelMix(13, {
      muted: anySolo ? !mix.other?.solo : Boolean(mix.other?.muted),
      volume: Math.round((mix.other?.volume ?? 0.85) * 100),
    });
    eng.start();
    setPlaying(true);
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

  return (
    <>
      {/* Separation Engine Controls */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">2. Stem Separation Engine</h3>
          <span className={`wz-badge ${p2.vocals_removed ? "wz-badge-emerald" : "wz-badge-amber"}`}>
            {p2.vocals_removed ? "Vocals Excluded" : "Pending"}
          </span>
        </div>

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
            Fast Preview
          </button>
        </div>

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

        <div className="wz-grid-2">
          <button
            type="button"
            className="wz-btn wz-btn-amber"
            disabled={busy || (project.source_type === "audio" && !backendConnected)}
            onClick={() => onRunSeparation(p2.mode, p2.indian_percussion_mode)}
          >
            <Sparkles size={14} /> {hasRealAudioStems ? "Re-Separate Stems" : "Run Separation"}
          </button>

          <button
            type="button"
            className={`wz-btn ${playing ? "wz-btn-emerald" : ""}`}
            onClick={togglePlayStems}
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
            {playing ? "Stop Mixer" : hasRealAudioStems ? "Play Stems" : "Preview Stems"}
          </button>
        </div>
      </section>

      {/* 10-Track Stem Mixer */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">10-Track Stem Mixer</h3>
          <span className="wz-badge">
            {hasRealAudioStems ? "WAV Stems Live" : "Simulated Synth Preview"}
          </span>
        </div>

        <div className="wz-stem-list">
          {ALL_STEM_NAMES.map((name) => {
            const meta = STEM_DISPLAY_META[name];
            const stem = stemsMap[name];
            const st = mix[name] ?? { muted: name === "vocals", solo: false, volume: 0.85 };
            const isEffectivelyMuted = anySolo ? !st.solo : st.muted;
            const rmsLabel = stem ? `${stem.rms_db.toFixed(1)} dB` : "-∞ dB";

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

      <button
        id="wizard-approve-2"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} /> Approve Phase 2 → Map Sections
      </button>
    </>
  );
};
