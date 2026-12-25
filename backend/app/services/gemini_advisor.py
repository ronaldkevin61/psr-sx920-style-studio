"""Genre detection, 15-section heuristic/Gemini structure advisor, and verified PSR-SX920 voice/CASM advisor.

Every single `(msb, lsb, pc_midi)` voice or drum kit returned by this module is verified
programmatically against `data/yamaha_sx920/*.json` so no hallucinated bank/program numbers
can ever reach an exported `.S920.sty` style.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Optional

from app.models.schemas import (
    CANONICAL_CHANNEL_NAMES,
    CANONICAL_MUSICAL_SECTIONS,
    FULL_CHORD_PLAY_MASK,
    FULL_NOTE_PLAY_MASK,
)

logger = logging.getLogger(__name__)

VALID_GENRES: tuple[str, ...] = (
    "worship_ballad",
    "indian_devotional",
    "indian_film",
    "pop_rock",
    "dance_latin",
)


def _resolve_db_dir(db_dir: str | Path = "data/yamaha_sx920") -> Path:
    p = Path(db_dir)
    if (p / "voices.json").exists():
        return p
    repo_db = Path(__file__).resolve().parents[3] / "data" / "yamaha_sx920"
    if (repo_db / "voices.json").exists():
        return repo_db
    return p


def _load_db(db_dir: str | Path = "data/yamaha_sx920") -> dict[str, Any]:
    root = _resolve_db_dir(db_dir)
    voices = json.loads((root / "voices.json").read_text(encoding="utf-8"))
    drum_kits = json.loads((root / "drum_kits.json").read_text(encoding="utf-8"))
    megavoices = json.loads((root / "megavoice_maps.json").read_text(encoding="utf-8"))
    effects = json.loads((root / "effects.json").read_text(encoding="utf-8"))

    valid_tuples: set[tuple[int, int, int]] = set()
    by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {}
    mv_by_tuple: dict[tuple[int, int, int], dict[str, Any]] = {}

    for v in voices:
        t = (int(v["msb"]), int(v["lsb"]), int(v["pc_midi"]))
        valid_tuples.add(t)
        by_tuple[t] = v
    for k in drum_kits:
        t = (int(k["msb"]), int(k["lsb"]), int(k["pc_midi"]))
        valid_tuples.add(t)
        by_tuple[t] = k
    for mv in megavoices:
        t = (int(mv["msb"]), int(mv["lsb"]), int(mv["pc_midi"]))
        valid_tuples.add(t)
        mv_by_tuple[t] = mv
        by_tuple.setdefault(t, mv)

    return {
        "voices": voices,
        "drum_kits": drum_kits,
        "megavoices": megavoices,
        "effects": effects,
        "valid_tuples": valid_tuples,
        "by_tuple": by_tuple,
        "mv_by_tuple": mv_by_tuple,
    }


def detect_genre(
    bpm: float,
    time_sig_num: int,
    time_sig_denom: int,
    indian_mode: bool = False,
    hint: Optional[str] = None,
) -> str:
    """Classify track genre cleanly into one of the 5 studio arrangement templates."""
    if hint:
        low = hint.lower()
        if any(k in low for k in ("worship", "ballad", "gospel", "hymn", "praise")):
            return "worship_ballad"
        if any(k in low for k in ("devotional", "bhajan", "kirtan", "tamil", "malayalam", "carnatic", "christian indian")):
            return "indian_devotional"
        if any(k in low for k in ("film", "bollywood", "kollywood", "tollywood", "bhangra", "cinematic indian")):
            return "indian_film"
        if any(k in low for k in ("dance", "edm", "house", "latin", "salsa", "reggaeton", "disco")):
            return "dance_latin"
        if any(k in low for k in ("pop", "rock", "funk", "indie", "anthem")):
            return "pop_rock"

    if indian_mode:
        if bpm <= 105 or (time_sig_num == 6 and time_sig_denom == 8) or (time_sig_num == 7 and time_sig_denom == 8):
            return "indian_devotional"
        return "indian_film"

    if bpm <= 86 and (time_sig_num, time_sig_denom) in ((4, 4), (3, 4), (6, 8)):
        return "worship_ballad"
    if bpm >= 120:
        return "dance_latin"
    return "pop_rock"


def _energy_label(val: float) -> str:
    if val >= 0.78:
        return "high"
    if val >= 0.45:
        return "medium"
    return "low"


def _extract_json_block(text: str) -> Optional[Any]:
    """Extract JSON payload from raw or markdown-fenced Gemini text."""
    cleaned = (text or "").strip()
    if not cleaned:
        return None
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", cleaned)
    if fenced:
        cleaned = fenced.group(1).strip()
    try:
        return json.loads(cleaned)
    except Exception:
        return None


def _heuristic_sections(
    energy_per_bar: list[float],
    total_bars: int,
    time_sig_num: int,
    time_sig_denom: int,
    bpm: float,
) -> list[dict[str, Any]]:
    """Select all 15 canonical Yamaha sections cleanly inside `[0, total_bars - 1]`."""
    n = max(1, int(total_bars))
    energies = list(energy_per_bar) if energy_per_bar else [0.5] * n
    if len(energies) < n:
        energies.extend([energies[-1]] * (n - len(energies)))
    energies = [float(max(0.0, min(1.0, e))) for e in energies[:n]]

    # Novelty proxy = absolute bar-to-bar energy delta (highlights fills/transitions).
    novelty = [0.0] * n
    for i in range(1, n):
        novelty[i] = abs(energies[i] - energies[i - 1])

    def _clamp_span(start: int, length: int) -> tuple[int, int]:
        s = max(0, min(n - 1, int(start)))
        max_len = max(1, n - s)
        ln = max(1, min(int(length), max_len))
        return s, ln

    # Pick bars sorted by energy for Main A (quiet) -> Main D (peak).
    order_asc = sorted(range(n), key=lambda i: (energies[i], i))
    def _pick_at_frac(frac: float, length: int) -> tuple[int, int]:
        if n <= length:
            return 0, n
        rank_idx = min(len(order_asc) - 1, max(0, int(round(frac * (len(order_asc) - 1)))))
        bar = order_asc[rank_idx]
        # Prefer starting slightly earlier so full span fits inside n.
        s = min(bar, max(0, n - length))
        return _clamp_span(s, length)

    intro_len = 2 if n >= 4 else 1
    main_len = 4 if n >= 8 else (2 if n >= 4 else 1)
    ending_len = 2 if n >= 4 else 1

    # Transitions / fills pick highest-novelty single bars across the track.
    nov_desc = sorted(range(n), key=lambda i: (-novelty[i], -energies[i], i))
    def _pick_fill(slot: int) -> int:
        return nov_desc[slot % len(nov_desc)]

    main_a_s, main_a_l = _pick_at_frac(0.25, main_len)
    main_b_s, main_b_l = _pick_at_frac(0.50, main_len)
    main_c_s, main_c_l = _pick_at_frac(0.75, main_len)
    main_d_s, main_d_l = _pick_at_frac(0.95, main_len)

    intro_a_s, intro_a_l = _clamp_span(0, min(1, intro_len))
    intro_b_s, intro_b_l = _clamp_span(0, intro_len)
    intro_c_s, intro_c_l = _clamp_span(0, min(n, max(intro_len, main_len)))

    end_a_s, end_a_l = _clamp_span(max(0, n - 1), 1)
    end_b_s, end_b_l = _clamp_span(max(0, n - ending_len), ending_len)
    end_c_s, end_c_l = _clamp_span(max(0, n - min(n, max(ending_len, main_len))), min(n, max(ending_len, main_len)))

    specs: dict[str, tuple[int, int, float]] = {
        "Intro A": (intro_a_s, intro_a_l, 0.80),
        "Intro B": (intro_b_s, intro_b_l, 0.78),
        "Intro C": (intro_c_s, intro_c_l, 0.74),
        "Main A": (main_a_s, main_a_l, 0.84),
        "Main B": (main_b_s, main_b_l, 0.82),
        "Main C": (main_c_s, main_c_l, 0.85),
        "Main D": (main_d_s, main_d_l, 0.88),
        "Fill In AA": (_pick_fill(0), 1, 0.72),
        "Fill In BB": (_pick_fill(1), 1, 0.72),
        "Fill In CC": (_pick_fill(2), 1, 0.74),
        "Fill In DD": (_pick_fill(3), 1, 0.76),
        "Fill In BA": (_pick_fill(4), 1, 0.75),  # Canonical Yamaha Break marker
        "Ending A": (end_a_s, end_a_l, 0.80),
        "Ending B": (end_b_s, end_b_l, 0.78),
        "Ending C": (end_c_s, end_c_l, 0.74),
    }

    sections: list[dict[str, Any]] = []
    for name in CANONICAL_MUSICAL_SECTIONS:
        s_bar, b_len, conf = specs[name]
        span_energies = energies[s_bar : s_bar + b_len]
        mean_e = sum(span_energies) / len(span_energies) if span_energies else 0.5
        sections.append({
            "name": name,
            "start_bar": int(s_bar),
            "bars": int(b_len),
            "energy_label": _energy_label(mean_e),
            "confidence": round(conf, 2),
            "advisor_source": "heuristic",
        })
    return sections


def suggest_sections(
    energy_per_bar: list[float],
    total_bars: int,
    time_sig_num: int,
    time_sig_denom: int,
    bpm: float,
    chords_per_bar: Optional[list[dict[str, Any]]] = None,
    gemini_api_key: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Suggest bar spans for ALL 15 canonical Yamaha sections (heuristic + optional Gemini)."""
    base = _heuristic_sections(energy_per_bar, total_bars, time_sig_num, time_sig_denom, bpm)
    if not gemini_api_key:
        return base

    n = max(1, int(total_bars))
    chord_labels = [c.get("label", "C") for c in (chords_per_bar or [])[:32]]
    prompt = (
        f"You are arranging a Yamaha PSR-SX920 style from a {n}-bar audio clip "
        f"in {time_sig_num}/{time_sig_denom} at {bpm} BPM.\n"
        f"Per-bar normalized energy (0..1): {[round(float(x), 2) for x in energy_per_bar[:64]]}\n"
        f"Detected chords: {chord_labels}\n"
        f"Return ONLY a JSON array with exactly 15 objects, one per Yamaha section name in: "
        f"{list(CANONICAL_MUSICAL_SECTIONS)}.\n"
        f"Each object must have keys: name (str), start_bar (int in 0..{n - 1}), bars (int >= 1 with start_bar+bars <= {n}), "
        f"energy_label ('low'|'medium'|'high'), confidence (float 0..1)."
    )

    try:
        from google import genai

        client = genai.Client(api_key=gemini_api_key)
        resp = client.models.generate_content(
            model="gemini-2.5-flash",
            contents=prompt,
        )
        parsed = _extract_json_block(getattr(resp, "text", "") or "")
        if not isinstance(parsed, list):
            raise ValueError("Gemini did not return a JSON array.")

        by_name: dict[str, dict[str, Any]] = {}
        for item in parsed:
            if not isinstance(item, dict) or item.get("name") not in CANONICAL_MUSICAL_SECTIONS:
                continue
            s_bar = max(0, min(n - 1, int(item.get("start_bar", 0))))
            b_len = max(1, min(n - s_bar, int(item.get("bars", 1))))
            e_lbl = str(item.get("energy_label", "medium"))
            if e_lbl not in ("low", "medium", "high"):
                e_lbl = "medium"
            conf = float(max(0.0, min(1.0, float(item.get("confidence", 0.8)))))
            by_name[item["name"]] = {
                "name": item["name"],
                "start_bar": s_bar,
                "bars": b_len,
                "energy_label": e_lbl,
                "confidence": round(conf, 2),
                "advisor_source": "gemini",
            }

        # Keep heuristic fallback for any missing section name so all 15 always exist.
        merged: list[dict[str, Any]] = []
        for fallback in base:
            merged.append(by_name.get(fallback["name"], {**fallback, "advisor_source": "gemini_partial_fallback"}))
        return merged
    except Exception as exc:
        logger.info("Gemini section refinement fell back to heuristic: %s", exc)
        return [{**s, "advisor_source": "heuristic", "advisor_note": f"Fallback: {type(exc).__name__}"} for s in base]


