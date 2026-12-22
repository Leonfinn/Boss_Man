import { describe, expect, it } from "vitest";
import {
  OUTCOME_BLOCK_FIRST_LINES,
  OUTCOME_SKILL,
  OWNER_SUMMARY_MAX_CHARS,
  SINGLE_DESIGN_LABEL,
  outcomeLineOf,
  outcomeReportWarning,
  ownerSummaryOf,
  planDesignCheck,
  planSummaryCheck,
} from "../src/plan-summary.js";

const TITLE = "Stuck-work ledger: job heartbeats and a watcher";
const GOOD = "Stuck jobs are noticed within a minute and the person who can fix them is woken. You will see one plain card per stuck job instead of finding it hours later.";

const problem = (plan: string | null | undefined, title: string | null = TITLE) => {
  const r = ownerSummaryOf(plan, title);
  return r.ok ? null : r.problem;
};

describe("ownerSummaryOf (BOS-3339)", () => {
  it("reads a leading paragraph after the label", () => {
    expect(ownerSummaryOf(`For the owner: ${GOOD}\n\n1. Add a column.`, TITLE)).toEqual({ ok: true, summary: GOOD });
  });

  it("reads the usual markdown shapes: bold label, heading, summary on the next lines, a bullet", () => {
    for (const plan of [`**For the owner:** ${GOOD}\n\nSteps`, `## For the owner\n\n${GOOD}\n\n## Steps`, `**For the owner**: ${GOOD}`, `For the owner:\n- ${GOOD}\n\nSteps`, `Plan\n\nfor the owner: ${GOOD}`]) {
      expect(ownerSummaryOf(plan, TITLE), plan).toEqual({ ok: true, summary: GOOD });
    }
  });

  it("stops at a blank line or the next heading, so the steps are not part of the summary", () => {
    const r = ownerSummaryOf(`For the owner: ${GOOD}\n## Steps\n1. Add a column.`, TITLE);
    expect(r).toEqual({ ok: true, summary: GOOD });
  });

  it("refuses a plan with no summary, an empty one and one too short to say anything", () => {
    expect(problem("1. Add a column.\n2. Add a watcher.")).toMatch(/no "For the owner:" paragraph/);
    expect(problem(null)).toMatch(/no "For the owner:" paragraph/);
    expect(problem("For the owner:\n\n1. Add a column.")).toMatch(/is empty/);
    expect(problem("For the owner: It helps.\n\n1. Add a column.")).toMatch(/too short/);
    // "For the owner's plan" is a sentence, not the label.
    expect(problem(`For the owner's plan we do this thing. ${GOOD}`)).toMatch(/no "For the owner:" paragraph/);
  });

  it("refuses more than 3 sentences, and more than the character limit", () => {
    const four = "The watcher runs every minute. It reads each job. It raises a card when one is stuck. It closes the card when the job moves.";
    expect(problem(`For the owner: ${four}`)).toMatch(/too long \(4 sentences/);
    const long = `For the owner: ${"A stuck job is found within a minute and the right person is woken, ".repeat(8)}done.`;
    expect(long.length).toBeGreaterThan(OWNER_SUMMARY_MAX_CHARS);
    expect(problem(long)).toMatch(/too long/);
    // Three sentences exactly is fine, and "e.g." inside one sentence is not a split.
    expect(problem("For the owner: The watcher runs every minute. It raises a card when one is stuck, e.g. a check that never ends. You answer the card.")).toBeNull();
  });

  it("refuses a summary that is only the ticket's title", () => {
    expect(problem(`For the owner: ${TITLE}`)).toMatch(/only repeats the ticket's title/);
    expect(problem(`For the owner: ${TITLE.toUpperCase()}.`)).toMatch(/only repeats the ticket's title/);
    expect(problem(`For the owner: This is the ${TITLE}.`)).toMatch(/only repeats the ticket's title/);
    // The title's words inside a real explanation are fine.
    expect(problem(`For the owner: ${GOOD} This is the job heartbeats part of the stuck-work ledger.`)).toBeNull();
    // No title (a plan with no ticket) skips this one check only.
    expect(problem(`For the owner: ${GOOD}`, null)).toBeNull();
  });

  it("refuses engineer wording: code spans, paths, file names, snake_case and camelCase", () => {
    for (const word of ["`ledger`", "apps/server/src", "decisions.ts", "check_jobs", "raiseFault", "docs/10-migrations.md"]) {
      expect(problem(`For the owner: A watcher reads ${word} every minute and tells the right person when a job is stuck.`), word).toMatch(/engineer wording/);
    }
    // Plain slashes and capitalised product names are plain words.
    expect(problem("For the owner: Boss Man tells you and/or the CEO on GitHub when a job is stuck, within a minute of it stopping.")).toBeNull();
  });

  it("goes through the owner's settled wording rulings", () => {
    // A shape from the register of rulings (settled-facts.ts, "runner-update-answer"): the check is the shared one, not a copy of it.
    const r = ownerSummaryOf("For the owner: The new stuck-job watcher is live after the update, and the runners might need updating once it is.", TITLE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toMatch(/wording the owner has ruled out/);
  });
});

describe("outcomeLineOf (BOS-3491)", () => {
  it("reads the line in its usual shapes, and tells an empty line from a missing one", () => {
    for (const line of ["Outcome: When this works, the owner X.", "**Outcome:** When this works, the owner X.", "**Outcome**: When this works, the owner X.", "- Outcome: When this works, the owner X.", "### Outcome: When this works, the owner X.", "  outcome : When this works, the owner X."]) {
      expect(outcomeLineOf(`For the owner: ${GOOD}\n\n## Outcome check\n${line}`), line).toBe("When this works, the owner X.");
    }
    expect(outcomeLineOf("Outcome:")).toBe("");
    expect(outcomeLineOf("**Outcome:**  ")).toBe("");
  });

  it("does not take the block's heading, a plural, or the word inside a sentence for the line", () => {
    for (const plan of ["## Outcome check\nWhen this works, the owner X.", "Outcomes: many", "Outcome-first design: done", "The outcome: better", "1. Outcome: in a step", null]) {
      expect(outcomeLineOf(plan), String(plan)).toBeNull();
    }
  });
});

describe("planSummaryCheck (both plan doors)", () => {
  const OUTCOME = "Outcome: When this works, the owner hears of a stuck job within a minute.";
  const DESIGNS = "Design A (chosen): heartbeat watcher checks every minute.\nDesign B (rejected): manual check by the owner.";
  it("gives the summary to store on a good plan", () => {
    expect(planSummaryCheck(`For the owner: ${GOOD}\n\n${OUTCOME}\n\n${DESIGNS}`, TITLE, "call submit_plan again")).toEqual({
      ok: true,
      summary: GOOD,
      outcome: "When this works, the owner hears of a stuck job within a minute.",
      outcomeWarning: null,
    });
  });

  it("takes the short form for a change the owner does not see (BOS-3491)", () => {
    expect(planSummaryCheck(`For the owner: ${GOOD}\n\nOutcome: no visible change\n\n1. Rename it.`, TITLE, "again")).toEqual({
      ok: true,
      summary: GOOD,
      outcome: "no visible change",
      outcomeWarning: null,
    });
  });

  it("ends the summary at an Outcome line with no blank line before it, so the card's words stay the summary", () => {
    expect(planSummaryCheck(`For the owner: ${GOOD}\n${OUTCOME}\n\n${DESIGNS}`, TITLE, "again")).toEqual({
      ok: true,
      summary: GOOD,
      outcome: "When this works, the owner hears of a stuck job within a minute.",
      outcomeWarning: null,
    });
  });

  it("refuses a good summary with no Outcome line, or an empty one, naming the skill and the block's first two lines (BOS-3491)", () => {
    const r = planSummaryCheck(`For the owner: ${GOOD}\n\n1. Add a column.`, TITLE, "call submit_plan again");
    expect(r).toMatchObject({ ok: false, missing: "outcome" });
    if (r.ok) return;
    expect(r.refusal).toContain('no line starting "Outcome:"');
    expect(r.refusal).toContain(`the ${OUTCOME_SKILL} skill`);
    expect(r.refusal).toContain(OUTCOME_BLOCK_FIRST_LINES.join("\n"));
    expect(OUTCOME_BLOCK_FIRST_LINES).toEqual(["## Outcome check", "Outcome: When this works, the owner …"]);
    expect(r.refusal).toContain("call submit_plan again");
    const empty = planSummaryCheck(`For the owner: ${GOOD}\n\nOutcome:\n\n1. Add a column.`, TITLE, "again");
    expect(empty).toMatchObject({ ok: false, missing: "outcome", refusal: expect.stringContaining('the "Outcome:" line is empty') });
  });

  it("refuses a plan that compares fewer than two designs and states the way through for watch tickets and one-line fixes (BOS-4428)", () => {
    const r = planSummaryCheck(`For the owner: ${GOOD}\n\n${OUTCOME}\n\n1. Add a column.`, TITLE, "call submit_plan again");
    expect(r).toMatchObject({ ok: false, missing: "designs" });
    if (r.ok) return;
    expect(r.refusal).toContain("compares fewer than two designs");
    expect(r.refusal).toContain(`${SINGLE_DESIGN_LABEL} watch ticket`);
    expect(r.refusal).toContain(`${SINGLE_DESIGN_LABEL} one-line fix`);
    expect(r.refusal).toContain("call submit_plan again");

    expect(planSummaryCheck(`For the owner: ${GOOD}\n\n${OUTCOME}\nSingle design: one-line fix\n\n1. Fix line 87.`, TITLE, "again")).toMatchObject({ ok: true });
    expect(planSummaryCheck(`For the owner: ${GOOD}\n\n${OUTCOME}\nSingle design: watch ticket\n\n1. Watch release.`, TITLE, "again")).toMatchObject({ ok: true });
    expect(planSummaryCheck(`For the owner: ${GOOD}\n\n${OUTCOME}\n\n1. Watch release.`, TITLE, "again", { isWatch: true })).toMatchObject({ ok: true });
  });

  it("asks for the summary first when both are missing", () => {
    expect(planSummaryCheck("1. Add a column.", TITLE, "again")).toMatchObject({ ok: false, missing: "summary" });
  });

  it("gives a refusal that names the problem, the format and how to present again", () => {
    const r = planSummaryCheck("1. Add a column.", TITLE, "present the plan again with ExitPlanMode");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refusal).toContain('begins "For the owner:"');
    expect(r.refusal).toContain("1 to 3 plain sentences");
    expect(r.refusal).toContain("present the plan again with ExitPlanMode");
    expect(r.refusal).toContain("no \"For the owner:\" paragraph");
  });
});

describe("BOS-4428: BOS-3492 real-plan regression suite", () => {
  it("catches both report-only outcome sentences from BOS-3920 and BOS-3777", () => {
    const bos3920Outcome =
      'When this works, the owner sees, on the Agents page and in one CEO card per affected agent, "this model is paid from X, which can\'t run it: pick Y", and spend is no longer charged to the wrong account at $0. The owner\'s own routine does not change: they still pick a model and a Paid-from on the Agents page, and the page refuses or corrects a pairing that can\'t run.';
    const bos3777Outcome =
      'When this works, the owner opens Settings → Server and runner after Claude agents start failing, sees "Claude Code isn\'t installed on this runner" with the reason in a few words and the one button to press ("Reconnect runner"), presses it, and the line is gone once the install worked, with no log reading and no commands.';

    const w3920 = outcomeReportWarning(bos3920Outcome);
    const w3777 = outcomeReportWarning(bos3777Outcome);
    expect(w3920).toMatch(/card/i);
    expect(w3777).toMatch(/failure message|button/i);
  });

  it("does not falsely flag clean outcomes, negated reports, or automatic-recovery fallbacks", () => {
    const clean = [
      // BOS-3766
      'When this works, the owner sees a plain "Similar work cost about $X to $Y" line on plan approval cards once at least three same-size tickets have finished in the last 30 days, and never sees a made-up or zero figure when there isn\'t enough history.',
      // BOS-4025
      "When this works, the owner can have the Boss Man server crash, freeze, or get stuck in standby while they are away, and the host either brings Boss Man back as leader automatically or sends one urgent alert to their phone within 6 minutes — never leaving Boss Man silently down for 12 hours.",
      // BOS-4031
      "When this works, the owner can let the database stall or time out for minutes and the Boss Man server is still up afterwards, with no restart and nothing for them to do. Background jobs pick up where they left off once the database answers.",
      // BOS-4040
      "When this works, the owner running Boss Man from ready-made images gets automatic crash and freeze recovery within minutes, or receives one urgent phone alert within about six minutes (followed by one back-up notice when service returns) instead of an unnoticed outage, and can see plainly in Settings whether the outside heartbeat covering a stuck container engine or dead machine is set.",
      // BOS-4141
      "When this works, the owner stops receiving false-alarm failure emails from GitHub when outside registries, GitHub's own release service, or the signing service have a brief blip during automatic image builds or releases.",
      // BOS-4186
      'When this works, the owner runs the pasted install command as an ordinary user on a plain Linux machine and sees only the install\'s own messages, with no "Permission denied" line, and the install finishes as before.',
      // BOS-3815
      "When this works, the owner sees pages load at their normal speed during a burst of wakes, and every wake starts, waits or is dropped exactly as it does today.",
      // Refactor short form
      "no visible change",
    ];
    for (const o of clean) {
      expect(outcomeReportWarning(o), o).toBeNull();
    }
  });

  it("catches the 6 line-only real designs from BOS-3492 and lets BOS-4186 and BOS-4187 pass", () => {
    const sixCaught: Array<[string, string]> = [
      [
        "BOS-3766",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the owner sees a plain "Similar work cost about $X to $Y" line on plan approval cards.\n\nPlan (smallest version; no new database column):\n1. New helper plan-cost-range.\n2. Wire it in decisions.\n3. Checks: The card adds a fixed one-line phrase.`,
      ],
      [
        "BOS-3920",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the owner sees, on the Agents page and in one CEO card per affected agent, "this model is paid from X, which can't run it: pick Y".\n\n**Files I expect to touch:**\n- funding.ts\n- agents.ts`,
      ],
      [
        "BOS-4025",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the host brings Boss Man back automatically or sends one urgent alert.\n\n## Agreed design (with Morph on BOS-4033)\nOption (b) from [[engineering/rca/bos-4033]] (implementing DR-020 Part H).\n\n## Steps and files\n1. scripts/host-deployer.sh`,
      ],
      [
        "BOS-4031",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the Boss Man server stays up when the database stalls.\n\n## Cause (proven)\nThe embed loop rejects.\n\n## Steps and files\n1. Shared wrapper.\n2. Guard: each file adds a one-line reason.`,
      ],
      [
        "BOS-4040",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the owner gets automatic crash recovery on an images install.\n\n### 1. Design — copying BOS-4025's rules into the updater\n- **Probe:** Every 60 seconds.\n- **Bounded recovery sequence:**\n  1. Start proxy.\n  2. Start server.\n### 2. Files to add or change\n1. config.ts`,
      ],
      [
        "BOS-4141",
        `For the owner: ${GOOD}\n\nOutcome: When this works, the owner stops receiving false-alarm failure emails from GitHub.\n\n## Full audit of outside-service steps\n| Helper | Used in | Current gap | Planned fix |\n|---|---|---|---|\n| docker-login.sh | publish.yml | retries all | classify |\n| pull-buildkit.sh | publish.yml | misses 429 | classify |\n\n## Implementation steps\n1. Add retry-external.sh`,
      ],
    ];

    for (const [ref, plan] of sixCaught) {
      expect(planDesignCheck(plan), ref).toEqual({ ok: false });
      expect(planSummaryCheck(plan, TITLE, "call submit_plan again"), ref).toMatchObject({ ok: false, missing: "designs" });
    }

    const bos4186 = `For the owner: ${GOOD}\n\nOutcome: When this works, the owner runs the pasted install command and sees no "Permission denied" line.\n\n## Context\nscripts/install-images.sh line 87.\n\n## Change (one line, one test line)\n1. Group the redirect.`;
    const bos4187 = `For the owner: ${GOOD}\n\nOutcome: When this works, the owner pastes the website's install command and sees no "Permission denied" line.\n\n## Context\nThis ticket is criterion 2 of BOS-4186. It is a watch ticket, so no repo change is planned.\n\n## Steps\n1. Wait for release.`;

    expect(planDesignCheck(bos4186)).toEqual({ ok: true, via: "one_line" });
    expect(planSummaryCheck(bos4186, TITLE, "again")).toMatchObject({ ok: true, outcomeWarning: null });
    expect(planDesignCheck(bos4187)).toEqual({ ok: true, via: "watch" });
    expect(planSummaryCheck(bos4187, TITLE, "again")).toMatchObject({ ok: true, outcomeWarning: null });
  });

  it("accepts plans that compare at least two designs (table, labelled, or comparison heading)", () => {
    const tablePlan = `For the owner: ${GOOD}\n\n## Outcome check\nOutcome: When this works, the owner hears about a stuck run.\n\n| Design | Removes the cause | Verdict |\n|---|---|---|\n| A: server sweep reads stored tool calls | yes | pass |\n| B: runner counts calls in-process | yes | fail |`;
    const labelledPlan = `For the owner: ${GOOD}\n\nOutcome: When this works, the owner sees pages load fast.\n- Design A (chosen): merge queued passes.\n- Design B (rejected): debounce with a timer.`;
    const headingPlan = `For the owner: ${GOOD}\n\nOutcome: When this works, the owner sees Claude Code recover.\n\n## Design (two candidates tested against the outcome)\n1. Server derives absent from hello. Rejected: cannot say why.\n2. (Chosen) Launcher remembers failure and retries.`;

    for (const p of [tablePlan, labelledPlan, headingPlan]) {
      expect(planDesignCheck(p), p).toEqual({ ok: true, via: "compared" });
      expect(planSummaryCheck(p, TITLE, "again"), p).toMatchObject({ ok: true });
    }
  });
});
