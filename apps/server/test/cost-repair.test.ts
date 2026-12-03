// BOS-3206: the past cost rows a reopened session inflated are re-priced, the original figure is kept in a spare
// column, a second run changes nothing, and the step-0 data checks find duplicate rows and rows with no run.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, fundingSources, fundingWindowSummaries, projects, quotaSamples, runnerEvents, runners, runs, settings, tickets } from "../src/db/schema.js";
import { approveHeldCostRepair, COST_REPAIR_APPROVED, COST_REPAIR_DONE, COST_REPAIR_FIGURES, COST_REPAIR_HELD, costRowAudit, refundQuotaHolds, repairReadout, repriceResumedSessions, RESUME_FIX_CUTOFF, runCostRepairOnce, splitRunMicros, trueSessionCosts } from "../src/services/cost-repair.js";

let ctx: Awaited<ReturnType<typeof openPglite>> | undefined;
beforeEach(async () => {
  ctx = await openPglite();
});
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});
const db = () => ctx!.db;

/** A run of sonnet ($3 in, $15 out per million) with 1M input and 100k output: $4.50 at list price. */
const TOKENS = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 };
const LIST = 4_500_000;

async function setup() {
  const [company] = await db().insert(companies).values({ name: "Spend Co" }).returning();
  const [project] = await db().insert(projects).values({ companyId: company!.id, name: "Development" }).returning();
  const [ticket] = await db().insert(tickets).values({ companyId: company!.id, projectId: project!.id, title: "Work" }).returning();
  const [sub] = await db().insert(fundingSources).values({ name: "Plan", kind: "subscription", provider: "synthetic" }).returning();
  const [runner] = await db().insert(runners).values({ companyId: company!.id, tokenHash: "x" }).returning();
  const run = async (opts: { sessionId?: string; startedAt: string; model?: string; tokens?: typeof TOKENS | Record<string, number> }) =>
    (
      await db()
        .insert(runs)
        .values({ companyId: company!.id, ticketId: ticket!.id, acpSessionId: opts.sessionId ?? null, model: opts.model ?? "claude-sonnet-4-5-20250929", startedAt: new Date(opts.startedAt), ...TOKENS, ...(opts.tokens ?? {}) })
        .returning()
    )[0]!.id;
  const cost = (runId: string | null, costMicros: number, occurredAt: string) =>
    db().insert(costEvents).values({ runId, fundingSourceId: sub!.id, companyId: company!.id, projectId: project!.id, costMicros, occurredAt: new Date(occurredAt) });
  return { company: company!, project: project!, ticket: ticket!, sub: sub!, runner: runner!, run, cost };
}

const rowsOf = async (runId: string) =>
  (await db().select({ micros: costEvents.costMicros, recorded: costEvents.costMicrosRecorded }).from(costEvents).where(eq(costEvents.runId, runId))).sort((a, b) => a.micros - b.micros);

