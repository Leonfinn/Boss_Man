import { describe, expect, it } from "vitest";
import { DEFAULT_EFFORT, FEATURE_STATUSES, IMPORTANCE, IMPORTANCE_LABEL, IMPORTANCE_POINTS, PORTAL_STATUSES } from "../src/feedback.js";

describe("feature importance levels", () => {
  it("lists the three levels, least to most important", () => {
    expect(IMPORTANCE).toEqual(["nice_to_have", "important", "critical"]);
  });

  it("gives each level its point value, one to three", () => {
    expect(IMPORTANCE_POINTS).toEqual({ nice_to_have: 1, important: 2, critical: 3 });
  });

  it("has a point value for every level and no extra ones", () => {
    expect(Object.keys(IMPORTANCE_POINTS).sort()).toEqual([...IMPORTANCE].sort());
    for (const level of IMPORTANCE) {
      expect(IMPORTANCE_POINTS[level], level).toBeGreaterThanOrEqual(1);
      expect(IMPORTANCE_POINTS[level], level).toBeLessThanOrEqual(3);
    }
  });

  it("gives every level a plain, non-empty label", () => {
    expect(Object.keys(IMPORTANCE_LABEL).sort()).toEqual([...IMPORTANCE].sort());
    expect(IMPORTANCE_LABEL).toEqual({ nice_to_have: "Nice to have", important: "Important", critical: "Critical" });
    for (const level of IMPORTANCE) {
      expect(IMPORTANCE_LABEL[level].trim(), level).not.toBe("");
      expect(IMPORTANCE_LABEL[level], level).not.toBe(level);
    }
  });
});

describe("unsized feature effort", () => {
  it("defaults to medium effort", () => {
    expect(DEFAULT_EFFORT).toBe(3);
    expect(DEFAULT_EFFORT).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_EFFORT).toBeLessThanOrEqual(5);
  });
});

describe("portal statuses", () => {
  it("lists the statuses a feature may reach the portal with", () => {
    expect(PORTAL_STATUSES).toEqual(["idea", "considering", "planned", "in_progress", "released"]);
  });

  it("leaves out the statuses that are rejected work", () => {
    expect(PORTAL_STATUSES).not.toContain("declined");
    for (const status of PORTAL_STATUSES) {
      expect(FEATURE_STATUSES, status).toContain(status);
    }
  });
});
