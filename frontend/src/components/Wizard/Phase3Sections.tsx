/**
 * Phase 3 — 16-Section Bar Mapping (SInt + 15 canonical Yamaha musical sections).
 * Never emits `"Break"` as a marker name — always uses `"Fill In BA"`.
 * Clicking Loop Slice loops those EXACT bars of the user's REAL vocal-free instrumental mix!
 */

import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, Copy, Play, Sparkles, Square, Trash2 } from "lucide-react";
import { CANONICAL_MUSICAL_SECTIONS } from "../../engine/types";
import { ArrangerEngine } from "../../engine/arrangerClock";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { WaveformCanvas } from "./WaveformCanvas";
import {
  buildSectionPreviewStyle,
  sectionDisplayName,
  shortSectionLabel,
  type SectionMapping,
  type WizardNote,
  type WizardProject,
} from "./wizardTypes";

export interface Phase3SectionsProps {
  project: WizardProject;
  backendConnected: boolean;
  busy: boolean;
  vocalFreeBuffer?: AudioBuffer | null;
  vocalFreeUrl?: string | null;
  onAutoDetectSections: () => void;
  onUpdateSections: (sections: SectionMapping[]) => void;
  onReplaceSectionNotes: (sectionName: string, notesByChannel: Record<string, WizardNote[]>) => void;
  onApprove: () => void;
}