describe("repriceResumedSessions (BOS-3206)", () => {
  it("brings a resumed CEO session's cumulative figures down, keeping the originals and the token-priced sum", async () => {
    const s = await setup();
    // One session, three runs. Before the fix each run recorded the session's whole running total as its own, with the
    // 7x inflation on top: 31.5, 63 and 94.5. Run 3 (the session's last) holds the real total, 94.5/7 = 13.5.
    const runs = await Promise.all([
      s.run({ sessionId: "ceo-1", startedAt: "2026-11-03T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-11-04T10:00:00Z", tokens: { inputTokens: 2_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-11-05T10:00:00Z", tokens: { inputTokens: 3_000_000, outputTokens: 0 } }),
    ]);
    const recorded = [LIST * 7 * 1, LIST * 7 * 2, LIST * 7 * 3];
    for (const [i, id] of runs.entries()) await s.cost(id, recorded[i]!, `2026-11-0${3 + i}T10:00:00Z`);
    expect(recorded.reduce((a, b) => a + b, 0)).toBe(LIST * 7 * 6);

    const dry = await repriceResumedSessions(db(), { dryRun: true });
    // Runs 2 and 3 are re-priced to their own tokens at list price ($3 and $6); run 1 started the session and keeps its
    // figure. The month names how many rows the repair would change (the dry-run log line reads "over N rows").
    expect(dry.runsChanged).toBe(2);
    expect(dry.rowsChanged).toBe(2);
    expect((await db().select({ micros: costEvents.costMicros }).from(costEvents)).reduce((n, r) => n + r.micros, 0)).toBe(LIST * 7 * 6);
    const nov = dry.months.find((m) => m.month === "2026-11")!;
    expect(nov.recordedMicros).toBe(LIST * 7 * 6);
    // The month's corrected total: run 1 as it stands (31.5) plus 6 and 9 for the two resumed runs (2M and 3M tokens).
    expect(nov.correctedMicros).toBe(LIST * 7 + 2_000_000 * 3 + 3_000_000 * 3);
    // The dry run's token-priced figure is what applying it shows: run 1's own figure plus the two corrected runs,
    // never the replayed history priced again (which would overstate the month).
    expect(nov.tokenPricedMicros).toBe(LIST * 7 + 2_000_000 * 3 + 3_000_000 * 3);
    // Only the two resumed rows are counted, not every row of the month.
    expect(nov.rows).toBe(2);

    await repriceResumedSessions(db(), {});
    const done = await Promise.all(runs.map((id) => rowsOf(id)));
    // Run 1 is untouched (it started the session); run 2 now holds 6 (2M tokens at $3), not 63; run 3 holds 9.
    expect(done[0]).toEqual([{ micros: recorded[0]!, recorded: null }]);
    expect(done[1]).toEqual([{ micros: 2_000_000 * 3, recorded: recorded[1]! }]);
    expect(done[2]).toEqual([{ micros: 3_000_000 * 3, recorded: recorded[2]! }]);

    // A second run of the correction changes nothing at all.
    const again = await repriceResumedSessions(db(), {});
    expect(again).toMatchObject({ runsChanged: 0, rowsChanged: 0 });
    expect(await rowsOf(runs[1]!)).toEqual([{ micros: 2_000_000 * 3, recorded: recorded[1]! }]);
  });

  it("leaves a session that never resumed anything exactly as it was", async () => {
    const s = await setup();
    // One run: what its own counter said (0.79x list price for this model) is kept, not replaced by the list figure.
    const one = await s.run({ sessionId: "solo", startedAt: "2026-11-05T10:00:00Z" });
    await s.cost(one, 3_570_000, "2026-11-05T10:00:00Z");
    expect(await repriceResumedSessions(db(), {})).toMatchObject({ runsChanged: 0, rowsChanged: 0 });
    expect(await rowsOf(one)).toEqual([{ micros: 3_570_000, recorded: null }]);
  });

  it("does not price a zero-token run at $0 or change it", async () => {
    const s = await setup();
    // A resumed run that reported no tokens (an older or failed run). expectedCostMicros returns {lo:0,hi:0} for it,
    // which is not a price: it must not be written as $0 over its real recorded cost.
    const runs = await Promise.all([
      s.run({ sessionId: "zero", startedAt: "2026-11-03T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "zero", startedAt: "2026-11-04T10:00:00Z", tokens: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } }),
      s.run({ sessionId: "zero", startedAt: "2026-11-05T10:00:00Z", tokens: { inputTokens: 3_000_000, outputTokens: 0 } }),
    ]);
    // The resumed runs recorded the inflated session total (7x): 14M and 21M. Run 2 (the zero-token one) must keep 14M,
    // not be re-priced to $0; run 3 (3M tokens at $3) is trimmed to 9M.
    await s.cost(runs[0]!, 7_000_000, "2026-11-03T10:00:00Z");
    await s.cost(runs[1]!, 14_000_000, "2026-11-04T10:00:00Z");
    await s.cost(runs[2]!, 21_000_000, "2026-11-05T10:00:00Z");
    await repriceResumedSessions(db(), {});
    // The zero-token run keeps its figure (its 0/0 share is not $0); the priced run is priced at its own tokens.
    expect(await rowsOf(runs[1]!)).toEqual([{ micros: 14_000_000, recorded: null }]);
    expect(await rowsOf(runs[2]!)).toEqual([{ micros: 9_000_000, recorded: 21_000_000 }]);
  });

  it("touches only runs before the fix, and never raises a figure", async () => {
    const s = await setup();
    // A session with one run before the fix holding far more than its tokens (it is not the first run of a longer
    // session here, but a single pre-fix run that resumed an earlier one it cannot see: its own tokens still price it),
    // and a run after the fix that spends 1M. Only the run before the fix is in scope.
    const earlier = await s.run({ sessionId: "mixed", startedAt: "2026-11-08T10:00:00Z" });
    const second = await s.run({ sessionId: "mixed", startedAt: "2026-11-10T10:00:00Z", tokens: { inputTokens: 2_000_000, outputTokens: 0 } });
    const afterFix = await s.run({ sessionId: "mixed", startedAt: "2026-11-19T15:00:00Z" });
    await s.cost(earlier, 30_000_000, "2026-11-08T10:00:00Z");
    await s.cost(second, 31_000_000, "2026-11-10T10:00:00Z");
    await s.cost(afterFix, 1_000_000, "2026-11-19T15:00:00Z");
    const report = await repriceResumedSessions(db(), {});
    expect(report.runsChanged).toBe(1);
    // The run after the fix is never touched, and the earlier run keeps its figure (it is the first of its session's
    // three, so it started it: nothing is raised).
    expect(await rowsOf(afterFix)).toEqual([{ micros: 1_000_000, recorded: null }]);
    expect(await rowsOf(earlier)).toEqual([{ micros: 30_000_000, recorded: null }]);
    // The second run is priced at its own tokens: 2M at $3, down from 31M.
    expect(await rowsOf(second)).toEqual([{ micros: 6_000_000, recorded: 31_000_000 }]);
  });

  it("lowers the first in-scope run of a session that started before October, and only ever lowers (BOS-3272)", async () => {
    const s = await setup();
    // The session began in September (outside the repair's scope) and was resumed in October: its first run in scope
    // holds the session's whole inflated total, not its own cost. Its own tokens price it at $3 (1M input at $3/M).
    const september = await s.run({ sessionId: "old", startedAt: "2026-09-20T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    const october = await s.run({ sessionId: "old", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    await s.cost(september, 20_000_000, "2026-09-20T10:00:00Z");
    await s.cost(october, 42_000_000, "2026-10-04T10:00:00Z");
    const report = await repriceResumedSessions(db(), {});
    // The October run is re-priced from the session's inflated total down to its own tokens; the September row is outside
    // the repair's months, so it is never touched.
    expect(report.runsChanged).toBe(1);
    expect(await rowsOf(september)).toEqual([{ micros: 20_000_000, recorded: null }]);
    expect(await rowsOf(october)).toEqual([{ micros: 3_000_000, recorded: 42_000_000 }]);
    // Idempotent: a second run changes nothing, and the old figure is kept so it can be undone.
    expect(await repriceResumedSessions(db(), {})).toMatchObject({ runsChanged: 0, rowsChanged: 0 });
    expect(await rowsOf(october)).toEqual([{ micros: 3_000_000, recorded: 42_000_000 }]);
  });

  it("never raises the first in-scope run of a pre-October session (BOS-3272)", async () => {
    const s = await setup();
    // The September run was recorded below its own list price; the October resumed run recorded above it. The repair
    // lowers the October run to its own tokens but never raises the September run, which is outside its months anyway.
    const september = await s.run({ sessionId: "old2", startedAt: "2026-09-20T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    const october = await s.run({ sessionId: "old2", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    await s.cost(september, 1_000_000, "2026-09-20T10:00:00Z");
    await s.cost(october, 40_000_000, "2026-10-04T10:00:00Z");
    await repriceResumedSessions(db(), {});
    expect(await rowsOf(october)).toEqual([{ micros: 3_000_000, recorded: 40_000_000 }]);
  });

  it("leaves a session that really started inside the scope unchanged in its first run (BOS-3272)", async () => {
    const s = await setup();
    // The session's own first run is in October: it started the session, so it keeps its figure. Only the resumed run
    // after it is lowered.
    const first = await s.run({ sessionId: "new", startedAt: "2026-10-03T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    const second = await s.run({ sessionId: "new", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 2_000_000, outputTokens: 0 } });
    const third = await s.run({ sessionId: "new", startedAt: "2026-10-05T10:00:00Z", tokens: { inputTokens: 3_000_000, outputTokens: 0 } });
    await s.cost(first, 21_000_000, "2026-10-03T10:00:00Z");
    await s.cost(second, 42_000_000, "2026-10-04T10:00:00Z");
    await s.cost(third, 63_000_000, "2026-10-05T10:00:00Z");
    await repriceResumedSessions(db(), {});
    // The first run started the session, so it keeps 21M exactly; the two resumed runs drop to their own tokens.
    expect(await rowsOf(first)).toEqual([{ micros: 21_000_000, recorded: null }]);
    expect(await rowsOf(second)).toEqual([{ micros: 6_000_000, recorded: 42_000_000 }]);
    expect(await rowsOf(third)).toEqual([{ micros: 9_000_000, recorded: 63_000_000 }]);
  });

  it("spreads a resumed run's corrected figure across its rows, so a run with two rows ends at the corrected total (BOS-3348)", async () => {
    const s = await setup();
    // A resumed pre-fix run holding two cost rows (the duplicate rows step 0 looks for), 150 and 50 recorded: 200 in
    // all, priced by its own 1M tokens at $3 (3_000_000); the split must give the two rows 2.25M and 0.75M (their 3:1
    // share), never the whole 3M on each (which would leave the run at 6M). The session is three runs, so the first
    // (its starter) keeps its figure and the last, resumed run is re-priced. Before the fix each resumed run recorded
    // the session's running total, so the last run's duplicate rows sum to the inflated 63M, not its own 200.
    const runs = await Promise.all([
      s.run({ sessionId: "dupe", startedAt: "2026-11-03T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "dupe", startedAt: "2026-11-04T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "dupe", startedAt: "2026-11-05T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
    ]);
    await s.cost(runs[0]!, 21_000_000, "2026-11-03T10:00:00Z");
    await s.cost(runs[1]!, 42_000_000, "2026-11-04T10:00:00Z");
    const [rowA] = await db().insert(costEvents).values({ runId: runs[2]!, fundingSourceId: s.sub.id, companyId: s.company.id, costMicros: 31_500_000, occurredAt: new Date("2026-11-05T10:00:00Z") }).returning();
    const [rowB] = await db().insert(costEvents).values({ runId: runs[2]!, fundingSourceId: s.sub.id, companyId: s.company.id, costMicros: 31_500_000, occurredAt: new Date("2026-11-05T10:00:00Z") }).returning();
    const dry = await repriceResumedSessions(db(), { dryRun: true });
    expect(dry).toMatchObject({ runsChanged: 2, rowsChanged: 3 });
    expect(dry.runs.find((r) => r.runId === runs[2])).toMatchObject({ recordedMicros: 63_000_000, correctedMicros: 3_000_000 });
    // The month's corrected total counts each row's share, not the whole run figure per row: run 1 (21M), run 2 (3M),
    // and run 3's two rows (1.5M + 1.5M) — 27M in all, not 21 + 3 + 3 + 3 (which is what putting 3M on each row gives).
    const nov = dry.months.find((m) => m.month === "2026-11")!;
    expect(nov.correctedMicros).toBe(21_000_000 + 3_000_000 + 3_000_000);
    await repriceResumedSessions(db(), {});
    const rows = await db().select({ id: costEvents.id, micros: costEvents.costMicros, recorded: costEvents.costMicrosRecorded }).from(costEvents).where(eq(costEvents.runId, runs[2]!)).orderBy(costEvents.id);
    // The two rows sum to the run's corrected total (3M), and each keeps its own original figure in the spare column.
    expect(rows.reduce((n, r) => n + r.micros, 0)).toBe(3_000_000);
    expect(rows.map((r) => r.recorded)).toEqual([31_500_000, 31_500_000]);
    expect(rows.find((r) => r.id === rowA!.id)!.micros).toBe(1_500_000);
    expect(rows.find((r) => r.id === rowB!.id)!.micros).toBe(1_500_000);
    // A second run of the correction changes nothing: both rows already carry their spare figure.
    expect(await repriceResumedSessions(db(), {})).toMatchObject({ runsChanged: 0, rowsChanged: 0 });
    expect((await db().select({ micros: costEvents.costMicros }).from(costEvents).where(eq(costEvents.runId, runs[2]!))).reduce((n, r) => n + r.micros, 0)).toBe(3_000_000);
  });

  it("splits a run's corrected total so the rows add up to exactly it, and never above a row's old figure (BOS-3348)", () => {
    // The ticket's figure: two rows of 100 each, corrected 150: the run ends at 150, not 300.
    expect([...splitRunMicros([{ id: "a", micros: 100 }, { id: "b", micros: 100 }], 150).values()].reduce((n, v) => n + v, 0)).toBe(150);
    // Uneven rows keep their proportion and the sum is exact (largest remainder lands on the bigger share).
    const uneven = splitRunMicros([{ id: "a", micros: 30 }, { id: "b", micros: 70 }], 51);
    expect(uneven.get("a")).toBe(15);
    expect(uneven.get("b")).toBe(36);
    // One row takes the whole figure.
    expect(splitRunMicros([{ id: "a", micros: 100 }], 40).get("a")).toBe(40);
  });
});

describe("costRowAudit (BOS-3206 step 0)", () => {
  it("names a run holding two cost rows and a cost row with no run", async () => {
    const s = await setup();
    const runId = await s.run({ startedAt: "2026-11-02T10:00:00Z" });
    await db().insert(costEvents).values({ runId, fundingSourceId: s.sub.id, companyId: s.company.id, costMicros: 1_000_000 });
    await db().insert(costEvents).values({ runId, fundingSourceId: s.sub.id, companyId: s.company.id, costMicros: 2_000_000 });
    await db().insert(costEvents).values({ runId: null, fundingSourceId: s.sub.id, companyId: s.company.id, costMicros: 500_000 });
    const audit = await costRowAudit(db());
    expect(audit.duplicateRuns).toEqual([expect.objectContaining({ runId, rows: 2, micros: 3_000_000, projectId: s.project.id })]);
    expect(audit.duplicateRowCount).toBe(1);
    expect(audit.orphanRowCount).toBe(1);
    expect(audit.orphanMicros).toBe(500_000);
    expect(audit.mismatchedRowCount).toBe(0);
  });
});

describe("trueSessionCosts", () => {
  const run = (id: string, input: number, n = 0) => ({ id, acpSessionId: "s", model: "claude-sonnet-4-5-20250929", input, output: 0, cacheRead: 0, cacheWrite: 0, startedAt: new Date(Date.UTC(2026, 10, 3 + n)) });
  const row = (runId: string, micros: number) => ({ id: runId, runId, micros, model: null, projectId: null, fundingSourceId: "f", companyId: "c", occurredAt: new Date() });
  it("keeps the first run and prices each resumed run at its own tokens", () => {
    // A reseeded CEO session: each run recorded the whole running total, 20, 40 and 60 (the 7x inflation still on top).
    // The first run started the session and keeps 20; the two resumed runs cost their own tokens, 1M and 2M at $3.
    const runs = [run("r1", 1_000_000), run("r2", 2_000_000), run("r3", 3_000_000)];
    const rows = new Map(runs.map((r) => [r.id, [row(r.id, { r1: 20, r2: 40, r3: 60 }[r.id]! * 1_000_000)]]));
    const totals = trueSessionCosts(runs, rows);
    expect(totals!.get("r1")).toBe(20_000_000);
    expect(totals!.get("r2")).toBe(6_000_000);
    expect(totals!.get("r3")).toBe(9_000_000);
  });

  it("leaves a stretch of two runs alone: a correct or a fresh adapter makes that shape", () => {
    const runs = [run("r1", 1_000_000), run("r2", 1_000_000)];
    const rows = new Map(runs.map((r) => [r.id, [row(r.id, 30_000_000)]]));
    expect(trueSessionCosts(runs, rows)).toBeNull();
  });

  it("prices a short stretch's first run from its tokens when the session started before the scope (BOS-3272)", () => {
    // One in-scope run of a session that began before October: it did not start the session, so its figure (the
    // session's whole total, 42) is lowered to its own tokens, 1M at $3.
    const runs = [run("r1", 1_000_000)];
    const rows = new Map([[ "r1", [row("r1", 42_000_000)] ]]);
    expect(trueSessionCosts(runs, rows, false, true)!.get("r1")).toBe(3_000_000);
    // As a session that really started here, the same single run keeps its figure (and is not priced at all).
    expect(trueSessionCosts(runs, rows)).toBeNull();
  });
});

describe("runCostRepairOnce (BOS-3206)", () => {
  it("applies the correction once and sets its marker, so a second start changes nothing", async () => {
    const s = await setup();
    // October and November rows inside the November bounds ($10K-$25K), so the bounds gate lets the correction apply.
    // Three pre-fix runs of one session in October, each recording the session's running total at the 7x bug: 35M, 70M
    // and 105M. Their own tokens (5M, 10M and 15M input at $3/M) price at $15, $30 and $45; the resumed runs (2 and 3)
    // are trimmed to their own tokens ($30 and $45), run 1 keeps what it holds.
    const runs = await Promise.all([
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-03T10:00:00Z", tokens: { inputTokens: 5_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 10_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-05T10:00:00Z", tokens: { inputTokens: 15_000_000, outputTokens: 0 } }),
    ]);
    for (const [i, id] of runs.entries()) await s.cost(id, 35_000_000 * (i + 1), `2026-10-0${3 + i}T10:00:00Z`);
    // A November row that keeps November's token-priced total (and the page's recorded figure) inside the bounds.
    const novRun = await s.run({ sessionId: "solo-nov", startedAt: "2026-11-05T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    await s.cost(novRun, 15_000_000_000, "2026-11-05T10:00:00Z");
    const lines: string[] = [];
    const ran = await runCostRepairOnce(db(), (m) => lines.push(m));
    // Returns what it did, so the apply route can tell an applied correction from a held one (round 4).
    expect(ran.applied).toBe(true);
    expect(ran.runsChanged).toBe(2);
    expect(ran.rowsChanged).toBe(2);
    const log = lines.join("\n");
    expect(log).toContain("applied");
    // The dry-run line: each month's recorded and token-priced totals, and the rows it would change (the two resumed
    // runs here, not every row of the month). October recorded $210 (35+70+105), corrected $110 (35+30+45).
    expect(log).toContain("2 runs, 2 rows to change");
    expect(log).toMatch(/2026-10: recorded \$210\.00, token-priced \$110\.00, corrected \$110\.00 over 2 rows/);
    // October corrected to 35 + 30 + 45 = $110, November left alone at $15,000.
    const october = (await db().select({ micros: costEvents.costMicros }).from(costEvents).where(sql`${costEvents.occurredAt} < '2026-11-01'`)).reduce((n, r) => n + r.micros, 0);
    expect(october).toBe(35_000_000 + 30_000_000 + 45_000_000);
    const total = (await db().select({ micros: costEvents.costMicros }).from(costEvents)).reduce((n, r) => n + r.micros, 0);
    expect(total).toBe(110_000_000 + 15_000_000_000);
    // A second start: the marker is set, so nothing runs (no new log line) and the figures stay.
    const before = lines.length;
    await runCostRepairOnce(db(), (m) => lines.push(m));
    expect(lines.length).toBe(before);
    expect((await db().select({ micros: costEvents.costMicros }).from(costEvents)).reduce((n, r) => n + r.micros, 0)).toBe(total);
  });

  it("skips the correction, and sets no marker, when November's token-priced total is outside the bounds", async () => {
    const s = await setup();
    const runs = await Promise.all([
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-03T10:00:00Z", tokens: { inputTokens: 500_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-05T10:00:00Z", tokens: { inputTokens: 1_500_000, outputTokens: 0 } }),
    ]);
    for (const [i, id] of runs.entries()) await s.cost(id, 500_000 * (i + 1), `2026-10-0${3 + i}T10:00:00Z`);
    const lines: string[] = [];
    const alerts: Array<Record<string, unknown>> = [];
    const ran = await runCostRepairOnce(db(), (m) => lines.push(m), async (input) => void alerts.push(input));
    expect(ran.applied).toBe(false);
    expect(lines.join("\n")).toContain("held");
    // Nothing was changed and no rows carry a spare figure, so the correction can run once the figures are looked at.
    expect((await db().select({ recorded: costEvents.costMicrosRecorded }).from(costEvents)).every((r) => r.recorded === null)).toBe(true);
    // The skip is not silent: a held marker (with the figure it saw) is written, and one CEO card names the figure.
    const [held] = await db().select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
    expect(held).toBeTruthy();
    expect((held!.value as { novMicros: number }).novMicros).toBe(0);
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.kind).toBe("cost_repair_held");
    expect(String(alerts[0]!.question)).toContain("held back");
    expect(alerts[0]!.dedupeKey).toBe(`cost-repair-held:${s.company.id}`);
    // A restart while held does not re-scan (no dry-run line) and raises no second card.
    lines.length = 0;
    await runCostRepairOnce(db(), (m) => lines.push(m), async (input) => void alerts.push(input));
    expect(lines.join("\n")).toContain("held since");
    expect(lines.join("\n")).not.toContain("dry run");
    expect(alerts.length).toBe(1);
    // Deleting the held marker only makes the next start re-scan; because the figure is still outside the bounds it
    // holds again and raises a second card. (The owner releases a held correction through the owner-only apply route,
    // not by deleting the marker; see the approval test below.)
    await db().delete(settings).where(eq(settings.key, COST_REPAIR_HELD));
    await runCostRepairOnce(db(), (m) => lines.push(m), async (input) => void alerts.push(input));
    expect(lines.join("\n")).toContain("dry run");
    expect(alerts.length).toBe(2);
  });

  it("applies a held correction when the owner approves it, and a second run changes nothing", async () => {
    const s = await setup();
    // October's resumed session (the same shape as above) and a solo November row, recorded so November's token-priced
    // total is 0, outside the bounds: the correction holds. Its October share is $0.50 + $1.00 + $1.50, recorded at 7x.
    const runs = await Promise.all([
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-03T10:00:00Z", tokens: { inputTokens: 500_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-04T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } }),
      s.run({ sessionId: "ceo-1", startedAt: "2026-10-05T10:00:00Z", tokens: { inputTokens: 1_500_000, outputTokens: 0 } }),
    ]);
    for (const [i, id] of runs.entries()) await s.cost(id, 500_000 * (i + 1) * 7, `2026-10-0${3 + i}T10:00:00Z`);
    const lines: string[] = [];
    const alerts: Array<Record<string, unknown>> = [];
    const raise = async (input: Record<string, unknown>) => void alerts.push(input);
    await runCostRepairOnce(db(), (m) => lines.push(m), raise);
    expect(lines.join("\n")).toContain("held");
    // Nothing changed, and no approval marker yet, so there is nothing for the owner to approve until it is held.
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_HELD)))).toHaveLength(1);
    // The hold stored the dry run's figures, which list rows still "to change".
    const [heldFigures] = await db().select().from(settings).where(eq(settings.key, COST_REPAIR_FIGURES));
    expect(heldFigures).toBeTruthy();
    expect((heldFigures!.value as { runsChanged: number }).runsChanged).toBe(2);
    // Approving records the figure; the approval marker names the held November figure.
    const approved = await approveHeldCostRepair(db());
    expect(approved.approved).toBe(true);
    expect(approved.novMicros).toBe(0);
    const [approval] = await db().select().from(settings).where(eq(settings.key, COST_REPAIR_APPROVED));
    expect(approval).toBeTruthy();
    // The next start applies the held correction at the accepted figure: the runs are re-priced and both markers clear.
    await runCostRepairOnce(db(), (m) => lines.push(m), raise);
    expect(lines.join("\n")).toContain("applying the held correction anyway");
    expect(lines.join("\n")).toContain("applied");
    const total = (await db().select({ micros: costEvents.costMicros }).from(costEvents)).reduce((n, r) => n + r.micros, 0);
    // Run 1 keeps 3.5M; runs 2 and 3 drop to their own tokens: 1.0M at $3/M input = 3M and 1.5M = 4.5M, so 3.5 + 3 + 4.5.
    expect(total).toBe(3_500_000 + 3_000_000 + 4_500_000);
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_HELD)))).toHaveLength(0);
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_APPROVED)))).toHaveLength(0);
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_DONE)))).toHaveLength(1);
    // The apply replaced the hold's stale figures (runs still to change) instead of leaving them: the page now reads
    // the correction's own report, with its rows no longer listed as pending.
    const [appliedFigures] = await db().select().from(settings).where(eq(settings.key, COST_REPAIR_FIGURES));
    expect(appliedFigures).toBeTruthy();
    expect((appliedFigures!.value as { runsChanged: number }).runsChanged).toBe(2);
    expect((appliedFigures!.value as { runs: unknown[] }).runs).toHaveLength(2);
    expect((appliedFigures!.value as { at: string }).at).not.toBe((heldFigures!.value as { at: string }).at);
    // A second start changes nothing: the done marker stops it and no new log line or card appears.
    lines.length = 0;
    await runCostRepairOnce(db(), (m) => lines.push(m), raise);
    expect(lines).toHaveLength(0);
    expect(alerts.length).toBe(1);
    expect((await db().select({ micros: costEvents.costMicros }).from(costEvents)).reduce((n, r) => n + r.micros, 0)).toBe(total);
  });

  it("does not approve when nothing is held", async () => {
    await setup();
    const res = await approveHeldCostRepair(db());
    expect(res.approved).toBe(false);
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_APPROVED)))).toHaveLength(0);
  });
});

