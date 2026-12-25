/**
 * Lazy-cached catalog for all 9 verified Yamaha PSR-SX920 JSON reference files
 * under `${import.meta.env.BASE_URL}data/yamaha_sx920/`, seamlessly merged
 * with user-installed Custom Expansion Packs from localStorage.
 */

import {
  type CatalogDrumKit,
  type CatalogVoice,
  type ExpansionPack,
  loadExpansionPacks,
} from "./expansionImporter";

export type { CatalogDrumKit, CatalogVoice, ExpansionPack };

export interface MegaVoiceVelocityLayer {
  vel_min: number;
  vel_max: number;
  articulation: string;
}

export interface MegaVoiceHighNoteSfx {
  vel_min: number;
  vel_max: number;
  articulation: string;
  note_range_label: string;
  note_min: number;
  note_max: number;
}

export interface MegaVoiceMap {
  id: string;
  name: string;
  msb: number;
  lsb: number;
  pc_display: number;
  pc_midi: number;
  bank_label: string;
  safe_max_note_below_c6: number | null;
  safe_open_velocity_max: number | null;
  velocity_layers: MegaVoiceVelocityLayer[];
  elements_or_splits: unknown[];
  high_note_sfx: MegaVoiceHighNoteSfx[];
  source_sheet?: string;
}

export interface SartArticulationsData {
  s_art2: Array<Record<string, unknown>>;
  s_art_plus: Array<Record<string, unknown>>;
}

export interface EffectsData {
  reverb_block: Array<Record<string, unknown>>;
  chorus_block: Array<Record<string, unknown>>;
  variation_insertion_block: Array<Record<string, unknown>>;
  parameter_groups: Array<Record<string, unknown>>;
  data_assign_tables: Record<string, unknown>;
}

export interface StylesAndMultipadsData {
  styles: Array<{ category: string; name: string; is_additional?: boolean; source_sheet?: string }>;
  multipad_banks: Array<{ category: string; name: string; is_additional?: boolean; source_sheet?: string }>;
}

export interface HarmonyAndVhData {
  kbd_harmony_and_arpeggio: Array<Record<string, unknown>>;
  vh_vocal_harmony_types: Array<Record<string, unknown>>;
  vh_chordal_types: Array<Record<string, unknown>>;
  vh_vocal_effects: Array<Record<string, unknown>>;
  vh_parameters: Array<Record<string, unknown>>;
  vh_carriers: Array<Record<string, unknown>>;
  vh_vocal_effect_param_groups: Array<Record<string, unknown>>;
}

export interface MidiProtocolData {
  parameter_chart: Array<Record<string, unknown>>;
  background_info: Record<string, unknown>;
  channel_messages: Array<Record<string, unknown>>;
  channel_messages_notes: string[];
  nrpn_rpn: Array<Record<string, unknown>>;
  xg_parameter_change_table: Array<Record<string, unknown>>;
  sysex_messages_1: Array<Record<string, unknown>>;
  sysex_messages_2: Array<Record<string, unknown>>;
  song_meta_events: Array<Record<string, unknown>>;
  song_sysex_messages: Array<Record<string, unknown>>;
  midi_implementation_chart: Array<Record<string, unknown>>;
}

export interface ManifestData {
  schema_version: string;
  device: string;
  generated_at: string;
  counts: Record<string, number>;
  [key: string]: unknown;
}

export interface VoiceSearchQuery {
  query?: string;
  category?: string;
  voiceType?: string;
  includeExpansion?: boolean;
  limit?: number;
  offset?: number;
}

export interface VoiceSearchResult {
  items: CatalogVoice[];
  total: number;
  offset: number;
  limit: number;
}

interface CatalogCache {
  voices: CatalogVoice[];
  drumKits: CatalogDrumKit[];
  megaVoiceMaps: MegaVoiceMap[];
  sartArticulations: SartArticulationsData;
  effects: EffectsData;
  stylesAndMultipads: StylesAndMultipadsData;
  harmonyAndVh: HarmonyAndVhData;
  midiProtocol: MidiProtocolData;
  manifest: ManifestData;
}

let catalogCache: CatalogCache | null = null;
let loadPromise: Promise<CatalogCache> | null = null;
let expansionPacksCache: ExpansionPack[] | null = null;

function dataBaseUrl(): string {
  const env = import.meta.env as { BASE_URL?: string } | undefined;
  const base = env?.BASE_URL ?? "./";
  const normalized = base.endsWith("/") ? base : `${base}/`;
  return `${normalized}data/yamaha_sx920/`;
}