def _pick_drum_kit(db: dict[str, Any], preferred_names: list[str]) -> dict[str, Any]:
    kits = db["drum_kits"]
    for pref in preferred_names:
        low = pref.lower()
        exact = next((k for k in kits if k.get("name", "").lower() == low), None)
        if exact:
            return exact
        sub = next((k for k in kits if low in k.get("name", "").lower()), None)
        if sub:
            return sub
    return kits[0]


def _pick_voice(
    db: dict[str, Any],
    preferred_names: list[str],
    fallback_categories: list[str],
    prefer_megavoice: bool = False,
) -> dict[str, Any]:
    voices = db["voices"]
    mvs = db["megavoices"]

    if prefer_megavoice:
        for pref in preferred_names:
            low = pref.lower()
            mv = next((m for m in mvs if low in m.get("name", "").lower()), None)
            if mv:
                return {**mv, "voice_type": "MegaVoice", "is_megavoice": True}

    for pref in preferred_names:
        low = pref.lower()
        exact = next((v for v in voices if v.get("name", "").lower() == low), None)
        if exact:
            return {**exact, "is_megavoice": exact.get("voice_type") == "MegaVoice"}
        sub = next((v for v in voices if low in v.get("name", "").lower()), None)
        if sub:
            return {**sub, "is_megavoice": sub.get("voice_type") == "MegaVoice"}

    for cat in fallback_categories:
        cand = next((v for v in voices if v.get("category") == cat), None)
        if cand:
            return {**cand, "is_megavoice": cand.get("voice_type") == "MegaVoice"}

    v0 = voices[0]
    return {**v0, "is_megavoice": v0.get("voice_type") == "MegaVoice"}


