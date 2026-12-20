// BOS-2991 (background lane, row 78): the pure notes in overlap-hold.ts. The behaviour around them is covered by
// overlap-hold.test.ts against the real scheduler; this file pins the words themselves, with no database and no clock.
// Every ref, title and file here is an example.
import { describe, expect, it } from "vitest";
import { overlapHoldNote, overlapReleasedLine, overlapYieldNote, placeYieldReleasedNote } from "../src/services/overlap-hold.js";

const ticket = (ref: string | null, title: string) => ({ ref, title });

describe("overlapHoldNote", () => {
  it("one approved ticket ahead: says is, it changes and it lands, and names the shared file", () => {
    expect(overlapHoldNote([ticket("APP-12", "Deployer self-update")], ["scripts/host-deployer.sh"])).toBe(
      'Held before review: APP-12 "Deployer self-update" is approved and in the merge line, and it changes the same files as this branch: scripts/host-deployer.sh. Reviewing now would be undone when it lands, so this ticket waits on it (until merged) and its reviews don\'t open yet. You\'ll be woken once it is on main: merge main if it clashes, then move this ticket to review.',
    );
  });

  it("one approved ticket with no ref is named by its quoted title", () => {
    const note = overlapHoldNote([ticket(null, "Deployer self-update")], ["scripts/host-deployer.sh"]);
    expect(note).toContain('Held before review: "Deployer self-update" is approved');
    expect(note).not.toContain('""');
  });

  it("two tickets ahead: says are, they change and they land, and lists both with and", () => {
    expect(overlapHoldNote([ticket("APP-12", "A"), ticket("APP-13", "B")], ["a.ts", "b.ts"])).toBe(
      'Held before review: APP-12 "A" and APP-13 "B" are approved and in the merge line, and they change the same files as this branch: a.ts, b.ts. Reviewing now would be undone when they land, so this ticket waits on them (until merged) and its reviews don\'t open yet. You\'ll be woken once they are on main: merge main if it clashes, then move this ticket to review.',
    );
  });

  it("three tickets ahead: commas up to the last, and the plural words", () => {
    const note = overlapHoldNote([ticket("APP-1", "A"), ticket(null, "B"), ticket("APP-3", "C")], ["a.ts"]);
    expect(note).toContain('Held before review: APP-1 "A", "B" and APP-3 "C" are approved');
    expect(note).toContain("they change the same files as this branch: a.ts.");
    expect(note).toContain("waits on them (until merged)");
    expect(note).toContain("once they are on main");
  });

  it("names up to five files and counts the rest", () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
    const note = overlapHoldNote([ticket("APP-1", "A")], files);
    expect(note).toContain("this branch: a.ts, b.ts, c.ts, d.ts, e.ts and 2 more.");
  });

  it("five files exactly are all named, with no more", () => {
    const note = overlapHoldNote([ticket("APP-1", "A")], ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]);
    expect(note).toContain("this branch: a.ts, b.ts, c.ts, d.ts, e.ts.");
    expect(note).not.toContain("more");
  });
});

describe("overlapYieldNote", () => {
  it("names the urgent ticket by ref and title, names the files, and says the approvals are kept", () => {
    expect(overlapYieldNote(ticket("APP-7", "Urgent fix"), ["scripts/host-deployer.sh"])).toBe(
      'Waits for urgent APP-7 "Urgent fix" to land first: it changes the same files (scripts/host-deployer.sh), and an urgent ticket is never held behind one that isn\'t. Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.',
    );
  });

  it("an urgent ticket with no ref is named by its quoted title", () => {
    const note = overlapYieldNote(ticket(null, "Urgent fix"), ["a.ts", "b.ts"]);
    expect(note).toContain('Waits for urgent "Urgent fix" to land first');
    expect(note).toContain("the same files (a.ts, b.ts)");
  });

  it("names up to five files and counts the rest", () => {
    const note = overlapYieldNote(ticket("APP-7", "Urgent fix"), ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
    expect(note).toContain("the same files (a.ts, b.ts, c.ts, d.ts, e.ts and 1 more)");
  });

  it("BOS-4155: the place variant says the other ticket asked first, names the files and keeps the approvals", () => {
    expect(overlapYieldNote(ticket("APP-7", "Finished fix"), ["scripts/host-deployer.sh"], "place")).toBe(
      'Waits for APP-7 "Finished fix" to land first: it asked for review before this ticket joined the merge queue, and it changes the same files (scripts/host-deployer.sh). Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.',
    );
  });
});

describe("placeYieldReleasedNote", () => {
  it("BOS-4155: says the first ticket left review without merging, that approvals are kept and the merge starts again", () => {
    expect(placeYieldReleasedNote(ticket("APP-7", "Finished fix"))).toBe(
      'No longer waits: APP-7 "Finished fix" left review without merging, so it no longer holds the place it asked for in the merge queue. Your approvals are kept; this merges by itself, unless main now clashes.',
    );
  });

  it("a ticket with no ref is named by its quoted title", () => {
    expect(placeYieldReleasedNote(ticket(null, "Finished fix"))).toContain('No longer waits: "Finished fix" left review without merging');
  });
});

describe("overlapReleasedLine", () => {
  it("one merged ticket with a ref: says is on main and what to do", () => {
    expect(overlapReleasedLine([ticket("APP-9", "Phone Deploy card")])).toBe(
      "- APP-9 is on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.",
    );
  });

  it("one merged ticket without a ref is named by its quoted title", () => {
    expect(overlapReleasedLine([ticket(null, "Phone Deploy card")])).toBe(
      '- "Phone Deploy card" is on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.',
    );
  });

  it("two merged tickets: says are and lists both with and", () => {
    expect(overlapReleasedLine([ticket("APP-1", "A"), ticket("APP-2", "B")])).toBe(
      "- APP-1 and APP-2 are on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.",
    );
  });

  it("several merged tickets: each by its ref where it has one, else its quoted title", () => {
    expect(overlapReleasedLine([ticket("APP-1", "A"), ticket(null, "B"), ticket("APP-3", "C")])).toBe(
      '- APP-1, "B" and APP-3 are on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.',
    );
  });

  it("BOS-3327: a branch Boss Man renumbered says the old and new number in one line, not to merge main", () => {
    const line = overlapReleasedLine([ticket("APP-9", "Cost columns")], [{ from: "0220_cost", to: "0222_cost" }]);
    expect(line).toBe(
      "- APP-9 is on main. Boss Man merged main into your branch and renumbered your database update (0220 to 0222); the SQL is unchanged. Run your checks, then move this ticket to review.",
    );
    expect(line).not.toContain("Merge main if it clashes");
  });
});
