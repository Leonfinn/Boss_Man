// Row 218 of engineering/untested-pure-helpers-rows-208-onward-from-4-dec (BOS-3673): the two pure
// defaults the OpenCode session prune starts from. keepDaysFrom and the prune itself are tested in
// opencode-prune.test.ts; these pin the fixed keep-for and the vacuum hold cap (BOS-616, BOS-622).
// Test file only: no source change.
import { describe, expect, it } from "vitest";
import { DEFAULT_KEEP_DAYS, DEFAULT_MAX_DB_BYTES, DEFAULT_VACUUM_TIMEOUT_MS } from "../src/opencode-prune.js";

describe("OpenCode prune defaults", () => {
  it("keeps sessions for three days by default (BOS-3475, BOS-4049)", () => {
    expect(DEFAULT_KEEP_DAYS).toBe(3);
    expect(Number.isInteger(DEFAULT_KEEP_DAYS)).toBe(true);
    expect(DEFAULT_KEEP_DAYS).toBeGreaterThan(0);
  });

  it("caps each OpenCode database at 10 GB by default (BOS-4049)", () => {
    expect(DEFAULT_MAX_DB_BYTES).toBe(10 * 1024 ** 3);
  });

  it("caps a VACUUM's hold at 30 minutes", () => {
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBe(30 * 60_000);
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBe(1_800_000);
    expect(DEFAULT_VACUUM_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
