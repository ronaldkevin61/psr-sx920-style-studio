import { describe, expect, it } from "vitest";
import {
  createEmptyWizardProject,
  extractStemMixEstimates,
  smartSuggestVoices,
  styleDocToWizardProject,
  wizardProjectToStyleDocument,
} from "../wizardTypes";
import { validateSff2Client, writeSff2 } from "../../../engine/sff2Writer";
import { parseSff2 } from "../../../engine/sff2Parser";
import { XG_SYSTEM_ON_SYSEX_HEX } from "../../../engine/types";

describe("wizardTypes zero-demo & SFF2 compilation", () => {
  it("starts cleanly with no demo source, no fake stems, and empty waveform peaks", () => {
    const project = createEmptyWizardProject("New Style");
    expect(project.source_type).toBe("none");
    expect(project.phase1.waveform_peaks.maxs).toEqual([]);
    expect(project.phase2.stems).toEqual({});
    expect(project.phase2.vocals_removed).toBe(false);
    expect(Object.values(project.approved_phases).every((v) => v === false)).toBe(true);
  });

  it("always emits XG System On SysEx in prologue_sysex and passes validation with 0 errors", () => {
    const project = createEmptyWizardProject("Test Worship");
    const doc = wizardProjectToStyleDocument(project);
    expect(doc.prologue_sysex).toContain(XG_SYSTEM_ON_SYSEX_HEX);

    const bytes = writeSff2(doc);
    const parsed = parseSff2(bytes);
    const report = validateSff2Client(parsed, bytes);
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("extracts valid CC7/CC10/CC91 mix values from real separated stem RMS dB and pan estimates", () => {
    const stems = {
      kick: { name: "kick", rms_db: -10, pan_est: 0 },
      snare: { name: "snare", rms_db: -14, pan_est: -0.05 },
      bass: { name: "bass", rms_db: -12, pan_est: 0 },
      guitar: { name: "guitar", rms_db: -20, pan_est: -0.4 },
      piano: { name: "piano", rms_db: -18, pan_est: 0.35 },
      other: { name: "other", rms_db: -28, pan_est: 0.1 },
    };
    const mix = extractStemMixEstimates(stems);
    for (const ch of [8, 9, 10, 11, 12, 13, 14, 15]) {
      expect(mix[ch].volume).toBeGreaterThanOrEqual(0);
      expect(mix[ch].volume).toBeLessThanOrEqual(127);
      expect(mix[ch].pan).toBeGreaterThanOrEqual(0);
      expect(mix[ch].pan).toBeLessThanOrEqual(127);
      expect(mix[ch].reverb).toBeGreaterThanOrEqual(0);
      expect(mix[ch].reverb).toBeLessThanOrEqual(127);
    }
    expect(mix[11].pan).toBeLessThan(64); // guitar panned left
    expect(mix[12].pan).toBeGreaterThan(64); // piano panned right

    const suggested = smartSuggestVoices("worship_ballad", false, stems);
    expect(suggested.advisor_source).toBe("db_verified+stem_mix");
    expect(suggested.channels).toHaveLength(8);
    expect(suggested.ots_presets).toHaveLength(4);
    expect(suggested.channels.find((c) => c.channel === 11)?.pan).toBe(mix[11].pan);
  });

  it("imports SFF2/MIDI without fake stems or pre-approved phases", () => {
    const project = createEmptyWizardProject("Imported Song");
    const doc = wizardProjectToStyleDocument(project);
    const hydrated = styleDocToWizardProject(doc, "sty", "Imported.S920.sty");
    expect(hydrated.source_type).toBe("sty");
    expect(hydrated.phase2.stems).toEqual({});
    expect(Object.values(hydrated.approved_phases).every((v) => v === false)).toBe(true);
  });
});
