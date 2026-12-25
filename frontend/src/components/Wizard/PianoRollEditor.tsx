/**
 * Touch-friendly SVG Piano Roll Editor for melodic style channels (Ch 11–16).
 * Tap empty grid cells to add notes, tap notes to select/edit/delete,
 * apply Octave -1/+1, Velocity Scale %, Trim Overlaps, and inspect MegaVoice safe ceilings.
 */

import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Scissors, Trash2 } from "lucide-react";
import { DEFAULT_PPQ, ticksPerBar, type ChannelSetup } from "../../engine/types";
import { getMegaVoiceMap } from "../../data/midiCatalog";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { midiNoteToLabel, trimOverlaps, type WizardNote } from "./wizardTypes";

export interface PianoRollEditorProps {
  notes: WizardNote[];
  channelSetup: ChannelSetup;
  bars: number;
  timeSigNum: number;
  timeSigDenom: number;
  onChangeNotes: (next: WizardNote[]) => void;
}

const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

export const PianoRollEditor: React.FC<PianoRollEditorProps> = ({
  notes,
  channelSetup,
  bars,
  timeSigNum,
  timeSigDenom,
  onChangeNotes,
}) => {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [activeBar, setActiveBar] = useState(0);

  const safeBars = Math.max(1, bars);
  const clampedBar = Math.min(activeBar, safeBars - 1);
  const tpb = ticksPerBar(timeSigNum || 4, timeSigDenom || 4, DEFAULT_PPQ);
  const barStartTick = clampedBar * tpb;
  const barEndTick = barStartTick + tpb;
  const stepsPerBar = 16;
  const stepTicks = Math.max(1, Math.round(tpb / stepsPerBar));

  // Determine pitch window centered around notes (or sensible default by channel role).
  const { minPitch, maxPitch } = useMemo(() => {
    const isBass = channelSetup.channel === 10;
    if (notes.length === 0) {
      return isBass ? { minPitch: 28, maxPitch: 52 } : { minPitch: 48, maxPitch: 76 };
    }
    const pitches = notes.map((n) => n.pitch);
    const lo = Math.min(...pitches);
    const hi = Math.max(...pitches);
    return {
      minPitch: Math.max(12, Math.min(lo - 4, isBass ? 28 : 48)),
      maxPitch: Math.min(108, Math.max(hi + 4, lo + 20)),
    };
  }, [channelSetup.channel, notes]);

  const pitchRows = useMemo(() => {
    const arr: number[] = [];
    for (let p = maxPitch; p >= minPitch; p--) arr.push(p);
    return arr;
  }, [maxPitch, minPitch]);

  const mvMap = useMemo(
    () => getMegaVoiceMap(channelSetup.msb, channelSetup.lsb, channelSetup.pc_midi),
    [channelSetup.lsb, channelSetup.msb, channelSetup.pc_midi]
  );

  const keyLabelW = 46;
  const colW = 24;
  const rowH = 20;
  const svgW = keyLabelW + stepsPerBar * colW;
  const svgH = pitchRows.length * rowH;

  const visibleNotes = useMemo(
    () =>
      notes
        .map((note, idx) => ({ note, idx }))
        .filter(({ note }) => note.end_tick > barStartTick && note.start_tick < barEndTick),
    [barEndTick, barStartTick, notes]
  );

  const selectedNote =
    selectedIdx !== null && selectedIdx >= 0 && selectedIdx < notes.length ? notes[selectedIdx] : null;

  const previewPitch = (pitch: number, velocity = 96) => {
    spessaAudioEngine.unlockAudio();
    spessaAudioEngine.setupChannel(0, {
      msb: channelSetup.msb,
      lsb: channelSetup.lsb,
      pc_midi: channelSetup.pc_midi,
      voice_name: channelSetup.voice_name,
      volume: 100,
      is_drum: false,
    });
    spessaAudioEngine.noteOn(0, pitch, velocity);
    window.setTimeout(() => spessaAudioEngine.noteOff(0, pitch), 280);
  };

  const handleGridClick = (e: React.MouseEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const x = e.clientX - rect.left - keyLabelW;
    const y = e.clientY - rect.top;
    if (x < 0 || y < 0) return;
    const step = Math.min(stepsPerBar - 1, Math.max(0, Math.floor(x / colW)));
    const rowIdx = Math.min(pitchRows.length - 1, Math.max(0, Math.floor(y / rowH)));
    const pitch = pitchRows[rowIdx];

    const startTick = barStartTick + step * stepTicks;
    const endTick = Math.min(barEndTick - 1, startTick + stepTicks);
    const vel = mvMap?.safe_open_velocity_max
      ? Math.min(mvMap.safe_open_velocity_max, 56)
      : 92;

    const added: WizardNote = {
      start_tick: startTick,
      end_tick: endTick,
      pitch,
      velocity: vel,
      bar: clampedBar,
      channel: channelSetup.channel,
    };
    const next = [...notes, added].sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch);
    const newIdx = next.indexOf(added);
    onChangeNotes(next);
    setSelectedIdx(newIdx >= 0 ? newIdx : null);
    previewPitch(pitch, vel);
  };

  const shiftOctave = (deltaSemitones: number) => {
    onChangeNotes(
      notes.map((n) => ({
        ...n,
        pitch: Math.max(12, Math.min(108, n.pitch + deltaSemitones)),
      }))
    );
  };

  const scaleVelocity = (factor: number) => {
    onChangeNotes(
      notes.map((n) => ({
        ...n,
        velocity: Math.max(16, Math.min(127, Math.round(n.velocity * factor))),
      }))
    );
  };

  const updateSelected = (patch: Partial<WizardNote>) => {
    if (selectedIdx === null || !selectedNote) return;
    const next = notes.map((n, i) => (i === selectedIdx ? { ...n, ...patch } : n));
    onChangeNotes(next);
  };

  const deleteSelected = () => {
    if (selectedIdx === null) return;
    onChangeNotes(notes.filter((_, i) => i !== selectedIdx));
    setSelectedIdx(null);
  };

  const highVelCount = mvMap?.safe_open_velocity_max
    ? notes.filter((n) => n.velocity > mvMap.safe_open_velocity_max!).length
    : 0;

  return (
    <div className="wz-pr-wrap">
      <div className="wz-row" style={{ justifyContent: "space-between" }}>
        <span className="wz-badge wz-badge-cyan">
          {channelSetup.voice_name} · {notes.length} notes
        </span>
        {(channelSetup.is_megavoice || mvMap) && (
          <span className={`wz-badge ${highVelCount > 0 ? "wz-badge-amber" : "wz-badge-emerald"}`}>
            MegaVoice safe ≤ {mvMap?.safe_open_velocity_max ?? 60}
            {highVelCount > 0 ? ` (${highVelCount} high)` : ""}
          </span>
        )}
      </div>

      {/* Quick transforms */}
      <div className="wz-scroll-x">
        <button type="button" className="wz-btn wz-btn-xs" onClick={() => shiftOctave(-12)}>
          <ArrowDown size={12} /> Oct -1
        </button>
        <button type="button" className="wz-btn wz-btn-xs" onClick={() => shiftOctave(12)}>
          <ArrowUp size={12} /> Oct +1
        </button>
        <button type="button" className="wz-btn wz-btn-xs" onClick={() => scaleVelocity(0.85)}>
          Vel 85%
        </button>
        <button type="button" className="wz-btn wz-btn-xs" onClick={() => scaleVelocity(1.15)}>
          Vel 115%
        </button>
        <button
          type="button"
          className="wz-btn wz-btn-xs"
          onClick={() => onChangeNotes(trimOverlaps(notes))}
        >
          <Scissors size={12} /> Trim Overlaps
        </button>
      </div>

      {/* Bar selector */}
      {safeBars > 1 && (
        <div className="wz-scroll-x">
          {Array.from({ length: safeBars }, (_, b) => (
            <button
              key={b}
              type="button"
              className={`wz-pill ${clampedBar === b ? "wz-pill-active" : ""}`}
              style={{ minHeight: 30 }}
              onClick={() => setActiveBar(b)}
            >
              Bar {b + 1}
            </button>
          ))}
        </div>
      )}

      {/* SVG Piano Roll */}
      <div className="wz-pr-scroll">
        <svg className="wz-pr-svg" width={svgW} height={svgH} role="application" aria-label="Piano roll editor">
          {/* Row backgrounds & key labels */}
          {pitchRows.map((pitch, r) => {
            const y = r * rowH;
            const isBlack = BLACK_PCS.has(pitch % 12);
            const isC = pitch % 12 === 0;
            return (
              <g key={pitch}>
                <rect
                  x={keyLabelW}
                  y={y}
                  width={stepsPerBar * colW}
                  height={rowH}
                  fill={isBlack ? "#0b1620" : "#0e1b26"}
                />
                <line
                  x1={keyLabelW}
                  y1={y + rowH}
                  x2={svgW}
                  y2={y + rowH}
                  stroke={isC ? "rgba(56,189,248,0.22)" : "rgba(255,255,255,0.05)"}
                  strokeWidth={1}
                />
                <rect
                  x={0}
                  y={y}
                  width={keyLabelW - 1}
                  height={rowH - 1}
                  fill={isBlack ? "#111824" : "#242c39"}
                  style={{ cursor: "pointer" }}
                  onClick={() => previewPitch(pitch, 96)}
                />
                <text
                  x={6}
                  y={y + rowH - 6}
                  fontSize={9}
                  fontFamily="JetBrains Mono, monospace"
                  fill={isC ? "#38bdf8" : isBlack ? "#94a3b8" : "#f1f5f9"}
                  style={{ pointerEvents: "none" }}
                >
                  {midiNoteToLabel(pitch)}
                </text>
              </g>
            );
          })}

          {/* Vertical step lines */}
          {Array.from({ length: stepsPerBar + 1 }, (_, s) => {
            const x = keyLabelW + s * colW;
            const isBeat = s % Math.max(1, Math.round(stepsPerBar / Math.max(1, timeSigNum || 4))) === 0;
            return (
              <line
                key={s}
                x1={x}
                y1={0}
                x2={x}
                y2={svgH}
                stroke={isBeat ? "rgba(255,255,255,0.18)" : "rgba(255,255,255,0.05)"}
                strokeWidth={1}
              />
            );
          })}

          {/* Clickable empty grid overlay */}
          <rect
            x={keyLabelW}
            y={0}
            width={stepsPerBar * colW}
            height={svgH}
            fill="transparent"
            style={{ cursor: "crosshair" }}
            onClick={handleGridClick}
          />

          {/* Notes */}
          {visibleNotes.map(({ note, idx }) => {
            const r = pitchRows.indexOf(note.pitch);
            if (r < 0) return null;
            const startClamped = Math.max(barStartTick, note.start_tick);
            const endClamped = Math.min(barEndTick, note.end_tick);
            const x = keyLabelW + ((startClamped - barStartTick) / stepTicks) * colW;
            const w = Math.max(12, ((endClamped - startClamped) / stepTicks) * colW - 1);
            const y = r * rowH + 2;
            const isSel = idx === selectedIdx;
            const isMegaHot =
              mvMap?.safe_open_velocity_max != null && note.velocity > mvMap.safe_open_velocity_max;
            const fill = isSel
              ? "#22c55e"
              : isMegaHot
                ? "#f59e0b"
                : "#38bdf8";
            return (
              <g
                key={`${idx}-${note.start_tick}-${note.pitch}`}
                style={{ cursor: "pointer" }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isSel) {
                    deleteSelected();
                  } else {
                    setSelectedIdx(idx);
                    previewPitch(note.pitch, note.velocity);
                  }
                }}
              >
                <rect
                  x={x}
                  y={y}
                  width={w}
                  height={rowH - 4}
                  rx={3}
                  fill={fill}
                  fillOpacity={0.35 + (note.velocity / 127) * 0.6}
                  stroke={isSel ? "#ffffff" : fill}
                  strokeWidth={isSel ? 1.5 : 1}
                />
              </g>
            );
          })}
        </svg>
      </div>

      {/* Selected note inspector */}
      {selectedNote ? (
        <div className="wz-pr-inspector">
          <div className="wz-row" style={{ justifyContent: "space-between" }}>
            <span className="wz-badge wz-badge-emerald">
              Selected: {midiNoteToLabel(selectedNote.pitch)} · vel {selectedNote.velocity}
            </span>
            <button type="button" className="wz-btn wz-btn-xs wz-btn-rose" onClick={deleteSelected}>
              <Trash2 size={12} /> Delete
            </button>
          </div>
          <div className="wz-grid-2">
            <label className="wz-label">
              Pitch ({midiNoteToLabel(selectedNote.pitch)})
              <div className="wz-row-nowrap">
                <button
                  type="button"
                  className="wz-btn wz-btn-xs"
                  onClick={() => updateSelected({ pitch: Math.max(12, selectedNote.pitch - 1) })}
                >
                  -1
                </button>
                <button
                  type="button"
                  className="wz-btn wz-btn-xs"
                  onClick={() => updateSelected({ pitch: Math.min(108, selectedNote.pitch + 1) })}
                >
                  +1
                </button>
              </div>
            </label>
            <label className="wz-label">
              Length (ticks: {selectedNote.end_tick - selectedNote.start_tick})
              <div className="wz-row-nowrap">
                <button
                  type="button"
                  className="wz-btn wz-btn-xs"
                  onClick={() =>
                    updateSelected({
                      end_tick: Math.max(selectedNote.start_tick + 60, selectedNote.end_tick - stepTicks),
                    })
                  }
                >
                  -1/16
                </button>
                <button
                  type="button"
                  className="wz-btn wz-btn-xs"
                  onClick={() =>
                    updateSelected({
                      end_tick: Math.min(barEndTick - 1, selectedNote.end_tick + stepTicks),
                    })
                  }
                >
                  +1/16
                </button>
              </div>
            </label>
          </div>
          <label className="wz-label">
            Velocity ({selectedNote.velocity})
            <input
              type="range"
              className="wz-range"
              min={16}
              max={127}
              value={selectedNote.velocity}
              onChange={(e) => updateSelected({ velocity: Number(e.target.value) })}
            />
          </label>
        </div>
      ) : (
        <p className="wz-panel-sub">Tap empty grid to add a note. Tap a note to inspect, or tap again to delete.</p>
      )}
    </div>
  );
};
