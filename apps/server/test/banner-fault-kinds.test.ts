// BOS-3468 row 181: BANNER_FAULT_KINDS is the fixed list of line-fault kinds that mean merges are
// not moving, so the "Merges are stuck" banner turns red. The kinds are a plain readonly tuple; the
// database reads beside it in line-faults.ts are not touched here.
import { describe, expect, it } from "vitest";
import { BANNER_FAULT_KINDS } from "../src/services/line-faults.js";

describe("BANNER_FAULT_KINDS", () => {
  it("lists the nine merge-line fault kinds in order (row 181; passed-not-landed BOS-3676; merge-slot-stalled BOS-4499; shared-gate-fault BOS-4262)", () => {
    expect(BANNER_FAULT_KINDS).toEqual([
      "seat-no-check",
      "passed-not-landed",
      "check-over-limit",
      "no-landing",
      "merge-slot-stalled",
      "merge-line-stalled",
      "queue-growing",
      "shared-check-failure",
      "shared-gate-fault",
    ]);
  });

  it("has no duplicates and no blank entries", () => {
    expect(BANNER_FAULT_KINDS.length).toBe(9);
    expect(new Set(BANNER_FAULT_KINDS).size).toBe(BANNER_FAULT_KINDS.length);
    for (const kind of BANNER_FAULT_KINDS) expect(kind.trim()).not.toBe("");
  });

  it("keeps every kind lowercase and hyphenated", () => {
    for (const kind of BANNER_FAULT_KINDS) expect(kind).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
  });
});
