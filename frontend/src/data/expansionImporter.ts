/**
 * Custom Expansion Pack & User Voice importer / persistence layer.
 *
 * Supports Cakewalk `.ins`, Yamaha Cubase / MSTS `.txt` Patch Name Scripts,
 * CSV voice tables, JSON expansion packs, and manual voice/kit creation.
 * Persists packs in localStorage cleanly without failing in Node/jsdom.
 */

export interface DrumKitNoteInfo {
  midi_note: number;
  note_name: string;
  keyboard_note?: string;
  sound_name: string;
  alternate_group: number | null;
  note_off?: boolean;
  revo?: boolean;
  inherited_from_standard_kit?: boolean;
}

export interface CatalogVoice {
  id: string;
  name: string;
  category: string;
  sub_category?: string;
  voice_type: string;
  voice_type_raw?: string;
  msb: number;
  lsb: number;
  pc_display: number;
  pc_midi: number;
  bank_label: string;
  is_additional?: boolean;
  is_expansion?: boolean;
  expansion_pack_id?: string;
  expansion_pack_name?: string;
  source_sheet?: string;
}

export interface CatalogDrumKit {
  id: string;
  name: string;
  category: string;
  sub_category?: string;
  voice_type: string;
  voice_type_raw?: string;
  msb: number;
  lsb: number;
  pc_display: number;
  pc_midi: number;
  bank_label: string;
  is_additional?: boolean;
  is_expansion?: boolean;
  expansion_pack_id?: string;
  expansion_pack_name?: string;
  source_sheet?: string;
  kit_list_name?: string;
  notes_available: boolean;
  explicit_note_count: number;
  inherited_note_count: number;
  notes: Record<string, DrumKitNoteInfo>;
}

export type ExpansionFormat = "ins" | "yamaha_txt" | "csv" | "json" | "manual";

export interface ExpansionPack {
  id: string;
  name: string;
  format: ExpansionFormat;
  description?: string;
  importedAt: string;
  voices: CatalogVoice[];
  drumKits: CatalogDrumKit[];
}

export interface ManualVoiceInput {
  name: string;
  category?: string;
  sub_category?: string;
  voice_type?: string;
  msb: number;
  lsb: number;
  pc_midi: number;
  packId?: string;
  packName?: string;
}

export interface ManualDrumKitInput {
  name: string;
  category?: string;
  voice_type?: string;
  msb: number;
  lsb: number;
  pc_midi: number;
  notes?: Record<string, DrumKitNoteInfo>;
  packId?: string;
  packName?: string;
}

export const EXPANSION_STORAGE_KEY = "psr-sx920-studio:expansion-packs:v1";

const VOICE_TYPE_PREFIXES: Array<{ prefix: string; normalized: string }> = [
  { prefix: "Live!Drums ", normalized: "Live!Drums" },
  { prefix: "Organ Flutes ", normalized: "Organ Flutes" },
  { prefix: "MegaVoice ", normalized: "MegaVoice" },
  { prefix: "S.Art2 ", normalized: "S.Art2" },
  { prefix: "S.Art+ ", normalized: "S.Art+" },
  { prefix: "S.Art! ", normalized: "S.Art!" },
  { prefix: "S.Art ", normalized: "S.Art!" },
  { prefix: "Sweet! ", normalized: "Sweet!" },
  { prefix: "Cool! ", normalized: "Cool!" },
  { prefix: "Live! ", normalized: "Live!" },
  { prefix: "Regular ", normalized: "Regular" },
  { prefix: "GM/XG ", normalized: "GM/XG" },
  { prefix: "GM2 ", normalized: "GM2" },
  { prefix: "User ", normalized: "User" },
];

function clamp7(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(127, Math.round(val)));
}

function pad3(n: number): string {
  return String(clamp7(n)).padStart(3, "0");
}

export function formatBankLabel(msb: number, lsb: number, pcMidi: number): string {
  const m = clamp7(msb);
  const l = clamp7(lsb);
  const pcDisp = clamp7(pcMidi) + 1;
  return `MSB ${pad3(m)} / LSB ${pad3(l)} / PC ${String(pcDisp).padStart(3, "0")}`;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "item";
}

function makePackId(name: string): string {
  return `exp_${slugify(name)}`;
}

function extractVoiceType(rawName: string): { name: string; voiceType: string; rawType?: string } {
  const trimmed = rawName.trim();
  for (const entry of VOICE_TYPE_PREFIXES) {
    if (trimmed.toLowerCase().startsWith(entry.prefix.toLowerCase())) {
      return {
        name: trimmed.slice(entry.prefix.length).trim() || trimmed,
        voiceType: entry.normalized,
        rawType: entry.prefix.trim(),
      };
    }
  }
  return { name: trimmed, voiceType: "User" };
}

