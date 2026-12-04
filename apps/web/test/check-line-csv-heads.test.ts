// @vitest-environment jsdom
// BOS-3500 row 195: the "Check line, last 7 days" download's two column headings.
import { describe, expect, it } from "vitest";
import { LINE_DAYS_CSV_HEAD, LINE_KINDS_CSV_HEAD } from "../src/pages/settings/CheckWorkers";

describe("check line CSV headers (row 195)", () => {
  it("pins the per-day export's columns in order", () => {
    expect(LINE_DAYS_CSV_HEAD).toEqual(["date", "quick", "full", "merge", "total"]);
  });

  it("pins the per-kind export's columns in order", () => {
    expect(LINE_KINDS_CSV_HEAD).toEqual([
      "kind",
      "checks",
      "cancelled",
      "median_wait_seconds",
      "longest_wait_seconds",
      "median_run_seconds",
    ]);
  });

  it("has no repeated column in either header", () => {
    expect(new Set(LINE_DAYS_CSV_HEAD).size).toBe(LINE_DAYS_CSV_HEAD.length);
    expect(new Set(LINE_KINDS_CSV_HEAD).size).toBe(LINE_KINDS_CSV_HEAD.length);
  });
});
