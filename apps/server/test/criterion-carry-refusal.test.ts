// BOS-2954 (background lane): direct tests for criterionCarryRefusal, the check that a follow-up
// names a criterion the closing ticket can actually hand on. No database and no clock: every value
// is passed in, and the verdicts are read from the note by the shared parser.
import { describe, expect, it } from "vitest";
import { criterionCarryRefusal, type FollowUpInput } from "../src/services/hand-offs.js";

const followUp = (criterion?: number, title = "Fix it"): FollowUpInput => ({
  title,
  assignee: "CEO",
  why: "it carries the check",
  ...(criterion === undefined ? {} : { criterion }),
});

const none =
  "Number it from 1 in the order they are listed, or leave criterion out to carry every failed or not-yet-reported one.";
const reportedPass =
  "Drop the criterion, or name the one that failed or is not reported yet.";

describe("criterionCarryRefusal (BOS-2927)", () => {
  it("refuses a criterion number when the ticket has no criteria at all", () => {
    expect(criterionCarryRefusal([], null, [followUp(1)])).toBe(
      `follow-up "Fix it" names criterion 1, but this ticket has no criteria. ${none}`,
    );
    expect(criterionCarryRefusal(undefined, undefined, [followUp(2)])).toBe(
      `follow-up "Fix it" names criterion 2, but this ticket has no criteria. ${none}`,
    );
    expect(criterionCarryRefusal(null, null, [followUp(1)])).toBe(
      `follow-up "Fix it" names criterion 1, but this ticket has no criteria. ${none}`,
    );
  });

  it("treats a value that is not a criteria list as no criteria", () => {
    for (const raw of ["not criteria", 42, {}, [{ text: "" }]]) {
      expect(criterionCarryRefusal(raw, null, [followUp(1)])).toContain("this ticket has no criteria");
    }
  });

  it("refuses a number past the end of the list and says how many there are", () => {
    const criteria = ["check the export", "check the import"];
    expect(criterionCarryRefusal(criteria, null, [followUp(3)])).toBe(
      `follow-up "Fix it" names criterion 3, but this ticket has only 2 criteria. ${none}`,
    );
    expect(criterionCarryRefusal(criteria, null, [followUp(50)])).toBe(
      `follow-up "Fix it" names criterion 50, but this ticket has only 2 criteria. ${none}`,
    );
  });

  it("refuses a criterion already reported pass by number, quoting its own words", () => {
    const criteria = ["check the export", "check the import"];
    expect(criterionCarryRefusal(criteria, "1 pass; 2 pass", [followUp(2)])).toBe(
      `follow-up "Fix it" names criterion 2 ("check the import"), but it is already reported pass, so there is no lost outcome to carry. ${reportedPass}`,
    );
  });

  it("refuses a criterion already reported pass in plain words in the note", () => {
    const criteria = ["the export downloads a zip"];
    expect(
      criterionCarryRefusal(criteria, "The export downloads a zip: pass.", [followUp(1)]),
    ).toBe(
      `follow-up "Fix it" names criterion 1 ("the export downloads a zip"), but it is already reported pass, so there is no lost outcome to carry. ${reportedPass}`,
    );
  });

  it("quotes an after-merge criterion without its after-merge mark", () => {
    const criteria = [{ text: "the live page shows the banner", after: "merge" as const }];
    expect(criterionCarryRefusal(criteria, "1 pass", [followUp(1)])).toBe(
      `follow-up "Fix it" names criterion 1 ("the live page shows the banner"), but it is already reported pass, so there is no lost outcome to carry. ${reportedPass}`,
    );
  });

  it("is fine when the named criterion failed, since that is the outcome to carry", () => {
    const criteria = ["check the export", "check the import"];
    expect(criterionCarryRefusal(criteria, "1 pass; 2 fail: import breaks", [followUp(2)])).toBeNull();
  });

  it("is fine when the named criterion has no verdict yet", () => {
    const criteria = ["check the export", "check the import"];
    expect(criterionCarryRefusal(criteria, "1 pass", [followUp(2)])).toBeNull();
    expect(criterionCarryRefusal(criteria, null, [followUp(1)])).toBeNull();
    expect(criterionCarryRefusal(criteria, undefined, [followUp(1), followUp(2)])).toBeNull();
  });

  it("is fine when no follow-up names a criterion", () => {
    const criteria = ["check the export"];
    expect(criterionCarryRefusal(criteria, "1 pass", [followUp()])).toBeNull();
    expect(criterionCarryRefusal(criteria, "1 pass", [])).toBeNull();
    expect(criterionCarryRefusal([], null, [followUp(), followUp()])).toBeNull();
  });

  it("checks every follow-up and reports the first bad one it meets", () => {
    const criteria = ["check the export", "check the import"];
    const good = followUp(2, "Carry the import");
    const bad = followUp(1, "Carry the export");
    const exportPassed = `follow-up "Carry the export" names criterion 1 ("check the export"), but it is already reported pass, so there is no lost outcome to carry. ${reportedPass}`;
    // A fine follow-up first does not stop the bad one behind it from being refused.
    expect(criterionCarryRefusal(criteria, "1 pass; 2 fail: import breaks", [good, bad])).toBe(exportPassed);
    // A bad follow-up first is refused before the later one is read.
    expect(criterionCarryRefusal(criteria, "1 pass; 2 fail: import breaks", [bad, good])).toBe(exportPassed);
    // Every named criterion failed, so nothing is carried and nothing is refused.
    expect(criterionCarryRefusal(criteria, "1 fail: export breaks; 2 fail: import breaks", [good, bad])).toBeNull();
  });
});
