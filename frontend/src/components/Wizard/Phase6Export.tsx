/**
 * Phase 6 — Compile SFF2, Hardware Validation Report, 1-tap Open in Live Play Deck,
 * `.S920.sty` / `.mid` / `.sxproj.json` Download, and USB Flash Drive Checklist.
 */

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Play,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type { StyleDocument, ValidationReport } from "../../engine/types";
import type { WizardProject } from "./wizardTypes";

export interface Phase6ExportProps {
  project: WizardProject;
  busy: boolean;
  compiledStyle: StyleDocument | null;
  compiledStyBytes: Uint8Array | null;
  onCompile: () => void;
  onDownloadSty: () => void;
  onDownloadMid: () => void;
  onDownloadProject: () => void;
  onOpenInPlayDeck: () => void;
}

export const Phase6Export: React.FC<Phase6ExportProps> = ({
  project,
  busy,
  compiledStyle,
  compiledStyBytes,
  onCompile,
  onDownloadSty,
  onDownloadMid,
  onDownloadProject,
  onOpenInPlayDeck,
}) => {
  const report: ValidationReport | null = project.phase6.validation_report;
  const stats = report?.stats ?? {};
  const isReady = Boolean(report && compiledStyle);

  const fmtVal = (v: unknown, fallback = "—") => {
    if (v === undefined || v === null) return fallback;
    if (typeof v === "boolean") return v ? "PASS" : "FAIL";
    return String(v);
  };

  return (
    <>
      <section className="wz-panel">
        <div className="wz-panel-header">
          <h3 className="wz-panel-title">6. Compile & Validate SFF2 Binary</h3>
          {report && (
            <span className={`wz-badge ${report.valid ? "wz-badge-emerald" : "wz-badge-rose"}`}>
              {report.valid ? "PSR-SX920 Ready" : `${report.errors.length} Errors`}
            </span>
          )}
        </div>

        <p className="wz-panel-sub">
          Packages all 15 canonical sections (+ <code>SInt</code>), XG effects SysEx,{" "}
          <code>CASM/Ctb2</code> rules, and <code>OTSc</code> presets into SMF Format 0 at 1920 PPQ.
        </p>

        <button
          id="wizard-approve-6"
          type="button"
          className="wz-btn wz-btn-primary"
          disabled={busy}
          onClick={onCompile}
        >
          <Cpu size={16} /> {busy ? "Compiling…" : isReady ? "Re-Compile & Validate SFF2" : "Compile SFF2 & Validate"}
        </button>
      </section>

      {/* Hardware Validation Report Card */}
      {report && (
        <section className="wz-panel">
          <div className="wz-panel-header">
            <h3 className="wz-panel-title">
              {report.valid ? (
                <ShieldCheck size={16} color="#22c55e" />
              ) : (
                <XCircle size={16} color="#f43f5e" />
              )}{" "}
              Hardware Validation Report
            </h3>
            {compiledStyBytes && (
              <span className="wz-badge wz-badge-cyan">
                {(compiledStyBytes.length / 1024).toFixed(1)} KB
              </span>
            )}
          </div>

          <div className="wz-stat-grid">
            <div className="wz-stat-tile">
              <span className="wz-stat-label">SMF Format</span>
              <span className="wz-stat-val">
                Format {fmtVal(stats.smf_format ?? stats.format, "0")}
              </span>
            </div>
            <div className="wz-stat-tile">
              <span className="wz-stat-label">Resolution</span>
              <span className="wz-stat-val">{fmtVal(stats.ppq, "1920")} PPQ</span>
            </div>
            <div className="wz-stat-tile">
              <span className="wz-stat-label">Sections</span>
              <span className="wz-stat-val">
                {fmtVal(stats.section_count ?? stats.musical_section_count, String(compiledStyle?.sections.length ?? 15))}
              </span>
            </div>
            <div className="wz-stat-tile">
              <span className="wz-stat-label">Total Notes</span>
              <span className="wz-stat-val">
                {fmtVal(stats.total_notes ?? stats.note_on_count, "0")}
              </span>
            </div>
          </div>

          {report.errors.length > 0 && (
            <div className="wz-banner wz-banner-error">
              <XCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <div className="wz-banner-body">
                <strong>Errors ({report.errors.length}):</strong>
                <ul style={{ margin: "4px 0 0", paddingLeft: 16 }}>
                  {report.errors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {report.warnings.length > 0 && (
            <div className="wz-banner wz-banner-warn">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <div className="wz-banner-body">
                <strong>Warnings ({report.warnings.length}):</strong>
                <ul style={{ margin: "4px 0 0", paddingLeft: 16 }}>
                  {report.warnings.slice(0, 8).map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {report.errors.length === 0 && (
            <div className="wz-banner wz-banner-success">
              <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span className="wz-banner-body">
                All PSR-SX920 SFF2 checks passed (0 hanging notes, valid <code>Fill In BA</code> marker, XG System On SysEx, CASM & OTSc verified).
              </span>
            </div>
          )}
          {Number(stats.total_notes ?? stats.note_on_count ?? 0) === 0 && (
            <div className="wz-banner wz-banner-warn">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span className="wz-banner-body">
                Total notes is 0 — go back to Phase 4 and run <strong>Transcribe MIDI</strong> so your style contains real notes from your song.
              </span>
            </div>
          )}
        </section>
      )}

      {/* Actions: Play Deck + Downloads */}
      <section className="wz-panel">
        <h3 className="wz-panel-title">Preview & Export</h3>

        <button
          type="button"
          className="wz-btn wz-btn-emerald"
          style={{ width: "100%", minHeight: 48, fontSize: 13 }}
          disabled={busy || !compiledStyle}
          onClick={onOpenInPlayDeck}
        >
          <Play size={16} /> Open in Live Play Deck
        </button>

        <div className="wz-grid-3">
          <button
            type="button"
            className="wz-btn wz-btn-sm"
            disabled={busy}
            onClick={onDownloadSty}
          >
            <Download size={13} /> .S920.sty
          </button>
          <button
            type="button"
            className="wz-btn wz-btn-sm"
            disabled={busy}
            onClick={onDownloadMid}
          >
            <Download size={13} /> .mid
          </button>
          <button
            type="button"
            className="wz-btn wz-btn-sm"
            disabled={busy}
            onClick={onDownloadProject}
          >
            <Download size={13} /> .sxproj.json
          </button>
        </div>
      </section>

      {/* Physical PSR-SX920 USB Load Checklist */}
      <section className="wz-panel">
        <h3 className="wz-panel-title">
          <HardDrive size={15} /> PSR-SX920 USB Load Checklist
        </h3>
        <ol className="wz-checklist">
          <li>
            Format a USB flash drive as <strong>FAT32</strong> (max 32–128 GB recommended).
          </li>
          <li>
            Copy your exported <strong>.S920.sty</strong> file into the root folder or <code>/STYLE/</code>.
          </li>
          <li>
            Insert the USB drive into the rear <strong>USB TO DEVICE</strong> port on the PSR-SX920.
          </li>
          <li>
            Press <strong>Style → USB</strong> tab, select your style, and enable <strong>OTS Link</strong> + <strong>Sync Start</strong>!
          </li>
        </ol>
      </section>
    </>
  );
};
