import { describe, expect, it } from "vitest";
import { PROJECT_SORTS } from "../src/pages/settings/Projects";

describe("active project sort options (row 186)", () => {
  it("keeps the four sorts in order", () => {
    expect(PROJECT_SORTS.map((s) => s.id)).toEqual(["name", "open", "blocked", "merge"]);
  });

  it("gives each sort its label", () => {
    expect(PROJECT_SORTS).toEqual([
      { id: "name", label: "Name" },
      { id: "open", label: "Most open" },
      { id: "blocked", label: "Most blocked" },
      { id: "merge", label: "Latest merge" },
    ]);
  });

  it("has no duplicate id or label, and no blank label", () => {
    expect(new Set(PROJECT_SORTS.map((s) => s.id)).size).toBe(PROJECT_SORTS.length);
    expect(new Set(PROJECT_SORTS.map((s) => s.label)).size).toBe(PROJECT_SORTS.length);
    for (const s of PROJECT_SORTS) expect(s.label.trim()).not.toBe("");
  });
});