function isDrumEntry(msb: number, voiceType: string, category: string, name: string): boolean {
  if (msb === 126 || msb === 127 || msb === 120) return true;
  if (/drum|sfx\s*kit/i.test(voiceType)) return true;
  if (/drum|perc/i.test(category) && /\bkit\b/i.test(name)) return true;
  return false;
}

export function createManualVoice(input: ManualVoiceInput): CatalogVoice {
  const msb = clamp7(input.msb);
  const lsb = clamp7(input.lsb);
  const pcMidi = clamp7(input.pc_midi);
  const pcDisplay = pcMidi + 1;
  const packName = input.packName ?? "User Expansion";
  const packId = input.packId ?? makePackId(packName);
  const name = input.name.trim() || `Voice ${msb}/${lsb}/${pcDisplay}`;
  return {
    id: `exp_voice_${msb}_${lsb}_${pcDisplay}_${slugify(name)}`,
    name,
    category: input.category?.trim() || "Expansion",
    sub_category: input.sub_category?.trim() || "-",
    voice_type: input.voice_type?.trim() || "User",
    msb,
    lsb,
    pc_display: pcDisplay,
    pc_midi: pcMidi,
    bank_label: formatBankLabel(msb, lsb, pcMidi),
    is_additional: false,
    is_expansion: true,
    expansion_pack_id: packId,
    expansion_pack_name: packName,
    source_sheet: "manual",
  };
}

export function createManualDrumKit(input: ManualDrumKitInput): CatalogDrumKit {
  const msb = clamp7(input.msb);
  const lsb = clamp7(input.lsb);
  const pcMidi = clamp7(input.pc_midi);
  const pcDisplay = pcMidi + 1;
  const packName = input.packName ?? "User Expansion";
  const packId = input.packId ?? makePackId(packName);
  const name = input.name.trim() || `DrumKit ${msb}/${lsb}/${pcDisplay}`;
  const notes = input.notes ? { ...input.notes } : {};
  const explicitCount = Object.values(notes).filter((n) => !n.inherited_from_standard_kit).length;
  const inheritedCount = Object.values(notes).filter((n) => n.inherited_from_standard_kit).length;
  return {
    id: `exp_kit_${msb}_${lsb}_${pcDisplay}_${slugify(name)}`,
    name,
    category: input.category?.trim() || "Perc.&Drums",
    sub_category: "-",
    voice_type: input.voice_type?.trim() || "UserDrums",
    msb,
    lsb,
    pc_display: pcDisplay,
    pc_midi: pcMidi,
    bank_label: formatBankLabel(msb, lsb, pcMidi),
    is_additional: false,
    is_expansion: true,
    expansion_pack_id: packId,
    expansion_pack_name: packName,
    source_sheet: "manual",
    kit_list_name: name,
    notes_available: Object.keys(notes).length > 0,
    explicit_note_count: explicitCount,
    inherited_note_count: inheritedCount,
    notes,
  };
}

/**
 * Parse Yamaha Cubase / MIDI Song to Style `.txt` Patch Name Script.
 * Example lines:
 *   [g1]Piano&E.Piano
 *   [g2]Indian Strings
 *   [p2,0,104,21]S.Art CFX ConcertGrand
 *   [p2,114,126,0]Live!Drums IndianKit
 */
export function parseYamahaPatchScript(text: string, packName: string): ExpansionPack {
  const cleanPackName = packName.trim() || "Yamaha Patch Script";
  const packId = makePackId(cleanPackName);
  const voices: CatalogVoice[] = [];
  const drumKits: CatalogDrumKit[] = [];
  let currentCategory = cleanPackName;
  let currentSubCategory = "-";

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const patchRe = /^\[p[123]\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]\s*(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("//")) continue;

    if (line.startsWith("[g1]")) {
      currentCategory = line.slice(4).trim() || cleanPackName;
      currentSubCategory = "-";
      continue;
    }
    if (line.startsWith("[g2]")) {
      currentSubCategory = line.slice(4).trim() || "-";
      continue;
    }

    const match = patchRe.exec(line);
    if (!match) continue;

    const pcMidi = clamp7(Number(match[1]));
    const msb = clamp7(Number(match[2]));
    const lsb = clamp7(Number(match[3]));
    const parsed = extractVoiceType(match[4]);

    if (isDrumEntry(msb, parsed.voiceType, currentCategory, parsed.name)) {
      drumKits.push(
        createManualDrumKit({
          name: parsed.name,
          category: currentCategory,
          voice_type: parsed.voiceType,
          msb,
          lsb,
          pc_midi: pcMidi,
          packId,
          packName: cleanPackName,
        })
      );
    } else {
      voices.push({
        ...createManualVoice({
          name: parsed.name,
          category: currentCategory,
          sub_category: currentSubCategory,
          voice_type: parsed.voiceType,
          msb,
          lsb,
          pc_midi: pcMidi,
          packId,
          packName: cleanPackName,
        }),
        voice_type_raw: parsed.rawType,
        source_sheet: "yamaha_txt",
      });
    }
  }

  return {
    id: packId,
    name: cleanPackName,
    format: "yamaha_txt",
    importedAt: new Date().toISOString(),
    voices,
    drumKits,
  };
}

