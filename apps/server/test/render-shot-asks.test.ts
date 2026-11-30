// BOS-3127: asksForShots is the guard behind BOS-3094's noVisualChange refusal. A criterion asks for shots only when it
// names a screenshot and has "before" and "after" as whole words; any one missing means it doesn't.
import { describe, expect, it } from "vitest";
import { asksForShots } from "../src/services/render-check-gate.js";

describe("asksForShots", () => {
  it("is true when a criterion names a screenshot with before and after", () => {
    expect(asksForShots("Attach before and after screenshots of the board")).toBe(true);
    expect(asksForShots("Screenshot of the page before the change, and another after it")).toBe(true);
  });

  it("accepts the screen shot spelling and any case", () => {
    expect(asksForShots("a screen shot before, a screen shot after")).toBe(true);
    expect(asksForShots("BEFORE and AFTER SCREENSHOTS")).toBe(true);
  });

  it("is false when the screenshot word is missing", () => {
    expect(asksForShots("Show before and after numbers")).toBe(false);
    expect(asksForShots("before and after shots of the board")).toBe(false);
  });

  it("is false when before or after is missing", () => {
    expect(asksForShots("Attach screenshots after the change")).toBe(false);
    expect(asksForShots("Attach a screenshot before the change")).toBe(false);
  });

  it("needs before and after as whole words, not inside other words", () => {
    expect(asksForShots("Screenshot the change beforehand and afterwards")).toBe(false);
    expect(asksForShots("Screenshots thereafter")).toBe(false);
  });
});
