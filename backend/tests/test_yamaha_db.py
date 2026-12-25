"""Tests validating the parsed Yamaha PSR-SX920 reference database under data/yamaha_sx920/."""

from __future__ import annotations

import io
import json
import re
import zipfile
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"
CACHE_DIR = REPO_ROOT / ".cache" / "yamaha"

EXPECTED_FILES = [
    "voices.json",
    "drum_kits.json",
    "megavoice_maps.json",
    "sart_articulations.json",
    "effects.json",
    "styles_and_multipads.json",
    "harmony_and_vh.json",
    "midi_protocol.json",
    "manifest.json",
]

REQUIRED_PATCH_FIELDS = {
    "id",
    "name",
    "category",
    "voice_type",
    "msb",
    "lsb",
    "pc_display",
    "pc_midi",
    "bank_label",
    "is_additional",
    "source_sheet",
}


def _load(filename: str):
    path = DB_DIR / filename
    assert path.exists(), f"Missing {path}"
    assert path.stat().st_size > 0, f"Empty {path}"
    return json.loads(path.read_text(encoding="utf-8"))


def test_all_nine_json_files_exist_and_non_empty() -> None:
    for name in EXPECTED_FILES:
        data = _load(name)
        assert data, f"{name} parsed to empty structure"


def test_voices_and_drum_kits_schema_and_ranges() -> None:
    voices = _load("voices.json")
    drum_kits = _load("drum_kits.json")

    assert len(voices) >= 2000
    assert len(drum_kits) >= 63

    voice_tuples: set[tuple[int, int, int]] = set()
    kit_tuples: set[tuple[int, int, int]] = set()

    for label, records, seen in (
        ("voices", voices, voice_tuples),
        ("drum_kits", drum_kits, kit_tuples),
    ):
        for rec in records:
            missing = REQUIRED_PATCH_FIELDS - rec.keys()
            assert not missing, f"{label} record {rec.get('name')} missing {missing}"
            assert isinstance(rec["msb"], int) and 0 <= rec["msb"] <= 127
            assert isinstance(rec["lsb"], int) and 0 <= rec["lsb"] <= 127
            assert isinstance(rec["pc_display"], int) and 1 <= rec["pc_display"] <= 128
            assert isinstance(rec["pc_midi"], int) and rec["pc_midi"] == rec["pc_display"] - 1
            tup = (rec["msb"], rec["lsb"], rec["pc_midi"])
            assert tup not in seen, f"Duplicate {tup} in {label}: {rec['name']}"
            seen.add(tup)
            assert "©" not in rec["name"] and "Published " not in rec["name"]

    assert voice_tuples.isdisjoint(kit_tuples), "Overlap between voices.json and drum_kits.json"

    # GM2 MSB 121 pitched melodic percussion belongs in voices.json; MSB 120 kits in drum_kits.json
    voice_names = {v["name"] for v in voices}
    kit_names = {k["name"] for k in drum_kits}
    assert "GM2 SteelDrums" in voice_names
    assert "GM2 StandardSet" in kit_names


def test_key_voices_types_and_indian_drum_kit() -> None:
    voices = _load("voices.json")
    drum_kits = _load("drum_kits.json")

    voice_types = {v["voice_type"] for v in voices}
    for expected in ("S.Art2", "S.Art+", "S.Art!", "MegaVoice", "Organ Flutes", "Live!", "Cool!", "Sweet!", "Regular", "GM/XG", "GM2"):
        assert expected in voice_types, f"Missing voice_type {expected}"

    cfx = [v for v in voices if "CFX" in v["name"] and "Grand" in v["name"]]
    assert cfx, "Expected CFX Grand Piano voice(s)"
    assert any(v["name"] == "CFX ConcertGrand" and (v["msb"], v["lsb"], v["pc_display"], v["pc_midi"]) == (104, 21, 1, 0) for v in cfx)

    std_kit = next((k for k in drum_kits if (k["msb"], k["lsb"], k["pc_display"]) == (127, 0, 1)), None)
    assert std_kit is not None and std_kit["notes_available"] is True
    assert std_kit["notes"]["36"]["sound_name"] == "Kick"
    assert std_kit["notes"]["38"]["sound_name"] == "Snare"
    assert std_kit["notes"]["42"]["sound_name"] == "Hi-Hat Closed"
    assert std_kit["notes"]["42"]["alternate_group"] == 1

    indian_kit = next((k for k in drum_kits if k["name"] == "IndianKit"), None)
    assert indian_kit is not None
    assert (indian_kit["msb"], indian_kit["lsb"], indian_kit["pc_display"], indian_kit["pc_midi"]) == (126, 0, 115, 114)
    assert indian_kit["notes_available"] is True
    sounds = " | ".join(entry["sound_name"] for entry in indian_kit["notes"].values())
    for keyword in ("Tabla", "Dholak", "Dhol", "Mridangam", "Khanjira", "Manjira"):
        assert keyword in sounds, f"Expected {keyword} in IndianKit note map"


