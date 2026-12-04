import { describe, expect, it } from "vitest";
import { FULL_LOG_HEAD, FULL_LOG_MAX, FULL_LOG_RETENTION_DAYS, MAX_CHECK_STAGES } from "../src/check-log.js";

// Row 197 of the BOS-3501 helper sweep: the kept-full-log limits and the cap on recorded check stages.
// The reading helpers in the same file are covered elsewhere; these four numbers were not.

describe("full-log limits", () => {
  it("keeps at most 1.5 million characters of a failed check's log", () => {
    expect(FULL_LOG_MAX).toBe(1_500_000);
  });

  it("keeps 256,000 characters of the head when a log is cut", () => {
    expect(FULL_LOG_HEAD).toBe(256_000);
  });

  it("keeps a kept log readable for 14 days", () => {
    expect(FULL_LOG_RETENTION_DAYS).toBe(14);
  });

  it("keeps the cut window sane: the head is smaller than the whole kept log", () => {
    expect(FULL_LOG_HEAD).toBeGreaterThan(0);
    expect(FULL_LOG_HEAD).toBeLessThan(FULL_LOG_MAX);
    expect(FULL_LOG_RETENTION_DAYS).toBeGreaterThan(0);
  });
});

describe("MAX_CHECK_STAGES", () => {
  it("records at most 60 stages of a check", () => {
    expect(MAX_CHECK_STAGES).toBe(60);
  });

  it("is a positive whole number of stages", () => {
    expect(Number.isInteger(MAX_CHECK_STAGES)).toBe(true);
    expect(MAX_CHECK_STAGES).toBeGreaterThan(0);
  });
});
