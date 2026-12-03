// BOS-3358 (row 170): the owner-answer labels in decisions.ts. These are the exact words an owner presses on
// decision cards, and answers are matched back by that text, so the wording is pinned here. Only the constants
// are covered: the rest of the service needs a database.
import { describe, expect, it } from "vitest";
import {
  APPROVE_PLAN,
  CHASE,
  KEEP_PLANNING,
  KEEP_WAITING,
  LET_CEO_DECIDE,
  MODEL_APPROVE,
  MODEL_EDIT,
  MODEL_REJECT,
  NOT_NOW,
  REASSIGN,
  SWAP_WHEN_DONE,
  TEAM_HIRE,
  TEAM_NOT_NOW,
} from "../src/services/decisions.js";

describe("decision card answer labels", () => {
  it("keeps the exact words the owner sees", () => {
    expect(CHASE).toBe("Chase");
    expect(REASSIGN).toBe("Reassign");
    expect(LET_CEO_DECIDE).toBe("Let the CEO decide");
    expect(KEEP_WAITING).toBe("Keep waiting");
    expect(APPROVE_PLAN).toBe("Approve plan");
    expect(KEEP_PLANNING).toBe("Keep planning");
    expect(NOT_NOW).toBe("Not now");
    expect(SWAP_WHEN_DONE).toBe("Swap as soon as these finish");
    expect(MODEL_APPROVE).toBe("Approve");
    expect(MODEL_EDIT).toBe("Edit");
    expect(MODEL_REJECT).toBe("Reject");
    expect(TEAM_HIRE).toBe("Hire the ticked ones");
    expect(TEAM_NOT_NOW).toBe("Not now");
  });

  it("offers each card a set of answers with no duplicate wording", () => {
    const staleBlocker = [CHASE, REASSIGN, LET_CEO_DECIDE];
    const plan = [APPROVE_PLAN, KEEP_PLANNING];
    const modelChange = [MODEL_APPROVE, MODEL_EDIT, MODEL_REJECT];
    const teamPlan = [TEAM_HIRE, TEAM_NOT_NOW];
    for (const options of [staleBlocker, plan, modelChange, teamPlan]) {
      expect(new Set(options).size).toBe(options.length);
    }
  });

  it("labels every answer with non-empty, trimmed text", () => {
    const labels = [
      CHASE,
      REASSIGN,
      LET_CEO_DECIDE,
      KEEP_WAITING,
      APPROVE_PLAN,
      KEEP_PLANNING,
      NOT_NOW,
      SWAP_WHEN_DONE,
      MODEL_APPROVE,
      MODEL_EDIT,
      MODEL_REJECT,
      TEAM_HIRE,
      TEAM_NOT_NOW,
    ];
    for (const label of labels) {
      expect(label.trim()).toBe(label);
      expect(label.length).toBeGreaterThan(0);
    }
  });
});