export const Phase3Sections: React.FC<Phase3SectionsProps> = ({
  project,
  backendConnected,
  busy,
  vocalFreeBuffer = null,
  vocalFreeUrl = null,
  onAutoDetectSections,
  onUpdateSections,
  onReplaceSectionNotes,
  onApprove,
}) => {
  const [selectedName, setSelectedName] = useState<string>("Main A");
  const [dupSource, setDupSource] = useState<string>("Main A");
  const [auditioning, setAuditioning] = useState(false);

  const engineRef = useRef<ArrangerEngine | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const srcNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const htmlAudioRef = useRef<HTMLAudioElement | null>(null);
  const sliceTimerRef = useRef<number | null>(null);

  const p1 = project.phase1;
  const sections = project.phase3.sections;
  const activeSec =
    sections.find((s) => s.name === selectedName) ??
    sections[0] ?? {
      name: "Main A",
      start_bar: 0,
      bars: 4,
      energy_label: "medium",
      confidence: 1,
    };

  const totalBars = Math.max(
    p1.total_bars || 16,
    ...sections.map((s) => s.start_bar + s.bars)
  );
  const beatDurSec = (60 / Math.max(30, p1.bpm || 120)) * (4 / Math.max(1, p1.time_sig_denom || 4));
  const barDurSec = beatDurSec * Math.max(1, p1.time_sig_num || 4);
  const sliceStartSec = Math.max(0, (p1.beat1_offset_sec || 0) + activeSec.start_bar * barDurSec);
  const sliceEndSec = sliceStartSec + Math.max(1, activeSec.bars) * barDurSec;
  const hasRealAudio = Boolean(vocalFreeBuffer || vocalFreeUrl);

  const stopAudition = () => {
    if (sliceTimerRef.current != null) {
      window.clearInterval(sliceTimerRef.current);
      sliceTimerRef.current = null;
    }
    if (srcNodeRef.current) {
      try {
        srcNodeRef.current.stop();
        srcNodeRef.current.disconnect();
      } catch {
        // Ignore already stopped errors.
      }
      srcNodeRef.current = null;
    }
    if (htmlAudioRef.current) {
      htmlAudioRef.current.pause();
    }
    engineRef.current?.stop();
    setAuditioning(false);
  };

  useEffect(() => {
    return () => {
      stopAudition();
      if (htmlAudioRef.current) {
        htmlAudioRef.current.src = "";
        htmlAudioRef.current = null;
      }
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        audioCtxRef.current.close().catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-lock loop slice cleanly if user selects another section or edits bar boundaries while playing.
  useEffect(() => {
    if (auditioning) {
      stopAudition();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSec.name, activeSec.start_bar, activeSec.bars]);

  const updateActive = (patch: Partial<SectionMapping>) => {
    const next = sections.map((s) => (s.name === activeSec.name ? { ...s, ...patch } : s));
    onUpdateSections(next);
  };

  const toggleAudition = () => {
    if (auditioning) {
      stopAudition();
      return;
    }

    if (vocalFreeBuffer) {
      try {
        const Ctx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
          audioCtxRef.current = new Ctx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        const maxDur = vocalFreeBuffer.duration;
        const loopA = Math.max(0, Math.min(maxDur - 0.1, sliceStartSec));
        const loopB = Math.max(loopA + 0.1, Math.min(maxDur, sliceEndSec));

        const src = ctx.createBufferSource();
        src.buffer = vocalFreeBuffer;
        src.loop = true;
        src.loopStart = loopA;
        src.loopEnd = loopB;
        src.connect(ctx.destination);
        src.start(0, loopA);
        srcNodeRef.current = src;
        setAuditioning(true);
      } catch {
        stopAudition();
      }
      return;
    }

    if (vocalFreeUrl) {
      let el = htmlAudioRef.current;
      if (!el || el.dataset.src !== vocalFreeUrl) {
        el = new Audio(vocalFreeUrl);
        el.preload = "auto";
        el.dataset.src = vocalFreeUrl;
        htmlAudioRef.current = el;
      }
      try {
        el.currentTime = sliceStartSec;
      } catch {
        // Ignore seek-before-metadata errors.
      }
      el.play().catch(() => {});
      sliceTimerRef.current = window.setInterval(() => {
        if (!htmlAudioRef.current) return;
        if (htmlAudioRef.current.currentTime >= sliceEndSec || htmlAudioRef.current.currentTime < sliceStartSec - 0.05) {
          htmlAudioRef.current.currentTime = sliceStartSec;
        }
      }, 60);
      setAuditioning(true);
      return;
    }

    // MIDI / STY imports have no audio track — play section notes directly.
    spessaAudioEngine.unlockAudio();
    const preview = buildSectionPreviewStyle(project, activeSec.name);
    const eng = engineRef.current ?? new ArrangerEngine();
    engineRef.current = eng;
    eng.addSink(spessaAudioEngine);
    eng.loadStyle(preview);
    eng.selectSection("Main A");
    eng.start();
    setAuditioning(true);
  };

  const handleDuplicate = () => {
    const srcNotes = project.phase4.section_notes[dupSource] ?? {};
    const cloned: Record<string, WizardNote[]> = {};
    for (const [ch, list] of Object.entries(srcNotes)) {
      cloned[ch] = list.map((n) => ({ ...n }));
    }
    onReplaceSectionNotes(activeSec.name, cloned);
  };

  const handleClear = () => {
    onReplaceSectionNotes(activeSec.name, {});
  };

  const noteCount = Object.values(project.phase4.section_notes[activeSec.name] ?? {}).reduce(
    (sum, arr) => sum + arr.length,
    0
  );

  return (
    <>
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">3. Map 15 Musical Sections (+ SInt)</h3>
          <button
            type="button"
            className="wz-btn wz-btn-sm wz-btn-amber"
            disabled={busy}
            onClick={onAutoDetectSections}
          >
            <Sparkles size={14} /> {backendConnected ? "Auto-Detect (AI)" : "Auto-Detect Sections"}
          </button>
        </div>

        {/* Section Pill Strip */}
        <div className="wz-scroll-x">
          {CANONICAL_MUSICAL_SECTIONS.map((secName) => {
            const isSelected = secName === activeSec.name;
            const isBreak = secName === "Fill In BA";
            return (
              <button
                key={secName}
                type="button"
                className={`wz-pill ${isSelected ? (isBreak ? "wz-pill-amber" : "wz-pill-active") : ""}`}
                onClick={() => setSelectedName(secName)}
                title={sectionDisplayName(secName)}
              >
                {shortSectionLabel(secName)}
              </button>
            );
          })}
        </div>

        {/* Waveform slice preview playing real vocal-free mix */}
        <WaveformCanvas
          peaks={p1.waveform_peaks}
          bpm={p1.bpm}
          timeSigNum={p1.time_sig_num}
          timeSigDenom={p1.time_sig_denom}
          totalBars={totalBars}
          beat1OffsetSec={p1.beat1_offset_sec}
          highlightStartBar={activeSec.start_bar}
          highlightBars={activeSec.bars}
          loopHighlight
          label={sectionDisplayName(activeSec.name)}
          audioBuffer={vocalFreeBuffer}
          audioUrl={vocalFreeUrl}
          playLabel={hasRealAudio ? "Loop Vocal-Free Slice" : "Play Click"}
        />
      </section>

      {/* Active Section Editor */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">{sectionDisplayName(activeSec.name)}</h3>
          <div className="wz-row-nowrap">
            <span className="wz-badge wz-badge-amber">
              B{activeSec.start_bar + 1}–{activeSec.start_bar + activeSec.bars}
              {noteCount > 0 ? ` · ${noteCount}n` : ""}
            </span>
            <button
              id="wizard-loop-slice"
              type="button"
              className={`wz-btn wz-btn-sm ${auditioning ? "wz-btn-emerald" : ""}`}
              onClick={toggleAudition}
            >
              {auditioning ? <Square size={12} /> : <Play size={12} />}
              {auditioning ? "Stop" : "Loop Slice"}
            </button>
          </div>
        </div>

        {hasRealAudio && (
          <span className="wz-input-hint">
            Looping exact bars {activeSec.start_bar + 1}–{activeSec.start_bar + activeSec.bars} (
            {sliceStartSec.toFixed(1)}s–{sliceEndSec.toFixed(1)}s) of your vocal-free instrumental mix.
          </span>
        )}

        <div className="wz-grid-2">
          <label className="wz-label">
            Start Bar (1-based)
            <input
              type="number"
              className="wz-input wz-input-mono"
              min={1}
              max={Math.max(1, totalBars)}
              value={activeSec.start_bar + 1}
              onChange={(e) =>
                updateActive({
                  start_bar: Math.max(
                    0,
                    Math.min(Math.max(0, totalBars - 1), (Number(e.target.value) || 1) - 1)
                  ),
                })
              }
            />
          </label>

          <label className="wz-label">
            Length (Bars: {activeSec.bars})
            <div className="wz-scroll-x" style={{ paddingBottom: 0 }}>
              {[1, 2, 4, 8].map((len) => (
                <button
                  key={len}
                  type="button"
                  className={`wz-btn wz-btn-sm ${activeSec.bars === len ? "wz-btn-active" : ""}`}
                  style={{ flex: 1, minWidth: 36 }}
                  onClick={() => updateActive({ bars: len })}
                >
                  {len}
                </button>
              ))}
            </div>
          </label>
        </div>

        <div className="wz-row-nowrap">
          <select
            className="wz-select"
            style={{ flex: 1 }}
            value={dupSource}
            onChange={(e) => setDupSource(e.target.value)}
          >
            {CANONICAL_MUSICAL_SECTIONS.map((s) => (
              <option key={s} value={s}>
                Copy notes from {sectionDisplayName(s)}
              </option>
            ))}
          </select>
          <button type="button" className="wz-btn wz-btn-sm" onClick={handleDuplicate}>
            <Copy size={13} /> Duplicate
          </button>
          <button type="button" className="wz-btn wz-btn-sm wz-btn-rose" onClick={handleClear}>
            <Trash2 size={13} />
          </button>
        </div>
      </section>

      {/* Summary Grid of All 15 Sections */}
      <section className="wz-panel">
        <h3 className="wz-panel-title">All 15 Sections Overview</h3>
        <div className="wz-section-list">
          {sections.map((s) => {
            const count = Object.values(project.phase4.section_notes[s.name] ?? {}).reduce(
              (acc, list) => acc + list.length,
              0
            );
            return (
              <button
                key={s.name}
                type="button"
                className={`wz-section-card ${s.name === activeSec.name ? "wz-section-card-active" : ""}`}
                onClick={() => setSelectedName(s.name)}
              >
                <span style={{ fontWeight: 600 }}>{sectionDisplayName(s.name)}</span>
                <span className="wz-badge">
                  B{s.start_bar + 1}·{s.bars}b{count > 0 ? ` · ${count}n` : ""}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <button
        id="wizard-approve-3"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} /> Approve Phase 3 → Transcribe MIDI
      </button>
    </>
  );
};
