import { describe, expect, it } from "vitest";
import { FEATURE_STATUSES, FEATURE_STATUS_LABEL, IMPORTANCES, IMPORTANCE_LABEL } from "../src/api";

describe("feature option lists and labels (row 184)", () => {
  it("keeps the importance levels in order, with no duplicates", () => {
    expect(IMPORTANCES).toEqual(["nice_to_have", "important", "critical"]);
    expect(new Set(IMPORTANCES).size).toBe(IMPORTANCES.length);
  });

  it("labels every importance in plain words, with no extra key", () => {
    expect(Object.keys(IMPORTANCE_LABEL).sort()).toEqual([...IMPORTANCES].sort());
    expect(IMPORTANCE_LABEL).toEqual({ nice_to_have: "Nice to have", important: "Important", critical: "Critical" });
  });

  it("keeps the feature statuses in order, with no duplicates", () => {
    expect(FEATURE_STATUSES).toEqual(["idea", "considering", "planned", "in_progress", "released", "declined"]);
    expect(new Set(FEATURE_STATUSES).size).toBe(FEATURE_STATUSES.length);
  });

  it("labels every feature status in plain words, with no extra key", () => {
    expect(Object.keys(FEATURE_STATUS_LABEL).sort()).toEqual([...FEATURE_STATUSES].sort());
    expect(FEATURE_STATUS_LABEL).toEqual({
      idea: "Idea",
      considering: "Considering",
      planned: "Planned",
      in_progress: "In progress",
      released: "Released",
      declined: "Declined",
    });
  });

  it("gives each entry its own label", () => {
    expect(new Set(IMPORTANCES.map((i) => IMPORTANCE_LABEL[i])).size).toBe(IMPORTANCES.length);
    expect(new Set(FEATURE_STATUSES.map((s) => FEATURE_STATUS_LABEL[s])).size).toBe(FEATURE_STATUSES.length);
  });
});
