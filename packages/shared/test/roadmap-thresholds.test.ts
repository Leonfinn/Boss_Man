// BOS-3471 row 189: pins the roadmap's day thresholds, which decide whether a milestone sits in
// Now or Next and when a milestone with no estimate is at risk, so a silently changed window fails here.
import { describe, expect, it } from "vitest";
import { NEXT_DAYS, NO_ESTIMATE_RISK_DAYS, NOW_DAYS } from "../src/roadmap.js";

describe("roadmap day thresholds", () => {
  it("puts a milestone due within 30 days in Now", () => {
    expect(NOW_DAYS).toBe(30);
  });

  it("puts a milestone due within 90 days in Next", () => {
    expect(NEXT_DAYS).toBe(90);
  });

  it("flags a milestone with no estimate as at risk within 28 days", () => {
    expect(NO_ESTIMATE_RISK_DAYS).toBe(28);
  });

  it("keeps the windows in order, with Next wider than Now", () => {
    expect(NOW_DAYS).toBeLessThan(NEXT_DAYS);
  });

  it("raises the no-estimate risk inside the Now window", () => {
    expect(NO_ESTIMATE_RISK_DAYS).toBeLessThanOrEqual(NOW_DAYS);
  });

  it("uses positive whole days", () => {
    for (const [name, value] of [
      ["NOW_DAYS", NOW_DAYS],
      ["NEXT_DAYS", NEXT_DAYS],
      ["NO_ESTIMATE_RISK_DAYS", NO_ESTIMATE_RISK_DAYS],
    ] as const) {
      expect(Number.isInteger(value), name).toBe(true);
      expect(value, name).toBeGreaterThan(0);
    }
  });
});
