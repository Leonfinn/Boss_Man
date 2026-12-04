// BOS-3515 row 205: the Agents page's record sort option table.
import { describe, expect, it } from "vitest";
import { TEAM_SORTS } from "../src/pages/Agents";

describe("TEAM_SORTS (row 205)", () => {
  it("lists the eight record sorts in order", () => {
    expect(TEAM_SORTS.map((s) => s.id)).toEqual([
      "name",
      "finished",
      "runs",
      "failedShare",
      "passedFirstTime",
      "sendBacks",
      "medianMergeMs",
      "costPerFinished",
    ]);
  });

  it("gives each sort its label", () => {
    expect(TEAM_SORTS).toEqual([
      { id: "name", label: "Agent" },
      { id: "finished", label: "Finished" },
      { id: "runs", label: "Runs" },
      { id: "failedShare", label: "Failed" },
      { id: "passedFirstTime", label: "Passed first time" },
      { id: "sendBacks", label: "Send-backs" },
      { id: "medianMergeMs", label: "Median to merge" },
      { id: "costPerFinished", label: "Cost per finished ticket" },
    ]);
  });

  it("has no duplicate id or label, and no blank label", () => {
    expect(new Set(TEAM_SORTS.map((s) => s.id)).size).toBe(TEAM_SORTS.length);
    expect(new Set(TEAM_SORTS.map((s) => s.label)).size).toBe(TEAM_SORTS.length);
    for (const s of TEAM_SORTS) expect(s.label.trim()).not.toBe("");
  });
});
