// BOS-3219 (row 122 of the untested-helpers list): direct tests for JUDGE_LABELS in permission-judge.ts.
// It is the fixed card reason shown for each judge row, so every JudgeRow must have one, it must read as
// plain words written by us, and it must never be built from the command under judgement.
import { describe, expect, it } from "vitest";
import { JUDGE_LABELS, type JudgeRow } from "../src/permission-judge.js";

// Listed here (typed as JudgeRow) so a missing key fails at runtime and a typo fails at typecheck.
const EXPECTED_ROWS: JudgeRow[] = [
  "noTarget",
  "secret",
  "others",
  "kills",
  "outward",
  "privateNet",
  "opaque",
  "outside",
  "tooLong",
  "ok",
];

describe("JUDGE_LABELS (row 122)", () => {
  it("has exactly the ten JudgeRow keys", () => {
    expect(EXPECTED_ROWS).toHaveLength(10);
    expect(Object.keys(JUDGE_LABELS).sort()).toEqual([...EXPECTED_ROWS].sort());
  });

  it("gives every row a non-empty reason that is not built from a command", () => {
    for (const row of EXPECTED_ROWS) {
      const label = JUDGE_LABELS[row];
      expect(typeof label, row).toBe("string");
      expect(label.trim(), row).not.toBe("");
      // No template interpolation or command substitution: the words are fixed, not read from the command.
      expect(label, row).not.toMatch(/[$`]/);
      expect(label, row).not.toMatch(/[\r\n]/);
    }
  });
});