/**
 * Parse Cakewalk Instrument Definition (`.ins`) files.
 * Handles `[.Patch Names]`, `BankSelMethod=0..3`, `Patch[bank]=SectionName`,
 * `Drum[bank,patch]=1`, and `0=Voice Name` entries inside patch sections.
 */
export function parseCakewalkIns(text: string, packName: string): ExpansionPack {
  const cleanPackName = packName.trim() || "Cakewalk INS Pack";
  const packId = makePackId(cleanPackName);
  const voices: CatalogVoice[] = [];
  const drumKits: CatalogDrumKit[] = [];

  const patchSections = new Map<string, Array<{ pc: number; name: string }>>();
  const bankBindings: Array<{ bank: number; sectionName: string }> = [];
  const drumBindings = new Set<string>();
  let bankSelMethod = 0; // 0 = Normal (CC0 MSB * 128 + CC32 LSB)

  let inTopSection: "none" | "patch_names" | "instrument_defs" = "none";
  let currentPatchSection: string | null = null;

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf(";");
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      const header = line.slice(1, -1).trim();
      const lower = header.toLowerCase();
      if (lower === ".patch names") {
        inTopSection = "patch_names";
        currentPatchSection = null;
      } else if (lower === ".instrument definitions") {
        inTopSection = "instrument_defs";
        currentPatchSection = null;
      } else if (lower.startsWith(".")) {
        inTopSection = "none";
        currentPatchSection = null;
      } else if (inTopSection === "patch_names" || inTopSection === "none") {
        currentPatchSection = header;
        if (!patchSections.has(header)) {
          patchSections.set(header, []);
        }
      } else {
        currentPatchSection = null;
      }
      continue;
    }

    if (inTopSection === "instrument_defs") {
      const bsmMatch = /^BankSelMethod\s*=\s*(\d+)/i.exec(line);
      if (bsmMatch) {
        bankSelMethod = Number(bsmMatch[1]);
        continue;
      }
      const patchBind = /^Patch\[(\d+|\*)\]\s*=\s*(.+)$/i.exec(line);
      if (patchBind) {
        const bank = patchBind[1] === "*" ? 0 : Number(patchBind[1]);
        const sectionName = patchBind[2].trim();
        bankBindings.push({ bank, sectionName });
        continue;
      }
      const drumBind = /^Drum\[(\d+|\*)\s*,\s*(\d+|\*)\]\s*=\s*1/i.exec(line);
      if (drumBind) {
        drumBindings.add(`${drumBind[1]}:${drumBind[2]}`);
      }
      continue;
    }

    if (currentPatchSection) {
      const entryMatch = /^(\d+)\s*=\s*(.+)$/.exec(line);
      if (entryMatch) {
        const pc = clamp7(Number(entryMatch[1]));
        const name = entryMatch[2].trim();
        if (name) {
          patchSections.get(currentPatchSection)!.push({ pc, name });
        }
      }
    }
  }

  const decodeBank = (bank: number): { msb: number; lsb: number } => {
    if (bankSelMethod === 1) return { msb: clamp7(bank), lsb: 0 };
    if (bankSelMethod === 2) return { msb: 0, lsb: clamp7(bank) };
    if (bankSelMethod === 3) return { msb: 0, lsb: 0 };
    return { msb: clamp7(bank >> 7), lsb: clamp7(bank & 0x7f) };
  };

  // Fallback: if `.Instrument Definitions` did not bind sections, import every patch section on bank 0.
  const bindings =
    bankBindings.length > 0
      ? bankBindings
      : Array.from(patchSections.keys()).map((sectionName) => ({ bank: 0, sectionName }));

  for (const binding of bindings) {
    const entries = patchSections.get(binding.sectionName);
    if (!entries || entries.length === 0) continue;
    const { msb, lsb } = decodeBank(binding.bank);
    for (const entry of entries) {
      const parsed = extractVoiceType(entry.name);
      const isFlaggedDrum =
        drumBindings.has(`${binding.bank}:${entry.pc}`) ||
        drumBindings.has(`${binding.bank}:*`) ||
        drumBindings.has(`*:${entry.pc}`) ||
        drumBindings.has("*:*");
      if (isFlaggedDrum || isDrumEntry(msb, parsed.voiceType, binding.sectionName, parsed.name)) {
        drumKits.push({
          ...createManualDrumKit({
            name: parsed.name,
            category: binding.sectionName,
            voice_type: parsed.voiceType,
            msb,
            lsb,
            pc_midi: entry.pc,
            packId,
            packName: cleanPackName,
          }),
          source_sheet: "ins",
        });
      } else {
        voices.push({
          ...createManualVoice({
            name: parsed.name,
            category: binding.sectionName,
            voice_type: parsed.voiceType,
            msb,
            lsb,
            pc_midi: entry.pc,
            packId,
            packName: cleanPackName,
          }),
          voice_type_raw: parsed.rawType,
          source_sheet: "ins",
        });
      }
    }
  }

  return {
    id: packId,
    name: cleanPackName,
    format: "ins",
    importedAt: new Date().toISOString(),
    voices,
    drumKits,
  };
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Parse CSV voice table with flexible column aliases.
 * Supports `pc_midi` (0-127) and `pc_display` (1-128) cleanly.
 */
