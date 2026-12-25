/**
 * Phase 1 — Ingest, BPM, Meter, Beat-1 Offset, Key & Chord-per-Bar Editor.
 */

import React, { useRef, useState } from "react";
import {
  CheckCircle2,
  FileAudio,
  FileMusic,
  Link2,
  Sparkles,
  Upload,
} from "lucide-react";
import { CHORD_TYPES, NOTE_NAMES } from "../../engine/types";
import { WaveformCanvas } from "./WaveformCanvas";
import {
  KEY_OPTIONS,
  chordTypeIndex,
  formatChordShort,
  type ChordBarEntry,
  type Phase1State,
  type WizardProject,
} from "./wizardTypes";

export interface Phase1IngestProps {
  project: WizardProject;
  backendConnected: boolean;
  busy: boolean;
  onUploadFile: (file: File) => void;
  onSubmitYoutube: (url: string) => void;
  onLoadDemo: (demo: "worship_4_4" | "indian_6_8") => void;
  onUpdatePhase1: (patch: Partial<Phase1State>) => void;
  onApprove: () => void;
}

const METERS: Array<{ label: string; num: number; denom: number }> = [
  { label: "4/4", num: 4, denom: 4 },
  { label: "3/4", num: 3, denom: 4 },
  { label: "6/8", num: 6, denom: 8 },
  { label: "7/8", num: 7, denom: 8 },
  { label: "5/4", num: 5, denom: 4 },
];

