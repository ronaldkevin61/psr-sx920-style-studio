import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Play, Search, X } from "lucide-react";
import {
  getVoiceCategories,
  isCatalogLoaded,
  loadCatalog,
  refreshExpansionPacks,
  searchDrumKits,
} from "../../data/midiCatalog";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import {
  VOICE_TYPE_CHIPS,
  filterExpansionVoices,
  isMegaVoiceEntry,
  pad3,
  searchVoicesPaginated,
  voiceTypeBadgeClass,
} from "./midiHelpers";
import "./MidiExplorer.css";

export interface PickedVoice {
  name: string;
  msb: number;
  lsb: number;
  pc_midi: number;
  pc_display: number;
  is_drum: boolean;
  is_megavoice: boolean;
  category: string;
  voice_type: string;
}

export interface VoicePickerModalProps {
  open: boolean;
  title?: string;
  isDrumOnly?: boolean;
  currentMsb?: number;
  currentLsb?: number;
  currentPcMidi?: number;
  onSelect: (item: PickedVoice) => void;
  onClose: () => void;
  onAudition?: (item: {
    name: string;
    msb: number;
    lsb: number;
    pc_midi: number;
    is_drum: boolean;
  }) => void;
}

const PAGE_SIZE = 50;

export function VoicePickerModal({
  open,
  title,
  isDrumOnly = false,
  currentMsb,
  currentLsb,
  currentPcMidi,
  onSelect,
  onClose,
  onAudition,
}: VoicePickerModalProps) {
  const [loading, setLoading] = useState<boolean>(!isCatalogLoaded());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState<string>("");
  const [selectedType, setSelectedType] = useState<string>("All");
  const [selectedCategory, setSelectedCategory] = useState<string>("All");
  const [mode, setMode] = useState<"voices" | "kits">(isDrumOnly ? "kits" : "voices");
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_SIZE);
  const [packVersion, setPackVersion] = useState<number>(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setMode(isDrumOnly ? "kits" : "voices");
  }, [isDrumOnly, open]);

  useEffect(() => {
    if (!open) return;
    refreshExpansionPacks();
    setPackVersion((v) => v + 1);
    setVisibleLimit(PAGE_SIZE);

    if (!isCatalogLoaded()) {
      setLoading(true);
      setLoadError(null);
      loadCatalog()
        .then(() => {
          setLoading(false);
          setPackVersion((v) => v + 1);
        })
        .catch((err) => {
          setLoadError(err instanceof Error ? err.message : "Failed to load Yamaha voice catalog.");
          setLoading(false);
        });
    } else {
      setLoading(false);
    }
  }, [open]);

  // Escape key & body scroll lock
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    const focusTimer = setTimeout(() => searchInputRef.current?.focus(), 60);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
      clearTimeout(focusTimer);
    };
  }, [open, onClose]);

  const categories = useMemo(() => {
    void packVersion;
    return getVoiceCategories(true);
  }, [packVersion, loading]);

  const voiceResult = useMemo(() => {
    void packVersion;
    if (mode !== "voices" || loading) return { items: [], total: 0 };
    if (selectedType === "Expansion") {
      const all = filterExpansionVoices(query, selectedCategory);
      return { items: all.slice(0, visibleLimit), total: all.length };
    }
    return searchVoicesPaginated(
      {
        query,
        category: selectedCategory === "All" ? "" : selectedCategory,
        voiceType: selectedType === "All" ? "" : selectedType,
        includeExpansion: true,
      },
      visibleLimit
    );
  }, [mode, loading, packVersion, query, selectedCategory, selectedType, visibleLimit]);

  const kitItems = useMemo(() => {
    void packVersion;
    if (mode !== "kits" || loading) return [];
    return searchDrumKits(query, true);
  }, [mode, loading, packVersion, query]);

  if (!open) return null;

  const isCurrent = (msb: number, lsb: number, pcMidi: number) =>
    currentMsb === msb && currentLsb === lsb && currentPcMidi === pcMidi;

  const triggerAudition = (item: {
    name: string;
    msb: number;
    lsb: number;
    pc_midi: number;
    is_drum: boolean;
  }) => {
    if (onAudition) {
      onAudition(item);
    } else {
      spessaAudioEngine.auditionVoice(item, item.is_drum).catch(() => {});
    }
  };

  const resolvedTitle =
    title ?? (isDrumOnly ? "Select PSR-SX920 Drum Kit" : "Select PSR-SX920 Voice");

  return (
    <div
      className="me-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={resolvedTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="me-modal-sheet">
        <div className="me-modal-header">
          <h2 className="me-modal-title">{resolvedTitle}</h2>
          <button
            type="button"
            id="voice-picker-close"
            className="me-btn me-btn-icon"
            onClick={onClose}
            aria-label="Close voice picker"
          >
            <X size={18} />
          </button>
        </div>

        <div className="me-modal-controls">
          {!isDrumOnly && (
            <div className="me-subtoggle" role="group" aria-label="Voice or Drum Kit mode">
              <button
                type="button"
                className="me-subtoggle-btn"
                aria-pressed={mode === "voices"}
                onClick={() => {
                  setMode("voices");
                  setVisibleLimit(PAGE_SIZE);
                }}
              >
                Voices (2,403+)
              </button>
              <button
                type="button"
                className="me-subtoggle-btn"
                aria-pressed={mode === "kits"}
                onClick={() => setMode("kits")}
              >
                Drum Kits (89+)
              </button>
            </div>
          )}

          <div className="me-controls-row">
            <div className="me-search-wrap">
              <Search size={15} className="me-search-icon" />
              <input
                ref={searchInputRef}
                id="voice-picker-search"
                type="search"
                className="me-input me-input-search"
                placeholder={
                  mode === "kits"
                    ? "Search drum kits (IndianKit, StandardKit, Brush...)"
                    : "Search voices, category, or MSB/LSB/PC..."
                }
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setVisibleLimit(PAGE_SIZE);
                }}
              />
              {query && (
                <button
                  type="button"
                  className="me-clear-btn"
                  aria-label="Clear search"
                  onClick={() => setQuery("")}
                >
                  <X size={15} />
                </button>
              )}
            </div>

            {mode === "voices" && (
              <select
                id="voice-picker-category"
                className="me-select"
                value={selectedCategory}
                onChange={(e) => {
                  setSelectedCategory(e.target.value);
                  setVisibleLimit(PAGE_SIZE);
                }}
                aria-label="Filter by category"
              >
                <option value="All">All Categories</option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
          </div>

          {mode === "voices" && (
            <div className="me-chip-rail" role="group" aria-label="Voice type filter">
              {VOICE_TYPE_CHIPS.map((type) => (
                <button
                  key={type}
                  type="button"
                  className={`me-chip ${
                    type === "Expansion"
                      ? "me-chip-emerald"
                      : type === "MegaVoice"
                        ? "me-chip-amber"
                        : ""
                  }`}
                  aria-pressed={selectedType === type}
                  onClick={() => {
                    setSelectedType(type);
                    setVisibleLimit(PAGE_SIZE);
                  }}
                >
                  {type}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="me-modal-body">
          {loading ? (
            <div className="me-state-box">
              <Loader2 size={24} className="me-spinner" />
              <div>Loading PSR-SX920 catalog...</div>
            </div>
          ) : loadError ? (
            <div className="me-state-box">
              <div style={{ color: "var(--accent-rose)" }}>{loadError}</div>
              <button
                type="button"
                className="me-btn me-btn-primary"
                onClick={() => {
                  setLoading(true);
                  setLoadError(null);
                  loadCatalog()
                    .then(() => {
                      setLoading(false);
                      setPackVersion((v) => v + 1);
                    })
                    .catch((err) => {
                      setLoadError(err instanceof Error ? err.message : "Load failed");
                      setLoading(false);
                    });
                }}
              >
                Retry
              </button>
            </div>
          ) : mode === "kits" ? (
            kitItems.length === 0 ? (
              <div className="me-state-box">No matching drum kits found.</div>
            ) : (
              <div className="me-list">
                <div className="me-meta-bar">
                  <span>{kitItems.length} drum kit(s)</span>
                  <span className="me-pc-sub">Tap row to assign</span>
                </div>
                {kitItems.map((kit) => {
                  const active = isCurrent(kit.msb, kit.lsb, kit.pc_midi);
                  return (
                    <div
                      key={kit.id}
                      className={`me-picker-row ${active ? "is-current" : ""}`}
                    >
                      <button
                        type="button"
                        className="me-picker-select-btn"
                        onClick={() =>
                          onSelect({
                            name: kit.name,
                            msb: kit.msb,
                            lsb: kit.lsb,
                            pc_midi: kit.pc_midi,
                            pc_display: kit.pc_display,
                            is_drum: true,
                            is_megavoice: false,
                            category: kit.category,
                            voice_type: kit.voice_type,
                          })
                        }
                      >
                        <div className="me-voice-badges">
                          <span className="me-voice-name">{kit.name}</span>
                          {active && (
                            <span className="me-badge me-badge-expansion">
                              <Check size={10} /> Current
                            </span>
                          )}
                          <span className={voiceTypeBadgeClass(kit.voice_type, kit.is_expansion)}>
                            {kit.is_expansion ? "Expansion" : kit.voice_type}
                          </span>
                        </div>
                        <span className="me-mono-pill">
                          {pad3(kit.msb)} · {pad3(kit.lsb)} · PC {kit.pc_display} ({kit.pc_midi})
                        </span>
                      </button>

                      <button
                        type="button"
                        className="me-audition-btn"
                        aria-label={`Audition ${kit.name}`}
                        onClick={() =>
                          triggerAudition({
                            name: kit.name,
                            msb: kit.msb,
                            lsb: kit.lsb,
                            pc_midi: kit.pc_midi,
                            is_drum: true,
                          })
                        }
                      >
                        <Play size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )
          ) : voiceResult.total === 0 ? (
            <div className="me-state-box">
              <div>No voices match your filters.</div>
              <button
                type="button"
                className="me-btn"
                onClick={() => {
                  setQuery("");
                  setSelectedType("All");
                  setSelectedCategory("All");
                }}
              >
                Reset Filters
              </button>
            </div>
          ) : (
            <div className="me-list">
              <div className="me-meta-bar">
                <span>
                  Showing {voiceResult.items.length} of {voiceResult.total.toLocaleString()} voices
                </span>
                <span className="me-pc-sub">Tap row to assign</span>
              </div>

              {voiceResult.items.map((v) => {
                const active = isCurrent(v.msb, v.lsb, v.pc_midi);
                const mega = isMegaVoiceEntry(v);
                const isDrum = v.msb === 126 || v.msb === 127 || v.msb === 120;
                return (
                  <div
                    key={v.id}
                    className={`me-picker-row ${active ? "is-current" : ""}`}
                  >
                    <button
                      type="button"
                      className="me-picker-select-btn"
                      onClick={() =>
                        onSelect({
                          name: v.name,
                          msb: v.msb,
                          lsb: v.lsb,
                          pc_midi: v.pc_midi,
                          pc_display: v.pc_display,
                          is_drum: isDrum,
                          is_megavoice: mega,
                          category: v.category,
                          voice_type: v.voice_type,
                        })
                      }
                    >
                      <div className="me-voice-badges">
                        <span className="me-voice-name">{v.name}</span>
                        {active && (
                          <span className="me-badge me-badge-expansion">
                            <Check size={10} /> Current
                          </span>
                        )}
                        <span className={voiceTypeBadgeClass(v.voice_type, false)}>
                          {v.voice_type}
                        </span>
                        {v.is_expansion && (
                          <span className="me-badge me-badge-expansion">EXP</span>
                        )}
                      </div>
                      <div className="me-voice-badges">
                        <span className="me-voice-cat">{v.category}</span>
                        <span className="me-mono-pill">
                          {pad3(v.msb)} · {pad3(v.lsb)} · PC {v.pc_display} ({v.pc_midi})
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="me-audition-btn"
                      aria-label={`Audition ${v.name}`}
                      onClick={() =>
                        triggerAudition({
                          name: v.name,
                          msb: v.msb,
                          lsb: v.lsb,
                          pc_midi: v.pc_midi,
                          is_drum: isDrum,
                        })
                      }
                    >
                      <Play size={14} />
                    </button>
                  </div>
                );
              })}

              {voiceResult.items.length < voiceResult.total && (
                <div className="me-load-more">
                  <button
                    type="button"
                    id="voice-picker-load-more"
                    className="me-btn me-btn-primary"
                    onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                  >
                    Load More ({voiceResult.total - voiceResult.items.length} remaining)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
