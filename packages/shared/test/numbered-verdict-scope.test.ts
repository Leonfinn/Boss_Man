import { describe, expect, it } from "vitest";
import { cardAnswerLine, failedAfterMerge, latestAfterMergeFails, readVerdicts, type Criterion } from "../src/acceptance.js";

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

  // Rod's review (BOS-4604): a fail stated in words inside a number-led sentence must still count for another criterion.
  it("a fail stated in words in a number-led sentence still counts for another criterion", () => {
    const c = ["Migration is expand-only", "Secrets are never written to the log"];
    expect(verdicts(c, "2 pass. 1 pass, but secrets are written to the log: fail")).toEqual(["pass", "fail"]);
    const card = cardAnswerLine("Does the app write secrets to the log?", "the owner", [{ n: 2, verdict: "pass", text: c[1]! }], "Yes");
    expect(verdicts(c, `${card}. 1 pass, secrets written to the log: failed`)).toEqual(["pass", "fail"]);
    const after = ["Migration is expand-only", { text: "Secrets are never written to the log", after: "merge" as const }];
    expect(verdicts(after, "1 pass, secrets are never written to the log: fail")).toEqual(["pass", "fail"]);
  });

  // Rod and Jane's round-2 reviews (BOS-4604): a fail stated in words must still count when this criterion's
  // number is only a later comma piece of a sentence that leads with another criterion's number.
  it("a fail stated in words still counts when the criterion's number is mid-sentence", () => {
    const c = ["Migration is expand-only", "Secrets are never written to the log"];
    expect(verdicts(c, "1 pass, 2 pass but secrets are written to the log: fail")).toEqual(["pass", "fail"]);
    expect(verdicts(c, "1 pass, 2 pass, secrets are written to the log: fail")).toEqual(["pass", "fail"]);
    expect(verdicts(c, "1 pass, 2 ok of 5 checks but secrets are written to the log: fail")).toEqual(["pass", "fail"]);
    expect(verdicts(c, "1 pass: fine, 2 ok of 5 checks and secrets are written to the log so it failed")).toEqual(["pass", "fail"]);
    const after: Criterion[] = [
      "Health check returns 200",
      { text: "The live backup restores cleanly on the host", after: "merge" },
    ];
    const note = "1 pass, 2 ok of 5 checks, the live backup restores cleanly on the host: failed";
    expect(verdicts(after, note)).toEqual(["pass", "fail"]);
    expect(failedAfterMerge(after, note)).toEqual(["The live backup restores cleanly on the host"]);
    expect(verdicts(after, "1 pass, 2 done, but the live backup restore on the host failed: it restores but not cleanly")).toEqual(["pass", "fail"]);
    expect(verdicts(after, "1 pass, 2 pass, the live backup restores cleanly on the host: fail")).toEqual(["pass", "fail"]);
  });

  // Jane's review (BOS-4604): a later numbered fail for a number that already has a pass must not be lost.
  it("a later numbered fail for a criterion that already passed is not lost", () => {
    const c: Criterion[] = [
      "Health check returns 200",
      { text: "The live backup restores cleanly on the host", after: "merge" },
    ];
    const note = "1 pass; 2 pass. 2 fail: the live backup restores cleanly on the host, it did not";
    expect(verdicts(c, note)).toEqual(["pass", "fail"]);
    expect(failedAfterMerge(c, note)).toEqual(["The live backup restores cleanly on the host"]);
    expect(latestAfterMergeFails(c, note, "Closing summary: merged.")).toEqual({
      failed: ["The live backup restores cleanly on the host"],
      passedSince: [],
    });
  });
});
