// BOS-3403 (row 175 of the untested-helpers sweep): direct tests for the stuck-ledger readback constants in
// stuck-ledger-readback.ts. READBACK_KINDS is the three outside-service/trend kinds the ledger raises, STUCK_PILES
// is the set of work piles trend-up watches, TREND_GROWTH is the fraction a pile may grow over a week before a
// fault, and TREND_BASELINE_MAX_DAYS bounds how stale the week-ago reading may be. Plain data; READBACK_MAX_MS is
// already tested and the rules/reconcilers need the database, so they are left out.
import { describe, expect, it } from "vitest";
// Load stuck-ledger.ts first: it builds EXPECT_KINDS from READBACK_KINDS at module load, and readback.ts imports it back
// for startExpectation. Importing readback.ts alone starts the cycle from the wrong side and the spread sees it undefined.
import "../src/services/stuck-ledger.js";
import {
  READBACK_KINDS,
  STUCK_PILES,
  TREND_BASELINE_MAX_DAYS,
  TREND_GROWTH,
} from "../src/services/stuck-ledger-readback.js";

// Typed here so a missing member fails typecheck and a typo fails at runtime.
type ReadbackKind = (typeof READBACK_KINDS)[number];
const EXPECTED_READBACK_KINDS: ReadbackKind[] = ["readback-due", "trend-up", "feature-all-done-not-released"];
type StuckPile = (typeof STUCK_PILES)[number];
const EXPECTED_STUCK_PILES: StuckPile[] = ["blocked", "watching", "in-progress-no-run"];

describe("READBACK_KINDS (row 175)", () => {
  it("keeps the readback, trend and feature-not-released kinds, in order", () => {
    expect(EXPECTED_READBACK_KINDS).toHaveLength(3);
    expect(READBACK_KINDS).toEqual(EXPECTED_READBACK_KINDS);
  });

  it("lists each kind exactly once", () => {
    expect(new Set(READBACK_KINDS).size).toBe(READBACK_KINDS.length);
  });

  it("names only non-empty, trimmed kinds", () => {
    for (const kind of READBACK_KINDS) {
      expect(kind.trim()).toBe(kind);
      expect(kind.length).toBeGreaterThan(0);
    }
  });
});

describe("STUCK_PILES (row 175)", () => {
  it("watches blocked, watching and in progress with no run, in order", () => {
    expect(EXPECTED_STUCK_PILES).toHaveLength(3);
    expect(STUCK_PILES).toEqual(EXPECTED_STUCK_PILES);
  });

  it("lists each pile exactly once", () => {
    expect(new Set(STUCK_PILES).size).toBe(STUCK_PILES.length);
  });

  it("leaves out work that is not a pile", () => {
    for (const state of ["backlog", "ready", "review", "done"]) {
      expect(STUCK_PILES as readonly string[], state).not.toContain(state);
    }
  });
});

describe("TREND_GROWTH (row 175)", () => {
  it("raises a fault only after a pile grows more than 30% over the week", () => {
    expect(TREND_GROWTH).toBe(0.3);
  });

  it("is a fraction between no growth and doubling, so the comparison is a real percentage", () => {
    expect(TREND_GROWTH).toBeGreaterThan(0);
    expect(TREND_GROWTH).toBeLessThan(1);
  });
});

describe("TREND_BASELINE_MAX_DAYS (row 175)", () => {
  it("keeps a week-ago baseline usable for up to 10 days", () => {
    expect(TREND_BASELINE_MAX_DAYS).toBe(10);
  });

  it("is a whole number of days that reaches back far enough to cover the 7-day comparison", () => {
    expect(Number.isInteger(TREND_BASELINE_MAX_DAYS)).toBe(true);
    expect(TREND_BASELINE_MAX_DAYS).toBeGreaterThan(7);
  });
});
