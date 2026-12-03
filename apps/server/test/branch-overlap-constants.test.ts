// BOS-3356 (row 168 of the untested-helpers list): direct tests for the branch-overlap constants in
// branch-overlaps.ts. OPEN_STATES is the three board states an overlap compares, NAMED_FILES is how many
// shared files a note or the ticket page names before "and N more", and MAX_DIFF_FILES is the cap kept on
// a ticket's recorded files. Plain data; NOT_COUNTED is already tested and the comparison needs the database.
import { describe, expect, it } from "vitest";
import { MAX_DIFF_FILES, NAMED_FILES, OPEN_STATES } from "../src/services/branch-overlaps.js";
import { COST_REPAIR_FIGURES } from "../src/services/cost-repair.js";

// Typed here so a missing member fails typecheck and a typo fails at runtime.
type OpenState = (typeof OPEN_STATES)[number];
const EXPECTED_OPEN_STATES: OpenState[] = ["in_progress", "blocked", "review"];

describe("OPEN_STATES (row 168)", () => {
  it("keeps in progress, blocked and review, in order", () => {
    expect(EXPECTED_OPEN_STATES).toHaveLength(3);
    expect(OPEN_STATES).toEqual(EXPECTED_OPEN_STATES);
  });

  it("lists each state exactly once", () => {
    expect(new Set(OPEN_STATES).size).toBe(OPEN_STATES.length);
  });

  it("leaves out work that is not on the merge line", () => {
    for (const state of ["backlog", "ready", "watching", "done"]) {
      expect(OPEN_STATES as readonly string[], state).not.toContain(state);
    }
  });
});

describe("NAMED_FILES (row 168)", () => {
  it("names five shared files", () => {
    expect(NAMED_FILES).toBe(5);
  });
});

describe("MAX_DIFF_FILES (row 168)", () => {
  it("keeps a 2,000-file cap on a ticket's recorded files", () => {
    expect(MAX_DIFF_FILES).toBe(2000);
  });

  it("is at least the number of files a note names", () => {
    expect(MAX_DIFF_FILES).toBeGreaterThanOrEqual(NAMED_FILES);
  });
});

// BOS-3415: the key the readout page reads its figures from. It must not be the done or held marker: that is what tells
// a restart the correction has run, and the page has kept reading it even after a held correction is applied.
describe("COST_REPAIR_FIGURES (BOS-3415)", () => {
  it("is its own settings key", () => {
    expect(COST_REPAIR_FIGURES).toBe("cost_repair_3206_figures");
  });
});
