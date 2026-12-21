// BOS-3561 (row 212 of the untested-helpers page): pin FIXED_STEP, the watchdog rules whose first step the
// sweep takes itself instead of waking someone to choose. A silent change would either skip a hand-off or take
// a step on a rule that needs a decision. The map is plain fixed data; the sweep and the backtest both read it.
import { describe, expect, it } from "vitest";
import { WATCHDOG_RULES } from "@boss-man/shared";
import { FIXED_STEP } from "../src/services/watchdog-rules.js";

const CHOICE_RULES = ["unassigned", "run_ended_unmoved", "review_loop", "owner_decision_waiting"] as const;

describe("FIXED_STEP", () => {
  it("takes exactly these steps for these rules", () => {
    expect(FIXED_STEP).toEqual({
      run_crashed: "wake",
      idle_agent: "wake",
      unstarted: "wake",
      stale_in_progress: "nudge",
      stale_blocked: "nudge",
      blocked_until_passed: "nudge",
      wait_already_ended: "wake",
      stale_review: "chase_review",
      check_line_backed_up: "tell_ceo",
    });
  });

  it("only names rules the watchdog actually has", () => {
    for (const rule of Object.keys(FIXED_STEP)) {
      expect(WATCHDOG_RULES).toContain(rule);
    }
  });

  it("never takes a step for a rule that needs a choice", () => {
    for (const rule of CHOICE_RULES) {
      expect(FIXED_STEP).not.toHaveProperty(rule);
    }
  });

  it("covers every rule: each is either a fixed step or one of the four that need a choice", () => {
    expect([...Object.keys(FIXED_STEP), ...CHOICE_RULES].sort()).toEqual([...WATCHDOG_RULES].sort());
  });

  it("uses only the four fixed-step actions", () => {
    for (const step of Object.values(FIXED_STEP)) {
      expect(["wake", "nudge", "chase_review", "tell_ceo"]).toContain(step);
    }
  });
});
