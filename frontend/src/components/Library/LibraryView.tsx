import { useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileUp,
  FolderOpen,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  deleteProject,
  triggerFileDownload,
  type ProjectSummary,
} from "../../api/client";
import { parseSff2 } from "../../engine/sff2Parser";
import { validateSff2Client, writeMidi, writeSff2 } from "../../engine/sff2Writer";
import type { StyleDocument, ValidationReport } from "../../engine/types";

export interface LibraryViewProps {
  activeStyle: StyleDocument | null;
  activeRawBytes: Uint8Array | null;
  backendConnected: boolean;
  apiBaseUrl: string;
  projects: ProjectSummary[];
  onRefreshProjects: () => Promise<void>;
  onOpenProjectInWizard: (projectId: string) => void;
  onLoadSampleToPlay: (key: "worship" | "indian") => Promise<void>;
  onImportFileToPlay: (file: File) => Promise<void>;
  onNotify: (msg: string) => void;
}

const BUILTIN_SAMPLES: ReadonlyArray<{
  key: "worship" | "indian";
  title: string;
  filename: string;
  meta: string;
  idPrefix: string;
}> = [
  {
    key: "worship",
    title: "Worship Ballad 4/4",
    filename: "WorshipBallad_4_4.S920.sty",
    meta: "SFF2 · 4/4 · 74 BPM · 15 sections · 4 OTS",
    idPrefix: "worship",
  },
  {
    key: "indian",
    title: "Indian Devotional 6/8",
    filename: "IndianDevotional_6_8.S920.sty",
    meta: "SFF2 · 6/8 · 92 BPM · IndianKit · 4 OTS",
    idPrefix: "indian",
  },
];

function safeFileBase(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "CustomStyle";
}

function getBaseUrl(): string {
  const base = import.meta.env.BASE_URL ?? "./";
  return base.endsWith("/") ? base : `${base}/`;
}

