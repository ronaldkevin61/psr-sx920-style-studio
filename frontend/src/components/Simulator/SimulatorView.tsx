import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  FileUp,
  Minus,
  Play,
  Plus,
  Square,
  Timer,
} from "lucide-react";
import type { OutputMode } from "../../api/client";
import type { ArrangerEngine } from "../../engine/arrangerClock";
import { makeActiveChord, recognizeChord } from "../../engine/casmTransposer";
import {
  CANONICAL_CHANNEL_NAMES,
  CHORD_TYPES,
  NOTE_NAMES,
  STYLE_CHANNELS,
  type ActiveChord,
  type ArrangerTelemetry,
  type ChannelMixState,
  type ChordRecognitionMode,
  type ChordType,
  type StyleDocument,
} from "../../engine/types";

export interface SimulatorViewProps {
  engine: ArrangerEngine;
  telemetry: ArrangerTelemetry;
  activeStyle: StyleDocument | null;
  activeSampleKey: "worship" | "indian" | "custom" | null;
  loadingSample: boolean;
  onLoadSample: (key: "worship" | "indian") => void;
  onImportFile: (file: File) => void;
  outputMode: OutputMode;
  chordMode: ChordRecognitionMode;
  leftHandNotes: number[];
  onEnsureAudio: () => void;
}

interface QuickChordPad {
  id: string;
  label: string;
  chord: ActiveChord;
}

const QUICK_CHORD_PADS: readonly QuickChordPad[] = [
  { id: "chord-pad-C", label: "C", chord: makeActiveChord(0, "Maj", 0) },
  { id: "chord-pad-Dm", label: "Dm", chord: makeActiveChord(2, "min", 2) },
  { id: "chord-pad-Em", label: "Em", chord: makeActiveChord(4, "min", 4) },
  { id: "chord-pad-F", label: "F", chord: makeActiveChord(5, "Maj", 5) },
  { id: "chord-pad-G", label: "G", chord: makeActiveChord(7, "Maj", 7) },
  { id: "chord-pad-Am", label: "Am", chord: makeActiveChord(9, "min", 9) },
  { id: "chord-pad-Bb", label: "Bb", chord: makeActiveChord(10, "Maj", 10) },
  { id: "chord-pad-F-A", label: "F/A", chord: makeActiveChord(5, "Maj", 9) },
  { id: "chord-pad-G7", label: "G7", chord: makeActiveChord(7, "7th", 7) },
  { id: "chord-pad-Csus4", label: "Csus4", chord: makeActiveChord(0, "sus4", 0) },
];

const INTRO_SECTIONS = [
  { name: "Intro A", label: "INTRO I", id: "btn-sec-intro-a" },
  { name: "Intro B", label: "INTRO II", id: "btn-sec-intro-b" },
  { name: "Intro C", label: "INTRO III", id: "btn-sec-intro-c" },
] as const;

const MAIN_SECTIONS = [
  { name: "Main A", label: "MAIN A", id: "btn-sec-main-a" },
  { name: "Main B", label: "MAIN B", id: "btn-sec-main-b" },
  { name: "Main C", label: "MAIN C", id: "btn-sec-main-c" },
  { name: "Main D", label: "MAIN D", id: "btn-sec-main-d" },
] as const;

const ENDING_SECTIONS = [
  { name: "Ending A", label: "END I", id: "btn-sec-ending-a" },
  { name: "Ending B", label: "END II", id: "btn-sec-ending-b" },
  { name: "Ending C", label: "END III", id: "btn-sec-ending-c" },
] as const;

// 2-octave left-hand keyboard: C2 (36) .. B3 (59) in standard MIDI numbering.
const WHITE_KEYS = [
  { midi: 36, label: "C2" },
  { midi: 38, label: "D" },
  { midi: 40, label: "E" },
  { midi: 41, label: "F" },
  { midi: 43, label: "G" },
  { midi: 45, label: "A" },
  { midi: 47, label: "B" },
  { midi: 48, label: "C3" },
  { midi: 50, label: "D" },
  { midi: 52, label: "E" },
  { midi: 53, label: "F" },
  { midi: 55, label: "G" },
  { midi: 57, label: "A" },
  { midi: 59, label: "B" },
];

