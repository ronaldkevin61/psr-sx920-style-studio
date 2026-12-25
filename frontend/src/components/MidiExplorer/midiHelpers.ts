import {
  type CatalogVoice,
  loadExpansionPacks,
} from "../../data/expansionImporter";
import { searchVoices, type VoiceSearchQuery, type VoiceSearchResult } from "../../data/midiCatalog";

export const VOICE_TYPE_CHIPS = [
  "All",
  "S.Art2",
  "S.Art+",
  "S.Art!",
  "MegaVoice",
  "Organ Flutes",
  "Live!",
  "Cool!",
  "Sweet!",
  "Regular",
  "GM/XG",
  "Expansion",
] as const;

export function pad3(n: number): string {
  return String(Math.max(0, Math.min(127, Math.round(n)))).padStart(3, "0");
}

export function isMegaVoiceEntry(voice: {
  voice_type?: string;
  category?: string;
  msb?: number;
}): boolean {
  const vt = (voice.voice_type ?? "").toLowerCase();
  const cat = (voice.category ?? "").toLowerCase();
  return vt.includes("mega") || cat.includes("mega");
}

export function voiceTypeBadgeClass(voiceType: string, isExpansion?: boolean): string {
  if (isExpansion) return "me-badge me-badge-expansion";
  const lower = voiceType.toLowerCase();
  if (lower.includes("s.art2")) return "me-badge me-badge-sart2";
  if (lower.includes("s.art+")) return "me-badge me-badge-sartplus";
  if (lower.includes("s.art")) return "me-badge me-badge-sart";
  if (lower.includes("mega")) return "me-badge me-badge-mega";
  if (lower.includes("live")) return "me-badge me-badge-live";
  if (lower.includes("cool") || lower.includes("sweet")) return "me-badge me-badge-cool";
  return "me-badge";
}

export function filterExpansionVoices(
  query: string,
  category: string
): CatalogVoice[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const catFilter = category.trim().toLowerCase();
  const allExp: CatalogVoice[] = [];
  for (const pack of loadExpansionPacks()) {
    for (const v of pack.voices) {
      allExp.push(v);
    }
  }
  return allExp.filter((v) => {
    if (catFilter && catFilter !== "all" && v.category.toLowerCase() !== catFilter) {
      return false;
    }
    if (tokens.length === 0) return true;
    const hay = [
      v.name,
      v.category,
      v.sub_category,
      v.voice_type,
      v.bank_label,
      v.expansion_pack_name,
      `${v.msb}/${v.lsb}/${v.pc_midi}`,
      `${v.msb}-${v.lsb}-${v.pc_display}`,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/**
 * Fetches up to `desiredCount` matching voices across chunks of 500
 * so pagination never gets stuck at `midiCatalog.searchVoices`'s 500-item clamp.
 */
export function searchVoicesPaginated(
  params: Omit<VoiceSearchQuery, "limit" | "offset">,
  desiredCount: number
): VoiceSearchResult {
  const target = Math.max(1, Math.floor(desiredCount));
  const chunkSize = 500;
  const items: CatalogVoice[] = [];
  let total = 0;
  let offset = 0;

  while (items.length < target) {
    const remaining = target - items.length;
    const page = searchVoices({
      ...params,
      offset,
      limit: Math.min(chunkSize, remaining),
    });
    total = page.total;
    if (page.items.length === 0) break;
    items.push(...page.items);
    offset += page.items.length;
    if (offset >= total) break;
  }

  return { items, total, offset: 0, limit: target };
}

export function countExpansionVoices(): number {
  return loadExpansionPacks().reduce((sum, p) => sum + p.voices.length, 0);
}

export function countExpansionDrumKits(): number {
  return loadExpansionPacks().reduce((sum, p) => sum + p.drumKits.length, 0);
}
