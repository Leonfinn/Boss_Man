import { describe, expect, it } from "vitest";
import { readVerdicts, type Criterion } from "../src/acceptance.js";

// BOS-4604: a numbered pass for one criterion leaked to another criterion through shared words.
// The BOS-4576 note and criteria, where criterion 2 is after merge and had not been measured.
const CRITERIA: Criterion[] = [
  "The start and end of the trial, runner build, drain and swap can each be read after an update: a test shows any new record, and the ticket says where to read each of the four",
  { text: "On the next real server update with a runner update, the minutes spent in trial, runner build, drain and swap are written on this ticket", after: "merge" },
];
const NOTE =
  "1 pass: start, end and minutes of trial, runner build, drain and swap are kept on the update's record; new tests pass and the ticket says where to read each. 2 is checked after merge, on the next real server and runner update.";

const verdicts = (criteria: Criterion[], note: string) => readVerdicts(criteria, note).map((r) => r.verdict);

describe("a sentence starting with a numbered verdict is read for that number only (BOS-4604)", () => {
  it("does not leak BOS-4576's numbered pass to the after-merge criterion that shares its words", () => {
    expect(verdicts(CRITERIA, NOTE)).toEqual(["pass", null]);
  });

  it("several numbers in one sentence still work", () => {
    const c = ["Health check returns 200", "Migration is expand-only"];
    expect(verdicts(c, "1 pass, 2 fail")).toEqual(["pass", "fail"]);
    expect(verdicts(c, "1 pass, 2 fail: broke on replay")).toEqual(["pass", "fail"]);
  });

  it("a stated fail elsewhere still wins over a numbered pass", () => {
    const c = ["Migration is expand-only and nothing fails on replay", "Secrets are never logged"];
    expect(verdicts(c, "1 pass: migration is expand-only, nothing fails on replay; 2 pass")).toEqual(["pass", "pass"]);
    expect(verdicts(c, "1 pass: migration is expand-only, nothing fails on replay. Migration is expand-only: fail, the replay broke; 2 pass")).toEqual(["fail", "pass"]);
  });
});
