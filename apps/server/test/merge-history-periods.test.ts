// BOS-3499 (row 192): MERGE_HISTORY_PERIODS is the fixed set of windows the merge-history page offers
// (BOS-2473), and MERGE_HISTORY_DAYS is the default window mergeHistory reads when none is given. Both
// are plain data; mergeHistory beside them reads the activity table and is not under test here.
import { describe, expect, it } from "vitest";
import { MERGE_HISTORY_DAYS, MERGE_HISTORY_PERIODS } from "../src/services/merge-history.js";

describe("MERGE_HISTORY_PERIODS", () => {
  it("offers the 7, 14 and 30 day windows in order (row 192)", () => {
    expect(MERGE_HISTORY_PERIODS).toEqual([7, 14, 30]);
  });

  it("keeps whole positive days with no repeats, shortest first", () => {
    expect(new Set(MERGE_HISTORY_PERIODS).size).toBe(MERGE_HISTORY_PERIODS.length);
    for (const days of MERGE_HISTORY_PERIODS) {
      expect(Number.isInteger(days)).toBe(true);
      expect(days).toBeGreaterThan(0);
    }
    expect([...MERGE_HISTORY_PERIODS]).toEqual([...MERGE_HISTORY_PERIODS].sort((a, b) => a - b));
  });

  it("includes the default window among its choices", () => {
    expect(MERGE_HISTORY_DAYS).toBe(14);
    expect(MERGE_HISTORY_PERIODS).toContain(MERGE_HISTORY_DAYS);
  });
});