describe("refundQuotaHolds (BOS-3206)", () => {
  it("lowers an inflated sample and its peak, keeps the old values, and a second run changes nothing", async () => {
    const s = await setup();
    // A resumed run: a "resumed load" event plus the session's earlier run, so its own share of the session is small.
    const earlier = await s.run({ sessionId: "q-1", startedAt: "2026-11-13T09:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    const resumed = await s.run({ sessionId: "q-1", startedAt: "2026-11-13T10:00:00Z", tokens: { inputTokens: 1_000_000, outputTokens: 0 } });
    await s.cost(earlier, 8_000_000, "2026-11-13T09:00:00Z");
    await s.cost(resumed, 2_000_000, "2026-11-13T10:00:00Z");
    await db().insert(runnerEvents).values({ runnerId: s.runner.id, seq: 1, type: "run.update", occurredAt: new Date("2026-11-13T10:00:00Z"), payload: { runId: resumed, update: { kind: "resumed", mode: "load" } } });
    // A prior sample at 0.2, then the inflated one at 0.8 (the history's level), and a peak summary at 0.8.
    await db().insert(quotaSamples).values({ fundingSourceId: s.sub.id, window: "w1", utilization: 0.2, observedAt: new Date("2026-11-13T08:00:00Z") });
    const [inflated] = await db().insert(quotaSamples).values({ fundingSourceId: s.sub.id, window: "w1", utilization: 0.8, observedAt: new Date("2026-11-13T10:05:00Z") }).returning();
    await db().insert(fundingWindowSummaries).values({ fundingSourceId: s.sub.id, window: "w1", resetsAt: new Date("2026-11-20T00:00:00Z"), peakUtilization: 0.8 });

    const first = await refundQuotaHolds(db(), { dryRun: false });
    expect(first.samplesChanged).toBe(1);
    // The resumed run's own cost is 2M of the session's 10M (8M earlier + 2M), so its share is 0.2 and the sample drops
    // from 0.8 to 0.16; the old 0.8 is kept in the spare column and the peak is lowered to the same figure.
    const [afterSample] = await db().select().from(quotaSamples).where(eq(quotaSamples.id, inflated!.id));
    expect(afterSample!.utilization).toBeCloseTo(0.16, 5);
    expect(afterSample!.utilizationRecorded).toBeCloseTo(0.8, 5);
    const [afterPeak] = await db().select().from(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, s.sub.id));
    expect(afterPeak!.peakUtilization).toBeCloseTo(0.16, 5);
    expect(afterPeak!.peakUtilizationRecorded).toBeCloseTo(0.8, 5);

    // A second run changes nothing: the sample keeps its recorded marker and is skipped.
    const second = await refundQuotaHolds(db(), { dryRun: false });
    expect(second.samplesChanged).toBe(0);
    const [still] = await db().select().from(quotaSamples).where(eq(quotaSamples.id, inflated!.id));
    expect(still!.utilization).toBeCloseTo(0.16, 5);
    expect(still!.utilizationRecorded).toBeCloseTo(0.8, 5);
  });
});

// BOS-3415: the readout page re-ran the full dry run on every request and never answered on the live database. The
// figures it showed are stored once the correction is done (or held), so the page reads them instead.
describe("repairReadout (BOS-3415)", () => {
  it("stores the dry run's figures when the correction is held, and reads them back instead of re-running the scan", async () => {
    const s = await setup();
    // A held correction: November's token-priced total is 0, outside the bounds.
    await s.cost(await s.run({ sessionId: "ceo-1", startedAt: "2026-11-03T10:00:00Z", tokens: { inputTokens: 500_000, outputTokens: 0 } }), 1_000_000, "2026-11-03T10:00:00Z");
    await runCostRepairOnce(db(), () => {});
    const [stored] = await db().select().from(settings).where(eq(settings.key, COST_REPAIR_FIGURES));
    expect(stored).toBeTruthy();
    // A request for the stored months reads them back: no scan, and the same month figures and timestamp.
    const read = await repairReadout(db());
    expect(read.figuresAt).toBe((stored!.value as { at: string }).at);
    expect(read.report.months).toEqual((stored!.value as { months: unknown }).months);
    expect(read.report.monthsRecordedMicros).toBe(1_000_000);
    expect(read.report.dryRun).toBe(true);
  });

  it("does a dry run when nothing is stored, and for months the stored figures do not cover", async () => {
    const s = await setup();
    await s.cost(null, 2_000_000, "2026-10-05T10:00:00Z");
    const fresh = await repairReadout(db());
    expect(fresh.figuresAt).toBeNull();
    expect(fresh.report.months.find((m) => m.month === "2026-10")!.recordedMicros).toBe(2_000_000);
    // Stored figures are for the months they name: a request for another month still does a dry run.
    await db().insert(settings).values({ key: COST_REPAIR_FIGURES, value: { at: new Date("2026-12-01T00:00:00Z").toISOString(), months: [{ month: "2026-10", recordedMicros: 2_000_000, correctedMicros: 2_000_000, tokenPricedMicros: 2_000_000, rows: 1 }], runsChanged: 0, rowsChanged: 0, runs: [], projects: [] } });
    const other = await repairReadout(db(), ["2026-09"]);
    expect(other.figuresAt).toBeNull();
    expect((await repairReadout(db(), ["2026-10"])).figuresAt).toBe("2026-12-01T00:00:00.000Z");
  });

  // Twin states on the live server: it passed the point where the figures are written before this code shipped. The
  // marker is there but the figures row is not, so the page must fill one in from the marker, never re-run the scan.
  it("fills the figures in from a done marker that has no figures row, so the page never re-runs the dry run", async () => {
    const s = await setup();
    // A row whose scan would be slow to prove the readout does not do it: the figures come from the marker instead.
    await s.cost(await s.run({ sessionId: "ceo-1", startedAt: "2026-10-03T10:00:00Z", tokens: { inputTokens: 5_000_000, outputTokens: 0 } }), 35_000_000, "2026-10-03T10:00:00Z");
    await db().insert(settings).values({ key: COST_REPAIR_DONE, value: { at: "2026-11-20T00:00:00Z", runsChanged: 2, rowsChanged: 2, months: [{ month: "2026-10", recordedMicros: 210_000_000, correctedMicros: 110_000_000, tokenPricedMicros: 110_000_000, rows: 2 }, { month: "2026-11", recordedMicros: 15_000_000_000, correctedMicros: 15_000_000_000, tokenPricedMicros: 15_000_000_000, rows: 0 }] } });
    const read = await repairReadout(db());
    expect(read.figuresAt).toBe("2026-11-20T00:00:00Z");
    // The page shows the marker's stored figures, not a fresh scan of the row above (which would read 35M recorded).
    expect(read.report.months.find((m) => m.month === "2026-10")!.recordedMicros).toBe(210_000_000);
    // Filling in does not write a second row: the marker is the source until the correction next runs.
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_FIGURES)))).toHaveLength(0);
  });

  it("fills the figures in from a held marker that has no figures row, so the page never re-runs the dry run", async () => {
    const s = await setup();
    await s.cost(await s.run({ sessionId: "ceo-1", startedAt: "2026-11-03T10:00:00Z", tokens: { inputTokens: 500_000, outputTokens: 0 } }), 1_000_000, "2026-11-03T10:00:00Z");
    const months = [{ month: "2026-10", recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 }, { month: "2026-11", recordedMicros: 1_000_000, correctedMicros: 1_000_000, tokenPricedMicros: 0, rows: 0 }];
    await db().insert(settings).values({ key: COST_REPAIR_HELD, value: { at: "2026-11-20T00:00:00Z", novMicros: 0, months } });
    const read = await repairReadout(db());
    expect(read.figuresAt).toBe("2026-11-20T00:00:00Z");
    expect(read.report.months).toEqual(months);
    expect((await db().select().from(settings).where(eq(settings.key, COST_REPAIR_FIGURES)))).toHaveLength(0);
  });
});
