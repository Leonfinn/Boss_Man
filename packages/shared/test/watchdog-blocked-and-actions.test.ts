import { describe, expect, it } from "vitest";
import { BLOCKED_DATE_MAX_DAYS, BLOCKED_DATE_MAX_MS, BLOCKED_UNTIL_REASON_MAX, WATCHDOG_ACTIONS } from "../src/watchdog.js";

// Row 196 of the BOS-3501 helper sweep: the watchdog's logged action kinds and its two "blocked"
// limits. WATCHDOG_RULES and WATCHDOG_RULE_LABEL are a different set and are covered by row 156.

// The fixed action kinds, in the order the log has always used them. Adding or removing one must be
// a deliberate change to this test as well as to the source.
const FIXED_ACTIONS = [
  "sweep_wake",
  "nudge",
  "assign",
  "rewake",
  "chase_review",
  "snooze",
  "escalate",
  "raise_decision",
  "owner_reminder",
  "auto_escalate",
  "tripped",
  "undo",
  "daily_summary",
  "urgent_alert",
  "alert_hop",
  "alert_resolved",
  "record_sweep_wake",
  "record_owner_reminder",
  "record_auto_escalate",
  "record_urgent_page",
  "record_alert_skip",
  "quota_held_alert",
  "record_quota_held_alert",
  "spare_capacity_alert",
  "record_spare_capacity_alert",
  "record_auto_step",
  "rule_card",
  "record_rule_card",
];

describe("WATCHDOG_ACTIONS", () => {
  it("pins the fixed list of logged actions, in order", () => {
    expect(WATCHDOG_ACTIONS).toEqual(FIXED_ACTIONS);
  });

  it("has no duplicates", () => {
    expect(new Set(WATCHDOG_ACTIONS).size).toBe(WATCHDOG_ACTIONS.length);
  });

  it("gives every action a plain lower-case code, not a sentence", () => {
    for (const action of WATCHDOG_ACTIONS) {
      expect(action, action).toBe(action.trim());
      expect(action, action).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(action, action).not.toContain(" ");
    }
  });
});

describe("blocked-date limits", () => {
  it("pins the 3-day window a blocked_until date may name", () => {
    expect(BLOCKED_DATE_MAX_DAYS).toBe(3);
  });

  it("keeps the millisecond form exactly the day window", () => {
    expect(BLOCKED_DATE_MAX_MS).toBe(BLOCKED_DATE_MAX_DAYS * 24 * 3_600_000);
    expect(BLOCKED_DATE_MAX_MS).toBe(259_200_000);
  });

  it("keeps the blocked-until reason to one line of 240 characters", () => {
    expect(BLOCKED_UNTIL_REASON_MAX).toBe(240);
  });
});
