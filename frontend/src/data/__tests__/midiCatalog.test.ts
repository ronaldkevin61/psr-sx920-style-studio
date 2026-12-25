import { beforeEach, describe, expect, it } from "vitest";
import { deleteExpansionPack, parseCsvVoices, saveExpansionPack } from "../expansionImporter";
import {
  findDrumKit,
  findVoice,
  getMegaVoiceMap,
  getVoiceCategories,
  getVoiceTypes,
  refreshExpansionPacks,
  searchDrumKits,
  searchVoices,
  seedCatalogForTests,
} from "../midiCatalog";

describe("midiCatalog", () => {
  beforeEach(() => {
    window.localStorage.clear();
    seedCatalogForTests({
      voices: [
        {
          id: "v1",
          name: "CFX ConcertGrand",
          category: "Piano&E.Piano",
          sub_category: "-",
          voice_type: "S.Art!",
          msb: 104,
          lsb: 21,
          pc_display: 1,
          pc_midi: 0,
          bank_label: "MSB 104 / LSB 021 / PC 001",
        },
        {
          id: "v2",
          name: "Sitar1",
          category: "A.Guitar",
          sub_category: "-",
          voice_type: "Regular",
          msb: 104,
          lsb: 0,
          pc_display: 105,
          pc_midi: 104,
          bank_label: "MSB 104 / LSB 000 / PC 105",
        },
      ],
      drumKits: [
        {
          id: "k1",
          name: "IndianKit",
          category: "Perc.&Drums",
          voice_type: "Live!Drums",
          msb: 126,
          lsb: 0,
          pc_display: 115,
          pc_midi: 114,
          bank_label: "MSB 126 / LSB 000 / PC 115",
          notes_available: true,
          explicit_note_count: 1,
          inherited_note_count: 0,
          notes: {
            "28": { midi_note: 28, note_name: "E0", sound_name: "Tabla na", alternate_group: 4 },
          },
        },
      ],
      megaVoiceMaps: [
        {
          id: "m1",
          name: "NylonGuitar",
          msb: 8,
          lsb: 0,
          pc_display: 1,
          pc_midi: 0,
          bank_label: "MSB 008 / LSB 000 / PC 001",
          safe_max_note_below_c6: 83,
          safe_open_velocity_max: 60,
          velocity_layers: [{ vel_min: 1, vel_max: 20, articulation: "open soft" }],
          elements_or_splits: [],
          high_note_sfx: [],
        },
      ],
    });
    refreshExpansionPacks();
  });

  it("merges installed expansion packs into voice searches and filters cleanly", () => {
    const exp = parseCsvVoices(
      "name,category,voice_type,msb,lsb,pc_midi\nVeena Express,Indian,User,63,0,5",
      "Tamil Pack"
    );
    saveExpansionPack(exp);
    refreshExpansionPacks();

    expect(searchVoices({ query: "veena" }).total).toBe(1);
    expect(searchVoices({ query: "veena", includeExpansion: false }).total).toBe(0);
    expect(searchVoices({ voiceType: "S.Art!" }).items.map((v) => v.name)).toEqual([
      "CFX ConcertGrand",
    ]);
    expect(getVoiceCategories()).toContain("Indian");
    expect(getVoiceTypes()).toContain("User");

    expect(findVoice(104, 21, 0)?.name).toBe("CFX ConcertGrand");
    expect(findDrumKit(126, 0, 114)?.name).toBe("IndianKit");
    expect(searchDrumKits("tabla")).toHaveLength(1);
    expect(getMegaVoiceMap(8, 0, 0)?.safe_open_velocity_max).toBe(60);

    deleteExpansionPack(exp.id);
    refreshExpansionPacks();
    expect(searchVoices({ query: "veena" }).total).toBe(0);
  });
});