export const Phase1Ingest: React.FC<Phase1IngestProps> = ({
  project,
  backendConnected,
  busy,
  onUploadFile,
  onSubmitYoutube,
  onLoadDemo,
  onUpdatePhase1,
  onApprove,
}) => {
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const midiInputRef = useRef<HTMLInputElement | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [editingBar, setEditingBar] = useState<number | null>(null);

  const p1 = project.phase1;
  const totalBars = Math.max(1, p1.total_bars || p1.chords_per_bar.length || 16);
  const chords: ChordBarEntry[] =
    p1.chords_per_bar.length > 0
      ? p1.chords_per_bar
      : Array.from({ length: Math.min(totalBars, 32) }, (_, b) => ({
          bar: b,
          root: 0,
          root_name: "C",
          chord_type: "Maj",
          chord_type_id: 0,
          label: "C",
        }));

  const setBpm = (val: number) => {
    const clamped = Math.max(30, Math.min(300, Math.round(val * 10) / 10));
    onUpdatePhase1({ bpm: clamped });
  };

  const setChordForBar = (barIdx: number, root: number, chordType: string) => {
    const next = chords.map((c) =>
      c.bar === barIdx
        ? {
            ...c,
            root,
            root_name: NOTE_NAMES[root % 12],
            chord_type: chordType,
            chord_type_id: chordTypeIndex(chordType),
            label: formatChordShort(root, chordType),
          }
        : c
    );
    onUpdatePhase1({ chords_per_bar: next });
  };

  return (
    <>
      {/* Source Cards */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">
            <Upload size={15} /> 1. Choose Source Audio or Style
          </h3>
          <span className="wz-badge wz-badge-cyan">{project.source_type.toUpperCase()}</span>
        </div>

        <div className="wz-grid-2">
          <button
            type="button"
            className="wz-source-card"
            disabled={busy || !backendConnected}
            onClick={() => audioInputRef.current?.click()}
            title={
              backendConnected
                ? "Upload MP3, WAV, FLAC, or M4A song for AI stem separation"
                : "Requires Python AI Backend (Settings)"
            }
          >
            <span className="wz-source-card-title">
              <FileAudio size={15} color="#38bdf8" /> Audio File
            </span>
            <span className="wz-source-card-desc">
              {backendConnected
                ? "MP3 / WAV / FLAC / M4A -> Demucs AI"
                : "Needs AI Backend (MP3/WAV)"}
            </span>
          </button>

          <button
            type="button"
            className="wz-source-card"
            disabled={busy}
            onClick={() => midiInputRef.current?.click()}
          >
            <span className="wz-source-card-title">
              <FileMusic size={15} color="#22c55e" /> .mid / .sty Import
            </span>
            <span className="wz-source-card-desc">
              {backendConnected
                ? "Upload SMF MIDI or Yamaha SFF2"
                : "Parse directly in browser"}
            </span>
          </button>
        </div>

        {/* Hidden file inputs */}
        <input
          ref={audioInputRef}
          type="file"
          accept=".mp3,.wav,.flac,.m4a,.ogg,audio/*"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onUploadFile(f);
            e.target.value = "";
          }}
        />
        <input
          ref={midiInputRef}
          type="file"
          accept=".mid,.midi,.sty"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onUploadFile(f);
            e.target.value = "";
          }}
        />

        {/* YouTube URL */}
        <form
          className="wz-row-nowrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (youtubeUrl.trim()) onSubmitYoutube(youtubeUrl.trim());
          }}
        >
          <input
            type="url"
            className="wz-input"
            placeholder={
              backendConnected
                ? "Paste YouTube URL (yt-dlp via backend)…"
                : "YouTube URL requires Python AI Backend…"
            }
            value={youtubeUrl}
            disabled={busy || !backendConnected}
            onChange={(e) => setYoutubeUrl(e.target.value)}
          />
          <button
            type="submit"
            className="wz-btn wz-btn-sm"
            disabled={busy || !backendConnected || !youtubeUrl.trim()}
          >
            <Link2 size={14} /> Fetch
          </button>
        </form>

        {/* Quick Demos */}
        <div className="wz-grid-2">
          <button
            id="wizard-demo-worship"
            type="button"
            className="wz-btn wz-btn-amber"
            disabled={busy}
            onClick={() => onLoadDemo("worship_4_4")}
          >
            <Sparkles size={14} /> Worship Ballad 4/4
          </button>
          <button
            id="wizard-demo-indian"
            type="button"
            className="wz-btn wz-btn-emerald"
            disabled={busy}
            onClick={() => onLoadDemo("indian_6_8")}
          >
            <Sparkles size={14} /> Indian Devotional 6/8
          </button>
        </div>
      </section>

      {/* Waveform + Beat Grid */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">Waveform & Beat Grid</h3>
          <span className="wz-badge">
            {totalBars} bars · {p1.key_label}
          </span>
        </div>

        <WaveformCanvas
          peaks={p1.waveform_peaks}
          bpm={p1.bpm}
          timeSigNum={p1.time_sig_num}
          timeSigDenom={p1.time_sig_denom}
          totalBars={totalBars}
          beat1OffsetSec={p1.beat1_offset_sec}
          label={`${p1.time_sig_num}/${p1.time_sig_denom}`}
        />

        {/* Beat-1 Offset */}
        <label className="wz-label">
          <span>
            Beat-1 Offset: <strong className="wz-input-mono">{p1.beat1_offset_sec.toFixed(2)}s</strong>
          </span>
          <input
            type="range"
            className="wz-range"
            min={-1}
            max={2}
            step={0.01}
            value={p1.beat1_offset_sec}
            onChange={(e) => onUpdatePhase1({ beat1_offset_sec: Number(e.target.value) })}
          />
        </label>
      </section>

      {/* Tempo, Meter & Key */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">Tempo, Meter & Key</h3>
        </div>

        <div className="wz-row-nowrap">
          <button type="button" className="wz-btn wz-btn-sm" onClick={() => setBpm(p1.bpm / 2)}>
            ½x
          </button>
          <button type="button" className="wz-btn wz-btn-sm" onClick={() => setBpm(p1.bpm - 1)}>
            -1
          </button>
          <input
            type="number"
            className="wz-input wz-input-mono"
            style={{ textAlign: "center", fontWeight: 700, fontSize: 15 }}
            min={30}
            max={300}
            step={0.5}
            value={p1.bpm}
            onChange={(e) => setBpm(Number(e.target.value) || 120)}
            aria-label="Tempo BPM"
          />
          <button type="button" className="wz-btn wz-btn-sm" onClick={() => setBpm(p1.bpm + 1)}>
            +1
          </button>
          <button type="button" className="wz-btn wz-btn-sm" onClick={() => setBpm(p1.bpm * 2)}>
            2x
          </button>
        </div>

        {/* Meter */}
        <div className="wz-label">
          Meter
          <div className="wz-scroll-x">
            {METERS.map((m) => {
              const active = p1.time_sig_num === m.num && p1.time_sig_denom === m.denom;
              return (
                <button
                  key={m.label}
                  type="button"
                  className={`wz-pill ${active ? "wz-pill-active" : ""}`}
                  onClick={() => onUpdatePhase1({ time_sig_num: m.num, time_sig_denom: m.denom })}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Key */}
        <label className="wz-label">
          Song Key Signature
          <select
            className="wz-select"
            value={`${p1.key_sig_sf}:${p1.key_sig_mi}`}
            onChange={(e) => {
              const [sfStr, miStr] = e.target.value.split(":");
              const sf = Number(sfStr);
              const mi = Number(miStr);
              const opt = KEY_OPTIONS.find((k) => k.sf === sf && k.mi === mi);
              onUpdatePhase1({
                key_sig_sf: sf,
                key_sig_mi: mi,
                key_label: opt?.label ?? p1.key_label,
              });
            }}
          >
            {KEY_OPTIONS.map((k) => (
              <option key={k.label} value={`${k.sf}:${k.mi}`}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
      </section>

      {/* Chord-per-Bar Strip */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">Chord-per-Bar Map</h3>
          <span className="wz-badge">{Math.min(chords.length, 32)} bars shown</span>
        </div>

        <div className="wz-chord-grid">
          {chords.slice(0, 32).map((c) => (
            <button
              key={c.bar}
              type="button"
              className={`wz-chord-bar-card ${editingBar === c.bar ? "wz-pill-active" : ""}`}
              style={{
                borderColor: editingBar === c.bar ? "var(--accent-cyan)" : undefined,
                cursor: "pointer",
              }}
              onClick={() => setEditingBar((cur) => (cur === c.bar ? null : c.bar))}
            >
              <span className="wz-chord-bar-num">Bar {c.bar + 1}</span>
              <strong style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{c.label || "C"}</strong>
            </button>
          ))}
        </div>

        {editingBar !== null && (
          <div className="wz-grid-2">
            <label className="wz-label">
              Bar {editingBar + 1} Root
              <select
                className="wz-select"
                value={chords.find((c) => c.bar === editingBar)?.root ?? 0}
                onChange={(e) => {
                  const cur = chords.find((c) => c.bar === editingBar);
                  setChordForBar(editingBar, Number(e.target.value), String(cur?.chord_type ?? "Maj"));
                }}
              >
                {NOTE_NAMES.map((n, i) => (
                  <option key={n} value={i}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className="wz-label">
              Bar {editingBar + 1} Type
              <select
                className="wz-select"
                value={String(chords.find((c) => c.bar === editingBar)?.chord_type ?? "Maj")}
                onChange={(e) => {
                  const cur = chords.find((c) => c.bar === editingBar);
                  setChordForBar(editingBar, cur?.root ?? 0, e.target.value);
                }}
              >
                {CHORD_TYPES.filter((t) => t !== "cancel").map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </section>

      <button
        id="wizard-approve-1"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} /> Approve Phase 1 → Separate Stems
      </button>
    </>
  );
};
