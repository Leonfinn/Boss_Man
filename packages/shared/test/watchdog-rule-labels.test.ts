import { describe, expect, it } from "vitest";
import { WATCHDOG_RULE_LABEL, WATCHDOG_RULES } from "../src/watchdog.js";

// Row 156 of the BOS-3309 helper sweep: the rule table the Settings page, the activity view and the
// daily summary read. WATCHDOG_ACTION_LABEL is a different map and is not covered here.

// The fixed rule list, in the order the app has always used it. Adding or removing a rule must be a
// deliberate change to this test as well as to the source.
const FIXED_RULES = [
  "unassigned",
  "run_crashed",
  "run_ended_unmoved",
  "idle_agent",
  "unstarted",
  "stale_in_progress",
  "stale_review",
  "stale_blocked",
  "blocked_until_passed",
  "wait_already_ended",
  "review_loop",
  "check_line_backed_up",
  "owner_decision_waiting",
];

describe("WATCHDOG_RULES", () => {
  it("pins the fixed list of rules, in order", () => {
    expect(WATCHDOG_RULES).toEqual(FIXED_RULES);
  });
});

describe("WATCHDOG_RULE_LABEL", () => {
  it("has exactly one label for every rule, with no unknown or missing keys", () => {
    expect(Object.keys(WATCHDOG_RULE_LABEL).sort()).toEqual([...FIXED_RULES].sort());
  });

  it("gives every rule a plain-English label", () => {
    for (const rule of WATCHDOG_RULES) {
      const label = WATCHDOG_RULE_LABEL[rule];
      expect(typeof label, rule).toBe("string");
      // A sentence fragment, not the rule key or a placeholder.
      expect(label.trim(), rule).toBe(label);
      expect(label.length, rule).toBeGreaterThan(8);
      expect(label, rule).not.toBe(rule);
      expect(label, rule).not.toMatch(/_/);
      expect(label, rule).not.toMatch(/\b(TODO|FIXME|lorem)\b/i);
      // Reads as words: at least one letter and one space, not a bare code token.
      expect(label, rule).toMatch(/[a-z]/i);
      expect(label, rule).toMatch(/ /);
    }
  });

  it("keeps the labels distinct, so two rules never read the same", () => {
    const labels = WATCHDOG_RULES.map((rule) => WATCHDOG_RULE_LABEL[rule]);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
