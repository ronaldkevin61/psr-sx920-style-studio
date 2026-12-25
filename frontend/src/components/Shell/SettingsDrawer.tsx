import { useEffect, useRef, useState } from "react";
import {
  Cable,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  RefreshCw,
  Server,
  Speaker,
  Upload,
  Volume2,
  X,
} from "lucide-react";
import type { HealthResponse, OutputMode } from "../../api/client";
import type { ChordRecognitionMode } from "../../engine/types";
import { NOTE_NAMES } from "../../engine/types";
import type { AudioEngineState } from "../../engine/spessaAudioEngine";
import type { WebMidiState } from "../../engine/webMidiEngine";

const COLAB_BACKEND_URL =
  "https://colab.research.google.com/github/ronaldkevin61/psr-sx920-style-studio/blob/main/colab/PSR_SX920_Free_Backend.ipynb";
const PIPED_URL_STORAGE_KEY = "psr_sx920_piped_url";

function readPipedUrl(): string {
  try {
    return window.localStorage.getItem(PIPED_URL_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function savePipedUrl(raw: string): string {
  const normalized = raw.trim().replace(/\/+$/, "");
  try {
    if (normalized) {
      window.localStorage.setItem(PIPED_URL_STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(PIPED_URL_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage errors.
  }
  return normalized;
}

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  outputMode: OutputMode;
  onChangeOutputMode: (mode: OutputMode) => void;
  midiState: WebMidiState;
  onConnectMidi: () => void;
  onDisconnectMidi: () => void;
  onSelectMidiOutput: (id: string | null) => void;
  onSelectMidiInput: (id: string | null) => void;
  onSendXgOn: () => void;
  splitPoint: number;
  onChangeSplitPoint: (note: number) => void;
  chordMode: ChordRecognitionMode;
  onChangeChordMode: (mode: ChordRecognitionMode) => void;
  thruEnabled: boolean;
  onToggleThru: (enabled: boolean) => void;
  audioState: AudioEngineState;
  onLoadDefaultSf3: () => void;
  onLoadCustomSf: (file: File) => void;
  onChangeMasterVolume: (vol: number) => void;
  apiBaseUrl: string;
  backendConnected: boolean;
  backendHealth: HealthResponse | null;
  backendError: string | null;
  onSaveAndTestBackend: (url: string) => Promise<void>;
  geminiApiKey: string;
  onSaveGeminiApiKey: (key: string) => void;
}

const SPLIT_POINT_OPTIONS = Array.from({ length: 25 }, (_, i) => {
  const midi = 48 + i; // C2 (48) .. C4 (72) — Yamaha F#2 = 54
  const noteName = NOTE_NAMES[midi % 12];
  const octave = Math.floor(midi / 12) - 2; // Yamaha middle C (60) = C3
  return { midi, label: `${noteName}${octave} (${midi})` };
});

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SettingsDrawer({
  open,
  onClose,
  outputMode,
  onChangeOutputMode,
  midiState,
  onConnectMidi,
  onDisconnectMidi,
  onSelectMidiOutput,
  onSelectMidiInput,
  onSendXgOn,
  splitPoint,
  onChangeSplitPoint,
  chordMode,
  onChangeChordMode,
  thruEnabled,
  onToggleThru,
  audioState,
  onLoadDefaultSf3,
  onLoadCustomSf,
  onChangeMasterVolume,
  apiBaseUrl,
  backendConnected,
  backendHealth,
  backendError,
  onSaveAndTestBackend,
  geminiApiKey,
  onSaveGeminiApiKey,
}: SettingsDrawerProps) {
  const [urlDraft, setUrlDraft] = useState(apiBaseUrl);
  const [keyDraft, setKeyDraft] = useState(geminiApiKey);
  const [pipedUrl, setPipedUrl] = useState<string>(() => readPipedUrl());
  const [pipedDraft, setPipedDraft] = useState<string>(() => readPipedUrl());
  const [pipedFeedback, setPipedFeedback] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [testingBackend, setTestingBackend] = useState(false);
  const customSfInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setUrlDraft(apiBaseUrl);
  }, [apiBaseUrl]);

  useEffect(() => {
    setKeyDraft(geminiApiKey);
  }, [geminiApiKey]);

  useEffect(() => {
    if (!open) return;
    const saved = readPipedUrl();
    setPipedUrl(saved);
    setPipedDraft(saved);
    setPipedFeedback(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const handleSavePipedUrl = (raw: string) => {
    const saved = savePipedUrl(raw);
    setPipedUrl(saved);
    setPipedDraft(saved);
    setPipedFeedback(saved ? "Saved locally." : "Cleared — using default free mirrors.");
  };

  if (!open) return null;

  const handleTestBackend = async () => {
    setTestingBackend(true);
    try {
      await onSaveAndTestBackend(urlDraft);
    } finally {
      setTestingBackend(false);
    }
  };

  const audioStatusLabel =
    audioState.status === "ready"
      ? "SF3 Loaded"
      : audioState.status === "loading"
        ? "Downloading"
        : audioState.status === "fallback"
          ? "Instant Synth"
          : audioState.status === "error"
            ? "Load Error"
            : "Ready (Instant Synth)";

  const audioBadgeClass =
    audioState.status === "ready"
      ? "is-cyan"
      : audioState.status === "loading"
        ? "is-amber"
        : audioState.status === "error"
          ? "is-rose"
          : "is-emerald";

  const progressPct = Math.round(Math.max(0, Math.min(1, audioState.progressRatio)) * 100);

  return (
    <div
      id="settings-drawer"
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-drawer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="drawer-sheet">
        <div className="drawer-handle" aria-hidden="true" />
        <div className="drawer-header">
          <h2 id="settings-drawer-title" className="drawer-title">
            Studio Audio, MIDI &amp; Backend
          </h2>
          <button
            id="btn-close-settings"
            type="button"
            className="header-icon-btn"
            onClick={onClose}
            aria-label="Close Settings"
          >
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {/* Output Mode */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <Speaker size={13} />
                Output Mode
              </h3>
              <span className="ui-badge is-cyan">
                {outputMode === "browser"
                  ? "SYNTH"
                  : outputMode === "midi"
                    ? "USB MIDI"
                    : "BOTH"}
              </span>
            </div>
            <div className="segmented-3" role="group" aria-label="Output Mode">
              <button
                id="mode-browser"
                type="button"
                className={`segmented-btn${outputMode === "browser" ? " is-active" : ""}`}
                onClick={() => onChangeOutputMode("browser")}
              >
                Browser Synth
              </button>
              <button
                id="mode-midi"
                type="button"
                className={`segmented-btn${outputMode === "midi" ? " is-active" : ""}`}
                onClick={() => onChangeOutputMode("midi")}
              >
                PSR-SX920 MIDI
              </button>
              <button
                id="mode-both"
                type="button"
                className={`segmented-btn${outputMode === "both" ? " is-active" : ""}`}
                onClick={() => onChangeOutputMode("both")}
              >
                Both
              </button>
            </div>
          </section>

          {/* Web MIDI Hardware */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <Cable size={13} />
                Web MIDI Connect
              </h3>
              <span
                className={`ui-badge ${
                  midiState.connected
                    ? midiState.sysexEnabled
                      ? "is-emerald"
                      : "is-amber"
                    : ""
                }`}
              >
                {midiState.connected
                  ? midiState.sysexEnabled
                    ? "SysEx ON"
                    : "SysEx OFF"
                  : "Disconnected"}
              </span>
            </div>

            {!midiState.supported ? (
              <p className="settings-hint">
                Web MIDI is unavailable in this browser. Use Chrome or Edge on desktop/Android over HTTPS or localhost for direct USB MIDI to PSR-SX920.
              </p>
            ) : (
              <>
                <div className="settings-row" style={{ flexWrap: "wrap" }}>
                  <button
                    id="btn-midi-connect"
                    type="button"
                    className={`ui-btn ${midiState.connected ? "" : "is-primary"}`}
                    onClick={midiState.connected ? onDisconnectMidi : onConnectMidi}
                    style={{ flex: "1 1 auto" }}
                  >
                    {midiState.connected ? "Disconnect MIDI" : "Connect PSR-SX920"}
                  </button>
                  {midiState.connected && midiState.sysexEnabled && (
                    <button
                      id="btn-send-xg-on"
                      type="button"
                      className="ui-btn is-emerald is-sm"
                      onClick={onSendXgOn}
                    >
                      XG System On
                    </button>
                  )}
                </div>

                {midiState.error && (
                  <p className="settings-hint" style={{ color: "#fda4af" }}>
                    {midiState.error}
                  </p>
                )}

                <div className="settings-grid-2">
                  <label className="settings-field">
                    <span className="settings-label">MIDI Output Port</span>
                    <select
                      id="select-midi-output"
                      className="studio-select"
                      value={midiState.selectedOutputId ?? ""}
                      onChange={(e) => onSelectMidiOutput(e.target.value || null)}
                      disabled={!midiState.connected || midiState.outputs.length === 0}
                    >
                      {midiState.outputs.length === 0 ? (
                        <option value="">No outputs detected</option>
                      ) : (
                        midiState.outputs.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                  <label className="settings-field">
                    <span className="settings-label">MIDI Input Port</span>
                    <select
                      id="select-midi-input"
                      className="studio-select"
                      value={midiState.selectedInputId ?? ""}
                      onChange={(e) => onSelectMidiInput(e.target.value || null)}
                      disabled={!midiState.connected || midiState.inputs.length === 0}
                    >
                      {midiState.inputs.length === 0 ? (
                        <option value="">No inputs detected</option>
                      ) : (
                        midiState.inputs.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                </div>
              </>
            )}

            <div className="settings-grid-2">
              <label className="settings-field">
                <span className="settings-label">Left-Hand Split Point</span>
                <select
                  id="select-split-point"
                  className="studio-select"
                  value={splitPoint}
                  onChange={(e) => onChangeSplitPoint(Number(e.target.value))}
                >
                  {SPLIT_POINT_OPTIONS.map((opt) => (
                    <option key={opt.midi} value={opt.midi}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="settings-field">
                <span className="settings-label">Chord Fingering</span>
                <select
                  id="select-chord-mode"
                  className="studio-select"
                  value={chordMode}
                  onChange={(e) =>
                    onChangeChordMode(e.target.value as ChordRecognitionMode)
                  }
                >
                  <option value="single_finger">Single Finger</option>
                  <option value="fingered">Fingered</option>
                  <option value="fingered_on_bass">Fingered On Bass</option>
                </select>
              </label>
            </div>

            <div className="settings-row">
              <span className="settings-label">MIDI Thru (In → Out)</span>
              <button
                id="btn-midi-thru"
                type="button"
                className={`ui-btn is-sm ${thruEnabled ? "is-emerald" : ""}`}
                onClick={() => onToggleThru(!thruEnabled)}
                aria-pressed={thruEnabled}
              >
                {thruEnabled ? "Thru ON" : "Thru OFF"}
              </button>
            </div>
          </section>

          {/* Browser SoundFont */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <Volume2 size={13} />
                Browser SoundFont
              </h3>
              <span className={`ui-badge ${audioBadgeClass}`}>{audioStatusLabel}</span>
            </div>

            <p className="settings-hint">
              Active bank: <strong style={{ color: "var(--text-primary)" }}>{audioState.activeSoundFontName}</strong>
              {audioState.status !== "ready"
                ? " — zero-latency WebAudio synth + IndianPercSynth active immediately."
                : ""}
            </p>

            {audioState.status === "loading" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
                <span className="settings-hint" style={{ fontFamily: "var(--font-mono)" }}>
                  {progressPct}%
                  {audioState.progressTotal > 0
                    ? ` (${formatBytesMb(audioState.progressLoaded)} / ${formatBytesMb(audioState.progressTotal)})`
                    : ""}
                </span>
              </div>
            )}

            {audioState.errorMessage && (
              <p className="settings-hint" style={{ color: "#fcd34d" }}>
                {audioState.errorMessage}
              </p>
            )}

            <div className="settings-row" style={{ flexWrap: "wrap" }}>
              <button
                id="btn-load-sf3"
                type="button"
                className="ui-btn is-primary"
                onClick={onLoadDefaultSf3}
                disabled={audioState.status === "loading" || audioState.status === "ready"}
                style={{ flex: "1 1 auto" }}
              >
                {audioState.status === "ready"
                  ? "MuseScore SF3 Ready"
                  : audioState.status === "loading"
                    ? "Loading SF3..."
                    : "Load Full SF3 (39 MB MIT)"}
              </button>

              <button
                id="btn-pick-custom-sf"
                type="button"
                className="ui-btn is-sm"
                onClick={() => customSfInputRef.current?.click()}
              >
                <Upload size={13} />
                Custom .sf2/.sf3
              </button>
              <input
                ref={customSfInputRef}
                id="input-custom-sf"
                type="file"
                accept=".sf2,.sf3"
                className="hidden-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onLoadCustomSf(file);
                  e.target.value = "";
                }}
              />
            </div>

            <div className="dynamics-wrap">
              <div className="dynamics-head">
                <label htmlFor="slider-master-volume">MASTER VOLUME</label>
                <span>{Math.round(audioState.masterVolume * 100)}%</span>
              </div>
              <input
                id="slider-master-volume"
                type="range"
                className="studio-range"
                min={0}
                max={100}
                value={Math.round(audioState.masterVolume * 100)}
                onChange={(e) => onChangeMasterVolume(Number(e.target.value) / 100)}
              />
            </div>
          </section>

          {/* Python AI Backend */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <Server size={13} />
                Python AI Backend
              </h3>
              <span className={`ui-badge ${backendConnected ? "is-cyan" : "is-emerald"}`}>
                {backendConnected ? "Full AI Backend" : "On-Device AI (Free)"}
              </span>
            </div>

            <label className="settings-field">
              <span className="settings-label">API Base URL (leave blank for same-origin)</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  id="input-api-base-url"
                  type="url"
                  className="studio-input is-mono"
                  placeholder="https://xxxx.trycloudflare.com or http://127.0.0.1:8000"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                />
                <button
                  id="btn-test-backend"
                  type="button"
                  className="ui-btn is-sm"
                  onClick={handleTestBackend}
                  disabled={testingBackend}
                >
                  <RefreshCw size={13} />
                  {testingBackend ? "Testing..." : "Test"}
                </button>
              </div>
            </label>

            {backendConnected && backendHealth ? (
              <p className="settings-hint">
                API v{backendHealth.version} · {backendHealth.yamaha_voices} voices ·{" "}
                {backendHealth.ffmpeg_available ? "ffmpeg OK" : "no ffmpeg"} ·{" "}
                {backendHealth.demucs_available ? "Demucs OK" : "DSP fallback"} ·{" "}
                {backendHealth.basic_pitch_onnx_available ? "Basic Pitch OK" : "ONNX fallback"}
              </p>
            ) : (
              <p className="settings-hint">
                {backendError
                  ? `Offline (${backendError}). On-Device AI (Basic Pitch ONNX + 10-stem DSP), Web MIDI, MIDI Map, and SFF2 editing/export remain active.`
                  : "On-Device AI runs Basic Pitch ONNX & 10-stem DSP free right on this device. Optionally connect a free Colab GPU or local backend URL below."}
              </p>
            )}

            <div
              id="card-colab-free-gpu"
              style={{
                background: "var(--bg-chassis)",
                border: "1px solid rgba(34, 197, 94, 0.28)",
                borderRadius: "var(--radius-sm)",
                padding: "10px",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div className="settings-group-head">
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--text-primary)",
                  }}
                >
                  Optional Free GPU Backend (Demucs + YouTube)
                </span>
                <span className="ui-badge is-emerald">Free</span>
              </div>
              <p className="settings-hint">
                Launch a free Google Colab T4 GPU backend for{" "}
                <strong style={{ color: "var(--text-primary)" }}>Demucs htdemucs_6s</strong>{" "}
                and{" "}
                <strong style={{ color: "var(--text-primary)" }}>yt-dlp</strong>{" "}
                YouTube links — zero account or paid API required for Cloudflare Tunnel. Paste the printed{" "}
                <code>https://*.trycloudflare.com</code> URL above and tap Test.
              </p>
              <div>
                <a
                  id="link-colab-free-backend"
                  href={COLAB_BACKEND_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ui-btn is-emerald is-sm"
                  style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <ExternalLink size={13} />
                  Open Free Colab Notebook
                </a>
              </div>
            </div>
          </section>

          {/* Optional Custom Free Piped / Invidious Mirror */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <Globe size={13} />
                Free Piped / Invidious Mirror (Optional)
              </h3>
              <span className={`ui-badge ${pipedUrl ? "is-emerald" : ""}`}>
                {pipedUrl ? "Custom Mirror" : "Default Mirrors"}
              </span>
            </div>

            <label className="settings-field">
              <span className="settings-label">Custom Free Piped/Invidious Mirror URL</span>
              <input
                id="input-piped-url"
                type="url"
                className="studio-input is-mono"
                placeholder="https://api.piped.private.coffee (optional)"
                autoComplete="off"
                value={pipedDraft}
                onChange={(e) => {
                  setPipedDraft(e.target.value);
                  if (pipedFeedback) setPipedFeedback(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSavePipedUrl(pipedDraft);
                  }
                }}
              />
            </label>

            <div className="settings-row">
              <span className="settings-hint">
                {pipedFeedback ??
                  "Tried first by the on-device link fetcher (saved locally under psr_sx920_piped_url)."}
              </span>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                {(pipedDraft || pipedUrl) && (
                  <button
                    id="btn-clear-piped-url"
                    type="button"
                    className="ui-btn is-danger is-sm"
                    onClick={() => handleSavePipedUrl("")}
                  >
                    Clear
                  </button>
                )}
                <button
                  id="btn-save-piped-url"
                  type="button"
                  className="ui-btn is-primary is-sm"
                  onClick={() => handleSavePipedUrl(pipedDraft)}
                >
                  Save
                </button>
              </div>
            </div>
          </section>

          {/* Optional Gemini API Key */}
          <section className="settings-group">
            <div className="settings-group-head">
              <h3 className="settings-group-title">
                <KeyRound size={13} />
                Gemini API Key (Optional)
              </h3>
              <span className={`ui-badge ${geminiApiKey ? "is-cyan" : ""}`}>
                {geminiApiKey ? "Saved Locally" : "Optional"}
              </span>
            </div>

            <div style={{ display: "flex", gap: 6 }}>
              <input
                id="input-gemini-key"
                type={showKey ? "text" : "password"}
                className="studio-input is-mono"
                placeholder="AIza... (stored only in this browser)"
                autoComplete="off"
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
              />
              <button
                id="btn-toggle-gemini-vis"
                type="button"
                className="header-icon-btn"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? "Hide API key" : "Show API key"}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>

            <div className="settings-row">
              <span className="settings-hint">
                Stored strictly in browser localStorage; never bundled or logged.
              </span>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                {keyDraft && (
                  <button
                    id="btn-clear-gemini-key"
                    type="button"
                    className="ui-btn is-danger is-sm"
                    onClick={() => {
                      setKeyDraft("");
                      onSaveGeminiApiKey("");
                    }}
                  >
                    Clear
                  </button>
                )}
                <button
                  id="btn-save-gemini-key"
                  type="button"
                  className="ui-btn is-primary is-sm"
                  onClick={() => onSaveGeminiApiKey(keyDraft)}
                >
                  Save
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