def _pick_effect(effects_list: list[dict[str, Any]], preferred_names: list[str]) -> dict[str, Any]:
    for pref in preferred_names:
        low = pref.lower()
        hit = next((e for e in effects_list if low in e.get("name", "").lower()), None)
        if hit:
            return {
                "name": hit["name"],
                "msb": int(hit["msb"]),
                "lsb": int(hit["lsb"]),
                "category": hit.get("category", ""),
            }
    e0 = effects_list[0]
    return {"name": e0["name"], "msb": int(e0["msb"]), "lsb": int(e0["lsb"]), "category": e0.get("category", "")}


def _build_default_casm_rule(ch_setup: dict[str, Any]) -> dict[str, Any]:
    """Build a valid Ctb2 CASM rule for a style channel (0-based 8..15)."""
    ch = int(ch_setup["channel"])
    role = str(ch_setup["role"])
    is_drum = bool(ch_setup.get("is_drum"))
    is_mv = bool(ch_setup.get("is_megavoice"))
    vname_low = str(ch_setup.get("voice_name", "")).lower()

    if is_drum:
        zone = {
            "ntr": "root-fixed",
            "ntt_bass": False,
            "ntt_rule": "bypass",
            "high_key": 11,
            "note_low_limit": 0,
            "note_high_limit": 127,
            "retrigger_rule": "retrigger",
        }
    elif ch == 10:  # Bass
        zone = {
            "ntr": "root-trans",
            "ntt_bass": True,
            "ntt_rule": "melody",
            "high_key": 7,
            "note_low_limit": 28,
            "note_high_limit": 55,
            "retrigger_rule": "pitch-shift-to-root",
        }
    elif is_mv and "guitar" in vname_low and ch in (11, 12):
        # SFF GE Guitar Edition!
        zone = {
            "ntr": "guitar",
            "ntt_bass": False,
            "ntt_rule": "stroke" if ch == 11 else "arpeggio",
            "high_key": 11,
            "note_low_limit": 40,
            "note_high_limit": 83,
            "retrigger_rule": "pitch-shift",
        }
    elif ch in (11, 12):  # Chord 1 / Chord 2
        zone = {
            "ntr": "root-trans",
            "ntt_bass": False,
            "ntt_rule": "chord",
            "high_key": 11,
            "note_low_limit": 48,
            "note_high_limit": 76,
            "retrigger_rule": "pitch-shift",
        }
    elif ch == 13:  # Pad
        zone = {
            "ntr": "root-trans",
            "ntt_bass": False,
            "ntt_rule": "chord",
            "high_key": 11,
            "note_low_limit": 48,
            "note_high_limit": 79,
            "retrigger_rule": "stop",
        }
    else:  # Phrase 1 / Phrase 2
        zone = {
            "ntr": "root-trans",
            "ntt_bass": False,
            "ntt_rule": "melody",
            "high_key": 11,
            "note_low_limit": 55,
            "note_high_limit": 88,
            "retrigger_rule": "pitch-shift",
        }

    return {
        "rule_type": "Ctb2",
        "source_channel": ch,
        "name": role[:8],
        "dest_channel": ch,
        "editable": True,
        "note_play_mask": FULL_NOTE_PLAY_MASK,
        "chord_play_mask": FULL_CHORD_PLAY_MASK,
        "source_chord_key": 0,
        "source_chord_type": 0,
        "lowest_note_of_middle": 0,
        "highest_note_of_middle": 127,
        "low": dict(zone),
        "middle": dict(zone),
        "high": dict(zone),
        "trailing_bytes": "00000000000000",
    }


