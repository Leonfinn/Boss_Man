import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BLOCKED_DATE_MAX_DAYS, BLOCKED_UNTIL_MAX_DAYS } from "../src/watchdog.js";
import { CARRY_ON_MINUTES, HOW_TO_RUN_CHECK, HOW_TO_WAIT, QUICK_CHECK_MEDIAN_MINUTES, QUICK_CHECK_SLOW_MINUTES, QUICK_CHECK_TIME_TEXT, WHEN_TO_RECORD_FAILURE } from "../src/agent-howto.js";
import { STARTER_RULES_ALL, STARTER_RULES_CODE } from "../src/starter-rules.js";
import { CEO_TEMPLATE } from "../src/agent-templates.js";

// BOS-3713: "how to wait" and "how to run your check" are written once; the starter rules, the tools and the repo's hand-in
// file (CLAUDE.md) reuse them word for word.
const handIn = readFileSync(fileURLToPath(new URL("../../../CLAUDE.md", import.meta.url)), "utf8");

describe("how to wait", () => {
  it("states the Blocked date limit and the Backlog limit from the constants, not from memory", () => {
    expect(HOW_TO_WAIT).toContain(`at most ${BLOCKED_DATE_MAX_DAYS} days ahead`);
    expect(HOW_TO_WAIT).toContain(`up to ${BLOCKED_UNTIL_MAX_DAYS} days`);
    expect(HOW_TO_WAIT).toContain(`${CARRY_ON_MINUTES} minutes after a run that made progress`);
  });

  it("keeps finished work in review and unfinished waiting out of In progress, so no two texts disagree", () => {
    expect(HOW_TO_WAIT).toContain("Started work that only waits is Blocked, never In progress.");
    expect(HOW_TO_WAIT).toContain("Finished work goes to review and stays there");
  });

  // BOS-3890: the owner's rule (waiting work belongs in Backlog; the Blocked column holds only real short waits).
  it("sends work nobody has started to Backlog with its link, and only started work to Blocked", () => {
    expect(HOW_TO_WAIT).toContain("Work nobody has started stays in Backlog with the link");
    expect(HOW_TO_WAIT).toContain("work you already started that now waits moves to Blocked with the link");
    // The old line told every agent to move any ticket waiting on another ticket to Blocked.
    expect(HOW_TO_WAIT).not.toContain("then move yours to Blocked");
  });

  it("no starter rule or CEO line still tells agents to park a queue of unstarted tickets in Blocked", () => {
    const all = [...STARTER_RULES_ALL, ...STARTER_RULES_CODE, CEO_TEMPLATE.instructions].join("\n");
    expect(all).not.toMatch(/the rest are Blocked with a waits-on link/);
    expect(CEO_TEMPLATE.instructions).toContain("the rest wait in Backlog with a waits-on link");
  });

  it("is a starter rule for every company, once", () => {
    expect(STARTER_RULES_ALL.filter((r) => r.includes(HOW_TO_WAIT))).toHaveLength(1);
  });
});

describe("how to run your check", () => {
  it("is a starter rule for code companies, once", () => {
    expect(STARTER_RULES_CODE.filter((r) => r.includes(HOW_TO_RUN_CHECK))).toHaveLength(1);
  });

  it("names exactly one way to run it before review: the move to review, with request_check for the middle of the work", () => {
    expect(HOW_TO_RUN_CHECK).toContain("move the ticket to review: Boss Man queues the quick check itself");
    expect(HOW_TO_RUN_CHECK).toContain("Do not also request a check");
    expect(HOW_TO_RUN_CHECK).toContain("run the script yourself only if request_check is missing or the request fails");
  });

  it("is quoted word for word in the repo's hand-in file, which gives the measured time and not '2 to 5 minutes'", () => {
    expect(handIn).toContain(`> ${HOW_TO_RUN_CHECK}`);
    expect(handIn).toContain(QUICK_CHECK_TIME_TEXT);
    expect(handIn).not.toMatch(/2 to 5 minutes|2-5 minute/);
  });

  it("gives the measured median and the 1-in-10 time, rounded", () => {
    expect(QUICK_CHECK_MEDIAN_MINUTES).toBe(11.3);
    expect(QUICK_CHECK_SLOW_MINUTES).toBe(22.8);
    expect(QUICK_CHECK_TIME_TEXT).toContain("about 11 minutes (1 in 10 take 23 or more)");
  });
});

describe("recording a check failure's cause (BOS-4708)", () => {
  it("tells agents when to use record_failure: a proven cause that is not the ticket's own change", () => {
    expect(WHEN_TO_RECORD_FAILURE).toMatch(/proven cause that is not the ticket's own change/);
    expect(WHEN_TO_RECORD_FAILURE).toMatch(/a flaky test or a machine fault/);
    expect(WHEN_TO_RECORD_FAILURE).toContain("tickets record_failure");
  });

  it("is one sentence carried the same way in the shared how-to, the code starter rules and CLAUDE.md", () => {
    expect(HOW_TO_RUN_CHECK).toContain(WHEN_TO_RECORD_FAILURE);
    expect(STARTER_RULES_CODE.filter((r) => r.includes(WHEN_TO_RECORD_FAILURE))).toHaveLength(1);
    expect(handIn).toContain(WHEN_TO_RECORD_FAILURE);
    expect(handIn).toContain(`> ${HOW_TO_RUN_CHECK}`);
  });
});
