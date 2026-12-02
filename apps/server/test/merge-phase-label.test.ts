// BOS-3296 (row 142 of the untested-helpers list): direct tests for PHASE_LABEL in merge-queue.ts.
// It is the owner's words for where a running merge is, keyed by MergePhase, so every phase must have
// one plain, non-empty label and the map must never gain or lose a phase without this test noticing.
import { describe, expect, it } from "vitest";
import { PHASE_LABEL, type MergePhase } from "../src/services/merge-queue.js";

// Listed here (typed as MergePhase) so a missing key fails at runtime and a typo fails at typecheck.
const EXPECTED_PHASES: MergePhase[] = ["queued", "checking", "merging", "waiting_to_retry", "retrying_git"];

describe("PHASE_LABEL (row 142)", () => {
  it("has exactly the five MergePhase keys", () => {
    expect(EXPECTED_PHASES).toHaveLength(5);
    expect(Object.keys(PHASE_LABEL).sort()).toEqual([...EXPECTED_PHASES].sort());
  });

  it("gives every phase a plain, non-empty label", () => {
    for (const phase of EXPECTED_PHASES) {
      const label = PHASE_LABEL[phase];
      expect(typeof label, phase).toBe("string");
      expect(label.trim(), phase).not.toBe("");
      // Plain words: no markup, template interpolation, command substitution or line breaks.
      expect(label, phase).not.toMatch(/[<$`{}*_#]/);
      expect(label, phase).not.toMatch(/[\r\n]/);
    }
  });

  it("pins the owner's words for each phase", () => {
    expect(PHASE_LABEL).toEqual({
      queued: "waiting for a check slot",
      checking: "running the check",
      merging: "merging",
      waiting_to_retry: "trying again after the runner restarted",
      retrying_git: "retrying after a push/fetch failure to the git host",
    });
  });
});
