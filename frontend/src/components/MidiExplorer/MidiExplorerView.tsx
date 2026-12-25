import { useEffect, useMemo, useState } from "react";
import {
  AudioWaveform,
  Cpu,
  Drum,
  Layers,
  Loader2,
  Music,
  Package,
  Play,
  Radio,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  type MegaVoiceMap,
  type MegaVoiceVelocityLayer,
  getEffects,
  getMidiProtocol,
  getSartArticulations,
  getVoiceCategories,
  isCatalogLoaded,
  loadCatalog,
  refreshExpansionPacks,
  searchDrumKits,
  searchVoices,
} from "../../data/midiCatalog";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { DrumKitPads } from "./DrumKitPads";
import { ExpansionPackPanel } from "./ExpansionPackPanel";
import {
  VOICE_TYPE_CHIPS,
  countExpansionDrumKits,
  countExpansionVoices,
  filterExpansionVoices,
  isMegaVoiceEntry,
  pad3,
  searchVoicesPaginated,
  voiceTypeBadgeClass,
} from "./midiHelpers";
import "./MidiExplorer.css";

export interface MidiExplorerViewProps {
  onAuditionVoice?: (voice: {
    name: string;
    msb: number;
    lsb: number;
    pc_midi: number;
    is_drum?: boolean;
  }) => void;
  onAuditionDrumNote?: (
    kit: { name: string; msb: number; lsb: number; pc_midi: number },
    noteNum: number,
    velocity?: number
  ) => void;
  outputMode?: "browser" | "midi" | "both";
}

type SubTab = "voices" | "kits" | "megasart" | "effects" | "expansion";
type EffectBlockKey = "reverb" | "chorus" | "variation";
type ProtocolSectionKey = "channel" | "nrpn" | "xg" | "sysex" | "song";

const PAGE_SIZE = 50;
const KEY_CCS = new Set(["00", "07", "0A", "0B", "20", "40", "5B", "5D", "5E", "0", "7", "10", "11", "32", "64", "91", "93", "94"]);

