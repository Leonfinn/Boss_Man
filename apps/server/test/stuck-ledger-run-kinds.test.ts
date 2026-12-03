// BOS-3405 (row 180 of the untested-helpers sweep): direct tests for RUN_KINDS in stuck-ledger-runs.ts. The five kinds are
// the run and wake deadlines the stuck-work ledger raises: an approved plan with no run, a run that ended with nothing
// booked next, a free slot beside startable work, a wake held too long, and an owner answer that produced no result.
// Plain data; RUN_RULES and startRunKinds need the database, so they are left out.
import { describe, expect, it } from "vitest";
import { RUN_KINDS } from "../src/services/stuck-ledger-runs.js";

// Typed here so a missing member fails typecheck and a typo fails at runtime.
type RunKind = (typeof RUN_KINDS)[number];
const EXPECTED_RUN_KINDS: RunKind[] = [
  "plan-approved-no-run",
  "run-ended-nothing-next",
  "slot-free-work-startable",
  "wake-held-long",
  "owner-answer-no-result",
];

describe("RUN_KINDS (row 180)", () => {
  it("keeps the five run and wake deadlines, in order", () => {
    expect(EXPECTED_RUN_KINDS).toHaveLength(5);
    expect(RUN_KINDS).toEqual(EXPECTED_RUN_KINDS);
  });

  it("lists each kind exactly once", () => {
    expect(new Set(RUN_KINDS).size).toBe(RUN_KINDS.length);
  });

  it("names only non-empty, trimmed kinds", () => {
    for (const kind of RUN_KINDS) {
      expect(kind.trim()).toBe(kind);
      expect(kind.length).toBeGreaterThan(0);
    }
  });

  it("holds only run kinds, not hand-over or readback kinds from the same ledger", () => {
    for (const other of ["blocked-until-passed", "review-no-verdict", "signed-off-not-in-review", "backwards-move", "readback-due", "trend-up", "feature-all-done-not-released"]) {
      expect(RUN_KINDS as readonly string[], other).not.toContain(other);
    }
  });
});
