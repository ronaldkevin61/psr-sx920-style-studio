/**
 * Phase 5 — PSR-SX920 Voices, Mix, DSP Effects, CASM (`Ctb2`) & OTS 1–4.
 * Opens the full 2,403+ voice / 89+ drum kit / expansion pack `VoicePickerModal`
 * from `../MidiExplorer/VoicePickerModal`.
 */

import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sliders,
  Sparkles,
  Volume2,
} from "lucide-react";
import {
  CANONICAL_CHANNEL_NAMES,
  GUITAR_NTT_RULES,
  STANDARD_NTT_RULES,
  STYLE_CHANNELS,
  createDefaultCasmRule,
  type CASMRule,
  type ChannelSetup,
  type NTRType,
  type OTSPreset,
  type RetriggerRule,
} from "../../engine/types";
import { getEffects, getMegaVoiceMap } from "../../data/midiCatalog";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { webMidiEngine } from "../../engine/webMidiEngine";
import {
  GENRE_PRESETS,
  getRetriggerRuleOptions,
  midiNoteToLabel,
  type EffectsConfig,
  type Phase5State,
  type WizardProject,
} from "./wizardTypes";

export interface VoicePickerTarget {
  kind: "channel" | "ots";
  channel?: number;
  otsIndex?: number;
  partIndex?: number;
  isDrumOnly: boolean;
  title: string;
  currentMsb: number;
  currentLsb: number;
  currentPcMidi: number;
}

export interface Phase5VoicesProps {
  project: WizardProject;
  backendConnected: boolean;
  busy: boolean;
  outputMode: "browser" | "midi" | "both";
  onAiSuggest: (genre: string) => void;
  onUpdatePhase5: (patch: Partial<Phase5State>) => void;
  onOpenVoicePicker: (target: VoicePickerTarget) => void;
  onApprove: () => void;
}

