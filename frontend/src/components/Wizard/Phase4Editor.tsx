/**
 * Phase 4 — Real Basic Pitch ONNX / Spectral Transcription & Arranger Editor.
 * Genuine A/B Compare Toggle switching live between:
 *   A · Original Vocal-Free Song Slice (exact bars from user's real song!)
 *   B · Transcribed MIDI (SpessaSynth / IndianKit / USB PSR-SX920!)
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  Square,
  Wand2,
} from "lucide-react";
import {
  CANONICAL_CHANNEL_NAMES,
  CANONICAL_MUSICAL_SECTIONS,
  CHORD_TYPES,
  DEFAULT_PPQ,
  NOTE_NAMES,
  STYLE_CHANNELS,
  ticksPerBar,
  type ChannelSetup,
} from "../../engine/types";
import { ArrangerEngine } from "../../engine/arrangerClock";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { webMidiEngine } from "../../engine/webMidiEngine";
import { DrumStepGrid } from "./DrumStepGrid";
import { PianoRollEditor } from "./PianoRollEditor";
import {
  QUANTIZE_GRIDS,
  buildSectionPreviewStyle,
  createDefaultChannels,
  formatChordShort,
  quantizeAndSwingNotes,
  renormalizeNotesToC,
  sectionDisplayName,
  shortSectionLabel,
  type Phase4State,
  type WizardNote,
  type WizardProject,
} from "./wizardTypes";

export interface Phase4EditorProps {
  project: WizardProject;
  backendConnected: boolean;
  hasAudioSource: boolean;
  busy: boolean;
  isWideEditor: boolean;
  outputMode: "browser" | "midi" | "both";
  vocalFreeBuffer?: AudioBuffer | null;
  vocalFreeUrl?: string | null;
  onToggleWideEditor: () => void;
  onTranscribeStems: () => void;
  onUpdatePhase4: (patch: Partial<Phase4State>) => void;
  onUpdateChannelNotes: (sectionName: string, channel: number, notes: WizardNote[]) => void;
  onApprove: () => void;
}

export const Phase4Editor: React.FC<Phase4EditorProps> = ({
  project,
  backendConnected,
  hasAudioSource,
  busy,
  isWideEditor,
  outputMode,
  vocalFreeBuffer = null,
  vocalFreeUrl = null,
  onToggleWideEditor,
  onTranscribeStems,
  onUpdatePhase4,
  onUpdateChannelNotes,
  onApprove,
}) => {
  const [selectedSection, setSelectedSection] = useState<string>("Main A");
  const [selectedChannel, setSelectedChannel] = useState<number>(8);
  const [abMode, setAbMode] = useState<"midi" | "stems">("midi");
  const [auditioning, setAuditioning] = useState(false);

  const engineRef = useRef<ArrangerEngine | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const srcNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const htmlAudioRef = useRef<HTMLAudioElement | null>(null);
  const sliceTimerRef = useRef<number | null>(null);

  const p1 = project.phase1;
  const p3 = project.phase3;
  const p4 = project.phase4;

  const activeSecMeta =
    p3.sections.find((s) => s.name === selectedSection) ??
    p3.sections[0] ?? { name: "Main A", start_bar: 0, bars: 4 };
  const bars = Math.max(1, activeSecMeta.bars);
  const tpb = ticksPerBar(p1.time_sig_num || 4, p1.time_sig_denom || 4, DEFAULT_PPQ);
  const secLenTicks = bars * tpb;

  const beatDurSec = (60 / Math.max(30, p1.bpm || 120)) * (4 / Math.max(1, p1.time_sig_denom || 4));
  const barDurSec = beatDurSec * Math.max(1, p1.time_sig_num || 4);
  const sliceStartSec = Math.max(0, (p1.beat1_offset_sec || 0) + activeSecMeta.start_bar * barDurSec);
  const sliceEndSec = sliceStartSec + bars * barDurSec;
  const hasRealVocalFreeAudio = Boolean(vocalFreeBuffer || vocalFreeUrl);

  const totalNotes = useMemo(() => {
    let sum = 0;
    for (const chMap of Object.values(p4.section_notes ?? {})) {
      for (const list of Object.values(chMap ?? {})) {
        sum += list.length;
      }
    }
    return sum;
  }, [p4.section_notes]);

  const channelsMap = useMemo(() => {
    const map = new Map<number, ChannelSetup>();
    const defaults = createDefaultChannels();
    for (const d of defaults) map.set(d.channel, d);
    for (const c of project.phase5.channels ?? []) map.set(c.channel, c);
    return map;
  }, [project.phase5.channels]);

  const activeChSetup = channelsMap.get(selectedChannel) ?? createDefaultChannels()[0];
  const isDrumChannel = activeChSetup.is_drum || selectedChannel === 8 || selectedChannel === 9;

  const activeSecNotes = p4.section_notes[selectedSection] ?? {};
  const drumNotes = activeSecNotes[String(isDrumChannel ? selectedChannel : 8)] ?? [];
  const melodicCh = isDrumChannel ? 10 : selectedChannel;
  const melodicNotes = activeSecNotes[String(melodicCh)] ?? [];

  const stopAllPlayback = () => {
    engineRef.current?.stop();
    if (sliceTimerRef.current != null) {
      window.clearInterval(sliceTimerRef.current);
      sliceTimerRef.current = null;
    }
    if (srcNodeRef.current) {
      try {
        srcNodeRef.current.stop();
        srcNodeRef.current.disconnect();
      } catch {
        // Ignore already-stopped errors.
      }
      srcNodeRef.current = null;
    }
    if (htmlAudioRef.current) {
      htmlAudioRef.current.pause();
    }
    setAuditioning(false);
  };

  useEffect(() => {
    return () => {
      stopAllPlayback();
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

  const startMidiPlayback = () => {
    const preview = buildSectionPreviewStyle(project, selectedSection);
    const eng = engineRef.current ?? new ArrangerEngine();
    engineRef.current = eng;
    if (outputMode === "browser" || outputMode === "both") {
      spessaAudioEngine.unlockAudio();
      eng.addSink(spessaAudioEngine);
    }
    if (outputMode === "midi" || outputMode === "both") {
      eng.addSink(webMidiEngine);
    }
    eng.loadStyle(preview);
    eng.selectSection("Main A");
    eng.start();
    setAuditioning(true);
  };

  const startStemSlicePlayback = () => {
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
        stopAllPlayback();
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
        // Wait for metadata.
      }
      el.play().catch(() => {});
      sliceTimerRef.current = window.setInterval(() => {
        if (!htmlAudioRef.current) return;
        if (
          htmlAudioRef.current.currentTime >= sliceEndSec ||
          htmlAudioRef.current.currentTime < sliceStartSec - 0.05
        ) {
          htmlAudioRef.current.currentTime = sliceStartSec;
        }
      }, 60);
      setAuditioning(true);
      return;
    }

    // No vocal-free audio available (e.g. .mid/.sty import) -> fall back to MIDI.
    startMidiPlayback();
  };

  const toggleAudition = () => {
    if (auditioning) {
      stopAllPlayback();
      return;
    }
    if (abMode === "stems" && hasRealVocalFreeAudio) {
      startStemSlicePlayback();
    } else {
      startMidiPlayback();
    }
  };

  const switchAbMode = (nextMode: "midi" | "stems") => {
    const wasPlaying = auditioning;
    if (wasPlaying) stopAllPlayback();
    setAbMode(nextMode);
    if (wasPlaying) {
      if (nextMode === "stems" && hasRealVocalFreeAudio) {
        startStemSlicePlayback();
      } else {
        startMidiPlayback();
      }
    }
  };

  const handleApplyQuantize = () => {
    const curNotes = activeSecNotes[String(selectedChannel)] ?? [];
    const next = quantizeAndSwingNotes(
      curNotes,
      p4.quantize_grid,
      p4.quantize_strength,
      p4.swing,
      secLenTicks,
      DEFAULT_PPQ
    );
    onUpdateChannelNotes(selectedSection, selectedChannel, next);
  };

  const handleBarChordOverride = (barIdx: number, root: number, chordType: string) => {
    const secOverrides = { ...(p4.chord_overrides[selectedSection] ?? {}) };
    const prev = secOverrides[String(barIdx)] ?? {
      root: p4.ref_chord_root,
      chord_type: p4.ref_chord_type,
    };
    secOverrides[String(barIdx)] = { root, chord_type: chordType };
    onUpdatePhase4({
      chord_overrides: { ...p4.chord_overrides, [selectedSection]: secOverrides },
    });

    const barStart = barIdx * tpb;
    const barEnd = barStart + tpb;
    if (prev.root === root && prev.chord_type === chordType) return;
    for (const ch of [10, 11, 12, 13, 14, 15]) {
      const list = activeSecNotes[String(ch)] ?? [];
      if (list.length === 0) continue;
      const updated = list.map((n) => {
        if (n.start_tick < barStart || n.start_tick >= barEnd) return n;
        const [norm] = renormalizeNotesToC([n], root, chordType, ch === 10);
        return norm;
      });
      onUpdateChannelNotes(selectedSection, ch, updated);
    }
  };

  const handleRenormalizeAllToC = () => {
    for (const ch of [10, 11, 12, 13, 14, 15]) {
      const list = activeSecNotes[String(ch)] ?? [];
      if (list.length === 0) continue;
      const next = renormalizeNotesToC(list, p4.ref_chord_root, p4.ref_chord_type, ch === 10);
      onUpdateChannelNotes(selectedSection, ch, next);
    }
  };

  const engineLabel = p4.engine_used || (backendConnected ? "basic-pitch-backend" : "ready");

  return (
    <>
      {/* Top Toolbar: Section Picker + Expand Wide + A/B + Audition */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">4. Transcribe & Arranger Editor</h3>
          <div className="wz-row-nowrap">
            <button
              id="wizard-expand-editor"
              type="button"
              className={`wz-btn wz-btn-sm ${isWideEditor ? "wz-btn-active" : ""}`}
              onClick={onToggleWideEditor}
              title="Expand editor layout side-by-side"
            >
              {isWideEditor ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              {isWideEditor ? "Phone View" : "Expand Wide"}
            </button>
            <button
              id="wizard-phase4-audition"
              type="button"
              className={`wz-btn wz-btn-sm ${auditioning ? "wz-btn-emerald" : ""}`}
              onClick={toggleAudition}
            >
              {auditioning ? <Square size={12} /> : <Play size={12} />}
              {auditioning ? "Stop" : abMode === "stems" && hasRealVocalFreeAudio ? "Play A" : "Play B"}
            </button>
          </div>
        </div>

        {/* Real Transcription Status Row */}
        <div className="wz-row" style={{ justifyContent: "space-between" }}>
          <div className="wz-row-nowrap">
            <span
              id="wizard-transcribe-engine"
              className={`wz-badge ${
                p4.engine_used?.includes("onnx") ? "wz-badge-emerald" : "wz-badge-cyan"
              }`}
            >
              Engine: {engineLabel}
            </span>
            <span id="wizard-total-notes" className="wz-badge wz-badge-amber">
              {totalNotes} notes
            </span>
          </div>

          {(hasAudioSource || backendConnected) && (
            <button
              id="wizard-transcribe-btn"
              type="button"
              className="wz-btn wz-btn-xs wz-btn-amber"
              disabled={busy}
              onClick={onTranscribeStems}
            >
              <RefreshCw size={12} /> {totalNotes > 0 ? "Re-Transcribe" : "Transcribe MIDI"}
            </button>
          )}
        </div>

        {/* Section pills */}
        <div className="wz-scroll-x">
          {CANONICAL_MUSICAL_SECTIONS.map((secName) => (
            <button
              key={secName}
              type="button"
              className={`wz-pill ${secName === selectedSection ? "wz-pill-active" : ""}`}
              onClick={() => {
                if (auditioning) stopAllPlayback();
                setSelectedSection(secName);
              }}
              title={sectionDisplayName(secName)}
            >
              {shortSectionLabel(secName)}
            </button>
          ))}
        </div>

        {/* Genuine A/B Compare Toggle */}
        <div className="wz-row" style={{ justifyContent: "space-between" }}>
          <div className="wz-row-nowrap">
            <button
              id="wizard-ab-stems"
              type="button"
              className={`wz-btn wz-btn-xs ${abMode === "stems" ? "wz-btn-amber" : ""}`}
              disabled={!hasRealVocalFreeAudio}
              onClick={() => switchAbMode("stems")}
              title={
                hasRealVocalFreeAudio
                  ? "Listen to the exact original vocal-free song slice"
                  : "Available for audio/link/mic sources after stem separation"
              }
            >
              A · Original (No Vocals)
            </button>
            <button
              id="wizard-ab-midi"
              type="button"
              className={`wz-btn wz-btn-xs ${abMode === "midi" ? "wz-btn-active" : ""}`}
              onClick={() => switchAbMode("midi")}
              title="Listen to the transcribed MIDI via SpessaSynth / IndianKit / USB PSR-SX920"
            >
              B · Transcribed MIDI
            </button>
          </div>
          <span className="wz-badge">
            B{activeSecMeta.start_bar + 1}–{activeSecMeta.start_bar + bars}
          </span>
        </div>

        {abMode === "stems" && hasRealVocalFreeAudio && (
          <div className="wz-banner wz-banner-warn">
            <span className="wz-banner-body">
              <strong>A · Original Song (No Vocals)</strong> — looping bars{" "}
              {activeSecMeta.start_bar + 1}–{activeSecMeta.start_bar + bars} (
              {sliceStartSec.toFixed(1)}s–{sliceEndSec.toFixed(1)}s). Tap{" "}
              <strong>B · Transcribed MIDI</strong> anytime to compare live!
            </span>
          </div>
        )}
      </section>

      {/* Groove: Quantize, Strength, Swing, Reference Chord */}
      <section className="wz-panel">
        <div className="wz-grid-2">
          <label className="wz-label">
            Quantize Grid
            <select
              className="wz-select"
              value={p4.quantize_grid}
              onChange={(e) => onUpdatePhase4({ quantize_grid: e.target.value })}
            >
              {QUANTIZE_GRIDS.map((g) => (
                <option key={g.value} value={g.value}>
                  {g.label}
                </option>
              ))}
            </select>
          </label>
          <label className="wz-label">
            Ref Chord (Normalize → C)
            <div className="wz-row-nowrap">
              <select
                className="wz-select"
                value={p4.ref_chord_root}
                onChange={(e) => onUpdatePhase4({ ref_chord_root: Number(e.target.value) })}
              >
                {NOTE_NAMES.map((n, i) => (
                  <option key={n} value={i}>
                    {n}
                  </option>
                ))}
              </select>
              <select
                className="wz-select"
                value={p4.ref_chord_type}
                onChange={(e) => onUpdatePhase4({ ref_chord_type: e.target.value })}
              >
                <option value="Maj">Maj</option>
                <option value="min">min</option>
                <option value="7th">7th</option>
              </select>
            </div>
          </label>
        </div>

        <div className="wz-grid-2">
          <label className="wz-label">
            Strength: <strong className="wz-input-mono">{Math.round(p4.quantize_strength * 100)}%</strong>
            <input
              type="range"
              className="wz-range"
              min={0}
              max={1}
              step={0.05}
              value={p4.quantize_strength}
              onChange={(e) => onUpdatePhase4({ quantize_strength: Number(e.target.value) })}
            />
          </label>
          <label className="wz-label">
            Swing: <strong className="wz-input-mono">{Math.round(p4.swing * 100)}%</strong>
            <input
              type="range"
              className="wz-range"
              min={0}
              max={0.66}
              step={0.02}
              value={p4.swing}
              onChange={(e) => onUpdatePhase4({ swing: Number(e.target.value) })}
            />
          </label>
        </div>

        <div className="wz-grid-2">
          <button type="button" className="wz-btn wz-btn-sm" onClick={handleApplyQuantize}>
            <Wand2 size={13} /> Apply Quantize
          </button>
          <button type="button" className="wz-btn wz-btn-sm" onClick={handleRenormalizeAllToC}>
            Re-Normalize → C Maj
          </button>
        </div>
      </section>

      {/* Channel Picker Tabs */}
      <div className="wz-scroll-x">
        {STYLE_CHANNELS.map((ch) => {
          const cnt = (activeSecNotes[String(ch)] ?? []).length;
          return (
            <button
              key={ch}
              type="button"
              className={`wz-pill ${selectedChannel === ch ? "wz-pill-active" : ""}`}
              onClick={() => setSelectedChannel(ch)}
            >
              Ch {ch + 1} · {CANONICAL_CHANNEL_NAMES[ch]}
              {cnt > 0 ? ` (${cnt})` : ""}
            </button>
          );
        })}
      </div>

      {/* Editor Area: Phone shows active editor; Wide mode shows Drum Grid + Piano Roll side-by-side! */}
      {isWideEditor ? (
        <div className="wz-editor-split">
          <section className="wz-panel">
            <h3 className="wz-panel-title">
              Drum Step Grid — Ch {(isDrumChannel ? selectedChannel : 8) + 1}{" "}
              {CANONICAL_CHANNEL_NAMES[isDrumChannel ? selectedChannel : 8]}
            </h3>
            <DrumStepGrid
              notes={drumNotes}
              channelSetup={channelsMap.get(isDrumChannel ? selectedChannel : 8)!}
              bars={bars}
              timeSigNum={p1.time_sig_num}
              timeSigDenom={p1.time_sig_denom}
              outputMode={outputMode}
              onChangeNotes={(next) =>
                onUpdateChannelNotes(selectedSection, isDrumChannel ? selectedChannel : 8, next)
              }
            />
          </section>

          <section className="wz-panel">
            <h3 className="wz-panel-title">
              Piano Roll — Ch {melodicCh + 1} {CANONICAL_CHANNEL_NAMES[melodicCh]}
            </h3>
            <PianoRollEditor
              notes={melodicNotes}
              channelSetup={channelsMap.get(melodicCh)!}
              bars={bars}
              timeSigNum={p1.time_sig_num}
              timeSigDenom={p1.time_sig_denom}
              onChangeNotes={(next) => onUpdateChannelNotes(selectedSection, melodicCh, next)}
            />
          </section>
        </div>
      ) : (
        <section className="wz-panel">
          <h3 className="wz-panel-title">
            {isDrumChannel ? "Drum Step Grid" : "Piano Roll"} — Ch {selectedChannel + 1}{" "}
            {CANONICAL_CHANNEL_NAMES[selectedChannel]}
          </h3>
          {isDrumChannel ? (
            <DrumStepGrid
              notes={activeSecNotes[String(selectedChannel)] ?? []}
              channelSetup={activeChSetup}
              bars={bars}
              timeSigNum={p1.time_sig_num}
              timeSigDenom={p1.time_sig_denom}
              outputMode={outputMode}
              onChangeNotes={(next) => onUpdateChannelNotes(selectedSection, selectedChannel, next)}
            />
          ) : (
            <PianoRollEditor
              notes={activeSecNotes[String(selectedChannel)] ?? []}
              channelSetup={activeChSetup}
              bars={bars}
              timeSigNum={p1.time_sig_num}
              timeSigDenom={p1.time_sig_denom}
              onChangeNotes={(next) => onUpdateChannelNotes(selectedSection, selectedChannel, next)}
            />
          )}
        </section>
      )}

      {/* Chord-per-Bar Override Strip */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">Chord-per-Bar Override (Normalize → C)</h3>
          <span className="wz-badge">{bars} bars in {shortSectionLabel(selectedSection)}</span>
        </div>
        <div className="wz-chord-grid">
          {Array.from({ length: bars }, (_, b) => {
            const ov = p4.chord_overrides[selectedSection]?.[String(b)] ?? {
              root: p4.ref_chord_root,
              chord_type: p4.ref_chord_type,
            };
            return (
              <div key={b} className="wz-chord-bar-card">
                <span className="wz-chord-bar-num">Bar {b + 1}</span>
                <select
                  className="wz-select"
                  style={{ minHeight: 28, fontSize: 11, padding: "0 4px" }}
                  value={ov.root}
                  onChange={(e) => handleBarChordOverride(b, Number(e.target.value), ov.chord_type)}
                >
                  {NOTE_NAMES.map((n, i) => (
                    <option key={n} value={i}>
                      {n}
                    </option>
                  ))}
                </select>
                <select
                  className="wz-select"
                  style={{ minHeight: 28, fontSize: 10, padding: "0 4px" }}
                  value={ov.chord_type}
                  onChange={(e) => handleBarChordOverride(b, ov.root, e.target.value)}
                >
                  {CHORD_TYPES.filter((t) => t !== "cancel").map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <span className="wz-badge wz-badge-cyan">
                  {formatChordShort(ov.root, ov.chord_type)}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      <button
        id="wizard-approve-4"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} /> Approve Phase 4 → Assign Voices & CASM
      </button>
    </>
  );
};
