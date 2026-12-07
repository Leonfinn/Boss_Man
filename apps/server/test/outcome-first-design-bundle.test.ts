// BOS-3561 (row 213 of the untested-helpers page): pin the shipped outcome-first-design skill bundle. Its two
// files must be the reviewed text byte for byte, so a hand edit (which the source forbids) fails here. The
// bundle is plain exported data: two fixed strings and an array that base64-encodes them, no clock or I/O.
import { describe, expect, it } from "vitest";
import {
  OUTCOME_FIRST_DESIGN_FILES,
  OUTCOME_FIRST_DESIGN_SKILL_MD,
  OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE,
} from "../src/services/builtin-outcome-first-design.js";

const textOf = (base64: string) => Buffer.from(base64, "base64").toString("utf8");

describe("outcome-first-design bundle", () => {
  it("ships exactly the skill and its worked example, in that order", () => {
    expect(OUTCOME_FIRST_DESIGN_FILES.map((f) => f.path)).toEqual([
      "SKILL.md",
      "worked-example-unpriced-model.md",
    ]);
  });

  it("stores SKILL.md as the reviewed text, base64-encoded", () => {
    expect(textOf(OUTCOME_FIRST_DESIGN_FILES[0]!.content)).toBe(OUTCOME_FIRST_DESIGN_SKILL_MD);
  });

  it("stores the worked example as the reviewed text, base64-encoded", () => {
    expect(textOf(OUTCOME_FIRST_DESIGN_FILES[1]!.content)).toBe(OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE);
  });

  it("opens SKILL.md with frontmatter naming the skill", () => {
    expect(OUTCOME_FIRST_DESIGN_SKILL_MD.startsWith("---\nname: outcome-first-design\n")).toBe(true);
    expect(OUTCOME_FIRST_DESIGN_SKILL_MD).toContain("\ndescription: ");
    expect(OUTCOME_FIRST_DESIGN_SKILL_MD).toContain("# Outcome-first design");
  });

  it("opens the worked example as the unpriced-model case it documents", () => {
    expect(OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE.startsWith("# Worked example: the unpriced model")).toBe(true);
  });

  it("keeps the two files non-empty and different", () => {
    expect(OUTCOME_FIRST_DESIGN_SKILL_MD.length).toBeGreaterThan(0);
    expect(OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE.length).toBeGreaterThan(0);
    expect(OUTCOME_FIRST_DESIGN_SKILL_MD).not.toBe(OUTCOME_FIRST_DESIGN_WORKED_EXAMPLE);
  });
});
