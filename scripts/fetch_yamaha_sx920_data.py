#!/usr/bin/env python3
"""Download, cache, parse, and cross-validate official Yamaha PSR-SX920 Data Lists.

Outputs normalized UTF-8 JSON files under ``data/yamaha_sx920/``:
- ``voices.json``: Melodic voices only (drum/SFX kits live in ``drum_kits.json``).
- ``drum_kits.json``: Drum & SFX kits with full per-key MIDI note mappings.
- ``megavoice_maps.json``: Velocity/note-split articulation maps per MegaVoice.
- ``sart_articulations.json``: S.Art2 and S.Art+ articulation definitions.
- ``effects.json``: Reverb, Chorus, Variation/Insertion blocks, params, and tables.
- ``styles_and_multipads.json``: Preset + Additional styles and Multi Pad banks.
- ``harmony_and_vh.json``: Keyboard Harmony/Arpeggio + all 6 Vocal Harmony sheets.
- ``midi_protocol.json``: Parameter Chart, MIDI messages, XG tables, SysEx, Song meta.
- ``manifest.json``: Source hashes, sheet counts, scope docs, and TXT cross-validation.

MIT License - clean-room parser for publicly published Yamaha reference data.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import sys
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.worksheet.worksheet import Worksheet

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CACHE_DIR = REPO_ROOT / ".cache" / "yamaha"
DEFAULT_OUT_DIR = REPO_ROOT / "data" / "yamaha_sx920"

SOURCES: dict[str, dict[str, str]] = {
    "main_xlsx": {
        "url": "https://data.yamaha.com/download/files/2941137",
        "cache_name": "psrsx920_sx720+_sx720_en_dl_b0.xlsx.zip",
        "inner_ext": ".xlsx",
        "description": "PSR-SX920 / SX720+ / SX720 Data List (EN, 41 sheets)",
    },
    "additional_xlsx": {
        "url": "https://data.yamaha.com/download/files/2941159",
        "cache_name": "psrsx920_sx720+_sx720_additional_dl_en_de_fr_es_b0.xlsx.zip",
        "inner_ext": ".xlsx",
        "description": "PSR-SX920 / SX720+ / SX720 Additional Data List (EN/DE/FR/ES, 4 sheets)",
    },
    "voicelist_msts_zip": {
        "url": "https://data.yamaha.com/download/files/2323863",
        "cache_name": "Yamaha_PSR-SX920_VoiceList.zip",
        "inner_ext": ".txt",
        "description": "Yamaha PSR-SX920 Voice List (MIDI Song to Style parse file)",
    },
    "voicelist_cubase_zip": {
        "url": "https://data.yamaha.com/download/files/2316459",
        "cache_name": "Yamaha_PSR-SX920.zip",
        "inner_ext": ".txt",
        "description": "Yamaha PSR-SX920 Voice List (Cubase Patch Name Script)",
    },
}

SKIP_MAIN_SHEETS = {
    "Contents": "Table of contents",
    "Voice List SX720+_SX720": "SX720+/SX720 variant sheet",
    "MegaVoice Map SX720+_SX720": "SX720+/SX720 variant sheet",
    "S.Art+Articulation SX720+_SX720": "SX720+/SX720 variant sheet",
    "Drum&SFX Kit List SX720+_SX720": "SX720+/SX720 variant sheet",
    "Style List 720+_SX720": "SX720+/SX720 variant sheet",
    "Multi Pad BankList SX720+_SX720": "SX720+/SX720 variant sheet",
    "EFXTypeListReverbBlock 720+_720": "SX720+/SX720 variant sheet",
    "EFXTypeListChorusBlock 720+_720": "SX720+/SX720 variant sheet",
    "Variation&InsertionBlk 720+_720": "SX720+/SX720 variant sheet",
    "Effect Parameter List 720+_720": "SX720+/SX720 variant sheet",
    "EffectDataAssignTable 720+_720": "SX720+/SX720 variant sheet",
    "KBD Hrmny&Arp Type SX720+_SX720": "SX720+/SX720 variant sheet",
}

FOOTER_PREFIXES = ("©", "Published ")
DRUM_TYPES = {"Drums", "Live!Drums", "SFX", "Live!SFX", "Revo!Drums", "Revo!SFX"}
# Drum&SFX Kit List cell fills (inspected directly against legend rows 149-150):
# - indexed=23 with empty value: ":Same as StandardKit"
# - theme=0, tint=-0.5 with empty value: ":No Sound"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def clean_str(val: Any) -> str | None:
    if val is None:
        return None
    s = str(val).replace("\r\n", "\n").replace("\r", "\n").strip()
    if not s:
        return None
    return s


def is_footer(val: Any) -> bool:
    s = clean_str(val)
    if not s:
        return False
    return any(s.startswith(p) for p in FOOTER_PREFIXES)


def slugify(text: str) -> str:
    s = text.lower().strip()
    s = re.sub(r"[^a-z0-9]+", "_", s)
    return s.strip("_") or "item"


def to_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return int(round(val))
    s = str(val).strip()
    if not s or s == "-":
        return None
    try:
        return int(s)
    except ValueError:
        try:
            return int(float(s))
        except ValueError:
            return None


def hex_token(val: Any) -> str | None:
    """Normalize Excel-stored hex byte literals (which openpyxl may read as int)."""
    if val is None:
        return None
    if isinstance(val, int) and not isinstance(val, bool):
        return str(val).zfill(2).upper()
    s = str(val).strip()
    if not s:
        return None
    if re.fullmatch(r"[0-9A-Fa-f]{1,2}", s) and (any(ch.isdigit() for ch in s) or s.isupper()):
        return s.upper().zfill(2)
    return s


def hex_to_int(val: Any) -> int | None:
    tok = hex_token(val)
    if tok and re.fullmatch(r"[0-9A-F]{2}", tok):
        return int(tok, 16)
    return None


def normalize_voice_type(raw_type: str | None) -> str:
    if not raw_type:
        return "Regular"
    t = raw_type.strip()
    mapping = {
        "S.Art": "S.Art!",
        "S.Art!": "S.Art!",
        "S.Art+": "S.Art+",
        "S.Art2": "S.Art2",
        "OrganFlutes": "Organ Flutes",
        "Organ Flutes": "Organ Flutes",
        "MegaVoice": "MegaVoice",
        "Live!": "Live!",
        "Cool!": "Cool!",
        "Sweet!": "Sweet!",
        "Regular": "Regular",
        "Drums": "Drums",
        "Live!Drums": "Live!Drums",
        "Revo!Drums": "Revo!Drums",
        "SFX": "SFX",
        "Live!SFX": "Live!SFX",
        "Revo!SFX": "Revo!SFX",
        "GM/XG": "GM/XG",
        "GM2": "GM2",
    }
    return mapping.get(t, t)


def is_drum_kit_entry(msb: int, voice_type: str | None, category: str | None = None) -> bool:
    if msb in (126, 127):
        return True
    if voice_type and voice_type in DRUM_TYPES:
        return True
    return False


def download_or_load(cache_dir: Path, source_key: str, force: bool = False) -> tuple[bytes, Path]:
    spec = SOURCES[source_key]
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / spec["cache_name"]
    # Support pre-existing cache files named without trailing .zip
    alt_path = cache_dir / spec["cache_name"].removesuffix(".zip")
    if not force:
        if cache_path.exists() and cache_path.stat().st_size > 0:
            return cache_path.read_bytes(), cache_path
        if alt_path.exists() and alt_path.stat().st_size > 0:
            return alt_path.read_bytes(), alt_path

    req = urllib.request.Request(
        spec["url"],
        headers={"User-Agent": "Mozilla/5.0 (compatible; PSR-SX920-Style-Studio/1.0)"},
    )
    print(f"Downloading {source_key}: {spec['url']} -> {cache_path.name}")
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()
    cache_path.write_bytes(data)
    return data, cache_path


def extract_inner_bytes(raw_bytes: bytes, inner_ext: str) -> tuple[bytes, str]:
    """Extract inner .xlsx or .txt from a Yamaha zip archive (or return raw xlsx)."""
    if not zipfile.is_zipfile(io.BytesIO(raw_bytes)):
        return raw_bytes, f"raw{inner_ext}"
    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
        names = [
            n for n in zf.namelist()
            if not n.startswith("__MACOSX/") and not Path(n).name.startswith("._")
        ]
        if inner_ext == ".xlsx" and "[Content_Types].xml" in names:
            return raw_bytes, f"direct{inner_ext}"
        matches = [n for n in names if n.lower().endswith(inner_ext)]
        if not matches:
            raise ValueError(f"No {inner_ext} file found in archive; entries={names}")
        target = matches[0]
        return zf.read(target), target


def merged_col_spans(ws: Worksheet, row_idx: int) -> dict[int, tuple[int, int]]:
    """Map start column -> (start_col, end_col) for merged ranges intersecting row_idx."""
    spans: dict[int, tuple[int, int]] = {}
    for mr in ws.merged_cells.ranges:
        if mr.min_row <= row_idx <= mr.max_row:
            spans[mr.min_col] = (mr.min_col, mr.max_col)
    return spans


def parse_range_str(text: str) -> tuple[int, int] | None:
    m = re.fullmatch(r"(\d+)\s*[-–~～]\s*(\d+)", text.strip())
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def parse_note_range_str(text: str) -> tuple[int, int] | None:
    m = re.search(r"Note\s*(\d+)\s*[-–~～]\s*(\d+)", text, flags=re.IGNORECASE)
    if not m:
        return None
    return int(m.group(1)), int(m.group(2))


def make_patch_id(prefix: str, msb: int, lsb: int, pc_display: int, name: str) -> str:
    return f"{prefix}_{msb}_{lsb}_{pc_display}_{slugify(name)}"


def bank_label_str(msb: int, lsb: int, pc_display: int) -> str:
    return f"MSB {msb:03d} / LSB {lsb:03d} / PC {pc_display:03d}"


def build_voice_or_kit_record(
    *,
    name: str,
    category: str,
    sub_category: str | None,
    voice_type_raw: str | None,
    msb: int,
    lsb: int,
    pc_display: int,
    is_additional: bool,
    source_sheet: str,
    region: str | None = None,
    is_drum: bool = False,
) -> dict[str, Any]:
    vtype = normalize_voice_type(voice_type_raw)
    prefix = "kit" if is_drum else "voice"
    rec: dict[str, Any] = {
        "id": make_patch_id(prefix, msb, lsb, pc_display, name),
        "name": name,
        "category": category,
        "sub_category": sub_category or "-",
        "voice_type": vtype,
        "voice_type_raw": voice_type_raw or vtype,
        "msb": msb,
        "lsb": lsb,
        "pc_display": pc_display,
        "pc_midi": pc_display - 1,
        "bank_label": bank_label_str(msb, lsb, pc_display),
        "is_additional": is_additional,
        "source_sheet": source_sheet,
    }
    if region:
        rec["region"] = region
    return rec


def parse_voices_and_kits(
    main_wb: openpyxl.Workbook,
    add_wb: openpyxl.Workbook,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, int]]:
    """Parse Voice List SX920 + Additional Voice List + Drum&SFX Kit List SX920."""
    voices: list[dict[str, Any]] = []
    kit_meta_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {}
    stats: dict[str, int] = {}

    # 1. Main Data List -> Voice List SX920
    ws_v = main_wb["Voice List SX920"]
    cur_cat = ""
    cur_sub = "-"
    main_voice_rows = 0
    main_kit_meta = 0
    for r in range(4, ws_v.max_row + 1):
        cat_raw = clean_str(ws_v.cell(r, 2).value)
        sub_raw = clean_str(ws_v.cell(r, 3).value)
        name = clean_str(ws_v.cell(r, 4).value)
        msb = to_int(ws_v.cell(r, 5).value)
        lsb = to_int(ws_v.cell(r, 6).value)
        pc_display = to_int(ws_v.cell(r, 7).value)
        vtype_raw = clean_str(ws_v.cell(r, 8).value)

        if is_footer(vtype_raw) or is_footer(name) or is_footer(cat_raw):
            continue
        if cat_raw:
            cur_cat = cat_raw
            cur_sub = sub_raw or "-"
        elif sub_raw:
            cur_sub = sub_raw

        if not name or msb is None or lsb is None or pc_display is None:
            continue

        if is_drum_kit_entry(msb, vtype_raw, cur_cat):
            rec = build_voice_or_kit_record(
                name=name,
                category=cur_cat or "Perc.&Drums",
                sub_category=cur_sub,
                voice_type_raw=vtype_raw,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=False,
                source_sheet="Voice List SX920",
                is_drum=True,
            )
            kit_meta_by_tuple[(msb, lsb, pc_display)] = rec
            main_kit_meta += 1
        else:
            rec = build_voice_or_kit_record(
                name=name,
                category=cur_cat,
                sub_category=cur_sub,
                voice_type_raw=vtype_raw,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=False,
                source_sheet="Voice List SX920",
                is_drum=False,
            )
            voices.append(rec)
            main_voice_rows += 1

    stats["Voice List SX920"] = main_voice_rows + main_kit_meta
    stats["Voice List SX920 (melodic)"] = main_voice_rows
    stats["Voice List SX920 (drum_kits_meta)"] = main_kit_meta

    # 2. Additional Data List -> Voice List
    ws_av = add_wb["Voice List"]
    cur_region = ""
    add_melodic = 0
    add_kits = 0
    for r in range(4, ws_av.max_row + 1):
        reg_raw = clean_str(ws_av.cell(r, 2).value)
        name = clean_str(ws_av.cell(r, 3).value)
        msb = to_int(ws_av.cell(r, 4).value)
        lsb = to_int(ws_av.cell(r, 5).value)
        pc_display = to_int(ws_av.cell(r, 6).value)
        vtype_raw = clean_str(ws_av.cell(r, 7).value)

        if is_footer(vtype_raw) or is_footer(name) or is_footer(reg_raw):
            continue
        if reg_raw:
            cur_region = reg_raw
        if not name or msb is None or lsb is None or pc_display is None:
            continue

        if is_drum_kit_entry(msb, vtype_raw):
            rec = build_voice_or_kit_record(
                name=name,
                category=f"Additional / {cur_region}" if cur_region else "Additional",
                sub_category=cur_region or "-",
                voice_type_raw=vtype_raw,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=True,
                source_sheet="Additional Data List: Voice List",
                region=cur_region,
                is_drum=True,
            )
            kit_meta_by_tuple[(msb, lsb, pc_display)] = rec
            add_kits += 1
        else:
            rec = build_voice_or_kit_record(
                name=name,
                category=f"Additional / {cur_region}" if cur_region else "Additional",
                sub_category=cur_region or "-",
                voice_type_raw=vtype_raw,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=True,
                source_sheet="Additional Data List: Voice List",
                region=cur_region,
                is_drum=False,
            )
            voices.append(rec)
            add_melodic += 1

    stats["Additional Data List: Voice List"] = add_melodic + add_kits
    stats["Additional Data List: Voice List (melodic)"] = add_melodic
    stats["Additional Data List: Voice List (drum_kits)"] = add_kits

    # 3. Main Data List -> Drum&SFX Kit List SX920 (all 63 mapped kits)
    ws_d = main_wb["Drum&SFX Kit List SX920"]
    note_meta: list[tuple[int, int, str, str]] = []
    for r in range(8, 136):
        midi_note = to_int(ws_d.cell(r, 2).value)
        midi_name = clean_str(ws_d.cell(r, 3).value)
        kbd_name = clean_str(ws_d.cell(r, 4).value)
        if midi_note is not None and 0 <= midi_note <= 127:
            note_meta.append((r, midi_note, midi_name or f"N{midi_note}", kbd_name or ""))

    def cell_fill_kind(cell: openpyxl.cell.cell.Cell) -> str:
        """Classify empty drum cell background using sheet legend rows 149-150."""
        fill = cell.fill
        if not fill or not fill.fill_type:
            return "none"
        fc = fill.fgColor
        if fc.type == "indexed" and fc.indexed == 23:
            return "same_as_standard"
        if fc.type == "theme" and fc.theme == 0 and round(fc.tint or 0.0, 2) == -0.5:
            return "no_sound"
        if fc.type == "theme" and fc.theme == 0 and round(fc.tint or 0.0, 2) == -0.25:
            return "same_as_standard"
        return "other"

    drum_kits: list[dict[str, Any]] = []
    seen_kit_tuples: set[tuple[int, int, int]] = set()
    standard_kit_notes: dict[str, dict[str, Any]] = {}
    sheet_kit_count = 0

    for c in range(5, ws_d.max_column + 1, 4):
        kit_name = clean_str(ws_d.cell(4, c).value)
        msb_lsb_pc = clean_str(ws_d.cell(5, c).value)
        if not kit_name or not msb_lsb_pc:
            continue
        m = re.fullmatch(r"(\d+)\s*-\s*(\d+)\s*-\s*(\d+)", msb_lsb_pc)
        if not m:
            continue
        msb, lsb, pc_display = int(m.group(1)), int(m.group(2)), int(m.group(3))
        seen_kit_tuples.add((msb, lsb, pc_display))
        sheet_kit_count += 1

        meta = kit_meta_by_tuple.get((msb, lsb, pc_display))
        notes: dict[str, dict[str, Any]] = {}
        explicit_count = 0
        inherited_count = 0
        for r, midi_note, midi_name, kbd_name in note_meta:
            name_cell = ws_d.cell(r, c)
            sound_name = clean_str(name_cell.value)
            alt_raw = clean_str(ws_d.cell(r, c + 1).value)
            note_off_raw = clean_str(ws_d.cell(r, c + 2).value)
            revo_raw = clean_str(ws_d.cell(r, c + 3).value)
            key = str(midi_note)

            if sound_name is not None:
                alt_group: int | str | None = to_int(alt_raw) if (alt_raw and alt_raw.isdigit()) else alt_raw
                entry = {
                    "midi_note": midi_note,
                    "note_name": midi_name,
                    "keyboard_note": kbd_name,
                    "sound_name": sound_name,
                    "alternate_group": alt_group,
                    "note_off": bool(note_off_raw and "●" in note_off_raw),
                    "revo": bool(revo_raw and "●" in revo_raw),
                    "inherited_from_standard_kit": False,
                }
                notes[key] = entry
                explicit_count += 1
            else:
                kind = cell_fill_kind(name_cell)
                if kind == "same_as_standard" and key in standard_kit_notes:
                    base = standard_kit_notes[key]
                    alt_group = (
                        to_int(alt_raw) if (alt_raw and alt_raw.isdigit())
                        else (alt_raw if alt_raw else base["alternate_group"])
                    )
                    entry = {
                        "midi_note": midi_note,
                        "note_name": midi_name,
                        "keyboard_note": kbd_name,
                        "sound_name": base["sound_name"],
                        "alternate_group": alt_group,
                        "note_off": bool(note_off_raw and "●" in note_off_raw) or base["note_off"],
                        "revo": bool(revo_raw and "●" in revo_raw) or base["revo"],
                        "inherited_from_standard_kit": True,
                    }
                    notes[key] = entry
                    inherited_count += 1

        if (msb, lsb, pc_display) == (127, 0, 1):
            standard_kit_notes = {k: dict(v) for k, v in notes.items()}

        kit_rec = build_voice_or_kit_record(
            name=meta["name"] if meta else kit_name,
            category=meta["category"] if meta else "Perc.&Drums",
            sub_category=meta["sub_category"] if meta else "DrumKit",
            voice_type_raw=meta["voice_type_raw"] if meta else ("SFX" if msb == 126 else "Drums"),
            msb=msb,
            lsb=lsb,
            pc_display=pc_display,
            is_additional=meta["is_additional"] if meta else False,
            source_sheet="Drum&SFX Kit List SX920",
            is_drum=True,
        )
        kit_rec["kit_list_name"] = kit_name
        kit_rec["notes_available"] = True
        kit_rec["explicit_note_count"] = explicit_count
        kit_rec["inherited_note_count"] = inherited_count
        kit_rec["notes"] = notes
        drum_kits.append(kit_rec)

    # Add kits listed in Voice List / Additional Voice List without key-map columns
    for tup, meta in sorted(kit_meta_by_tuple.items()):
        if tup not in seen_kit_tuples:
            kit_rec = dict(meta)
            kit_rec["kit_list_name"] = meta["name"]
            kit_rec["notes_available"] = False
            kit_rec["explicit_note_count"] = 0
            kit_rec["inherited_note_count"] = 0
            kit_rec["notes"] = {}
            drum_kits.append(kit_rec)

    stats["Drum&SFX Kit List SX920"] = sheet_kit_count
    stats["drum_kits_total_with_additional"] = len(drum_kits)
    return voices, drum_kits, stats


def parse_megavoice_maps(main_wb: openpyxl.Workbook) -> tuple[list[dict[str, Any]], int]:
    ws = main_wb["MegaVoice Map SX920"]
    maps: list[dict[str, Any]] = []

    def read_vel_label_pair(vel_row: int, lbl_row: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Pair merged velocity-range spans (cols 6..35) with labels below."""
        vel_spans = merged_col_spans(ws, vel_row)
        lbl_spans = merged_col_spans(ws, lbl_row)

        # Build column -> label lookup from lbl_row
        col_label: dict[int, str] = {}
        for col in range(6, ws.max_column + 1):
            v = clean_str(ws.cell(lbl_row, col).value)
            if v is not None:
                c0, c1 = lbl_spans.get(col, (col, col))
                for cc in range(c0, c1 + 1):
                    col_label[cc] = v

        vel_layers: list[dict[str, Any]] = []
        high_sfx: list[dict[str, Any]] = []
        visited_starts: set[int] = set()
        for col in range(6, ws.max_column + 1):
            if col in visited_starts:
                continue
            v = clean_str(ws.cell(vel_row, col).value)
            if v is None:
                continue
            c0, c1 = vel_spans.get(col, (col, col))
            visited_starts.add(c0)
            rng = parse_range_str(v)
            if not rng:
                continue
            # Grab label overlapping [c0, c1]
            lbl = None
            for cc in range(c0, c1 + 1):
                if cc in col_label:
                    lbl = col_label[cc]
                    break
            entry = {
                "vel_min": rng[0],
                "vel_max": rng[1],
                "articulation": lbl or "",
            }
            if c0 >= 34:
                entry["note_range_label"] = "C8 and higher"
                entry["note_min"] = 108
                entry["note_max"] = 127
                high_sfx.append(entry)
            elif c0 >= 31:
                entry["note_range_label"] = "C6 and higher"
                entry["note_min"] = 84
                entry["note_max"] = 107
                high_sfx.append(entry)
            else:
                vel_layers.append(entry)
        return vel_layers, high_sfx

    r = 3
    while r <= ws.max_row:
        msb = to_int(ws.cell(r, 2).value)
        lsb = to_int(ws.cell(r, 3).value)
        pc_display = to_int(ws.cell(r, 4).value)
        name = clean_str(ws.cell(r, 5).value)
        if msb is None or lsb is None or pc_display is None or not name:
            r += 1
            continue

        # Collect rows belonging to this MegaVoice until the next MSB/LSB/PC header or footer
        end_r = r + 1
        while end_r <= ws.max_row:
            if to_int(ws.cell(end_r, 2).value) is not None:
                break
            e_val = clean_str(ws.cell(end_r, 5).value)
            if is_footer(e_val) or is_footer(ws.cell(end_r, 35).value):
                break
            if all(ws.cell(end_r, c).value is None for c in range(2, ws.max_column + 1)):
                end_r += 1
                continue
            end_r += 1

        block_rows = [
            rr for rr in range(r, end_r)
            if any(ws.cell(rr, c).value is not None for c in range(5, ws.max_column + 1))
            and not is_footer(ws.cell(rr, 35).value)
        ]

        # Determine if this is a multi-element / note-split voice (e.g. 12StringGuitar, UkleleThumbDown)
        sub_labels = [clean_str(ws.cell(rr, 5).value) for rr in block_rows[1:]]
        has_elements = any(sl and (sl.startswith("Element") or sl.startswith("Note")) for sl in sub_labels)

        all_high_sfx: list[dict[str, Any]] = []
        elements_or_splits: list[dict[str, Any]] = []
        flat_layers: list[dict[str, Any]] = []

        if not has_elements and len(block_rows) >= 2:
            v_layers, h_sfx = read_vel_label_pair(block_rows[0], block_rows[1])
            flat_layers = v_layers
            all_high_sfx = h_sfx
        else:
            # Handle 4-row paired blocks: (r0 vel + r1 elem1_lbl, r2 elem2_vel + r3 elem2_lbl)
            # or 3-row twin guitar blocks: (r0 vel + r1 elem1_lbl, r2 elem2_lbl)
            idx = 0
            while idx < len(block_rows):
                if idx + 1 < len(block_rows):
                    vr = block_rows[idx]
                    lr = block_rows[idx + 1]
                    # Check if lr has velocity ranges itself
                    lr_has_vel = any(
                        parse_range_str(clean_str(ws.cell(lr, c).value) or "") is not None
                        for c in range(6, 31)
                    )
                    if not lr_has_vel:
                        v_layers, h_sfx = read_vel_label_pair(vr, lr)
                        elem_label = clean_str(ws.cell(lr, 5).value) or clean_str(ws.cell(vr, 5).value) or ""
                        note_rng = parse_note_range_str(elem_label) or parse_note_range_str(
                            clean_str(ws.cell(vr, 5).value) or ""
                        )
                        split_rec: dict[str, Any] = {
                            "label": elem_label if elem_label != name else "default",
                            "note_min": note_rng[0] if note_rng else 0,
                            "note_max": note_rng[1] if note_rng else 83,
                            "velocity_layers": v_layers,
                        }
                        elements_or_splits.append(split_rec)
                        all_high_sfx.extend(h_sfx)
                        for lay in v_layers:
                            flat_layers.append({
                                **lay,
                                "element": split_rec["label"],
                                "note_min": split_rec["note_min"],
                                "note_max": split_rec["note_max"],
                            })
                        idx += 2
                        continue
                # Fallback single row: copy high SFX if any
                vr = block_rows[idx]
                elem_label = clean_str(ws.cell(vr, 5).value) or ""
                _, h_sfx = read_vel_label_pair(vr, vr)
                if h_sfx:
                    all_high_sfx.extend(h_sfx)
                idx += 1

        # Also catch any C6/C8 SFX labels placed on element2 row (e.g. row 11 of 12StringGuitar)
        seen_sfx: set[tuple[int, int, int, int, str]] = set()
        dedup_sfx: list[dict[str, Any]] = []
        for sfx in all_high_sfx:
            if not sfx["articulation"]:
                # Search block_rows for a non-range label at matching col
                target_col = 34 if sfx["note_min"] >= 108 else 31
                for rr in block_rows:
                    cand = clean_str(ws.cell(rr, target_col).value)
                    if cand and not parse_range_str(cand) and not is_footer(cand):
                        sfx["articulation"] = cand
                        break
            k = (sfx["note_min"], sfx["note_max"], sfx["vel_min"], sfx["vel_max"], sfx["articulation"])
            if k not in seen_sfx:
                seen_sfx.add(k)
                dedup_sfx.append(sfx)

        # Compute recommended safe velocity ceiling for non-guitar-mode style parts
        safe_max = 127
        for lay in flat_layers:
            art_low = lay["articulation"].lower()
            if any(bad in art_low for bad in ("dead", "mute", "slide", "harmonic", "slap", "hammer", "fall", "doit", "shake", "gliss", "ghost", "breath", "noise", "growl", "hit", "fx")):
                safe_max = min(safe_max, max(1, lay["vel_min"] - 1))

        maps.append({
            "id": make_patch_id("megavoice", msb, lsb, pc_display, name),
            "name": name,
            "msb": msb,
            "lsb": lsb,
            "pc_display": pc_display,
            "pc_midi": pc_display - 1,
            "bank_label": bank_label_str(msb, lsb, pc_display),
            "safe_max_note_below_c6": 83,
            "safe_open_velocity_max": safe_max,
            "velocity_layers": flat_layers,
            "elements_or_splits": elements_or_splits,
            "high_note_sfx": dedup_sfx,
            "source_sheet": "MegaVoice Map SX920",
        })
        r = end_r

    return maps, len(maps)


