"""Thread-safe persistent JSON project store with strict Phase 1..6 gating."""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import HTTPException

from app.models.schemas import CANONICAL_MUSICAL_SECTIONS

SourceType = Literal["audio", "youtube", "midi", "sty", "demo"]

REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_STORAGE_DIR = REPO_ROOT / "backend" / "storage" / "projects"

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def default_phase1_state() -> dict[str, Any]:
    return {
        "bpm": 120.0,
        "time_sig_num": 4,
        "time_sig_denom": 4,
        "beat1_offset_sec": 0.0,
        "total_bars": 0,
        "duration_sec": 0.0,
        "key_sig_sf": 0,
        "key_sig_mi": 0,
        "key_label": "C Major",
        "chords_per_bar": [],
        "waveform_peaks": {"mins": [], "maxs": [], "duration_sec": 0.0, "sample_rate": 44100, "channels": 2, "buckets": 512, "num_frames": 0},
        "beat_times_sec": [],
        "bar_boundaries_sec": [],
        "energy_per_bar": [],
    }


def default_phase2_state() -> dict[str, Any]:
    return {
        "mode": "fast",
        "indian_percussion_mode": False,
        "stems": {},
        "indian_perc_events": [],
        "vocals_removed": False,
        "engine_used": "",
    }


def default_phase3_state() -> dict[str, Any]:
    return {
        "sections": [
            {
                "name": name,
                "start_bar": 0,
                "bars": 1 if name.startswith("Fill In") else 4,
                "energy_label": "medium",
                "confidence": 0.0,
            }
            for name in CANONICAL_MUSICAL_SECTIONS
        ],
        "genre": "pop_rock",
        "advisor_source": "default",
    }


def default_phase4_state() -> dict[str, Any]:
    return {
        "quantize_grid": "1/16",
        "quantize_strength": 0.85,
        "swing": 0.0,
        "ref_chord_root": 0,
        "ref_chord_type": "Maj",
        "section_notes": {name: {} for name in CANONICAL_MUSICAL_SECTIONS},
        "chord_overrides": {},
        "use_onnx": True,
    }


def default_phase5_state() -> dict[str, Any]:
    return {
        "genre": "pop_rock",
        "channels": [],
        "casm_rules": [],
        "ots_presets": [],
        "effects": {
            "reverb": {"name": "Hall 1", "msb": 1, "lsb": 0, "return": 64},
            "chorus": {"name": "Chorus 1", "msb": 66, "lsb": 0, "return": 48},
            "variation": {"name": "Hall 1", "msb": 1, "lsb": 0, "return": 64, "connection": 1},
            "dsp": None,
        },
        "style_dynamics": 100,
    }


def default_phase6_state() -> dict[str, Any]:
    return {
        "validation_report": None,
        "last_compiled_sty_path": None,
        "last_compiled_mid_path": None,
        "last_compiled_sxproj_path": None,
        "compiled_at": None,
    }


def build_initial_project_state(
    *,
    project_id: str,
    name: str,
    source_type: SourceType,
    source_filename: Optional[str] = None,
    audio_wav_path: Optional[str] = None,
) -> dict[str, Any]:
    now = _utc_now_iso()
    return {
        "id": project_id,
        "name": name.strip() or "Untitled Style",
        "created_at": now,
        "updated_at": now,
        "source_type": source_type,
        "source_filename": source_filename,
        "audio_wav_path": audio_wav_path,
        "current_phase": 1,
        "approved_phases": {str(i): False for i in range(1, 7)},
        "phase1": default_phase1_state(),
        "phase2": default_phase2_state(),
        "phase3": default_phase3_state(),
        "phase4": default_phase4_state(),
        "phase5": default_phase5_state(),
        "phase6": default_phase6_state(),
    }


def require_approved(project: dict[str, Any], phase_num: int) -> None:
    """Raise HTTP 409 if any prerequisite phase strictly before ``phase_num`` is not approved."""
    if phase_num < 1 or phase_num > 6:
        raise ValueError(f"phase_num must be in 1..6, got {phase_num}")
    approved = project.get("approved_phases") or {}
    missing = [p for p in range(1, phase_num) if not bool(approved.get(str(p), False))]
    if missing:
        labels = ", ".join(f"Phase {p}" for p in missing)
        raise HTTPException(
            status_code=409,
            detail={
                "error": "phase_gate_blocked",
                "requested_phase": phase_num,
                "missing_approvals": missing,
                "message": f"Cannot run Phase {phase_num} before approving: {labels}.",
            },
        )


