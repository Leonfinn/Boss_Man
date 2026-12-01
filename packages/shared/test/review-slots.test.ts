// BOS-3223 (row 126 of the untested-helpers list): direct tests for the review-kind constants in
// review-policy.ts. REVIEW_KINDS is the extra reviews a tier can require, REVIEW_SLOTS is "code" plus
// those kinds, and KIND_FOCUS is the fixed sentence each reviewer is woken with. Plain data, so a
// rename, a missing focus or an extra key fails here rather than in a review request.
import { describe, expect, it } from "vitest";
import { KIND_FOCUS, REVIEW_KINDS, REVIEW_SLOTS, type ReviewKind, type ReviewSlot } from "../src/review-policy.js";

// Listed here (typed) so a missing member fails at runtime and a typo fails at typecheck.
const EXPECTED_KINDS: ReviewKind[] = ["security", "infra", "adversarial"];
const EXPECTED_SLOTS: ReviewSlot[] = ["code", "security", "infra", "adversarial"];

describe("REVIEW_KINDS (row 126)", () => {
  it("keeps the three extra review kinds, in order", () => {
    expect(EXPECTED_KINDS).toHaveLength(3);
    expect(REVIEW_KINDS).toEqual(EXPECTED_KINDS);
  });
});

describe("REVIEW_SLOTS (row 126)", () => {
  it("is code plus every extra kind, in order", () => {
    expect(REVIEW_SLOTS).toEqual(EXPECTED_SLOTS);
  });

  it("leads with code and lists each slot exactly once", () => {
    expect(REVIEW_SLOTS[0]).toBe("code");
    expect(new Set(REVIEW_SLOTS).size).toBe(REVIEW_SLOTS.length);
    for (const kind of REVIEW_KINDS) expect(REVIEW_SLOTS).toContain(kind);
  });
});

describe("KIND_FOCUS (row 126)", () => {
  it("has a focus for every slot and no extra keys", () => {
    expect(Object.keys(KIND_FOCUS).sort()).toEqual([...EXPECTED_SLOTS].sort());
  });

  it("gives every slot a non-empty plain sentence", () => {
    for (const slot of EXPECTED_SLOTS) {
      const focus = KIND_FOCUS[slot];
      expect(typeof focus, slot).toBe("string");
      expect(focus.trim(), slot).not.toBe("");
    }
  });

  it("has a different focus for each slot, so the request says what that reviewer looks for", () => {
    const focuses = EXPECTED_SLOTS.map((slot) => KIND_FOCUS[slot]);
    expect(new Set(focuses).size).toBe(focuses.length);
  });
});
