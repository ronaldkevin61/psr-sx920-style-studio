import { type ChangeEvent, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FolderPlus,
  Package,
  Play,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import {
  type ExpansionPack,
  createManualDrumKit,
  createManualVoice,
  deleteExpansionPack,
  loadExpansionPacks,
  parseCakewalkIns,
  parseCsvVoices,
  parseJsonPack,
  parseYamahaPatchScript,
  saveExpansionPack,
} from "../../data/expansionImporter";
import { refreshExpansionPacks } from "../../data/midiCatalog";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";

export interface ExpansionPackPanelProps {
  onPacksChanged: () => void;
  onAuditionVoice?: (voice: {
    name: string;
    msb: number;
    lsb: number;
    pc_midi: number;
    is_drum?: boolean;
  }) => void;
}

type ImportFormatChoice = "auto" | "ins" | "yamaha_txt" | "csv" | "json";

const SAMPLE_YAMAHA_TXT = `; Sample Yamaha Expansion Patch Script
[g1]Indian Folk Pack
[g2]Strings & Reeds
[p2,104,0,104]S.Art! Sitar Live
[p2,114,0,20]Sweet! Harmonium Temple
[p2,114,126,0]Live!Drums TablaDholakKit`;

const SAMPLE_CSV = `name,category,voice_type,msb,lsb,pc_display,is_drum
Bansuri Concert,Indian Winds,S.Art!,0,115,74,false
Santoor Shimmer,Indian Strings,Sweet!,0,114,108,false
Mridangam Live Kit,Perc.&Drums,UserDrums,126,0,116,true`;

function detectFormat(text: string, fileName?: string): Exclude<ImportFormatChoice, "auto"> {
  const lowerName = (fileName ?? "").toLowerCase();
  if (lowerName.endsWith(".ins")) return "ins";
  if (lowerName.endsWith(".json")) return "json";
  if (lowerName.endsWith(".csv")) return "csv";

  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "json";
  if (/^\[\.?(Patch Names|Instrument Definitions)\]/im.test(trimmed) || /^Patch\[\d+|\*\]=/im.test(trimmed)) {
    return "ins";
  }
  if (/^\[g[12]\]|^\[p[123],/im.test(trimmed)) return "yamaha_txt";
  return "csv";
}

function clamp7(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(127, Math.round(val)));
}

function clampDisplayPc(val: number): number {
  if (!Number.isFinite(val)) return 1;
  return Math.max(1, Math.min(128, Math.round(val)));
}

function pad3(n: number): string {
  return String(clamp7(n)).padStart(3, "0");
}

export function ExpansionPackPanel({
  onPacksChanged,
  onAuditionVoice,
}: ExpansionPackPanelProps) {
  const [packs, setPacks] = useState<ExpansionPack[]>(() => loadExpansionPacks());
  const [expandedPackId, setExpandedPackId] = useState<string | null>(null);

  // Import state
  const [packName, setPackName] = useState<string>("");
  const [formatChoice, setFormatChoice] = useState<ImportFormatChoice>("auto");
  const [pasteText, setPasteText] = useState<string>("");
  const [uploadedFileName, setUploadedFileName] = useState<string>("");
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Manual entry form state
  const [entryKind, setEntryKind] = useState<"voice" | "kit">("voice");
  const [manualName, setManualName] = useState<string>("");
  const [manualCategory, setManualCategory] = useState<string>("Expansion");
  const [manualVoiceType, setManualVoiceType] = useState<string>("User");
  const [manualPackName, setManualPackName] = useState<string>("My User Voices");
  const [manualMsb, setManualMsb] = useState<number>(63);
  const [manualLsb, setManualLsb] = useState<number>(0);
  const [manualPcDisplay, setManualPcDisplay] = useState<number>(1);
  const [manualStatus, setManualStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    setPacks(loadExpansionPacks());
  }, []);

  const syncPacks = (next: ExpansionPack[]) => {
    setPacks(next);
    refreshExpansionPacks();
    onPacksChanged();
  };

  const auditionItem = (item: {
    name: string;
    msb: number;
    lsb: number;
    pc_midi: number;
    is_drum?: boolean;
  }) => {
    if (onAuditionVoice) {
      onAuditionVoice(item);
    } else {
      spessaAudioEngine.auditionVoice(item, Boolean(item.is_drum)).catch(() => {});
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setPasteText(content);
      setUploadedFileName(file.name);
      if (!packName.trim()) {
        setPackName(file.name.replace(/\.(ins|txt|csv|json)$/i, ""));
      }
      const detected = detectFormat(content, file.name);
      setFormatChoice(detected);
      setStatusMsg({
        kind: "ok",
        text: `Loaded "${file.name}" (${detected.toUpperCase()}). Review pack name and tap Import Pack.`,
      });
    } catch (err) {
      setStatusMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to read uploaded file.",
      });
    } finally {
      e.target.value = "";
    }
  };

  const handleImportPack = () => {
    setStatusMsg(null);
    const trimmed = pasteText.trim();
    if (!trimmed) {
      setStatusMsg({ kind: "err", text: "Upload a file or paste pack text first." });
      return;
    }
    const fmt = formatChoice === "auto" ? detectFormat(trimmed, uploadedFileName) : formatChoice;
    const effectiveName = packName.trim() || "Custom Expansion Pack";

    try {
      let parsed: ExpansionPack;
      if (fmt === "ins") {
        parsed = parseCakewalkIns(trimmed, effectiveName);
      } else if (fmt === "yamaha_txt") {
        parsed = parseYamahaPatchScript(trimmed, effectiveName);
      } else if (fmt === "csv") {
        parsed = parseCsvVoices(trimmed, effectiveName);
      } else {
        parsed = parseJsonPack(trimmed);
        if (packName.trim()) {
          parsed = { ...parsed, name: effectiveName };
        }
      }

      if (parsed.voices.length === 0 && parsed.drumKits.length === 0) {
        setStatusMsg({
          kind: "err",
          text: `No voices or drum kits found using ${fmt.toUpperCase()} parser. Try switching format or checking syntax.`,
        });
        return;
      }

      const next = saveExpansionPack(parsed);
      syncPacks(next);
      setExpandedPackId(parsed.id);
      setStatusMsg({
        kind: "ok",
        text: `Imported "${parsed.name}" — ${parsed.voices.length} voice(s), ${parsed.drumKits.length} drum kit(s). Now live in Voices, Drum Kits & Voice Picker.`,
      });
      setPasteText("");
      setUploadedFileName("");
    } catch (err) {
      setStatusMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Failed to parse expansion pack.",
      });
    }
  };

  const handleKindSwitch = (kind: "voice" | "kit") => {
    setEntryKind(kind);
    if (kind === "kit") {
      setManualMsb(126);
      setManualCategory("Perc.&Drums");
      setManualVoiceType("UserDrums");
    } else {
      setManualMsb(63);
      setManualCategory("Expansion");
      setManualVoiceType("User");
    }
  };

  const handleAddManual = () => {
    setManualStatus(null);
    const name = manualName.trim();
    if (!name) {
      setManualStatus({ kind: "err", text: "Enter a voice or drum kit name." });
      return;
    }
    const targetPackName = manualPackName.trim() || "My User Voices";
    const msb = clamp7(manualMsb);
    const lsb = clamp7(manualLsb);
    const pcDisplay = clampDisplayPc(manualPcDisplay);
    const pcMidi = pcDisplay - 1;

    const existing = loadExpansionPacks();
    const packId = `exp_${targetPackName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "manual"}`;
    const currentPack = existing.find((p) => p.id === packId);

    const updatedPack: ExpansionPack = currentPack
      ? {
          ...currentPack,
          importedAt: new Date().toISOString(),
          voices: [...currentPack.voices],
          drumKits: [...currentPack.drumKits],
        }
      : {
          id: packId,
          name: targetPackName,
          format: "manual",
          description: "Manually added custom PSR-SX920 voices & kits",
          importedAt: new Date().toISOString(),
          voices: [],
          drumKits: [],
        };

    if (entryKind === "kit") {
      const kit = createManualDrumKit({
        name,
        category: manualCategory,
        voice_type: manualVoiceType,
        msb,
        lsb,
        pc_midi: pcMidi,
        packId: updatedPack.id,
        packName: updatedPack.name,
      });
      updatedPack.drumKits = [kit, ...updatedPack.drumKits.filter((k) => k.id !== kit.id)];
    } else {
      const voice = createManualVoice({
        name,
        category: manualCategory,
        voice_type: manualVoiceType,
        msb,
        lsb,
        pc_midi: pcMidi,
        packId: updatedPack.id,
        packName: updatedPack.name,
      });
      updatedPack.voices = [voice, ...updatedPack.voices.filter((v) => v.id !== voice.id)];
    }

    const next = saveExpansionPack(updatedPack);
    syncPacks(next);
    setExpandedPackId(updatedPack.id);
    setManualName("");
    setManualStatus({
      kind: "ok",
      text: `Added ${entryKind === "kit" ? "Drum Kit" : "Voice"} "${name}" (${pad3(msb)}/${pad3(lsb)}/PC ${pcDisplay}) to "${updatedPack.name}".`,
    });
  };

  const handleDeletePack = (pack: ExpansionPack) => {
    const next = deleteExpansionPack(pack.id);
    if (expandedPackId === pack.id) setExpandedPackId(null);
    syncPacks(next);
  };

  const totalExpVoices = packs.reduce((sum, p) => sum + p.voices.length, 0);
  const totalExpKits = packs.reduce((sum, p) => sum + p.drumKits.length, 0);

  return (
    <div className="me-root">
      {/* Import YEM / Custom Pack Card */}
      <div className="me-panel">
        <div className="me-meta-bar">
          <strong style={{ color: "var(--text-primary)", fontSize: 13 }}>
            <Upload size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
            Import Custom / YEM Expansion Pack
          </strong>
          <span className="me-badge me-badge-expansion">
            .ins · .txt · .csv · .json
          </span>
        </div>

        <div className="me-exp-form-grid">
          <label className="me-field">
            <span className="me-field-label">Pack Name</span>
            <input
              id="exp-pack-name"
              type="text"
              className="me-input"
              placeholder="e.g., Indian Devotional YEM Pack"
              value={packName}
              onChange={(e) => setPackName(e.target.value)}
            />
          </label>

          <label className="me-field">
            <span className="me-field-label">Format</span>
            <select
              id="exp-format-select"
              className="me-select"
              value={formatChoice}
              onChange={(e) => setFormatChoice(e.target.value as ImportFormatChoice)}
            >
              <option value="auto">Auto-detect Format</option>
              <option value="yamaha_txt">Yamaha Cubase / MSTS (.txt)</option>
              <option value="ins">Cakewalk Instrument (.ins)</option>
              <option value="csv">CSV Voice Table (.csv)</option>
              <option value="json">JSON Expansion Pack (.json)</option>
            </select>
          </label>
        </div>

        <div className="me-controls-row">
          <label className="me-file-label" htmlFor="exp-file-upload">
            <Upload size={14} />
            {uploadedFileName ? `File: ${uploadedFileName}` : "Upload .ins / .txt / .csv / .json"}
          </label>
          <input
            id="exp-file-upload"
            type="file"
            className="me-file-input"
            accept=".ins,.txt,.csv,.json,text/plain,application/json"
            onChange={handleFileChange}
          />

          <button
            type="button"
            className="me-btn"
            onClick={() => {
              setPasteText(SAMPLE_YAMAHA_TXT);
              setFormatChoice("yamaha_txt");
              setPackName("Indian Demo Pack");
              setStatusMsg(null);
            }}
          >
            Sample .txt
          </button>
          <button
            type="button"
            className="me-btn"
            onClick={() => {
              setPasteText(SAMPLE_CSV);
              setFormatChoice("csv");
              setPackName("Indian CSV Demo");
              setStatusMsg(null);
            }}
          >
            Sample CSV
          </button>
        </div>

        <label className="me-field">
          <span className="me-field-label">Or Paste Voice Definition Text</span>
          <textarea
            id="exp-paste-input"
            className="me-textarea"
            placeholder="Paste Cakewalk .ins, Yamaha [p2,pc,msb,lsb]Name lines, CSV, or JSON here..."
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
          />
        </label>

        <div className="me-controls-row">
          <button
            type="button"
            id="exp-import-btn"
            className="me-btn me-btn-primary"
            onClick={handleImportPack}
          >
            <FolderPlus size={15} />
            Import Pack
          </button>
        </div>

        {statusMsg && (
          <div
            className={`me-status-msg ${statusMsg.kind === "ok" ? "me-status-ok" : "me-status-err"}`}
            role="status"
          >
            {statusMsg.text}
          </div>
        )}
      </div>

      {/* Add Manual Voice / Drum Kit */}
      <div className="me-panel">
        <div className="me-meta-bar">
          <strong style={{ color: "var(--text-primary)", fontSize: 13 }}>
            <Plus size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
            Add Manual Voice / Drum Kit
          </strong>
          <span className="me-mono-pill">
            MIDI 0–127: PC {clampDisplayPc(manualPcDisplay) - 1}
          </span>
        </div>

        <div className="me-subtoggle" role="group" aria-label="Manual entry type">
          <button
            type="button"
            id="exp-manual-kind-voice"
            className="me-subtoggle-btn"
            aria-pressed={entryKind === "voice"}
            onClick={() => handleKindSwitch("voice")}
          >
            Melodic Voice
          </button>
          <button
            type="button"
            id="exp-manual-kind-kit"
            className="me-subtoggle-btn"
            aria-pressed={entryKind === "kit"}
            onClick={() => handleKindSwitch("kit")}
          >
            Drum / Perc Kit
          </button>
        </div>

        <div className="me-exp-form-grid">
          <label className="me-field">
            <span className="me-field-label">Name</span>
            <input
              id="exp-manual-name"
              type="text"
              className="me-input"
              placeholder={entryKind === "kit" ? "e.g., Malayalam Chenda Kit" : "e.g., Carnatic Violin"}
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
            />
          </label>

          <label className="me-field">
            <span className="me-field-label">Target Pack</span>
            <input
              id="exp-manual-pack"
              type="text"
              className="me-input"
              value={manualPackName}
              onChange={(e) => setManualPackName(e.target.value)}
            />
          </label>

          <label className="me-field">
            <span className="me-field-label">Category</span>
            <input
              id="exp-manual-category"
              type="text"
              className="me-input"
              value={manualCategory}
              onChange={(e) => setManualCategory(e.target.value)}
            />
          </label>

          <label className="me-field">
            <span className="me-field-label">Voice Type</span>
            <input
              id="exp-manual-type"
              type="text"
              className="me-input"
              value={manualVoiceType}
              onChange={(e) => setManualVoiceType(e.target.value)}
            />
          </label>
        </div>

        <div className="me-exp-triple">
          <label className="me-field">
            <span className="me-field-label">MSB (0–127)</span>
            <input
              id="exp-manual-msb"
              type="number"
              min={0}
              max={127}
              className="me-input"
              value={manualMsb}
              onChange={(e) => setManualMsb(Number(e.target.value))}
            />
          </label>
          <label className="me-field">
            <span className="me-field-label">LSB (0–127)</span>
            <input
              id="exp-manual-lsb"
              type="number"
              min={0}
              max={127}
              className="me-input"
              value={manualLsb}
              onChange={(e) => setManualLsb(Number(e.target.value))}
            />
          </label>
          <label className="me-field">
            <span className="me-field-label">PC (1–128)</span>
            <input
              id="exp-manual-pc"
              type="number"
              min={1}
              max={128}
              className="me-input"
              value={manualPcDisplay}
              onChange={(e) => setManualPcDisplay(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="me-controls-row">
          <button
            type="button"
            id="exp-manual-add-btn"
            className="me-btn me-btn-emerald"
            onClick={handleAddManual}
          >
            <Plus size={15} />
            Save {entryKind === "kit" ? "Drum Kit" : "Voice"}
          </button>
          <button
            type="button"
            className="me-audition-btn"
            onClick={() =>
              auditionItem({
                name: manualName.trim() || "Preview",
                msb: clamp7(manualMsb),
                lsb: clamp7(manualLsb),
                pc_midi: clampDisplayPc(manualPcDisplay) - 1,
                is_drum: entryKind === "kit",
              })
            }
          >
            <Play size={13} />
            Test
          </button>
        </div>

        {manualStatus && (
          <div
            className={`me-status-msg ${manualStatus.kind === "ok" ? "me-status-ok" : "me-status-err"}`}
            role="status"
          >
            {manualStatus.text}
          </div>
        )}
      </div>

      {/* Installed Packs List */}
      <div className="me-panel">
        <div className="me-meta-bar">
          <strong style={{ color: "var(--text-primary)", fontSize: 13 }}>
            <Package size={14} style={{ verticalAlign: "-2px", marginRight: 6 }} />
            Installed Expansion Packs ({packs.length})
          </strong>
          <span className="me-pc-sub">
            {totalExpVoices} voices · {totalExpKits} kits (localStorage)
          </span>
        </div>

        {packs.length === 0 ? (
          <div className="me-state-box">
            <Package size={22} />
            <div>
              No custom expansion packs installed yet. Import a `.ins`/`.txt`/`.csv`/`.json` file
              or add a manual voice above.
            </div>
          </div>
        ) : (
          <div className="me-list">
            {packs.map((pack) => {
              const isOpen = expandedPackId === pack.id;
              return (
                <div key={pack.id} className="me-voice-card">
                  <div className="me-voice-top">
                    <div className="me-voice-info">
                      <span className="me-voice-name">{pack.name}</span>
                      <div className="me-voice-badges">
                        <span className="me-badge me-badge-expansion">
                          {pack.format.toUpperCase()}
                        </span>
                        <span className="me-badge">{pack.voices.length} voices</span>
                        <span className="me-badge">{pack.drumKits.length} kits</span>
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="me-btn me-btn-icon"
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? "Collapse" : "Inspect"} ${pack.name}`}
                        onClick={() => setExpandedPackId(isOpen ? null : pack.id)}
                      >
                        {isOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </button>
                      <button
                        type="button"
                        id={`exp-delete-${pack.id}`}
                        className="me-btn me-btn-danger me-btn-icon"
                        aria-label={`Delete ${pack.name}`}
                        onClick={() => handleDeletePack(pack)}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="me-pack-items">
                      {pack.voices.slice(0, 40).map((v) => (
                        <div key={v.id} className="me-pack-entry">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 600, fontSize: 12, overflowWrap: "anywhere" }}>
                              {v.name}
                            </div>
                            <div className="me-pc-sub">
                              {v.category} · MSB {pad3(v.msb)} / LSB {pad3(v.lsb)} / PC {v.pc_display} ({v.pc_midi})
                            </div>
                          </div>
                          <button
                            type="button"
                            className="me-audition-btn"
                            aria-label={`Audition ${v.name}`}
                            onClick={() =>
                              auditionItem({
                                name: v.name,
                                msb: v.msb,
                                lsb: v.lsb,
                                pc_midi: v.pc_midi,
                                is_drum: false,
                              })
                            }
                          >
                            <Play size={13} />
                          </button>
                        </div>
                      ))}

                      {pack.drumKits.slice(0, 40).map((k) => (
                        <div key={k.id} className="me-pack-entry">
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontWeight: 600, fontSize: 12, overflowWrap: "anywhere" }}>
                              {k.name}{" "}
                              <span className="me-badge me-badge-mega" style={{ marginLeft: 4 }}>
                                KIT
                              </span>
                            </div>
                            <div className="me-pc-sub">
                              {k.category} · MSB {pad3(k.msb)} / LSB {pad3(k.lsb)} / PC {k.pc_display} ({k.pc_midi})
                            </div>
                          </div>
                          <button
                            type="button"
                            className="me-audition-btn"
                            aria-label={`Audition ${k.name}`}
                            onClick={() =>
                              auditionItem({
                                name: k.name,
                                msb: k.msb,
                                lsb: k.lsb,
                                pc_midi: k.pc_midi,
                                is_drum: true,
                              })
                            }
                          >
                            <Play size={13} />
                          </button>
                        </div>
                      ))}

                      {(pack.voices.length > 40 || pack.drumKits.length > 40) && (
                        <div className="me-pc-sub">
                          Showing first 40 voices & 40 kits. Search all items in Voices / Drum Kits tabs.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
