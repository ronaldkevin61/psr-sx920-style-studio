/**
 * Phase 3 — 16-Section Bar Mapping (SInt + 15 canonical Yamaha musical sections).
 * Never emits `"Break"` as a marker name — always uses `"Fill In BA"`.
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
  onAutoDetectSections: () => void;
  onUpdateSections: (sections: SectionMapping[]) => void;
  onReplaceSectionNotes: (sectionName: string, notesByChannel: Record<string, WizardNote[]>) => void;
  onApprove: () => void;
}

export const Phase3Sections: React.FC<Phase3SectionsProps> = ({
  project,
  backendConnected,
  busy,
  onAutoDetectSections,
  onUpdateSections,
  onReplaceSectionNotes,
  onApprove,
}) => {
  const [selectedName, setSelectedName] = useState<string>("Main A");
  const [dupSource, setDupSource] = useState<string>("Main A");
  const [auditioning, setAuditioning] = useState(false);
  const engineRef = useRef<ArrangerEngine | null>(null);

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
    project.phase1.total_bars || 16,
    ...sections.map((s) => s.start_bar + s.bars)
  );

  useEffect(() => {
    return () => {
      engineRef.current?.stop();
    };
  }, []);

  const updateActive = (patch: Partial<SectionMapping>) => {
    const next = sections.map((s) => (s.name === activeSec.name ? { ...s, ...patch } : s));
    onUpdateSections(next);
  };

  const toggleAudition = () => {
    if (auditioning) {
      engineRef.current?.stop();
      setAuditioning(false);
      return;
    }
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
            <Sparkles size={14} /> {backendConnected ? "Auto-Detect (AI)" : "Smart Slice"}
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

        {/* Waveform slice preview */}
        <WaveformCanvas
          peaks={project.phase1.waveform_peaks}
          bpm={project.phase1.bpm}
          timeSigNum={project.phase1.time_sig_num}
          timeSigDenom={project.phase1.time_sig_denom}
          totalBars={totalBars}
          beat1OffsetSec={project.phase1.beat1_offset_sec}
          highlightStartBar={activeSec.start_bar}
          highlightBars={activeSec.bars}
          label={sectionDisplayName(activeSec.name)}
        />
      </section>

      {/* Active Section Editor */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">{sectionDisplayName(activeSec.name)}</h3>
          <div className="wz-row-nowrap">
            <span className="wz-badge wz-badge-amber">{noteCount} notes</span>
            <button
              type="button"
              className={`wz-btn wz-btn-sm ${auditioning ? "wz-btn-emerald" : ""}`}
              onClick={toggleAudition}
            >
              {auditioning ? <Square size={12} /> : <Play size={12} />}
              {auditioning ? "Stop" : "Loop Slice"}
            </button>
          </div>
        </div>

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
                updateActive({ start_bar: Math.max(0, (Number(e.target.value) || 1) - 1) })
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
                  B{s.start_bar + 1}·{s.bars}b · {count}n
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
