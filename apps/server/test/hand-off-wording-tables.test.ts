// BOS-3349 (background lane): the wording tables in hand-offs.ts, tested directly as the source of truth for
// what reads as a hand-off, a known edge case or a live-data check, plus the two help lines built on them.
// handOffPhrase and edgeCasePhrase have their own tests in hand-offs.test.ts, so this file does not repeat them.
import { describe, expect, it } from "vitest";
import {
  EDGE_CASE_REVIEW_LINE,
  EDGE_CASE_WORDING,
  FOLLOW_UP_HELP,
  HAND_OFF_WORDING,
  LIVE_DATA_WORDING,
} from "../src/services/hand-offs.js";

type WordingTable = readonly { label: string; re: RegExp }[];

const rowFor = (table: WordingTable, label: string) => {
  const row = table.find((r) => r.label === label);
  if (!row) throw new Error(`the table has no row labelled ${label}`);
  return row;
};

const rowsAreWellFormed = (table: WordingTable) => {
  expect(table.length).toBeGreaterThan(0);
  for (const { label, re } of table) {
    expect(label.trim()).not.toBe("");
    expect(re).toBeInstanceOf(RegExp);
  }
  expect(new Set(table.map((r) => r.label)).size).toBe(table.length);
};

describe("HAND_OFF_WORDING (BOS-1361)", () => {
  it("has a unique, non-empty label and a regex for every listed phrasing", () => {
    rowsAreWellFormed(HAND_OFF_WORDING);
  });

  it.each([
    ['"the CEO will / should / needs to"', "The CEO will attach them.", "The CEO gets every card."],
    ['"for <someone> to <do something>"', "Backfill done; for Rod to finish next.", "Ready for the review to start."],
    ['"hand(ed) (off/over) to"', "Handed it over to Rod once he is back.", "Hand the ticket back when you can."],
    ['"next: <someone>"', "Next: someone picks up the docs.", "Next week we ship the page."],
    ['"<Name> will <do something>"', "Brains will create the 34 features.", "It will create a row for each device."],
  ])("%s matches its phrasing and leaves ordinary text alone", (label, yes, no) => {
    const { re } = rowFor(HAND_OFF_WORDING, label);
    expect(re.test(yes), `${label} should match: ${yes}`).toBe(true);
    expect(re.test(no), `${label} should not match: ${no}`).toBe(false);
  });
});

describe("EDGE_CASE_WORDING (BOS-2679)", () => {
  it("has a unique, non-empty label and a regex for every listed wording", () => {
    rowsAreWellFormed(EDGE_CASE_WORDING);
  });

  it.each([
    ['"edge case"', "Edge case: two reviewers at once.", "The button sits on the edge of the card."],
    ['"known limitation / issue / gap"', "Known limitation: stale rows stay.", "A known bug was fixed."],
    ['"limitation(s)" or "caveat(s)"', "Caveats apply here.", "The limits are fine."],
    ['"not handled"', "Renames are not handled yet.", "The handler runs on every save."],
    ['"may/can still hide or miss"', "This may hide other limits.", "It shows the count."],
  ])("%s matches its wording and leaves ordinary text alone", (label, yes, no) => {
    const { re } = rowFor(EDGE_CASE_WORDING, label);
    expect(re.test(yes), `${label} should match: ${yes}`).toBe(true);
    expect(re.test(no), `${label} should not match: ${no}`).toBe(false);
  });
});

describe("EDGE_CASE_REVIEW_LINE (BOS-2679)", () => {
  it("is a non-empty line that tells the reviewer to request changes and names the ways a case is covered", () => {
    expect(typeof EDGE_CASE_REVIEW_LINE).toBe("string");
    expect(EDGE_CASE_REVIEW_LINE.trim()).not.toBe("");
    expect(EDGE_CASE_REVIEW_LINE).toContain("BOS-2679");
    expect(EDGE_CASE_REVIEW_LINE).toMatch(/request changes/i);
    expect(EDGE_CASE_REVIEW_LINE).toContain("ticket id");
    expect(EDGE_CASE_REVIEW_LINE).toContain("followUps");
    expect(EDGE_CASE_REVIEW_LINE).toContain("noFollowUpReason");
  });
});

describe("FOLLOW_UP_HELP", () => {
  it("is a non-empty help string that keeps the follow-up contract in one place", () => {
    expect(typeof FOLLOW_UP_HELP).toBe("string");
    expect(FOLLOW_UP_HELP.trim()).not.toBe("");
    expect(FOLLOW_UP_HELP).toContain("followUps:");
    expect(FOLLOW_UP_HELP).toContain("{title, assignee");
    expect(FOLLOW_UP_HELP).toContain("criterion");
    expect(FOLLOW_UP_HELP).toContain("noFollowUpReason");
    expect(FOLLOW_UP_HELP).toContain("BOS-2927");
    expect(FOLLOW_UP_HELP).toContain("size (1, 2, 3, 5 or 8)");
  });
});

describe("LIVE_DATA_WORDING (BOS-3244)", () => {
  it.each([
    "The correction shows 0 stuck rows on the live server",
    "Counts are right on the live",
    "The page loads on the live host",
    "Looks right against live data",
    "Works on the owner's server",
    "It works after deploy",
    "Nothing stuck after the correction runs",
    "No errors in production",
  ])("flags %s as a live check", (text) => {
    expect(LIVE_DATA_WORDING.test(text)).toBe(true);
  });

  it.each([
    "The unit tests pass",
    "Check the tests",
    "Run the tests after the parser change",
    "A test shows the old code fails and the new code passes",
    "The page loads in the browser",
  ])("leaves %s alone", (text) => {
    expect(LIVE_DATA_WORDING.test(text)).toBe(false);
  });
});