// Positioned cleanly over the 14 white keys (each white key = 100/14 %).
const BLACK_KEYS = [
  { midi: 37, afterWhiteIdx: 0 },
  { midi: 39, afterWhiteIdx: 1 },
  { midi: 42, afterWhiteIdx: 3 },
  { midi: 44, afterWhiteIdx: 4 },
  { midi: 46, afterWhiteIdx: 5 },
  { midi: 49, afterWhiteIdx: 7 },
  { midi: 51, afterWhiteIdx: 8 },
  { midi: 54, afterWhiteIdx: 10 },
  { midi: 56, afterWhiteIdx: 11 },
  { midi: 58, afterWhiteIdx: 12 },
];

function midiToLabel(midi: number): string {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

export function SimulatorView({
  engine,
  telemetry,
  activeStyle,
  activeSampleKey,
  loadingSample,
  onLoadSample,
  onImportFile,
  outputMode,
  chordMode,
  leftHandNotes,
  onEnsureAudio,
}: SimulatorViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pickerRoot, setPickerRoot] = useState(0);
  const [pickerType, setPickerType] = useState<ChordType>("Maj7");
  const [dynamics, setDynamics] = useState(127);
  const [latchMode, setLatchMode] = useState(false);
  const [heldTouchNotes, setHeldTouchNotes] = useState<number[]>([]);
  const [mixState, setMixState] = useState<Record<number, ChannelMixState>>(() =>
    Object.fromEntries(
      STYLE_CHANNELS.map((ch) => [
        ch,
        { muted: false, solo: false, volume: 100, pan: 64 },
      ])
    )
  );

  // Sync mixer defaults cleanly when a new StyleDocument loads.
  useEffect(() => {
    if (!activeStyle) return;
    const next: Record<number, ChannelMixState> = {};
    for (const ch of STYLE_CHANNELS) {
      const chSetup = activeStyle.channels.find((c) => c.channel === ch);
      next[ch] = {
        muted: false,
        solo: false,
        volume: chSetup?.volume ?? 100,
        pan: chSetup?.pan ?? 64,
      };
    }
    setMixState(next);
  }, [activeStyle]);

  const availableSections = useMemo(() => {
    const set = new Set<string>();
    for (const s of activeStyle?.sections ?? []) {
      if (s.name !== "SInt") set.add(s.name);
    }
    return set;
  }, [activeStyle]);

  const hwNotesSet = useMemo(() => new Set(leftHandNotes), [leftHandNotes]);
  const heldSet = useMemo(() => new Set(heldTouchNotes), [heldTouchNotes]);

  const sectionButtonClass = (secName: string, isSpecial = false): string => {
    const isActive = telemetry.activeSection === secName;
    const isQueued = telemetry.queuedSection === secName;
    if (isQueued) return "hw-btn is-amber";
    if (isActive) {
      if (isSpecial || secName.startsWith("Fill In") || secName.startsWith("Intro")) {
        return "hw-btn is-amber";
      }
      return "hw-btn is-cyan";
    }
    return "hw-btn";
  };

  const handleStartStop = () => {
    onEnsureAudio();
    if (telemetry.state === "playing" || telemetry.state === "sync_wait") {
      engine.stop();
    } else {
      engine.start();
    }
  };

  const handleSelectChordPad = (chord: ActiveChord) => {
    onEnsureAudio();
    engine.setChord(chord);
  };

  const handlePianoDown = (midi: number) => {
    onEnsureAudio();
    if (latchMode) {
      setHeldTouchNotes((prev) => {
        const next = prev.includes(midi)
          ? prev.filter((n) => n !== midi)
          : [...prev, midi].sort((a, b) => a - b);
        if (next.length > 0) {
          engine.setChord(recognizeChord(next, chordMode) ?? makeActiveChord(midi % 12, "Maj", midi % 12));
        }
        return next;
      });
      return;
    }

    setHeldTouchNotes((prev) => {
      const next = prev.includes(midi) ? prev : [...prev, midi].sort((a, b) => a - b);
      const chord = recognizeChord(next, chordMode) ?? makeActiveChord(midi % 12, "Maj", midi % 12);
      engine.setChord(chord);
      return next;
    });
  };

  const handlePianoUp = (midi: number) => {
    if (latchMode) return;
    setHeldTouchNotes((prev) => prev.filter((n) => n !== midi));
  };

  const updateMix = (ch: number, patch: Partial<ChannelMixState>) => {
    setMixState((prev) => ({
      ...prev,
      [ch]: { ...(prev[ch] ?? { muted: false, solo: false, volume: 100, pan: 64 }), ...patch },
    }));
    engine.setChannelMix(ch, patch);
  };

  const barDisplay = String(telemetry.bar).padStart(3, "0");
  const totalBarsDisplay = String(telemetry.totalBars).padStart(3, "0");
  const meterLabel = activeStyle
    ? `${activeStyle.time_sig_num}/${activeStyle.time_sig_denom}`
    : "4/4";
  const outputBadge =
    outputMode === "browser" ? "BROWSER" : outputMode === "midi" ? "USB MIDI" : "DUAL OUT";

  return (
    <div className="sim-layout">
      {/* LEFT COLUMN (OLED + Transport + Sections + OTS) */}
      <div className="sim-col">
        {/* Quick-load sample selector */}
        <div className="sample-strip" role="group" aria-label="Sample Styles">
          <button
            id="btn-load-worship"
            type="button"
            className={`sample-chip${activeSampleKey === "worship" ? " is-active" : ""}`}
            onClick={() => onLoadSample("worship")}
            disabled={loadingSample}
          >
            Worship Ballad 4/4
          </button>
          <button
            id="btn-load-indian"
            type="button"
            className={`sample-chip${activeSampleKey === "indian" ? " is-active" : ""}`}
            onClick={() => onLoadSample("indian")}
            disabled={loadingSample}
          >
            Indian Devotional 6/8
          </button>
          <button
            id="btn-import-style-sim"
            type="button"
            className={`sample-chip${activeSampleKey === "custom" ? " is-active" : ""}`}
            onClick={() => fileInputRef.current?.click()}
            title="Import a Yamaha .sty or SMF .mid file"
          >
            <FileUp size={13} />
            Import
          </button>
          <input
            ref={fileInputRef}
            id="input-import-style-sim"
            type="file"
            accept=".sty,.s920.sty,.mid,.midi"
            className="hidden-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onImportFile(file);
              e.target.value = "";
            }}
          />
        </div>

        {/* Hardware OLED Readout */}
        <section id="oled-display" className="oled-bezel" aria-label="Arranger OLED Display">
          <div className="oled-screen">
            <div className="oled-top-row">
              <span id="oled-style-name" className="oled-style-name">
                {activeStyle ? activeStyle.name : loadingSample ? "Loading style..." : "No Style Loaded"}
              </span>
              <span className="oled-output-tag">{outputBadge}</span>
            </div>

            <div className="oled-metrics">
              <div className="oled-cell">
                <span className="oled-cell-label">Chord</span>
                <span id="oled-chord" className="oled-chord-val">
                  {telemetry.activeChord.name}
                </span>
                <span className="oled-sub-val">{telemetry.activeChord.typeName}</span>
              </div>

              <div className="oled-cell">
                <span className="oled-cell-label">Tempo</span>
                <span id="oled-bpm" className="oled-num-val">
                  {Math.round(telemetry.bpm)}
                </span>
                <span id="oled-meter" className="oled-sub-val">
                  {meterLabel}
                </span>
              </div>

              <div className="oled-cell" style={{ textAlign: "right" }}>
                <span className="oled-cell-label">Bar : Beat</span>
                <span id="oled-bar-beat" className="oled-num-val">
                  {barDisplay}:{telemetry.beat}
                </span>
                <span className="oled-sub-val">/{totalBarsDisplay}</span>
              </div>
            </div>

            <div className="oled-status-row">
              <div className="oled-section-pills">
                <span
                  id="oled-state-pill"
                  className={`oled-led-pill${
                    telemetry.state === "playing"
                      ? " is-playing"
                      : telemetry.state === "sync_wait"
                        ? " is-sync"
                        : ""
                  }`}
                >
                  {telemetry.state === "playing"
                    ? "PLAY"
                    : telemetry.state === "sync_wait"
                      ? "SYNC WAIT"
                      : "STOP"}
                </span>

                <span id="oled-active-section" className="oled-led-pill">
                  {telemetry.activeSection}
                </span>

                {telemetry.queuedSection && (
                  <span id="oled-queued-section" className="oled-led-pill is-queued">
                    → {telemetry.queuedSection}
                  </span>
                )}
              </div>

              <div className="oled-mini-leds" aria-label="Channel activity LEDs">
                {STYLE_CHANNELS.map((ch, idx) => {
                  const val = Math.max(0, Math.min(1, telemetry.channelMeters[idx] ?? 0));
                  return (
                    <div key={ch} className="oled-led-col" title={`Ch ${ch + 1} ${CANONICAL_CHANNEL_NAMES[ch]}`}>
                      <div
                        className={`oled-led-bar${idx < 2 ? " is-drum" : ""}`}
                        style={{ height: `${Math.round(val * 100)}%` }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {leftHandNotes.length > 0 && (
              <div className="oled-lh-strip">
                <span>MIDI IN LH:</span>
                <span>{leftHandNotes.map(midiToLabel).join(" · ")}</span>
              </div>
            )}
          </div>
        </section>

        {/* Transport & Section Controls */}
        <section className="console-panel" aria-label="Transport and Style Sections">
          <div className="transport-grid">
            <button
              id="btn-sync-start"
              type="button"
              className={`hw-btn is-primary-start${telemetry.syncStart ? " is-amber" : ""}`}
              onClick={() => {
                onEnsureAudio();
                engine.toggleSyncStart();
              }}
              aria-pressed={telemetry.syncStart}
            >
              <span>SYNC</span>
              <span className="hw-btn-led" aria-hidden="true" />
            </button>

            <button
              id="btn-start-stop"
              type="button"
              className={`hw-btn is-primary-start${telemetry.state === "playing" ? " is-rose" : " is-emerald"}`}
              onClick={handleStartStop}
              disabled={!activeStyle}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {telemetry.state === "playing" ? <Square size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
                {telemetry.state === "playing" ? "STOP" : "START"}
              </span>
              <span className="hw-btn-led" aria-hidden="true" />
            </button>

            <button
              id="btn-auto-fill"
              type="button"
              className={`hw-btn is-primary-start${telemetry.autoFill ? " is-amber" : ""}`}
              onClick={() => engine.setAutoFill(!telemetry.autoFill)}
              aria-pressed={telemetry.autoFill}
            >
              <span>AUTO FILL</span>
              <span className="hw-btn-led" aria-hidden="true" />
            </button>

            <button
              id="btn-acmp"
              type="button"
              className={`hw-btn is-primary-start${telemetry.acmp ? " is-emerald" : ""}`}
              onClick={() => engine.setAcmp(!telemetry.acmp)}
              aria-pressed={telemetry.acmp}
            >
              <span>ACMP</span>
              <span className="hw-btn-led" aria-hidden="true" />
            </button>
          </div>

          <div className="console-label">Intro / Main / Break / Ending</div>

          <div className="section-grid-3">
            {INTRO_SECTIONS.map((s) => (
              <button
                key={s.name}
                id={s.id}
                type="button"
                className={sectionButtonClass(s.name, true)}
                disabled={!availableSections.has(s.name)}
                onClick={() => {
                  onEnsureAudio();
                  engine.selectSection(s.name);
                }}
              >
                <span>{s.label}</span>
                <span className="hw-btn-led" aria-hidden="true" />
              </button>
            ))}
          </div>

          <div className="section-grid-5">
            {MAIN_SECTIONS.map((s) => (
              <button
                key={s.name}
                id={s.id}
                type="button"
                className={`${sectionButtonClass(s.name)} is-compact`}
                disabled={!availableSections.has(s.name)}
                onClick={() => {
                  onEnsureAudio();
                  engine.selectSection(s.name);
                }}
              >
                <span>{s.label}</span>
                <span className="hw-btn-led" aria-hidden="true" />
              </button>
            ))}

            <button
              id="btn-break"
              type="button"
              className={`${sectionButtonClass("Fill In BA", true)} is-compact`}
              disabled={!availableSections.has("Fill In BA")}
              onClick={() => {
                onEnsureAudio();
                engine.triggerBreak();
              }}
              title="Trigger Yamaha Break (Fill In BA)"
            >
              <span>BREAK</span>
              <span className="hw-btn-led" aria-hidden="true" />
            </button>
          </div>

          <div className="section-grid-3">
            {ENDING_SECTIONS.map((s) => (
              <button
                key={s.name}
                id={s.id}
                type="button"
                className={sectionButtonClass(s.name)}
                disabled={!availableSections.has(s.name)}
                onClick={() => {
                  onEnsureAudio();
                  engine.selectSection(s.name);
                }}
              >
                <span>{s.label}</span>
                <span className="hw-btn-led" aria-hidden="true" />
              </button>
            ))}
          </div>

          <div className="console-panel-head" style={{ paddingTop: 2 }}>
            <span className="console-label">One Touch Setting</span>
            <span className="lib-card-meta">OTS {telemetry.activeOts}</span>
          </div>

          <div className="ots-grid">
            {([1, 2, 3, 4] as const).map((idx) => (
              <button
                key={idx}
                id={`btn-ots-${idx}`}
                type="button"
                className={`hw-btn is-compact${telemetry.activeOts === idx ? " is-cyan" : ""}`}
                onClick={() => {
                  onEnsureAudio();
                  engine.setOts(idx);
                }}
              >
                <span>OTS {idx}</span>
                <span className="hw-btn-led" aria-hidden="true" />
              </button>
            ))}
          </div>

          <div className="tempo-row" style={{ paddingTop: 2 }}>
            <div className="tempo-stepper">
              <button
                id="btn-tempo-down"
                type="button"
                className="header-icon-btn"
                aria-label="Decrease Tempo"
                onClick={() => engine.setTempo(telemetry.bpm - 1)}
              >
                <Minus size={14} />
              </button>
              <span className="tempo-readout">{Math.round(telemetry.bpm)}</span>
              <button
                id="btn-tempo-up"
                type="button"
                className="header-icon-btn"
                aria-label="Increase Tempo"
                onClick={() => engine.setTempo(telemetry.bpm + 1)}
              >
                <Plus size={14} />
              </button>
              <button
                id="btn-tap-tempo"
                type="button"
                className="ui-btn is-sm"
                onClick={() => engine.tapTempo()}
                title="Tap tempo"
              >
                <Timer size={12} />
                TAP
              </button>
            </div>

            <div className="dynamics-wrap">
              <div className="dynamics-head">
                <label htmlFor="slider-dynamics">DYNAMICS</label>
                <span>{dynamics}</span>
              </div>
              <input
                id="slider-dynamics"
                type="range"
                className="studio-range"
                min={16}
                max={127}
                value={dynamics}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setDynamics(v);
                  engine.setDynamics(v);
                }}
              />
            </div>
          </div>
        </section>
      </div>

      {/* RIGHT COLUMN (Chord Pads + 2-Octave Keyboard + 8-Channel Mixer) */}
      <div className="sim-col">
        <section className="console-panel" aria-label="Chord Control and Touch Keyboard">
          <div className="console-panel-head">
            <span className="console-label">Chord Pads</span>
            <span className="ui-badge is-cyan">{chordMode.replace(/_/g, " ")}</span>
          </div>

          <div className="chord-pad-grid">
            {QUICK_CHORD_PADS.map((pad) => {
              const isSelected =
                telemetry.activeChord.root === pad.chord.root &&
                telemetry.activeChord.typeIndex === pad.chord.typeIndex &&
                telemetry.activeChord.bass === pad.chord.bass;
              return (
                <button
                  key={pad.id}
                  id={pad.id}
                  type="button"
                  className={`chord-pad${isSelected ? " is-active" : ""}`}
                  onClick={() => handleSelectChordPad(pad.chord)}
                >
                  {pad.label}
                </button>
              );
            })}
          </div>

          <div className="chord-quality-row">
            <select
              id="select-chord-root"
              className="studio-select"
              aria-label="Chord Root"
              value={pickerRoot}
              onChange={(e) => setPickerRoot(Number(e.target.value))}
            >
              {NOTE_NAMES.map((name, pc) => (
                <option key={name} value={pc}>
                  {name}
                </option>
              ))}
            </select>

            <select
              id="select-chord-type"
              className="studio-select"
              aria-label="Chord Quality"
              value={pickerType}
              onChange={(e) => setPickerType(e.target.value as ChordType)}
            >
              {CHORD_TYPES.filter((t) => t !== "cancel").map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>

            <button
              id="btn-apply-chord"
              type="button"
              className="ui-btn is-primary is-sm"
              onClick={() =>
                handleSelectChordPad(makeActiveChord(pickerRoot, pickerType, pickerRoot))
              }
            >
              Set Chord
            </button>
          </div>

          <div className="console-panel-head" style={{ paddingTop: 4 }}>
            <span className="console-label">Left-Hand Keyboard (C2–B3)</span>
            <div style={{ display: "flex", gap: 5 }}>
              {latchMode && heldTouchNotes.length > 0 && (
                <button
                  id="btn-kbd-clear"
                  type="button"
                  className="ui-btn is-sm"
                  onClick={() => setHeldTouchNotes([])}
                >
                  Clear
                </button>
              )}
              <button
                id="btn-kbd-latch"
                type="button"
                className={`ui-btn is-sm${latchMode ? " is-amber" : ""}`}
                onClick={() => {
                  setLatchMode((prev) => {
                    if (prev) setHeldTouchNotes([]);
                    return !prev;
                  });
                }}
                aria-pressed={latchMode}
              >
                {latchMode ? "Latch ON" : "Latch"}
              </button>
            </div>
          </div>

          <div className="piano-wrap" role="group" aria-label="2-Octave Touch Piano Keyboard">
            <div className="piano-whites">
              {WHITE_KEYS.map((k) => {
                const isHeld = heldSet.has(k.midi);
                const isHw = hwNotesSet.has(k.midi);
                return (
                  <button
                    key={k.midi}
                    id={`key-midi-${k.midi}`}
                    type="button"
                    className={`piano-white${isHw ? " is-hw" : isHeld ? " is-held" : ""}`}
                    aria-label={midiToLabel(k.midi)}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      handlePianoDown(k.midi);
                    }}
                    onPointerUp={() => handlePianoUp(k.midi)}
                    onPointerLeave={() => handlePianoUp(k.midi)}
                    onPointerCancel={() => handlePianoUp(k.midi)}
                  >
                    {k.label}
                  </button>
                );
              })}
            </div>

            {BLACK_KEYS.map((k) => {
              const whiteW = 100 / 14;
              const blackW = whiteW * 0.64;
              const leftPct = (k.afterWhiteIdx + 1) * whiteW - blackW / 2;
              const isHeld = heldSet.has(k.midi);
              const isHw = hwNotesSet.has(k.midi);
              return (
                <button
                  key={k.midi}
                  id={`key-midi-${k.midi}`}
                  type="button"
                  className={`piano-black${isHw ? " is-hw" : isHeld ? " is-held" : ""}`}
                  style={{ left: `${leftPct}%`, width: `${blackW}%` }}
                  aria-label={midiToLabel(k.midi)}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handlePianoDown(k.midi);
                  }}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    handlePianoUp(k.midi);
                  }}
                  onPointerLeave={() => handlePianoUp(k.midi)}
                  onPointerCancel={() => handlePianoUp(k.midi)}
                />
              );
            })}
          </div>
        </section>

        {/* 8-Channel Live Style Mixer */}
        <section className="console-panel" aria-label="8-Channel Style Mixer">
          <div className="console-panel-head">
            <span className="console-label" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Activity size={12} />
              8-Channel Mixer (Ch 9–16)
            </span>
            <span className="lib-card-meta">Mute · Solo · Vol</span>
          </div>

          <div className="mixer-grid">
            {STYLE_CHANNELS.map((ch, idx) => {
              const chNum = ch + 1;
              const setup = activeStyle?.channels.find((c) => c.channel === ch);
              const mix = mixState[ch] ?? { muted: false, solo: false, volume: 100, pan: 64 };
              const meter = Math.max(0, Math.min(1, telemetry.channelMeters[idx] ?? 0));
              const isDrum = idx < 2 || Boolean(setup?.is_drum);

              return (
                <div
                  key={ch}
                  className={`mixer-strip${mix.muted ? " is-muted" : ""}`}
                >
                  <div className="mixer-ch-head">
                    <span className="mixer-ch-num">{chNum}</span>
                    <span className="mixer-ch-role">
                      {CANONICAL_CHANNEL_NAMES[ch]?.replace("Rhythm ", "Rhy ") ?? `Ch ${chNum}`}
                    </span>
                  </div>

                  <div className="mixer-voice-name" title={setup?.voice_name ?? "—"}>
                    {setup?.voice_name ?? "—"}
                  </div>

                  <div className="mixer-meter-track">
                    <div
                      className={`mixer-meter-fill${isDrum ? " is-drum" : ""}`}
                      style={{ width: `${Math.round(meter * 100)}%` }}
                    />
                  </div>

                  <div className="mixer-vol-row">
                    <input
                      id={`slider-mix-vol-${chNum}`}
                      type="range"
                      className="studio-range"
                      min={0}
                      max={127}
                      value={mix.volume}
                      aria-label={`Channel ${chNum} volume`}
                      onChange={(e) => updateMix(ch, { volume: Number(e.target.value) })}
                    />
                    <span className="mixer-vol-val">{mix.volume}</span>
                  </div>

                  <div className="mixer-btn-pair">
                    <button
                      id={`btn-mix-mute-${chNum}`}
                      type="button"
                      className={`mixer-mini-btn${mix.muted ? " is-mute-active" : ""}`}
                      onClick={() => updateMix(ch, { muted: !mix.muted })}
                      aria-pressed={mix.muted}
                      title={`Mute Ch ${chNum}`}
                    >
                      M
                    </button>
                    <button
                      id={`btn-mix-solo-${chNum}`}
                      type="button"
                      className={`mixer-mini-btn${mix.solo ? " is-solo-active" : ""}`}
                      onClick={() => updateMix(ch, { solo: !mix.solo })}
                      aria-pressed={mix.solo}
                      title={`Solo Ch ${chNum}`}
                    >
                      S
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
