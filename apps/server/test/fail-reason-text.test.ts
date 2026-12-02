// BOS-3295 (row 141 of BOS-3292's untested-helpers list): the nine merge-failure reasons and the one-line
// sentence each is shown with. Plain fixed data, pinned here so a new reason can't ship without its words and
// the list and the map can't drift apart (the merge-failure alert names the reason through FAIL_REASON_TEXT).
import { describe, expect, it } from "vitest";
import { FAIL_REASON_TEXT, FAIL_REASONS, type FailReason } from "../src/services/merge-line.js";

const EXPECTED_REASONS = [
  "check_failed",
  "landing_refused",
  "main_moved",
  "conflict",
  "lock_timeout",
  "restart",
  "gate_fault",
  "git_transport_retried",
  "git_transport",
] as const;

describe("merge-line FAIL_REASONS / FAIL_REASON_TEXT", () => {
  it("lists the nine merge-failure reasons in order, with no duplicate", () => {
    expect(FAIL_REASONS).toEqual(EXPECTED_REASONS);
    expect(new Set(FAIL_REASONS).size).toBe(FAIL_REASONS.length);
  });

  it("gives every reason its exact one-line sentence", () => {
    expect(FAIL_REASON_TEXT).toEqual({
      check_failed: "the merge check failed",
      landing_refused: "landing was refused (uncommitted work or a migration problem)",
      main_moved: "main moved while the merge ran",
      conflict: "the branch conflicts with main",
      lock_timeout: "the merge check gave up waiting for a check slot",
      restart: "the runner restarted or went away under the merge",
      gate_fault: "the merge gate itself failed (check stuck or an error)",
      git_transport_retried: "a push or fetch to the git host failed on the network; retried once by itself",
      git_transport: "a push or fetch to the git host failed on the network twice",
    });
  });

  it("has text for every reason, and none of it empty", () => {
    for (const reason of FAIL_REASONS) {
      expect(FAIL_REASON_TEXT[reason], `text for ${reason}`).toBeTypeOf("string");
      expect(FAIL_REASON_TEXT[reason].trim(), `text for ${reason}`).not.toBe("");
    }
  });

  it("keeps the list and the map on the same reasons", () => {
    expect(Object.keys(FAIL_REASON_TEXT).sort()).toEqual([...FAIL_REASONS].sort());
    expect(Object.keys(FAIL_REASON_TEXT).length).toBe(FAIL_REASONS.length);
  });

  it("types every reason as a FailReason", () => {
    const reasons: FailReason[] = [...FAIL_REASONS];
    expect(reasons).toHaveLength(FAIL_REASONS.length);
  });
});
