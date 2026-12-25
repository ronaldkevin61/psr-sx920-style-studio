"""Integration & unit tests for ProjectStore, style_builder, and FastAPI backend."""

from __future__ import annotations

import io
import json
import math
from pathlib import Path

import mido
import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.main import create_app
from app.models.schemas import CANONICAL_MUSICAL_SECTIONS, DEFAULT_PPQ, ticks_per_bar
from app.services.project_store import ProjectStore, invalidate_from, require_approved
from app.services.style_builder import build_style_document, compile_and_validate
from app.sff2.codec import read_sff2, write_sff2
from app.sff2.validator import validate_sff2

REPO_ROOT = Path(__file__).resolve().parents[2]
DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"
SAMPLES_DIR = REPO_ROOT / "data" / "samples"


def _make_synthetic_wav_bytes(duration_sec: float = 8.0, bpm: float = 120.0, sr: int = 44100) -> bytes:
    """Create a deterministic stereo 4/4 WAV with kick, snare, bass, and C-major chord."""
    n_samples = int(duration_sec * sr)
    t = np.arange(n_samples, dtype=np.float32) / sr
    beat_sec = 60.0 / bpm
    beat_phase = np.mod(t, beat_sec)
    bar_beat = np.floor(t / beat_sec).astype(np.int32) % 4

    # Kick on beats 0 & 2
    kick_mask = np.isin(bar_beat, [0, 2]).astype(np.float32)
    kick_freq = 55.0 + 110.0 * np.exp(-beat_phase * 28.0)
    kick = kick_mask * np.exp(-beat_phase * 14.0) * np.sin(2.0 * math.pi * kick_freq * beat_phase) * 0.6

    # Snare burst on beats 1 & 3
    rng = np.random.default_rng(42)
    noise = rng.standard_normal(n_samples).astype(np.float32)
    snare_mask = np.isin(bar_beat, [1, 3]).astype(np.float32)
    snare = snare_mask * np.exp(-beat_phase * 22.0) * (noise * 0.25 + np.sin(2.0 * math.pi * 185.0 * beat_phase) * 0.2)

    # Bass (C2 = 65.41 Hz -> G2 = 98.0 Hz)
    bass_freq = np.where((np.floor(t / (beat_sec * 4)).astype(np.int32) % 2) == 0, 65.41, 98.00)
    bass = np.sin(2.0 * math.pi * bass_freq * t) * 0.22

    # Warm C major chord (C4, E4, G4)
    chord = (
        np.sin(2.0 * math.pi * 261.63 * t)
        + np.sin(2.0 * math.pi * 329.63 * t)
        + np.sin(2.0 * math.pi * 392.00 * t)
    ) * 0.1

    mono = np.clip(kick + snare + bass + chord, -0.95, 0.95)
    left = mono
    right = np.clip(kick + snare + bass + chord * 0.95, -0.95, 0.95)
    stereo = np.stack([left, right], axis=1)

    buf = io.BytesIO()
    sf.write(buf, stereo, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


@pytest.fixture()
def client(tmp_path: Path):
    storage_dir = tmp_path / "projects"
    dist_dir = tmp_path / "frontend_dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><html><body>SPA INDEX</body></html>", encoding="utf-8")
    (dist_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    app = create_app(
        storage_dir=storage_dir,
        db_dir=DB_DIR,
        samples_dir=SAMPLES_DIR,
        frontend_dist_dir=dist_dir,
    )
    with TestClient(app) as tc:
        yield tc


def test_health_and_yamaha_reference_endpoints(client: TestClient) -> None:
    r = client.get("/api/health")
    assert r.status_code == 200
    health = r.json()
    assert health["status"] == "ok"
    assert health["version"] == "0.5.0"
    assert health["yamaha_voices"] >= 2400
    assert health["yamaha_drum_kits"] >= 80
    assert health["ffmpeg_available"] is True
    assert health["basic_pitch_onnx_available"] is True
    assert health["samples_count"] == 2

    assert client.get("/api/yamaha/manifest").status_code == 200
    rv = client.get("/api/yamaha/voices", params={"q": "CFX", "voice_type": "S.Art!", "limit": 10, "offset": 0})
    assert rv.status_code == 200
    voices_body = rv.json()
    assert voices_body["total"] >= 1
    assert any("CFX" in item["name"] for item in voices_body["items"])

    rv_cat = client.get("/api/yamaha/voices", params={"category": "Piano&E.Piano", "limit": 5})
    assert rv_cat.status_code == 200
    assert len(rv_cat.json()["items"]) == 5

    rk = client.get("/api/yamaha/drum-kits", params={"q": "Indian"})
    assert rk.status_code == 200
    assert any("IndianKit" == item["name"] for item in rk.json()["items"])

    assert len(client.get("/api/yamaha/megavoices").json()) == 82
    assert "s_art2" in client.get("/api/yamaha/sart").json()
    assert "reverb_block" in client.get("/api/yamaha/effects").json()
    assert "styles" in client.get("/api/yamaha/styles").json()
    assert "xg_parameter_change_table" in client.get("/api/yamaha/midi-protocol").json()


def test_samples_and_safe_basename_checks(client: TestClient) -> None:
    rs = client.get("/api/samples")
    assert rs.status_code == 200
    items = rs.json()["items"]
    names = {i["filename"] for i in items}
    assert "WorshipBallad_4_4.S920.sty" in names
    assert "IndianDevotional_6_8.S920.sty" in names

    dl = client.get("/api/samples/WorshipBallad_4_4.S920.sty")
    assert dl.status_code == 200
    report = validate_sff2(dl.content, db_dir=DB_DIR)
    assert report.valid is True
    assert len(report.errors) == 0

    assert client.get("/api/samples/not_a_style.txt").status_code == 400
    assert client.get("/api/samples/..%2FWorshipBallad_4_4.S920.sty").status_code in (400, 404)


def test_demo_project_create_compile_and_export(client: TestClient) -> None:
    r = client.post("/api/projects", json={"name": "My Worship Demo", "demo": "worship_4_4"})
    assert r.status_code == 201
    proj = r.json()
    pid = proj["id"]
    assert proj["source_type"] == "demo"
    assert proj["current_phase"] == 6
    assert proj["approved_phases"]["5"] is True

    # Confirm listed & retrievable
    listed = client.get("/api/projects").json()["items"]
    assert any(item["id"] == pid for item in listed)
    assert client.get(f"/api/projects/{pid}").status_code == 200

    # Compile Phase 6 directly on seeded demo
    rc = client.post(f"/api/projects/{pid}/phase6/compile")
    assert rc.status_code == 200
    comp = rc.json()
    assert comp["validation_report"]["valid"] is True
    assert len(comp["validation_report"]["errors"]) == 0

    sty_resp = client.get(f"/api/projects/{pid}/export.sty")
    assert sty_resp.status_code == 200
    assert validate_sff2(sty_resp.content, db_dir=DB_DIR).valid is True

    mid_resp = client.get(f"/api/projects/{pid}/export.mid")
    assert mid_resp.status_code == 200
    mid = mido.MidiFile(file=io.BytesIO(mid_resp.content))
    assert mid.type == 0
    assert mid.ticks_per_beat == DEFAULT_PPQ

    sx_resp = client.get(f"/api/projects/{pid}/export.sxproj.json")
    assert sx_resp.status_code == 200
    assert sx_resp.json()["validation_report"]["valid"] is True

    # Demo project has no ingested audio WAV
    assert client.get(f"/api/projects/{pid}/audio.wav").status_code == 404

    # Delete cleanly
    assert client.delete(f"/api/projects/{pid}").status_code == 200
    assert client.get(f"/api/projects/{pid}").status_code == 404


def test_full_phase1_to_phase6_pipeline_with_strict_409_gates(client: TestClient) -> None:
    wav_bytes = _make_synthetic_wav_bytes(duration_sec=8.0, bpm=120.0)
    create_resp = client.post(
        "/api/projects",
        data={"name": "Synth Groove 4/4"},
        files={"file": ("synth_groove.wav", wav_bytes, "audio/wav")},
    )
    assert create_resp.status_code == 201
    pid = create_resp.json()["id"]

    # Range-capable source audio WAV endpoint
    audio_resp = client.get(
        f"/api/projects/{pid}/audio.wav",
        headers={"Range": "bytes=0-1023"},
    )
    assert audio_resp.status_code == 206
    assert len(audio_resp.content) == 1024
    assert audio_resp.headers.get("accept-ranges") == "bytes"
    assert audio_resp.headers.get("content-range", "").startswith("bytes 0-1023/")
    assert audio_resp.headers.get("content-type", "").startswith("audio/wav")

    # WebSocket connection sanity check
    with client.websocket_connect(f"/ws/projects/{pid}") as ws:
        msg = ws.receive_json()
        assert msg["project_id"] == pid
        ws.send_text("ping")
        assert ws.receive_text() == "pong"

    # Strict HTTP 409 gates BEFORE approving Phase 1
    assert client.post(f"/api/projects/{pid}/phase2/separate", json={"mode": "fast"}).status_code == 409
    assert client.post(f"/api/projects/{pid}/phase3/detect-sections", json={}).status_code == 409
    assert client.post(f"/api/projects/{pid}/phase4/transcribe", json={}).status_code == 409
    assert client.post(f"/api/projects/{pid}/phase5/suggest", json={}).status_code == 409
    assert client.post(f"/api/projects/{pid}/phase6/compile").status_code == 409

    # Phase 1: Analyze -> Approve
    p1_an = client.post(f"/api/projects/{pid}/phase1/analyze", json={"override_bpm": 120, "override_meter": [4, 4]})
    assert p1_an.status_code == 200
    p1_data = p1_an.json()["phase1"]
    assert len(p1_data["waveform_peaks"]["mins"]) == 512
    assert p1_data["total_bars"] >= 2

    # Still gated until approved
    assert client.post(f"/api/projects/{pid}/phase2/separate", json={"mode": "fast"}).status_code == 409

    p1_ok = client.put(f"/api/projects/{pid}/phase1/approve", json={"bpm": 120.0})
    assert p1_ok.status_code == 200
    assert p1_ok.json()["approved_phases"]["1"] is True

    # Phase 3 still gated before Phase 2 approved
    assert client.post(f"/api/projects/{pid}/phase3/detect-sections", json={}).status_code == 409

    # Phase 2: Fast separation + Indian percussion mode -> Range stem stream -> Approve
    p2_sep = client.post(
        f"/api/projects/{pid}/phase2/separate",
        json={"mode": "fast", "indian_percussion_mode": True},
    )
    assert p2_sep.status_code == 200
    stems = p2_sep.json()["phase2"]["stems"]
    assert len(stems) == 10
    assert stems["vocals"]["muted_by_default"] is True

    stem_resp = client.get(
        f"/api/projects/{pid}/stems/kick.wav",
        headers={"Range": "bytes=0-1023"},
    )
    assert stem_resp.status_code in (200, 206)
    assert len(stem_resp.content) > 0
    assert client.get(f"/api/projects/{pid}/stems/badstem.wav").status_code == 400

    assert client.put(f"/api/projects/{pid}/phase2/approve", json={}).status_code == 200
    assert client.post(f"/api/projects/{pid}/phase4/transcribe", json={}).status_code == 409

    # Phase 3: Detect sections -> Reject "Break" -> Approve all 15 canonical sections
    p3_det = client.post(f"/api/projects/{pid}/phase3/detect-sections", json={})
    assert p3_det.status_code == 200
    detected_secs = p3_det.json()["phase3"]["sections"]
    assert [s["name"] for s in detected_secs] == list(CANONICAL_MUSICAL_SECTIONS)

    bad_break = client.put(
        f"/api/projects/{pid}/phase3/approve",
        json={"sections": [{"name": "Break", "start_bar": 0, "bars": 1}]},
    )
    assert bad_break.status_code == 400

    assert client.put(f"/api/projects/{pid}/phase3/approve", json={"sections": detected_secs}).status_code == 200
    assert client.post(f"/api/projects/{pid}/phase5/suggest", json={}).status_code == 409

    # Phase 4: Transcribe (librosa fast path in API test; ONNX verified in test_audio_pipeline) -> Edit -> Approve
    p4_tr = client.post(
        f"/api/projects/{pid}/phase4/transcribe",
        json={"quantize_grid": "1/16", "quantize_strength": 0.9, "swing": 0.1, "use_onnx": False},
    )
    assert p4_tr.status_code == 200

    edit_resp = client.put(
        f"/api/projects/{pid}/phase4/edit",
        json={
            "section_notes": {
                "Main A": {
                    "8": [
                        {"pitch": 36, "start_tick": 0, "end_tick": 480, "velocity": 100},
                        {"pitch": 36, "start_tick": 200, "end_tick": 999999, "velocity": 110},
                    ]
                }
            }
        },
    )
    assert edit_resp.status_code == 200
    assert client.put(f"/api/projects/{pid}/phase4/approve", json={}).status_code == 200
    assert client.post(f"/api/projects/{pid}/phase6/compile").status_code == 409

    # Phase 5: Suggest -> Approve
    p5_sug = client.post(
        f"/api/projects/{pid}/phase5/suggest",
        json={"genre": "worship_ballad", "indian_percussion_mode": False},
    )
    assert p5_sug.status_code == 200
    p5_data = p5_sug.json()["phase5"]
    assert len(p5_data["channels"]) == 8
    assert len(p5_data["ots_presets"]) == 4

    assert client.put(f"/api/projects/{pid}/phase5/approve", json={"style_dynamics": 96}).status_code == 200

    # Phase 6: Compile & Validate exported binaries
    p6_comp = client.post(f"/api/projects/{pid}/phase6/compile")
    assert p6_comp.status_code == 200
    report_json = p6_comp.json()["validation_report"]
    assert report_json["valid"] is True, report_json["errors"]
    assert report_json["stats"]["error_count"] == 0

    sty_bytes = client.get(f"/api/projects/{pid}/export.sty").content
    rep = validate_sff2(sty_bytes, db_dir=DB_DIR)
    assert rep.valid is True
    assert rep.stats["hanging_notes"] == 0
    assert rep.stats["ots_preset_count"] == 4

    mid_bytes = client.get(f"/api/projects/{pid}/export.mid").content
    mid_obj = mido.MidiFile(file=io.BytesIO(mid_bytes))
    assert mid_obj.type == 0
    assert len(mid_obj.tracks) == 1

    sx_json = client.get(f"/api/projects/{pid}/export.sxproj.json").json()
    assert sx_json["project"]["id"] == pid

    # Re-approving Phase 2 invalidates Phases 3..6 cleanly!
    re_ok = client.put(f"/api/projects/{pid}/phase2/approve", json={"indian_percussion_mode": False})
    assert re_ok.status_code == 200
    assert re_ok.json()["approved_phases"]["3"] is False
    assert re_ok.json()["approved_phases"]["6"] is False
    assert client.post(f"/api/projects/{pid}/phase4/transcribe", json={}).status_code == 409


def test_style_builder_megavoice_clamping_sysex_guitar_ntr_and_ots(tmp_path: Path) -> None:
    voices = json.loads((DB_DIR / "voices.json").read_text(encoding="utf-8"))
    kits = json.loads((DB_DIR / "drum_kits.json").read_text(encoding="utf-8"))
    mv_maps = json.loads((DB_DIR / "megavoice_maps.json").read_text(encoding="utf-8"))

    std_kit = next(k for k in kits if k["name"] == "StandardKit")
    steel_mv = next(v for v in voices if v["name"] == "SteelGuitar" and v["voice_type"] == "MegaVoice")
    steel_mv_map = next(m for m in mv_maps if (m["msb"], m["lsb"], m["pc_midi"]) == (steel_mv["msb"], steel_mv["lsb"], steel_mv["pc_midi"]))
    safe_max = int(steel_mv_map["safe_open_velocity_max"])

    base_project = {
        "id": "proj_test_mv",
        "name": "MV Polish Test",
        "phase1": {"bpm": 88.0, "time_sig_num": 4, "time_sig_denom": 4, "key_sig_sf": 0, "key_sig_mi": 0},
        "phase2": {"indian_percussion_mode": False},
        "phase3": {
            "genre": "worship_ballad",
            "sections": [
                {"name": name, "start_bar": 0, "bars": 1 if name.startswith("Fill In") else 2}
                for name in CANONICAL_MUSICAL_SECTIONS
            ],
        },
        "phase4": {
            "section_notes": {
                "Main A": {
                    "8": [
                        {"pitch": 36, "start_tick": 0, "end_tick": 240, "velocity": 100},
                        # Duplicate & overlapping note clamped past section end
                        {"pitch": 36, "start_tick": 0, "end_tick": 300, "velocity": 115},
                        {"pitch": 38, "start_tick": 1920, "end_tick": 999999, "velocity": 95},
                    ],
                    "11": [
                        # High velocity 120 should clamp to safe_open_velocity_max when NOT guitar NTR!
                        {"pitch": 60, "start_tick": 0, "end_tick": 960, "velocity": 120},
                        # Low velocity 5 should clamp up to 20
                        {"pitch": 64, "start_tick": 960, "end_tick": 1920, "velocity": 5},
                    ],
                }
            }
        },
        "phase5": {
            "genre": "worship_ballad",
            "channels": [
                {
                    "channel": 8,
                    "msb": std_kit["msb"],
                    "lsb": std_kit["lsb"],
                    "pc_midi": std_kit["pc_midi"],
                    "voice_name": std_kit["name"],
                    "is_drum": True,
                },
                {
                    "channel": 11,
                    "msb": steel_mv["msb"],
                    "lsb": steel_mv["lsb"],
                    "pc_midi": steel_mv["pc_midi"],
                    "voice_name": steel_mv["name"],
                    "is_drum": False,
                    "is_megavoice": True,
                },
            ],
            # Standard non-guitar rule on Ch 12 (index 11) -> triggers safe velocity clamping!
            "casm_rules": [
                {"source_channel": 11, "ntr": "root-trans", "ntt_rule": "chord"},
            ],
            "effects": {
                "reverb": {"name": "Real Large Hall +"},
                "chorus": {"name": "Chorus 1"},
                "variation_dsp": {"name": "Hall 1", "connection": 1},
                "dsp": {"name": "Hall 1", "slot": 0, "part": 11},
            },
            "style_dynamics": 92,
            "ots_presets": [],
        },
    }

    # Case 1: Non-guitar MegaVoice clamping + XG SysEx + OTSc 4 tracks
    doc = build_style_document(base_project, db_dir=DB_DIR)
    main_a = next(s for s in doc.sections if s.name == "Main A")
    mv_notes = [e for e in main_a.events if e.channel == 11 and e.event_type == "note_on"]
    assert [e.velocity for e in mv_notes] == [safe_max, 20]

    # Verify XG Reverb, Chorus, Variation, Insertion Type & Master Volume SysEx
    sint_hex = [sx.hex().upper() for sx in doc.sint_sysex]
    assert any(h.startswith("F043104C020100") and h.endswith("F7") for h in sint_hex), sint_hex
    assert any(h.startswith("F043104C020120") and h.endswith("F7") for h in sint_hex), sint_hex
    assert any(h.startswith("F043104C020140") and h.endswith("F7") for h in sint_hex), sint_hex
    assert any(h.startswith("F043104C030000") and h.endswith("F7") for h in sint_hex), sint_hex
    assert "F07F7F0401005CF7" in sint_hex  # 92 == 0x5C

    assert len(doc.ots_presets) == 4
    assert all(len(p.parts) == 4 for p in doc.ots_presets)

    # Check compiled output passes validator cleanly with 0 errors & 0 warnings
    out = compile_and_validate(base_project, tmp_path / "out_clamped", db_dir=DB_DIR)
    assert out["validation_report"]["valid"] is True
    assert out["validation_report"]["stats"]["error_count"] == 0
    assert out["validation_report"]["stats"]["warning_count"] == 0

    # Case 2: SFF GE Guitar Edition (ntr="guitar", ntt_rule="stroke") keeps velocity intact & encodes Ctb2 correctly
    guitar_project = json.loads(json.dumps(base_project))
    guitar_project["phase5"]["casm_rules"] = [
        {"source_channel": 11, "ntr": "guitar", "ntt_rule": "stroke"},
    ]
    g_doc = build_style_document(guitar_project, db_dir=DB_DIR)
    parsed = read_sff2(write_sff2(g_doc))
    rule_11 = next(r for r in parsed.casm_segments[0].rules if r.source_channel == 11)
    assert rule_11.middle.ntr == "guitar"
    assert rule_11.middle.ntt_rule == "stroke"
    g_main_a = next(s for s in parsed.sections if s.name == "Main A")
    g_mv_on = [e for e in g_main_a.events if e.channel == 11 and e.event_type == "note_on"]
    assert any(e.velocity == 120 for e in g_mv_on)
    assert validate_sff2(write_sff2(g_doc), db_dir=DB_DIR).valid is True


def test_spa_static_fallback_and_api_404_isolation(client: TestClient) -> None:
    r_root = client.get("/")
    assert r_root.status_code == 200
    assert "SPA INDEX" in r_root.text

    r_deep = client.get("/studio/phase4")
    assert r_deep.status_code == 200
    assert "SPA INDEX" in r_deep.text

    r_asset = client.get("/assets/app.js")
    assert r_asset.status_code == 200
    assert "console.log('ok')" in r_asset.text

    r_api_404 = client.get("/api/nonexistent/route")
    assert r_api_404.status_code == 404
    assert r_api_404.headers["content-type"].startswith("application/json")
    assert r_api_404.json()["detail"] == "Not Found"


def test_project_store_gate_helpers(tmp_path: Path) -> None:
    store = ProjectStore(tmp_path / "store")
    proj = store.create_project(name="Gate Test", source_type="audio")
    with pytest.raises(Exception) as exc_info:
        require_approved(proj, 2)
    assert getattr(exc_info.value, "status_code", None) == 409

    for k in range(1, 5):
        proj["approved_phases"][str(k)] = True
    require_approved(proj, 5)  # does not raise

    invalidate_from(proj, 3)
    assert proj["approved_phases"]["1"] is True
    assert proj["approved_phases"]["2"] is True
    assert proj["approved_phases"]["3"] is False
    assert proj["approved_phases"]["4"] is False
    assert proj["approved_phases"]["5"] is False
