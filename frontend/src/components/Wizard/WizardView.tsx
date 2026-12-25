/**
 * PSR-SX920 Style Studio — Zero-Demo Real On-Device AI & Backend 6-Phase Creation Wizard.
 *
 * - Standalone (On-Device AI, Free): Spotify Basic Pitch ONNX + Real 10-Stem Mid/Side & HPSS DSP
 *   + Autocorrelation BPM + 35-Chord Chromagram + Real CORS Audio/YouTube Fetcher + Live Mic Recording!
 * - Connected (Full AI Backend): GPU Demucs htdemucs_6s + yt-dlp + FastAPI Range-capable audio + WS progress!
 * ZERO demo buttons, ZERO fake drum-loop stems, ZERO disabled inputs!
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Cpu, Lock, X } from "lucide-react";
import {
  apiFetch,
  buildApiUrl,
  buildWsUrl,
  getProject,
  getProjectExportUrl,
  triggerFileDownload,
} from "../../api/client";
import {
  ALL_BROWSER_STEM_NAMES,
  analyzeAudioInBrowser,
  decodeAudioFileInBrowser,
  detectSectionsInBrowser,
  encodeStereoWav,
  separateStemsInBrowser,
  type BrowserAnalysisResult,
  type BrowserSeparationResult,
  type StereoPcm,
} from "../../engine/browserAudioPipeline";
import { transcribeProjectSectionsInBrowser } from "../../engine/browserMidiTranscriber";
import { fetchAudioFromUrlInBrowser } from "../../engine/browserUrlFetcher";
import { parseMidi, parseSff2 } from "../../engine/sff2Parser";
import { validateSff2Client, writeMidi, writeSff2 } from "../../engine/sff2Writer";
import {
  createDefaultCasmRule,
  type ChannelSetup,
  type StyleDocument,
} from "../../engine/types";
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
  computeMidiActivityPeaks,
  createDefaultChannels,
  createDefaultOtsPresets,
  createEmptyDefaultEffects,
  createEmptyWizardProject,
  defaultSectionMappings,
  smartSuggestVoices,
  styleDocToWizardProject,
  wizardProjectToStyleDocument,
  type Phase1State,
  type Phase2State,
  type Phase4State,
  type Phase5State,
  type SectionMapping,
  type StemMetadata,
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

interface ProgressState {
  phase: number;
  stage: string;
  percent: number;
  message: string;
  status: string;
}

function safeSlug(name: string): string {
  return (
    name
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "PSR_SX920_Style"
  );
}

function readCustomPipedUrl(): string | undefined {
  try {
    const val = window.localStorage.getItem("psr_sx920_piped_url")?.trim();
    return val || undefined;
  } catch {
    return undefined;
  }
}

function isAudioSourceType(src: WizardProject["source_type"]): boolean {
  return src === "audio" || src === "youtube" || src === "url" || src === "mic";
}

function mapSourceType(raw: unknown): WizardProject["source_type"] {
  const s = String(raw ?? "");
  if (s === "audio" || s === "youtube" || s === "url" || s === "mic" || s === "midi" || s === "sty") {
    return s;
  }
  return "audio";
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

  const sourceType = mapSourceType(raw.source_type);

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
      : sourceType === "midi" || sourceType === "sty"
        ? computeMidiActivityPeaks(p4.section_notes ?? base.phase4.section_notes, sections, totalBars, bpm, tsNum, tsDenom)
        : { mins: [], maxs: [], duration_sec: Number(p1.duration_sec || 0), buckets: 512 };

  return {
    id: String(raw.id || base.id),
    name: String(raw.name || base.name),
    source_type: sourceType,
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

function canEnterPhase(project: WizardProject, phaseNum: number): boolean {
  for (let p = 1; p < phaseNum; p++) {
    if (!project.approved_phases[String(p)]) return false;
  }
  return true;
}

function inferSourceKindFromFile(file: File): "audio" | "mic" | "midi" | "sty" {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "sty") return "sty";
  if (ext === "mid" || ext === "midi") return "midi";
  if (file.name.startsWith("Mic_Recording_")) return "mic";
  return "audio";
}

function buildSectionNotesRecord(
  raw: Record<string, Record<string, Array<{ pitch: number; start_tick: number; end_tick: number; velocity: number; bar?: number; channel?: number }>>>
): Record<string, Record<string, WizardNote[]>> {
  const out: Record<string, Record<string, WizardNote[]>> = {};
  for (const [sec, chMap] of Object.entries(raw)) {
    out[sec] = {};
    for (const [ch, list] of Object.entries(chMap)) {
      out[sec][ch] = list.map((n) => ({
        start_tick: n.start_tick,
        end_tick: n.end_tick,
        pitch: n.pitch,
        velocity: n.velocity,
        bar: n.bar,
        channel: n.channel,
      }));
    }
  }
  return out;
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
  const [project, setProject] = useState<WizardProject>(() =>
    createEmptyWizardProject("New Style")
  );
  const [activePhase, setActivePhase] = useState<number>(1);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<BannerNotice | null>(null);
  const [progress, setProgress] = useState<ProgressState | null>(null);
  const [compiledStyle, setCompiledStyle] = useState<StyleDocument | null>(null);
  const [compiledStyBytes, setCompiledStyBytes] = useState<Uint8Array | null>(null);
  const [pickerTarget, setPickerTarget] = useState<VoicePickerTarget | null>(null);

  // Real audio buffers & URLs kept in memory across Phases 1–4.
  const [sourceAudioBuffer, setSourceAudioBuffer] = useState<AudioBuffer | null>(null);
  const [sourceAudioUrl, setSourceAudioUrl] = useState<string | null>(null);
  const [stemBuffers, setStemBuffers] = useState<Record<string, AudioBuffer>>({});
  const [stemBlobUrls, setStemBlobUrls] = useState<Record<string, string>>({});
  const [vocalFreeBuffer, setVocalFreeBuffer] = useState<AudioBuffer | null>(null);
  const [vocalFreeUrl, setVocalFreeUrl] = useState<string | null>(null);

  // Raw DSP state for on-device chaining (Phase 1 -> Phase 2 -> Phase 3 -> Phase 4).
  const sourcePcmRef = useRef<StereoPcm | null>(null);
  const analysisRef = useRef<BrowserAnalysisResult | null>(null);
  const separationRef = useRef<BrowserSeparationResult | null>(null);
  const sourceObjUrlRef = useRef<string | null>(null);
  const stemObjUrlsRef = useRef<string[]>([]);
  const vocalFreeObjUrlRef = useRef<string | null>(null);
  const bufCtxRef = useRef<AudioContext | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const hasSource = project.source_type !== "none";
  const hasAudioSource = isAudioSourceType(project.source_type);
  const isBackendProject = backendConnected && !project.id.startsWith("local_");

  const getBufferContext = useCallback((): AudioContext | null => {
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      if (!bufCtxRef.current || bufCtxRef.current.state === "closed") {
        bufCtxRef.current = new Ctx();
      }
      return bufCtxRef.current;
    } catch {
      return null;
    }
  }, []);

  const stereoToAudioBuffer = useCallback(
    (left: Float32Array, right: Float32Array, sampleRate: number): AudioBuffer | null => {
      const ctx = getBufferContext();
      if (!ctx) return null;
      try {
        const len = Math.max(1, Math.min(left.length, right.length));
        const buf = ctx.createBuffer(2, len, Math.max(8000, Math.min(192000, sampleRate)));
        buf.getChannelData(0).set(left.subarray(0, len));
        buf.getChannelData(1).set(right.subarray(0, len));
        return buf;
      } catch {
        return null;
      }
    },
    [getBufferContext]
  );

  const revokeStemUrls = useCallback(() => {
    stemObjUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
    stemObjUrlsRef.current = [];
    if (vocalFreeObjUrlRef.current) {
      URL.revokeObjectURL(vocalFreeObjUrlRef.current);
      vocalFreeObjUrlRef.current = null;
    }
  }, []);

  const resetAudioAssets = useCallback(() => {
    if (sourceObjUrlRef.current) {
      URL.revokeObjectURL(sourceObjUrlRef.current);
      sourceObjUrlRef.current = null;
    }
    revokeStemUrls();
    sourcePcmRef.current = null;
    analysisRef.current = null;
    separationRef.current = null;
    setSourceAudioBuffer(null);
    setSourceAudioUrl(null);
    setStemBuffers({});
    setStemBlobUrls({});
    setVocalFreeBuffer(null);
    setVocalFreeUrl(null);
  }, [revokeStemUrls]);

  // Revoke object URLs & close buffer context on unmount.
  useEffect(() => {
    return () => {
      if (sourceObjUrlRef.current) URL.revokeObjectURL(sourceObjUrlRef.current);
      stemObjUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      if (vocalFreeObjUrlRef.current) URL.revokeObjectURL(vocalFreeObjUrlRef.current);
      if (bufCtxRef.current && bufCtxRef.current.state !== "closed") {
        bufCtxRef.current.close().catch(() => {});
      }
    };
  }, []);

  // Load backend project ONLY when explicitly selected (e.g. from Library tab).
  useEffect(() => {
    if (!selectedProjectId || !backendConnected) return;
    let cancelled = false;
    setBusy(true);
    getProject(selectedProjectId, apiBaseUrl)
      .then((raw) => {
        if (cancelled) return;
        resetAudioAssets();
        const norm = normalizeBackendProject(raw);
        setProject(norm);
        setCompiledStyle(wizardProjectToStyleDocument(norm));
        setCompiledStyBytes(null);
        setActivePhase(Math.max(1, Math.min(6, norm.current_phase || 1)));
        if (isAudioSourceType(norm.source_type)) {
          const wavUrl = buildApiUrl(
            `/api/projects/${encodeURIComponent(norm.id)}/audio.wav`,
            apiBaseUrl
          );
          setSourceAudioUrl(wavUrl);
          setVocalFreeUrl(norm.phase2.stems?.instrumental?.url
            ? buildApiUrl(norm.phase2.stems.instrumental.url, apiBaseUrl)
            : wavUrl);
        }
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
  }, [apiBaseUrl, backendConnected, resetAudioAssets, selectedProjectId]);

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
          const msg = JSON.parse(String(evt.data)) as ProgressState;
          if (msg.stage === "connected") return;
          setProgress(msg);
          if (msg.status === "complete" || msg.status === "error") {
            window.setTimeout(() => setProgress(null), 1800);
          }
        } catch {
          // Ignore non-JSON frames.
        }
      };
      ws.onerror = () => {
        // REST endpoints report errors directly.
      };
    } catch {
      // Ignore WS restrictions.
    }
    return () => {
      ws?.close();
      wsRef.current = null;
    };
  }, [apiBaseUrl, isBackendProject, project.id]);

  /** Run real on-device Phase 1 DSP analysis on decoded StereoPcm and hydrate WizardProject. */
  const ingestPcmOnDevice = useCallback(
    async (
      pcm: StereoPcm,
      title: string,
      filename: string,
      sourceKind: "audio" | "url" | "mic",
      blobForUrl?: Blob,
      overrideOpts?: { overrideBpm?: number; overrideMeter?: [number, number] }
    ) => {
      setProgress({
        phase: 1,
        stage: "analyze",
        percent: 50,
        message: "Analyzing real waveform, BPM, beats, key & 35-chord progression…",
        status: "running",
      });

      const analysis = await analyzeAudioInBrowser(pcm.left, pcm.right, pcm.sampleRate, overrideOpts);
      sourcePcmRef.current = pcm;
      analysisRef.current = analysis;
      separationRef.current = null;
      revokeStemUrls();
      setStemBuffers({});
      setStemBlobUrls({});
      setVocalFreeBuffer(null);
      setVocalFreeUrl(null);

      // Build playable AudioBuffer + optional ObjectURL fallback.
      const ab = stereoToAudioBuffer(pcm.left, pcm.right, pcm.sampleRate);
      setSourceAudioBuffer(ab);
      if (sourceObjUrlRef.current) {
        URL.revokeObjectURL(sourceObjUrlRef.current);
        sourceObjUrlRef.current = null;
      }
      if (blobForUrl) {
        const objUrl = URL.createObjectURL(blobForUrl);
        sourceObjUrlRef.current = objUrl;
        setSourceAudioUrl(objUrl);
      } else {
        setSourceAudioUrl(null);
      }

      const detectedSections = detectSectionsInBrowser(
        analysis.energy_per_bar,
        analysis.total_bars,
        analysis.time_sig_num,
        analysis.time_sig_denom,
        analysis.bpm
      );

      const base = createEmptyWizardProject(title);
      const nextProj: WizardProject = {
        ...base,
        name: title,
        source_type: sourceKind,
        source_filename: filename,
        current_phase: 1,
        approved_phases: { "1": false, "2": false, "3": false, "4": false, "5": false, "6": false },
        phase1: {
          bpm: analysis.bpm,
          time_sig_num: analysis.time_sig_num,
          time_sig_denom: analysis.time_sig_denom,
          beat1_offset_sec: analysis.beat1_offset_sec,
          total_bars: analysis.total_bars,
          duration_sec: analysis.duration_sec,
          key_sig_sf: analysis.key_sig_sf,
          key_sig_mi: analysis.key_sig_mi,
          key_label: analysis.key_label,
          chords_per_bar: analysis.chords_per_bar.map((c) => ({
            bar: c.bar,
            start_sec: c.start_sec,
            end_sec: c.end_sec,
            root: c.root,
            root_name: c.root_name,
            chord_type: c.chord_type,
            chord_type_id: c.chord_type_id,
            label: c.label,
            confidence: c.confidence,
            bass_note: c.bass_note ?? undefined,
          })),
          waveform_peaks: analysis.waveform_peaks,
          beat_times_sec: analysis.beat_times_sec,
          bar_boundaries_sec: analysis.bar_boundaries_sec,
          energy_per_bar: analysis.energy_per_bar,
          engine_used: analysis.engine_used,
        },
        phase2: {
          mode: "fast",
          indian_percussion_mode: false,
          stems: {},
          indian_perc_events: [],
          vocals_removed: false,
          engine_used: "pending",
        },
        phase3: {
          sections: detectedSections.map((s) => ({
            name: s.name,
            start_bar: s.start_bar,
            bars: s.bars,
            energy_label: s.energy_label,
            confidence: s.confidence,
          })),
          genre: "pop_rock",
          advisor_source: detectedSections[0]?.advisor_source ?? "on_device_energy",
        },
      };

      setProject(nextProj);
      setCompiledStyle(null);
      setCompiledStyBytes(null);
      setActivePhase(1);
      setNotice({
        kind: "success",
        text: `Analyzed "${title}" (${analysis.bpm} BPM, ${analysis.time_sig_num}/${analysis.time_sig_denom}, ${analysis.key_label}, ${analysis.total_bars} bars) on-device!`,
      });
    },
    [revokeStemUrls, stereoToAudioBuffer]
  );

  // Upload Audio File, Mic Recording, or .mid/.sty Import — ALWAYS ENABLED!
  const handleUploadFile = async (file: File) => {
    setBusy(true);
    setNotice(null);
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    const kind = inferSourceKindFromFile(file);
    const cleanTitle = file.name.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || "My Song";

    try {
      if (backendConnected) {
        setProgress({
          phase: 1,
          stage: "upload",
          percent: 18,
          message: `Uploading "${file.name}" to Full AI Backend…`,
          status: "running",
        });
        const form = new FormData();
        form.append("file", file);
        form.append("name", cleanTitle);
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
            // Keep HTTP status.
          }
          throw new Error(detail);
        }
        const created = (await res.json()) as Record<string, unknown>;
        let norm = normalizeBackendProject(created);
        onProjectChanged?.();
        resetAudioAssets();

        if (isAudioSourceType(norm.source_type)) {
          setProgress({
            phase: 1,
            stage: "analyze",
            percent: 45,
            message: "Analyzing tempo, meter, beats & chords on backend…",
            status: "running",
          });
          const analyzed = await apiFetch<{ project: Record<string, unknown> }>(
            `/api/projects/${encodeURIComponent(norm.id)}/phase1/analyze`,
            { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
            apiBaseUrl,
            90000
          );
          norm = normalizeBackendProject(analyzed.project);
          const wavUrl = buildApiUrl(
            `/api/projects/${encodeURIComponent(norm.id)}/audio.wav`,
            apiBaseUrl
          );
          setSourceAudioUrl(wavUrl);
          setVocalFreeUrl(wavUrl);
        }
        setProject(norm);
        setCompiledStyle(null);
        setCompiledStyBytes(null);
        setActivePhase(1);
        setNotice({
          kind: "success",
          text: `Imported & analyzed "${file.name}" on Full AI Backend.`,
        });
        return;
      }

      // Standalone On-Device Mode:
      if (ext === "sty") {
        resetAudioAssets();
        const buf = new Uint8Array(await file.arrayBuffer());
        const doc = parseSff2(buf);
        const hydrated = styleDocToWizardProject(doc, "sty", file.name);
        setProject(hydrated);
        setCompiledStyle(doc);
        setCompiledStyBytes(buf);
        setActivePhase(1);
        setNotice({
          kind: "success",
          text: `Parsed Yamaha SFF2 style "${doc.name}" on-device.`,
        });
        return;
      }

      if (ext === "mid" || ext === "midi") {
        resetAudioAssets();
        const buf = new Uint8Array(await file.arrayBuffer());
        const doc = parseMidi(buf, cleanTitle);
        const hydrated = styleDocToWizardProject(doc, "midi", file.name);
        setProject(hydrated);
        setCompiledStyle(doc);
        setCompiledStyBytes(null);
        setActivePhase(1);
        setNotice({
          kind: "success",
          text: `Parsed MIDI "${file.name}" into Yamaha Ch 9–16 slots on-device.`,
        });
        return;
      }

      // Real audio file / mic recording -> decode & analyze right in the browser!
      setProgress({
        phase: 1,
        stage: "decode",
        percent: 20,
        message: `Decoding "${file.name}" via WebAudio…`,
        status: "running",
      });
      const pcm = await decodeAudioFileInBrowser(file, getBufferContext() ?? undefined);
      await ingestPcmOnDevice(pcm, cleanTitle, file.name, kind === "mic" ? "mic" : "audio", file);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  // Re-analyze loaded audio on-device (or backend) using current BPM/meter override.
  const handleReanalyze = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (isBackendProject) {
        setProgress({
          phase: 1,
          stage: "analyze",
          percent: 35,
          message: "Re-analyzing audio on backend…",
          status: "running",
        });
        const res = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(project.id)}/phase1/analyze`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
          apiBaseUrl,
          90000
        );
        setProject(normalizeBackendProject(res.project));
        setNotice({ kind: "success", text: "Re-analyzed song on backend." });
        return;
      }

      const pcm = sourcePcmRef.current;
      if (!pcm) {
        setNotice({ kind: "warn", text: "Load an audio file, link, or recording first." });
        return;
      }
      await ingestPcmOnDevice(
        pcm,
        project.name,
        project.source_filename ?? "audio.wav",
        project.source_type === "mic" ? "mic" : project.source_type === "url" ? "url" : "audio",
        undefined,
        {
          overrideBpm: project.phase1.bpm,
          overrideMeter: [project.phase1.time_sig_num, project.phase1.time_sig_denom],
        }
      );
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  // Paste Link (Direct Audio URL + YouTube URL) — ALWAYS ENABLED!
  const handleSubmitUrl = async (url: string) => {
    setBusy(true);
    setNotice(null);
    setProgress({
      phase: 1,
      stage: "fetch",
      percent: 12,
      message: backendConnected
        ? "Fetching audio via backend yt-dlp…"
        : "Fetching audio stream in browser (free CORS/Piped)…",
      status: "running",
    });
    try {
      if (backendConnected) {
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
        resetAudioAssets();

        setProgress({
          phase: 1,
          stage: "analyze",
          percent: 55,
          message: "Analyzing fetched song on backend…",
          status: "running",
        });
        const analyzed = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(norm.id)}/phase1/analyze`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
          apiBaseUrl,
          90000
        );
        norm = normalizeBackendProject(analyzed.project);
        const wavUrl = buildApiUrl(
          `/api/projects/${encodeURIComponent(norm.id)}/audio.wav`,
          apiBaseUrl
        );
        setSourceAudioUrl(wavUrl);
        setVocalFreeUrl(wavUrl);
        setProject(norm);
        setCompiledStyle(null);
        setCompiledStyBytes(null);
        setActivePhase(1);
        setNotice({ kind: "success", text: `Fetched & analyzed "${norm.name}" via backend.` });
        return;
      }

      // On-Device free URL fetcher (supports direct MP3/WAV/M4A/OGG/FLAC + YouTube via free mirrors!)
      const customPipedUrl = readCustomPipedUrl();
      const fetched = await fetchAudioFromUrlInBrowser(url, {
        customPipedUrl,
        onProgress: (stage, pct, msg) => {
          setProgress({
            phase: 1,
            stage,
            percent: Math.round(pct * 0.45),
            message: msg,
            status: "running",
          });
        },
      });
      const blob = new Blob([fetched.arrayBuffer]);
      setProgress({
        phase: 1,
        stage: "decode",
        percent: 48,
        message: `Decoding "${fetched.title}"…`,
        status: "running",
      });
      const pcm = await decodeAudioFileInBrowser(
        fetched.arrayBuffer,
        getBufferContext() ?? undefined
      );
      await ingestPcmOnDevice(pcm, fetched.title, fetched.filename, "url", blob);
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  // Real Phase 2 Stem Separation (10 real stems on-device OR Demucs 6-stem on backend!)
  const runRealSeparation = useCallback(
    async (mode: "fast" | "demucs", indianMode: boolean) => {
      if (isBackendProject && isAudioSourceType(project.source_type)) {
        setProgress({
          phase: 2,
          stage: mode,
          percent: 12,
          message:
            mode === "demucs"
              ? "Running Demucs htdemucs_6s on backend…"
              : "Running fast spectral stem split on backend…",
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
        const norm = normalizeBackendProject(res.project);
        setProject(norm);
        const instStemUrl = norm.phase2.stems?.instrumental?.url
          ? buildApiUrl(norm.phase2.stems.instrumental.url, apiBaseUrl)
          : buildApiUrl(`/api/projects/${encodeURIComponent(norm.id)}/audio.wav`, apiBaseUrl);
        setVocalFreeUrl(instStemUrl);
        setNotice({
          kind: "success",
          text: `Separated real stems via backend (${norm.phase2.engine_used || mode}).`,
        });
        return;
      }

      const pcm = sourcePcmRef.current;
      if (!pcm) return;

      setProgress({
        phase: 2,
        stage: "separate",
        percent: 5,
        message: "Separating 10 real stems (Mid/Side Vocal Cancel + Median HPSS)…",
        status: "running",
      });

      const sep = await separateStemsInBrowser(pcm.left, pcm.right, pcm.sampleRate, {
        indianPercussionMode: indianMode,
        onProgress: (stage, pct, msg) => {
          setProgress({
            phase: 2,
            stage,
            percent: Math.round(pct),
            message: msg,
            status: "running",
          });
        },
      });
      separationRef.current = sep;

      // Convert real separated stems to AudioBuffers + WAV Blob URLs for playback & download.
      revokeStemUrls();
      const nextBuffers: Record<string, AudioBuffer> = {};
      const nextUrls: Record<string, string> = {};
      const nextMeta: Record<string, StemMetadata> = {};
      const createdUrls: string[] = [];

      for (const stemName of ALL_BROWSER_STEM_NAMES) {
        const st = sep.stems[stemName];
        if (!st) continue;
        const ab = stereoToAudioBuffer(st.left, st.right, st.sampleRate);
        if (ab) nextBuffers[stemName] = ab;
        const wavBytes = st.getWavBytes();
        const url = URL.createObjectURL(
          new Blob([wavBytes.slice().buffer], { type: "audio/wav" })
        );
        createdUrls.push(url);
        nextUrls[stemName] = url;
        nextMeta[stemName] = {
          name: stemName,
          rms_db: st.rms_db,
          pan_est: st.pan_estimate,
          duration_sec: st.duration_sec,
        };
      }

      stemObjUrlsRef.current = createdUrls;
      setStemBuffers(nextBuffers);
      setStemBlobUrls(nextUrls);

      const vfBuf = stereoToAudioBuffer(
        sep.vocalFreeMix.left,
        sep.vocalFreeMix.right,
        sep.vocalFreeMix.sampleRate
      );
      setVocalFreeBuffer(vfBuf);
      const vfWav = encodeStereoWav(
        sep.vocalFreeMix.left,
        sep.vocalFreeMix.right,
        sep.vocalFreeMix.sampleRate
      );
      const vfUrl = URL.createObjectURL(
        new Blob([vfWav.slice().buffer], { type: "audio/wav" })
      );
      vocalFreeObjUrlRef.current = vfUrl;
      setVocalFreeUrl(vfUrl);

      setProject((prev) => ({
        ...prev,
        phase2: {
          mode: "fast",
          indian_percussion_mode: indianMode,
          stems: nextMeta,
          indian_perc_events: sep.indian_perc_events.map((h) => ({ ...h })),
          vocals_removed: sep.vocals_removed,
          engine_used: sep.engine_used,
        },
        phase4: {
          ...prev.phase4,
          mix_estimates: Object.fromEntries(
            Object.entries(sep.mix_estimates).map(([k, v]) => [
              k,
              { volume: v.volume, pan: v.pan, reverb: v.reverb, rms_db: v.rms_db },
            ])
          ),
        },
      }));

      setNotice({
        kind: "success",
        text: sep.truncated
          ? `Separated 10 real stems (first 180s for mobile RAM safety). Vocals muted by default!`
          : `Separated 10 real stems via ${sep.engine_used}. Vocals muted by default!`,
      });
    },
    [
      apiBaseUrl,
      isBackendProject,
      project.id,
      project.source_type,
      revokeStemUrls,
      stereoToAudioBuffer,
    ]
  );

  // Real Phase 4 Transcription (Spotify Basic Pitch ONNX + real drum/IndianKit velocity transcription!)
  const runRealTranscription = useCallback(
    async (overrideProject?: WizardProject) => {
      const targetProj = overrideProject ?? project;

      if (isBackendProject) {
        setProgress({
          phase: 4,
          stage: "transcribe",
          percent: 20,
          message: "Transcribing stems to quantized MIDI on backend…",
          status: "running",
        });
        const res = await apiFetch<{ project: Record<string, unknown> }>(
          `/api/projects/${encodeURIComponent(targetProj.id)}/phase4/transcribe`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              quantize_grid: targetProj.phase4.quantize_grid,
              quantize_strength: targetProj.phase4.quantize_strength,
              swing: targetProj.phase4.swing,
              ref_chord_root: targetProj.phase4.ref_chord_root,
              ref_chord_type: targetProj.phase4.ref_chord_type,
            }),
          },
          apiBaseUrl,
          180000
        );
        const norm = normalizeBackendProject(res.project);
        setProject(norm);
        setNotice({
          kind: "success",
          text: `Transcribed MIDI on backend (${norm.phase4.engine_used || "basic-pitch"}).`,
        });
        return;
      }

      const sep = separationRef.current;
      const analysis = analysisRef.current;
      if (!sep || !analysis) return;

      setProgress({
        phase: 4,
        stage: "transcribe",
        percent: 8,
        message: "Loading Spotify Basic Pitch ONNX & transcribing real stems…",
        status: "running",
      });

      const tx = await transcribeProjectSectionsInBrowser(
        sep,
        analysis,
        targetProj.phase3.sections.map((s) => ({
          name: s.name,
          start_bar: s.start_bar,
          bars: s.bars,
        })),
        {
          indianPercussionMode: targetProj.phase2.indian_percussion_mode,
          quantizeGrid: targetProj.phase4.quantize_grid,
          quantizeStrength: targetProj.phase4.quantize_strength,
          swing: targetProj.phase4.swing,
          refChordRoot: targetProj.phase4.ref_chord_root,
          refChordType: targetProj.phase4.ref_chord_type,
          useOnnx: true,
          onProgress: (stage, pct, msg) => {
            setProgress({
              phase: 4,
              stage,
              percent: Math.round(pct),
              message: msg,
              status: "running",
            });
          },
        }
      );

      setProject((prev) => ({
        ...prev,
        phase4: {
          ...prev.phase4,
          section_notes: buildSectionNotesRecord(tx.sectionNotes),
          engine_used: tx.engineUsed,
        },
      }));
      setNotice({
        kind: "success",
        text: `Transcribed ${tx.totalNotes} real notes via ${tx.engineUsed}!`,
      });
    },
    [apiBaseUrl, isBackendProject, project]
  );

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

  const handleRenameProject = (name: string) => {
    setProject((prev) => ({
      ...prev,
      name,
      phase6: { validation_report: null, compiled_at: null },
    }));
  };

  const handleApprovePhase1 = async () => {
    if (!hasSource) {
      setNotice({
        kind: "warn",
        text: "Load an audio file, paste a link, record live mic audio, or import a .mid / .sty file first.",
      });
      return;
    }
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
        setActivePhase(2);
      } else {
        setProject((prev) => ({
          ...prev,
          approved_phases: {
            ...invalidateApprovalsFrom(prev.approved_phases, 2),
            "1": true,
          },
          current_phase: 2,
        }));
        setActivePhase(2);
        // Automatically kick off real 10-stem DSP separation when entering Phase 2!
        if (hasAudioSource && sourcePcmRef.current && Object.keys(project.phase2.stems).length === 0) {
          await runRealSeparation("fast", project.phase2.indian_percussion_mode);
        }
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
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
      await runRealSeparation(mode, indianMode);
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
      } else if (analysisRef.current) {
        const a = analysisRef.current;
        const detected = detectSectionsInBrowser(
          a.energy_per_bar,
          a.total_bars,
          project.phase1.time_sig_num,
          project.phase1.time_sig_denom,
          project.phase1.bpm
        );
        setProject((prev) => ({
          ...prev,
          phase3: {
            ...prev.phase3,
            sections: detected.map((s) => ({
              name: s.name,
              start_bar: s.start_bar,
              bars: s.bars,
              energy_label: s.energy_label,
              confidence: s.confidence,
            })),
            advisor_source: detected[0]?.advisor_source ?? "on_device_energy",
          },
        }));
        setNotice({
          kind: "success",
          text: "Auto-detected all 15 canonical sections from your song's real energy curve.",
        });
      } else {
        const nextSecs = defaultSectionMappings();
        setProject((prev) => ({
          ...prev,
          phase3: {
            ...prev.phase3,
            sections: nextSecs,
            advisor_source: "canonical_layout",
          },
        }));
        setNotice({
          kind: "success",
          text: "Applied canonical bar mapping across all 15 sections.",
        });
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
        setActivePhase(4);
      } else {
        const updatedProj: WizardProject = {
          ...project,
          approved_phases: {
            ...invalidateApprovalsFrom(project.approved_phases, 4),
            "1": true,
            "2": true,
            "3": true,
          },
          current_phase: 4,
        };
        setProject(updatedProj);
        setActivePhase(4);

        // Automatically run Spotify Basic Pitch ONNX + drum transcription if not yet run!
        const existingNotes = Object.values(project.phase4.section_notes ?? {}).reduce(
          (acc, chMap) =>
            acc + Object.values(chMap ?? {}).reduce((s, arr) => s + arr.length, 0),
          0
        );
        if (hasAudioSource && separationRef.current && analysisRef.current && existingNotes === 0) {
          await runRealTranscription(updatedProj);
        }
      }
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  // Phase 4
  const handleTranscribeStems = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await runRealTranscription();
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
        setProject((prev) => {
          const shouldAutoAssign = !prev.phase5.advisor_source;
          const autoPhase5 = shouldAutoAssign
            ? smartSuggestVoices(
                prev.phase2.indian_percussion_mode ? "indian_devotional" : prev.phase5.genre,
                prev.phase2.indian_percussion_mode,
                prev.phase2.stems,
                prev.phase4.mix_estimates
              )
            : prev.phase5;
          return {
            ...prev,
            approved_phases: {
              ...invalidateApprovalsFrom(prev.approved_phases, 5),
              "1": true,
              "2": true,
              "3": true,
              "4": true,
            },
            phase5: autoPhase5,
            current_phase: 5,
          };
        });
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
        setNotice({
          kind: "success",
          text: "Applied AI/DB-verified PSR-SX920 voices, CASM & OTS!",
        });
      } else {
        const suggested = smartSuggestVoices(
          genre,
          project.phase2.indian_percussion_mode,
          project.phase2.stems,
          project.phase4.mix_estimates
        );
        setProject((prev) => ({
          ...prev,
          approved_phases: invalidateApprovalsFrom(prev.approved_phases, 6),
          phase5: suggested,
        }));
        setNotice({
          kind: "success",
          text: `Assigned DB-verified PSR-SX920 voices + extracted stem CC7/CC10/CC91 mix (${suggested.advisor_source}).`,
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

  const runLocalCompile = useCallback((targetProj: WizardProject) => {
    const localStyle = wizardProjectToStyleDocument(targetProj);
    const localBytes = writeSff2(localStyle);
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
    return { localStyle, localBytes, report };
  }, []);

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
        setActivePhase(6);
      } else {
        const updatedProj: WizardProject = {
          ...project,
          approved_phases: {
            ...invalidateApprovalsFrom(project.approved_phases, 6),
            "1": true,
            "2": true,
            "3": true,
            "4": true,
            "5": true,
          },
          current_phase: 6,
        };
        setProject(updatedProj);
        setActivePhase(6);
        // Compile immediately so Phase 6 opens ready with PSR-SX920 validation report!
        const { report, localBytes } = runLocalCompile(updatedProj);
        setNotice({
          kind: report.valid ? "success" : "warn",
          text: report.valid
            ? `Compiled ${safeSlug(updatedProj.name)}.S920.sty (${(localBytes.length / 1024).toFixed(1)} KB) — PSR-SX920 Ready!`
            : `Compiled with ${report.errors.length} error(s). Check report below.`,
        });
      }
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
        const { report } = runLocalCompile(project);
        setNotice({
          kind: report.valid ? "success" : "warn",
          text: report.valid
            ? `Compiled ${safeSlug(project.name)}.S920.sty (${(localBytes.length / 1024).toFixed(1)} KB) — PSR-SX920 Ready!`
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
      {/* Real-Engine Status Pill (Zero Demo / Zero Static Mode banner!) */}
      <div
        id="wizard-engine-pill"
        className={`wz-engine-pill ${backendConnected ? "wz-engine-backend" : ""}`}
        role="status"
      >
        <Cpu size={13} />
        <span>
          {backendConnected
            ? "Full AI Backend · Demucs 6-Stem + yt-dlp"
            : "On-Device AI · Basic Pitch ONNX + 10-Stem DSP (Free)"}
        </span>
      </div>

      {/* Header strip */}
      <div className="wz-header">
        <div className="wz-title-group">
          <span className="wz-project-name">
            {hasSource ? project.name : "New Style from Song"}
          </span>
          <span className="wz-project-meta">
            {hasSource
              ? `${project.phase1.bpm} BPM · ${project.phase1.time_sig_num}/${project.phase1.time_sig_denom} · ${project.phase1.key_label} · Out: ${outputMode.toUpperCase()}${midiConnected ? " (USB MIDI)" : ""}`
              : `No source loaded yet · Out: ${outputMode.toUpperCase()}${midiConnected ? " (USB MIDI)" : ""}`}
          </span>
        </div>
        <span className={`wz-badge ${hasSource ? "wz-badge-emerald" : "wz-badge-cyan"}`}>
          {hasSource ? project.source_type.toUpperCase() : "Phase 1 Ready"}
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

      {/* Live WebSocket / On-Device DSP Progress Bar */}
      {progress && (
        <div
          className="wz-progress-wrap"
          role="progressbar"
          aria-valuenow={progress.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="wz-progress-head">
            <span>{progress.message}</span>
            <span>{progress.percent}%</span>
          </div>
          <div className="wz-progress-track">
            <div
              className="wz-progress-fill"
              style={{ width: `${Math.max(4, progress.percent)}%` }}
            />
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
          hasSource={hasSource}
          backendConnected={backendConnected}
          busy={busy}
          audioBuffer={sourceAudioBuffer}
          audioUrl={sourceAudioUrl}
          onUploadFile={handleUploadFile}
          onSubmitUrl={handleSubmitUrl}
          onRenameProject={handleRenameProject}
          onReanalyze={hasAudioSource ? handleReanalyze : undefined}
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
          stemBuffers={stemBuffers}
          stemBlobUrls={stemBlobUrls}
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
          vocalFreeBuffer={vocalFreeBuffer}
          vocalFreeUrl={vocalFreeUrl}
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
          hasAudioSource={hasAudioSource}
          busy={busy}
          isWideEditor={isWideEditor}
          outputMode={outputMode}
          vocalFreeBuffer={vocalFreeBuffer}
          vocalFreeUrl={vocalFreeUrl}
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
