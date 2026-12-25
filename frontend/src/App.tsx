import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkHealth,
  getApiBaseUrl,
  getGeminiApiKey,
  getSavedOutputMode,
  listProjects,
  setApiBaseUrl,
  setGeminiApiKey,
  setSavedOutputMode,
  type HealthResponse,
  type OutputMode,
  type ProjectSummary,
} from "./api/client";
import { MidiExplorerView } from "./components/MidiExplorer/MidiExplorerView";
import { LibraryView } from "./components/Library/LibraryView";
import { SettingsDrawer } from "./components/Shell/SettingsDrawer";
import { StudioShell, type StudioTab } from "./components/Shell/StudioShell";
import { SimulatorView } from "./components/Simulator/SimulatorView";
import { WizardView } from "./components/Wizard/WizardView";
import { loadCatalog } from "./data/midiCatalog";
import { ArrangerEngine } from "./engine/arrangerClock";
import { parseMidi, parseSff2 } from "./engine/sff2Parser";
import {
  spessaAudioEngine,
  type AudioEngineState,
} from "./engine/spessaAudioEngine";
import {
  XG_SYSTEM_ON_SYSEX_BYTES,
  hexToBytes,
  type ArrangerTelemetry,
  type ChordRecognitionMode,
  type StyleDocument,
} from "./engine/types";
import { webMidiEngine, type WebMidiState } from "./engine/webMidiEngine";

const SAMPLE_FILES: Record<"worship" | "indian", string> = {
  worship: "WorshipBallad_4_4.S920.sty",
  indian: "IndianDevotional_6_8.S920.sty",
};

function getBaseUrl(): string {
  const base = import.meta.env.BASE_URL ?? "./";
  return base.endsWith("/") ? base : `${base}/`;
}

function replayStyleSetupToSink(
  style: StyleDocument,
  sink: typeof spessaAudioEngine | typeof webMidiEngine
): void {
  if (style.prologue_sysex.length > 0) {
    for (const sx of style.prologue_sysex) {
      const bytes = hexToBytes(sx);
      if (bytes.length > 0) sink.sysex(bytes);
    }
  } else {
    sink.sysex(XG_SYSTEM_ON_SYSEX_BYTES);
  }
  for (const ch of style.channels) {
    sink.setupChannel(ch.channel, {
      msb: ch.msb,
      lsb: ch.lsb,
      pc_midi: ch.pc_midi,
      volume: ch.volume,
      pan: ch.pan,
      expression: ch.expression,
      reverb: ch.reverb,
      chorus: ch.chorus,
      variation: ch.variation,
      is_drum: ch.is_drum,
      voice_name: ch.voice_name,
    });
  }
}

