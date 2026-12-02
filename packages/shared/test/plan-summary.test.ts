import { describe, expect, it } from "vitest";
import { OWNER_SUMMARY_MAX_CHARS, ownerSummaryOf, planSummaryCheck } from "../src/plan-summary.js";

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

describe("planSummaryCheck (both plan doors)", () => {
  it("gives the summary to store on a good plan", () => {
    expect(planSummaryCheck(`For the owner: ${GOOD}`, TITLE, "call submit_plan again")).toEqual({ ok: true, summary: GOOD });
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