function asStr(value: unknown, fallback = "-"): string {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function formatRxTx(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const entries = Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k.replace(/_/g, " ")}:${String(v)}`);
  return entries.join(" · ");
}

function classifyVelocityLayer(
  layer: MegaVoiceVelocityLayer,
  safeOpenMax: number | null
): "safe" | "muted" | "sfx" {
  const art = layer.articulation.toLowerCase();
  if (art.includes("noise") || art.includes("sfx") || art.includes("fret") || art.includes("body") || art.includes("harmonics")) {
    return "sfx";
  }
  if (safeOpenMax !== null && layer.vel_min > safeOpenMax) {
    return "muted";
  }
  if (safeOpenMax !== null && layer.vel_max <= safeOpenMax) {
    return "safe";
  }
  if (art.includes("open") || art.includes("soft") || art.includes("med") || art.includes("hard")) {
    return "safe";
  }
  return "muted";
}

function groupMegaLayers(mv: MegaVoiceMap): Array<{ label: string; layers: MegaVoiceVelocityLayer[] }> {
  const groups = new Map<string, MegaVoiceVelocityLayer[]>();
  for (const layer of mv.velocity_layers ?? []) {
    const ext = layer as MegaVoiceVelocityLayer & { element?: string };
    const key = ext.element ? String(ext.element) : "All Keys";
    const list = groups.get(key) ?? [];
    list.push(layer);
    groups.set(key, list);
  }
  return Array.from(groups.entries()).map(([label, layers]) => ({
    label,
    layers: [...layers].sort((a, b) => a.vel_min - b.vel_min),
  }));
}

export function MidiExplorerView({
  onAuditionVoice,
  onAuditionDrumNote,
  outputMode = "browser",
}: MidiExplorerViewProps) {
  const [activeTab, setActiveTab] = useState<SubTab>("voices");
  const [loading, setLoading] = useState<boolean>(!isCatalogLoaded());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [megaVoiceMaps, setMegaVoiceMaps] = useState<MegaVoiceMap[]>([]);
  const [catalogVersion, setCatalogVersion] = useState<number>(0);

  // Voices tab state
  const [voiceQuery, setVoiceQuery] = useState<string>("");
  const [voiceType, setVoiceType] = useState<string>("All");
  const [voiceCategory, setVoiceCategory] = useState<string>("All");
  const [voiceLimit, setVoiceLimit] = useState<number>(PAGE_SIZE);
  const [lastAuditionId, setLastAuditionId] = useState<string | null>(null);

  // Mega & S.Art tab state
  const [megaMode, setMegaMode] = useState<"mega" | "sart">("mega");
  const [megaQuery, setMegaQuery] = useState<string>("");
  const [sartFilter, setSartFilter] = useState<"all" | "sart2" | "sartplus">("all");

  // Effects & MIDI tab state
  const [efxMode, setEfxMode] = useState<"effects" | "protocol">("effects");
  const [efxBlock, setEfxBlock] = useState<EffectBlockKey>("reverb");
  const [efxQuery, setEfxQuery] = useState<string>("");
  const [efxCategory, setEfxCategory] = useState<string>("All");
  const [efxLimit, setEfxLimit] = useState<number>(PAGE_SIZE);
  const [protoSection, setProtoSection] = useState<ProtocolSectionKey>("channel");
  const [protoQuery, setProtoQuery] = useState<string>("");
  const [keyCcOnly, setKeyCcOnly] = useState<boolean>(false);
  const [protoLimit, setProtoLimit] = useState<number>(60);

  const loadAll = () => {
    setLoading(true);
    setLoadError(null);
    loadCatalog()
      .then((cache) => {
        setMegaVoiceMaps(cache.megaVoiceMaps ?? []);
        setLoading(false);
        setCatalogVersion((v) => v + 1);
      })
      .catch((err) => {
        setLoadError(err instanceof Error ? err.message : "Failed to load PSR-SX920 catalog.");
        setLoading(false);
      });
  };

  useEffect(() => {
    refreshExpansionPacks();
    loadAll();
  }, []);

  const auditionVoice = (
    voice: { name: string; msb: number; lsb: number; pc_midi: number; is_drum?: boolean },
    keyId?: string
  ) => {
    if (keyId) {
      setLastAuditionId(keyId);
      setTimeout(() => {
        setLastAuditionId((prev) => (prev === keyId ? null : prev));
      }, 900);
    }
    if (onAuditionVoice) {
      onAuditionVoice(voice);
    } else {
      spessaAudioEngine.auditionVoice(voice, Boolean(voice.is_drum)).catch(() => {});
    }
  };

  const categories = useMemo(() => {
    void catalogVersion;
    return getVoiceCategories(true);
  }, [catalogVersion, loading]);

  const voiceResult = useMemo(() => {
    void catalogVersion;
    if (loading) return { items: [], total: 0 };
    if (voiceType === "Expansion") {
      const all = filterExpansionVoices(voiceQuery, voiceCategory);
      return { items: all.slice(0, voiceLimit), total: all.length };
    }
    return searchVoicesPaginated(
      {
        query: voiceQuery,
        category: voiceCategory === "All" ? "" : voiceCategory,
        voiceType: voiceType === "All" ? "" : voiceType,
        includeExpansion: true,
      },
      voiceLimit
    );
  }, [loading, catalogVersion, voiceQuery, voiceCategory, voiceType, voiceLimit]);

  const drumKits = useMemo(() => {
    void catalogVersion;
    if (loading) return [];
    return searchDrumKits("", true);
  }, [loading, catalogVersion]);

  const totalVoiceBadge = useMemo(() => {
    void catalogVersion;
    const expV = countExpansionVoices();
    const base = isCatalogLoaded() ? searchVoices({ includeExpansion: false, limit: 1 }).total : 2403;
    return base + expV;
  }, [catalogVersion, loading]);

  const totalKitBadge = useMemo(() => {
    void catalogVersion;
    if (isCatalogLoaded()) return drumKits.length;
    return 89 + countExpansionDrumKits();
  }, [catalogVersion, drumKits.length, loading]);

  const filteredMegaVoices = useMemo(() => {
    const tokens = megaQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return megaVoiceMaps;
    return megaVoiceMaps.filter((mv) => {
      const hay = [
        mv.name,
        mv.bank_label,
        `${mv.msb}/${mv.lsb}/${mv.pc_midi}`,
        ...(mv.velocity_layers ?? []).map((l) => l.articulation),
        ...(mv.high_note_sfx ?? []).map((s) => s.articulation),
      ]
        .join(" ")
        .toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [megaVoiceMaps, megaQuery]);

  const sartData = useMemo(() => {
    void catalogVersion;
    return getSartArticulations();
  }, [catalogVersion, loading]);

  const filteredSartEntries = useMemo(() => {
    if (!sartData) return [];
    const tokens = megaQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list: Array<{ kind: "sart2" | "sartplus"; raw: Record<string, unknown> }> = [];
    if (sartFilter === "all" || sartFilter === "sart2") {
      for (const item of sartData.s_art2 ?? []) list.push({ kind: "sart2", raw: item });
    }
    if (sartFilter === "all" || sartFilter === "sartplus") {
      for (const item of sartData.s_art_plus ?? []) list.push({ kind: "sartplus", raw: item });
    }
    if (tokens.length === 0) return list;
    return list.filter(({ raw }) => {
      const hay = JSON.stringify(raw).toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [sartData, sartFilter, megaQuery]);

  const effectsData = useMemo(() => {
    void catalogVersion;
    return getEffects();
  }, [catalogVersion, loading]);

  const activeEffectsList = useMemo(() => {
    if (!effectsData) return [];
    if (efxBlock === "reverb") return effectsData.reverb_block ?? [];
    if (efxBlock === "chorus") return effectsData.chorus_block ?? [];
    return effectsData.variation_insertion_block ?? [];
  }, [effectsData, efxBlock]);

  const efxCategories = useMemo(() => {
    const set = new Set<string>();
    for (const item of activeEffectsList) {
      if (typeof item.category === "string" && item.category) set.add(item.category);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [activeEffectsList]);

  const filteredEffects = useMemo(() => {
    const tokens = efxQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return activeEffectsList.filter((item) => {
      if (efxCategory !== "All" && asStr(item.category, "") !== efxCategory) return false;
      if (tokens.length === 0) return true;
      const hay = [
        item.name,
        item.category,
        item.description,
        item.parameter_list,
        `${String(item.msb)}/${String(item.lsb)}`,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [activeEffectsList, efxCategory, efxQuery]);

  const protocolData = useMemo(() => {
    void catalogVersion;
    return getMidiProtocol();
  }, [catalogVersion, loading]);

  const protocolRows = useMemo(() => {
    if (!protocolData) return [];
    const tokens = protoQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let rows: Array<Record<string, unknown>> = [];
    if (protoSection === "channel") rows = protocolData.channel_messages ?? [];
    else if (protoSection === "nrpn") rows = protocolData.nrpn_rpn ?? [];
    else if (protoSection === "xg") rows = protocolData.xg_parameter_change_table ?? [];
    else if (protoSection === "sysex") {
      rows = [
        ...(protocolData.sysex_messages_1 ?? []),
        ...(protocolData.sysex_messages_2 ?? []),
      ];
    } else {
      rows = [
        ...(protocolData.song_meta_events ?? []).map((r) => ({ ...r, _kind: "Meta" })),
        ...(protocolData.song_sysex_messages ?? []).map((r) => ({ ...r, _kind: "SysEx" })),
      ];
    }

    return rows.filter((row) => {
      if (protoSection === "channel" && keyCcOnly) {
        const d1 = asStr(row.data1_hex, "").trim().toUpperCase();
        const isCc = asStr(row.event, "").toLowerCase().includes("control");
        if (!isCc || !KEY_CCS.has(d1)) return false;
      }
      if (tokens.length === 0) return true;
      const hay = JSON.stringify(row).toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [protocolData, protoSection, protoQuery, keyCcOnly]);

  const handlePacksChanged = () => {
    refreshExpansionPacks();
    setCatalogVersion((v) => v + 1);
  };

  return (
    <div className="me-root" id="midi-explorer-root">
      {/* Header strip */}
      <div className="me-header">
        <div className="me-header-title-wrap">
          <h2 className="me-header-title">
            <Cpu size={16} color="var(--accent-cyan)" />
            PSR-SX920 MIDI Explorer
          </h2>
          <span className="me-header-sub">
            {totalVoiceBadge.toLocaleString()} Voices · {totalKitBadge} Kits · {megaVoiceMaps.length || 82} Mega · 528 DSP FX
          </span>
        </div>
        <span className="me-route-pill" data-mode={outputMode} title="Audition output routing">
          <Radio size={11} />
          {outputMode === "both" ? "Audio+MIDI" : outputMode === "midi" ? "MIDI Out" : "Browser"}
        </span>
      </div>

      {/* 5 Sub-Tabs */}
      <div className="me-tab-rail" role="tablist" aria-label="MIDI Explorer sections">
        <button
          id="midi-tab-voices"
          type="button"
          role="tab"
          className="me-tab-btn"
          aria-selected={activeTab === "voices"}
          onClick={() => setActiveTab("voices")}
        >
          <Music size={14} />
          Voices
          <span className="me-tab-count">{totalVoiceBadge.toLocaleString()}</span>
        </button>

        <button
          id="midi-tab-kits"
          type="button"
          role="tab"
          className="me-tab-btn"
          aria-selected={activeTab === "kits"}
          onClick={() => setActiveTab("kits")}
        >
          <Drum size={14} />
          Drum Kits
          <span className="me-tab-count">{totalKitBadge}</span>
        </button>

        <button
          id="midi-tab-megasart"
          type="button"
          role="tab"
          className="me-tab-btn"
          aria-selected={activeTab === "megasart"}
          onClick={() => setActiveTab("megasart")}
        >
          <Layers size={14} />
          Mega &amp; S.Art
        </button>

        <button
          id="midi-tab-effects"
          type="button"
          role="tab"
          className="me-tab-btn"
          aria-selected={activeTab === "effects"}
          onClick={() => setActiveTab("effects")}
        >
          <AudioWaveform size={14} />
          Effects &amp; MIDI
        </button>

        <button
          id="midi-tab-expansion"
          type="button"
          role="tab"
          className="me-tab-btn"
          aria-selected={activeTab === "expansion"}
          onClick={() => setActiveTab("expansion")}
        >
          <Package size={14} />
          Expansion
        </button>
      </div>

      {/* Loading / Error states for catalog-backed tabs */}
      {activeTab !== "expansion" && loading ? (
        <div className="me-state-box">
          <Loader2 size={26} className="me-spinner" color="var(--accent-cyan)" />
          <div>Loading verified Yamaha PSR-SX920 MIDI database...</div>
        </div>
      ) : activeTab !== "expansion" && loadError ? (
        <div className="me-state-box">
          <div style={{ color: "var(--accent-rose)", fontWeight: 600 }}>{loadError}</div>
          <button type="button" className="me-btn me-btn-primary" onClick={loadAll}>
            Retry Load
          </button>
        </div>
      ) : (
        <>
          {/* 1. VOICES TAB */}
          {activeTab === "voices" && (
            <div className="me-panel" role="tabpanel" aria-labelledby="midi-tab-voices">
              <div className="me-controls-row">
                <div className="me-search-wrap">
                  <Search size={15} className="me-search-icon" />
                  <input
                    id="midi-voice-search"
                    type="search"
                    className="me-input me-input-search"
                    placeholder="Search 2,403+ voices (CFX, Sitar, Strings, 104/21/0...)"
                    value={voiceQuery}
                    onChange={(e) => {
                      setVoiceQuery(e.target.value);
                      setVoiceLimit(PAGE_SIZE);
                    }}
                  />
                  {voiceQuery && (
                    <button
                      type="button"
                      className="me-clear-btn"
                      aria-label="Clear voice search"
                      onClick={() => setVoiceQuery("")}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>

                <select
                  id="midi-voice-category"
                  className="me-select"
                  value={voiceCategory}
                  onChange={(e) => {
                    setVoiceCategory(e.target.value);
                    setVoiceLimit(PAGE_SIZE);
                  }}
                  aria-label="Voice category filter"
                >
                  <option value="All">All Categories</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div className="me-chip-rail" role="group" aria-label="Voice type filters">
                {VOICE_TYPE_CHIPS.map((type) => (
                  <button
                    key={type}
                    type="button"
                    id={`midi-vtype-${type.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
                    className={`me-chip ${
                      type === "Expansion"
                        ? "me-chip-emerald"
                        : type === "MegaVoice"
                          ? "me-chip-amber"
                          : ""
                    }`}
                    aria-pressed={voiceType === type}
                    onClick={() => {
                      setVoiceType(type);
                      setVoiceLimit(PAGE_SIZE);
                    }}
                  >
                    {type}
                  </button>
                ))}
              </div>

              <div className="me-meta-bar">
                <span>
                  Showing <strong>{voiceResult.items.length}</strong> of{" "}
                  <strong>{voiceResult.total.toLocaleString()}</strong> voices
                </span>
                <span className="me-pc-sub">Format: MSB · LSB · PC (1–128) / (0–127)</span>
              </div>

              {voiceResult.total === 0 ? (
                <div className="me-state-box">
                  <div>
                    {voiceType === "Expansion"
                      ? "No expansion voices installed yet. Use the Expansion tab to import a pack."
                      : "No voices match your search criteria."}
                  </div>
                  <button
                    type="button"
                    className="me-btn"
                    onClick={() => {
                      setVoiceQuery("");
                      setVoiceType("All");
                      setVoiceCategory("All");
                    }}
                  >
                    Reset Filters
                  </button>
                </div>
              ) : (
                <>
                  <div className="me-list me-list-grid">
                    {voiceResult.items.map((v) => {
                      const mega = isMegaVoiceEntry(v);
                      const isDrum = v.msb === 126 || v.msb === 127 || v.msb === 120;
                      const playing = lastAuditionId === v.id;
                      return (
                        <div key={v.id} className="me-voice-card">
                          <div className="me-voice-top">
                            <div className="me-voice-info">
                              <span className="me-voice-name">{v.name}</span>
                              <div className="me-voice-badges">
                                <span className={voiceTypeBadgeClass(v.voice_type, false)}>
                                  {v.voice_type}
                                </span>
                                <span className="me-voice-cat">{v.category}</span>
                                {v.is_expansion && (
                                  <span className="me-badge me-badge-expansion">
                                    EXP{v.expansion_pack_name ? ` · ${v.expansion_pack_name}` : ""}
                                  </span>
                                )}
                                {mega && (
                                  <span className="me-badge me-badge-mega">
                                    Vel-Switch
                                  </span>
                                )}
                              </div>
                            </div>

                            <button
                              type="button"
                              className={`me-audition-btn ${playing ? "is-playing" : ""}`}
                              aria-label={`Audition ${v.name}`}
                              onClick={() =>
                                auditionVoice(
                                  {
                                    name: v.name,
                                    msb: v.msb,
                                    lsb: v.lsb,
                                    pc_midi: v.pc_midi,
                                    is_drum: isDrum,
                                  },
                                  v.id
                                )
                              }
                            >
                              <Play size={13} />
                              {playing ? "Playing" : "Audition"}
                            </button>
                          </div>

                          <div className="me-voice-bottom">
                            <span className="me-mono-pill">
                              MSB {pad3(v.msb)} · LSB {pad3(v.lsb)} · PC {v.pc_display} ({v.pc_midi})
                            </span>
                            {v.sub_category && v.sub_category !== "-" && (
                              <span className="me-pc-sub">{v.sub_category}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {voiceResult.items.length < voiceResult.total && (
                    <div className="me-load-more">
                      <button
                        type="button"
                        id="midi-voices-load-more"
                        className="me-btn me-btn-primary"
                        onClick={() => setVoiceLimit((n) => n + PAGE_SIZE)}
                      >
                        Load More ({voiceResult.total - voiceResult.items.length} remaining)
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 2. DRUM KITS TAB */}
          {activeTab === "kits" && (
            <div role="tabpanel" aria-labelledby="midi-tab-kits">
              <DrumKitPads
                drumKits={drumKits}
                onAuditionVoice={(v) => auditionVoice(v)}
                onAuditionDrumNote={onAuditionDrumNote}
                outputMode={outputMode}
              />
            </div>
          )}

          {/* 3. MEGA & S.ART TAB */}
          {activeTab === "megasart" && (
            <div className="me-panel" role="tabpanel" aria-labelledby="midi-tab-megasart">
              <div className="me-subtoggle" role="group" aria-label="MegaVoice or S.Art mode">
                <button
                  type="button"
                  id="midi-mega-mode-btn"
                  className="me-subtoggle-btn"
                  aria-pressed={megaMode === "mega"}
                  onClick={() => setMegaMode("mega")}
                >
                  <Layers size={14} />
                  MegaVoice Maps ({megaVoiceMaps.length})
                </button>
                <button
                  type="button"
                  id="midi-sart-mode-btn"
                  className="me-subtoggle-btn"
                  aria-pressed={megaMode === "sart"}
                  onClick={() => setMegaMode("sart")}
                >
                  <Sparkles size={14} />
                  S.Art2 &amp; S.Art+ ({(sartData?.s_art2?.length ?? 0) + (sartData?.s_art_plus?.length ?? 0)})
                </button>
              </div>

              <div className="me-controls-row">
                <div className="me-search-wrap">
                  <Search size={15} className="me-search-icon" />
                  <input
                    id="midi-megasart-search"
                    type="search"
                    className="me-input me-input-search"
                    placeholder={
                      megaMode === "mega"
                        ? "Search MegaVoices or articulation (slide, mute, fret...)"
                        : "Search S.Art2 / S.Art+ voices or articulations..."
                    }
                    value={megaQuery}
                    onChange={(e) => setMegaQuery(e.target.value)}
                  />
                  {megaQuery && (
                    <button
                      type="button"
                      className="me-clear-btn"
                      aria-label="Clear filter"
                      onClick={() => setMegaQuery("")}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
              </div>

              {megaMode === "mega" ? (
                <>
                  <div className="me-note-banner">
                    <div>
                      <strong style={{ color: "var(--accent-emerald)" }}>Green</strong> = Safe Open Velocity (1–safe max) ·{" "}
                      <strong style={{ color: "var(--accent-amber)" }}>Amber</strong> = Dead/Mute/Slide/Hammer ·{" "}
                      <strong style={{ color: "var(--accent-rose)" }}>Rose</strong> = Harmonics/SFX Noise
                    </div>
                  </div>

                  {filteredMegaVoices.length === 0 ? (
                    <div className="me-state-box">No MegaVoice maps match your filter.</div>
                  ) : (
                    <div className="me-list me-list-grid">
                      {filteredMegaVoices.map((mv) => {
                        const groups = groupMegaLayers(mv);
                        return (
                          <div key={mv.id} className="me-voice-card">
                            <div className="me-voice-top">
                              <div className="me-voice-info">
                                <span className="me-voice-name">{mv.name}</span>
                                <div className="me-voice-badges">
                                  <span className="me-mono-pill">
                                    {pad3(mv.msb)} · {pad3(mv.lsb)} · PC {mv.pc_display} ({mv.pc_midi})
                                  </span>
                                  {mv.safe_open_velocity_max !== null && (
                                    <span className="me-badge me-badge-expansion">
                                      Safe Vel ≤ {mv.safe_open_velocity_max}
                                    </span>
                                  )}
                                  {mv.safe_max_note_below_c6 !== null && (
                                    <span className="me-badge">
                                      Note ≤ #{mv.safe_max_note_below_c6}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="me-audition-btn"
                                aria-label={`Audition ${mv.name}`}
                                onClick={() =>
                                  auditionVoice({
                                    name: mv.name,
                                    msb: mv.msb,
                                    lsb: mv.lsb,
                                    pc_midi: mv.pc_midi,
                                    is_drum: false,
                                  })
                                }
                              >
                                <Play size={13} />
                              </button>
                            </div>

                            {groups.map((grp) => (
                              <div key={grp.label} className="me-mv-group">
                                {groups.length > 1 && (
                                  <span className="me-mv-group-title">{grp.label}</span>
                                )}
                                <div
                                  className="me-mv-bar"
                                  role="img"
                                  aria-label={`Velocity layers for ${mv.name} ${grp.label}`}
                                >
                                  {grp.layers.map((layer, idx) => {
                                    const widthPct = Math.max(
                                      4,
                                      ((layer.vel_max - layer.vel_min + 1) / 127) * 100
                                    );
                                    const cls = classifyVelocityLayer(layer, mv.safe_open_velocity_max);
                                    return (
                                      <div
                                        key={`${grp.label}-${idx}`}
                                        className={`me-mv-seg me-mv-seg-${cls}`}
                                        style={{ width: `${widthPct}%` }}
                                        title={`${layer.vel_min}–${layer.vel_max}: ${layer.articulation}`}
                                      >
                                        {widthPct >= 14 ? layer.articulation : ""}
                                      </div>
                                    );
                                  })}
                                </div>
                                <div className="me-mv-legend">
                                  {grp.layers.map((layer, idx) => {
                                    const cls = classifyVelocityLayer(layer, mv.safe_open_velocity_max);
                                    return (
                                      <span
                                        key={`${grp.label}-leg-${idx}`}
                                        className={`me-mv-layer-chip is-${cls}`}
                                      >
                                        {layer.vel_min}–{layer.vel_max}: {layer.articulation}
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}

                            {(mv.high_note_sfx ?? []).length > 0 && (
                              <div className="me-mv-sfx-box">
                                <strong style={{ color: "var(--accent-rose)" }}>High-Note SFX: </strong>
                                {mv.high_note_sfx
                                  .map(
                                    (s) =>
                                      `${s.articulation} (${s.note_range_label} / #${s.note_min}–${s.note_max})`
                                  )
                                  .join(" · ")}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="me-chip-rail" role="group" aria-label="S.Art family filter">
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={sartFilter === "all"}
                      onClick={() => setSartFilter("all")}
                    >
                      All ({(sartData?.s_art2?.length ?? 0) + (sartData?.s_art_plus?.length ?? 0)})
                    </button>
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={sartFilter === "sart2"}
                      onClick={() => setSartFilter("sart2")}
                    >
                      S.Art2 ({sartData?.s_art2?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip me-chip-amber"
                      aria-pressed={sartFilter === "sartplus"}
                      onClick={() => setSartFilter("sartplus")}
                    >
                      S.Art+ ({sartData?.s_art_plus?.length ?? 0})
                    </button>
                  </div>

                  {filteredSartEntries.length === 0 ? (
                    <div className="me-state-box">No S.Art articulation entries match your filter.</div>
                  ) : (
                    <div className="me-list me-list-grid">
                      {filteredSartEntries.map(({ kind, raw }, idx) => {
                        const name = asStr(raw.name);
                        const msb = Number(raw.msb ?? 0);
                        const lsb = Number(raw.lsb ?? 0);
                        const pcMidi = Number(raw.pc_midi ?? 0);
                        const pcDisplay = Number(raw.pc_display ?? pcMidi + 1);
                        const keyOn = (raw.key_on ?? {}) as Record<string, unknown>;
                        const keyOff = (raw.key_off ?? {}) as Record<string, unknown>;
                        const autoArt = (raw.auto_articulation ?? null) as Record<string, unknown> | null;
                        const plusArt = (raw.articulation ?? null) as Record<string, unknown> | null;

                        return (
                          <div key={asStr(raw.id, `${kind}-${idx}`)} className="me-voice-card">
                            <div className="me-voice-top">
                              <div className="me-voice-info">
                                <span className="me-voice-name">{name}</span>
                                <div className="me-voice-badges">
                                  <span
                                    className={
                                      kind === "sart2"
                                        ? "me-badge me-badge-sart2"
                                        : "me-badge me-badge-sartplus"
                                    }
                                  >
                                    {asStr(raw.voice_type, kind === "sart2" ? "S.Art2" : "S.Art+")}
                                  </span>
                                  <span className="me-voice-cat">{asStr(raw.category)}</span>
                                </div>
                              </div>
                              <button
                                type="button"
                                className="me-audition-btn"
                                aria-label={`Audition ${name}`}
                                onClick={() =>
                                  auditionVoice({ name, msb, lsb, pc_midi: pcMidi, is_drum: false })
                                }
                              >
                                <Play size={13} />
                              </button>
                            </div>

                            <span className="me-mono-pill">
                              {pad3(msb)} · {pad3(lsb)} · PC {pcDisplay} ({pcMidi})
                            </span>

                            <div className="me-art-grid">
                              <div className="me-art-box">
                                <span className="me-art-box-label">Key On</span>
                                {Object.entries(keyOn).map(([k, v]) => (
                                  <div key={k} className="me-art-kv">
                                    <span>{k.toUpperCase()}:</span> {asStr(v)}
                                  </div>
                                ))}
                              </div>
                              <div className="me-art-box">
                                <span className="me-art-box-label">Key Off / Hi-Vel</span>
                                {Object.entries(keyOff).map(([k, v]) => (
                                  <div key={k} className="me-art-kv">
                                    <span>{k.toUpperCase()}:</span> {asStr(v)}
                                  </div>
                                ))}
                                {Boolean(raw.hi_velocity) && raw.hi_velocity !== "-" && (
                                  <div className="me-art-kv">
                                    <span>HI-VEL:</span> {asStr(raw.hi_velocity)}
                                  </div>
                                )}
                              </div>
                            </div>

                            {(autoArt || plusArt) && (
                              <div className="me-art-box">
                                <span className="me-art-box-label">
                                  {autoArt ? "Auto Articulation (S.Art2)" : "Articulation Modes (S.Art+)"}
                                </span>
                                <div className="me-voice-badges">
                                  {Object.entries(autoArt ?? plusArt ?? {}).map(([k, v]) => (
                                    <span key={k} className="me-mv-layer-chip">
                                      {k}: {asStr(v)}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 4. EFFECTS & MIDI PROTOCOL TAB */}
          {activeTab === "effects" && (
            <div className="me-panel" role="tabpanel" aria-labelledby="midi-tab-effects">
              <div className="me-subtoggle" role="group" aria-label="DSP Effects or MIDI Protocol">
                <button
                  type="button"
                  id="midi-efx-mode-btn"
                  className="me-subtoggle-btn"
                  aria-pressed={efxMode === "effects"}
                  onClick={() => setEfxMode("effects")}
                >
                  <AudioWaveform size={14} />
                  DSP Effects (528)
                </button>
                <button
                  type="button"
                  id="midi-proto-mode-btn"
                  className="me-subtoggle-btn"
                  aria-pressed={efxMode === "protocol"}
                  onClick={() => setEfxMode("protocol")}
                >
                  <Cpu size={14} />
                  MIDI Protocol
                </button>
              </div>

              {efxMode === "effects" ? (
                <>
                  <div className="me-chip-rail" role="group" aria-label="DSP Effect blocks">
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={efxBlock === "reverb"}
                      onClick={() => {
                        setEfxBlock("reverb");
                        setEfxCategory("All");
                        setEfxLimit(PAGE_SIZE);
                      }}
                    >
                      Reverb ({effectsData?.reverb_block?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={efxBlock === "chorus"}
                      onClick={() => {
                        setEfxBlock("chorus");
                        setEfxCategory("All");
                        setEfxLimit(PAGE_SIZE);
                      }}
                    >
                      Chorus ({effectsData?.chorus_block?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip me-chip-amber"
                      aria-pressed={efxBlock === "variation"}
                      onClick={() => {
                        setEfxBlock("variation");
                        setEfxCategory("All");
                        setEfxLimit(PAGE_SIZE);
                      }}
                    >
                      Variation / Insertion ({effectsData?.variation_insertion_block?.length ?? 0})
                    </button>
                  </div>

                  <div className="me-controls-row">
                    <div className="me-search-wrap">
                      <Search size={15} className="me-search-icon" />
                      <input
                        id="midi-effect-search"
                        type="search"
                        className="me-input me-input-search"
                        placeholder="Search DSP effects (Hall, Delay, Chorus, Rotary...)"
                        value={efxQuery}
                        onChange={(e) => {
                          setEfxQuery(e.target.value);
                          setEfxLimit(PAGE_SIZE);
                        }}
                      />
                      {efxQuery && (
                        <button
                          type="button"
                          className="me-clear-btn"
                          aria-label="Clear effect search"
                          onClick={() => setEfxQuery("")}
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>

                    <select
                      className="me-select"
                      value={efxCategory}
                      onChange={(e) => {
                        setEfxCategory(e.target.value);
                        setEfxLimit(PAGE_SIZE);
                      }}
                      aria-label="Effect category filter"
                    >
                      <option value="All">All Effect Categories</option>
                      {efxCategories.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="me-meta-bar">
                    <span>
                      Showing {Math.min(efxLimit, filteredEffects.length)} of {filteredEffects.length} effect(s)
                    </span>
                  </div>

                  {filteredEffects.length === 0 ? (
                    <div className="me-state-box">No DSP effects match your filter.</div>
                  ) : (
                    <>
                      <div className="me-list me-list-grid">
                        {filteredEffects.slice(0, efxLimit).map((fx, idx) => (
                          <div key={`${efxBlock}-${asStr(fx.name)}-${idx}`} className="me-voice-card">
                            <div className="me-voice-top">
                              <div className="me-voice-info">
                                <span className="me-voice-name">{asStr(fx.name)}</span>
                                <div className="me-voice-badges">
                                  <span className="me-badge me-badge-live">{asStr(fx.category)}</span>
                                  {Boolean(fx.parameter_list) && (
                                    <span className="me-badge">{asStr(fx.parameter_list)}</span>
                                  )}
                                </div>
                              </div>
                              <span className="me-mono-pill">
                                MSB {String(fx.msb ?? 0).padStart(2, "0")} · LSB {String(fx.lsb ?? 0).padStart(2, "0")}
                              </span>
                            </div>
                            {Boolean(fx.description) && (
                              <div className="me-proto-desc">{asStr(fx.description)}</div>
                            )}
                          </div>
                        ))}
                      </div>

                      {efxLimit < filteredEffects.length && (
                        <div className="me-load-more">
                          <button
                            type="button"
                            className="me-btn me-btn-primary"
                            onClick={() => setEfxLimit((n) => n + PAGE_SIZE)}
                          >
                            Load More ({filteredEffects.length - efxLimit} remaining)
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="me-chip-rail" role="group" aria-label="MIDI protocol sections">
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={protoSection === "channel"}
                      onClick={() => {
                        setProtoSection("channel");
                        setProtoLimit(60);
                      }}
                    >
                      Channel Messages ({protocolData?.channel_messages?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={protoSection === "nrpn"}
                      onClick={() => {
                        setProtoSection("nrpn");
                        setProtoLimit(60);
                      }}
                    >
                      NRPN / RPN ({protocolData?.nrpn_rpn?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip"
                      aria-pressed={protoSection === "xg"}
                      onClick={() => {
                        setProtoSection("xg");
                        setProtoLimit(60);
                      }}
                    >
                      XG Params ({protocolData?.xg_parameter_change_table?.length ?? 0})
                    </button>
                    <button
                      type="button"
                      className="me-chip me-chip-amber"
                      aria-pressed={protoSection === "sysex"}
                      onClick={() => {
                        setProtoSection("sysex");
                        setProtoLimit(60);
                      }}
                    >
                      SysEx ({(protocolData?.sysex_messages_1?.length ?? 0) + (protocolData?.sysex_messages_2?.length ?? 0)})
                    </button>
                    <button
                      type="button"
                      className="me-chip me-chip-emerald"
                      aria-pressed={protoSection === "song"}
                      onClick={() => {
                        setProtoSection("song");
                        setProtoLimit(60);
                      }}
                    >
                      Song Meta &amp; SysEx ({(protocolData?.song_meta_events?.length ?? 0) + (protocolData?.song_sysex_messages?.length ?? 0)})
                    </button>
                  </div>

                  <div className="me-controls-row">
                    <div className="me-search-wrap">
                      <Search size={15} className="me-search-icon" />
                      <input
                        id="midi-protocol-search"
                        type="search"
                        className="me-input me-input-search"
                        placeholder="Search CC, hex address, SysEx, Master Tune..."
                        value={protoQuery}
                        onChange={(e) => {
                          setProtoQuery(e.target.value);
                          setProtoLimit(60);
                        }}
                      />
                      {protoQuery && (
                        <button
                          type="button"
                          className="me-clear-btn"
                          aria-label="Clear protocol search"
                          onClick={() => setProtoQuery("")}
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>

                    {protoSection === "channel" && (
                      <button
                        type="button"
                        className="me-chip me-chip-amber"
                        aria-pressed={keyCcOnly}
                        onClick={() => setKeyCcOnly((v) => !v)}
                      >
                        Key CCs Only
                      </button>
                    )}
                  </div>

                  {protoSection === "channel" && (protocolData?.channel_messages_notes?.length ?? 0) > 0 && (
                    <div className="me-note-banner">
                      {protocolData!.channel_messages_notes.map((note, idx) => (
                        <div key={idx}>{note}</div>
                      ))}
                    </div>
                  )}

                  <div className="me-meta-bar">
                    <span>
                      Showing {Math.min(protoLimit, protocolRows.length)} of {protocolRows.length} entries
                    </span>
                  </div>

                  {protocolRows.length === 0 ? (
                    <div className="me-state-box">No MIDI protocol entries match your search.</div>
                  ) : (
                    <>
                      <div className="me-list">
                        {protocolRows.slice(0, protoLimit).map((row, idx) => {
                          if (protoSection === "channel") {
                            return (
                              <div key={`cm-${idx}`} className="me-voice-card">
                                <div className="me-voice-top">
                                  <div className="me-voice-info">
                                    <span className="me-voice-name">
                                      {asStr(row.event)} — {asStr(row.data1_parameter)}
                                    </span>
                                    <div className="me-voice-badges">
                                      <span className="me-mono-pill">
                                        {asStr(row.status_hex)} · D1 {asStr(row.data1_hex)}
                                      </span>
                                      {Boolean(row.data2_hex) && (
                                        <span className="me-badge">D2 {asStr(row.data2_hex)}</span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                                {Boolean(row.data2_parameter) && (
                                  <div className="me-proto-desc">{asStr(row.data2_parameter)}</div>
                                )}
                                {formatRxTx(row.rx) && (
                                  <div className="me-pc-sub">Rx: {formatRxTx(row.rx)}</div>
                                )}
                              </div>
                            );
                          }

                          if (protoSection === "nrpn") {
                            return (
                              <div key={`nrpn-${idx}`} className="me-voice-card">
                                <div className="me-voice-top">
                                  <div className="me-voice-info">
                                    <span className="me-voice-name">{asStr(row.parameter)}</span>
                                    <div className="me-voice-badges">
                                      <span className="me-badge">{asStr(row.section)}</span>
                                      <span className="me-mono-pill">
                                        MSB {asStr(row.msb_hex)} · LSB {asStr(row.lsb_hex)}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                                {Boolean(row.data_range) && (
                                  <div className="me-proto-desc">Range: {asStr(row.data_range)}</div>
                                )}
                                {formatRxTx(row.rx) && (
                                  <div className="me-pc-sub">Rx: {formatRxTx(row.rx)}</div>
                                )}
                              </div>
                            );
                          }

                          if (protoSection === "xg") {
                            const addr = Array.isArray(row.address_hex)
                              ? row.address_hex.join(" ")
                              : asStr(row.address_hex);
                            return (
                              <div key={`xg-${idx}`} className="me-voice-card">
                                <div className="me-voice-top">
                                  <div className="me-voice-info">
                                    <span className="me-voice-name">{asStr(row.parameter)}</span>
                                    <div className="me-voice-badges">
                                      <span className="me-badge">{asStr(row.section)}</span>
                                      <span className="me-mono-pill me-mono-pill-amber">
                                        Addr {addr} · Size {asStr(row.size_hex)}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                                {Boolean(row.description) && (
                                  <div className="me-proto-desc">{asStr(row.description)}</div>
                                )}
                                {Boolean(row.xg_default) && (
                                  <div className="me-pc-sub">Default: {asStr(row.xg_default)}</div>
                                )}
                              </div>
                            );
                          }

                          if (protoSection === "sysex") {
                            const details = Array.isArray(row.details)
                              ? row.details.join("\n")
                              : "";
                            return (
                              <div key={`sx-${idx}`} className="me-voice-card">
                                <div className="me-voice-top">
                                  <div className="me-voice-info">
                                    <span className="me-voice-name">{asStr(row.name)}</span>
                                    <span className="me-badge me-badge-sart2">{asStr(row.section)}</span>
                                  </div>
                                </div>
                                <div className="me-proto-bytes">{asStr(row.format_hex)}</div>
                                {details && <div className="me-proto-desc">{details}</div>}
                                {Boolean(row.rx_song) && (
                                  <div className="me-pc-sub">Rx Song: {asStr(row.rx_song).replace(/\n/g, " ")}</div>
                                )}
                              </div>
                            );
                          }

                          return (
                            <div key={`song-${idx}`} className="me-voice-card">
                              <div className="me-voice-top">
                                <div className="me-voice-info">
                                  <span className="me-voice-name">{asStr(row.parameter)}</span>
                                  <div className="me-voice-badges">
                                    <span className="me-badge me-badge-expansion">
                                      {asStr(row._kind, "Meta")}
                                    </span>
                                    <span className="me-badge">{asStr(row.section)}</span>
                                  </div>
                                </div>
                              </div>
                              <div className="me-proto-bytes">{asStr(row.data_format)}</div>
                              {Boolean(row.description) && (
                                <div className="me-proto-desc">{asStr(row.description)}</div>
                              )}
                              {Boolean(row.note) && row.note !== "-" && (
                                <div className="me-pc-sub">Note: {asStr(row.note)}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {protoLimit < protocolRows.length && (
                        <div className="me-load-more">
                          <button
                            type="button"
                            className="me-btn me-btn-primary"
                            onClick={() => setProtoLimit((n) => n + 60)}
                          >
                            Load More ({protocolRows.length - protoLimit} remaining)
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {/* 5. EXPANSION PACKS TAB */}
          {activeTab === "expansion" && (
            <div role="tabpanel" aria-labelledby="midi-tab-expansion">
              <ExpansionPackPanel
                onPacksChanged={handlePacksChanged}
                onAuditionVoice={(v) => auditionVoice(v)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