export const Phase5Voices: React.FC<Phase5VoicesProps> = ({
  project,
  backendConnected,
  busy,
  outputMode,
  onAiSuggest,
  onUpdatePhase5,
  onOpenVoicePicker,
  onApprove,
}) => {
  const [expandedCasm, setExpandedCasm] = useState<number | null>(11);
  const p5 = project.phase5;

  const fxData = useMemo(() => getEffects(), []);
  const reverbList = fxData?.reverb_block ?? [];
  const chorusList = fxData?.chorus_block ?? [];
  const varList = fxData?.variation_insertion_block ?? [];

  const updateChannel = (chNum: number, patch: Partial<ChannelSetup>) => {
    const next = p5.channels.map((c) => (c.channel === chNum ? { ...c, ...patch } : c));
    onUpdatePhase5({ channels: next });
  };

  const updateRule = (chNum: number, patchZone: (r: CASMRule) => CASMRule) => {
    const exists = p5.casm_rules.some((r) => r.source_channel === chNum);
    const list = exists
      ? p5.casm_rules
      : [...p5.casm_rules, createDefaultCasmRule(chNum)];
    const next = list.map((r) => (r.source_channel === chNum ? patchZone(r) : r));
    onUpdatePhase5({ casm_rules: next });
  };

  const auditionChannel = (c: ChannelSetup) => {
    const target = {
      name: c.voice_name,
      msb: c.msb,
      lsb: c.lsb,
      pc_midi: c.pc_midi,
    };
    if (outputMode === "browser" || outputMode === "both") {
      spessaAudioEngine.auditionVoice(target, c.is_drum).catch(() => {});
    }
    if (outputMode === "midi" || outputMode === "both") {
      webMidiEngine.auditionVoice(target, c.is_drum);
    }
  };

  const setEffect = (
    block: "reverb" | "chorus" | "variation",
    encoded: string,
    list: Array<Record<string, unknown>>
  ) => {
    const [msbStr, lsbStr, name] = encoded.split("|");
    const hit = list.find(
      (r) =>
        Number(r.msb) === Number(msbStr) &&
        Number(r.lsb) === Number(lsbStr) &&
        String(r.name) === name
    );
    const cur = p5.effects[block];
    const nextFx: EffectsConfig = {
      ...p5.effects,
      [block]: {
        name: hit ? String(hit.name) : name || cur.name,
        msb: Number(msbStr) || 0,
        lsb: Number(lsbStr) || 0,
        return: cur.return ?? 64,
        connection: cur.connection,
      },
    };
    onUpdatePhase5({ effects: nextFx });
  };

  return (
    <>
      {/* AI / Smart Preset Bar */}
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">5. PSR-SX920 Voices, DSP, CASM & OTS</h3>
          {p5.advisor_source && (
            <span className="wz-badge wz-badge-cyan">{p5.advisor_source}</span>
          )}
        </div>

        <div className="wz-row-nowrap">
          <select
            className="wz-select"
            style={{ flex: 1 }}
            value={p5.genre}
            onChange={(e) => onUpdatePhase5({ genre: e.target.value })}
          >
            {GENRE_PRESETS.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label}
              </option>
            ))}
          </select>
          <button
            id="wizard-phase5-suggest"
            type="button"
            className="wz-btn wz-btn-amber"
            disabled={busy}
            onClick={() => onAiSuggest(p5.genre)}
          >
            <Sparkles size={14} /> {backendConnected ? "AI Suggest" : "Auto-Assign DB"}
          </button>
        </div>
        <span className="wz-input-hint">
          Assigns verified PSR-SX920 voices/kits, extracted stem CC7/CC10/CC91 mix values, SFF GE Guitar rules, MegaVoice velocity safety clamping, and OTS 1–4.
        </span>
      </section>

      {/* 8-Channel Rack */}
      <div className="wz-rack-grid">
        {STYLE_CHANNELS.map((chNum) => {
          const ch =
            p5.channels.find((c) => c.channel === chNum) ?? {
              channel: chNum,
              role: CANONICAL_CHANNEL_NAMES[chNum],
              msb: chNum <= 9 ? 127 : 0,
              lsb: 0,
              pc_midi: 0,
              volume: 100,
              pan: 64,
              expression: 127,
              reverb: 40,
              chorus: 16,
              variation: 0,
              voice_name: chNum <= 9 ? "StandardKit" : "GrandPiano",
              is_drum: chNum <= 9,
              is_megavoice: false,
              extra_events: [],
            };
          const rule =
            p5.casm_rules.find((r) => r.source_channel === chNum) ?? createDefaultCasmRule(chNum);
          const mvMap = getMegaVoiceMap(ch.msb, ch.lsb, ch.pc_midi);
          const isMega = ch.is_megavoice || Boolean(mvMap);
          const isGuitarNtr = rule.middle.ntr === "guitar";
          const isOpen = expandedCasm === chNum;
          const nttChoices = isGuitarNtr ? GUITAR_NTT_RULES : STANDARD_NTT_RULES;

          return (
            <div key={chNum} className="wz-ch-card">
              <div className="wz-ch-head">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>
                    Ch {chNum + 1} · {CANONICAL_CHANNEL_NAMES[chNum]}
                  </div>
                  <div
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: 10,
                      color: "var(--text-secondary)",
                    }}
                  >
                    MSB {ch.msb} · LSB {ch.lsb} · PC {ch.pc_midi + 1}/{ch.pc_midi}
                  </div>
                </div>
                <div className="wz-row-nowrap">
                  {isMega && (
                    <span
                      className={`wz-badge ${isGuitarNtr ? "wz-badge-emerald" : "wz-badge-amber"}`}
                      title={
                        isGuitarNtr
                          ? "SFF GE Guitar NTR active"
                          : `Velocity auto-clamped ≤ ${mvMap?.safe_open_velocity_max ?? 60}`
                      }
                    >
                      {isGuitarNtr ? "MV GE" : `MV ≤${mvMap?.safe_open_velocity_max ?? 60}`}
                    </span>
                  )}
                  <button
                    type="button"
                    className="wz-btn wz-btn-xs"
                    onClick={() => auditionChannel(ch)}
                    title={`Audition ${ch.voice_name}`}
                  >
                    <Volume2 size={12} />
                  </button>
                </div>
              </div>

              {/* Voice Picker trigger */}
              <button
                type="button"
                className="wz-btn wz-btn-sm"
                style={{ width: "100%", justifyContent: "space-between" }}
                onClick={() =>
                  onOpenVoicePicker({
                    kind: "channel",
                    channel: chNum,
                    isDrumOnly: chNum === 8 || chNum === 9,
                    title: `Select ${chNum <= 9 ? "Drum Kit" : "Voice"} — Ch ${chNum + 1} ${CANONICAL_CHANNEL_NAMES[chNum]}`,
                    currentMsb: ch.msb,
                    currentLsb: ch.lsb,
                    currentPcMidi: ch.pc_midi,
                  })
                }
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                  {ch.voice_name}
                </span>
                <span className="wz-badge wz-badge-cyan">Browse DB</span>
              </button>

              {/* Mix Sliders */}
              <div className="wz-grid-3">
                <label className="wz-label">
                  Vol {ch.volume}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.volume}
                    onChange={(e) => updateChannel(chNum, { volume: Number(e.target.value) })}
                  />
                </label>
                <label className="wz-label">
                  Pan {ch.pan === 64 ? "C" : ch.pan < 64 ? `L${64 - ch.pan}` : `R${ch.pan - 64}`}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.pan}
                    onChange={(e) => updateChannel(chNum, { pan: Number(e.target.value) })}
                  />
                </label>
                <label className="wz-label">
                  Exp {ch.expression}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.expression}
                    onChange={(e) => updateChannel(chNum, { expression: Number(e.target.value) })}
                  />
                </label>
                <label className="wz-label">
                  Rev {ch.reverb}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.reverb}
                    onChange={(e) => updateChannel(chNum, { reverb: Number(e.target.value) })}
                  />
                </label>
                <label className="wz-label">
                  Cho {ch.chorus}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.chorus}
                    onChange={(e) => updateChannel(chNum, { chorus: Number(e.target.value) })}
                  />
                </label>
                <label className="wz-label">
                  Var {ch.variation}
                  <input
                    type="range"
                    className="wz-range"
                    min={0}
                    max={127}
                    value={ch.variation}
                    onChange={(e) => updateChannel(chNum, { variation: Number(e.target.value) })}
                  />
                </label>
              </div>

              {/* Collapsible Ctb2 CASM controls */}
              <button
                type="button"
                className="wz-btn wz-btn-xs"
                style={{ width: "100%", justifyContent: "space-between" }}
                onClick={() => setExpandedCasm(isOpen ? null : chNum)}
              >
                <span>
                  <Sliders size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                  CASM Ctb2: {rule.middle.ntr} · {rule.middle.ntt_rule} · {rule.middle.retrigger_rule}
                </span>
                {isOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>

              {isOpen && (
                <div className="wz-grid-2">
                  <label className="wz-label">
                    NTR
                    <select
                      className="wz-select"
                      value={rule.middle.ntr}
                      onChange={(e) => {
                        const ntr = e.target.value as NTRType;
                        const defaultNtt =
                          ntr === "guitar"
                            ? "stroke"
                            : ntr === "root-fixed"
                              ? "bypass"
                              : chNum === 11 || chNum === 12 || chNum === 13
                                ? "chord"
                                : "melody";
                        updateRule(chNum, (r) => ({
                          ...r,
                          low: { ...r.low, ntr, ntt_rule: defaultNtt },
                          middle: { ...r.middle, ntr, ntt_rule: defaultNtt },
                          high: { ...r.high, ntr, ntt_rule: defaultNtt },
                        }));
                      }}
                    >
                      <option value="root-trans">root-trans</option>
                      <option value="root-fixed">root-fixed</option>
                      <option value="guitar">guitar (SFF GE)</option>
                    </select>
                  </label>

                  <label className="wz-label">
                    NTT Rule
                    <select
                      className="wz-select"
                      value={String(rule.middle.ntt_rule)}
                      onChange={(e) => {
                        const ntt_rule = e.target.value;
                        updateRule(chNum, (r) => ({
                          ...r,
                          low: { ...r.low, ntt_rule },
                          middle: { ...r.middle, ntt_rule },
                          high: { ...r.high, ntt_rule },
                        }));
                      }}
                    >
                      {nttChoices.map((ntt) => (
                        <option key={ntt} value={ntt}>
                          {ntt}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="wz-label">
                    Note Low ({midiNoteToLabel(rule.middle.note_low_limit)})
                    <input
                      type="number"
                      className="wz-input wz-input-mono"
                      min={0}
                      max={127}
                      value={rule.middle.note_low_limit}
                      onChange={(e) => {
                        const v = Math.max(0, Math.min(127, Number(e.target.value) || 0));
                        updateRule(chNum, (r) => ({
                          ...r,
                          low: { ...r.low, note_low_limit: v },
                          middle: { ...r.middle, note_low_limit: v },
                          high: { ...r.high, note_low_limit: v },
                        }));
                      }}
                    />
                  </label>

                  <label className="wz-label">
                    Note High ({midiNoteToLabel(rule.middle.note_high_limit)})
                    <input
                      type="number"
                      className="wz-input wz-input-mono"
                      min={0}
                      max={127}
                      value={rule.middle.note_high_limit}
                      onChange={(e) => {
                        const v = Math.max(0, Math.min(127, Number(e.target.value) || 127));
                        updateRule(chNum, (r) => ({
                          ...r,
                          low: { ...r.low, note_high_limit: v },
                          middle: { ...r.middle, note_high_limit: v },
                          high: { ...r.high, note_high_limit: v },
                        }));
                      }}
                    />
                  </label>

                  <label className="wz-label" style={{ gridColumn: "1 / -1" }}>
                    Retrigger Rule
                    <select
                      className="wz-select"
                      value={rule.middle.retrigger_rule}
                      onChange={(e) => {
                        const retrigger_rule = e.target.value as RetriggerRule;
                        updateRule(chNum, (r) => ({
                          ...r,
                          low: { ...r.low, retrigger_rule },
                          middle: { ...r.middle, retrigger_rule },
                          high: { ...r.high, retrigger_rule },
                        }));
                      }}
                    >
                      {getRetriggerRuleOptions().map((rt) => (
                        <option key={rt} value={rt}>
                          {rt}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* DSP Effects & Style Dynamics */}
      <section className="wz-panel">
        <h3 className="wz-panel-title">XG Effects & Style Dynamics</h3>
        <div className="wz-grid-2">
          <label className="wz-label">
            Reverb Block ({reverbList.length})
            <select
              className="wz-select"
              value={`${p5.effects.reverb.msb}|${p5.effects.reverb.lsb}|${p5.effects.reverb.name}`}
              onChange={(e) => setEffect("reverb", e.target.value, reverbList)}
            >
              {reverbList.length === 0 && (
                <option value={`${p5.effects.reverb.msb}|${p5.effects.reverb.lsb}|${p5.effects.reverb.name}`}>
                  {p5.effects.reverb.name}
                </option>
              )}
              {reverbList.map((fx, i) => (
                <option key={`${fx.msb}-${fx.lsb}-${i}`} value={`${fx.msb}|${fx.lsb}|${fx.name}`}>
                  {String(fx.name)} ({String(fx.msb)}/{String(fx.lsb)})
                </option>
              ))}
            </select>
          </label>

          <label className="wz-label">
            Chorus Block ({chorusList.length})
            <select
              className="wz-select"
              value={`${p5.effects.chorus.msb}|${p5.effects.chorus.lsb}|${p5.effects.chorus.name}`}
              onChange={(e) => setEffect("chorus", e.target.value, chorusList)}
            >
              {chorusList.length === 0 && (
                <option value={`${p5.effects.chorus.msb}|${p5.effects.chorus.lsb}|${p5.effects.chorus.name}`}>
                  {p5.effects.chorus.name}
                </option>
              )}
              {chorusList.map((fx, i) => (
                <option key={`${fx.msb}-${fx.lsb}-${i}`} value={`${fx.msb}|${fx.lsb}|${fx.name}`}>
                  {String(fx.name)} ({String(fx.msb)}/{String(fx.lsb)})
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="wz-label">
          Variation / DSP Insertion ({varList.length})
          <select
            className="wz-select"
            value={`${p5.effects.variation.msb}|${p5.effects.variation.lsb}|${p5.effects.variation.name}`}
            onChange={(e) => setEffect("variation", e.target.value, varList)}
          >
            {varList.length === 0 && (
              <option value={`${p5.effects.variation.msb}|${p5.effects.variation.lsb}|${p5.effects.variation.name}`}>
                {p5.effects.variation.name}
              </option>
            )}
            {varList.slice(0, 120).map((fx, i) => (
              <option key={`${fx.msb}-${fx.lsb}-${i}`} value={`${fx.msb}|${fx.lsb}|${fx.name}`}>
                {String(fx.name)} ({String(fx.msb)}/{String(fx.lsb)})
              </option>
            ))}
          </select>
        </label>

        <label className="wz-label">
          Style Dynamics: <strong className="wz-input-mono">{p5.style_dynamics} / 127</strong>
          <input
            type="range"
            className="wz-range"
            min={40}
            max={127}
            value={p5.style_dynamics}
            onChange={(e) => onUpdatePhase5({ style_dynamics: Number(e.target.value) })}
          />
        </label>
      </section>

      {/* OTS 1–4 Right-Hand Voice Presets */}
      <section className="wz-panel">
        <h3 className="wz-panel-title">One Touch Settings (OTS 1–4)</h3>
        <div className="wz-ots-grid">
          {(p5.ots_presets ?? []).map((preset: OTSPreset, otsIdx: number) => {
            const r1 = preset.parts[0];
            if (!r1) return null;
            return (
              <div key={preset.index ?? otsIdx + 1} className="wz-ots-card">
                <div className="wz-row" style={{ justifyContent: "space-between" }}>
                  <span className="wz-badge wz-badge-cyan">OTS {otsIdx + 1}</span>
                  <span style={{ fontSize: 10, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                    {r1.msb}/{r1.lsb}/{r1.pc_midi}
                  </span>
                </div>
                <button
                  type="button"
                  className="wz-btn wz-btn-sm"
                  style={{ width: "100%" }}
                  onClick={() =>
                    onOpenVoicePicker({
                      kind: "ots",
                      otsIndex: otsIdx,
                      partIndex: 0,
                      isDrumOnly: false,
                      title: `OTS ${otsIdx + 1} — Right 1 Voice`,
                      currentMsb: r1.msb,
                      currentLsb: r1.lsb,
                      currentPcMidi: r1.pc_midi,
                    })
                  }
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {r1.voice_name}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <button
        id="wizard-approve-5"
        type="button"
        className="wz-btn wz-btn-primary"
        disabled={busy}
        onClick={onApprove}
      >
        <CheckCircle2 size={16} /> Approve Phase 5 → Simulate & Export
      </button>
    </>
  );
};
