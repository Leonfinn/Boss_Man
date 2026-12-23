import { describe, expect, it } from "vitest";
import { failedAfterMerge, latestAfterMergeFails, missingVerdicts, readVerdicts } from "../src/acceptance.js";

// BOS-3344: BOS-2659 closed its 3-day watch with this note. The criterion's own "fails" outvoted the stated pass,
// so the close read as a fail and opened BOS-3343 for a check that had passed.
const WATCH = { text: "Over the next 3 days, no GitHub run fails on a guard, compose or shell test that the queued quick check passed (GitHub failed-runs list)", after: "merge" as const };
const CLOSE = 'No GitHub run fails on a guard, compose or shell test that the quick check passed: pass "35 reds, 0 misses" https://github.com/example/repo/actions?query=is%3Afailure';

const verdict = (note: string, c: Parameters<typeof readVerdicts>[0][number] = WATCH) => readVerdicts([c], note)[0]!.verdict;

describe("a sentence restating a criterion: its own verdict words are not a verdict (BOS-3344)", () => {
  it("reads BOS-2659's close as the pass it stated, so no follow-up is opened", () => {
    expect(verdict(CLOSE)).toBe("pass");
    expect(failedAfterMerge([WATCH], CLOSE)).toEqual([]);
  });

  it("still reads a fail the author adds to the restated criterion", () => {
    const failed = "No GitHub run fails on a guard, compose or shell test that the quick check passed: fail, 2 misses";
    expect(verdict(failed)).toBe("fail");
    expect(failedAfterMerge([WATCH], failed)).toEqual([WATCH.text]);
    // A fail word the criterion doesn't use counts too ("failing"; the criterion has "fails" and "failed").
    expect(verdict("Over the 3 days two GitHub runs were failing on a guard, compose or shell test that the queued quick check passed (GitHub failed-runs list)")).toBe("fail");
    // A fail word the criterion doesn't use counts too ("broken"; the criterion has "fails" and "failed").
    expect(verdict("Over the 3 days two GitHub runs were broken on a guard, compose or shell test that the queued quick check passed (GitHub failed-runs list)")).toBe("fail");
    // The limit: an author's "failed" is the criterion's own "failed" (failed-runs), so it is not reported.
    // That refuses the close and asks for a verdict; it never reads as a pass.
    expect(verdict("Over the 3 days two GitHub runs failed on a guard, compose or shell test that the queued quick check passed, from the list")).toBeNull();
  });

  // BOS-4665: BOS-4550's old state note restated criterion 4's "fails" as "failing"; the restatement was read as
  // a failed after-merge check as soon as the ticket went live.
  it("treats inflections of a criterion's own verdict words as its own, while a real fail still fails", () => {
    const LIVE = {
      text: "After go-live, the next time a seated member fails while waiting on the ticket ahead, no new ticket is seated behind it (quoted from merge_line_records)",
      after: "merge" as const,
    };
    const NOTE = "Criterion 4 waits for go-live and the next seated member failing while waiting on the ticket ahead, quoted from merge_line_records.";
    expect(verdict(NOTE, LIVE)).toBeNull();
    expect(missingVerdicts([LIVE], NOTE)).toEqual([LIVE.text]);
    expect(readVerdicts(["One", "Two", "Three", LIVE], "1 pass; 2 pass; 3 pass; 4 fail: a new ticket was seated behind it")[3]!.verdict).toBe("fail");
    expect(verdict(`${NOTE.replace(/\.$/, "")}: fail, it happened`, LIVE)).toBe("fail");
    expect(verdict(`${NOTE.replace(/\.$/, "")}: pass`, LIVE)).toBe("pass");
  });

  it("never reads a past-tense report in the criterion's phrase as a restatement or a pass", () => {
    const GUARD = { text: "No GitHub run fails on a guard after go-live", after: "merge" as const };
    expect(verdict("After go-live one GitHub run failed on a guard", GUARD)).toBe("fail");
    expect(verdict("After go-live one GitHub run failed on a guard, the rest passed", GUARD)).toBe("fail");
    expect(verdict("After go-live one GitHub run failed on a guard, ok", GUARD)).toBe("fail");
    const WAKE = { text: "When a test fails on main the CEO is woken within a minute", after: "merge" as const };
    expect(verdict("A test failed on main and the CEO was not woken within a minute", WAKE)).toBe("fail");
    const LIVE = {
      text: "After go-live, the next time a seated member fails while waiting on the ticket ahead, no new ticket is seated behind it",
      after: "merge" as const,
    };
    expect(verdict("The next seated member failed while waiting on the ticket ahead and a new ticket was seated behind it, ok", LIVE)).toBe("fail");
    // A present-participle report beside another verdict word is a real observation too, never a pass.
    expect(verdict("After go-live one GitHub run failing on a guard, the rest passed", GUARD)).toBe("fail");
  });

  it("treats inflections of a criterion's own pass words as its own too", () => {
    const C = { text: "The script passes on the server when the build passes and no test fails on main", after: "merge" as const };
    expect(verdict("The script passing on the server when the build passing and no test failing on main", C)).toBeNull();
    expect(verdict("The script passing on the server when the build passing and no test failing on main: failing twice", C)).toBe("fail");
  });

  it("a bare restatement is not reported, never a pass or a fail", () => {
    const bare = "No GitHub run fails on a guard, compose or shell test that the queued quick check passed";
    expect(verdict(bare)).toBeNull();
    expect(missingVerdicts([WATCH], bare)).toEqual([WATCH.text]);
  });

  it("takes each own word out once: a second copy is the author's", () => {
    const c = "The banner is red until the check is done";
    expect(verdict("The banner is red until the check is done", c)).toBeNull();
    expect(verdict("The banner is red until the check is done: red, it never turned", c)).toBe("fail");
    expect(verdict("The banner is red until the check is done, done", c)).toBe("pass");
  });

  it("restating a criterion with no fail word in it still reads as its pass", () => {
    expect(verdict("The tests pass on main.", "Tests pass")).toBe("pass");
    expect(verdict("The tests pass on main, but the lint failed.", "Tests pass")).toBe("fail");
  });

  it("criteria with no verdict words read as before", () => {
    expect(verdict("Health check returns 200 pass", "Health check returns 200")).toBe("pass");
    expect(verdict("Health check returns 200 fail: 502", "Health check returns 200")).toBe("fail");
    expect(verdict("1 pass", WATCH)).toBe("pass");
  });
});

// BOS-3389: the done gate reads the old note and the closing summary together, where any fail wins.
describe("latestAfterMergeFails: a follow-up only for a criterion whose latest verdict is a fail (BOS-3389)", () => {
  const LIVE = { text: "Answers from the owner's Tailscale name on a real host", after: "merge" as const };
  const BEFORE = "Health check returns 200";
  it("an older fail and a pass in the closing summary: passed since, no follow-up", () => {
    expect(latestAfterMergeFails([LIVE], `${LIVE.text} fail: earlier ticket`, "1 pass: resolves")).toEqual({ failed: [], passedSince: [LIVE.text] });
  });
  it("a fail in the summary, or an older fail the summary says nothing about, is still a fail", () => {
    expect(latestAfterMergeFails([LIVE], null, "1 fail: no answer")).toEqual({ failed: [LIVE.text], passedSince: [] });
    expect(latestAfterMergeFails([LIVE], "1 fail: no answer", "Closing.")).toEqual({ failed: [LIVE.text], passedSince: [] });
  });
  it("leaves before-merge criteria out", () => {
    expect(latestAfterMergeFails([BEFORE, LIVE], "1 fail", "2 pass")).toEqual({ failed: [], passedSince: [] });
  });
});
