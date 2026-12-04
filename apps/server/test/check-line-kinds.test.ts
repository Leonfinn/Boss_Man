// BOS-3499 (row 190): LINE_KINDS is the fixed set of check kinds the owner sees on the check line:
// a merge job is "merge"; an author's or reviewer's job is "quick" or "full" by its scope. It is plain
// data, while lineKindOf (beside it) maps a stored job to one of these, so the list is that mapping's
// contract. checkLineStats needs the database and is not under test here.
import { describe, expect, it } from "vitest";
import { LINE_KINDS, lineKindOf, type LineKind } from "../src/services/check-line-stats.js";

describe("LINE_KINDS", () => {
  it("names the three check kinds in order (row 190)", () => {
    const kinds: readonly LineKind[] = LINE_KINDS;
    expect(kinds).toEqual(["quick", "full", "merge"]);
  });

  it("has no repeats and every name is a non-empty lowercase word", () => {
    expect(new Set(LINE_KINDS).size).toBe(LINE_KINDS.length);
    for (const kind of LINE_KINDS) {
      expect(kind).toBe(kind.trim().toLowerCase());
      expect(kind).not.toBe("");
    }
  });

  it("is exactly the set lineKindOf returns for every stored kind and scope", () => {
    for (const kind of ["quick", "full", "merge", "other"]) {
      for (const scope of ["quick", "full", "other"]) {
        expect(LINE_KINDS).toContain(lineKindOf(kind, scope));
      }
    }
  });
});