export function LibraryView({
  activeStyle,
  activeRawBytes,
  backendConnected,
  apiBaseUrl,
  projects,
  onRefreshProjects,
  onOpenProjectInWizard,
  onLoadSampleToPlay,
  onImportFileToPlay,
  onNotify,
}: LibraryViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [reportTarget, setReportTarget] = useState<string | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runValidateSample = async (sample: (typeof BUILTIN_SAMPLES)[number]) => {
    setBusyKey(sample.key);
    try {
      const res = await fetch(`${getBaseUrl()}samples/${sample.filename}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const doc = parseSff2(bytes);
      const resReport = validateSff2Client(doc, bytes);
      setReportTarget(sample.filename);
      setReport(resReport);
      onNotify(
        resReport.valid
          ? `${sample.filename} passed SFF2 validation.`
          : `${sample.filename} has ${resReport.errors.length} error(s).`
      );
    } catch (err) {
      onNotify(`Validation failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const runDownloadSample = async (sample: (typeof BUILTIN_SAMPLES)[number]) => {
    try {
      const res = await fetch(`${getBaseUrl()}samples/${sample.filename}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      triggerFileDownload(bytes, sample.filename, "application/octet-stream");
      onNotify(`Downloaded ${sample.filename}`);
    } catch (err) {
      onNotify(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const runValidateActive = () => {
    if (!activeStyle) return;
    const raw = activeRawBytes ?? writeSff2(activeStyle);
    const resReport = validateSff2Client(activeStyle, raw);
    setReportTarget(`${safeFileBase(activeStyle.name)}.S920.sty`);
    setReport(resReport);
  };

  const handleExportSty = () => {
    if (!activeStyle) return;
    try {
      const bytes = activeRawBytes ?? writeSff2(activeStyle);
      const filename = `${safeFileBase(activeStyle.name)}.S920.sty`;
      triggerFileDownload(bytes, filename, "application/octet-stream");
      onNotify(`Exported ${filename}`);
    } catch (err) {
      onNotify(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportMid = () => {
    if (!activeStyle) return;
    try {
      const bytes = writeMidi(activeStyle);
      const filename = `${safeFileBase(activeStyle.name)}.mid`;
      triggerFileDownload(bytes, filename, "audio/midi");
      onNotify(`Exported ${filename}`);
    } catch (err) {
      onNotify(`MIDI export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportJson = () => {
    if (!activeStyle) return;
    const json = JSON.stringify(activeStyle, null, 2);
    const filename = `${safeFileBase(activeStyle.name)}.sxproj.json`;
    triggerFileDownload(json, filename, "application/json");
    onNotify(`Exported ${filename}`);
  };

  const handleDeleteProject = async (id: string, name: string) => {
    setBusyKey(`del-${id}`);
    try {
      await deleteProject(id, apiBaseUrl);
      await onRefreshProjects();
      onNotify(`Deleted project "${name}".`);
    } catch (err) {
      onNotify(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const totalSections = activeStyle
    ? activeStyle.sections.filter((s) => s.name !== "SInt").length
    : 0;

  return (
    <div className="lib-layout">
      <div className="lib-col">
        {/* Factory Reference Styles */}
        <section className="console-panel" aria-label="Factory Reference Styles">
          <div className="console-panel-head">
            <span className="console-label">Factory Reference Styles</span>
            <span className="ui-badge is-emerald">SFF2 Ready</span>
          </div>

          {BUILTIN_SAMPLES.map((sample) => (
            <div key={sample.key} className="lib-card">
              <div className="lib-card-head">
                <div>
                  <h3 className="lib-card-title">{sample.title}</h3>
                  <div className="lib-card-meta">{sample.filename}</div>
                  <div className="lib-card-meta">{sample.meta}</div>
                </div>
              </div>
              <div className="lib-actions">
                <button
                  id={`btn-lib-load-${sample.idPrefix}`}
                  type="button"
                  className="ui-btn is-primary is-sm"
                  onClick={() => void onLoadSampleToPlay(sample.key)}
                >
                  <Play size={12} />
                  Load in Play
                </button>
                <button
                  id={`btn-lib-validate-${sample.idPrefix}`}
                  type="button"
                  className="ui-btn is-sm"
                  disabled={busyKey === sample.key}
                  onClick={() => void runValidateSample(sample)}
                >
                  <ShieldCheck size={12} />
                  Validate
                </button>
                <button
                  id={`btn-lib-dl-${sample.idPrefix}`}
                  type="button"
                  className="ui-btn is-sm"
                  onClick={() => void runDownloadSample(sample)}
                >
                  <Download size={12} />
                  Download .sty
                </button>
              </div>
            </div>
          ))}
        </section>

        {/* Client-side File Importer */}
        <section className="console-panel" aria-label="Import Style or MIDI">
          <div className="console-panel-head">
            <span className="console-label">Client-Side Import</span>
            <span className="ui-badge">No Backend Needed</span>
          </div>
          <div
            id="dropzone-import"
            className={`dropzone${dragOver ? " is-dragover" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void onImportFileToPlay(file);
            }}
          >
            <FileUp size={20} style={{ color: "var(--accent-cyan)" }} />
            <span>
              Drop a Yamaha <code>.sty</code> or SMF <code>.mid</code> file here
            </span>
            <button
              id="btn-lib-pick-import"
              type="button"
              className="ui-btn is-sm"
              onClick={() => fileInputRef.current?.click()}
            >
              Choose File
            </button>
            <input
              ref={fileInputRef}
              id="input-lib-import"
              type="file"
              accept=".sty,.s920.sty,.mid,.midi"
              className="hidden-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void onImportFileToPlay(file);
                e.target.value = "";
              }}
            />
          </div>
        </section>

        {/* Saved Backend Projects */}
        <section className="console-panel" aria-label="Saved Backend Projects">
          <div className="console-panel-head">
            <span className="console-label">Saved Backend Projects</span>
            {backendConnected && (
              <button
                id="btn-lib-refresh-projects"
                type="button"
                className="ui-btn is-sm"
                onClick={() => void onRefreshProjects()}
              >
                <RefreshCw size={12} />
                Refresh
              </button>
            )}
          </div>

          {!backendConnected ? (
            <div className="empty-state">
              On-Device AI (Free) active. Connect a Python AI Backend (or free Colab GPU) in Settings to manage server-side projects.
            </div>
          ) : projects.length === 0 ? (
            <div className="empty-state">
              No saved projects yet. Open the Create tab to start a new style wizard.
            </div>
          ) : (
            projects.map((p) => (
              <div key={p.id} className="lib-card">
                <div className="lib-card-head">
                  <div>
                    <h3 className="lib-card-title">{p.name}</h3>
                    <div className="lib-card-meta">
                      {p.source_type ?? "project"} · Phase {p.current_phase ?? 1}
                      {p.bpm ? ` · ${Math.round(p.bpm)} BPM` : ""}
                      {p.time_sig_num && p.time_sig_denom
                        ? ` · ${p.time_sig_num}/${p.time_sig_denom}`
                        : ""}
                    </div>
                  </div>
                </div>
                <div className="lib-actions">
                  <button
                    id={`btn-open-proj-${p.id}`}
                    type="button"
                    className="ui-btn is-primary is-sm"
                    onClick={() => onOpenProjectInWizard(p.id)}
                  >
                    <FolderOpen size={12} />
                    Open in Wizard
                  </button>
                  <button
                    id={`btn-del-proj-${p.id}`}
                    type="button"
                    className="ui-btn is-danger is-sm"
                    disabled={busyKey === `del-${p.id}`}
                    onClick={() => void handleDeleteProject(p.id, p.name)}
                  >
                    <Trash2 size={12} />
                    Delete
                  </button>
                </div>
              </div>
            ))
          )}
        </section>
      </div>

      {/* RIGHT COLUMN (Active Style Export & SFF2 Validation Report) */}
      <div className="lib-col">
        <section className="console-panel" aria-label="Active Style Export">
          <div className="console-panel-head">
            <span className="console-label">Active Style Export</span>
            <span className="ui-badge is-cyan">{activeStyle ? activeStyle.format_version : "NONE"}</span>
          </div>

          {!activeStyle ? (
            <div className="empty-state">
              Load a factory reference style or import a `.sty` / `.mid` file to export.
            </div>
          ) : (
            <>
              <div className="lib-card">
                <h3 className="lib-card-title">{activeStyle.name}</h3>
                <div className="lib-card-meta">
                  {Math.round(activeStyle.tempo_bpm)} BPM · {activeStyle.time_sig_num}/{activeStyle.time_sig_denom} ·{" "}
                  {totalSections} sections · {activeStyle.channels.length} channels ·{" "}
                  {activeStyle.ots_presets.length} OTS
                </div>
                <div className="lib-actions">
                  <button
                    id="btn-export-sty"
                    type="button"
                    className="ui-btn is-primary is-sm"
                    onClick={handleExportSty}
                  >
                    <Download size={12} />
                    .S920.sty
                  </button>
                  <button
                    id="btn-export-mid"
                    type="button"
                    className="ui-btn is-sm"
                    onClick={handleExportMid}
                  >
                    <Download size={12} />
                    .mid
                  </button>
                  <button
                    id="btn-export-json"
                    type="button"
                    className="ui-btn is-sm"
                    onClick={handleExportJson}
                  >
                    <Download size={12} />
                    .sxproj.json
                  </button>
                </div>
              </div>

              <button
                id="btn-validate-active"
                type="button"
                className="ui-btn is-emerald"
                onClick={runValidateActive}
              >
                <ShieldCheck size={14} />
                Run SFF2 Hardware Validation
              </button>
            </>
          )}
        </section>

        <section className="console-panel" aria-label="SFF2 Hardware Validation Report">
          <div className="console-panel-head">
            <span className="console-label">Validation Report</span>
            {report && (
              <span
                id="validation-status-badge"
                className={`ui-badge ${report.valid ? "is-emerald" : "is-rose"}`}
              >
                {report.valid ? (
                  <>
                    <CheckCircle2 size={11} /> PASS
                  </>
                ) : (
                  <>
                    <AlertTriangle size={11} /> FAIL
                  </>
                )}
              </span>
            )}
          </div>

          {!report ? (
            <div className="empty-state">
              Tap Validate on any factory reference or active style to inspect chunks, bar alignment, CASM coverage, OTSc count, and MegaVoice safety.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="lib-card-meta">Target: {reportTarget}</div>

              <div className="validation-stats">
                {Object.entries(report.stats)
                  .slice(0, 8)
                  .map(([k, v]) => (
                    <div key={k} className="validation-stat-cell">
                      <span className="validation-stat-k">{k.replace(/_/g, " ")}</span>
                      <span className="validation-stat-v">{String(v)}</span>
                    </div>
                  ))}
              </div>

              {report.errors.length > 0 && (
                <div>
                  <div className="console-label" style={{ color: "#fda4af", marginBottom: 4 }}>
                    Errors ({report.errors.length})
                  </div>
                  <ul className="validation-list is-error">
                    {report.errors.map((err, i) => (
                      <li key={i}>{err}</li>
                    ))}
                  </ul>
                </div>
              )}

              {report.warnings.length > 0 && (
                <div>
                  <div className="console-label" style={{ color: "#fcd34d", marginBottom: 4 }}>
                    Warnings ({report.warnings.length})
                  </div>
                  <ul className="validation-list is-warn">
                    {report.warnings.map((warn, i) => (
                      <li key={i}>{warn}</li>
                    ))}
                  </ul>
                </div>
              )}

              {report.errors.length === 0 && report.warnings.length === 0 && (
                <div className="settings-hint" style={{ color: "#86efac" }}>
                  Zero errors and zero warnings — ready for Yamaha PSR-SX920 USB playback.
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