export function App() {
  const engineRef = useRef<ArrangerEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new ArrangerEngine({ chordMode: "fingered_on_bass" });
  }
  const engine = engineRef.current;

  const [activeTab, setActiveTab] = useState<StudioTab>("play");
  const [isWideEditor, setIsWideEditor] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [outputMode, setOutputMode] = useState<OutputMode>(() => getSavedOutputMode());
  const [chordMode, setChordMode] = useState<ChordRecognitionMode>("fingered_on_bass");
  const [midiState, setMidiState] = useState<WebMidiState>(() => webMidiEngine.getState());
  const [audioState, setAudioState] = useState<AudioEngineState>(() =>
    spessaAudioEngine.getState()
  );
  const [telemetry, setTelemetry] = useState<ArrangerTelemetry>(() =>
    engine.getTelemetry()
  );

  const [activeStyle, setActiveStyle] = useState<StyleDocument | null>(null);
  const [activeRawBytes, setActiveRawBytes] = useState<Uint8Array | null>(null);
  const [activeSampleKey, setActiveSampleKey] = useState<"worship" | "indian" | "custom" | null>(null);
  const [loadingSample, setLoadingSample] = useState(false);

  const [apiBaseUrl, setApiBaseUrlState] = useState<string>(() => getApiBaseUrl());
  const [backendConnected, setBackendConnected] = useState(false);
  const [backendHealth, setBackendHealth] = useState<HealthResponse | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [geminiKey, setGeminiKeyState] = useState<string>(() => getGeminiApiKey());
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  const activeStyleRef = useRef<StyleDocument | null>(null);
  activeStyleRef.current = activeStyle;

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  const refreshProjects = useCallback(
    async (baseOverride?: string) => {
      try {
        const items = await listProjects(baseOverride ?? apiBaseUrl);
        setProjects(items);
      } catch {
        // Keep current list on transient error.
      }
    },
    [apiBaseUrl]
  );

  const probeBackend = useCallback(
    async (baseUrl: string, showToast = false) => {
      const res = await checkHealth(baseUrl);
      setBackendConnected(res.connected);
      setBackendHealth(res.health);
      setBackendError(res.error);
      if (res.connected) {
        await refreshProjects(baseUrl);
        if (showToast) notify("Connected to Python AI Backend.");
      } else {
        setProjects([]);
        if (showToast) notify("Backend unreachable — Static Mobile Mode active.");
      }
    },
    [refreshProjects, notify]
  );

  // Sync ArrangerEngine sinks whenever outputMode changes.
  useEffect(() => {
    const useBrowser = outputMode === "browser" || outputMode === "both";
    const useMidi = outputMode === "midi" || outputMode === "both";

    engine.removeSink(spessaAudioEngine);
    engine.removeSink(webMidiEngine);

    if (useBrowser) {
      engine.addSink(spessaAudioEngine);
      if (activeStyleRef.current) replayStyleSetupToSink(activeStyleRef.current, spessaAudioEngine);
    } else {
      spessaAudioEngine.allNotesOff();
    }

    if (useMidi) {
      engine.addSink(webMidiEngine);
      if (activeStyleRef.current) replayStyleSetupToSink(activeStyleRef.current, webMidiEngine);
    } else {
      webMidiEngine.allNotesOff();
    }

    return () => {
      engine.removeSink(spessaAudioEngine);
      engine.removeSink(webMidiEngine);
    };
  }, [engine, outputMode]);

  // Subscribe to telemetry, audio state, Web MIDI state, left-hand chords & bootstrap catalog/backend.
  useEffect(() => {
    const unsubTel = engine.onTelemetry(setTelemetry);
    const unsubAudio = spessaAudioEngine.onStateChange(setAudioState);
    const unsubMidi = webMidiEngine.onStateChange(setMidiState);
    const unsubLh = webMidiEngine.onLeftHandNotesChange((notes) => {
      if (notes.length > 0) {
        engine.setChord(notes);
      }
    });

    void loadCatalog().catch((err) => {
      notify(`MIDI catalog warning: ${err instanceof Error ? err.message : String(err)}`);
    });

    void probeBackend(getApiBaseUrl(), false);

    return () => {
      unsubTel();
      unsubAudio();
      unsubMidi();
      unsubLh();
      engine.stop();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [engine, probeBackend, notify]);

  // Load built-in sample `.S920.sty` cleanly on mount so OLED shows real data immediately.
  const handleLoadSample = useCallback(
    async (key: "worship" | "indian", switchToPlay = false) => {
      const filename = SAMPLE_FILES[key];
      setLoadingSample(true);
      try {
        const res = await fetch(`${getBaseUrl()}samples/${filename}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const doc = parseSff2(bytes);
        setActiveStyle(doc);
        setActiveRawBytes(bytes);
        setActiveSampleKey(key);
        engine.loadStyle(doc);
        if (switchToPlay) setActiveTab("play");
        notify(`Loaded ${doc.name}`);
      } catch (err) {
        notify(`Failed to load ${filename}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoadingSample(false);
      }
    },
    [engine, notify]
  );

  useEffect(() => {
    void handleLoadSample("worship", false);
  }, [handleLoadSample]);

  const handleImportFile = useCallback(
    async (file: File, switchToPlay = false) => {
      try {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const lower = file.name.toLowerCase();
        const doc =
          lower.endsWith(".mid") || lower.endsWith(".midi")
            ? parseMidi(bytes, file.name.replace(/\.(mid|midi)$/i, ""))
            : parseSff2(bytes);
        setActiveStyle(doc);
        setActiveRawBytes(lower.endsWith(".sty") ? bytes : null);
        setActiveSampleKey("custom");
        engine.loadStyle(doc);
        if (switchToPlay) setActiveTab("play");
        notify(`Imported ${doc.name}`);
      } catch (err) {
        notify(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [engine, notify]
  );

  const handleEnsureAudio = useCallback(() => {
    if (outputMode === "browser" || outputMode === "both") {
      spessaAudioEngine.unlockAudio();
    }
  }, [outputMode]);

  const handleChangeOutputMode = useCallback((mode: OutputMode) => {
    setOutputMode(mode);
    setSavedOutputMode(mode);
  }, []);

  const handleChangeChordMode = useCallback(
    (mode: ChordRecognitionMode) => {
      setChordMode(mode);
      engine.setChordMode(mode);
    },
    [engine]
  );

  const handleOpenInPlayDeck = useCallback(
    (style: StyleDocument, rawStyBytes?: Uint8Array) => {
      setActiveStyle(style);
      setActiveRawBytes(rawStyBytes ?? null);
      setActiveSampleKey("custom");
      engine.loadStyle(style);
      setActiveTab("play");
      notify(`Loaded "${style.name}" in Play Deck.`);
    },
    [engine, notify]
  );

  const handleAuditionVoice = useCallback(
    (v: { name: string; msb: number; lsb: number; pc_midi: number; is_drum?: boolean }) => {
      if (outputMode === "browser" || outputMode === "both") {
        void spessaAudioEngine.auditionVoice(v, Boolean(v.is_drum));
      }
      if (outputMode === "midi" || outputMode === "both") {
        webMidiEngine.auditionVoice(v, Boolean(v.is_drum));
      }
    },
    [outputMode]
  );

  const handleAuditionDrumNote = useCallback(
    (
      kit: { name: string; msb: number; lsb: number; pc_midi: number },
      noteNum: number,
      velocity = 110
    ) => {
      if (outputMode === "browser" || outputMode === "both") {
        void spessaAudioEngine.auditionDrumNote(kit, noteNum, velocity);
      }
      if (outputMode === "midi" || outputMode === "both") {
        webMidiEngine.auditionDrumNote(kit, noteNum, velocity);
      }
    },
    [outputMode]
  );

  return (
    <>
      <StudioShell
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        isWideEditor={isWideEditor}
        onToggleWideEditor={() => setIsWideEditor((prev) => !prev)}
        onOpenSettings={() => setSettingsOpen(true)}
        midiState={midiState}
        audioState={audioState}
        toastMessage={toast}
      >
        {activeTab === "play" && (
          <SimulatorView
            engine={engine}
            telemetry={telemetry}
            activeStyle={activeStyle}
            activeSampleKey={activeSampleKey}
            loadingSample={loadingSample}
            onLoadSample={(key) => void handleLoadSample(key, false)}
            onImportFile={(file) => void handleImportFile(file, false)}
            outputMode={outputMode}
            chordMode={chordMode}
            leftHandNotes={midiState.leftHandNotes}
            onEnsureAudio={handleEnsureAudio}
          />
        )}

        {activeTab === "create" && (
          <WizardView
            apiBaseUrl={apiBaseUrl}
            backendConnected={backendConnected}
            geminiApiKey={geminiKey}
            isWideEditor={isWideEditor}
            onToggleWideEditor={() => setIsWideEditor((prev) => !prev)}
            onOpenInPlayDeck={handleOpenInPlayDeck}
            outputMode={outputMode}
            midiConnected={midiState.connected && Boolean(midiState.selectedOutputId)}
            selectedProjectId={selectedProjectId}
            onProjectChanged={() => void refreshProjects()}
          />
        )}

        {activeTab === "midimap" && (
          <MidiExplorerView
            onAuditionVoice={handleAuditionVoice}
            onAuditionDrumNote={handleAuditionDrumNote}
            outputMode={outputMode}
          />
        )}

        {activeTab === "library" && (
          <LibraryView
            activeStyle={activeStyle}
            activeRawBytes={activeRawBytes}
            backendConnected={backendConnected}
            apiBaseUrl={apiBaseUrl}
            projects={projects}
            onRefreshProjects={refreshProjects}
            onOpenProjectInWizard={(projectId) => {
              setSelectedProjectId(projectId);
              setActiveTab("create");
            }}
            onLoadSampleToPlay={(key) => handleLoadSample(key, true)}
            onImportFileToPlay={(file) => handleImportFile(file, true)}
            onNotify={notify}
          />
        )}
      </StudioShell>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        outputMode={outputMode}
        onChangeOutputMode={handleChangeOutputMode}
        midiState={midiState}
        onConnectMidi={() => {
          void webMidiEngine.connect(true).then((st) => {
            if (st.connected && st.selectedOutputId) {
              notify("PSR-SX920 MIDI connected.");
            } else if (st.error) {
              notify(st.error);
            }
          });
        }}
        onDisconnectMidi={() => {
          webMidiEngine.disconnect();
          notify("MIDI disconnected.");
        }}
        onSelectMidiOutput={(id) => webMidiEngine.selectOutput(id)}
        onSelectMidiInput={(id) => webMidiEngine.selectInput(id)}
        onSendXgOn={() => {
          webMidiEngine.sendXgSystemOn();
          notify("Sent XG System On SysEx.");
        }}
        splitPoint={midiState.splitPoint}
        onChangeSplitPoint={(note) => webMidiEngine.setSplitPoint(note)}
        chordMode={chordMode}
        onChangeChordMode={handleChangeChordMode}
        thruEnabled={midiState.thruEnabled}
        onToggleThru={(enabled) => webMidiEngine.setThruEnabled(enabled)}
        audioState={audioState}
        onLoadDefaultSf3={() => void spessaAudioEngine.initSoundFont()}
        onLoadCustomSf={(file) => void spessaAudioEngine.loadCustomSoundFont(file)}
        onChangeMasterVolume={(vol) => spessaAudioEngine.setMasterVolume(vol)}
        apiBaseUrl={apiBaseUrl}
        backendConnected={backendConnected}
        backendHealth={backendHealth}
        backendError={backendError}
        onSaveAndTestBackend={async (url) => {
          const normalized = setApiBaseUrl(url);
          setApiBaseUrlState(normalized);
          await probeBackend(normalized, true);
        }}
        geminiApiKey={geminiKey}
        onSaveGeminiApiKey={(key) => {
          const saved = setGeminiApiKey(key);
          setGeminiKeyState(saved);
          notify(saved ? "Gemini API key saved locally." : "Gemini API key cleared.");
        }}
      />
    </>
  );
}