export function parseCsvVoices(text: string, packName: string): ExpansionPack {
  const cleanPackName = packName.trim() || "CSV Expansion Pack";
  const packId = makePackId(cleanPackName);
  const voices: CatalogVoice[] = [];
  const drumKits: CatalogDrumKit[] = [];

  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((ln) => ln.trim().length > 0 && !ln.trim().startsWith("#"));
  if (lines.length < 2) {
    return {
      id: packId,
      name: cleanPackName,
      format: "csv",
      importedAt: new Date().toISOString(),
      voices,
      drumKits,
    };
  }

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
  const col = (...aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const nameIdx = col("name", "voice_name", "voice", "title");
  const catIdx = col("category", "cat", "group");
  const subCatIdx = col("sub_category", "subcategory", "subcat");
  const typeIdx = col("voice_type", "type");
  const msbIdx = col("msb", "cc0", "bank_msb");
  const lsbIdx = col("lsb", "cc32", "bank_lsb");
  const pcMidiIdx = col("pc_midi", "pc", "program", "prg", "prog");
  const pcDispIdx = col("pc_display", "pc_1based", "program_1based");
  const drumIdx = col("is_drum", "drum", "kit");

  if (nameIdx < 0 || msbIdx < 0 || lsbIdx < 0 || (pcMidiIdx < 0 && pcDispIdx < 0)) {
    throw new Error("CSV must include name, msb, lsb, and pc (or pc_midi / pc_display) columns.");
  }

  for (let i = 1; i < lines.length; i++) {
    const row = splitCsvLine(lines[i]);
    const name = row[nameIdx]?.trim();
    if (!name) continue;
    const msb = clamp7(Number(row[msbIdx]));
    const lsb = clamp7(Number(row[lsbIdx]));
    const pcMidi =
      pcMidiIdx >= 0 && row[pcMidiIdx] !== undefined && row[pcMidiIdx] !== ""
        ? clamp7(Number(row[pcMidiIdx]))
        : clamp7(Number(row[pcDispIdx]) - 1);
    const category = catIdx >= 0 && row[catIdx] ? row[catIdx] : cleanPackName;
    const subCategory = subCatIdx >= 0 && row[subCatIdx] ? row[subCatIdx] : "-";
    const voiceType = typeIdx >= 0 && row[typeIdx] ? row[typeIdx] : "User";
    const drumFlag = drumIdx >= 0 && /^(1|true|yes|y|drum|kit)$/i.test(row[drumIdx] ?? "");

    if (drumFlag || isDrumEntry(msb, voiceType, category, name)) {
      drumKits.push({
        ...createManualDrumKit({
          name,
          category,
          voice_type: voiceType === "User" ? "UserDrums" : voiceType,
          msb,
          lsb,
          pc_midi: pcMidi,
          packId,
          packName: cleanPackName,
        }),
        source_sheet: "csv",
      });
    } else {
      voices.push({
        ...createManualVoice({
          name,
          category,
          sub_category: subCategory,
          voice_type: voiceType,
          msb,
          lsb,
          pc_midi: pcMidi,
          packId,
          packName: cleanPackName,
        }),
        source_sheet: "csv",
      });
    }
  }

  return {
    id: packId,
    name: cleanPackName,
    format: "csv",
    importedAt: new Date().toISOString(),
    voices,
    drumKits,
  };
}

/**
 * Parse a JSON expansion pack (`ExpansionPack`, `{ voices, drumKits }`, or voice array).
 */
export function parseJsonPack(text: string): ExpansionPack {
  const parsed = JSON.parse(text) as Record<string, unknown> | unknown[];
  const isArray = Array.isArray(parsed);
  const obj = isArray ? {} : parsed;

  const name =
    typeof obj.name === "string" && obj.name.trim()
      ? obj.name.trim()
      : "Imported JSON Pack";
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : makePackId(name);
  const rawVoices = isArray
    ? parsed
    : Array.isArray(obj.voices)
      ? obj.voices
      : [];
  const rawKits =
    !isArray && Array.isArray(obj.drumKits)
      ? obj.drumKits
      : !isArray && Array.isArray(obj.drum_kits)
        ? obj.drum_kits
        : [];

  const voices: CatalogVoice[] = rawVoices
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((v) => {
      const pcMidi =
        typeof v.pc_midi === "number"
          ? clamp7(v.pc_midi)
          : typeof v.pc_display === "number"
            ? clamp7(v.pc_display - 1)
            : typeof v.pc === "number"
              ? clamp7(v.pc)
              : 0;
      const msb = clamp7(Number(v.msb ?? 0));
      const lsb = clamp7(Number(v.lsb ?? 0));
      return {
        ...createManualVoice({
          name: String(v.name ?? `Voice ${msb}/${lsb}/${pcMidi + 1}`),
          category: typeof v.category === "string" ? v.category : "Expansion",
          sub_category: typeof v.sub_category === "string" ? v.sub_category : "-",
          voice_type: typeof v.voice_type === "string" ? v.voice_type : "User",
          msb,
          lsb,
          pc_midi: pcMidi,
          packId: id,
          packName: name,
        }),
        source_sheet: "json",
      };
    });

  const drumKits: CatalogDrumKit[] = rawKits
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((k) => {
      const pcMidi =
        typeof k.pc_midi === "number"
          ? clamp7(k.pc_midi)
          : typeof k.pc_display === "number"
            ? clamp7(k.pc_display - 1)
            : typeof k.pc === "number"
              ? clamp7(k.pc)
              : 0;
      const msb = clamp7(Number(k.msb ?? 127));
      const lsb = clamp7(Number(k.lsb ?? 0));
      const notes =
        k.notes && typeof k.notes === "object"
          ? (k.notes as Record<string, DrumKitNoteInfo>)
          : undefined;
      return {
        ...createManualDrumKit({
          name: String(k.name ?? `Kit ${msb}/${lsb}/${pcMidi + 1}`),
          category: typeof k.category === "string" ? k.category : "Perc.&Drums",
          voice_type: typeof k.voice_type === "string" ? k.voice_type : "UserDrums",
          msb,
          lsb,
          pc_midi: pcMidi,
          notes,
          packId: id,
          packName: name,
        }),
        source_sheet: "json",
      };
    });

  return {
    id,
    name,
    format: "json",
    description: typeof obj.description === "string" ? obj.description : undefined,
    importedAt: typeof obj.importedAt === "string" ? obj.importedAt : new Date().toISOString(),
    voices,
    drumKits,
  };
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadExpansionPacks(): ExpansionPack[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(EXPANSION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ExpansionPack =>
        Boolean(p) && typeof p === "object" && typeof p.id === "string" && typeof p.name === "string"
    );
  } catch {
    return [];
  }
}

export function saveExpansionPack(pack: ExpansionPack): ExpansionPack[] {
  const existing = loadExpansionPacks();
  const idx = existing.findIndex((p) => p.id === pack.id);
  const next = idx >= 0 ? existing.map((p, i) => (i === idx ? pack : p)) : [...existing, pack];
  const storage = getStorage();
  if (storage) {
    storage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify(next));
  }
  return next;
}

export function deleteExpansionPack(packId: string): ExpansionPack[] {
  const next = loadExpansionPacks().filter((p) => p.id !== packId);
  const storage = getStorage();
  if (storage) {
    storage.setItem(EXPANSION_STORAGE_KEY, JSON.stringify(next));
  }
  return next;
}