def test_megavoice_maps_and_sart_articulations() -> None:
    voices = _load("voices.json")
    mv_maps = _load("megavoice_maps.json")
    sart = _load("sart_articulations.json")

    mv_voice_count = sum(1 for v in voices if v["voice_type"] == "MegaVoice")
    assert len(mv_maps) == mv_voice_count == 82
    for m in mv_maps:
        assert 0 <= m["msb"] <= 127
        assert 0 <= m["lsb"] <= 127
        assert 1 <= m["pc_display"] <= 128
        assert m["pc_midi"] == m["pc_display"] - 1
        assert m["velocity_layers"], f"MegaVoice {m['name']} missing velocity_layers"
        for lay in m["velocity_layers"]:
            assert 1 <= lay["vel_min"] <= lay["vel_max"] <= 127
            assert lay["articulation"]

    nylon = next(m for m in mv_maps if m["name"] == "NylonGuitar")
    assert nylon["safe_open_velocity_max"] < 127
    assert any(s["note_min"] == 84 for s in nylon["high_note_sfx"])
    assert any(s["note_min"] == 108 for s in nylon["high_note_sfx"])

    assert len(sart["s_art2"]) >= 12
    assert len(sart["s_art_plus"]) >= 15
    assert any(v["name"] == "JazzViolin" and v["voice_type"] == "S.Art2" for v in sart["s_art2"])
    assert any(v["name"] == "KinoStrings" and v["voice_type"] == "S.Art+" for v in sart["s_art_plus"])


def test_effects_styles_multipads_harmony_vh() -> None:
    eff = _load("effects.json")
    assert len(eff["reverb_block"]) >= 50
    assert len(eff["chorus_block"]) >= 100
    assert len(eff["variation_insertion_block"]) >= 300
    assert len(eff["parameter_groups"]) >= 100
    assert all(g["blocks"] for g in eff["parameter_groups"])
    assert len(eff["data_assign_tables"]) == 42

    sm = _load("styles_and_multipads.json")
    preset_styles = [s for s in sm["styles"] if not s["is_additional"]]
    add_styles = [s for s in sm["styles"] if s["is_additional"]]
    preset_pads = [p for p in sm["multipad_banks"] if not p["is_additional"]]
    assert len(preset_styles) == 575
    assert len(add_styles) >= 70
    assert len(preset_pads) == 500
    style_names = {s["name"] for s in sm["styles"]}
    assert "Bhajan" in style_names and "Bhangra" in style_names
    assert all("©" not in x["name"] for x in sm["styles"] + sm["multipad_banks"])

    hv = _load("harmony_and_vh.json")
    for key in (
        "kbd_harmony_and_arpeggio",
        "vh_vocal_harmony_types",
        "vh_chordal_types",
        "vh_vocal_effects",
        "vh_parameters",
        "vh_carriers",
        "vh_vocal_effect_param_groups",
    ):
        assert hv[key], f"Empty section {key} in harmony_and_vh.json"


def test_midi_protocol_ccs_and_xg_sysex() -> None:
    mp = _load("midi_protocol.json")
    ccs = {m["cc"]: m for m in mp["channel_messages"] if "cc" in m}
    for cc_num in (0, 7, 10, 11, 32, 64, 91, 93, 94):
        assert cc_num in ccs, f"Missing CC{cc_num} in midi_protocol.json"

    assert "Volume" in ccs[7]["data1_parameter"]
    assert "Pan" in ccs[10]["data1_parameter"]
    assert "Expression" in ccs[11]["data1_parameter"]
    assert "Reverb" in ccs[91]["data1_parameter"]
    assert "Chorus" in ccs[93]["data1_parameter"]

    xg_sys_on = [r for r in mp["xg_parameter_change_table"] if r["parameter"] == "XG System On"]
    assert xg_sys_on, "Missing XG System On in xg_parameter_change_table"
    assert xg_sys_on[0]["address_hex"] == ["00", "00", "7E"]

    all_sysex = mp["sysex_messages_1"] + mp["sysex_messages_2"]
    assert any("F0 43 1n 4C" in s["format_hex"] for s in all_sysex), "Missing XG Parameter Changes SysEx"
    assert any("F0 43 7E 00 ss dd F7" == s["format_hex"] for s in all_sysex), "Missing Style Section Control SysEx"
    assert mp["song_meta_events"] and mp["song_sysex_messages"] and mp["midi_implementation_chart"]


def test_manifest_counts_and_txt_cross_validation() -> None:
    manifest = _load("manifest.json")
    voices = _load("voices.json")
    drum_kits = _load("drum_kits.json")

    assert manifest["voices_scope"] == "melodic_only_drum_kits_in_drum_kits_json"
    assert manifest["counts"]["voices"] == len(voices)
    assert manifest["counts"]["drum_kits"] == len(drum_kits)
    assert len(manifest["sheets_parsed_main"]) == 28
    assert len(manifest["sheets_parsed_additional"]) == 3
    assert len(manifest["sources"]) == 4

    xv = manifest["cross_validation"]
    assert xv["msts_and_cubase_entries_identical"] is True
    assert xv["match_rate_after_merge_pct"] >= 99.0

    # Independently verify against cached Yamaha PSR-SX920.txt if present
    txt_zip = CACHE_DIR / "Yamaha_PSR-SX920_VoiceList.zip"
    if txt_zip.exists():
        combined = {(v["msb"], v["lsb"], v["pc_midi"]) for v in voices} | {
            (k["msb"], k["lsb"], k["pc_midi"]) for k in drum_kits
        }
        pat = re.compile(r"^\[p\d+,(\d+),(\d+),(\d+)\](.+)$")
        with zipfile.ZipFile(io.BytesIO(txt_zip.read_bytes())) as zf:
            lines = zf.read("Yamaha PSR-SX920.txt").decode("utf-8", errors="replace").splitlines()
        txt_tuples = []
        for line in lines:
            m = pat.match(line.strip())
            if m:
                pc_midi, msb, lsb = int(m.group(1)), int(m.group(2)), int(m.group(3))
                txt_tuples.append((msb, lsb, pc_midi))
        assert txt_tuples
        matched = sum(1 for t in txt_tuples if t in combined)
        rate = 100.0 * matched / len(txt_tuples)
        assert rate >= 99.0, f"TXT match rate dropped to {rate:.2f}%"
    else:
        pytest.skip(".cache/yamaha/Yamaha_PSR-SX920_VoiceList.zip not present")
