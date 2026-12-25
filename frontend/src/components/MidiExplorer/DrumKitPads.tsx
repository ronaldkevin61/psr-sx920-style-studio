import { useEffect, useMemo, useRef, useState } from "react";
import { Drum, Play, Search, Volume2, X } from "lucide-react";
import type { CatalogDrumKit, DrumKitNoteInfo } from "../../data/expansionImporter";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";

export interface DrumKitPadsProps {
  drumKits: CatalogDrumKit[];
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

type KeyScope = "all" | "c1_c6" | "explicit";

const QUICK_PIN_NAMES = ["IndianKit", "StandardKit", "BrushKit"] as const;

function pad3(n: number): string {
  return String(Math.max(0, Math.min(127, Math.round(n)))).padStart(3, "0");
}

function isIndianKey(name: string): boolean {
  return /tabla|baya|dhol|mridang|manjira|ghung|duggi|khol|pakhawaj|kanjira|ghatam|chenda|thavil|mors|kartal|duff|daf/i.test(
    name
  );
}

export function DrumKitPads({
  drumKits,
  onAuditionVoice,
  onAuditionDrumNote,
}: DrumKitPadsProps) {
  const [selectedKitId, setSelectedKitId] = useState<string>("");
  const [velocity, setVelocity] = useState<number>(110);
  const [noteSearch, setNoteSearch] = useState<string>("");
  const [keyScope, setKeyScope] = useState<KeyScope>("all");
  const [hitNotes, setHitNotes] = useState<Set<number>>(() => new Set());
  const hitTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const timers = hitTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Default to IndianKit if available, else StandardKit, else first kit.
  useEffect(() => {
    if (drumKits.length === 0) return;
    if (selectedKitId && drumKits.some((k) => k.id === selectedKitId)) return;
    const preferred =
      drumKits.find((k) => k.name.toLowerCase() === "indiankit") ??
      drumKits.find((k) => k.name.toLowerCase() === "standardkit") ??
      drumKits[0];
    setSelectedKitId(preferred.id);
  }, [drumKits, selectedKitId]);

  const activeKit = useMemo(
    () => drumKits.find((k) => k.id === selectedKitId) ?? drumKits[0] ?? null,
    [drumKits, selectedKitId]
  );

  const pinnedKits = useMemo(() => {
    const found: CatalogDrumKit[] = [];
    for (const pin of QUICK_PIN_NAMES) {
      const match = drumKits.find((k) => k.name.toLowerCase() === pin.toLowerCase());
      if (match) found.push(match);
    }
    return found;
  }, [drumKits]);

  const mappedNotes = useMemo<DrumKitNoteInfo[]>(() => {
    if (!activeKit?.notes) return [];
    const tokens = noteSearch.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return Object.values(activeKit.notes)
      .filter((n) => {
        // Yamaha keyboard_note C1 is MIDI note 24, C6 is MIDI note 84.
        if (keyScope === "c1_c6" && (n.midi_note < 24 || n.midi_note > 84)) return false;
        if (keyScope === "explicit" && n.inherited_from_standard_kit) return false;
        if (tokens.length === 0) return true;
        const hay = `${n.sound_name} ${n.note_name} ${n.keyboard_note ?? ""} ${n.midi_note}`.toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      })
      .sort((a, b) => a.midi_note - b.midi_note);
  }, [activeKit, keyScope, noteSearch]);

  const flashPad = (noteNum: number) => {
    const prev = hitTimersRef.current.get(noteNum);
    if (prev) clearTimeout(prev);
    setHitNotes((s) => {
      const next = new Set(s);
      next.add(noteNum);
      return next;
    });
    const timer = setTimeout(() => {
      hitTimersRef.current.delete(noteNum);
      setHitNotes((s) => {
        if (!s.has(noteNum)) return s;
        const next = new Set(s);
        next.delete(noteNum);
        return next;
      });
    }, 170);
    hitTimersRef.current.set(noteNum, timer);
  };

  const triggerNote = (noteNum: number) => {
    if (!activeKit) return;
    flashPad(noteNum);
    const target = {
      name: activeKit.name,
      msb: activeKit.msb,
      lsb: activeKit.lsb,
      pc_midi: activeKit.pc_midi,
    };
    if (onAuditionDrumNote) {
      onAuditionDrumNote(target, noteNum, velocity);
    } else {
      spessaAudioEngine.auditionDrumNote(target, noteNum, velocity).catch(() => {});
    }
  };

  const auditionWholeKit = () => {
    if (!activeKit) return;
    const payload = {
      name: activeKit.name,
      msb: activeKit.msb,
      lsb: activeKit.lsb,
      pc_midi: activeKit.pc_midi,
      is_drum: true,
    };
    if (onAuditionVoice) {
      onAuditionVoice(payload);
    } else {
      spessaAudioEngine.auditionVoice(payload, true).catch(() => {});
    }
  };

  if (drumKits.length === 0) {
    return (
      <div className="me-state-box">
        <Drum size={24} />
        <div>No drum kits loaded yet.</div>
      </div>
    );
  }

  const totalKitNotes = activeKit ? Object.keys(activeKit.notes ?? {}).length : 0;

  return (
    <div className="me-panel">
      {/* Quick-pin kit pills */}
      {pinnedKits.length > 0 && (
        <div className="me-chip-rail" role="group" aria-label="Pinned drum kits">
          {pinnedKits.map((kit) => (
            <button
              key={kit.id}
              type="button"
              id={`midi-kit-pin-${kit.name.toLowerCase()}`}
              className={`me-chip ${kit.name.toLowerCase() === "indiankit" ? "me-chip-amber" : ""}`}
              aria-pressed={activeKit?.id === kit.id}
              onClick={() => setSelectedKitId(kit.id)}
            >
              <Drum size={13} />
              {kit.name}
            </button>
          ))}
        </div>
      )}

      {/* Kit selector dropdown */}
      <div className="me-controls-row">
        <label className="me-field" style={{ flex: "1 1 200px" }}>
          <span className="me-field-label">Select Drum / SFX Kit ({drumKits.length})</span>
          <select
            id="midi-drumkit-select"
            className="me-select"
            value={activeKit?.id ?? ""}
            onChange={(e) => setSelectedKitId(e.target.value)}
          >
            {drumKits.map((kit) => (
              <option key={kit.id} value={kit.id}>
                {kit.name} · {pad3(kit.msb)}/{pad3(kit.lsb)}/PC{pad3(kit.pc_display)}
                {kit.is_expansion ? " [EXP]" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* OLED readout & Velocity slider */}
      {activeKit && (
        <div className="me-oled-box">
          <div className="me-oled-top">
            <div style={{ minWidth: 0 }}>
              <div className="me-oled-title">{activeKit.name}</div>
              <div className="me-voice-badges" style={{ marginTop: 4 }}>
                <span className="me-badge me-badge-live">{activeKit.voice_type}</span>
                {activeKit.is_expansion && (
                  <span className="me-badge me-badge-expansion">
                    Expansion{activeKit.expansion_pack_name ? ` · ${activeKit.expansion_pack_name}` : ""}
                  </span>
                )}
                <span className="me-badge">{totalKitNotes} mapped keys</span>
              </div>
            </div>
            <button
              type="button"
              id="midi-audition-kit-btn"
              className="me-audition-btn"
              onClick={auditionWholeKit}
              aria-label={`Audition ${activeKit.name}`}
            >
              <Play size={14} />
              Demo Kit
            </button>
          </div>

          <div className="me-voice-bottom">
            <span className="me-mono-pill">
              MSB {pad3(activeKit.msb)} · LSB {pad3(activeKit.lsb)} · PC {activeKit.pc_display} (1–128)
            </span>
            <span className="me-pc-sub">MIDI 0–127: PC {activeKit.pc_midi}</span>
          </div>

          <div className="me-vel-row">
            <Volume2 size={14} color="var(--text-secondary)" />
            <label htmlFor="midi-drum-velocity" className="me-vel-label">
              Tap Velocity
            </label>
            <input
              id="midi-drum-velocity"
              className="me-slider"
              type="range"
              min={40}
              max={127}
              value={velocity}
              onChange={(e) => setVelocity(Number(e.target.value))}
            />
            <span className="me-vel-value">{velocity}</span>
          </div>
        </div>
      )}

      {/* Pad filter controls */}
      <div className="me-controls-row">
        <div className="me-search-wrap">
          <Search size={15} className="me-search-icon" />
          <input
            id="midi-drum-note-search"
            type="search"
            className="me-input me-input-search"
            placeholder="Filter keys (Tabla, Dholak, Manjira, Kick...)"
            value={noteSearch}
            onChange={(e) => setNoteSearch(e.target.value)}
          />
          {noteSearch && (
            <button
              type="button"
              className="me-clear-btn"
              aria-label="Clear drum key filter"
              onClick={() => setNoteSearch("")}
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="me-chip-rail" role="group" aria-label="Drum key range filter">
        <button
          type="button"
          className="me-chip"
          aria-pressed={keyScope === "all"}
          onClick={() => setKeyScope("all")}
        >
          All Mapped ({totalKitNotes})
        </button>
        <button
          type="button"
          className="me-chip"
          aria-pressed={keyScope === "c1_c6"}
          onClick={() => setKeyScope("c1_c6")}
        >
          C1–C6 Range
        </button>
        <button
          type="button"
          className="me-chip me-chip-amber"
          aria-pressed={keyScope === "explicit"}
          onClick={() => setKeyScope("explicit")}
        >
          Kit Unique Only
        </button>
      </div>

      {/* Tap-to-Audition Pad Grid */}
      {totalKitNotes === 0 ? (
        <div className="me-state-box">
          <Drum size={22} />
          <div>
            This kit has no per-key drum map attached yet (common for imported `.ins`/`.txt` packs).
            Tap <strong>Demo Kit</strong> above to audition.
          </div>
        </div>
      ) : mappedNotes.length === 0 ? (
        <div className="me-state-box">
          <div>No drum keys match your filter.</div>
          <button
            type="button"
            className="me-btn"
            onClick={() => {
              setNoteSearch("");
              setKeyScope("all");
            }}
          >
            Reset Filter
          </button>
        </div>
      ) : (
        <div className="me-drum-grid" role="group" aria-label={`${activeKit?.name ?? "Drum"} pads`}>
          {mappedNotes.map((n) => {
            const isHit = hitNotes.has(n.midi_note);
            const indian = isIndianKey(n.sound_name);
            const keyLabel = n.keyboard_note || n.note_name;
            return (
              <button
                key={n.midi_note}
                type="button"
                id={`midi-pad-${n.midi_note}`}
                className={[
                  "me-drum-pad",
                  isHit ? "is-hit" : "",
                  n.inherited_from_standard_kit ? "is-inherited" : "",
                  indian ? "is-indian" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => triggerNote(n.midi_note)}
                aria-label={`${n.sound_name}, key ${keyLabel}, MIDI note ${n.midi_note}`}
              >
                <div className="me-drum-pad-head">
                  <span className="me-pad-key">{keyLabel}</span>
                  <span className="me-pad-midi">#{n.midi_note}</span>
                </div>
                <span className="me-pad-sound">{n.sound_name}</span>
                <div className="me-pad-tags">
                  {n.alternate_group !== null && n.alternate_group !== undefined && (
                    <span className="me-pad-tag">ALT {n.alternate_group}</span>
                  )}
                  {n.revo && <span className="me-pad-tag me-pad-tag-revo">REVO</span>}
                  {n.inherited_from_standard_kit && (
                    <span className="me-pad-tag me-pad-tag-muted">STD</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
