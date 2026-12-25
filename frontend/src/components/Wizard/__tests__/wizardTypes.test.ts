import { describe, expect, it } from "vitest";
import {
  createEmptyWizardProject,
  wizardProjectToStyleDocument,
} from "../wizardTypes";
import { validateSff2Client, writeSff2 } from "../../../engine/sff2Writer";
import { parseSff2 } from "../../../engine/sff2Parser";
import { XG_SYSTEM_ON_SYSEX_HEX } from "../../../engine/types";

describe("wizardTypes SFF2 compilation", () => {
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
});
