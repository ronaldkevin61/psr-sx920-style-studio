/**
 * Interactive 16/32-step Drum Sequencer for PSR-SX920 Rhythm 1/2 (Ch 9–10).
 * Displays authentic Yamaha drum key names from `findDrumKit()` (e.g., `Kick`, `Snare`,
 * `Hi-Hat Closed`, `Tabla na`, `Dholak 1 Open`, `Manjira Open`) plus a touch velocity lane.
 */

import React, { useMemo, useState } from "react";
import { Plus, Trash2, Volume2 } from "lucide-react";
import { DEFAULT_PPQ, ticksPerBar, type ChannelSetup } from "../../engine/types";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { webMidiEngine } from "../../engine/webMidiEngine";
import {
  getAvailableDrumKeys,
  getStarterDrumNotes,
  midiNoteToLabel,
  resolveDrumKeyName,
  type WizardNote,
} from "./wizardTypes";

export interface DrumStepGridProps {
  notes: WizardNote[];
  channelSetup: ChannelSetup;
  bars: number;
  timeSigNum: number;
  timeSigDenom: number;
  outputMode: "browser" | "midi" | "both";
  onChangeNotes: (next: WizardNote[]) => void;
}

export const DrumStepGrid: React.FC<DrumStepGridProps> = ({
  notes,
  channelSetup,
  bars,
  timeSigNum,
  timeSigDenom,
  outputMode,
  onChangeNotes,
}) => {
  const [resolution, setResolution] = useState<16 | 32>(16);
  const [activeBar, setActiveBar] = useState(0);
  const [selectedPitch, setSelectedPitch] = useState<number | null>(null);
  const [addedRows, setAddedRows] = useState<number[]>([]);
  const [addKeyValue, setAddKeyValue] = useState<string>("");

  const safeBars = Math.max(1, bars);
  const clampedBar = Math.min(activeBar, safeBars - 1);
  const tpb = ticksPerBar(timeSigNum || 4, timeSigDenom || 4, DEFAULT_PPQ);
  const stepTicks = Math.max(1, Math.round(tpb / resolution));
  const barStartTick = clampedBar * tpb;
  const barEndTick = barStartTick + tpb;
  const beatStepInterval = Math.max(1, Math.round(resolution / Math.max(1, timeSigNum || 4)));

  const rows = useMemo(() => {
    const pitchSet = new Set<number>(
      getStarterDrumNotes(
        channelSetup.msb,
        channelSetup.lsb,
        channelSetup.pc_midi,
        channelSetup.voice_name
      )
    );
    for (const r of addedRows) pitchSet.add(r);
    for (const n of notes) pitchSet.add(n.pitch);
    return Array.from(pitchSet).sort((a, b) => a - b);
  }, [addedRows, channelSetup.lsb, channelSetup.msb, channelSetup.pc_midi, channelSetup.voice_name, notes]);

  const effectiveSelected = selectedPitch !== null && rows.includes(selectedPitch) ? selectedPitch : rows[0] ?? 36;

  const availableKeys = useMemo(
    () =>
      getAvailableDrumKeys(
        channelSetup.msb,
        channelSetup.lsb,
        channelSetup.pc_midi,
        channelSetup.voice_name
      ),
    [channelSetup.lsb, channelSetup.msb, channelSetup.pc_midi, channelSetup.voice_name]
  );

  // Map pitch -> stepIdx -> matching note (inside current bar)
  const gridMap = useMemo(() => {
    const map = new Map<string, WizardNote>();
    for (const n of notes) {
      if (n.start_tick < barStartTick || n.start_tick >= barEndTick) continue;
      const stepIdx = Math.min(
        resolution - 1,
        Math.max(0, Math.round((n.start_tick - barStartTick) / stepTicks))
      );
      const key = `${n.pitch}:${stepIdx}`;
      const existing = map.get(key);
      if (!existing || n.velocity > existing.velocity) {
        map.set(key, n);
      }
    }
    return map;
  }, [barEndTick, barStartTick, notes, resolution, stepTicks]);

  const triggerHitPreview = (pitch: number, velocity = 104) => {
    const kit = {
      name: channelSetup.voice_name,
      msb: channelSetup.msb,
      lsb: channelSetup.lsb,
      pc_midi: channelSetup.pc_midi,
    };
    if (outputMode === "browser" || outputMode === "both") {
      spessaAudioEngine.auditionDrumNote(kit, pitch, velocity).catch(() => {});
    }
    if (outputMode === "midi" || outputMode === "both") {
      webMidiEngine.auditionDrumNote(kit, pitch, velocity);
    }
  };

  const toggleStep = (pitch: number, stepIdx: number) => {
    setSelectedPitch(pitch);
    const key = `${pitch}:${stepIdx}`;
    const existing = gridMap.get(key);
    const targetStart = barStartTick + stepIdx * stepTicks;
    if (existing) {
      // Remove all hits for this pitch in this step bucket
      const next = notes.filter((n) => {
        if (n.pitch !== pitch) return true;
        if (n.start_tick < barStartTick || n.start_tick >= barEndTick) return true;
        const idx = Math.min(
          resolution - 1,
          Math.max(0, Math.round((n.start_tick - barStartTick) / stepTicks))
        );
        return idx !== stepIdx;
      });
      onChangeNotes(next);
    } else {
      const vel = 104;
      const added: WizardNote = {
        start_tick: targetStart,
        end_tick: Math.min(barEndTick - 1, targetStart + Math.max(40, Math.round(stepTicks * 0.75))),
        pitch,
        velocity: vel,
        bar: clampedBar,
        channel: channelSetup.channel,
      };
      onChangeNotes([...notes, added].sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch));
      triggerHitPreview(pitch, vel);
    }
  };

  const setStepVelocity = (stepIdx: number, clientY: number, rect: DOMRect) => {
    const frac = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    const vel = Math.max(16, Math.min(127, Math.round(frac * 127)));
    const key = `${effectiveSelected}:${stepIdx}`;
    const existing = gridMap.get(key);
    if (!existing) {
      const targetStart = barStartTick + stepIdx * stepTicks;
      const added: WizardNote = {
        start_tick: targetStart,
        end_tick: Math.min(barEndTick - 1, targetStart + Math.max(40, Math.round(stepTicks * 0.75))),
        pitch: effectiveSelected,
        velocity: vel,
        bar: clampedBar,
        channel: channelSetup.channel,
      };
      onChangeNotes([...notes, added].sort((a, b) => a.start_tick - b.start_tick || a.pitch - b.pitch));
      return;
    }
    const next = notes.map((n) => {
      if (n.pitch !== effectiveSelected) return n;
      if (n.start_tick < barStartTick || n.start_tick >= barEndTick) return n;
      const idx = Math.min(
        resolution - 1,
        Math.max(0, Math.round((n.start_tick - barStartTick) / stepTicks))
      );
      return idx === stepIdx ? { ...n, velocity: vel } : n;
    });
    onChangeNotes(next);
  };

  const handleAddKey = () => {
    const num = Number(addKeyValue);
    if (!Number.isFinite(num)) return;
    if (!addedRows.includes(num)) setAddedRows((prev) => [...prev, num]);
    setSelectedPitch(num);
    triggerHitPreview(num, 108);
    setAddKeyValue("");
  };

  const clearSelectedRow = () => {
    onChangeNotes(
      notes.filter(
        (n) => !(n.pitch === effectiveSelected && n.start_tick >= barStartTick && n.start_tick < barEndTick)
      )
    );
  };

  return (
    <div className="wz-drum-wrap">
      <div className="wz-row" style={{ justifyContent: "space-between" }}>
        <div className="wz-row-nowrap">
          <span className="wz-badge wz-badge-amber">
            {channelSetup.voice_name} ({channelSetup.msb}/{channelSetup.lsb}/{channelSetup.pc_midi})
          </span>
        </div>
        <div className="wz-row-nowrap">
          <button
            type="button"
            className={`wz-btn wz-btn-xs ${resolution === 16 ? "wz-btn-active" : ""}`}
            onClick={() => setResolution(16)}
          >
            16-Step
          </button>
          <button
            type="button"
            className={`wz-btn wz-btn-xs ${resolution === 32 ? "wz-btn-active" : ""}`}
            onClick={() => setResolution(32)}
          >
            32-Step
          </button>
        </div>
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

      {/* Drum matrix */}
      <div className="wz-drum-scroll">
        <div className="wz-drum-table">
          {/* Header step numbers */}
          <div className="wz-drum-row">
            <div className="wz-drum-label-btn" style={{ minHeight: 20, justifyContent: "center" }}>
              <span className="wz-drum-key-meta">Key / Sound</span>
            </div>
            <div className="wz-step-cells">
              {Array.from({ length: resolution }, (_, step) => (
                <div
                  key={step}
                  className={`wz-step-header-num ${step % beatStepInterval === 0 ? "wz-step-beat-num" : ""}`}
                >
                  {step + 1}
                </div>
              ))}
            </div>
          </div>

          {rows.map((pitch) => {
            const name = resolveDrumKeyName(
              channelSetup.msb,
              channelSetup.lsb,
              channelSetup.pc_midi,
              pitch,
              channelSetup.voice_name
            );
            const isSel = pitch === effectiveSelected;
            return (
              <div key={pitch} className="wz-drum-row">
                <button
                  type="button"
                  className={`wz-drum-label-btn ${isSel ? "wz-drum-row-selected" : ""}`}
                  onClick={() => {
                    setSelectedPitch(pitch);
                    triggerHitPreview(pitch, 108);
                  }}
                  title={`${name} (${midiNoteToLabel(pitch)} / #${pitch}) — tap to audition`}
                >
                  <span className="wz-drum-key-name">{name}</span>
                  <span className="wz-drum-key-meta">
                    <Volume2 size={9} style={{ verticalAlign: "-1px", marginRight: 2 }} />
                    {midiNoteToLabel(pitch)} · #{pitch}
                  </span>
                </button>
                <div className="wz-step-cells">
                  {Array.from({ length: resolution }, (_, step) => {
                    const hit = gridMap.get(`${pitch}:${step}`);
                    const isBeat = step % beatStepInterval === 0;
                    const pct = hit ? Math.max(15, Math.round((hit.velocity / 127) * 100)) : 0;
                    return (
                      <button
                        key={step}
                        type="button"
                        aria-label={`${name} step ${step + 1}`}
                        aria-pressed={Boolean(hit)}
                        className={`wz-step-cell ${isBeat ? "wz-step-beat" : ""} ${hit ? "wz-step-on" : ""}`}
                        onClick={() => toggleStep(pitch, step)}
                      >
                        {hit && <span className="wz-step-vel-bar" style={{ height: `${pct}%` }} />}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Add drum key & clear row */}
      <div className="wz-row">
        <select
          className="wz-select"
          style={{ flex: 1, minHeight: 36 }}
          value={addKeyValue}
          onChange={(e) => setAddKeyValue(e.target.value)}
        >
          <option value="">+ Add key from {channelSetup.voice_name}…</option>
          {availableKeys.map((k) => (
            <option key={k.note} value={k.note}>
              #{k.note} ({k.noteName}) — {k.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="wz-btn wz-btn-sm"
          disabled={!addKeyValue}
          onClick={handleAddKey}
        >
          <Plus size={14} /> Add
        </button>
        <button
          type="button"
          className="wz-btn wz-btn-sm wz-btn-rose"
          onClick={clearSelectedRow}
          title="Clear selected row in this bar"
        >
          <Trash2 size={14} />
        </button>
      </div>

      {/* Velocity lane for selected row */}
      <div className="wz-label">
        <span>
          Velocity Lane:{" "}
          <strong>
            {resolveDrumKeyName(
              channelSetup.msb,
              channelSetup.lsb,
              channelSetup.pc_midi,
              effectiveSelected,
              channelSetup.voice_name
            )}
          </strong>{" "}
          (tap/drag bar height)
        </span>
        <div className="wz-vel-lane">
          {Array.from({ length: resolution }, (_, step) => {
            const hit = gridMap.get(`${effectiveSelected}:${step}`);
            const heightPct = hit ? Math.max(12, Math.round((hit.velocity / 127) * 100)) : 0;
            return (
              <div
                key={step}
                className="wz-vel-col"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                  setStepVelocity(step, e.clientY, e.currentTarget.getBoundingClientRect());
                }}
                onPointerMove={(e) => {
                  if (e.buttons !== 1) return;
                  setStepVelocity(step, e.clientY, e.currentTarget.getBoundingClientRect());
                }}
                title={`Step ${step + 1}: ${hit ? `vel ${hit.velocity}` : "off"}`}
              >
                {hit && <div className="wz-vel-fill" style={{ height: `${heightPct}%` }} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
