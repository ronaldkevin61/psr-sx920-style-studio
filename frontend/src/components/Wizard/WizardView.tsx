/**
 * PSR-SX920 Style Studio — Dual-Mode 6-Phase Gated Creation Wizard.
 *
 * Works seamlessly BOTH:
 * - Connected to the FastAPI Python AI Backend (Demucs, Basic-Pitch ONNX, yt-dlp, WS progress, HTTP 409 gates)
 * - Standalone on Static Hosting / GitHub Pages (Mobile Mode: Demo `.S920.sty`, client-side `.sty`/`.mid` parse,
 *   16/32-step Drum Grid, Piano Roll, full PSR-SX920 Voice/CASM/OTS assignment, `writeSff2` + `validateSff2Client`!).
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Info, Lock, X } from "lucide-react";
import {
  apiFetch,
  buildApiUrl,
  buildWsUrl,
  createProjectFromDemo,
  getProject,
  getProjectExportUrl,
  triggerFileDownload,
} from "../../api/client";
import { parseMidi, parseSff2 } from "../../engine/sff2Parser";
import { validateSff2Client, writeMidi, writeSff2 } from "../../engine/sff2Writer";
import { createDefaultCasmRule, type ChannelSetup, type StyleDocument } from "../../engine/types";
import { spessaAudioEngine } from "../../engine/spessaAudioEngine";
import { webMidiEngine } from "../../engine/webMidiEngine";
import {
  VoicePickerModal,
  type PickedVoice,
} from "../MidiExplorer/VoicePickerModal";
import { Phase1Ingest } from "./Phase1Ingest";
import { Phase2Stems } from "./Phase2Stems";
import { Phase3Sections } from "./Phase3Sections";
import { Phase4Editor } from "./Phase4Editor";
import { Phase5Voices, type VoicePickerTarget } from "./Phase5Voices";
import { Phase6Export } from "./Phase6Export";
import {
  buildSimulatedStems,
  createDefaultChannels,
  createDefaultOtsPresets,
  createEmptyDefaultEffects,
  createEmptyWizardProject,
  defaultSectionMappings,
  smartSuggestVoices,
  styleDocToWizardProject,
  synthesizeDemoWaveform,
  wizardProjectToStyleDocument,
  type Phase1State,
  type Phase2State,
  type Phase4State,
  type Phase5State,
  type SectionMapping,
  type WizardNote,
  type WizardProject,
} from "./wizardTypes";
import "./Wizard.css";

export interface WizardViewProps {
  apiBaseUrl: string;
  backendConnected: boolean;
  geminiApiKey: string;
  isWideEditor: boolean;
  onToggleWideEditor: () => void;
  onOpenInPlayDeck: (style: StyleDocument, rawStyBytes?: Uint8Array) => void;
  outputMode: "browser" | "midi" | "both";
  midiConnected: boolean;
  selectedProjectId?: string | null;
  onProjectChanged?: () => void;
}

const STEP_META = [
  { num: 1, label: "Ingest" },
  { num: 2, label: "Stems" },
  { num: 3, label: "Sections" },
  { num: 4, label: "Edit" },
  { num: 5, label: "Voices" },
  { num: 6, label: "Export" },
] as const;

interface BannerNotice {
  kind: "info" | "warn" | "error" | "success";
  text: string;
}

interface WsProgress {
  phase: number;
  stage: string;
  percent: number;
  message: string;
  status: string;
}

function getBaseUrl(): string {
  const env = import.meta.env as { BASE_URL?: string } | undefined;
  const base = env?.BASE_URL ?? "./";
  return base.endsWith("/") ? base : `${base}/`;
}

/** Safely normalize raw backend JSON project dict into a complete WizardProject shape. */
function normalizeBackendProject(raw: Record<string, unknown>): WizardProject {
  const base = createEmptyWizardProject(String(raw.name || "Untitled Style"));
  const p1 = (raw.phase1 as Partial<Phase1State>) ?? {};
  const p2 = (raw.phase2 as Partial<Phase2State>) ?? {};
  const p3 = (raw.phase3 as Partial<{ sections: SectionMapping[]; genre: string; advisor_source: string }>) ?? {};
  const p4 = (raw.phase4 as Partial<Phase4State>) ?? {};
  const p5 = (raw.phase5 as Partial<Phase5State>) ?? {};
  const p6 = (raw.phase6 as Record<string, unknown>) ?? {};

  const channels: ChannelSetup[] =
    Array.isArray(p5.channels) && p5.channels.length > 0
      ? (p5.channels as ChannelSetup[])
      : createDefaultChannels();

  const sections =
    Array.isArray(p3.sections) && p3.sections.length > 0
      ? (p3.sections as SectionMapping[])
      : defaultSectionMappings();

  const totalBars = Math.max(
    1,
    Number(p1.total_bars || 0) ||
      Math.max(...sections.map((s) => s.start_bar + s.bars), 16)
  );
  const bpm = Number(p1.bpm || 120);
  const tsNum = Number(p1.time_sig_num || 4);
  const tsDenom = Number(p1.time_sig_denom || 4);
  const rawPeaks = p1.waveform_peaks;
  const peaks =
    rawPeaks && Array.isArray(rawPeaks.maxs) && rawPeaks.maxs.length > 0
      ? rawPeaks
      : synthesizeDemoWaveform(p4.section_notes ?? base.phase4.section_notes, sections, totalBars, bpm, tsNum, tsDenom);

  return {
    id: String(raw.id || base.id),
    name: String(raw.name || base.name),
    source_type: (raw.source_type as WizardProject["source_type"]) ?? "audio",
    source_filename: raw.source_filename ? String(raw.source_filename) : null,
    current_phase: Math.max(1, Math.min(6, Number(raw.current_phase || 1))),
    approved_phases: {
      "1": false,
      "2": false,
      "3": false,
      "4": false,
      "5": false,
      "6": false,
      ...((raw.approved_phases as Record<string, boolean>) ?? {}),
    },
    phase1: {
      ...base.phase1,
      ...p1,
      bpm,
      time_sig_num: tsNum,
      time_sig_denom: tsDenom,
      total_bars: totalBars,
      waveform_peaks: peaks,
    },
    phase2: {
      ...base.phase2,
      ...p2,
      mode: p2.mode === "demucs" ? "demucs" : "fast",
      stems: p2.stems ?? {},
    },
    phase3: {
      sections,
      genre: p3.genre ?? "pop_rock",
      advisor_source: p3.advisor_source ?? "default",
    },
    phase4: {
      ...base.phase4,
      ...p4,
      section_notes: { ...base.phase4.section_notes, ...(p4.section_notes ?? {}) },
      chord_overrides: p4.chord_overrides ?? {},
    },
    phase5: {
      genre: p5.genre ?? p3.genre ?? "pop_rock",
      channels,
      casm_rules:
        Array.isArray(p5.casm_rules) && p5.casm_rules.length > 0
          ? p5.casm_rules
          : channels.map((c) => createDefaultCasmRule(c.channel)),
      ots_presets:
        Array.isArray(p5.ots_presets) && p5.ots_presets.length === 4
          ? p5.ots_presets
          : createDefaultOtsPresets(),
      effects: p5.effects?.reverb ? p5.effects : createEmptyDefaultEffects(),
      style_dynamics: Number(p5.style_dynamics ?? 100),
      advisor_source: p5.advisor_source,
    },
    phase6: {
      validation_report: (p6.validation_report as WizardProject["phase6"]["validation_report"]) ?? null,
      compiled_at: p6.compiled_at ? String(p6.compiled_at) : null,
      sty_filename: p6.sty_filename ? String(p6.sty_filename) : null,
      mid_filename: p6.mid_filename ? String(p6.mid_filename) : null,
      sxproj_filename: p6.sxproj_filename ? String(p6.sxproj_filename) : null,
      sty_size_bytes: p6.sty_size_bytes ? Number(p6.sty_size_bytes) : null,
      mid_size_bytes: p6.mid_size_bytes ? Number(p6.mid_size_bytes) : null,
      downloads: (p6.downloads as WizardProject["phase6"]["downloads"]) ?? null,
    },
  };
}

