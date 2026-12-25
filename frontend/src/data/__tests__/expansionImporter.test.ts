import { beforeEach, describe, expect, it } from "vitest";
import {
  EXPANSION_STORAGE_KEY,
  createManualDrumKit,
  createManualVoice,
  deleteExpansionPack,
  loadExpansionPacks,
  parseCakewalkIns,
  parseCsvVoices,
  parseJsonPack,
  parseYamahaPatchScript,
  saveExpansionPack,
} from "../expansionImporter";

describe("expansionImporter", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("parses Yamaha Cubase / MSTS patch script format accurately", () => {
    const script = [
      "[cubase parse file]",
      "[parser version 0001]",
      "[device name] Yamaha PSR-SX920 Indian Pack",
      "[define patchnames]",
      "[mode] Custom Voices",
      "[g1]Indian Melodic",
      "[g2]Plucked",
      "[p2,104,104,0]Regular Sitar1",
      "[p2,0,104,21]S.Art CFX ConcertGrand",
      "[p2, 48, 8, 64]S.Art2 JazzViolin",
      "[g1]Perc.&Drums",
      "[p2,114,126,0]Live!Drums IndianKit",
    ].join("\n");

    const pack = parseYamahaPatchScript(script, "Tamil Worship Pack");
    expect(pack.format).toBe("yamaha_txt");
    expect(pack.voices).toHaveLength(3);
    expect(pack.drumKits).toHaveLength(1);

    expect(pack.voices[0]).toMatchObject({
      name: "Sitar1",
      category: "Indian Melodic",
      sub_category: "Plucked",
      voice_type: "Regular",
      msb: 104,
      lsb: 0,
      pc_midi: 104,
      pc_display: 105,
      is_expansion: true,
    });
    expect(pack.voices[1]).toMatchObject({
      name: "CFX ConcertGrand",
      voice_type: "S.Art!",
      msb: 104,
      lsb: 21,
      pc_midi: 0,
      pc_display: 1,
    });
    expect(pack.voices[2]).toMatchObject({
      name: "JazzViolin",
      voice_type: "S.Art2",
      msb: 8,
      lsb: 64,
      pc_midi: 48,
      pc_display: 49,
    });
    expect(pack.drumKits[0]).toMatchObject({
      name: "IndianKit",
      msb: 126,
      lsb: 0,
      pc_midi: 114,
      pc_display: 115,
    });
  });

  it("parses Cakewalk .ins instrument definition with BankSelMethod and drums", () => {
    const ins = [
      "; South Indian YEM Pack",
      "[.Patch Names]",
      "[Indian Melodic Bank]",
      "0=S.Art! Veena Solo",
      "1=Bansuri Flute",
      "[Indian Kits]",
      "10=Carnatic Perc Kit",
      "",
      "[.Instrument Definitions]",
      "[My SX920 Expansion]",
      "BankSelMethod=0",
      "Patch[8193]=Indian Melodic Bank ; MSB=64 (8192), LSB=1",
      "Patch[16128]=Indian Kits ; MSB=126 (16128), LSB=0",
      "Drum[16128,10]=1",
    ].join("\n");

    const pack = parseCakewalkIns(ins, "South Indian INS");
    expect(pack.format).toBe("ins");
    expect(pack.voices).toHaveLength(2);
    expect(pack.voices[0]).toMatchObject({
      name: "Veena Solo",
      voice_type: "S.Art!",
      msb: 64,
      lsb: 1,
      pc_midi: 0,
      pc_display: 1,
    });
    expect(pack.voices[1]).toMatchObject({
      name: "Bansuri Flute",
      msb: 64,
      lsb: 1,
      pc_midi: 1,
      pc_display: 2,
    });
    expect(pack.drumKits).toHaveLength(1);
    expect(pack.drumKits[0]).toMatchObject({
      name: "Carnatic Perc Kit",
      msb: 126,
      lsb: 0,
      pc_midi: 10,
      pc_display: 11,
    });
  });

  it("parses CSV with pc_display (1-based) and quoted names", () => {
    const csv = [
      "name,category,voice_type,msb,lsb,pc_display,is_drum",
      '"Nadaswaram, Temple",Woodwind,S.Art2,63,4,72,false',
      '"Thavil & Parai Kit",Perc.&Drums,UserDrums,126,2,11,true',
    ].join("\n");

    const pack = parseCsvVoices(csv, "Temple CSV");
    expect(pack.voices).toHaveLength(1);
    expect(pack.voices[0]).toMatchObject({
      name: "Nadaswaram, Temple",
      category: "Woodwind",
      voice_type: "S.Art2",
      msb: 63,
      lsb: 4,
      pc_display: 72,
      pc_midi: 71,
    });
    expect(pack.drumKits).toHaveLength(1);
    expect(pack.drumKits[0]).toMatchObject({
      name: "Thavil & Parai Kit",
      msb: 126,
      lsb: 2,
      pc_display: 11,
      pc_midi: 10,
    });
  });

  it("parses JSON packs and supports manual voice/kit creation", () => {
    const json = JSON.stringify({
      name: "Chennai Studio Pack",
      voices: [{ name: "Shehnai Lead", category: "Woodwind", msb: 63, lsb: 0, pc_midi: 111 }],
      drum_kits: [{ name: "Kuthu Perc Kit", msb: 126, lsb: 0, pc_display: 116 }],
    });
    const pack = parseJsonPack(json);
    expect(pack.name).toBe("Chennai Studio Pack");
    expect(pack.voices[0]).toMatchObject({ name: "Shehnai Lead", pc_midi: 111, pc_display: 112 });
    expect(pack.drumKits[0]).toMatchObject({ name: "Kuthu Perc Kit", pc_midi: 115, pc_display: 116 });

    const mv = createManualVoice({ name: "Manual Tanpura", msb: 63, lsb: 1, pc_midi: 5 });
    expect(mv.bank_label).toBe("MSB 063 / LSB 001 / PC 006");
    expect(mv.is_expansion).toBe(true);

    const mk = createManualDrumKit({
      name: "Manual Ghatam Kit",
      msb: 126,
      lsb: 5,
      pc_midi: 12,
      notes: {
        "60": { midi_note: 60, note_name: "C3", sound_name: "Ghatam Open", alternate_group: null },
      },
    });
    expect(mk.notes_available).toBe(true);
    expect(mk.explicit_note_count).toBe(1);
  });

  it("saves, upserts, loads, and deletes expansion packs in localStorage", () => {
    const pack1 = parseCsvVoices("name,msb,lsb,pc_midi\nVeena,63,0,1", "Pack One");
    saveExpansionPack(pack1);
    expect(window.localStorage.getItem(EXPANSION_STORAGE_KEY)).toBeTruthy();
    expect(loadExpansionPacks()).toHaveLength(1);

    const updated = { ...pack1, description: "Updated pack" };
    saveExpansionPack(updated);
    const loaded = loadExpansionPacks();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].description).toBe("Updated pack");

    deleteExpansionPack(pack1.id);
    expect(loadExpansionPacks()).toHaveLength(0);
  });
});
