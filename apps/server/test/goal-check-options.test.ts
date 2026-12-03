// BOS-3355 (row 167): the goal-check option labels and default delay in goal-check.ts. The owner reads the three
// words on the "Did it move the goal?" card and picks one, so they are pinned here, along with the order and the
// default number of days before the follow-up is asked.
import { describe, expect, it } from "vitest";
import { DEFAULT_GOAL_CHECK_DAYS, GOAL_CHANGE, GOAL_DROP, GOAL_KEEP, GOAL_OPTIONS } from "../src/services/goal-check.js";

describe("goal-check option labels", () => {
  it("keeps the exact words the owner sees", () => {
    expect(GOAL_KEEP).toBe("Keep");
    expect(GOAL_CHANGE).toBe("Change");
    expect(GOAL_DROP).toBe("Drop");
  });

  it("lists the three answers in the order the card shows them", () => {
    expect(GOAL_OPTIONS).toEqual([GOAL_KEEP, GOAL_CHANGE, GOAL_DROP]);
    expect(new Set(GOAL_OPTIONS).size).toBe(GOAL_OPTIONS.length);
  });
});

describe("DEFAULT_GOAL_CHECK_DAYS", () => {
  it("asks again 14 days after release by default", () => {
    expect(DEFAULT_GOAL_CHECK_DAYS).toBe(14);
  });
});