/** Return new approved_phases map with phases >= fromPhase cleared. */
function invalidateApprovalsFrom(
  approved: Record<string, boolean>,
  fromPhase: number
): Record<string, boolean> {
  const next = { ...approved };
  for (let p = Math.max(1, fromPhase); p <= 6; p++) {
    next[String(p)] = false;
  }
  return next;
}

/** True if all phases strictly before `phaseNum` are approved. */
function canEnterPhase(project: WizardProject, phaseNum: number): boolean {
  for (let p = 1; p < phaseNum; p++) {
    if (!project.approved_phases[String(p)]) return false;
  }
  return true;
}

function safeSlug(name: string): string {
  return name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "PSR_SX920_Style";
}

export const WizardView: React.FC<WizardViewProps> = ({
  apiBaseUrl,
  backendConnected,
  geminiApiKey,
  isWideEditor,
  onToggleWideEditor,
  onOpenInPlayDeck,
  outputMode,
  midiConnected,
  selectedProjectId,
  onProjectChanged,
}) => {
  const [project, setProject] = useState<WizardProject>(() => createEmptyWizardProject("Worship Ballad"));
  const [activePhase, setActivePhase] = useState<number>(1);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<BannerNotice | null>(null);
  const [progress, setProgress] = useState<WsProgress | null>(null);
  const [compiledStyle, setCompiledStyle] = useState<StyleDocument | null>(null);
  const [compiledStyBytes, setCompiledStyBytes] = useState<Uint8Array | null>(null);
  const [pickerTarget, setPickerTarget] = useState<VoicePickerTarget | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const isBackendProject = backendConnected && !project.id.startsWith("local_");

  // Load client-side sample WorshipBallad_4_4 on first mount so waveform & grids are rich immediately.
  const loadDemoClientSide = useCallback(async (demo: "worship_4_4" | "indian_6_8") => {
    const filename =
      demo === "indian_6_8" ? "IndianDevotional_6_8.S920.sty" : "WorshipBallad_4_4.S920.sty";
    const res = await fetch(`${getBaseUrl()}samples/${filename}`);
    if (!res.ok) throw new Error(`Failed to fetch sample ${filename} (HTTP ${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const styleDoc = parseSff2(bytes);
    const hydrated = styleDocToWizardProject(styleDoc, "demo", filename, demo === "indian_6_8");
    setProject(hydrated);
    setCompiledStyle(styleDoc);
    setCompiledStyBytes(bytes);
    setActivePhase(1);
    setNotice({
      kind: "success",
      text: `Loaded ${styleDoc.name} (${styleDoc.tempo_bpm} BPM, ${styleDoc.time_sig_num}/${styleDoc.time_sig_denom}) locally.`,
    });
  }, []);

  useEffect(() => {
    if (!selectedProjectId) {
      loadDemoClientSide("worship_4_4").catch(() => {
        // Keep clean empty project if fetch unavailable in test runner.
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load backend project when `selectedProjectId` changes (e.g. from Library tab).
  useEffect(() => {
    if (!selectedProjectId || !backendConnected) return;
    let cancelled = false;
    setBusy(true);
    getProject(selectedProjectId, apiBaseUrl)
      .then((raw) => {
        if (cancelled) return;
        const norm = normalizeBackendProject(raw);
        setProject(norm);
        setCompiledStyle(wizardProjectToStyleDocument(norm));
        setCompiledStyBytes(null);
        setActivePhase(Math.max(1, Math.min(6, norm.current_phase || 1)));
        setNotice({ kind: "info", text: `Opened backend project "${norm.name}".` });
      })
      .catch((err) => {
        if (cancelled) return;
        setNotice({
          kind: "error",
          text: `Failed to load project: ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiBaseUrl, backendConnected, selectedProjectId]);

  // WebSocket live progress subscription when working on a backend project.
  useEffect(() => {
    if (!isBackendProject) {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }
    const url = buildWsUrl(`/ws/projects/${encodeURIComponent(project.id)}`, apiBaseUrl);
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as WsProgress;
          if (msg.stage === "connected") return;
          setProgress(msg);
          if (msg.status === "complete" || msg.status === "error") {
            window.setTimeout(() => setProgress(null), 1800);
          }
        } catch {
          // Ignore pong or non-JSON frames.
        }
      };
      ws.onerror = () => {
        // Silent — backend REST calls still report errors directly.
      };
    } catch {
      // Ignore WS construction failure in restricted environments.
    }
    return () => {
      ws?.close();
      wsRef.current = null;
    };
  }, [apiBaseUrl, isBackendProject, project.id]);

  const handleLoadDemo = async (demo: "worship_4_4" | "indian_6_8") => {
    setBusy(true);
    setNotice(null);
    try {
      if (backendConnected) {
        const created = await createProjectFromDemo(demo, undefined, apiBaseUrl);
        const full = await getProject(created.id, apiBaseUrl);
        const norm = normalizeBackendProject(full);
        setProject(norm);
        setCompiledStyle(wizardProjectToStyleDocument(norm));
        setCompiledStyBytes(null);
        setActivePhase(1);
        onProjectChanged?.();
        setNotice({
          kind: "success",
          text: `Created backend demo project "${norm.name}". Step through Phases 1–6 or jump to Export!`,
        });
      } else {
        await loadDemoClientSide(demo);
      }
    } catch (err) {
      // Gracefully fall back to client-side sample if backend demo call fails.
      try {
        await loadDemoClientSide(demo);
      } catch {
        setNotice({
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUploadFile = async (file: File) => {
    setBusy(true);
    setNotice(null);
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    try {
      if (backendConnected) {
        const form = new FormData();
        form.append("file", file);
        form.append("name", file.name.replace(/\.[^.]+$/, ""));
        const res = await fetch(buildApiUrl("/api/projects", apiBaseUrl), {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const j = (await res.json()) as { detail?: string };
            if (j.detail) detail = j.detail;
          } catch {
            // Keep HTTP status fallback.
          }
          throw new Error(detail);
        }
        const created = (await res.json()) as Record<string, unknown>;
        let norm = normalizeBackendProject(created);
        onProjectChanged?.();

        // Automatically kick off Phase 1 audio analysis when uploading audio files.
        if (norm.source_type === "audio") {
          setProgress({
            phase: 1,
            stage: "analyze",
            percent: 25,
            message: "Analyzing tempo, meter, beats & chords…",
            status: "running",
          });
          const analyzed = await apiFetch<{ project: Record<string, unknown> }>(
            `/api/projects/${encodeURIComponent(norm.id)}/phase1/analyze`,
            { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
            apiBaseUrl,
            60000
          );
          norm = normalizeBackendProject(analyzed.project);
        }
        setProject(norm);
        setCompiledStyle(null);
        setCompiledStyBytes(null);
        setActivePhase(1);
        setNotice({ kind: "success", text: `Imported "${file.name}" into backend project.` });
        return;
      }

      // Static Mobile Mode: parse .sty or .mid directly in browser!
      const buf = new Uint8Array(await file.arrayBuffer());
      if (ext === "sty") {
        const doc = parseSff2(buf);
        const hydrated = styleDocToWizardProject(doc, "sty", file.name);
        setProject(hydrated);
        setCompiledStyle(doc);
        setCompiledStyBytes(buf);
        setActivePhase(1);
        setNotice({ kind: "success", text: `Parsed Yamaha SFF2 style "${doc.name}" in browser.` });
      } else if (ext === "mid" || ext === "midi") {
        const doc = parseMidi(buf, file.name.replace(/\.(mid|midi)$/i, ""));
        const hydrated = styleDocToWizardProject(doc, "midi", file.name);
        setProject(hydrated);
        setCompiledStyle(doc);
        setCompiledStyBytes(null);
        setActivePhase(1);
        setNotice({ kind: "success", text: `Parsed MIDI file "${file.name}" into style slots Ch 9–16.` });
      } else {
        throw new Error(
          "MP3/WAV/FLAC separation requires the Python AI Backend (Settings). In Static Mode, import .sty or .mid!"
        );
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const handleSubmitYoutube = async (url: string) => {
    if (!backendConnected) {
      setNotice({
        kind: "warn",
        text: "YouTube URL ingest requires connecting the Python AI Backend in Settings.",
      });
      return;
    }
    setBusy(true);
    setNotice(null);
    setProgress({ phase: 1, stage: "youtube", percent: 15, message: "Fetching audio via yt-dlp…", status: "running" });
    try {
      const created = await apiFetch<Record<string, unknown>>(
        "/api/projects",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ youtube_url: url }),
        },
        apiBaseUrl,
        120000
      );
      let norm = normalizeBackendProject(created);
      onProjectChanged?.();
      const analyzed = await apiFetch<{ project: Record<string, unknown> }>(
        `/api/projects/${encodeURIComponent(norm.id)}/phase1/analyze`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
        apiBaseUrl,
        60000
      );
      norm = normalizeBackendProject(analyzed.project);
      setProject(norm);
      setActivePhase(1);
      setNotice({ kind: "success", text: `Fetched & analyzed "${norm.name}".` });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const handleSelectStep = (phaseNum: number) => {
    if (phaseNum === activePhase) return;
    if (!canEnterPhase(project, phaseNum)) {
      const firstUnapproved = [1, 2, 3, 4, 5].find((p) => !project.approved_phases[String(p)]) ?? 1;
      setNotice({
        kind: "warn",
        text: `Approve Phase ${firstUnapproved} first — phases are strictly gated so downstream MIDI/CASM stays consistent.`,
      });
      return;
    }
    setActivePhase(phaseNum);
    setNotice(null);
  };

  // Phase 1 updates invalidate downstream approvals when refined.
  const handleUpdatePhase1 = (patch: Partial<Phase1State>) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 2),
      phase1: { ...prev.phase1, ...patch },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleApprovePhase1 = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const updated = await apiFetch<Record<string, unknown>>(
          `/api/projects/${encodeURIComponent(project.id)}/phase1/approve`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bpm: project.phase1.bpm,
              time_sig_num: project.phase1.time_sig_num,
              time_sig_denom: project.phase1.time_sig_denom,
              beat1_offset_sec: project.phase1.beat1_offset_sec,
              key_sig_sf: project.phase1.key_sig_sf,
              key_sig_mi: project.phase1.key_sig_mi,
              key_label: project.phase1.key_label,
              chords_per_bar: project.phase1.chords_per_bar,
              total_bars: project.phase1.total_bars,
            }),
          },
          apiBaseUrl
        );
        setProject(normalizeBackendProject(updated));
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 2),
            "1": true,
          },
          current_phase: 2,
        }));
      }
      setActivePhase(2);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Phase 2
  const handleUpdatePhase2 = (patch: Partial<Phase2State>) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 3),
      phase2: { ...prev.phase2, ...patch },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleRunSeparation = async (mode: "fast" | "demucs", indianMode: boolean) => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject && project.source_type === "audio") {
        setProgress({
          phase: 2,
          stage: mode,
          percent: 12,
          message: mode === "demucs" ? "Running Demucs htdemucs_6s…" : "Running fast spectral split…",
          status: "running",
        });
        const res = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(project.id)}/phase2/separate`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode, indian_percussion_mode: indianMode }),
          },
          apiBaseUrl,
          300000
        );
        setProject(normalizeBackendProject(res.project));
        setNotice({ kind: "success", text: "Stem separation complete (vocals excluded)." });
      } else {
        setProject((prev) => ({
          ...prev,
          phase2: {
            ...prev.phase2,
            mode,
            indian_percussion_mode: indianMode,
            stems: buildSimulatedStems(prev.phase4.section_notes, indianMode),
            vocals_removed: true,
            engine_used: "static_synth_stems",
          },
        }));
        setNotice({
          kind: "success",
          text: indianMode
            ? "Simulated 10-track stems updated with Indian Percussion (Tabla/Dholak/Mridangam) weighting."
            : "Simulated 10-track stems refreshed (vocals excluded).",
        });
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const handleApprovePhase2 = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const updated = await apiFetch<Record<string, unknown>>(
          `/api/projects/${encodeURIComponent(project.id)}/phase2/approve`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ indian_percussion_mode: project.phase2.indian_percussion_mode }),
          },
          apiBaseUrl
        );
        setProject(normalizeBackendProject(updated));
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 3),
            "1": true,
            "2": true,
          },
          current_phase: 3,
        }));
      }
      setActivePhase(3);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Phase 3
  const handleAutoDetectSections = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const res = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(project.id)}/phase3/detect-sections`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(geminiApiKey ? { gemini_api_key: geminiApiKey } : {}),
            }),
          },
          apiBaseUrl,
          45000
        );
        setProject(normalizeBackendProject(res.project));
        setNotice({ kind: "success", text: "AI section boundaries updated across all 15 markers." });
      } else {
        const nextSecs = defaultSectionMappings();
        setProject((prev) => ({
          ...prev,
          phase3: {
            ...prev.phase3,
            sections: nextSecs,
            advisor_source: "smart_energy_slice",
          },
        }));
        setNotice({ kind: "success", text: "Applied clean canonical bar mapping across all 15 sections." });
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateSections = (sections: SectionMapping[]) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 4),
      phase3: { ...prev.phase3, sections },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleReplaceSectionNotes = (
    sectionName: string,
    notesByChannel: Record<string, WizardNote[]>
  ) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 4),
      phase4: {
        ...prev.phase4,
        section_notes: { ...prev.phase4.section_notes, [sectionName]: notesByChannel },
      },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleApprovePhase3 = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const updated = await apiFetch<Record<string, unknown>>(
          `/api/projects/${encodeURIComponent(project.id)}/phase3/approve`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sections: project.phase3.sections,
              genre: project.phase3.genre,
            }),
          },
          apiBaseUrl
        );
        setProject(normalizeBackendProject(updated));
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 4),
            "1": true,
            "2": true,
            "3": true,
          },
          current_phase: 4,
        }));
      }
      setActivePhase(4);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Phase 4
  const handleTranscribeStems = async () => {
    if (!isBackendProject) return;
    setBusy(true);
    setNotice(null);
    setProgress({
      phase: 4,
      stage: "transcribe",
      percent: 20,
      message: "Transcribing stems to quantized MIDI…",
      status: "running",
    });
    try {
      const res = await apiFetch<{ project: Record<string, unknown> }>(
        `/api/projects/${encodeURIComponent(project.id)}/phase4/transcribe`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quantize_grid: project.phase4.quantize_grid,
            quantize_strength: project.phase4.quantize_strength,
            swing: project.phase4.swing,
            ref_chord_root: project.phase4.ref_chord_root,
            ref_chord_type: project.phase4.ref_chord_type,
          }),
        },
        apiBaseUrl,
        180000
      );
      setProject(normalizeBackendProject(res.project));
      setNotice({ kind: "success", text: "Stem transcription finished across all sections!" });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const handleUpdatePhase4 = (patch: Partial<Phase4State>) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 5),
      phase4: { ...prev.phase4, ...patch },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleUpdateChannelNotes = (sectionName: string, channel: number, notes: WizardNote[]) => {
    setProject((prev) => {
      const secMap = { ...(prev.phase4.section_notes[sectionName] ?? {}) };
      secMap[String(channel)] = notes;
      return {
        ...prev,
        approved_phases: invalidateApprovalsFrom(prev.approved_phases, 5),
        phase4: {
          ...prev.phase4,
          section_notes: { ...prev.phase4.section_notes, [sectionName]: secMap },
        },
        phase6: { validation_report: null, compiled_at: null },
      };
    });
  };

  const handleApprovePhase4 = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const updated = await apiFetch<Record<string, unknown>>(
          `/api/projects/${encodeURIComponent(project.id)}/phase4/approve`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              quantize_grid: project.phase4.quantize_grid,
              quantize_strength: project.phase4.quantize_strength,
              swing: project.phase4.swing,
              ref_chord_root: project.phase4.ref_chord_root,
              ref_chord_type: project.phase4.ref_chord_type,
              section_notes: project.phase4.section_notes,
              chord_overrides: project.phase4.chord_overrides,
            }),
          },
          apiBaseUrl,
          60000
        );
        setProject(normalizeBackendProject(updated));
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 5),
            "1": true,
            "2": true,
            "3": true,
            "4": true,
          },
          current_phase: 5,
        }));
      }
      setActivePhase(5);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Phase 5
  const handleUpdatePhase5 = (patch: Partial<Phase5State>) => {
    setProject((prev) => ({
      ...prev,
      approved_phases: invalidateApprovalsFrom(prev.approved_phases, 6),
      phase5: { ...prev.phase5, ...patch },
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleAiSuggestVoices = async (genre: string) => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const res = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(project.id)}/phase5/suggest`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              genre,
              indian_percussion_mode: project.phase2.indian_percussion_mode,
              ...(geminiApiKey ? { gemini_api_key: geminiApiKey } : {}),
            }),
          },
          apiBaseUrl,
          45000
        );
        setProject(normalizeBackendProject(res.project));
        setNotice({ kind: "success", text: "Applied AI/DB-verified PSR-SX920 voices, CASM & OTS!" });
      } else {
        const suggested = smartSuggestVoices(genre, project.phase2.indian_percussion_mode);
        setProject((prev) => ({
          ...prev,
          approved_phases: invalidateApprovalsFrom(prev.approved_phases, 6),
          phase5: suggested,
        }));
        setNotice({
          kind: "success",
          text: `Applied verified PSR-SX920 preset for "${genre.replace("_", " ")}".`,
        });
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSelectPickedVoice = (item: PickedVoice) => {
    if (!pickerTarget) return;
    if (pickerTarget.kind === "channel" && pickerTarget.channel !== undefined) {
      const chNum = pickerTarget.channel;
      const nextChannels = project.phase5.channels.map((c) =>
        c.channel === chNum
          ? {
              ...c,
              msb: item.msb,
              lsb: item.lsb,
              pc_midi: item.pc_midi,
              voice_name: item.name,
              is_drum: item.is_drum,
              is_megavoice: item.is_megavoice,
            }
          : c
      );
      handleUpdatePhase5({ channels: nextChannels });
    } else if (
      pickerTarget.kind === "ots" &&
      pickerTarget.otsIndex !== undefined &&
      pickerTarget.partIndex !== undefined
    ) {
      const nextOts = project.phase5.ots_presets.map((preset, idx) => {
        if (idx !== pickerTarget.otsIndex) return preset;
        return {
          ...preset,
          parts: preset.parts.map((part, pidx) =>
            pidx === pickerTarget.partIndex
              ? {
                  ...part,
                  msb: item.msb,
                  lsb: item.lsb,
                  pc_midi: item.pc_midi,
                  voice_name: item.name,
                }
              : part
          ),
        };
      });
      handleUpdatePhase5({ ots_presets: nextOts });
    }
    setPickerTarget(null);
  };

  const handleApprovePhase5 = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        const updated = await apiFetch<Record<string, unknown>>(
          `/api/projects/${encodeURIComponent(project.id)}/phase5/approve`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              genre: project.phase5.genre,
              channels: project.phase5.channels,
              casm_rules: project.phase5.casm_rules,
              ots_presets: project.phase5.ots_presets,
              effects: project.phase5.effects,
              style_dynamics: project.phase5.style_dynamics,
            }),
          },
          apiBaseUrl
        );
        setProject(normalizeBackendProject(updated));
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 6),
            "1": true,
            "2": true,
            "3": true,
            "4": true,
            "5": true,
          },
          current_phase: 6,
        }));
      }
      setActivePhase(6);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  // Phase 6 Compile & Export
  const handleCompile = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const localStyle = wizardProjectToStyleDocument(project);
      const localBytes = writeSff2(localStyle);

      if (isBackendProject) {
        const res = await apiFetch<{
          validation_report: WizardProject["phase6"]["validation_report"];
          sty_filename: string;
          mid_filename: string;
          sxproj_filename: string;
          sty_size_bytes: number;
          mid_size_bytes: number;
          compiled_at: string;
          downloads: { sty: string; mid: string; sxproj: string };
        }>(
          `/api/projects/${encodeURIComponent(project.id)}/phase6/compile`,
          { method: "POST" },
          apiBaseUrl,
          60000
        );

        let bytesForDeck = localBytes;
        let docForDeck = localStyle;
        try {
          const styRes = await fetch(getProjectExportUrl(project.id, "sty", apiBaseUrl));
          if (styRes.ok) {
            bytesForDeck = new Uint8Array(await styRes.arrayBuffer());
            docForDeck = parseSff2(bytesForDeck);
          }
        } catch {
          // Use locally compiled bytes fallback cleanly.
        }

        setCompiledStyle(docForDeck);
        setCompiledStyBytes(bytesForDeck);
        setProject((prev) => ({
          ...prev,
          approved_phases: { ...prev.approved_phases, "6": Boolean(res.validation_report?.valid) },
          phase6: {
            validation_report: res.validation_report,
            sty_filename: res.sty_filename,
            mid_filename: res.mid_filename,
            sxproj_filename: res.sxproj_filename,
            sty_size_bytes: res.sty_size_bytes,
            mid_size_bytes: res.mid_size_bytes,
            compiled_at: res.compiled_at,
            downloads: res.downloads,
          },
        }));
        onProjectChanged?.();
        setNotice({
          kind: res.validation_report?.valid ? "success" : "warn",
          text: res.validation_report?.valid
            ? `Compiled ${res.sty_filename} (${(res.sty_size_bytes / 1024).toFixed(1)} KB) — 0 errors!`
            : `Compiled with ${res.validation_report?.errors.length ?? 0} error(s). Check report below.`,
        });
      } else {
        const report = validateSff2Client(localStyle, localBytes);
        setCompiledStyle(localStyle);
        setCompiledStyBytes(localBytes);
        setProject((prev) => ({
          ...prev,
          approved_phases: { ...prev.approved_phases, "6": report.valid },
          phase6: {
            validation_report: report,
            compiled_at: new Date().toISOString(),
            sty_filename: `${safeSlug(prev.name)}.S920.sty`,
            mid_filename: `${safeSlug(prev.name)}.mid`,
            sxproj_filename: `${safeSlug(prev.name)}.sxproj.json`,
            sty_size_bytes: localBytes.length,
          },
        }));
        setNotice({
          kind: report.valid ? "success" : "warn",
          text: report.valid
            ? `Compiled ${safeSlug(project.name)}.S920.sty (${(localBytes.length / 1024).toFixed(1)} KB) in browser — PSR-SX920 Ready!`
            : `Compiled with ${report.errors.length} error(s). Check report below.`,
        });
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const ensureCompiled = () => {
    const doc = compiledStyle ?? wizardProjectToStyleDocument(project);
    const bytes = compiledStyBytes ?? writeSff2(doc);
    if (!compiledStyle) setCompiledStyle(doc);
    if (!compiledStyBytes) setCompiledStyBytes(bytes);
    return { doc, bytes };
  };

  const handleDownloadSty = () => {
    if (isBackendProject && project.phase6.downloads?.sty) {
      window.open(getProjectExportUrl(project.id, "sty", apiBaseUrl), "_blank", "noopener");
      return;
    }
    const { bytes } = ensureCompiled();
    triggerFileDownload(bytes, `${safeSlug(project.name)}.S920.sty`, "application/octet-stream");
  };

  const handleDownloadMid = () => {
    if (isBackendProject && project.phase6.downloads?.mid) {
      window.open(getProjectExportUrl(project.id, "mid", apiBaseUrl), "_blank", "noopener");
      return;
    }
    const { doc } = ensureCompiled();
    const midBytes = writeMidi(doc);
    triggerFileDownload(midBytes, `${safeSlug(project.name)}.mid`, "audio/midi");
  };

  const handleDownloadProject = () => {
    if (isBackendProject && project.phase6.downloads?.sxproj) {
      window.open(getProjectExportUrl(project.id, "sxproj.json", apiBaseUrl), "_blank", "noopener");
      return;
    }
    triggerFileDownload(
      JSON.stringify(project, null, 2),
      `${safeSlug(project.name)}.sxproj.json`,
      "application/json"
    );
  };

  const handleOpenInPlayDeck = () => {
    const { doc, bytes } = ensureCompiled();
    onOpenInPlayDeck(doc, bytes);
  };

  return (
    <div className={`wz-root ${isWideEditor ? "wz-wide" : ""}`}>
      {/* Static Mobile Mode Banner */}
      {!backendConnected && (
        <div className="wz-banner" role="status">
          <Info size={16} style={{ flexShrink: 0, marginTop: 1, color: "var(--accent-cyan)" }} />
          <span className="wz-banner-body">
            <strong>Static Mobile Mode</strong> — Connect Python AI Backend in Settings for MP3/YouTube stem separation, OR build & edit styles directly on your phone right now via Demo Song or <code>.sty</code>/<code>.mid</code> import.
          </span>
        </div>
      )}

      {/* Header strip */}
      <div className="wz-header">
        <div className="wz-title-group">
          <span className="wz-project-name">{project.name}</span>
          <span className="wz-project-meta">
            {project.phase1.bpm} BPM · {project.phase1.time_sig_num}/{project.phase1.time_sig_denom} ·{" "}
            {project.phase1.key_label} · Out: {outputMode.toUpperCase()}
            {midiConnected ? " (USB MIDI)" : ""}
          </span>
        </div>
        <span className={`wz-badge ${backendConnected ? "wz-badge-emerald" : "wz-badge-cyan"}`}>
          {backendConnected ? "AI Backend" : "Browser Engine"}
        </span>
      </div>

      {/* 6-Phase Gated Stepper */}
      <nav className="wz-stepper" aria-label="Style creation wizard phases">
        {STEP_META.map((step) => {
          const approved = Boolean(project.approved_phases[String(step.num)]);
          const unlocked = canEnterPhase(project, step.num);
          const isCurrent = activePhase === step.num;
          return (
            <button
              key={step.num}
              id={`wizard-step-${step.num}`}
              type="button"
              className={[
                "wz-step-pill",
                isCurrent ? "wz-step-active" : "",
                approved ? "wz-step-approved" : "",
                !unlocked ? "wz-step-locked" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              aria-current={isCurrent ? "step" : undefined}
              onClick={() => handleSelectStep(step.num)}
            >
              <span className="wz-step-num">
                {approved ? (
                  <Check size={11} />
                ) : !unlocked ? (
                  <Lock size={10} />
                ) : null}
                {step.num}
              </span>
              <span className="wz-step-label">{step.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Live WebSocket / Async Progress Bar */}
      {progress && (
        <div className="wz-progress-wrap" role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="wz-progress-head">
            <span>{progress.message}</span>
            <span>{progress.percent}%</span>
          </div>
          <div className="wz-progress-track">
            <div className="wz-progress-fill" style={{ width: `${Math.max(4, progress.percent)}%` }} />
          </div>
        </div>
      )}

      {/* Toast / Notice Banner */}
      {notice && (
        <div
          className={`wz-banner ${
            notice.kind === "warn"
              ? "wz-banner-warn"
              : notice.kind === "error"
                ? "wz-banner-error"
                : notice.kind === "success"
                  ? "wz-banner-success"
                  : ""
          }`}
          role="status"
        >
          <span className="wz-banner-body">{notice.text}</span>
          <button
            type="button"
            className="wz-banner-close"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Active Phase Content */}
      {activePhase === 1 && (
        <Phase1Ingest
          project={project}
          backendConnected={backendConnected}
          busy={busy}
          onUploadFile={handleUploadFile}
          onSubmitYoutube={handleSubmitYoutube}
          onLoadDemo={handleLoadDemo}
          onUpdatePhase1={handleUpdatePhase1}
          onApprove={handleApprovePhase1}
        />
      )}

      {activePhase === 2 && (
        <Phase2Stems
          project={project}
          apiBaseUrl={apiBaseUrl}
          backendConnected={backendConnected}
          busy={busy}
          onRunSeparation={handleRunSeparation}
          onUpdatePhase2={handleUpdatePhase2}
          onApprove={handleApprovePhase2}
        />
      )}

      {activePhase === 3 && (
        <Phase3Sections
          project={project}
          backendConnected={backendConnected}
          busy={busy}
          onAutoDetectSections={handleAutoDetectSections}
          onUpdateSections={handleUpdateSections}
          onReplaceSectionNotes={handleReplaceSectionNotes}
          onApprove={handleApprovePhase3}
        />
      )}

      {activePhase === 4 && (
        <Phase4Editor
          project={project}
          backendConnected={backendConnected}
          busy={busy}
          isWideEditor={isWideEditor}
          outputMode={outputMode}
          onToggleWideEditor={onToggleWideEditor}
          onTranscribeStems={handleTranscribeStems}
          onUpdatePhase4={handleUpdatePhase4}
          onUpdateChannelNotes={handleUpdateChannelNotes}
          onApprove={handleApprovePhase4}
        />
      )}

      {activePhase === 5 && (
        <Phase5Voices
          project={project}
          backendConnected={backendConnected}
          busy={busy}
          outputMode={outputMode}
          onAiSuggest={handleAiSuggestVoices}
          onUpdatePhase5={handleUpdatePhase5}
          onOpenVoicePicker={(target) => setPickerTarget(target)}
          onApprove={handleApprovePhase5}
        />
      )}

      {activePhase === 6 && (
        <Phase6Export
          project={project}
          busy={busy}
          compiledStyle={compiledStyle}
          compiledStyBytes={compiledStyBytes}
          onCompile={handleCompile}
          onDownloadSty={handleDownloadSty}
          onDownloadMid={handleDownloadMid}
          onDownloadProject={handleDownloadProject}
          onOpenInPlayDeck={handleOpenInPlayDeck}
        />
      )}

      {/* Shared Voice / Drum Kit Picker Modal (2,403+ voices + 89+ kits + Expansion Packs!) */}
      <VoicePickerModal
        open={Boolean(pickerTarget)}
        title={pickerTarget?.title}
        isDrumOnly={pickerTarget?.isDrumOnly}
        currentMsb={pickerTarget?.currentMsb}
        currentLsb={pickerTarget?.currentLsb}
        currentPcMidi={pickerTarget?.currentPcMidi}
        onSelect={handleSelectPickedVoice}
        onClose={() => setPickerTarget(null)}
        onAudition={(item) => {
          if (outputMode === "browser" || outputMode === "both") {
            spessaAudioEngine.auditionVoice(item, item.is_drum).catch(() => {});
          }
          if (outputMode === "midi" || outputMode === "both") {
            webMidiEngine.auditionVoice(item, item.is_drum);
          }
        }}
      />
    </div>
  );
};
