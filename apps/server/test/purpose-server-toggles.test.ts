// BOS-3316 (row 151): the three arguments-only helpers in the server's purpose service.
// togglesOf reads a company's toggles with today's behaviour filled in; mergeToggles applies one owner
// change without resetting the rest; presetChangeLine is the plain line the activity log gets when a
// purpose is picked. readPurpose and purposeToggleOn are left alone because they need the database.
// Test-only: no source change.
import { describe, expect, it } from "vitest";
import { DEFAULT_TOGGLES, PURPOSE_IDS, presetToggles } from "@boss-man/shared";
import { mergeToggles, presetChangeLine, togglesOf } from "../src/services/purpose.js";

describe("togglesOf", () => {
  it("reads today's behaviour for every toggle when nothing is stored", () => {
    expect(togglesOf(null)).toEqual(DEFAULT_TOGGLES);
    expect(togglesOf(undefined)).toEqual(DEFAULT_TOGGLES);
  });

  it("returns a fresh object, not the defaults table itself", () => {
    const got = togglesOf(null);
    expect(got).not.toBe(DEFAULT_TOGGLES);
    expect(togglesOf(undefined)).not.toBe(got);
  });

  it("keeps the stored toggles and fills only the ones a row is missing", () => {
    expect(togglesOf({ codeRules: true } as never)).toEqual({ ...DEFAULT_TOGGLES, codeRules: true });
  });

  it("keeps every stored toggle, including a list and an explicit false", () => {
    const stored = { ...DEFAULT_TOGGLES, hireRolesFirst: ["Writer"], mergeTrain: true, setupCodeSteps: false };
    expect(togglesOf(stored)).toEqual(stored);
  });

  it("does not change the defaults when the result is edited", () => {
    const got = togglesOf(null);
    got.codeRules = true;
    expect(DEFAULT_TOGGLES.codeRules).toBe(false);
  });
});

describe("mergeToggles", () => {
  it("applies one toggle to today's behaviour when the company has none stored", () => {
    expect(mergeToggles(null, { codeRules: true })).toEqual({ ...DEFAULT_TOGGLES, codeRules: true });
    expect(mergeToggles(undefined, { codeRules: true })).toEqual({ ...DEFAULT_TOGGLES, codeRules: true });
  });

  it("changes one toggle on its own and keeps the rest as they were", () => {
    const current = presetToggles("code");
    const got = mergeToggles(current, { setupCodeSteps: false });
    expect(got).toEqual({ ...current, setupCodeSteps: false });
    expect(got.codeRules).toBe(true);
    expect(got.codeLessonSkills).toBe(true);
    expect(got.decisionRecords).toBe(true);
  });

  it("can turn a toggle off as well as on, even against today's behaviour", () => {
    expect(mergeToggles(null, { setupCodeSteps: false }).setupCodeSteps).toBe(false);
    expect(mergeToggles(null, { usabilityGateNoCode: false }).usabilityGateNoCode).toBe(false);
  });

  it("replaces a list toggle whole rather than appending to it", () => {
    const current = { ...DEFAULT_TOGGLES, hireRolesFirst: ["Senior Developer", "QA"] };
    expect(mergeToggles(current, { hireRolesFirst: ["Writer"] }).hireRolesFirst).toEqual(["Writer"]);
    expect(mergeToggles(current, { hireRolesFirst: [] }).hireRolesFirst).toEqual([]);
  });

  it("an empty patch changes nothing", () => {
    expect(mergeToggles(presetToggles("documents"), {})).toEqual(presetToggles("documents"));
  });

  it("returns a fresh object and leaves the current toggles untouched", () => {
    const current = { ...DEFAULT_TOGGLES, codeRules: false };
    const got = mergeToggles(current, { codeRules: true });
    expect(got).not.toBe(current);
    expect(current.codeRules).toBe(false);
    expect(mergeToggles(null, {})).not.toBe(DEFAULT_TOGGLES);
  });
});

describe("presetChangeLine", () => {
  it("names every toggle a purpose would change from today's behaviour, in the table's order", () => {
    // BOS-3941: a company with no purpose really has the usability gate off for no-code tickets, so Code turns it on (and says so).
    expect(presetChangeLine("code", null, null, false)).toBe(
      "Owner picked the purpose Code on git; toggles changed: hireRolesFirst None → Senior Developer, QA, Security Reviewer, Release Manager, usabilityGateNoCode Off → On, codeRules Off → On, codeLessonSkills Off → On, decisionRecords Off → On",
    );
  });

  it("writes off-going toggles in plain words too", () => {
    expect(presetChangeLine("documents", undefined, undefined, false)).toBe(
      "Owner picked the purpose Documents and wiki; toggles changed: setupCodeSteps On → Off, hireRolesFirst None → Writer, Researcher, documentsCloseWithoutRepo Off → On, usabilityGateNoCode Off → On",
    );
  });

  it("is a no-change line when the company already has the same toggles", () => {
    expect(presetChangeLine("code", presetToggles("code"), "code", false)).toBe("Owner picked the purpose Code on git; no toggle changed");
  });

  it("never lists the merge train: a purpose does not change that server-wide switch, whatever the stored flag says", () => {
    // Fails on the old code, which compared the stored mergeTrain (Off) with the preset and the live switch was ignored.
    expect(presetChangeLine("code", { ...presetToggles("code"), mergeTrain: true }, "code", false)).toBe("Owner picked the purpose Code on git; no toggle changed");
    expect(presetChangeLine("code", presetToggles("code"), "code", true)).toBe("Owner picked the purpose Code on git; no toggle changed");
  });

  it("reports only what differs between the company as it is and the purpose", () => {
    const line = presetChangeLine("documents", presetToggles("code"), "code", false);
    expect(line).toContain("setupCodeSteps On → Off");
    expect(line).toContain("hireRolesFirst Senior Developer, QA, Security Reviewer, Release Manager → Writer, Researcher");
    expect(line).toContain("documentsCloseWithoutRepo Off → On");
    expect(line).toContain("codeRules On → Off");
    expect(line).toContain("codeLessonSkills On → Off");
    expect(line).toContain("decisionRecords On → Off");
    // The same in both presets, so they are not listed.
    expect(line).not.toContain("usabilityGateNoCode");
    expect(line).not.toContain("homelabSkills");
    expect(line).not.toContain("infraReviewOffered");
    expect(line).not.toContain("mergeTrain");
  });

  it("treats a list in a different order as a change", () => {
    const before = { ...presetToggles("documents"), hireRolesFirst: ["Researcher", "Writer"] };
    expect(presetChangeLine("documents", before, "documents", false)).toBe(
      "Owner picked the purpose Documents and wiki; toggles changed: hireRolesFirst Researcher, Writer → Writer, Researcher",
    );
  });

  it.each(PURPOSE_IDS)("gives every purpose a line with its label (%s)", (purpose) => {
    const line = presetChangeLine(purpose, null, null, false);
    expect(line).toMatch(/^Owner picked the purpose .+; (toggles changed: .+|no toggle changed)$/);
    expect(line).not.toContain("Not set");
  });
});
