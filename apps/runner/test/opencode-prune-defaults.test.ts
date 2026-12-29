// Row 218 of engineering/untested-pure-helpers-rows-208-onward-from-4-dec (BOS-3673): the two pure
// defaults the OpenCode session prune starts from. keepDaysFrom and the prune itself are tested in
// opencode-prune.test.ts; these pin the fixed keep-for, the vacuum hold cap and the vacuum worker's
// slice and cache settings (BOS-616, BOS-622, BOS-4644).
// Test file only: no source change.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_KEEP_DAYS, DEFAULT_MAX_DB_BYTES, DEFAULT_TOTAL_MAX_BYTES, DEFAULT_TOTAL_MIN_AGE_HOURS, DEFAULT_TOTAL_TRIM_TARGET_RATIO, DEFAULT_VACUUM_SLICE_STEPS, DEFAULT_VACUUM_TIMEOUT_MS } from "../src/opencode-prune.js";

describe("OpenCode prune defaults", () => {
  it("keeps sessions for three days by default (BOS-3475, BOS-4049)", () => {
    expect(DEFAULT_KEEP_DAYS).toBe(3);
    expect(Number.isInteger(DEFAULT_KEEP_DAYS)).toBe(true);
    expect(DEFAULT_KEEP_DAYS).toBeGreaterThan(0);
  });

  it("caps each OpenCode database at 10 GB by default (BOS-4049)", () => {
    expect(DEFAULT_MAX_DB_BYTES).toBe(10 * 1024 ** 3);
  });

  it("caps all OpenCode databases together at 35 GB by default and trims to about 31.5 GB (BOS-4776)", () => {
    expect(DEFAULT_TOTAL_MAX_BYTES).toBe(35 * 1024 ** 3);
    expect(DEFAULT_TOTAL_MAX_BYTES * DEFAULT_TOTAL_TRIM_TARGET_RATIO).toBeCloseTo(31.5 * 1024 ** 3);
    // The minimum age never trimmed for the total limit: 24 hours, so a day of history stays for looking into a failed run.
    expect(DEFAULT_TOTAL_MIN_AGE_HOURS).toBe(24);
  });

  it("caps a VACUUM's hold at 30 minutes", () => {
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBe(30 * 60_000);
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBe(1_800_000);
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("returns freed pages one incremental_vacuum step per child slice by default (BOS-4644)", () => {
    expect(DEFAULT_VACUUM_SLICE_STEPS).toBe(1);
  });

  it("gives the VACUUM worker a 64 MB SQLite cache (BOS-4644)", () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/opencode-prune.ts"), "utf8");
    const start = src.indexOf("const VACUUM_WORKER");
    const end = src.indexOf("class SqliteChildTimeout");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(src.slice(start, end)).toContain('pragma cache_size = -65536');
  });
});