def _build_channel_dict(ch: int, entry: dict[str, Any], is_drum: bool, volume: int, pan: int, reverb: int, chorus: int) -> dict[str, Any]:
    return {
        "channel": ch,
        "role": CANONICAL_CHANNEL_NAMES[ch],
        "msb": int(entry["msb"]),
        "lsb": int(entry["lsb"]),
        "pc_midi": int(entry["pc_midi"]),
        "volume": int(volume),
        "pan": int(pan),
        "expression": 127,
        "reverb": int(reverb),
        "chorus": int(chorus),
        "variation": 0,
        "voice_name": str(entry["name"]),
        "is_drum": bool(is_drum),
        "is_megavoice": bool(entry.get("is_megavoice") or entry.get("voice_type") == "MegaVoice"),
    }


def _build_ots_presets(
    db: dict[str, Any],
    genre: str,
    indian_mode: bool,
) -> list[dict[str, Any]]:
    """Build 4 verified One Touch Setting (`OTSc`) presets."""
    if indian_mode or genre in ("indian_devotional", "indian_film"):
        lead_sets = [
            (["Harmonium1", "CFX WarmPad"], ["JazzFlute", "SweetFlute"], ["KinoStrings", "TheatreStringsAcmp"], ["NeoWarmPad", "CFX WarmPad"]),
            (["Sitar1", "Sitar2"], ["Harmonium2", "Harmonium1"], ["KinoStringsWarm", "KinoStrings"], ["NeoWarmPad", "RS WarmPad"]),
            (["JazzFlute", "Flute"], ["CFX ConcertGrand", "ConcertGrand1"], ["KinoStrings", "SynthStrings1"], ["CFX WarmPad", "NeoWarmPad"]),
            (["CFX ConcertGrand", "ConcertGrand1"], ["KinoStrings", "Strings"], ["Sitar1", "Harmonium1"], ["SynthStrings1", "NeoWarmPad"]),
        ]
    elif genre == "worship_ballad":
        lead_sets = [
            (["CFX WarmPad", "CFX ConcertGrand"], ["NeoWarmPad", "RS WarmPad"], ["KinoStringsWarm", "KinoStrings"], ["NeoWarmPad", "CFX WarmPad"]),
            (["ElectricPiano", "70sAmbienceEP"], ["CFX WarmPad", "NeoWarmPad"], ["KinoStrings", "SynthStrings1"], ["RS WarmPad", "NeoWarmPad"]),
            (["NylonGuitar SW", "DynamicNylonGt"], ["CFX ConcertGrand", "ConcertGrand1"], ["BoysChoirOoh", "KinoStrings"], ["NeoWarmPad", "CFX WarmPad"]),
            (["CFX ConcertGrand", "CFX StageGrand"], ["KinoStrings", "Strings"], ["BoysChoirAah", "SymphonyBrass"], ["CFX WarmPad", "SynthStrings2"]),
        ]
    elif genre == "dance_latin":
        lead_sets = [
            (["80sSynthBrassStab", "SynthBrass"], ["ElectricPiano", "70sSuitcasePhase"], ["SynthStrings1", "Strings"], ["NeoWarmPad", "RS WarmPad"]),
            (["CFX StageGrand", "CFX ConcertGrand"], ["SymphonyBrass", "BalladBrass"], ["80sSynthBrassStab", "SynthStrings2"], ["SynthStrings1", "NeoWarmPad"]),
            (["JazzFlute", "Flute"], ["70sSuitcasePan", "ElectricPiano"], ["KinoStrings", "Strings"], ["RS WarmPad", "NeoWarmPad"]),
            (["SymphonyBrass", "BalladBrass"], ["80sSynthBrassStab", "CFX StageGrand"], ["ProgRockOrgan JS", "RockOrgan"], ["SynthStrings2", "NeoWarmPad"]),
        ]
    else:  # pop_rock
        lead_sets = [
            (["CFX StageGrand", "CFX ConcertGrand"], ["NeoWarmPad", "RS WarmPad"], ["KinoStrings", "Strings"], ["NeoWarmPad", "CFX WarmPad"]),
            (["70sSuitcasePhase", "ElectricPiano"], ["SteelAcousticPick", "DynamicNylonGt"], ["KinoStringsWarm", "KinoStrings"], ["RS WarmPad", "NeoWarmPad"]),
            (["RockOrgan", "OrganPops"], ["70sSuitcasePan", "ElectricPiano"], ["BalladBrass", "SymphonyBrass"], ["NeoWarmPad", "SynthStrings1"]),
            (["SymphonyBrass", "BalladBrass"], ["CFX StageGrand", "CFX ConcertGrand"], ["KinoStrings", "SynthStrings1"], ["CFX WarmPad", "SynthStrings2"]),
        ]

    presets: list[dict[str, Any]] = []
    part_specs = [("right1", 0, 108, 64, 48), ("right2", 1, 88, 52, 54), ("right3", 2, 76, 76, 56), ("left", 3, 72, 64, 44)]
    for idx, names_tuple in enumerate(lead_sets, start=1):
        parts: list[dict[str, Any]] = []
        for (pname, ch, vol, pan, rev), pref_names in zip(part_specs, names_tuple):
            v = _pick_voice(db, pref_names, ["Piano&E.Piano", "Choir&Pad", "Strings", "Woodwind"])
            parts.append({
                "part_name": pname,
                "channel": ch,
                "msb": int(v["msb"]),
                "lsb": int(v["lsb"]),
                "pc_midi": int(v["pc_midi"]),
                "volume": vol,
                "pan": pan,
                "expression": 127,
                "reverb": rev,
                "chorus": 18,
                "variation": 0,
                "voice_name": str(v["name"]),
            })
        presets.append({"index": idx, "parts": parts})
    return presets