async function fetchJson<T>(filename: string): Promise<T> {
  const res = await fetch(`${dataBaseUrl()}${filename}`);
  if (!res.ok) {
    throw new Error(`Failed to load ${filename}: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

function getExpansionPacks(): ExpansionPack[] {
  if (expansionPacksCache === null) {
    expansionPacksCache = loadExpansionPacks();
  }
  return expansionPacksCache;
}

/**
 * Reload installed Custom Expansion Packs from localStorage immediately
 * without re-fetching the 9 Yamaha JSON files.
 */
export function refreshExpansionPacks(): ExpansionPack[] {
  expansionPacksCache = loadExpansionPacks();
  return expansionPacksCache;
}

/**
 * Lazy-load and cache all 9 Yamaha PSR-SX920 JSON reference files.
 * Subsequent calls resolve immediately from memory.
 */
export async function loadCatalog(): Promise<CatalogCache> {
  if (catalogCache) return catalogCache;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const [
      voices,
      drumKits,
      megaVoiceMaps,
      sartArticulations,
      effects,
      stylesAndMultipads,
      harmonyAndVh,
      midiProtocol,
      manifest,
    ] = await Promise.all([
      fetchJson<CatalogVoice[]>("voices.json"),
      fetchJson<CatalogDrumKit[]>("drum_kits.json"),
      fetchJson<MegaVoiceMap[]>("megavoice_maps.json"),
      fetchJson<SartArticulationsData>("sart_articulations.json"),
      fetchJson<EffectsData>("effects.json"),
      fetchJson<StylesAndMultipadsData>("styles_and_multipads.json"),
      fetchJson<HarmonyAndVhData>("harmony_and_vh.json"),
      fetchJson<MidiProtocolData>("midi_protocol.json"),
      fetchJson<ManifestData>("manifest.json"),
    ]);

    catalogCache = {
      voices,
      drumKits,
      megaVoiceMaps,
      sartArticulations,
      effects,
      stylesAndMultipads,
      harmonyAndVh,
      midiProtocol,
      manifest,
    };
    return catalogCache;
  })().catch((err) => {
    loadPromise = null;
    throw err;
  });

  return loadPromise;
}

export function isCatalogLoaded(): boolean {
  return catalogCache !== null;
}

/**
 * Populate catalog cache directly (useful for unit tests or pre-bundled JSON).
 */
export function seedCatalogForTests(data: Partial<CatalogCache>): void {
  catalogCache = {
    voices: data.voices ?? [],
    drumKits: data.drumKits ?? [],
    megaVoiceMaps: data.megaVoiceMaps ?? [],
    sartArticulations: data.sartArticulations ?? { s_art2: [], s_art_plus: [] },
    effects: data.effects ?? {
      reverb_block: [],
      chorus_block: [],
      variation_insertion_block: [],
      parameter_groups: [],
      data_assign_tables: {},
    },
    stylesAndMultipads: data.stylesAndMultipads ?? { styles: [], multipad_banks: [] },
    harmonyAndVh: data.harmonyAndVh ?? {
      kbd_harmony_and_arpeggio: [],
      vh_vocal_harmony_types: [],
      vh_chordal_types: [],
      vh_vocal_effects: [],
      vh_parameters: [],
      vh_carriers: [],
      vh_vocal_effect_param_groups: [],
    },
    midiProtocol: data.midiProtocol ?? {
      parameter_chart: [],
      background_info: {},
      channel_messages: [],
      channel_messages_notes: [],
      nrpn_rpn: [],
      xg_parameter_change_table: [],
      sysex_messages_1: [],
      sysex_messages_2: [],
      song_meta_events: [],
      song_sysex_messages: [],
      midi_implementation_chart: [],
    },
    manifest: data.manifest ?? {
      schema_version: "1.0.0",
      device: "Yamaha PSR-SX920",
      generated_at: "",
      counts: {},
    },
  };
}

function mergedVoices(includeExpansion = true): CatalogVoice[] {
  const base = catalogCache?.voices ?? [];
  if (!includeExpansion) return base;
  const packs = getExpansionPacks();
  if (packs.length === 0) return base;
  const expVoices: CatalogVoice[] = [];
  for (const pack of packs) {
    for (const v of pack.voices) {
      expVoices.push(v);
    }
  }
  return [...expVoices, ...base];
}

function mergedDrumKits(includeExpansion = true): CatalogDrumKit[] {
  const base = catalogCache?.drumKits ?? [];
  if (!includeExpansion) return base;
  const packs = getExpansionPacks();
  if (packs.length === 0) return base;
  const expKits: CatalogDrumKit[] = [];
  for (const pack of packs) {
    for (const k of pack.drumKits) {
      expKits.push(k);
    }
  }
  return [...expKits, ...base];
}

function matchesQuery(
  haystack: Array<string | undefined>,
  tokens: string[]
): boolean {
  if (tokens.length === 0) return true;
  const combined = haystack.filter(Boolean).join(" ").toLowerCase();
  return tokens.every((tok) => combined.includes(tok));
}

export function searchVoices(params: VoiceSearchQuery = {}): VoiceSearchResult {
  const {
    query = "",
    category = "",
    voiceType = "",
    includeExpansion = true,
    limit = 60,
    offset = 0,
  } = params;

  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const catFilter = category.trim().toLowerCase();
  const typeFilter = voiceType.trim().toLowerCase();

  const filtered = mergedVoices(includeExpansion).filter((voice) => {
    if (catFilter && catFilter !== "all" && voice.category.toLowerCase() !== catFilter) {
      return false;
    }
    if (typeFilter && typeFilter !== "all" && voice.voice_type.toLowerCase() !== typeFilter) {
      return false;
    }
    if (tokens.length === 0) return true;
    return matchesQuery(
      [
        voice.name,
        voice.category,
        voice.sub_category,
        voice.voice_type,
        voice.bank_label,
        voice.expansion_pack_name,
        `${voice.msb}/${voice.lsb}/${voice.pc_midi}`,
        `${voice.msb}-${voice.lsb}-${voice.pc_display}`,
      ],
      tokens
    );
  });

  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  return {
    items: filtered.slice(safeOffset, safeOffset + safeLimit),
    total: filtered.length,
    offset: safeOffset,
    limit: safeLimit,
  };
}

export function searchDrumKits(query = "", includeExpansion = true): CatalogDrumKit[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return mergedDrumKits(includeExpansion).filter((kit) =>
    matchesQuery(
      [
        kit.name,
        kit.category,
        kit.voice_type,
        kit.bank_label,
        kit.expansion_pack_name,
        `${kit.msb}/${kit.lsb}/${kit.pc_midi}`,
        ...Object.values(kit.notes ?? {}).map((n) => n.sound_name),
      ],
      tokens
    )
  );
}

export function getVoiceCategories(includeExpansion = true): string[] {
  const set = new Set<string>();
  for (const voice of mergedVoices(includeExpansion)) {
    if (voice.category) set.add(voice.category);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function getVoiceTypes(includeExpansion = true): string[] {
  const set = new Set<string>();
  for (const voice of mergedVoices(includeExpansion)) {
    if (voice.voice_type) set.add(voice.voice_type);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function findVoice(
  msb: number,
  lsb: number,
  pcMidi: number,
  includeExpansion = true
): CatalogVoice | undefined {
  return mergedVoices(includeExpansion).find(
    (v) => v.msb === msb && v.lsb === lsb && v.pc_midi === pcMidi
  );
}

export function findDrumKit(
  msb: number,
  lsb: number,
  pcMidi: number,
  includeExpansion = true
): CatalogDrumKit | undefined {
  return mergedDrumKits(includeExpansion).find(
    (k) => k.msb === msb && k.lsb === lsb && k.pc_midi === pcMidi
  );
}

export function getMegaVoiceMap(
  msb: number,
  lsb: number,
  pcMidi: number
): MegaVoiceMap | undefined {
  return catalogCache?.megaVoiceMaps.find(
    (m) => m.msb === msb && m.lsb === lsb && m.pc_midi === pcMidi
  );
}

export function getSartArticulations(): SartArticulationsData | null {
  return catalogCache?.sartArticulations ?? null;
}

export function getEffects(): EffectsData | null {
  return catalogCache?.effects ?? null;
}

export function getMidiProtocol(): MidiProtocolData | null {
  return catalogCache?.midiProtocol ?? null;
}

export function getStylesAndMultipads(): StylesAndMultipadsData | null {
  return catalogCache?.stylesAndMultipads ?? null;
}

export function getHarmonyAndVh(): HarmonyAndVhData | null {
  return catalogCache?.harmonyAndVh ?? null;
}

export function getManifest(): ManifestData | null {
  return catalogCache?.manifest ?? null;
}
