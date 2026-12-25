"""FastAPI backend for PSR-SX920 Style Studio (MIT clean-room)."""

from __future__ import annotations

import asyncio
import json
import mimetypes
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import (
    FastAPI,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

from app.models.schemas import CANONICAL_MUSICAL_SECTIONS, DEFAULT_PPQ, ticks_per_bar
from app.services.beat_chord import (
    analyze_tempo_meter_beats,
    detect_chords_and_key,
    normalize_notes_to_c,
)
from app.services.gemini_advisor import (
    detect_genre,
    suggest_sections,
    suggest_voices_and_casm,
)
from app.services.ingest import (
    SUPPORTED_AUDIO_EXTENSIONS,
    compute_waveform_peaks,
    import_midi_file,
    import_style_file,
    ingest_audio_file,
    ingest_youtube_url,
)
from app.services.project_store import (
    DEFAULT_STORAGE_DIR,
    ProjectStore,
    invalidate_from,
    require_approved,
)
from app.services.stems import ALL_STEMS, separate_stems
from app.services.style_builder import compile_and_validate
from app.services.transcribe import (
    extract_mix_params,
    find_basic_pitch_onnx_path,
    quantize_and_swing,
    transcribe_drum_stem,
    transcribe_melodic_stem,
)

APP_VERSION = "0.5.0"
REPO_ROOT = Path(__file__).resolve().parents[2]
DB_DIR = REPO_ROOT / "data" / "yamaha_sx920"
SAMPLES_DIR = REPO_ROOT / "data" / "samples"
FRONTEND_DIST_DIR = REPO_ROOT / "frontend" / "dist"

DEMO_SAMPLES: dict[str, tuple[str, str, bool]] = {
    "worship_4_4": ("WorshipBallad_4_4.S920.sty", "Worship Ballad 4/4", False),
    "indian_6_8": ("IndianDevotional_6_8.S920.sty", "Indian Devotional 6/8", True),
}

_STEM_WHITELIST = set(ALL_STEMS)


class ConnectionManager:
    """WebSocket progress hub scoped by ``project_id``."""

    def __init__(self) -> None:
        self._connections: dict[str, list[WebSocket]] = {}

    async def connect(self, project_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        self._connections.setdefault(project_id, []).append(websocket)

    def disconnect(self, project_id: str, websocket: WebSocket) -> None:
        conns = self._connections.get(project_id)
        if not conns:
            return
        if websocket in conns:
            conns.remove(websocket)
        if not conns:
            self._connections.pop(project_id, None)

    async def broadcast(self, project_id: str, payload: dict[str, Any]) -> None:
        conns = list(self._connections.get(project_id, ()))
        dead: list[WebSocket] = []
        for ws in conns:
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(project_id, ws)

    def broadcast_from_thread(
        self,
        loop: asyncio.AbstractEventLoop,
        project_id: str,
        payload: dict[str, Any],
    ) -> None:
        if not self._connections.get(project_id):
            return
        try:
            asyncio.run_coroutine_threadsafe(self.broadcast(project_id, payload), loop)
        except Exception:
            pass


def _load_yamaha_db(db_dir: Path) -> dict[str, Any]:
    files = {
        "manifest": "manifest.json",
        "voices": "voices.json",
        "drum_kits": "drum_kits.json",
        "megavoices": "megavoice_maps.json",
        "sart": "sart_articulations.json",
        "effects": "effects.json",
        "styles": "styles_and_multipads.json",
        "harmony_and_vh": "harmony_and_vh.json",
        "midi_protocol": "midi_protocol.json",
    }
    loaded: dict[str, Any] = {}
    for key, filename in files.items():
        path = db_dir / filename
        if path.is_file():
            loaded[key] = json.loads(path.read_text(encoding="utf-8"))
        else:
            loaded[key] = [] if key in ("voices", "drum_kits", "megavoices") else {}
    return loaded


def _module_available(name: str) -> bool:
    try:
        __import__(name)
        return True
    except Exception:
        return False


def _get_store(request: Request) -> ProjectStore:
    return request.app.state.store


def _get_db(request: Request) -> dict[str, Any]:
    return request.app.state.yamaha_db


def _get_ws_manager(request: Request) -> ConnectionManager:
    return request.app.state.ws_manager


def _load_project_or_404(store: ProjectStore, project_id: str) -> dict[str, Any]:
    try:
        return store.get_project(project_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f"Project '{project_id}' not found.") from exc


def _progress_payload(
    project_id: str,
    phase: int,
    stage: str,
    percent: int,
    message: str,
    status: str = "running",
) -> dict[str, Any]:
    return {
        "project_id": project_id,
        "phase": phase,
        "stage": stage,
        "percent": max(0, min(100, int(percent))),
        "message": message,
        "status": status,
    }


def _populate_project_from_style(project: dict[str, Any], imported: dict[str, Any], indian_mode: bool = False) -> None:
    """Hydrate Phases 1..5 state cleanly from an imported `.sty` dict."""
    bpm = float(imported.get("bpm") or 120.0)
    ts_num = int(imported.get("time_sig_num") or 4)
    ts_denom = int(imported.get("time_sig_denom") or 4)
    total_bars = max(1, int(imported.get("total_bars") or 16))
    bar_dur_sec = (60.0 / bpm) * ts_num * (4.0 / ts_denom)
    bar_boundaries = [round(i * bar_dur_sec, 4) for i in range(total_bars + 1)]
    duration_sec = bar_boundaries[-1]

    project["phase1"].update(
        {
            "bpm": bpm,
            "time_sig_num": ts_num,
            "time_sig_denom": ts_denom,
            "beat1_offset_sec": 0.0,
            "total_bars": total_bars,
            "duration_sec": round(duration_sec, 4),
            "key_sig_sf": int(imported.get("key_sig_sf") or 0),
            "key_sig_mi": int(imported.get("key_sig_mi") or 0),
            "key_label": str(imported.get("key_label") or "C Major"),
            "chords_per_bar": [
                {
                    "bar": b,
                    "start_sec": bar_boundaries[b],
                    "end_sec": bar_boundaries[b + 1],
                    "root": 0,
                    "root_name": "C",
                    "chord_type": "Maj",
                    "chord_type_id": 0,
                    "label": "C",
                    "confidence": 1.0,
                    "bass_note": 0,
                }
                for b in range(total_bars)
            ],
            "beat_times_sec": [
                round(i * (60.0 / bpm) * (4.0 / ts_denom), 4)
                for i in range(total_bars * ts_num)
            ],
            "bar_boundaries_sec": bar_boundaries,
            "energy_per_bar": [0.65] * total_bars,
            "engine_used": "sff2_import",
        }
    )
    project["phase2"]["indian_percussion_mode"] = indian_mode
    project["phase2"]["vocals_removed"] = True
    project["phase2"]["engine_used"] = "sff2_import"

    sec_notes_map: dict[str, dict[str, list[dict[str, Any]]]] = {
        name: {} for name in CANONICAL_MUSICAL_SECTIONS
    }
    imported_secs = {str(s.get("name")): s for s in imported.get("sections") or [] if isinstance(s, dict)}
    sections_p3: list[dict[str, Any]] = []
    cursor_bar = 0
    for name in CANONICAL_MUSICAL_SECTIONS:
        sec_data = imported_secs.get(name)
        bars = max(1, int(sec_data.get("bars") or 1)) if sec_data else (1 if name.startswith("Fill In") else 4)
        start_bar = int(sec_data.get("start_bar", cursor_bar)) if sec_data else cursor_bar
        sections_p3.append(
            {
                "name": name,
                "start_bar": start_bar,
                "bars": bars,
                "energy_label": "high" if name in ("Main C", "Main D") else ("low" if name.startswith("Intro") else "medium"),
                "confidence": 1.0,
            }
        )
        if sec_data and isinstance(sec_data.get("notes_by_channel"), dict):
            sec_notes_map[name] = sec_data["notes_by_channel"]
        elif isinstance((imported.get("notes_by_channel") or {}).get(name), dict):
            sec_notes_map[name] = imported["notes_by_channel"][name]
        cursor_bar = max(cursor_bar + bars, start_bar + bars)

    project["phase3"]["sections"] = sections_p3
    project["phase3"]["genre"] = "indian_devotional" if indian_mode else "worship_ballad"
    project["phase3"]["advisor_source"] = "sff2_import"
    project["phase4"]["section_notes"] = sec_notes_map

    # Flatten CASM segment rules cleanly if present.
    casm_rules: list[dict[str, Any]] = []
    casm_segments = imported.get("casm_segments") or []
    if casm_segments and isinstance(casm_segments[0], dict):
        casm_rules = casm_segments[0].get("rules") or []

    project["phase5"].update(
        {
            "genre": "indian_devotional" if indian_mode else "worship_ballad",
            "channels": imported.get("channels") or [],
            "casm_rules": casm_rules,
            "ots_presets": imported.get("ots_presets") or [],
            "style_dynamics": 100,
        }
    )


def _slice_notes_to_section(
    notes: list[dict[str, Any]],
    start_bar: int,
    bars: int,
    tpb: int,
) -> list[dict[str, Any]]:
    """Extract notes falling inside ``[start_bar, start_bar + bars)`` into section-relative ticks."""
    sec_start = start_bar * tpb
    sec_end = (start_bar + bars) * tpb
    sliced: list[dict[str, Any]] = []
    for n in notes:
        s = int(n.get("start_tick", 0))
        e = int(n.get("end_tick", s + 120))
        if s >= sec_start and s < sec_end:
            rel_s = s - sec_start
            rel_e = min(sec_end - sec_start - 1, max(rel_s + 20, e - sec_start))
            item = dict(n)
            item["start_tick"] = rel_s
            item["end_tick"] = rel_e
            item["bar"] = int(rel_s // tpb) if tpb > 0 else 0
            sliced.append(item)
    return sliced


def _loop_or_slice_notes(
    notes: list[dict[str, Any]],
    start_bar: int,
    bars: int,
    total_bars: int,
    tpb: int,
) -> list[dict[str, Any]]:
    """Slice requested bar window; if empty and song has notes, wrap to a valid bar window."""
    sliced = _slice_notes_to_section(notes, start_bar, bars, tpb)
    if sliced or not notes or total_bars <= 0:
        return sliced
    wrapped_start = start_bar % max(1, total_bars)
    return _slice_notes_to_section(notes, wrapped_start, min(bars, max(1, total_bars - wrapped_start)), tpb)


def create_app(
    *,
    storage_dir: Optional[Path] = None,
    db_dir: Optional[Path] = None,
    samples_dir: Optional[Path] = None,
    frontend_dist_dir: Optional[Path] = None,
) -> FastAPI:
    resolved_storage = storage_dir or DEFAULT_STORAGE_DIR
    resolved_db = db_dir or DB_DIR
    resolved_samples = samples_dir or SAMPLES_DIR
    resolved_frontend = frontend_dist_dir or FRONTEND_DIST_DIR

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.yamaha_db = _load_yamaha_db(resolved_db)
        app.state.db_dir = resolved_db
        app.state.samples_dir = resolved_samples
        app.state.store = ProjectStore(resolved_storage)
        app.state.ws_manager = ConnectionManager()
        yield

    app = FastAPI(
        title="PSR-SX920 Style Studio API",
        version=APP_VERSION,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # ------------------------------------------------------------------
    # WebSocket Progress Hub
    # ------------------------------------------------------------------

    @app.websocket("/ws/projects/{project_id}")
    async def project_ws(websocket: WebSocket, project_id: str) -> None:
        mgr = app.state.ws_manager
        await mgr.connect(project_id, websocket)
        try:
            await websocket.send_json(
                _progress_payload(project_id, 0, "connected", 0, "Connected to progress stream.", status="idle")
            )
            while True:
                msg = await websocket.receive_text()
                if msg == "ping":
                    await websocket.send_text("pong")
        except WebSocketDisconnect:
            mgr.disconnect(project_id, websocket)
        except Exception:
            mgr.disconnect(project_id, websocket)

    # ------------------------------------------------------------------
    # Health & Reference DB Endpoints
    # ------------------------------------------------------------------

    @app.get("/api/health")
    async def health(request: Request) -> dict[str, Any]:
        db = _get_db(request)
        sdir: Path = request.app.state.samples_dir
        samples_count = len(list(sdir.glob("*.sty"))) if sdir.is_dir() else 0
        return {
            "status": "ok",
            "version": APP_VERSION,
            "yamaha_voices": len(db.get("voices") or []),
            "yamaha_drum_kits": len(db.get("drum_kits") or []),
            "ffmpeg_available": shutil.which("ffmpeg") is not None,
            "demucs_available": _module_available("demucs"),
            "basic_pitch_onnx_available": find_basic_pitch_onnx_path() is not None,
            "samples_count": samples_count,
        }

    @app.get("/api/yamaha/manifest")
    async def yamaha_manifest(request: Request) -> dict[str, Any]:
        return _get_db(request).get("manifest") or {}

    @app.get("/api/yamaha/voices")
    async def yamaha_voices(
        request: Request,
        q: Optional[str] = Query(default=None),
        category: Optional[str] = Query(default=None),
        voice_type: Optional[str] = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        voices: list[dict[str, Any]] = _get_db(request).get("voices") or []
        filtered = voices
        if q:
            needle = q.strip().lower()
            filtered = [
                v for v in filtered
                if needle in str(v.get("name", "")).lower()
                or needle in str(v.get("category", "")).lower()
                or needle in str(v.get("bank_label", "")).lower()
            ]
        if category:
            cat_l = category.strip().lower()
            filtered = [v for v in filtered if str(v.get("category", "")).lower() == cat_l]
        if voice_type:
            vt_l = voice_type.strip().lower()
            filtered = [v for v in filtered if str(v.get("voice_type", "")).lower() == vt_l]
        total = len(filtered)
        return {
            "total": total,
            "limit": limit,
            "offset": offset,
            "items": filtered[offset : offset + limit],
        }

    @app.get("/api/yamaha/drum-kits")
    async def yamaha_drum_kits(
        request: Request,
        q: Optional[str] = Query(default=None),
    ) -> dict[str, Any]:
        kits: list[dict[str, Any]] = _get_db(request).get("drum_kits") or []
        filtered = kits
        if q:
            needle = q.strip().lower()
            filtered = [
                k for k in filtered
                if needle in str(k.get("name", "")).lower()
                or needle in str(k.get("category", "")).lower()
                or needle in str(k.get("bank_label", "")).lower()
            ]
        return {"total": len(filtered), "items": filtered}

    @app.get("/api/yamaha/megavoices")
    async def yamaha_megavoices(request: Request) -> list[dict[str, Any]]:
        return _get_db(request).get("megavoices") or []

    @app.get("/api/yamaha/sart")
    async def yamaha_sart(request: Request) -> dict[str, Any]:
        return _get_db(request).get("sart") or {}

    @app.get("/api/yamaha/effects")
    async def yamaha_effects(request: Request) -> dict[str, Any]:
        return _get_db(request).get("effects") or {}

    @app.get("/api/yamaha/styles")
    async def yamaha_styles(request: Request) -> dict[str, Any]:
        return _get_db(request).get("styles") or {}

    @app.get("/api/yamaha/midi-protocol")
    async def yamaha_midi_protocol(request: Request) -> dict[str, Any]:
        return _get_db(request).get("midi_protocol") or {}

    # ------------------------------------------------------------------
    # Sample `.S920.sty` Endpoints
    # ------------------------------------------------------------------

    @app.get("/api/samples")
    async def list_samples(request: Request) -> dict[str, Any]:
        sdir: Path = request.app.state.samples_dir
        items: list[dict[str, Any]] = []
        if sdir.is_dir():
            for path in sorted(sdir.glob("*.sty")):
                items.append(
                    {
                        "filename": path.name,
                        "name": path.stem.replace(".S920", "").replace("_", " "),
                        "size_bytes": path.stat().st_size,
                        "url": f"/api/samples/{path.name}",
                    }
                )
        return {"items": items}

    @app.get("/api/samples/{filename}")
    async def download_sample(request: Request, filename: str) -> FileResponse:
        if filename != Path(filename).name or "/" in filename or "\\" in filename or ".." in filename:
            raise HTTPException(status_code=400, detail="Invalid sample filename.")
        if not filename.lower().endswith(".sty"):
            raise HTTPException(status_code=400, detail="Only .sty sample files are served.")
        sdir: Path = request.app.state.samples_dir.resolve()
        target = (sdir / filename).resolve()
        if target.parent != sdir or not target.is_file():
            raise HTTPException(status_code=404, detail=f"Sample '{filename}' not found.")
        return FileResponse(
            path=str(target),
            media_type="application/octet-stream",
            filename=target.name,
        )

    # ------------------------------------------------------------------
    # Project CRUD & Ingest
    # ------------------------------------------------------------------

    @app.post("/api/projects", status_code=201)
    async def create_project(request: Request) -> dict[str, Any]:
        store = _get_store(request)
        sdir: Path = request.app.state.samples_dir
        content_type = (request.headers.get("content-type") or "").lower()

        if "multipart/form-data" in content_type:
            form = await request.form()
            upload = form.get("file")
            if upload is None or not hasattr(upload, "filename") or not hasattr(upload, "read"):
                raise HTTPException(status_code=400, detail="Multipart request must include a 'file' upload.")
            raw_filename = Path(str(upload.filename or "upload.wav")).name
            ext = Path(raw_filename).suffix.lower()
            requested_name = str(form.get("name") or Path(raw_filename).stem).strip() or "Untitled Style"
            data = await upload.read()
            if not data:
                raise HTTPException(status_code=400, detail="Uploaded file is empty.")

            if ext in SUPPORTED_AUDIO_EXTENSIONS:
                project = store.create_project(
                    name=requested_name,
                    source_type="audio",
                    source_filename=raw_filename,
                )
                pdir = store.project_dir(project["id"])
                raw_path = pdir / "source" / f"upload{ext}"
                raw_path.write_bytes(data)
                wav_path = pdir / "source" / "source.wav"
                try:
                    info = await run_in_threadpool(ingest_audio_file, raw_path, wav_path)
                except Exception as exc:
                    store.delete_project(project["id"])
                    raise HTTPException(status_code=400, detail=f"Failed to ingest audio file: {exc}") from exc
                project["audio_wav_path"] = info["wav_path"]
                project["phase1"]["duration_sec"] = info["duration_sec"]
                store.save_project(project)
                return project

            if ext in (".mid", ".midi"):
                project = store.create_project(
                    name=requested_name,
                    source_type="midi",
                    source_filename=raw_filename,
                )
                pdir = store.project_dir(project["id"])
                mid_path = pdir / "source" / raw_filename
                mid_path.write_bytes(data)
                try:
                    imported = await run_in_threadpool(import_midi_file, mid_path)
                except Exception as exc:
                    store.delete_project(project["id"])
                    raise HTTPException(status_code=400, detail=f"Failed to import MIDI file: {exc}") from exc
                project["phase1"].update(
                    {
                        "bpm": imported["bpm"],
                        "time_sig_num": imported["time_sig_num"],
                        "time_sig_denom": imported["time_sig_denom"],
                        "key_sig_sf": imported["key_sig_sf"],
                        "key_sig_mi": imported["key_sig_mi"],
                        "key_label": imported["key_label"],
                        "total_bars": imported["total_bars"],
                        "duration_sec": imported["duration_sec"],
                        "engine_used": "midi_import",
                    }
                )
                # Map imported MIDI channels into 8..15 slots inside Main A.
                main_a: dict[str, list[dict[str, Any]]] = {}
                for ch_str, nlist in (imported.get("channels") or {}).items():
                    ch_num = int(ch_str)
                    dest = ch_num if 8 <= ch_num <= 15 else (8 + (ch_num % 8))
                    main_a.setdefault(str(dest), []).extend(nlist)
                project["phase4"]["section_notes"]["Main A"] = main_a
                store.save_project(project)
                return project

            if ext == ".sty":
                project = store.create_project(
                    name=requested_name,
                    source_type="sty",
                    source_filename=raw_filename,
                )
                pdir = store.project_dir(project["id"])
                sty_path = pdir / "source" / raw_filename
                sty_path.write_bytes(data)
                try:
                    imported = await run_in_threadpool(import_style_file, sty_path)
                except Exception as exc:
                    store.delete_project(project["id"])
                    raise HTTPException(status_code=400, detail=f"Failed to import .sty file: {exc}") from exc
                _populate_project_from_style(project, imported)
                store.save_project(project)
                return project

            raise HTTPException(
                status_code=400,
                detail=f"Unsupported file extension '{ext}'. Supported: audio, .mid, .sty.",
            )

        # JSON payload: demo or youtube_url
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Expected multipart upload or JSON body.") from exc

        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="JSON body must be an object.")

        demo_key = body.get("demo")
        youtube_url = body.get("youtube_url")

        if demo_key:
            spec = DEMO_SAMPLES.get(str(demo_key))
            if spec is None:
                raise HTTPException(
                    status_code=400,
                    detail=f"Unknown demo '{demo_key}'. Valid options: {sorted(DEMO_SAMPLES.keys())}.",
                )
            sample_filename, default_title, indian_mode = spec
            sample_path = sdir / sample_filename
            if not sample_path.is_file():
                raise HTTPException(status_code=404, detail=f"Demo sample file '{sample_filename}' missing.")
            project = store.create_project(
                name=str(body.get("name") or default_title),
                source_type="demo",
                source_filename=sample_filename,
            )
            pdir = store.project_dir(project["id"])
            copied_sty = pdir / "source" / sample_filename
            shutil.copy2(sample_path, copied_sty)
            imported = await run_in_threadpool(import_style_file, copied_sty)
            _populate_project_from_style(project, imported, indian_mode=indian_mode)
            # Demo projects arrive pre-seeded through Phase 5 so users can edit or immediately compile Phase 6.
            for p in range(1, 6):
                project["approved_phases"][str(p)] = True
            project["current_phase"] = 6
            store.save_project(project)
            return project

        if youtube_url:
            project = store.create_project(
                name=str(body.get("name") or "YouTube Import"),
                source_type="youtube",
                source_filename=str(youtube_url),
            )
            pdir = store.project_dir(project["id"])
            try:
                info = await run_in_threadpool(ingest_youtube_url, str(youtube_url), pdir / "source")
            except ValueError as exc:
                store.delete_project(project["id"])
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            except RuntimeError as exc:
                store.delete_project(project["id"])
                raise HTTPException(status_code=502, detail=str(exc)) from exc
            project["audio_wav_path"] = info["wav_path"]
            project["name"] = str(body.get("name") or info.get("title") or project["name"])
            project["phase1"]["duration_sec"] = info.get("duration_sec", 0.0)
            store.save_project(project)
            return project

        raise HTTPException(
            status_code=400,
            detail="Provide multipart 'file', JSON 'youtube_url', or JSON 'demo'.",
        )

    @app.get("/api/projects")
    async def list_projects(request: Request) -> dict[str, Any]:
        store = _get_store(request)
        items = [store.summarize(p) for p in store.list_projects()]
        return {"items": items}

    @app.get("/api/projects/{project_id}")
    async def get_project(request: Request, project_id: str) -> dict[str, Any]:
        return _load_project_or_404(_get_store(request), project_id)

    @app.get("/api/projects/{project_id}/audio.wav")
    async def get_project_audio_wav(request: Request, project_id: str) -> FileResponse:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        wav_path = project.get("audio_wav_path")
        if not wav_path:
            raise HTTPException(status_code=404, detail="Project has no ingested audio WAV yet.")
        source_dir = (store.project_dir(project_id) / "source").resolve()
        target = Path(wav_path).resolve()
        if not target.is_relative_to(source_dir) or target.suffix.lower() != ".wav":
            raise HTTPException(status_code=403, detail="Invalid project audio path.")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="Project audio WAV file not found.")
        return FileResponse(path=str(target), media_type="audio/wav", filename="audio.wav")

    @app.delete("/api/projects/{project_id}")
    async def delete_project(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        try:
            deleted = store.delete_project(project_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail=f"Project '{project_id}' not found.")
        return {"deleted": True, "id": project_id}

    # ------------------------------------------------------------------
    # Phase 1: Audio Analysis (BPM, Meter, Beats, Chords, Key, Waveform)
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase1/analyze")
    async def phase1_analyze(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        mgr = _get_ws_manager(request)
        project = _load_project_or_404(store, project_id)
        wav_path = project.get("audio_wav_path")

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        if not wav_path or not Path(wav_path).is_file():
            if project.get("source_type") in ("midi", "sty", "demo"):
                return {"project": project, "phase1": project["phase1"]}
            raise HTTPException(status_code=400, detail="Project has no ingested audio WAV to analyze.")

        await mgr.broadcast(project_id, _progress_payload(project_id, 1, "waveform", 15, "Computing waveform peaks..."))
        override_bpm = float(body["override_bpm"]) if body.get("override_bpm") else None
        override_meter = None
        if body.get("override_meter") and isinstance(body["override_meter"], (list, tuple)) and len(body["override_meter"]) == 2:
            override_meter = (int(body["override_meter"][0]), int(body["override_meter"][1]))

        peaks = await run_in_threadpool(compute_waveform_peaks, wav_path, 512)
        await mgr.broadcast(project_id, _progress_payload(project_id, 1, "beats", 50, "Detecting tempo, meter & beats..."))
        tempo_res = await run_in_threadpool(analyze_tempo_meter_beats, wav_path, override_bpm, override_meter)
        await mgr.broadcast(project_id, _progress_payload(project_id, 1, "chords", 80, "Analyzing chords & key..."))
        chord_res = await run_in_threadpool(
            detect_chords_and_key,
            wav_path,
            tempo_res["bar_boundaries_sec"],
            tempo_res["bpm"],
        )

        project["phase1"].update(
            {
                **tempo_res,
                **chord_res,
                "waveform_peaks": peaks,
            }
        )
        invalidate_from(project, 1)
        project["current_phase"] = 1
        store.save_project(project)
        await mgr.broadcast(project_id, _progress_payload(project_id, 1, "done", 100, "Phase 1 analysis complete.", status="complete"))
        return {"project": project, "phase1": project["phase1"]}

    @app.put("/api/projects/{project_id}/phase1/approve")
    async def phase1_approve(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        editable_keys = (
            "bpm",
            "time_sig_num",
            "time_sig_denom",
            "beat1_offset_sec",
            "key_sig_sf",
            "key_sig_mi",
            "key_label",
            "chords_per_bar",
            "bar_boundaries_sec",
            "total_bars",
        )
        for key in editable_keys:
            if key in body and body[key] is not None:
                project["phase1"][key] = body[key]

        invalidate_from(project, 2)
        project["approved_phases"]["1"] = True
        project["current_phase"] = 2
        store.save_project(project)
        return project

    # ------------------------------------------------------------------
    # Phase 2: Stem Separation & Indian Percussion Extraction
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase2/separate")
    async def phase2_separate(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        mgr = _get_ws_manager(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 2)

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        mode = str(body.get("mode") or "fast").lower()
        if mode not in ("fast", "demucs"):
            raise HTTPException(status_code=400, detail="mode must be 'fast' or 'demucs'.")
        indian_mode = bool(body.get("indian_percussion_mode", False))

        wav_path = project.get("audio_wav_path")
        if not wav_path or not Path(wav_path).is_file():
            raise HTTPException(status_code=400, detail="No audio WAV available for stem separation.")

        stems_dir = store.project_dir(project_id) / "stems"
        loop = asyncio.get_running_loop()

        def _cb(stage: str, percent: int, message: str) -> None:
            mgr.broadcast_from_thread(loop, project_id, _progress_payload(project_id, 2, stage, percent, message))

        result = await run_in_threadpool(
            separate_stems,
            wav_path,
            stems_dir,
            mode,
            indian_mode,
            _cb,
            request.app.state.db_dir,
        )

        # Attach safe API download URLs alongside local filesystem paths.
        stems_out: dict[str, Any] = {}
        for sname, meta in (result.get("stems") or {}).items():
            stems_out[sname] = {
                **meta,
                "url": f"/api/projects/{project_id}/stems/{sname}.wav",
            }

        project["phase2"].update(
            {
                "mode": mode,
                "indian_percussion_mode": indian_mode,
                "stems": stems_out,
                "indian_perc_events": result.get("indian_perc_events") or [],
                "vocals_removed": bool(result.get("vocals_removed", True)),
                "engine_used": str(result.get("engine_used") or ""),
            }
        )
        invalidate_from(project, 2)
        project["approved_phases"]["1"] = True
        project["current_phase"] = 2
        store.save_project(project)
        await mgr.broadcast(project_id, _progress_payload(project_id, 2, "done", 100, "Stem separation finished.", status="complete"))
        return {"project": project, "phase2": project["phase2"]}

    @app.get("/api/projects/{project_id}/stems/{stem_name}.wav")
    async def get_stem_wav(request: Request, project_id: str, stem_name: str) -> FileResponse:
        if stem_name not in _STEM_WHITELIST:
            raise HTTPException(status_code=400, detail=f"Invalid stem name '{stem_name}'.")
        store = _get_store(request)
        _load_project_or_404(store, project_id)
        stems_dir = (store.project_dir(project_id) / "stems").resolve()
        target = (stems_dir / f"{stem_name}.wav").resolve()
        if target.parent != stems_dir or not target.is_file():
            raise HTTPException(status_code=404, detail=f"Stem '{stem_name}.wav' not generated yet.")
        return FileResponse(path=str(target), media_type="audio/wav", filename=f"{stem_name}.wav")

    @app.put("/api/projects/{project_id}/phase2/approve")
    async def phase2_approve(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 2)
        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass
        if "indian_percussion_mode" in body:
            project["phase2"]["indian_percussion_mode"] = bool(body["indian_percussion_mode"])

        invalidate_from(project, 3)
        project["approved_phases"]["2"] = True
        project["current_phase"] = 3
        store.save_project(project)
        return project

    # ------------------------------------------------------------------
    # Phase 3: Song Section Detection (All 15 Canonical Yamaha Sections)
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase3/detect-sections")
    async def phase3_detect_sections(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 3)

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        p1 = project["phase1"]
        p2 = project["phase2"]
        bpm = float(p1.get("bpm") or 120.0)
        ts_num = int(p1.get("time_sig_num") or 4)
        ts_denom = int(p1.get("time_sig_denom") or 4)
        total_bars = max(1, int(p1.get("total_bars") or len(p1.get("energy_per_bar") or []) or 16))
        energy = list(p1.get("energy_per_bar") or ([0.5] * total_bars))
        gemini_key = body.get("gemini_api_key") or None
        genre_hint = body.get("genre_hint") or None

        genre = detect_genre(
            bpm,
            ts_num,
            ts_denom,
            indian_mode=bool(p2.get("indian_percussion_mode", False)),
            hint=genre_hint,
        )
        sections = await run_in_threadpool(
            suggest_sections,
            energy,
            total_bars,
            ts_num,
            ts_denom,
            bpm,
            p1.get("chords_per_bar"),
            gemini_key,
        )
        advisor_source = str((sections[0] if sections else {}).get("advisor_source") or "heuristic")

        project["phase3"] = {
            "sections": sections,
            "genre": genre,
            "advisor_source": advisor_source,
        }
        invalidate_from(project, 3)
        project["approved_phases"]["1"] = True
        project["approved_phases"]["2"] = True
        project["current_phase"] = 3
        store.save_project(project)
        return {"project": project, "phase3": project["phase3"]}

    @app.put("/api/projects/{project_id}/phase3/approve")
    async def phase3_approve(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 3)

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        if isinstance(body.get("sections"), list):
            by_name = {
                str(s.get("name")): s for s in body["sections"] if isinstance(s, dict) and s.get("name")
            }
            if "Break" in by_name and "Fill In BA" not in by_name:
                raise HTTPException(
                    status_code=400,
                    detail="Section marker 'Break' is invalid in Yamaha SFF2; use 'Fill In BA'.",
                )
            normalized: list[dict[str, Any]] = []
            for cname in CANONICAL_MUSICAL_SECTIONS:
                src = by_name.get(cname) or {}
                normalized.append(
                    {
                        "name": cname,
                        "start_bar": max(0, int(src.get("start_bar", 0))),
                        "bars": max(1, min(16, int(src.get("bars", 1 if cname.startswith("Fill In") else 4)))),
                        "energy_label": str(src.get("energy_label") or "medium"),
                        "confidence": float(src.get("confidence") or 1.0),
                    }
                )
            project["phase3"]["sections"] = normalized

        if body.get("genre"):
            project["phase3"]["genre"] = str(body["genre"])

        invalidate_from(project, 4)
        project["approved_phases"]["3"] = True
        project["current_phase"] = 4
        store.save_project(project)
        return project

    # ------------------------------------------------------------------
    # Phase 4: Stem-to-MIDI Transcription, Quantization & Grid Editing
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase4/transcribe")
    async def phase4_transcribe(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        mgr = _get_ws_manager(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 4)

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        p1 = project["phase1"]
        p2 = project["phase2"]
        p3 = project["phase3"]

        q_grid = str(body.get("quantize_grid") or "1/16")
        q_strength = max(0.0, min(1.0, float(body.get("quantize_strength", 0.85))))
        swing = max(0.0, min(0.75, float(body.get("swing", 0.0))))
        ref_root = max(0, min(11, int(body.get("ref_chord_root", 0))))
        ref_type = str(body.get("ref_chord_type") or "Maj")
        use_onnx = bool(body.get("use_onnx", True))

        ts_num = int(p1.get("time_sig_num") or 4)
        ts_denom = int(p1.get("time_sig_denom") or 4)
        bar_bounds = list(p1.get("bar_boundaries_sec") or [])
        total_bars = max(1, int(p1.get("total_bars") or max(1, len(bar_bounds) - 1)))
        tpb = ticks_per_bar(ts_num, ts_denom, DEFAULT_PPQ)

        stems_meta = p2.get("stems") or {}
        stem_wavs = {
            name: meta["path"]
            for name, meta in stems_meta.items()
            if isinstance(meta, dict) and meta.get("path") and Path(meta["path"]).is_file()
        }
        indian_mode = bool(p2.get("indian_percussion_mode", False))

        # Transcribe each stem once across full song timeline.
        await mgr.broadcast(project_id, _progress_payload(project_id, 4, "drums", 20, "Transcribing drum & percussion stems..."))
        raw_ch_notes: dict[int, list[dict[str, Any]]] = {ch: [] for ch in range(8, 16)}

        drum_notes = await run_in_threadpool(
            transcribe_drum_stem,
            stem_wavs,
            bar_bounds,
            ts_num,
            ts_denom,
            DEFAULT_PPQ,
            indian_mode,
            p2.get("indian_perc_events") or None,
        )
        for dn in drum_notes:
            pitch = int(dn.get("pitch", 36))
            if pitch in (45, 47, 48, 49, 51, 54, 68, 69) and not indian_mode:
                raw_ch_notes[9].append(dn)
            else:
                raw_ch_notes[8].append(dn)

        melodic_targets = [
            ("bass", 10, True, "bass"),
            ("guitar", 11, False, "chord"),
            ("piano", 12, False, "chord"),
            ("other", 13, False, "pad"),
        ]
        for idx, (stem_name, ch, mono, role) in enumerate(melodic_targets):
            wav_p = stem_wavs.get(stem_name)
            if not wav_p:
                continue
            pct = 35 + idx * 14
            await mgr.broadcast(project_id, _progress_payload(project_id, 4, stem_name, pct, f"Transcribing {stem_name} stem..."))
            notes = await run_in_threadpool(
                transcribe_melodic_stem,
                wav_p,
                bar_bounds,
                ts_num,
                ts_denom,
                DEFAULT_PPQ,
                mono,
                use_onnx,
            )
            norm_notes = normalize_notes_to_c(notes, source_root=ref_root, source_type=ref_type, role=role)
            raw_ch_notes[ch] = norm_notes

        # Populate Phrase 1 (Ch 15) & Phrase 2 (Ch 16) from high-register guitar/piano/other hints.
        raw_ch_notes[14] = [dict(n) for n in raw_ch_notes[12] if int(n.get("pitch", 0)) >= 64][:256]
        raw_ch_notes[15] = [dict(n) for n in raw_ch_notes[13] if int(n.get("pitch", 0)) >= 64][:256]

        # Slice & quantize per canonical section.
        await mgr.broadcast(project_id, _progress_payload(project_id, 4, "quantize", 92, "Quantizing sections..."))
        section_notes: dict[str, dict[str, list[dict[str, Any]]]] = {}
        for sec in p3.get("sections") or []:
            sname = str(sec.get("name"))
            if sname not in CANONICAL_MUSICAL_SECTIONS:
                continue
            sbar = int(sec.get("start_bar", 0))
            bars = max(1, int(sec.get("bars", 1)))
            sec_len = bars * tpb
            sec_map: dict[str, list[dict[str, Any]]] = {}
            for ch in range(8, 16):
                sliced = _loop_or_slice_notes(raw_ch_notes[ch], sbar, bars, total_bars, tpb)
                if sliced:
                    sec_map[str(ch)] = quantize_and_swing(
                        sliced,
                        ppq=DEFAULT_PPQ,
                        grid=q_grid,
                        strength=q_strength,
                        swing=swing,
                        section_length_ticks=sec_len,
                    )
            section_notes[sname] = sec_map

        mix_estimates = {
            sname: extract_mix_params(meta)
            for sname, meta in stems_meta.items()
            if isinstance(meta, dict)
        }

        project["phase4"].update(
            {
                "quantize_grid": q_grid,
                "quantize_strength": q_strength,
                "swing": swing,
                "ref_chord_root": ref_root,
                "ref_chord_type": ref_type,
                "use_onnx": use_onnx,
                "section_notes": section_notes,
                "mix_estimates": mix_estimates,
            }
        )
        invalidate_from(project, 4)
        project["approved_phases"]["1"] = True
        project["approved_phases"]["2"] = True
        project["approved_phases"]["3"] = True
        project["current_phase"] = 4
        store.save_project(project)
        await mgr.broadcast(project_id, _progress_payload(project_id, 4, "done", 100, "Transcription complete.", status="complete"))
        return {"project": project, "phase4": project["phase4"]}

    def _apply_phase4_edits(project: dict[str, Any], body: dict[str, Any]) -> None:
        p1 = project["phase1"]
        p3 = project["phase3"]
        ts_num = int(p1.get("time_sig_num") or 4)
        ts_denom = int(p1.get("time_sig_denom") or 4)
        tpb = ticks_per_bar(ts_num, ts_denom, DEFAULT_PPQ)
        bars_by_sec = {
            str(s.get("name")): max(1, int(s.get("bars", 1)))
            for s in p3.get("sections") or []
            if isinstance(s, dict)
        }

        for key in ("quantize_grid", "quantize_strength", "swing", "ref_chord_root", "ref_chord_type", "chord_overrides"):
            if key in body and body[key] is not None:
                project["phase4"][key] = body[key]

        q_grid = str(project["phase4"].get("quantize_grid") or "1/16")
        q_strength = float(body.get("apply_quantize_strength", 0.0))
        swing = float(project["phase4"].get("swing") or 0.0)

        if isinstance(body.get("section_notes"), dict):
            sec_notes = project["phase4"].setdefault("section_notes", {})
            for sname, ch_dict in body["section_notes"].items():
                if sname not in CANONICAL_MUSICAL_SECTIONS or not isinstance(ch_dict, dict):
                    continue
                sec_len = bars_by_sec.get(sname, 1 if sname.startswith("Fill In") else 4) * tpb
                cleaned_ch_map: dict[str, list[dict[str, Any]]] = {}
                for ch_k, nlist in ch_dict.items():
                    if not isinstance(nlist, list):
                        continue
                    cleaned_ch_map[str(ch_k)] = quantize_and_swing(
                        nlist,
                        ppq=DEFAULT_PPQ,
                        grid=q_grid,
                        strength=q_strength,
                        swing=swing,
                        section_length_ticks=sec_len,
                    )
                sec_notes[sname] = cleaned_ch_map

    @app.put("/api/projects/{project_id}/phase4/edit")
    async def phase4_edit(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 4)
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Expected JSON object.")
        _apply_phase4_edits(project, body)
        invalidate_from(project, 5)
        project["approved_phases"]["4"] = False
        store.save_project(project)
        return {"project": project, "phase4": project["phase4"]}

    @app.put("/api/projects/{project_id}/phase4/approve")
    async def phase4_approve(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 4)
        try:
            body = await request.json()
            if isinstance(body, dict):
                _apply_phase4_edits(project, body)
        except Exception:
            pass
        invalidate_from(project, 5)
        project["approved_phases"]["4"] = True
        project["current_phase"] = 5
        store.save_project(project)
        return project

    # ------------------------------------------------------------------
    # Phase 5: PSR-SX920 Voicing, CASM, Effects & OTS 1–4
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase5/suggest")
    async def phase5_suggest(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 5)

        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        p1 = project["phase1"]
        p2 = project["phase2"]
        p3 = project["phase3"]
        indian_mode = bool(body.get("indian_percussion_mode", p2.get("indian_percussion_mode", False)))
        genre = str(
            body.get("genre")
            or detect_genre(
                float(p1.get("bpm") or 120.0),
                int(p1.get("time_sig_num") or 4),
                int(p1.get("time_sig_denom") or 4),
                indian_mode=indian_mode,
                hint=p3.get("genre"),
            )
        )
        gemini_key = body.get("gemini_api_key") or None

        suggestion = await run_in_threadpool(
            suggest_voices_and_casm,
            genre,
            indian_mode,
            request.app.state.db_dir,
            gemini_key,
        )

        # Blend estimated stem mix levels gently if available.
        mix_est = (project.get("phase4") or {}).get("mix_estimates") or {}
        ch_to_stem = {8: "kick", 9: "cymbals_perc", 10: "bass", 11: "guitar", 12: "piano", 13: "other"}
        for ch_cfg in suggestion.get("channels") or []:
            stem_name = ch_to_stem.get(int(ch_cfg.get("channel", -1)))
            if stem_name and stem_name in mix_est:
                est = mix_est[stem_name]
                if est.get("pan") is not None:
                    ch_cfg["pan"] = int(est["pan"])

        project["phase5"] = {
            "genre": suggestion.get("genre", genre),
            "channels": suggestion.get("channels") or [],
            "casm_rules": suggestion.get("casm_rules") or [],
            "ots_presets": suggestion.get("ots_presets") or [],
            "effects": suggestion.get("effects") or {},
            "style_dynamics": int(suggestion.get("style_dynamics", 100)),
            "advisor_source": suggestion.get("advisor_source", "heuristic"),
        }
        invalidate_from(project, 5)
        for p in range(1, 5):
            project["approved_phases"][str(p)] = True
        project["current_phase"] = 5
        store.save_project(project)
        return {"project": project, "phase5": project["phase5"]}

    @app.put("/api/projects/{project_id}/phase5/approve")
    async def phase5_approve(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 5)
        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            pass

        for key in ("genre", "channels", "casm_rules", "ots_presets", "effects", "style_dynamics"):
            if key in body and body[key] is not None:
                project["phase5"][key] = body[key]

        invalidate_from(project, 6)
        project["approved_phases"]["5"] = True
        project["current_phase"] = 6
        store.save_project(project)
        return project

    # ------------------------------------------------------------------
    # Phase 6: Compile, Validate & Export (.S920.sty, .mid, .sxproj.json)
    # ------------------------------------------------------------------

    @app.post("/api/projects/{project_id}/phase6/compile")
    async def phase6_compile(request: Request, project_id: str) -> dict[str, Any]:
        store = _get_store(request)
        mgr = _get_ws_manager(request)
        project = _load_project_or_404(store, project_id)
        require_approved(project, 6)

        await mgr.broadcast(project_id, _progress_payload(project_id, 6, "compile", 35, "Compiling SFF2 style binary..."))
        exports_dir = store.project_dir(project_id) / "exports"
        result = await run_in_threadpool(
            compile_and_validate,
            project,
            exports_dir,
            request.app.state.db_dir,
        )
        report = result["validation_report"]

        project["phase6"] = {
            "validation_report": report,
            "last_compiled_sty_path": result["sty_path"],
            "last_compiled_mid_path": result["mid_path"],
            "last_compiled_sxproj_path": result["sxproj_path"],
            "compiled_at": result["compiled_at"],
        }
        project["approved_phases"]["6"] = bool(report.get("valid", False))
        project["current_phase"] = 6
        store.save_project(project)

        await mgr.broadcast(
            project_id,
            _progress_payload(
                project_id,
                6,
                "done",
                100,
                "Compiled & validated!" if report.get("valid") else "Compiled with validation errors.",
                status="complete" if report.get("valid") else "error",
            ),
        )
        return {
            "project_id": project_id,
            "sty_filename": result["sty_filename"],
            "mid_filename": result["mid_filename"],
            "sxproj_filename": result["sxproj_filename"],
            "sty_size_bytes": result["sty_size_bytes"],
            "mid_size_bytes": result["mid_size_bytes"],
            "compiled_at": result["compiled_at"],
            "validation_report": report,
            "downloads": {
                "sty": f"/api/projects/{project_id}/export.sty",
                "mid": f"/api/projects/{project_id}/export.mid",
                "sxproj": f"/api/projects/{project_id}/export.sxproj.json",
            },
        }

    def _serve_export(store: ProjectStore, project_id: str, path_key: str, media_type: str) -> FileResponse:
        project = _load_project_or_404(store, project_id)
        require_approved(project, 6)
        fpath = (project.get("phase6") or {}).get(path_key)
        if not fpath or not Path(fpath).is_file():
            raise HTTPException(status_code=404, detail="Artifact not compiled yet; run Phase 6 compile first.")
        target = Path(fpath).resolve()
        exports_dir = (store.project_dir(project_id) / "exports").resolve()
        if target.parent != exports_dir:
            raise HTTPException(status_code=403, detail="Invalid export path.")
        return FileResponse(path=str(target), media_type=media_type, filename=target.name)

    @app.get("/api/projects/{project_id}/export.sty")
    async def export_sty(request: Request, project_id: str) -> FileResponse:
        return _serve_export(
            _get_store(request), project_id, "last_compiled_sty_path", "application/octet-stream"
        )

    @app.get("/api/projects/{project_id}/export.mid")
    async def export_mid(request: Request, project_id: str) -> FileResponse:
        return _serve_export(
            _get_store(request), project_id, "last_compiled_mid_path", "audio/midi"
        )

    @app.get("/api/projects/{project_id}/export.sxproj.json")
    async def export_sxproj(request: Request, project_id: str) -> FileResponse:
        return _serve_export(
            _get_store(request), project_id, "last_compiled_sxproj_path", "application/json"
        )

    # ------------------------------------------------------------------
    # Optional SPA Static Mount (`frontend/dist`)
    # ------------------------------------------------------------------

    if resolved_frontend.is_dir():
        from fastapi.staticfiles import StaticFiles

        dist_root = resolved_frontend.resolve()
        assets_dir = dist_root / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="frontend-assets")

        @app.get("/{full_path:path}")
        async def spa_fallback(full_path: str):
            # Ensure /api/* and /ws/* 404s remain JSON 404s, never index.html.
            if full_path == "api" or full_path.startswith("api/") or full_path.startswith("ws/"):
                return JSONResponse(status_code=404, content={"detail": "Not Found"})
            if full_path:
                candidate = (dist_root / full_path).resolve()
                if candidate.is_relative_to(dist_root) and candidate.is_file():
                    media_type, _ = mimetypes.guess_type(str(candidate))
                    return FileResponse(path=str(candidate), media_type=media_type or "application/octet-stream")
            index_file = dist_root / "index.html"
            if index_file.is_file():
                return FileResponse(path=str(index_file), media_type="text/html")
            return JSONResponse(status_code=404, content={"detail": "Not Found"})

    return app


app = create_app()