def suggest_voices_and_casm(
    genre: str,
    indian_mode: bool = False,
    db_dir: str | Path = "data/yamaha_sx920",
    gemini_api_key: Optional[str] = None,
) -> dict[str, Any]:
    """Recommend verified PSR-SX920 8-channel voices, Ctb2 CASM rules, XG effects, and OTS 1-4."""
    db = _load_db(db_dir)
    g = genre if genre in VALID_GENRES else "worship_ballad"
    use_indian = indian_mode or g in ("indian_devotional", "indian_film")

    if use_indian:
        r1 = _pick_drum_kit(db, ["IndianKit", "EthnicPercKit2"])
        r2 = _pick_drum_kit(db, ["StandardKit2", "AcousticKit", "StandardKit"])
        bass = _pick_voice(db, ["AcousticBass", "FretlessBass", "ElectricBass"], ["Bass"], prefer_megavoice=True)
        ch1 = _pick_voice(db, ["NylonGuitar", "SteelGuitar"], ["A.Guitar"], prefer_megavoice=True)
        ch2 = _pick_voice(db, ["Harmonium1", "Harmonium2"], ["Organ&Accordion", "Piano&E.Piano"])
        pad = _pick_voice(db, ["NeoWarmPad", "CFX WarmPad", "RS WarmPad"], ["Choir&Pad"])
        ph1 = _pick_voice(db, ["Sitar1", "Sitar2", "JazzFlute"], ["Woodwind", "Strings"])
        ph2 = _pick_voice(db, ["KinoStringsWarm", "KinoStrings", "TheatreStringsAcmp"], ["Strings"])
        reverb_prefs = ["Real Medium Hall +", "Ballad Hall", "Hall 1"]
        chorus_prefs = ["Chorus 1", "Chorus 2", "Chorus Lite"]
        dsp_prefs = ["Hall 1", "Tempo Delay 1", "Delay LCR 1"]
    elif g == "worship_ballad":
        r1 = _pick_drum_kit(db, ["AcousticKit", "StudioKit", "StandardKit2"])
        r2 = _pick_drum_kit(db, ["PopPercussionKit", "PopLatinKit1", "StandardKit"])
        bass = _pick_voice(db, ["ElectricBass", "VintageRoundBass", "FretlessBass"], ["Bass"], prefer_megavoice=True)
        ch1 = _pick_voice(db, ["SteelGuitar", "NylonGuitar"], ["A.Guitar"], prefer_megavoice=True)
        ch2 = _pick_voice(db, ["CFX WarmPad", "CFX ConcertGrand", "ElectricPiano"], ["Piano&E.Piano"])
        pad = _pick_voice(db, ["NeoWarmPad", "RS WarmPad", "C7 PadProduction"], ["Choir&Pad"])
        ph1 = _pick_voice(db, ["70sAmbienceEP", "ElectricPiano", "NylonGuitar SW"], ["Piano&E.Piano", "A.Guitar"])
        ph2 = _pick_voice(db, ["KinoStringsWarm", "BoysChoirOoh", "KinoStrings"], ["Strings", "Choir&Pad"])
        reverb_prefs = ["Real Large Hall +", "Ballad Hall", "Piano Hall"]
        chorus_prefs = ["Chorus 1", "Chorus 2", "Chorus Lite"]
        dsp_prefs = ["Delay LCR 1", "Tempo Delay 1", "Hall 1"]
    elif g == "dance_latin":
        r1 = _pick_drum_kit(db, ["DanceKit", "HouseKit", "EDM Kit", "StandardKit2"])
        r2 = _pick_drum_kit(db, ["PopLatinKit1", "PopPercussionKit", "StandardKit"])
        bass = _pick_voice(db, ["PickBass", "ElectricBass", "ActiveBassFinger"], ["Bass"], prefer_megavoice=True)
        ch1 = _pick_voice(db, ["CleanGuitar", "SolidGuitar1", "SteelGuitar"], ["E.Guitar", "A.Guitar"], prefer_megavoice=True)
        ch2 = _pick_voice(db, ["CFX StageGrand", "ElectricPiano"], ["Piano&E.Piano"])
        pad = _pick_voice(db, ["SynthStrings1", "NeoWarmPad"], ["Synth", "Choir&Pad"])
        ph1 = _pick_voice(db, ["80sSynthBrassStab", "SymphonyBrass"], ["Brass", "Synth"])
        ph2 = _pick_voice(db, ["70sSuitcasePhase", "SynthStrings2"], ["Piano&E.Piano", "Synth"])
        reverb_prefs = ["Real Bright Hall", "Hall 2", "Basic Hall"]
        chorus_prefs = ["Chorus 2", "Chorus 1", "Chorus 3"]
        dsp_prefs = ["Cross Delay 1", "Tempo Delay 2", "Delay LR"]
    else:  # pop_rock
        r1 = _pick_drum_kit(db, ["PopDrumKit", "RockKit", "StandardKit2"])
        r2 = _pick_drum_kit(db, ["PopPercussionKit", "StudioKit", "StandardKit"])
        bass = _pick_voice(db, ["ElectricBass", "PickBass", "VintageRoundBass"], ["Bass"], prefer_megavoice=True)
        ch1 = _pick_voice(db, ["SteelGuitar", "CleanGuitar", "SolidGuitar1"], ["A.Guitar", "E.Guitar"], prefer_megavoice=True)
        ch2 = _pick_voice(db, ["CFX ConcertGrand", "CFX StageGrand", "ElectricPiano"], ["Piano&E.Piano"])
        pad = _pick_voice(db, ["RS WarmPad", "NeoWarmPad", "SynthStrings1"], ["Choir&Pad", "Synth"])
        ph1 = _pick_voice(db, ["RockOrgan", "70sSuitcasePan", "ElectricPiano"], ["Organ&Accordion", "Piano&E.Piano"])
        ph2 = _pick_voice(db, ["BalladBrass", "KinoStrings", "SymphonyBrass"], ["Strings", "Brass"])
        reverb_prefs = ["Real Medium Hall +", "Basic Hall", "Hall 1"]
        chorus_prefs = ["Chorus 1", "Chorus 2", "Chorus 4"]
        dsp_prefs = ["Y-Amp Live Clean", "Delay LR", "Hall 1"]

    channels = [
        _build_channel_dict(8, r1, True, 112, 64, 24, 0),
        _build_channel_dict(9, r2, True, 96, 60, 28, 6),
        _build_channel_dict(10, bass, False, 108, 64, 10, 0),
        _build_channel_dict(11, ch1, False, 92, 48, 40, 16),
        _build_channel_dict(12, ch2, False, 88, 78, 48, 22),
        _build_channel_dict(13, pad, False, 78, 64, 62, 28),
        _build_channel_dict(14, ph1, False, 86, 44, 46, 18),
        _build_channel_dict(15, ph2, False, 82, 82, 54, 24),
    ]

    effects_cfg = {
        "reverb": _pick_effect(db["effects"]["reverb_block"], reverb_prefs),
        "chorus": _pick_effect(db["effects"]["chorus_block"], chorus_prefs),
        "variation_dsp": _pick_effect(db["effects"]["variation_insertion_block"], dsp_prefs),
    }

    casm_rules = [_build_default_casm_rule(ch) for ch in channels]
    ots_presets = _build_ots_presets(db, g, use_indian)
    advisor_source = "heuristic"
    advisor_note: Optional[str] = None

    if gemini_api_key:
        try:
            from google import genai

            # Curated real candidate lists so Gemini chooses strictly from PSR-SX920 DB.
            cand_kits = [
                {"name": k["name"], "msb": k["msb"], "lsb": k["lsb"], "pc_midi": k["pc_midi"]}
                for k in db["drum_kits"][:25]
            ]
            cand_voices = [
                {"name": v["name"], "category": v["category"], "msb": v["msb"], "lsb": v["lsb"], "pc_midi": v["pc_midi"]}
                for v in db["voices"]
                if v.get("voice_type") in ("S.Art!", "S.Art+", "Live!", "Sweet!", "Cool!", "MegaVoice")
            ][:40]

            prompt = (
                f"Pick optimal Yamaha PSR-SX920 voice assignments for genre={g}, indian_mode={use_indian}.\n"
                f"Available drum kits: {json.dumps(cand_kits)}\n"
                f"Available melodic voices: {json.dumps(cand_voices)}\n"
                f"Return ONLY JSON object with key 'channels': list of objects with "
                f"{{channel: 8..15, msb, lsb, pc_midi, name}} chosen EXACTLY from the lists above."
            )
            client = genai.Client(api_key=gemini_api_key)
            resp = client.models.generate_content(model="gemini-2.5-flash", contents=prompt)
            parsed = _extract_json_block(getattr(resp, "text", "") or "")
            if isinstance(parsed, dict) and isinstance(parsed.get("channels"), list):
                valid_tuples = db["valid_tuples"]
                by_tuple = db["by_tuple"]
                mv_by_tuple = db["mv_by_tuple"]
                accepted = 0
                for upd in parsed["channels"]:
                    ch_num = int(upd.get("channel", -1))
                    t = (int(upd.get("msb", -1)), int(upd.get("lsb", -1)), int(upd.get("pc_midi", -1)))
                    if 8 <= ch_num <= 15 and t in valid_tuples:
                        real_entry = by_tuple[t]
                        idx = ch_num - 8
                        channels[idx]["msb"], channels[idx]["lsb"], channels[idx]["pc_midi"] = t
                        channels[idx]["voice_name"] = str(real_entry.get("name", channels[idx]["voice_name"]))
                        channels[idx]["is_megavoice"] = t in mv_by_tuple or real_entry.get("voice_type") == "MegaVoice"
                        casm_rules[idx] = _build_default_casm_rule(channels[idx])
                        accepted += 1
                if accepted > 0:
                    advisor_source = "gemini"
                    advisor_note = f"Verified {accepted} Gemini voice selections against PSR-SX920 DB."
        except Exception as exc:
            logger.info("Gemini voice refinement fell back to heuristic: %s", exc)
            advisor_source = "heuristic"
            advisor_note = f"Fallback: {type(exc).__name__}"

    # Final hard invariant check: every returned (msb, lsb, pc_midi) MUST exist in official DB.
    valid_tuples = db["valid_tuples"]
    for ch in channels:
        assert (ch["msb"], ch["lsb"], ch["pc_midi"]) in valid_tuples, f"Unverified voice tuple in channel {ch}"
    for ots in ots_presets:
        for p in ots["parts"]:
            assert (p["msb"], p["lsb"], p["pc_midi"]) in valid_tuples, f"Unverified OTS tuple in {p}"

    result: dict[str, Any] = {
        "genre": g,
        "indian_mode": use_indian,
        "channels": channels,
        "casm_rules": casm_rules,
        "effects": effects_cfg,
        "ots_presets": ots_presets,
        "style_dynamics": 100,
        "advisor_source": advisor_source,
    }
    if advisor_note:
        result["advisor_note"] = advisor_note
    return result


__all__ = [
    "VALID_GENRES",
    "detect_genre",
    "suggest_sections",
    "suggest_voices_and_casm",
]
