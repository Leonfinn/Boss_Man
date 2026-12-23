// BOS-2991 (background lane, row 78): the pure notes in overlap-hold.ts. The behaviour around them is covered by
// overlap-hold.test.ts against the real scheduler; this file pins the words themselves, with no database and no clock.
// Every ref, title and file here is an example.
import { describe, expect, it } from "vitest";
import { heldBeforeReviewLabel, heldStateNote, overlapHoldNote, overlapReleasedLine, overlapYieldNote } from "../src/services/overlap-hold.js";

const ticket = (ref: string | null, title: string, files: string[] = ["a.ts"]) => ({ ref, title, files });

describe("overlapHoldNote (BOS-4470: one ticket and one file, from the trial merge)", () => {
  it("one approved ticket ahead with one clashing file: names both and says a trial merge found it", () => {
    expect(overlapHoldNote([ticket("APP-12", "Deployer self-update", ["scripts/host-deployer.sh"])], ["scripts/host-deployer.sh"])).toBe(
      'Held before review: this branch\'s changes clash with APP-12 "Deployer self-update" in scripts/host-deployer.sh. A trial merge found the clash, and APP-12 is approved and ahead in the merge queue. Reviewing now would be undone when it lands, so this ticket waits on it (until merged) and its reviews don\'t open yet. You\'ll be woken once it is on main: merge main only if it still clashes (an unneeded merge is a new head and costs a new quick check), settle the clash, then move this ticket to review. A branch that is unchanged and merges cleanly goes back to review by itself.',
    );
  });

  it("one approved ticket with no ref is named by its quoted title", () => {
    const note = overlapHoldNote([ticket(null, "Deployer self-update")], ["a.ts"]);
    expect(note).toContain('clash with "Deployer self-update" in a.ts');
    expect(note).toContain("and that ticket is approved");
    expect(note).not.toContain('""');
  });

  it("several tickets and files: names only the first of each and counts the rest", () => {
    const note = overlapHoldNote([ticket("APP-12", "A", ["a.ts", "b.ts"]), ticket("APP-13", "B", ["c.ts"])], ["a.ts", "b.ts", "c.ts"]);
    expect(note).toContain('clash with APP-12 "A" in a.ts (1 other ticket and 2 other files too).');
    expect(note).not.toContain("APP-13");
    expect(note).not.toContain("merge line");
  });

  it("a ticket ahead sent back only for a clash with main keeps its place", () => {
    const note = overlapHoldNote([{ ...ticket("APP-12", "A"), pending: true }], ["a.ts"]);
    expect(note).toContain("APP-12 is ahead in the merge queue (it was sent back only to fix a clash with main and keeps its place)");
  });
});

describe("held state note and Board label (BOS-4470)", () => {
  it("the state note names one ticket and one file", () => {
    expect(heldStateNote("APP-12", "apps/server/src/app.ts")).toBe("Held: clashes with APP-12 in apps/server/src/app.ts. It stays in Review; its reviews open after APP-12 merges.");
  });

  it("the Board label reads the clash record, and a hold from before it keeps the old words", () => {
    const by = [{ id: "a", number: 12, title: "A" }, { id: "b", number: 13, title: "B" }];
    expect(heldBeforeReviewLabel("APP", by, { otherId: "b", file: "app.ts" })).toBe("clashes with APP-13 in app.ts");
    expect(heldBeforeReviewLabel("APP", by, null)).toBe("waits on APP-12 and APP-13 (same files)");
  });
});

describe("overlapYieldNote", () => {
  it("names the urgent ticket by ref and title, names the files, and says the approvals are kept", () => {
    expect(overlapYieldNote(ticket("APP-7", "Urgent fix"), ["scripts/host-deployer.sh"])).toBe(
      'Waits for urgent APP-7 "Urgent fix" to land first: a trial merge found its changes clash with this branch\'s (scripts/host-deployer.sh), and an urgent ticket is never held behind one that isn\'t. Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.',
    );
  });

  it("an urgent ticket with no ref is named by its quoted title", () => {
    const note = overlapYieldNote(ticket(null, "Urgent fix"), ["a.ts", "b.ts"]);
    expect(note).toContain('Waits for urgent "Urgent fix" to land first');
    expect(note).toContain("this branch's (a.ts, b.ts)");
  });

  it("names up to five files and counts the rest", () => {
    const note = overlapYieldNote(ticket("APP-7", "Urgent fix"), ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
    expect(note).toContain("this branch's (a.ts, b.ts, c.ts, d.ts, e.ts and 1 more)");
  });
});

describe("overlapReleasedLine", () => {
  it("one merged ticket with a ref: says is on main and what to do", () => {
    expect(overlapReleasedLine([ticket("APP-9", "Phone Deploy card")])).toBe(
      "- APP-9 is on main. Merge main only if it clashes; if it doesn't, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.",
    );
  });

  it("one merged ticket without a ref is named by its quoted title", () => {
    expect(overlapReleasedLine([ticket(null, "Phone Deploy card")])).toBe(
      '- "Phone Deploy card" is on main. Merge main only if it clashes; if it doesn\'t, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.',
    );
  });

  it("two merged tickets: says are and lists both with and", () => {
    expect(overlapReleasedLine([ticket("APP-1", "A"), ticket("APP-2", "B")])).toBe(
      "- APP-1 and APP-2 are on main. Merge main only if it clashes; if it doesn't, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.",
    );
  });

  it("several merged tickets: each by its ref where it has one, else its quoted title", () => {
    expect(overlapReleasedLine([ticket("APP-1", "A"), ticket(null, "B"), ticket("APP-3", "C")])).toBe(
      '- APP-1, "B" and APP-3 are on main. Merge main only if it clashes; if it doesn\'t, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.',
    );
  });

  it("BOS-3327: a branch Boss Man renumbered says the old and new number in one line, not to merge main", () => {
    const line = overlapReleasedLine([ticket("APP-9", "Cost columns")], [{ from: "0220_cost", to: "0222_cost" }]);
    expect(line).toBe(
      "- APP-9 is on main. Boss Man merged main into your branch and renumbered your database update (0220 to 0222); the SQL is unchanged. Run your checks, then move this ticket to review.",
    );
    expect(line).not.toContain("Merge main only if it clashes");
  });
});