def parse_sart_articulations(main_wb: openpyxl.Workbook) -> tuple[dict[str, Any], int]:
    ws = main_wb["S.Art2 Art+ Articulation SX920"]
    s_art2: list[dict[str, Any]] = []
    s_art_plus: list[dict[str, Any]] = []
    mode: str | None = None

    for r in range(1, ws.max_row + 1):
        b = clean_str(ws.cell(r, 2).value)
        if b == "S.Art2 Voice Articulation List":
            mode = "s_art2"
            continue
        if b == "S.Art+ Voice Articulation List":
            mode = "s_art_plus"
            continue
        if not mode or not b or b == "Category" or is_footer(b):
            continue
        msb = to_int(ws.cell(r, 4).value)
        lsb = to_int(ws.cell(r, 5).value)
        pc_display = to_int(ws.cell(r, 6).value)
        name = clean_str(ws.cell(r, 3).value)
        if msb is None or lsb is None or pc_display is None or not name:
            continue

        common = {
            "id": make_patch_id("sart2" if mode == "s_art2" else "sartplus", msb, lsb, pc_display, name),
            "category": b,
            "name": name,
            "voice_type": "S.Art2" if mode == "s_art2" else "S.Art+",
            "msb": msb,
            "lsb": lsb,
            "pc_display": pc_display,
            "pc_midi": pc_display - 1,
            "bank_label": bank_label_str(msb, lsb, pc_display),
            "key_on": {
                "art1": clean_str(ws.cell(r, 10).value),
                "art2": clean_str(ws.cell(r, 11).value),
                "art3": clean_str(ws.cell(r, 12).value),
            },
            "key_off": {
                "art1": clean_str(ws.cell(r, 13).value),
                "art2": clean_str(ws.cell(r, 14).value),
                "art3": clean_str(ws.cell(r, 15).value),
            },
            "hi_velocity": clean_str(ws.cell(r, 16).value),
            "source_sheet": "S.Art2 Art+ Articulation SX920",
        }
        if mode == "s_art2":
            common["auto_articulation"] = {
                "i_bend": clean_str(ws.cell(r, 7).value),
                "i_joint": clean_str(ws.cell(r, 8).value),
                "i_tail": clean_str(ws.cell(r, 9).value),
            }
            s_art2.append(common)
        else:
            common["articulation"] = {
                "legato": clean_str(ws.cell(r, 7).value),
                "wave_cycle": clean_str(ws.cell(r, 8).value),
                "evc_js_plus": clean_str(ws.cell(r, 9).value),
            }
            s_art_plus.append(common)

    total = len(s_art2) + len(s_art_plus)
    return {"s_art2": s_art2, "s_art_plus": s_art_plus}, total