def invalidate_from(project: dict[str, Any], phase_num: int) -> dict[str, Any]:
    """Reset approval flags for ``phase_num`` through Phase 6 (inclusive)."""
    approved = project.setdefault("approved_phases", {str(i): False for i in range(1, 7)})
    for p in range(max(1, phase_num), 7):
        approved[str(p)] = False
    if phase_num <= 6:
        project["phase6"] = {
            **default_phase6_state(),
            **(project.get("phase6") or {}),
            "validation_report": None,
            "last_compiled_sty_path": None,
            "last_compiled_mid_path": None,
            "last_compiled_sxproj_path": None,
            "compiled_at": None,
        }
    return project


def validate_project_id(project_id: str) -> str:
    if not _SAFE_ID_RE.match(project_id):
        raise ValueError(f"Invalid project ID: {project_id!r}")
    return project_id


class ProjectStore:
    """Thread-safe filesystem JSON store under ``<base_dir>/<project_id>/project.json``."""

    def __init__(self, base_dir: Path | str = DEFAULT_STORAGE_DIR) -> None:
        self.base_dir = Path(base_dir).resolve()
        self.base_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()

    def project_dir(self, project_id: str) -> Path:
        safe_id = validate_project_id(project_id)
        target = (self.base_dir / safe_id).resolve()
        if target.parent != self.base_dir:
            raise ValueError(f"Project ID escapes storage directory: {project_id!r}")
        return target

    def _state_path(self, project_id: str) -> Path:
        return self.project_dir(project_id) / "project.json"

    def _atomic_write(self, path: Path, payload: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
        data = json.dumps(payload, indent=2, ensure_ascii=False)
        with tmp_path.open("w", encoding="utf-8") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)

    def create_project(
        self,
        *,
        name: str,
        source_type: SourceType,
        source_filename: Optional[str] = None,
        audio_wav_path: Optional[str] = None,
        project_id: Optional[str] = None,
    ) -> dict[str, Any]:
        with self._lock:
            pid = validate_project_id(project_id) if project_id else f"proj_{uuid.uuid4().hex[:12]}"
            pdir = self.project_dir(pid)
            pdir.mkdir(parents=True, exist_ok=True)
            (pdir / "source").mkdir(exist_ok=True)
            (pdir / "stems").mkdir(exist_ok=True)
            (pdir / "exports").mkdir(exist_ok=True)
            state = build_initial_project_state(
                project_id=pid,
                name=name,
                source_type=source_type,
                source_filename=source_filename,
                audio_wav_path=audio_wav_path,
            )
            self._atomic_write(pdir / "project.json", state)
            return state

    def exists(self, project_id: str) -> bool:
        try:
            path = self._state_path(project_id)
        except ValueError:
            return False
        return path.is_file()

    def get_project(self, project_id: str) -> dict[str, Any]:
        with self._lock:
            path = self._state_path(project_id)
            if not path.is_file():
                raise KeyError(f"Project {project_id!r} not found")
            with path.open("r", encoding="utf-8") as fh:
                return json.load(fh)

    def save_project(self, project: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            pid = validate_project_id(str(project["id"]))
            project["updated_at"] = _utc_now_iso()
            self._atomic_write(self._state_path(pid), project)
            return project

    def list_projects(self) -> list[dict[str, Any]]:
        with self._lock:
            items: list[dict[str, Any]] = []
            if not self.base_dir.is_dir():
                return items
            for child in self.base_dir.iterdir():
                if not child.is_dir():
                    continue
                state_file = child / "project.json"
                if not state_file.is_file():
                    continue
                try:
                    with state_file.open("r", encoding="utf-8") as fh:
                        items.append(json.load(fh))
                except (OSError, json.JSONDecodeError):
                    continue
            items.sort(key=lambda p: str(p.get("updated_at", "")), reverse=True)
            return items

    def delete_project(self, project_id: str) -> bool:
        with self._lock:
            pdir = self.project_dir(project_id)
            if not pdir.is_dir():
                return False
            shutil.rmtree(pdir)
            return True

    def summarize(self, project: dict[str, Any]) -> dict[str, Any]:
        p1 = project.get("phase1") or {}
        p6 = project.get("phase6") or {}
        return {
            "id": project["id"],
            "name": project["name"],
            "created_at": project.get("created_at"),
            "updated_at": project.get("updated_at"),
            "source_type": project.get("source_type"),
            "source_filename": project.get("source_filename"),
            "current_phase": project.get("current_phase", 1),
            "approved_phases": project.get("approved_phases", {}),
            "bpm": p1.get("bpm"),
            "time_sig": f"{p1.get('time_sig_num', 4)}/{p1.get('time_sig_denom', 4)}",
            "key_label": p1.get("key_label"),
            "total_bars": p1.get("total_bars", 0),
            "has_compiled_sty": bool(p6.get("last_compiled_sty_path")),
            "valid": (p6.get("validation_report") or {}).get("valid"),
        }
