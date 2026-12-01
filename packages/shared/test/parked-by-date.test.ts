import { describe, expect, it } from "vitest";
import { isParkedByDate } from "../src/blocked-groups.js";

// BOS-3172: a recurring job sits in Blocked only until its date; that is "parked", not stuck.
const NOW = Date.parse("2026-11-30T10:00:00Z");

describe("isParkedByDate", () => {
  it("is true for a recurring job whose date is still ahead of now", () => {
    expect(isParkedByDate({ recurring: true, blockedUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe(true);
  });

  it("is false for a recurring job whose date has passed", () => {
    expect(isParkedByDate({ recurring: true, blockedUntil: "2026-11-29T00:00:00Z" }, NOW)).toBe(false);
  });

  it("is false for a recurring job whose date is exactly now", () => {
    expect(isParkedByDate({ recurring: true, blockedUntil: new Date(NOW).toISOString() }, NOW)).toBe(false);
  });

  it("is false for a one-off job with a date ahead", () => {
    expect(isParkedByDate({ blockedUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe(false);
    expect(isParkedByDate({ recurring: false, blockedUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe(false);
    expect(isParkedByDate({ recurring: null, blockedUntil: "2026-12-01T00:00:00Z" }, NOW)).toBe(false);
  });

  it("is false for a recurring job with no date", () => {
    expect(isParkedByDate({ recurring: true }, NOW)).toBe(false);
    expect(isParkedByDate({ recurring: true, blockedUntil: null }, NOW)).toBe(false);
  });
});
