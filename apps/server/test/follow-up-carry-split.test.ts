// BOS-2971 (background lane): the pure helpers that decide how a closing ticket's criteria are split
// across the follow-ups it hands on, and which criteria one follow-up carries. No database and no
// clock: every value is passed in.
import { describe, expect, it } from "vitest";
import { carryAssignmentRefusal, followUpCriteria, type FollowUpInput } from "../src/services/hand-offs.js";

const followUp = (patch: Partial<FollowUpInput> = {}): FollowUpInput => ({ title: "Do the hand-on", assignee: "Dev", why: "So it is not lost", ...patch });

describe("carryAssignmentRefusal (BOS-2927)", () => {
  it("gives null for one follow-up naming no criterion, even when a criterion failed", () => {
    expect(carryAssignmentRefusal(["Alpha check"], "1 fail", [followUp()], "review")).toBeNull();
  });

  it("refuses one criterion claimed by two follow-ups with no share text", () => {
    const refusal = carryAssignmentRefusal(["Alpha check"], "", [followUp({ title: "First", criterion: 1 }), followUp({ title: "Second", criterion: 1 })], "review");
    expect(refusal).toContain('Criterion 1 ("Alpha check") is carried by "First" and "Second". A criterion goes to one follow-up.');
    expect(refusal).toContain("give each its own share");
  });

  it("refuses one criterion claimed by two follow-ups with the same share text", () => {
    const refusal = carryAssignmentRefusal(
      ["Alpha check"],
      "",
      [followUp({ title: "First", criterion: 1, criteria: ["Show the alpha export"] }), followUp({ title: "Second", criterion: 1, criteria: ["Show  the ALPHA export"] })],
      "review",
    );
    expect(refusal).toContain('Criterion 1 is carried by "First" and "Second" with the same share text.');
    expect(refusal).toContain("Each follow-up needs its own share");
  });

  it("refuses a failed criterion that no follow-up claims", () => {
    const refusal = carryAssignmentRefusal(
      ["Alpha check", "Beta check"],
      "1 fail; 2 fail",
      [followUp({ title: "First", criterion: 1, criteria: ["Show alpha one"] }), followUp({ title: "Second", criterion: 1, criteria: ["Show alpha two"] })],
      "review",
    );
    expect(refusal).toContain('Criterion 2 ("Beta check") is failed but no follow-up carries it');
  });

  it("gives null when each failed criterion is claimed exactly once", () => {
    const followUps = [followUp({ title: "First", criterion: 1, criteria: ["Show alpha"] }), followUp({ title: "Second", criterion: 2, criteria: ["Show beta"] })];
    expect(carryAssignmentRefusal(["Alpha check", "Beta check"], "1 fail; 2 fail", followUps, "review")).toBeNull();
  });
});

describe("followUpCriteria (BOS-2927)", () => {
  it("carries the failed criteria", () => {
    expect(followUpCriteria(["Alpha check", "Beta check"], "1 fail; 2 pass", [followUp()], 0)).toEqual(["Alpha check"]);
  });

  it("replaces a shared criterion with this follow-up's own share", () => {
    const followUps = [followUp({ title: "First", criterion: 1, criteria: ["Show alpha one"] }), followUp({ title: "Second", criterion: 1, criteria: ["Show alpha two"] })];
    expect(followUpCriteria(["Alpha check", "Beta check"], "1 fail; 2 fail", followUps, 0)).toEqual(["Show alpha one"]);
    expect(followUpCriteria(["Alpha check", "Beta check"], "1 fail; 2 fail", followUps, 1)).toEqual(["Show alpha two"]);
  });

  it("returns a live-only carried criterion marked after merge", () => {
    expect(followUpCriteria(["The export works on a real host"], "1 fail", [followUp()], 0)).toEqual([{ text: "The export works on a real host", after: "merge" }]);
  });

  it("returns a live-only criterion written by the closing agent marked after merge", () => {
    expect(followUpCriteria([], "", [followUp({ criteria: ["Watch the import over 3 days live"] })], 0)).toEqual([{ text: "Watch the import over 3 days live", after: "merge" }]);
  });
});
