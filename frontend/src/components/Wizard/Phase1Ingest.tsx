/**
 * Phase 1 — New Style from Song: Ingest (Audio File / Paste Link / Record Mic / .mid or .sty),
 * BPM, Meter, Beat-1 Offset, Key & Chord-per-Bar Editor.
 *
 * ZERO Demo Mode: every input method works 100% locally on-device OR via FastAPI backend.
 */

import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  FileAudio,
  FileMusic,
  Link2,
  Mic,
  RefreshCw,
  Square,
  Upload,
  X,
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
  hasSource: boolean;
  backendConnected: boolean;
  busy: boolean;
  audioBuffer?: AudioBuffer | null;
  audioUrl?: string | null;
  onUploadFile: (file: File) => void;
  onSubmitUrl: (url: string) => void;
  onRenameProject: (name: string) => void;
  onReanalyze?: () => void;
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

function pickRecordingMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
}

function extFromMime(mime: string): string {
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

function formatTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export const Phase1Ingest: React.FC<Phase1IngestProps> = ({
  project,
  hasSource,
  backendConnected,
  busy,
  audioBuffer = null,
  audioUrl = null,
  onUploadFile,
  onSubmitUrl,
  onRenameProject,
  onReanalyze,
  onUpdatePhase1,
  onApprove,
}) => {
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const midiInputRef = useRef<HTMLInputElement | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [editingBar, setEditingBar] = useState<number | null>(null);

  // Live microphone / line-in recording state.
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const cancelRecRef = useRef<boolean>(false);
  const timerRef = useRef<number | null>(null);

  const stopTracksAndTimer = () => {
    if (timerRef.current != null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      cancelRecRef.current = true;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore teardown errors.
        }
      }
      stopTracksAndTimer();
    };
  }, []);

  const startRecording = async () => {
    setMicError(null);
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      setMicError("Live microphone recording is not supported in this browser. Upload an audio file instead.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      chunksRef.current = [];
      cancelRecRef.current = false;

      const preferredMime = pickRecordingMimeType();
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (evt) => {
        if (evt.data && evt.data.size > 0) chunksRef.current.push(evt.data);
      };

      recorder.onstop = () => {
        const wasCancelled = cancelRecRef.current;
        const mime = recorder.mimeType || preferredMime || "audio/webm";
        const recorded = [...chunksRef.current];
        chunksRef.current = [];
        stopTracksAndTimer();
        setRecording(false);
        setRecSeconds(0);
        if (wasCancelled || recorded.length === 0) return;

        const blob = new Blob(recorded, { type: mime });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16);
        const file = new File([blob], `Mic_Recording_${stamp}.${extFromMime(mime)}`, {
          type: mime,
        });
        onUploadFile(file);
      };

      recorder.start(250);
      setRecording(true);
      setRecSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      stopTracksAndTimer();
      setRecording(false);
      const msg = err instanceof Error ? err.message : String(err);
      setMicError(`Microphone access error: ${msg}`);
    }
  };

  const stopRecording = (cancel = false) => {
    cancelRecRef.current = cancel;
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        stopTracksAndTimer();
        setRecording(false);
        setRecSeconds(0);
      }
    } else {
      stopTracksAndTimer();
      setRecording(false);
      setRecSeconds(0);
    }
  };

  const p1 = project.phase1;
  const totalBars = Math.max(1, p1.total_bars || p1.chords_per_bar.length || 16);
  const chords: ChordBarEntry[] =
    p1.chords_per_bar.length > 0
      ? p1.chords_per_bar
      : Array.from({ length: Math.min(totalBars, 64) }, (_, b) => ({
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

  const canReanalyze =
    hasSource &&
    (project.source_type === "audio" ||
      project.source_type === "youtube" ||
      project.source_type === "url" ||
      project.source_type === "mic") &&
    Boolean(onReanalyze);

  return (
    <>
      {/* Prominent New Style from Song Panel — ALL inputs ALWAYS enabled */}
      <section className={`wz-panel ${!hasSource ? "wz-hero-panel" : ""}`}>
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">
            <Upload size={15} /> {hasSource ? "1. Source Audio or Style" : "New Style from Song"}
          </h3>
          <span className={`wz-badge ${hasSource ? "wz-badge-emerald" : "wz-badge-cyan"}`}>
            {hasSource ? project.source_type.toUpperCase() : "Awaiting Input"}
          </span>
        </div>

        {!hasSource && (
          <p className="wz-panel-sub">
            Upload any song, paste an audio/YouTube link, record live with your mic, or import a{" "}
            <code>.mid</code>/<code>.sty</code> file. Everything runs{" "}
            {backendConnected
              ? "on your connected Full AI Backend (Demucs + yt-dlp)."
              : "100% locally on your device using Basic Pitch ONNX + 10-Stem DSP."}
          </p>
        )}

        <div className="wz-source-grid">
          <button
            id="wizard-upload-audio"
            type="button"
            className="wz-source-card"
            disabled={busy || recording}
            onClick={() => audioInputRef.current?.click()}
            title="Upload MP3, WAV, FLAC, M4A, OGG, AAC, or WebM song"
          >
            <span className="wz-source-card-title">
              <FileAudio size={15} color="#38bdf8" /> Audio File
            </span>
            <span className="wz-source-card-desc">
              {backendConnected
                ? "MP3 / WAV / FLAC / M4A / OGG → Demucs AI"
                : "MP3 / WAV / FLAC / M4A / OGG → On-Device AI"}
            </span>
          </button>

          <button
            id="wizard-record-mic"
            type="button"
            className={`wz-source-card ${recording ? "wz-source-card-recording" : ""}`}
            disabled={busy && !recording}
            onClick={() => (recording ? stopRecording(false) : void startRecording())}
            title="Record live microphone, keyboard, or guitar"
          >
            <span className="wz-source-card-title">
              {recording ? (
                <>
                  <Square size={14} color="#f43f5e" /> Stop & Analyze
                </>
              ) : (
                <>
                  <Mic size={15} color="#f43f5e" /> Record Mic / Line-In
                </>
              )}
            </span>
            <span className="wz-source-card-desc">
              {recording ? (
                <span className="wz-rec-timer">
                  <span className="wz-rec-dot" /> Recording {formatTimer(recSeconds)}
                </span>
              ) : (
                "Live phone mic, keyboard, or guitar"
              )}
            </span>
          </button>

          <button
            id="wizard-upload-midi"
            type="button"
            className="wz-source-card"
            disabled={busy || recording}
            onClick={() => midiInputRef.current?.click()}
          >
            <span className="wz-source-card-title">
              <FileMusic size={15} color="#22c55e" /> .mid / .sty Import
            </span>
            <span className="wz-source-card-desc">
              SMF MIDI or Yamaha SFF2 Style
            </span>
          </button>
        </div>

        {recording && (
          <div className="wz-row" style={{ justifyContent: "space-between" }}>
            <span className="wz-badge wz-badge-rose">
              <span className="wz-rec-dot" /> Live Capture · {formatTimer(recSeconds)}
            </span>
            <div className="wz-row-nowrap">
              <button
                type="button"
                className="wz-btn wz-btn-xs wz-btn-emerald"
                onClick={() => stopRecording(false)}
              >
                <Square size={12} /> Finish & Analyze
              </button>
              <button
                type="button"
                className="wz-btn wz-btn-xs"
                onClick={() => stopRecording(true)}
                aria-label="Cancel recording"
              >
                <X size={12} /> Cancel
              </button>
            </div>
          </div>
        )}

        {micError && (
          <div className="wz-banner wz-banner-error" role="alert">
            <span className="wz-banner-body">{micError}</span>
            <button
              type="button"
              className="wz-banner-close"
              aria-label="Dismiss mic error"
              onClick={() => setMicError(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Hidden file inputs */}
        <input
          ref={audioInputRef}
          type="file"
          accept=".mp3,.wav,.flac,.m4a,.ogg,.aac,.webm,audio/*"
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

        {/* Paste Link (Direct Audio URL + YouTube URL) — ALWAYS ENABLED */}
        <form
          className="wz-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (urlInput.trim()) onSubmitUrl(urlInput.trim());
          }}
        >
          <div className="wz-row-nowrap">
            <input
              id="wizard-url-input"
              type="url"
              className="wz-input"
              placeholder={
                backendConnected
                  ? "Paste YouTube or direct audio URL (MP3/WAV/M4A/OGG/FLAC)…"
                  : "Paste direct MP3/WAV/M4A/OGG/FLAC link or YouTube URL…"
              }
              value={urlInput}
              disabled={busy || recording}
              onChange={(e) => setUrlInput(e.target.value)}
            />
            <button
              id="wizard-url-fetch"
              type="submit"
              className="wz-btn wz-btn-sm wz-btn-active"
              disabled={busy || recording || !urlInput.trim()}
            >
              <Link2 size={14} /> Fetch
            </button>
          </div>
          <span className="wz-input-hint">
            Supports direct audio URLs (MP3/WAV/M4A/OGG/FLAC) and YouTube (youtube.com, youtu.be, music.youtube.com).
          </span>
        </form>
      </section>

      {hasSource ? (
        <>
          {/* Style Name + Waveform + Beat Grid */}
          <section className="wz-panel">
            <div className="wz-panel-header">
              <h3 className="wz-panel-title">Waveform & Beat Grid</h3>
              <span className="wz-badge wz-badge-cyan">
                {totalBars} bars · {p1.key_label}
              </span>
            </div>

            <label className="wz-label">
              Output Style Name (saved as <code>&lt;Name&gt;.S920.sty</code>)
              <input
                type="text"
                className="wz-input"
                maxLength={48}
                value={project.name}
                onChange={(e) => onRenameProject(e.target.value)}
                placeholder="Enter style name"
              />
            </label>

            <WaveformCanvas
              peaks={p1.waveform_peaks}
              bpm={p1.bpm}
              timeSigNum={p1.time_sig_num}
              timeSigDenom={p1.time_sig_denom}
              totalBars={totalBars}
              beat1OffsetSec={p1.beat1_offset_sec}
              label={`${p1.time_sig_num}/${p1.time_sig_denom}`}
              audioBuffer={audioBuffer}
              audioUrl={audioUrl}
            />

            {/* Beat-1 Offset */}
            <label className="wz-label">
              <span>
                Beat-1 Offset:{" "}
                <strong className="wz-input-mono">{p1.beat1_offset_sec.toFixed(2)}s</strong>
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
              {canReanalyze && (
                <button
                  type="button"
                  className="wz-btn wz-btn-xs"
                  disabled={busy}
                  onClick={onReanalyze}
                  title="Re-run BPM, beat, chord & key analysis with your current tempo/meter"
                >
                  <RefreshCw size={12} /> Re-Analyze
                </button>
              )}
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
              <span className="wz-badge">{Math.min(chords.length, 64)} bars</span>
            </div>

            <div className="wz-chord-grid">
              {chords.slice(0, 64).map((c) => (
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
                  <strong style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>
                    {c.label || "C"}
                  </strong>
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
        </>
      ) : (
        <section className="wz-panel wz-empty-state">
          <div className="wz-empty-title">Real Audio Pipeline Ready</div>
          <p className="wz-panel-sub">
            1. Load a song, link, mic recording, or MIDI/STY file above → 2. Separate 10 real stems (vocals muted) → 3. Map 15 Yamaha sections → 4. Transcribe with Spotify Basic Pitch ONNX & edit → 5. Auto-assign PSR-SX920 voices/CASM/OTS → 6. Export verified <code>.S920.sty</code>.
          </p>
        </section>
      )}

      <button
        id="wizard-approve-1"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy || !hasSource}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} />{" "}
        {hasSource
          ? "Approve Phase 1 → Separate Stems"
          : "Load a Song or Recording to Continue"}
      </button>
    </>
  );
};
