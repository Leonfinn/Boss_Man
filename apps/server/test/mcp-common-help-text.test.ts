// BOS-3351 (background lane): the fixed help texts, the watcher tree-root pattern and the read cap shared by
// every MCP ticket tool. They are plain strings, a regex and a number, so they are tested directly here; the
// tools that repeat them need the database.
import { describe, expect, it } from "vitest";
import { CAP, FINISHED_STAYS_IN_REVIEW, FIXES_LIVE_HELP, FIXES_MERGE_CHECK_HELP, TREE_ROOT_LINE } from "../src/mcp-common.js";

const HELP_TEXTS = { FINISHED_STAYS_IN_REVIEW, FIXES_LIVE_HELP, FIXES_MERGE_CHECK_HELP };
const rootsIn = (note: string) => [...note.matchAll(TREE_ROOT_LINE)].map((m) => m[1]!);

describe("the shared help texts", () => {
  it("are non-empty strings", () => {
    for (const help of Object.values(HELP_TEXTS)) {
      expect(help.trim(), "a help text is blank").not.toBe("");
    }
  });

  it("are all different, so each tool says only its own thing", () => {
    const texts = Object.values(HELP_TEXTS);
    expect(new Set(texts).size).toBe(texts.length);
  });
});

describe("FIXES_LIVE_HELP", () => {
  it("says it is only for a ticket that fixes a live problem, by naming the symptom the owner sees", () => {
    expect(FIXES_LIVE_HELP).toContain("fixes a problem on the live server now");
    expect(FIXES_LIVE_HELP).toContain("symptom the owner sees");
  });

  it("names the urgent deploy card and the page that goes with it", () => {
    expect(FIXES_LIVE_HELP).toContain('deploy card is headed "Urgent: contains the fix for <symptom> (BOS-n)"');
    expect(FIXES_LIVE_HELP).toContain("pages the owner once");
  });

  it("says to set it by hand, not from priority or urgency alone", () => {
    expect(FIXES_LIVE_HELP).toContain("Set it by hand");
    expect(FIXES_LIVE_HELP).toContain("never because the ticket is high priority or urgent");
  });
});

describe("FIXES_MERGE_CHECK_HELP", () => {
  it("says it is for a merge check broken by a runner or gate fault, not by a branch", () => {
    expect(FIXES_MERGE_CHECK_HELP).toContain("fixes a merge check broken for reasons no branch caused");
    expect(FIXES_MERGE_CHECK_HELP).toContain("real gate fault");
    expect(FIXES_MERGE_CHECK_HELP).toContain("never for a branch's own failure");
  });

  it("explains that other approved work waits on it as 'Passed, held'", () => {
    expect(FIXES_MERGE_CHECK_HELP).toContain("waits on it in Review");
    expect(FIXES_MERGE_CHECK_HELP).toContain('"Passed, held / waits on BOS-n"');
  });

  it("says False clears it", () => {
    expect(FIXES_MERGE_CHECK_HELP).toContain("False clears it");
  });
});

describe("FINISHED_STAYS_IN_REVIEW", () => {
  it("says finished work goes to review and stays there", () => {
    expect(FINISHED_STAYS_IN_REVIEW).toContain("Finished work goes to review and stays there");
  });

  it("says such a ticket waits as 'Passed, held' and merges by itself, so it is not moved out", () => {
    expect(FINISHED_STAYS_IN_REVIEW).toContain('waits in review as "Passed, held"');
    expect(FINISHED_STAYS_IN_REVIEW).toContain("merges by itself");
    expect(FINISHED_STAYS_IN_REVIEW).toContain("Don't move it out to wait.");
  });

  it("names the waits-on link and the fixesMergeCheck mark as the two reasons it waits", () => {
    expect(FINISHED_STAYS_IN_REVIEW).toContain("waits-on link");
    expect(FINISHED_STAYS_IN_REVIEW).toContain("fixesMergeCheck");
  });
});

describe("TREE_ROOT_LINE", () => {
  const a = "3da898f0-96ae-4f9c-9732-923430369a86";
  const b = "b8c31c21-7f1f-4e49-9a62-81b22dbd8b54";

  it("reads the root ticket id from a wake note's 'Tree of ticket <uuid>' line", () => {
    expect(rootsIn(`Tree of ticket ${a}`)).toEqual([a]);
  });

  it("reads one root from a note that also says why it woke", () => {
    expect(rootsIn(`Tree of ticket ${a}\nthe tree stopped, so read it`)).toEqual([a]);
  });

  it("reads every root when wakes for several trees were merged into one note", () => {
    expect(rootsIn(`Tree of ticket ${a}\nTree of ticket ${b}`)).toEqual([a, b]);
  });

  it("ignores anything that is not exactly a 'Tree of ticket <uuid>' line", () => {
    expect(rootsIn("")).toEqual([]);
    expect(rootsIn("Tree stopped")).toEqual([]);
    expect(rootsIn(`Ticket of tree ${a}`)).toEqual([]);
    expect(rootsIn("Tree of ticket not-a-uuid")).toEqual([]);
    expect(rootsIn(`Tree of ticket ${a} trailing`)).toEqual([]);
    expect(rootsIn(`tree of ticket ${a}`)).toEqual([]);
  });

  it("takes the whole 36-character id and nothing longer", () => {
    expect(rootsIn(`Tree of ticket ${a}`)).toEqual([a]);
    expect(rootsIn(`Tree of ticket ${a}0`)).toEqual([]);
  });
});

describe("CAP", () => {
  it("is the 40,000-character read cap", () => {
    expect(CAP).toBe(40_000);
  });
});
