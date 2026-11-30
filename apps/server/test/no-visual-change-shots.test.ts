// BOS-3129: noVisualChangeVsShotCriterion guards BOS-3094: noVisualChange can't stand in for before/after screenshots a
// criterion asks for. It refuses only while such a criterion is not marked pass, and quotes the first one that is open.
import { describe, expect, it } from "vitest";
import { noVisualChangeVsShotCriterion } from "../src/services/render-check-gate.js";

const shots = "Attach before and after screenshots of the board";

describe("noVisualChangeVsShotCriterion", () => {
  it("returns null when no criterion asks for screenshots", () => {
    expect(noVisualChangeVsShotCriterion([])).toBeNull();
    expect(
      noVisualChangeVsShotCriterion([
        { criterion: "The button works", verdict: "fail" },
        { criterion: "Tests pass", verdict: null },
      ]),
    ).toBeNull();
  });

  it("returns null when the screenshot criterion is marked pass", () => {
    expect(noVisualChangeVsShotCriterion([{ criterion: shots, verdict: "pass" }])).toBeNull();
  });

  it("refuses when the screenshot criterion is open (null)", () => {
    const msg = noVisualChangeVsShotCriterion([{ criterion: shots, verdict: null }]);
    expect(msg).toContain("noVisualChange can't be used here");
    expect(msg).toContain("this one isn't");
    expect(msg).toContain(shots);
  });

  it("refuses when the screenshot criterion is marked fail", () => {
    const msg = noVisualChangeVsShotCriterion([{ criterion: shots, verdict: "fail" }]);
    expect(msg).toContain("noVisualChange can't be used here");
    expect(msg).toContain(shots);
  });

  it("ignores a passing screenshot criterion when another one is open", () => {
    const other = "Screenshot the page before the change and after it";
    const msg = noVisualChangeVsShotCriterion([
      { criterion: shots, verdict: "pass" },
      { criterion: other, verdict: null },
    ]);
    expect(msg).toContain(other);
    expect(msg).not.toContain(shots);
  });

  it("uses the plural wording for more than one open screenshot criterion", () => {
    const msg = noVisualChangeVsShotCriterion([
      { criterion: shots, verdict: null },
      { criterion: "Screenshot before and after on a phone", verdict: "fail" },
    ]);
    expect(msg).toContain("these aren't");
    expect(msg).not.toContain("this one isn't");
  });

  it("quotes only the first 120 characters of the open criterion", () => {
    const long = `Attach before and after screenshots ${"z".repeat(200)}`;
    const msg = noVisualChangeVsShotCriterion([{ criterion: long, verdict: null }]);
    expect(msg).toContain(long.slice(0, 120));
    expect(msg).not.toContain(long.slice(0, 121));
  });
});