def _parse_efx_type_sheet(ws: Worksheet, block_name: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    cur_cat = ""
    for r in range(5, ws.max_row + 1):
        cat = clean_str(ws.cell(r, 2).value)
        name = clean_str(ws.cell(r, 3).value)
        desc = clean_str(ws.cell(r, 4).value)
        msb = to_int(ws.cell(r, 5).value)
        lsb = to_int(ws.cell(r, 6).value)
        param_list = clean_str(ws.cell(r, 7).value)
        if is_footer(cat) or is_footer(name) or is_footer(param_list):
            continue
        if cat:
            cur_cat = cat
        if not name or msb is None or lsb is None:
            continue
        items.append({
            "block": block_name,
            "category": cur_cat,
            "name": name,
            "description": desc or "",
            "msb": msb,
            "lsb": lsb,
            "parameter_list": param_list or "",
            "source_sheet": ws.title,
        })
    return items


def parse_effects(main_wb: openpyxl.Workbook) -> tuple[dict[str, Any], dict[str, int]]:
    reverb = _parse_efx_type_sheet(main_wb["EFX Type List Reverb Block 920"], "Reverb")
    chorus = _parse_efx_type_sheet(main_wb["EFX Type List Chorus Block 920"], "Chorus")
    var_ins = _parse_efx_type_sheet(main_wb["Variation&Insertion Block 920"], "Variation/Insertion")

    # Effect Parameter List SX920
    ws_ep = main_wb["Effect Parameter List SX920"]
    param_groups: list[dict[str, Any]] = []
    cur_section = ""
    cur_group: dict[str, Any] | None = None
    in_table = False
    for r in range(8, ws_ep.max_row + 1):
        b = clean_str(ws_ep.cell(r, 2).value)
        c = clean_str(ws_ep.cell(r, 3).value)
        d = clean_str(ws_ep.cell(r, 4).value)
        e = ws_ep.cell(r, 5).value
        f = ws_ep.cell(r, 6).value
        g = clean_str(ws_ep.cell(r, 7).value)
        h = clean_str(ws_ep.cell(r, 8).value)
        if is_footer(b) or is_footer(h):
            continue
        if b is None and c is None:
            in_table = False
            continue
        if b == "Block :":
            if cur_group is not None:
                cur_group["blocks"] = c or ""
            in_table = False
            continue
        if b == "No." and c == "Parameter":
            in_table = True
            continue
        if not in_table and b is not None and c is None:
            # Either section title (merged B:H) or parameter group name
            if ws_ep.cell(r, 2).font and ws_ep.cell(r, 2).font.bold and r < ws_ep.max_row and clean_str(ws_ep.cell(r + 1, 2).value) != "Block :":
                cur_section = b
            else:
                cur_group = {
                    "section": cur_section,
                    "name": b,
                    "blocks": "",
                    "parameters": [],
                }
                param_groups.append(cur_group)
            continue
        if in_table and cur_group is not None:
            no = to_int(b)
            if no is not None and c is not None:
                cur_group["parameters"].append({
                    "no": no,
                    "parameter": c,
                    "display": d or "",
                    "min": clean_str(e) if isinstance(e, str) else e,
                    "max": clean_str(f) if isinstance(f, str) else f,
                    "table": g,
                    "ac_control": bool(h and "●" in h),
                })

    # Effect Data Assign Table SX920 (42 tables laid out horizontally)
    ws_ed = main_wb["Effect Data Assign Table SX920"]
    table_starts: list[tuple[int, str, str]] = []
    for c in range(1, ws_ed.max_column + 1):
        tname = clean_str(ws_ed.cell(3, c).value)
        if tname and tname.startswith("Table#"):
            title = clean_str(ws_ed.cell(4, c).value) or ""
            table_starts.append((c, tname, title))

    data_tables: dict[str, dict[str, Any]] = {}
    for i, (start_c, tname, title) in enumerate(table_starts):
        end_c = table_starts[i + 1][0] - 1 if i + 1 < len(table_starts) else ws_ed.max_column
        # Find pairs of (Data, Value) columns in row 5
        pairs: list[tuple[int, int]] = []
        for cc in range(start_c, end_c + 1):
            hdr = clean_str(ws_ed.cell(5, cc).value)
            if hdr == "Data":
                # Next column should be Value
                if cc + 1 <= end_c and clean_str(ws_ed.cell(5, cc + 1).value) == "Value":
                    pairs.append((cc, cc + 1))
        entries: list[dict[str, Any]] = []
        for dc, vc in pairs:
            for r in range(6, ws_ed.max_row + 1):
                dv = clean_str(ws_ed.cell(r, dc).value)
                vv = clean_str(ws_ed.cell(r, vc).value)
                if dv is None and vv is None:
                    continue
                if is_footer(dv) or is_footer(vv):
                    continue
                if dv is not None:
                    entries.append({"data": to_int(dv) if dv.isdigit() else dv, "value": vv or ""})
        data_tables[tname] = {"title": title, "entries": entries}

    stats = {
        "EFX Type List Reverb Block 920": len(reverb),
        "EFX Type List Chorus Block 920": len(chorus),
        "Variation&Insertion Block 920": len(var_ins),
        "Effect Parameter List SX920": sum(len(g["parameters"]) for g in param_groups),
        "Effect Data Assign Table SX920": len(data_tables),
    }
    return {
        "reverb_block": reverb,
        "chorus_block": chorus,
        "variation_insertion_block": var_ins,
        "parameter_groups": param_groups,
        "data_assign_tables": data_tables,
    }, stats


def _parse_multicol_cat_name(
    ws: Worksheet,
    header_row: int,
    *,
    is_additional: bool,
    cat_key: str = "category",
    name_key: str = "name",
) -> list[dict[str, Any]]:
    """Parse side-by-side (Category/Region, Name) column pairs."""
    pairs: list[tuple[int, int]] = []
    for c in range(1, ws.max_column + 1):
        h = clean_str(ws.cell(header_row, c).value)
        if h in ("Category", "Region"):
            nxt = clean_str(ws.cell(header_row, c + 1).value)
            if nxt in ("Style Name", "Bank Name", "Name"):
                pairs.append((c, c + 1))

    items: list[dict[str, Any]] = []
    for cc, nc in pairs:
        cur_cat = ""
        for r in range(header_row + 1, ws.max_row + 1):
            cat_val = clean_str(ws.cell(r, cc).value)
            name_val = clean_str(ws.cell(r, nc).value)
            if is_footer(cat_val) or is_footer(name_val):
                continue
            if cat_val:
                cur_cat = cat_val
            if name_val:
                rec: dict[str, Any] = {
                    cat_key: cur_cat,
                    name_key: name_val,
                    "is_additional": is_additional,
                    "source_sheet": (
                        f"Additional Data List: {ws.title}" if is_additional else ws.title
                    ),
                }
                if is_additional:
                    rec["region"] = cur_cat
                items.append(rec)
    return items


def parse_styles_and_multipads(
    main_wb: openpyxl.Workbook,
    add_wb: openpyxl.Workbook,
) -> tuple[dict[str, Any], dict[str, int]]:
    styles_main = _parse_multicol_cat_name(main_wb["Style List 920"], 3, is_additional=False)
    styles_add = _parse_multicol_cat_name(add_wb["Style List"], 3, is_additional=True)
    pads_main = _parse_multicol_cat_name(main_wb["Multi Pad Bank List SX920"], 3, is_additional=False)
    pads_add = _parse_multicol_cat_name(add_wb["Multi Pad Bank List"], 3, is_additional=True)

    stats = {
        "Style List 920": len(styles_main),
        "Additional Data List: Style List": len(styles_add),
        "Multi Pad Bank List SX920": len(pads_main),
        "Additional Data List: Multi Pad Bank List": len(pads_add),
    }
    return {
        "styles": styles_main + styles_add,
        "multipad_banks": pads_main + pads_add,
    }, stats


def parse_harmony_and_vh(main_wb: openpyxl.Workbook) -> tuple[dict[str, Any], dict[str, int]]:
    kbd = _parse_multicol_cat_name(main_wb["KBD Harmony&Arpeggio Type SX920"], 3, is_additional=False)

    # VH (Vocal Harmony Type) SX920
    ws_vht = main_wb["VH (Vocal Harmony Type) SX920"]
    vh_types: list[dict[str, Any]] = []
    cur_cat = ""
    for r in range(5, ws_vht.max_row + 1):
        cat = clean_str(ws_vht.cell(r, 2).value)
        name = clean_str(ws_vht.cell(r, 3).value)
        if is_footer(cat) or is_footer(name) or is_footer(ws_vht.cell(r, 8).value):
            continue
        if cat:
            cur_cat = cat
        if not name:
            continue
        msb = to_int(ws_vht.cell(r, 5).value)
        lsb = to_int(ws_vht.cell(r, 6).value)
        vh_types.append({
            "category": cur_cat,
            "name": name,
            "description": clean_str(ws_vht.cell(r, 4).value) or "",
            "msb": msb,
            "lsb": lsb,
            "default_vh_on": clean_str(ws_vht.cell(r, 7).value),
            "default_ve_on": clean_str(ws_vht.cell(r, 8).value),
            "source_sheet": ws_vht.title,
        })

    # VH (Chordal Type) SX920
    ws_ch = main_wb["VH (Chordal Type) SX920"]
    vh_chordal: list[dict[str, Any]] = []
    for r in range(5, ws_ch.max_row + 1):
        name = clean_str(ws_ch.cell(r, 2).value)
        if not name or is_footer(name) or is_footer(ws_ch.cell(r, 7).value):
            continue
        vh_chordal.append({
            "name": name,
            "description": clean_str(ws_ch.cell(r, 3).value) or "",
            "display": clean_str(ws_ch.cell(r, 4).value),
            "source_sheet": ws_ch.title,
        })

    # VH (Vocal Effect) SX920
    ws_ve = main_wb["VH (Vocal Effect) SX920"]
    vh_effects: list[dict[str, Any]] = []
    for r in range(5, ws_ve.max_row + 1):
        name = clean_str(ws_ve.cell(r, 2).value)
        if not name or is_footer(name) or is_footer(ws_ve.cell(r, 5).value):
            continue
        vh_effects.append({
            "name": name,
            "description": clean_str(ws_ve.cell(r, 3).value) or "",
            "msb": to_int(ws_ve.cell(r, 4).value),
            "lsb": to_int(ws_ve.cell(r, 5).value),
            "source_sheet": ws_ve.title,
        })

    # VH (Parameters) SX920
    ws_vp = main_wb["VH (Parameters) SX920"]
    vh_params: list[dict[str, Any]] = []
    cur_section = ""
    cur_param = ""
    for r in range(3, ws_vp.max_row + 1):
        b = clean_str(ws_vp.cell(r, 2).value)
        c = clean_str(ws_vp.cell(r, 3).value)
        d = clean_str(ws_vp.cell(r, 4).value)
        if is_footer(b) or is_footer(d):
            continue
        if b is not None and c is None and d is None:
            if not b.startswith("*"):
                cur_section = b
            continue
        if b == "Parameter" and c == "Value":
            continue
        if b and not b.startswith("*"):
            cur_param = b
        if c is not None or d is not None:
            vh_params.append({
                "section": cur_section,
                "parameter": cur_param,
                "value": c,
                "description": d or "",
                "source_sheet": ws_vp.title,
            })

    # VH (Carrier) SX920
    ws_cr = main_wb["VH (Carrier) SX920"]
    vh_carriers: list[str] = []
    for r in range(5, ws_cr.max_row + 1):
        v = clean_str(ws_cr.cell(r, 3).value)
        if v and not is_footer(v):
            vh_carriers.append(v)

    # VH VocalEffect Param SX920
    ws_vep = main_wb["VH VocalEffect Param SX920"]
    ve_param_groups: list[dict[str, Any]] = []
    cur_ve_group: dict[str, Any] | None = None
    in_ve_tbl = False
    for r in range(6, ws_vep.max_row + 1):
        b = clean_str(ws_vep.cell(r, 2).value)
        c = clean_str(ws_vep.cell(r, 3).value)
        d = clean_str(ws_vep.cell(r, 4).value)
        e = ws_vep.cell(r, 5).value
        f = ws_vep.cell(r, 6).value
        g = clean_str(ws_vep.cell(r, 7).value)
        if is_footer(b) or is_footer(g):
            continue
        if b is None and c is None:
            in_ve_tbl = False
            continue
        if b == "No." and c == "Parameter":
            in_ve_tbl = True
            continue
        if not in_ve_tbl and b and c is None:
            cur_ve_group = {"name": b, "parameters": []}
            ve_param_groups.append(cur_ve_group)
            continue
        if in_ve_tbl and cur_ve_group is not None:
            no = to_int(b)
            if no is not None and c is not None:
                cur_ve_group["parameters"].append({
                    "no": no,
                    "parameter": c,
                    "display": d or "",
                    "min": clean_str(e) if isinstance(e, str) else e,
                    "max": clean_str(f) if isinstance(f, str) else f,
                    "table": g,
                })

    stats = {
        "KBD Harmony&Arpeggio Type SX920": len(kbd),
        "VH (Vocal Harmony Type) SX920": len(vh_types),
        "VH (Chordal Type) SX920": len(vh_chordal),
        "VH (Vocal Effect) SX920": len(vh_effects),
        "VH (Parameters) SX920": len(vh_params),
        "VH (Carrier) SX920": len(vh_carriers),
        "VH VocalEffect Param SX920": sum(len(g["parameters"]) for g in ve_param_groups),
    }
    return {
        "kbd_harmony_and_arpeggio": kbd,
        "vh_vocal_harmony_types": vh_types,
        "vh_chordal_types": vh_chordal,
        "vh_vocal_effects": vh_effects,
        "vh_parameters": vh_params,
        "vh_carriers": vh_carriers,
        "vh_vocal_effect_param_groups": ve_param_groups,
    }, stats


def _clean_row_values(ws: Worksheet, row_idx: int, min_col: int = 1, max_col: int | None = None) -> list[Any]:
    end_col = max_col or ws.max_column
    vals = []
    for c in range(min_col, end_col + 1):
        v = ws.cell(row_idx, c).value
        if isinstance(v, str):
            v = v.replace("\r\n", "\n").replace("\r", "\n").strip() or None
        vals.append(v)
    while vals and vals[-1] is None:
        vals.pop()
    return vals


def parse_midi_protocol(main_wb: openpyxl.Workbook) -> tuple[dict[str, Any], dict[str, int]]:
    # 1. Parameter Chart
    ws_pc = main_wb["Parameter Chart"]
    pc_col_names = {
        2: "sx920", 3: "sx720_plus", 4: "sx720",
        7: "backup_restore", 8: "setup_system", 9: "setup_midi",
        10: "setup_user_effect", 11: "setup_registration", 12: "setup_favorite",
        13: "setup_live_control", 14: "wireless_lan", 15: "scale_tune_memory",
        16: "midi_setting", 17: "reg_file", 18: "reg_memory_group",
        19: "parameter_lock_group", 20: "voice_file", 21: "voice_set_filter_group",
        22: "song_file", 23: "song_setup_group", 24: "style_file",
        25: "one_touch_setting", 26: "multipad", 27: "note",
    }
    param_chart: list[dict[str, Any]] = []
    cur_group = ""
    for r in range(5, ws_pc.max_row + 1):
        e = clean_str(ws_pc.cell(r, 5).value)
        f = clean_str(ws_pc.cell(r, 6).value)
        b = clean_str(ws_pc.cell(r, 2).value)
        if is_footer(b) or is_footer(e) or is_footer(ws_pc.cell(r, 27).value):
            continue
        if e and f is None and b is None:
            cur_group = e
            continue
        if f:
            rec: dict[str, Any] = {"group": cur_group, "parameter": f}
            for col, key in pc_col_names.items():
                val = clean_str(ws_pc.cell(r, col).value)
                if val is not None:
                    rec[key] = val
            param_chart.append(rec)

    # 2. MIDI Data Format BackgroundInfo
    ws_bg = main_wb["MIDI Data Format BackgroundInfo"]
    bg_notes: list[str] = []
    conv_table: list[dict[str, Any]] = []
    for r in range(4, ws_bg.max_row + 1):
        txt = clean_str(ws_bg.cell(r, 3).value)
        if txt and not is_footer(txt):
            bg_notes.append(txt)
        for base_c in (4, 8, 12, 16):
            dec_v = to_int(ws_bg.cell(r, base_c).value)
            hex_v = hex_token(ws_bg.cell(r, base_c + 1).value)
            bin_v = clean_str(ws_bg.cell(r, base_c + 2).value)
            if dec_v is not None and hex_v and bin_v:
                conv_table.append({"decimal": dec_v, "hex": hex_v, "binary": bin_v})
    conv_table.sort(key=lambda x: x["decimal"])

    # 3. MIDI Channel Message (1)
    ws_m1 = main_wb["MIDI Channel Message (1)"]
    rx_cols = {9: "song", 10: "right1_3_left", 11: "keyboard", 12: "style", 13: "extra"}
    tx_cols = {14: "right1_3_left", 15: "mpad", 16: "style", 17: "song", 18: "upper_lower"}
    song_cols = {19: "play", 20: "rew", 21: "rec"}
    channel_messages: list[dict[str, Any]] = []
    m1_notes: list[str] = []
    cur_event = ""
    cur_status = ""
    for r in range(6, ws_m1.max_row + 1):
        ev = clean_str(ws_m1.cell(r, 3).value)
        st = clean_str(ws_m1.cell(r, 4).value)
        if ev and (ev.startswith("*") or ev.startswith("●")):
            m1_notes.append(ev)
            continue
        if is_footer(ev) or is_footer(ws_m1.cell(r, 23).value):
            continue
        if ev:
            cur_event = ev
        if st:
            cur_status = st
        d1_raw = ws_m1.cell(r, 5).value
        d1_hex = hex_token(d1_raw)
        d1_param = clean_str(ws_m1.cell(r, 6).value)
        d2_data = clean_str(ws_m1.cell(r, 7).value)
        d2_param = clean_str(ws_m1.cell(r, 8).value)
        if not any((ev, st, d1_hex, d1_param)):
            continue
        cc_dec = hex_to_int(d1_raw) if cur_event in ("Control Change", "Mode Message") else None
        msg: dict[str, Any] = {
            "event": cur_event,
            "status_hex": cur_status,
            "data1_hex": d1_hex,
            "data1_parameter": d1_param,
            "data2_hex": d2_data,
            "data2_parameter": d2_param,
            "rx": {k: clean_str(ws_m1.cell(r, c).value) for c, k in rx_cols.items()},
            "tx": {k: clean_str(ws_m1.cell(r, c).value) for c, k in tx_cols.items()},
            "song_ops": {k: clean_str(ws_m1.cell(r, c).value) for c, k in song_cols.items()},
            "voice": clean_str(ws_m1.cell(r, 22).value),
            "mic": clean_str(ws_m1.cell(r, 23).value),
        }
        if cc_dec is not None:
            msg["cc"] = cc_dec
        channel_messages.append(msg)

    # 4. MIDI Channel Message (2) — NRPN / RPN
    ws_m2 = main_wb["MIDI Channel Message (2)"]
    nrpn_rpn: list[dict[str, Any]] = []
    cur_section = ""
    for r in range(7, ws_m2.max_row + 1):
        c3 = clean_str(ws_m2.cell(r, 3).value)
        c4 = ws_m2.cell(r, 4).value
        c7 = clean_str(ws_m2.cell(r, 7).value)
        if is_footer(c3) or is_footer(ws_m2.cell(r, 23).value):
            continue
        if c3 and c4 is None and c7 is None:
            cur_section = c3
            continue
        if not c3 or not c7:
            continue
        nrpn_rpn.append({
            "section": cur_section,
            "msb_hex": hex_token(ws_m2.cell(r, 3).value),
            "lsb_hex": hex_token(c4),
            "data_entry_msb": clean_str(ws_m2.cell(r, 5).value),
            "data_entry_lsb": clean_str(ws_m2.cell(r, 6).value),
            "parameter": c7,
            "data_range": clean_str(ws_m2.cell(r, 8).value),
            "rx": {k: clean_str(ws_m2.cell(r, c).value) for c, k in rx_cols.items()},
            "tx": {k: clean_str(ws_m2.cell(r, c).value) for c, k in tx_cols.items()},
            "song_ops": {k: clean_str(ws_m2.cell(r, c).value) for c, k in song_cols.items()},
            "voice": clean_str(ws_m2.cell(r, 22).value),
            "mic": clean_str(ws_m2.cell(r, 23).value),
        })

    # 5. XG Parameter Change Table
    ws_xg = main_wb["XG Parameter Change Table"]
    xg_merged_vals: dict[tuple[int, int], Any] = {}
    for mr in ws_xg.merged_cells.ranges:
        if mr.min_col <= 5 and mr.min_row >= 7:
            top_val = ws_xg.cell(mr.min_row, mr.min_col).value
            for rr in range(mr.min_row, mr.max_row + 1):
                for cc in range(mr.min_col, min(mr.max_col, 5) + 1):
                    xg_merged_vals[(rr, cc)] = top_val

    xg_rows: list[dict[str, Any]] = []
    cur_xg_sec = ""
    cur_a1: Any = None
    cur_a2: Any = None
    for r in range(7, ws_xg.max_row + 1):
        a1_raw = ws_xg.cell(r, 3).value
        if a1_raw is None:
            a1_raw = xg_merged_vals.get((r, 3))
        a2_raw = ws_xg.cell(r, 4).value
        if a2_raw is None:
            a2_raw = xg_merged_vals.get((r, 4))
        a3_raw = ws_xg.cell(r, 5).value
        size = clean_str(ws_xg.cell(r, 6).value)
        data_rng = clean_str(ws_xg.cell(r, 7).value)
        param = clean_str(ws_xg.cell(r, 8).value)
        desc = clean_str(ws_xg.cell(r, 9).value)
        default_v = clean_str(ws_xg.cell(r, 10).value)
        a1_s = clean_str(a1_raw)
        if is_footer(a1_s) or is_footer(param) or is_footer(clean_str(ws_xg.cell(r, 25).value)):
            continue
        if a1_s and a2_raw is None and a3_raw is None and param is None:
            if a1_s.startswith("MIDI Parameter Change Table"):
                cur_xg_sec = a1_s
                cur_a1 = None
                cur_a2 = None
            continue
        if a1_s in ("Total Size", None) and param is None:
            continue
        if not any((a1_raw, a2_raw, a3_raw, param)):
            continue
        if a1_raw is not None:
            cur_a1 = a1_raw
        if a2_raw is not None:
            cur_a2 = a2_raw
        eff_a1 = a1_raw if a1_raw is not None else cur_a1
        eff_a2 = a2_raw if a2_raw is not None else cur_a2
        if a1_s == "Total Size":
            eff_a1, eff_a2 = None, None
        xg_rows.append({
            "section": cur_xg_sec,
            "address_hex": [hex_token(eff_a1), hex_token(eff_a2), hex_token(a3_raw)],
            "size_hex": hex_token(size) if size else None,
            "data_hex": data_rng,
            "parameter": param,
            "description": desc,
            "xg_default": default_v,
            "rx": {k: clean_str(ws_xg.cell(r, c + 2).value) for c, k in rx_cols.items()},
            "tx": {k: clean_str(ws_xg.cell(r, c + 2).value) for c, k in tx_cols.items()},
        })

    # 6 & 7. System Exclusive Messages (1) and (2)
    def parse_sysex_sheet(ws: Worksheet, rx_start_col: int) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        cur_sec = ""
        cur_entry: dict[str, Any] | None = None
        for r in range(7, ws.max_row + 1):
            c3 = clean_str(ws.cell(r, 3).value)
            if is_footer(c3) or is_footer(clean_str(ws.cell(r, ws.max_column).value)):
                continue
            row_bytes_raw = [ws.cell(r, col).value for col in range(4, rx_start_col)]
            row_tokens = [hex_token(x) for x in row_bytes_raw if x is not None and clean_str(x) is not None]
            if c3 and not row_tokens:
                cur_sec = c3
                cur_entry = None
                continue
            if c3 and row_tokens:
                first_tok = row_tokens[0].upper()
                if first_tok.startswith("F0") or any(t.upper() == "F7" for t in row_tokens):
                    cur_entry = {
                        "section": cur_sec,
                        "name": c3,
                        "format_hex": " ".join(row_tokens),
                        "format_bytes": row_tokens,
                        "details": [],
                        "rx_song": clean_str(ws.cell(r, rx_start_col).value),
                        "source_sheet": ws.title,
                    }
                    entries.append(cur_entry)
                    continue
            if cur_entry is not None and row_tokens:
                cur_entry["details"].append(" ".join(row_tokens))
            elif c3 and cur_entry is not None:
                cur_entry["details"].append(c3)
        return entries

    sysex_1 = parse_sysex_sheet(main_wb["System Exclusive Messages (1)"], rx_start_col=26)
    sysex_2 = parse_sysex_sheet(main_wb["System Exclusive Messages (2)"], rx_start_col=28)

    # 8. Song Meta Event
    ws_sm = main_wb["Song Meta Event"]
    song_meta: list[dict[str, Any]] = []
    cur_sm_sec = "Standard Meta Event"
    for r in range(5, ws_sm.max_row + 1):
        fmt = clean_str(ws_sm.cell(r, 2).value)
        param = clean_str(ws_sm.cell(r, 3).value)
        desc = clean_str(ws_sm.cell(r, 4).value)
        note = clean_str(ws_sm.cell(r, 5).value)
        if is_footer(fmt) or is_footer(note):
            continue
        if fmt and not param:
            cur_sm_sec = fmt
            continue
        if fmt and param:
            song_meta.append({
                "section": cur_sm_sec,
                "data_format": fmt,
                "parameter": param,
                "description": desc or "",
                "note": note or "",
            })

    # 9. Song System Exclusive Message
    ws_ss = main_wb["Song System Exclusive Message"]
    song_sysex: list[dict[str, Any]] = []
    cur_ss_sec = ""
    for r in range(5, ws_ss.max_row + 1):
        fmt = clean_str(ws_ss.cell(r, 2).value)
        param = clean_str(ws_ss.cell(r, 3).value)
        desc = clean_str(ws_ss.cell(r, 4).value)
        note = clean_str(ws_ss.cell(r, 5).value)
        if is_footer(fmt) or is_footer(note):
            continue
        if fmt and not param:
            cur_ss_sec = fmt
            continue
        if fmt and param:
            song_sysex.append({
                "section": cur_ss_sec,
                "data_format": fmt,
                "parameter": param,
                "description": desc or "",
                "note": note or "",
            })

    # 10. MIDI Implementation Chart
    ws_ic = main_wb["MIDI Implementation Chart"]
    impl_chart: list[dict[str, Any]] = []
    cur_func = ""
    for r in range(7, ws_ic.max_row + 1):
        b = clean_str(ws_ic.cell(r, 2).value)
        c = clean_str(ws_ic.cell(r, 3).value)
        tx = clean_str(ws_ic.cell(r, 4).value)
        rx = clean_str(ws_ic.cell(r, 5).value)
        rem = clean_str(ws_ic.cell(r, 6).value)
        if is_footer(b) or is_footer(rem):
            continue
        if not any((b, c, tx, rx, rem)):
            continue
        if b:
            cur_func = b
        impl_chart.append({
            "function": cur_func,
            "sub_function": c,
            "transmitted": tx,
            "recognized": rx,
            "remarks": rem,
        })

    stats = {
        "Parameter Chart": len(param_chart),
        "MIDI Data Format BackgroundInfo": len(conv_table),
        "MIDI Channel Message (1)": len(channel_messages),
        "MIDI Channel Message (2)": len(nrpn_rpn),
        "XG Parameter Change Table": len(xg_rows),
        "System Exclusive Messages (1)": len(sysex_1),
        "System Exclusive Messages (2)": len(sysex_2),
        "Song Meta Event": len(song_meta),
        "Song System Exclusive Message": len(song_sysex),
        "MIDI Implementation Chart": len(impl_chart),
    }
    return {
        "parameter_chart": param_chart,
        "background_info": {"notes": bg_notes, "dec_hex_bin_table": conv_table},
        "channel_messages": channel_messages,
        "channel_messages_notes": m1_notes,
        "nrpn_rpn": nrpn_rpn,
        "xg_parameter_change_table": xg_rows,
        "sysex_messages_1": sysex_1,
        "sysex_messages_2": sysex_2,
        "song_meta_events": song_meta,
        "song_sysex_messages": song_sysex,
        "midi_implementation_chart": impl_chart,
    }, stats


def parse_voicelist_txt(txt_bytes: bytes) -> tuple[str, list[dict[str, Any]]]:
    """Parse Yamaha MIDI Song to Style / Cubase Patch Name Script text file.

    Line syntax verified from official archives:
    ``[p2, pc_midi, msb, lsb]Voice Name`` or ``[p3, pc_midi, msb, lsb]Voice Name``.
    """
    text = txt_bytes.decode("utf-8", errors="replace")
    lines = text.splitlines()
    header = lines[0].strip() if lines else ""
    cur_g1 = ""
    cur_g2 = ""
    entries: list[dict[str, Any]] = []
    pat = re.compile(r"^\[p(\d+),(\d+),(\d+),(\d+)\](.+)$")
    for line in lines:
        s = line.strip()
        if s.startswith("[g1]"):
            cur_g1 = s[4:].strip()
            cur_g2 = ""
        elif s.startswith("[g2]"):
            cur_g2 = s[4:].strip()
        else:
            m = pat.match(s)
            if m:
                level, pc_midi, msb, lsb, name = (
                    int(m.group(1)),
                    int(m.group(2)),
                    int(m.group(3)),
                    int(m.group(4)),
                    m.group(5).strip(),
                )
                entries.append({
                    "level": level,
                    "g1": cur_g1,
                    "g2": cur_g2,
                    "msb": msb,
                    "lsb": lsb,
                    "pc_midi": pc_midi,
                    "pc_display": pc_midi + 1,
                    "name": name,
                })
    return header, entries


def cross_validate_and_merge_txt(
    voices: list[dict[str, Any]],
    drum_kits: list[dict[str, Any]],
    txt_msts_entries: list[dict[str, Any]],
    txt_cubase_entries: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, int]:
    """Compare TXT (msb, lsb, pc_midi) tuples against Excel records and merge missing official entries."""
    msts_keys = {(e["msb"], e["lsb"], e["pc_midi"], e["name"]) for e in txt_msts_entries}
    cubase_keys = {(e["msb"], e["lsb"], e["pc_midi"], e["name"]) for e in txt_cubase_entries}
    txt_files_match = msts_keys == cubase_keys

    excel_tuples: set[tuple[int, int, int]] = set()
    for v in voices:
        excel_tuples.add((v["msb"], v["lsb"], v["pc_midi"]))
    for k in drum_kits:
        excel_tuples.add((k["msb"], k["lsb"], k["pc_midi"]))

    matched_before = 0
    txt_only: list[dict[str, Any]] = []
    seen_txt_tuples: set[tuple[int, int, int]] = set()
    for e in txt_msts_entries:
        tup = (e["msb"], e["lsb"], e["pc_midi"])
        seen_txt_tuples.add(tup)
        if tup in excel_tuples:
            matched_before += 1
        else:
            txt_only.append(e)

    # Merge official Yamaha TXT-only entries (e.g. GM/XG/GM2 banks omitted from main XLSX Voice List)
    merged_voices = 0
    merged_kits = 0
    merged_tuples: set[tuple[int, int, int]] = set()
    for e in txt_only:
        tup = (e["msb"], e["lsb"], e["pc_midi"])
        if tup in merged_tuples:
            continue
        merged_tuples.add(tup)
        msb, lsb, pc_display = e["msb"], e["lsb"], e["pc_display"]
        raw_name = e["name"]
        # Infer voice type prefix when present in TXT script
        vtype = "GM2" if e["g1"] == "GM2" else ("GM/XG" if e["g1"] == "GM&XG" else "Regular")
        for prefix, mapped in (
            ("S.Art2 ", "S.Art2"),
            ("S.Art+ ", "S.Art+"),
            ("S.Art ", "S.Art!"),
            ("Mega ", "MegaVoice"),
            ("Live!Drums ", "Live!Drums"),
            ("Live!SFX ", "Live!SFX"),
            ("Live! ", "Live!"),
            ("Cool! ", "Cool!"),
            ("Sweet! ", "Sweet!"),
            ("OrganFlutes ", "Organ Flutes"),
            ("GM2 ", "GM2"),
        ):
            if raw_name.startswith(prefix):
                vtype = mapped
                break
        is_drum = (
            msb in (120, 126, 127)
            or e["g2"] == "DrumKit"
            or (raw_name.endswith("Set") and msb == 120)
        )
        cat = e["g1"] or "GM&XG"
        sub = e["g2"] or "-"
        if is_drum:
            rec = build_voice_or_kit_record(
                name=raw_name,
                category=cat,
                sub_category=sub,
                voice_type_raw=vtype,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=False,
                source_sheet="Yamaha PSR-SX920.txt (merged GM/XG/GM2)",
                is_drum=True,
            )
            rec["kit_list_name"] = raw_name
            rec["notes_available"] = False
            rec["explicit_note_count"] = 0
            rec["inherited_note_count"] = 0
            rec["notes"] = {}
            drum_kits.append(rec)
            merged_kits += 1
        else:
            rec = build_voice_or_kit_record(
                name=raw_name,
                category=cat,
                sub_category=sub,
                voice_type_raw=vtype,
                msb=msb,
                lsb=lsb,
                pc_display=pc_display,
                is_additional=False,
                source_sheet="Yamaha PSR-SX920.txt (merged GM/XG/GM2)",
                is_drum=False,
            )
            voices.append(rec)
            merged_voices += 1

    # Recompute post-merge coverage
    combined_tuples = {(v["msb"], v["lsb"], v["pc_midi"]) for v in voices} | {
        (k["msb"], k["lsb"], k["pc_midi"]) for k in drum_kits
    }
    matched_after = sum(1 for e in txt_msts_entries if (e["msb"], e["lsb"], e["pc_midi"]) in combined_tuples)
    excel_only_tuples = sorted(excel_tuples - seen_txt_tuples)
    excel_only_samples = []
    name_lookup = {(v["msb"], v["lsb"], v["pc_midi"]): v["name"] for v in voices}
    name_lookup.update({(k["msb"], k["lsb"], k["pc_midi"]): k["name"] for k in drum_kits})
    for t in excel_only_tuples[:25]:
        excel_only_samples.append({"msb": t[0], "lsb": t[1], "pc_midi": t[2], "name": name_lookup.get(t, "")})

    # Summarize TXT-only groups
    txt_only_by_g1: dict[str, int] = {}
    for e in txt_only:
        txt_only_by_g1[e["g1"]] = txt_only_by_g1.get(e["g1"], 0) + 1

    report = {
        "msts_and_cubase_entries_identical": txt_files_match,
        "txt_total_entries": len(txt_msts_entries),
        "txt_unique_tuples": len(seen_txt_tuples),
        "excel_unique_tuples": len(excel_tuples),
        "matched_before_merge": matched_before,
        "match_rate_before_merge_pct": round(100.0 * matched_before / max(1, len(txt_msts_entries)), 4),
        "txt_only_count": len(txt_only),
        "txt_only_by_group": txt_only_by_g1,
        "txt_only_sample": txt_only[:25],
        "merged_from_txt_voices": merged_voices,
        "merged_from_txt_kits": merged_kits,
        "matched_after_merge": matched_after,
        "match_rate_after_merge_pct": round(100.0 * matched_after / max(1, len(txt_msts_entries)), 4),
        "excel_only_unique_tuples_count": len(excel_only_tuples),
        "excel_only_sample": excel_only_samples,
    }
    return report, merged_voices, merged_kits


def write_json(path: Path, data: Any) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8")
    return len(text.encode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch and parse official Yamaha PSR-SX920 Data Lists.")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--force-download", action="store_true")
    args = parser.parse_args()

    source_meta: dict[str, Any] = {}
    raw_archives: dict[str, bytes] = {}
    inner_files: dict[str, bytes] = {}

    for key, spec in SOURCES.items():
        raw, path = download_or_load(args.cache_dir, key, force=args.force_download)
        inner, inner_name = extract_inner_bytes(raw, spec["inner_ext"])
        raw_archives[key] = raw
        inner_files[key] = inner
        source_meta[key] = {
            "url": spec["url"],
            "description": spec["description"],
            "cache_file": path.name,
            "archive_bytes": len(raw),
            "archive_sha256": sha256_bytes(raw),
            "inner_file": inner_name,
            "inner_bytes": len(inner),
            "inner_sha256": sha256_bytes(inner),
        }

    print("Loading Excel workbooks...")
    main_wb = openpyxl.load_workbook(io.BytesIO(inner_files["main_xlsx"]), data_only=True)
    add_wb = openpyxl.load_workbook(io.BytesIO(inner_files["additional_xlsx"]), data_only=True)

    print("Parsing voices and drum kits...")
    voices, drum_kits, vk_stats = parse_voices_and_kits(main_wb, add_wb)

    print("Parsing MegaVoice maps...")
    megavoices, mv_count = parse_megavoice_maps(main_wb)

    print("Parsing S.Art2 / S.Art+ articulations...")
    sart_data, sart_count = parse_sart_articulations(main_wb)

    print("Parsing effects & data assign tables...")
    effects_data, eff_stats = parse_effects(main_wb)

    print("Parsing styles and Multi Pad banks...")
    styles_data, st_stats = parse_styles_and_multipads(main_wb, add_wb)

    print("Parsing Keyboard Harmony/Arpeggio & Vocal Harmony sheets...")
    vh_data, vh_stats = parse_harmony_and_vh(main_wb)

    print("Parsing MIDI protocol sheets...")
    midi_data, midi_stats = parse_midi_protocol(main_wb)

    print("Cross-validating against Yamaha PSR-SX920.txt archives...")
    msts_header, msts_entries = parse_voicelist_txt(inner_files["voicelist_msts_zip"])
    cubase_header, cubase_entries = parse_voicelist_txt(inner_files["voicelist_cubase_zip"])
    xval, merged_v, merged_k = cross_validate_and_merge_txt(
        voices, drum_kits, msts_entries, cubase_entries
    )
    xval["msts_header"] = msts_header
    xval["cubase_header"] = cubase_header

    # Sanity assertions before writing
    for coll_name, coll in (("voices", voices), ("drum_kits", drum_kits)):
        for rec in coll:
            assert 0 <= rec["msb"] <= 127, f"{coll_name} bad msb: {rec}"
            assert 0 <= rec["lsb"] <= 127, f"{coll_name} bad lsb: {rec}"
            assert 1 <= rec["pc_display"] <= 128, f"{coll_name} bad pc_display: {rec}"
            assert rec["pc_midi"] == rec["pc_display"] - 1, f"{coll_name} pc mismatch: {rec}"

    # Track every main & additional sheet parsed vs skipped
    sheet_counts: dict[str, int] = {}
    sheet_counts.update(vk_stats)
    sheet_counts["MegaVoice Map SX920"] = mv_count
    sheet_counts["S.Art2 Art+ Articulation SX920"] = sart_count
    sheet_counts.update(eff_stats)
    sheet_counts.update(st_stats)
    sheet_counts.update(vh_stats)
    sheet_counts.update(midi_stats)

    out_dir: Path = args.out_dir
    file_sizes = {
        "voices.json": write_json(out_dir / "voices.json", voices),
        "drum_kits.json": write_json(out_dir / "drum_kits.json", drum_kits),
        "megavoice_maps.json": write_json(out_dir / "megavoice_maps.json", megavoices),
        "sart_articulations.json": write_json(out_dir / "sart_articulations.json", sart_data),
        "effects.json": write_json(out_dir / "effects.json", effects_data),
        "styles_and_multipads.json": write_json(out_dir / "styles_and_multipads.json", styles_data),
        "harmony_and_vh.json": write_json(out_dir / "harmony_and_vh.json", vh_data),
        "midi_protocol.json": write_json(out_dir / "midi_protocol.json", midi_data),
    }

    parsed_main_sheets = [s for s in main_wb.sheetnames if s not in SKIP_MAIN_SHEETS]
    parsed_add_sheets = [s for s in add_wb.sheetnames if s != "Contents"]

    manifest = {
        "schema_version": "1.0.0",
        "device": "Yamaha PSR-SX920",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "voices_scope": "melodic_only_drum_kits_in_drum_kits_json",
        "drum_kit_note_inheritance": (
            "Cells marked ':Same as StandardKit' (light gray legend fill) inherit "
            "StandardKit1 (127-0-1) mapping with inherited_from_standard_kit=true. "
            "Cells marked ':No Sound' are omitted from notes dict."
        ),
        "sources": source_meta,
        "main_workbook_total_sheets": len(main_wb.sheetnames),
        "additional_workbook_total_sheets": len(add_wb.sheetnames),
        "sheets_parsed_main": parsed_main_sheets,
        "sheets_parsed_additional": parsed_add_sheets,
        "sheets_skipped_main": SKIP_MAIN_SHEETS,
        "sheets_skipped_additional": {"Contents": "Table of contents"},
        "sheet_record_counts": sheet_counts,
        "counts": {
            "voices": len(voices),
            "drum_kits": len(drum_kits),
            "drum_kits_with_note_maps": sum(1 for k in drum_kits if k["notes_available"]),
            "megavoice_maps": len(megavoices),
            "s_art2_voices": len(sart_data["s_art2"]),
            "s_art_plus_voices": len(sart_data["s_art_plus"]),
            "effects_reverb": len(effects_data["reverb_block"]),
            "effects_chorus": len(effects_data["chorus_block"]),
            "effects_variation_insertion": len(effects_data["variation_insertion_block"]),
            "effect_parameter_groups": len(effects_data["parameter_groups"]),
            "effect_data_assign_tables": len(effects_data["data_assign_tables"]),
            "styles": len(styles_data["styles"]),
            "multipad_banks": len(styles_data["multipad_banks"]),
            "kbd_harmony_and_arpeggio": len(vh_data["kbd_harmony_and_arpeggio"]),
            "vh_vocal_harmony_types": len(vh_data["vh_vocal_harmony_types"]),
            "vh_chordal_types": len(vh_data["vh_chordal_types"]),
            "vh_vocal_effects": len(vh_data["vh_vocal_effects"]),
            "vh_parameters": len(vh_data["vh_parameters"]),
            "vh_carriers": len(vh_data["vh_carriers"]),
            "vh_vocal_effect_param_groups": len(vh_data["vh_vocal_effect_param_groups"]),
            "midi_parameter_chart": len(midi_data["parameter_chart"]),
            "midi_channel_messages": len(midi_data["channel_messages"]),
            "midi_nrpn_rpn": len(midi_data["nrpn_rpn"]),
            "midi_xg_parameters": len(midi_data["xg_parameter_change_table"]),
            "midi_sysex_1": len(midi_data["sysex_messages_1"]),
            "midi_sysex_2": len(midi_data["sysex_messages_2"]),
            "midi_song_meta_events": len(midi_data["song_meta_events"]),
            "midi_song_sysex_messages": len(midi_data["song_sysex_messages"]),
            "midi_implementation_chart": len(midi_data["midi_implementation_chart"]),
        },
        "cross_validation": xval,
        "output_file_bytes": file_sizes,
    }
    write_json(out_dir / "manifest.json", manifest)

    print("\n=== SUMMARY ===")
    print(f"Main sheets parsed: {len(parsed_main_sheets)} / {len(main_wb.sheetnames)} (skipped {len(SKIP_MAIN_SHEETS)})")
    print(f"Additional sheets parsed: {len(parsed_add_sheets)} / {len(add_wb.sheetnames)}")
    for k, v in manifest["counts"].items():
        print(f"  {k}: {v}")
    print(f"TXT cross-validation before merge: {xval['matched_before_merge']}/{xval['txt_total_entries']} ({xval['match_rate_before_merge_pct']}%)")
    print(f"TXT-only merged: voices={merged_v}, kits={merged_k}")
    print(f"TXT cross-validation after merge:  {xval['matched_after_merge']}/{xval['txt_total_entries']} ({xval['match_rate_after_merge_pct']}%)")
    print(f"Excel-only unique tuples: {xval['excel_only_unique_tuples_count']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
