// BOS-3354 (row 166): the stalled-review option labels and the owner-only answer types in card-check.ts. The owner
// reads these words on a card, and the answer-side rules use them to decide who may settle one, so they are pinned
// here. CHECK_AGAIN / CHECK_SEND_BACK / CHECK_SKIP are covered elsewhere.
import { describe, expect, it } from "vitest";
import {
  ceoAnswerRefusal,
  OWNER_ONLY_ANSWER_TYPES,
  REASSIGN_REVIEW,
  REVIEW_STALL_ACTIONS,
  SEND_BACK_FOR_MERGE,
  TAKE_REVIEW,
  WAIT_ANOTHER_HOUR,
} from "../src/services/card-check.js";

describe("stalled-review option labels", () => {
  it("keeps the exact words the owner sees", () => {
    expect(TAKE_REVIEW).toBe("Take the review myself");
    expect(REASSIGN_REVIEW).toBe("Give it to another reviewer");
    expect(SEND_BACK_FOR_MERGE).toBe("Send it back to the author");
    expect(WAIT_ANOTHER_HOUR).toBe("Leave it another hour");
  });

  it("lists exactly the four actions, in the order the card shows them", () => {
    expect(REVIEW_STALL_ACTIONS).toEqual([TAKE_REVIEW, REASSIGN_REVIEW, SEND_BACK_FOR_MERGE, WAIT_ANOTHER_HOUR]);
    expect(new Set(REVIEW_STALL_ACTIONS).size).toBe(REVIEW_STALL_ACTIONS.length);
  });

  it("lets the CEO answer a stalled review only with one of them", () => {
    const card = { kind: "alert", tier: "ceo", options: REVIEW_STALL_ACTIONS, context: { type: "review_stall", ticketId: "t", reviewId: "r", reviewerAgentId: "a", kind: "code" } };
    for (const answer of REVIEW_STALL_ACTIONS) expect(ceoAnswerRefusal(card, answer)).toBeNull();
    expect(ceoAnswerRefusal(card, "Got it")).toMatch(/On a stalled review, choose one of: Take the review myself/);
  });
});

describe("OWNER_ONLY_ANSWER_TYPES", () => {
  const EXPECTED = [
    "budget_limit",
    "deploy",
    "deploy_wait",
    "engagement",
    "engagement_step",
    "feature_portal_hold",
    "fence_default",
    "fence_unavailable",
    "goal_check",
    "guard_unavailable",
    "hire",
    "instruction_review",
    "instructions",
    "maintenance",
    "model_change",
    "owner_setup",
    "owner_todo",
    "project_cap",
    "rename",
    "report_ready",
    "risk_review",
    "rule_proposal",
    "run_time_limit",
    "self_deploy",
    "skill_removal",
    "standing_rules",
    "team_plan",
    "ticket_cap",
  ];

  it("names exactly the card types only the owner may answer", () => {
    expect([...OWNER_ONLY_ANSWER_TYPES].sort()).toEqual(EXPECTED);
  });

  it("refuses the CEO on every one of them, even at the CEO's tier", () => {
    for (const type of OWNER_ONLY_ANSWER_TYPES) {
      expect(ceoAnswerRefusal({ kind: "question", tier: "ceo", options: ["Got it"], context: { type } })).toMatch(/^Only the owner can answer this kind of decision\./);
    }
  });

  it("leaves the types the CEO may settle off the owner-only list", () => {
    for (const type of ["question", "check_stuck", "review_stall"]) expect(OWNER_ONLY_ANSWER_TYPES.has(type)).toBe(false);
    expect(ceoAnswerRefusal({ kind: "question", tier: "ceo", options: ["Yes", "No"], context: { type: "question" } })).toBeNull();
  });
});
