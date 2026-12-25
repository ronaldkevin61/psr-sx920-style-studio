import type { ReactNode } from "react";
import {
  FolderOpen,
  Keyboard,
  Maximize2,
  Minimize2,
  Piano,
  Play,
  Settings,
  Sparkles,
} from "lucide-react";
import type { AudioEngineState } from "../../engine/spessaAudioEngine";
import type { WebMidiState } from "../../engine/webMidiEngine";

export type StudioTab = "create" | "play" | "midimap" | "library";

export interface StudioShellProps {
  activeTab: StudioTab;
  onSelectTab: (tab: StudioTab) => void;
  isWideEditor: boolean;
  onToggleWideEditor: () => void;
  onOpenSettings: () => void;
  midiState: WebMidiState;
  audioState: AudioEngineState;
  backendConnected?: boolean;
  toastMessage?: string | null;
  children: ReactNode;
}

const NAV_ITEMS: ReadonlyArray<{
  id: StudioTab;
  domId: string;
  label: string;
  icon: typeof Play;
}> = [
  { id: "create", domId: "tab-create", label: "Create", icon: Sparkles },
  { id: "play", domId: "tab-play", label: "Play", icon: Play },
  { id: "midimap", domId: "tab-midimap", label: "MIDI Map", icon: Keyboard },
  { id: "library", domId: "tab-library", label: "Library", icon: FolderOpen },
];

export function StudioShell({
  activeTab,
  onSelectTab,
  isWideEditor,
  onToggleWideEditor,
  onOpenSettings,
  midiState,
  audioState,
  backendConnected = false,
  toastMessage,
  children,
}: StudioShellProps) {
  const midiReady = midiState.connected && Boolean(midiState.selectedOutputId);
  const midiTone = midiReady
    ? "is-emerald"
    : midiState.connected
      ? "is-amber"
      : "";
  const midiText = midiReady
    ? "MIDI"
    : midiState.connected
      ? "NO PORT"
      : "MIDI";

  const audioTone =
    audioState.status === "ready"
      ? "is-cyan"
      : audioState.status === "loading"
        ? "is-amber"
        : audioState.status === "error"
          ? "is-rose"
          : audioState.status === "fallback"
            ? "is-emerald"
            : "";

  const audioText =
    audioState.status === "ready"
      ? "SF3"
      : audioState.status === "loading"
        ? `${Math.round(audioState.progressRatio * 100)}%`
        : audioState.status === "fallback"
          ? "SYNTH"
          : audioState.status === "error"
            ? "ERR"
            : "AUDIO";

  const aiModeLabel = backendConnected ? "Full AI Backend" : "On-Device AI (Free)";
  const aiModeShort = backendConnected ? "FULL" : "AI";
  const aiModeTone = backendConnected ? "is-cyan" : "is-emerald";

  return (
    <div className="studio-viewport">
      <div className={`studio-shell${isWideEditor ? " is-wide" : ""}`}>
        <header className="studio-header">
          <div className="studio-brand">
            <span className="studio-brand-mark" aria-hidden="true">
              <Piano size={14} strokeWidth={2.1} />
            </span>
            <div className="studio-brand-text">
              <span className="studio-brand-title">PSR-SX920</span>
              <span className="studio-brand-sub">Style Studio</span>
            </div>
          </div>

          <div className="studio-header-actions">
            <button
              id="pill-ai-mode"
              type="button"
              className={`status-pill ${aiModeTone}`}
              onClick={onOpenSettings}
              aria-label={aiModeLabel}
              title={aiModeLabel}
            >
              <span className="status-dot" aria-hidden="true" />
              <span className="status-pill-label">{aiModeShort}</span>
            </button>

            <button
              id="pill-midi-status"
              type="button"
              className={`status-pill ${midiTone}`}
              onClick={onOpenSettings}
              title={
                midiReady
                  ? `Hardware MIDI connected${midiState.sysexEnabled ? " (SysEx ON)" : ""}`
                  : "Configure Web MIDI connection"
              }
            >
              <span className="status-dot" aria-hidden="true" />
              <span className="status-pill-label">{midiText}</span>
            </button>

            <button
              id="pill-audio-status"
              type="button"
              className={`status-pill ${audioTone}`}
              onClick={onOpenSettings}
              title={`Audio Engine: ${audioState.activeSoundFontName}`}
            >
              <span className="status-dot" aria-hidden="true" />
              <span className="status-pill-label">{audioText}</span>
            </button>

            <button
              id="toggle-wide-mode"
              type="button"
              className={`header-icon-btn studio-expand-btn${isWideEditor ? " is-active" : ""}`}
              onClick={onToggleWideEditor}
              aria-pressed={isWideEditor}
              title={isWideEditor ? "Switch to compact mobile frame" : "Expand to wide studio console"}
            >
              {isWideEditor ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              <span>{isWideEditor ? "Compact" : "Expand"}</span>
            </button>

            <button
              id="btn-open-settings"
              type="button"
              className="header-icon-btn"
              onClick={onOpenSettings}
              aria-label="Open Studio Settings"
              title={`Settings · ${aiModeLabel}`}
            >
              <Settings size={15} />
            </button>
          </div>
        </header>

        <main className="studio-main" id={`panel-${activeTab}`}>
          {children}
        </main>

        {toastMessage && (
          <div className="studio-toast" role="status" aria-live="polite">
            {toastMessage}
          </div>
        )}

        <nav className="studio-bottom-nav" aria-label="Studio Sections">
          {NAV_ITEMS.map(({ id, domId, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                id={domId}
                type="button"
                className={`nav-tab${active ? " is-active" : ""}`}
                onClick={() => onSelectTab(id)}
                aria-current={active ? "page" : undefined}
              >
                <Icon size={17} strokeWidth={active ? 2.2 : 1.8} />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
