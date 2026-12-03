// BOS-3404 (row 179 of the untested-helpers sweep): direct tests for HANDOVER_KINDS in stuck-ledger-handover.ts. The
// four kinds are the hand-over deadlines the stuck-work ledger raises: a stored re-check date that passed, a review slot
// with no verdict, an owner sign-off whose ticket did not return to review, and finished work moved back out of review.
// Plain data; HANDOVER_RULES and the reconcile need the database, so they are left out.
import { describe, expect, it } from "vitest";
import { HANDOVER_KINDS } from "../src/services/stuck-ledger-handover.js";

// Typed here so a missing member fails typecheck and a typo fails at runtime.
type HandoverKind = (typeof HANDOVER_KINDS)[number];
const EXPECTED_HANDOVER_KINDS: HandoverKind[] = [
  "blocked-until-passed",
  "review-no-verdict",
  "signed-off-not-in-review",
  "backwards-move",
];

describe("HANDOVER_KINDS (row 179)", () => {
  it("keeps the four hand-over deadlines, in order", () => {
    expect(EXPECTED_HANDOVER_KINDS).toHaveLength(4);
    expect(HANDOVER_KINDS).toEqual(EXPECTED_HANDOVER_KINDS);
  });

  it("lists each kind exactly once", () => {
    expect(new Set(HANDOVER_KINDS).size).toBe(HANDOVER_KINDS.length);
  });

  it("names only non-empty, trimmed kinds", () => {
    for (const kind of HANDOVER_KINDS) {
      expect(kind.trim()).toBe(kind);
      expect(kind.length).toBeGreaterThan(0);
    }
  });

  it("holds only hand-over kinds, not run kinds from the same ledger", () => {
    for (const other of ["plan-approved-no-run", "slot-free-work-startable", "readback-due"]) {
      expect(HANDOVER_KINDS as readonly string[], other).not.toContain(other);
    }
  });
});
