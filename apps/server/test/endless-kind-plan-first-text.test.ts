// BOS-2970 (row 74): direct tests for two pure helpers no test named as a word on origin/main 6bc430b.
// endlessKind tells buildWatchSweep which line an after-merge watch ends with; planFirstText is the plan-first line
// the scheduler puts in a wake, by harness. Test file only: no source change.
//
// The row was written against 6bc430b. BOS-2962 (06f637279, merged after it) changed endlessKind: every unreported
// after-merge criterion now ends as "event", except a dated duration watch ("over 3 days live"), which keeps its
// assignee's own report (null). "blind" is still the pre-RUNNER_BLIND_FROM runner-blind case. So the row's
// "plain text gives null" and "blind text on/after RUNNER_BLIND_FROM gives null" are now "event"; the cases below
// pin what the code does today, and the ticket says so.
import { describe, expect, it } from "vitest";
import { RUNNER_BLIND_FROM } from "@boss-man/shared";
import { endlessKind } from "../src/services/event-check-end.js";
import { planFirstText } from "../src/services/scheduler.js";

const BEFORE_BLIND = new Date(new Date(RUNNER_BLIND_FROM).getTime() - 60_000);
const AT_BLIND = new Date(RUNNER_BLIND_FROM);
const AFTER_BLIND = new Date(new Date(RUNNER_BLIND_FROM).getTime() + 60_000);

const EVENT = "The next real update opens the card without anyone prompting";
const BLIND = "The container logs show no restart after go-live";
const PLAIN = "The settings page shows the new toggle, and the test covers it";
const DURATION = "The count falls over the following 3 days live and does not grow back";

describe("endlessKind", () => {
  it('gives "event" for a criterion that waits on a future event', () => {
    expect(endlessKind(EVENT, BEFORE_BLIND)).toBe("event");
    expect(endlessKind(EVENT, AFTER_BLIND)).toBe("event");
  });

  it('gives "blind" for a runner-blind criterion on a ticket created before RUNNER_BLIND_FROM', () => {
    expect(endlessKind(BLIND, BEFORE_BLIND)).toBe("blind");
  });

  it('gives "event", not "blind", for the same runner-blind criterion created on or after RUNNER_BLIND_FROM', () => {
    expect(endlessKind(BLIND, AT_BLIND)).toBe("event");
    expect(endlessKind(BLIND, AFTER_BLIND)).toBe("event");
  });

  it('gives "event" for plain text with no event words (since BOS-2962)', () => {
    expect(endlessKind(PLAIN, BEFORE_BLIND)).toBe("event");
    expect(endlessKind(PLAIN, AFTER_BLIND)).toBe("event");
  });

  it("gives null for a dated duration watch, the one watch that keeps its assignee's report", () => {
    expect(endlessKind(DURATION, BEFORE_BLIND)).toBeNull();
    expect(endlessKind(DURATION, AFTER_BLIND)).toBeNull();
  });
});

describe("planFirstText (BOS-531)", () => {
  const REAL_USE = "day 1, after routine updates and restarts, a week on";

  it("names ExitPlanMode for Claude Code", () => {
    const text = planFirstText("claude");
    expect(text).toContain("present your plan with ExitPlanMode");
    expect(text).not.toContain("submit_plan");
  });

  it("names submit_plan, and not ExitPlanMode as the tool to call, for any other harness", () => {
    for (const kind of ["opencode", "codex", "", "something-else"]) {
      const text = planFirstText(kind);
      expect(text, kind).toContain("submit_plan");
      expect(text, kind).not.toContain("present your plan with ExitPlanMode");
      expect(text, kind).toContain("no plan mode or ExitPlanMode");
    }
  });

  it("tells every harness to open the plan with a \"For the owner:\" paragraph, and that it is refused without one (BOS-3339)", () => {
    for (const kind of ["claude", "opencode"]) {
      const text = planFirstText(kind);
      expect(text, kind).toContain('begins "For the owner:"');
      expect(text, kind).toContain("1 to 3 plain sentences");
      expect(text, kind).toContain("The plan is refused without it");
    }
  });

  it("tells every harness to follow with the outcome-first-design Outcome line, refused without it (BOS-3491)", () => {
    for (const kind of ["claude", "opencode"]) {
      const text = planFirstText(kind);
      expect(text, kind).toContain("outcome-first-design skill's Outcome check block");
      expect(text, kind).toContain('"Outcome: When this works, the owner …"');
      expect(text, kind).toContain("refused without that line too");
    }
  });

  it("includes the usability-gate walk-through line for every harness", () => {
    for (const kind of ["claude", "opencode"]) {
      const text = planFirstText(kind);
      expect(text, kind).toContain("Usability gate");
      expect(text, kind).toContain(REAL_USE);
    }
  });
});
