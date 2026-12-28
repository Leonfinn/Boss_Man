// Correcting the past cost rows (BOS-3206). Before BOS-1865 went live (14:30 UTC on 19 Nov) the runner treated the
// agent's cumulative cost figure as if it were the run's own cost, so every run that reopened an earlier session
// recorded the session's whole history again: a resumed CEO run looked about 7x its real cost, and the figure climbed
// each time the session was reused. BOS-1865 fixed the live path; the rows it left were never repaired. This module
// re-prices them, keeping the original figure in cost_events.cost_micros_recorded so the repair can be undone (put
// it back). It also runs the two data checks the ticket asks for (cost rows a run holds more than once, and cost rows
// that belong to no run), the per-month recorded and token-priced totals, and a check of the quota samples the bug
// inflated.
//
// The session's true cost is what its runs really added up to. The agent tool's figure is cumulative for the session,
// so each run before the fix recorded the session's whole total as of that run: the last run of the stretch holds the
// whole truth, and every earlier run is holding a part of the same total. The repair takes the last run's figure as
// the session's true total and gives each run its share of it by the tokens it added; when the session's tokens have a
// list price and the last run's own tokens match its figure, the tokens price it exactly. A session that never resumed
// anything is one run, so it keeps its figure exactly, whatever its counter said.
//
// The fix's cutoff is the only thing that matters for which runs are touched: a run after it already holds its own
// cost, so it is not in the stretch, but a stretch that spans the fix (rare: a container on the old code) is judged
// whole, and only the runs before the fix are re-priced.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { expectedCostMicros, listPriceFor } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, costEvents, fundingSources, fundingWindowSummaries, projects, quotaSamples, runnerEvents, runs, runs as runsTable, settings, tickets } from "../db/schema.js";

/** BOS-1865 went live before 14:30 UTC on 19 Nov: runs that started before then still used the 7x recording. */
export const RESUME_FIX_CUTOFF = new Date("2026-11-19T14:30:00Z");

/** The quota samples the same bug inflated stop at the fix, with a day's allowance for a container still on the old code. */
const QUOTA_CLEARED = new Date("2026-11-20T14:30:00Z");
/** Plan windows are at most a week: a sample's level comes from runs of its window and no older than this. */
const QUOTA_WINDOW_START = new Date("2026-11-12T00:00:00Z");

/** The repair's months (UTC): the ticket covers October and November 2026, the two months before the fix. */
export const REPAIR_MONTHS = ["2026-10", "2026-11"] as const;

/**
 * The start of the repair's scope (UTC): a session's earlier runs are read back to here, so the repair can tell whether
 * the first run it sees really started the session or resumed one that began before October (BOS-3272).
 */
const REPAIR_SCOPE_START = new Date("2026-10-01T00:00:00Z");

export type CostMonth = { month: string; recordedMicros: number; correctedMicros: number; tokenPricedMicros: number; rows: number };

/** A resumed run whose rows the repair would re-price, with what it held and what it should hold. */
export type RepricedRun = {
  runId: string;
  acpSessionId: string;
  model: string | null;
  tokenPriced: boolean;
  recordedMicros: number;
  correctedMicros: number;
};

export type RepairProject = { projectId: string | null; project: string; recordedMicros: number; tokenPricedMicros: number };

export type RepairReport = {
  cutoff: string;
  dryRun: boolean;
  months: CostMonth[];
  monthsRecordedMicros: number;
  monthsCorrectedMicros: number;
  monthsTokenPricedMicros: number;
  /** Runs the repair changes, and the cost rows behind them. */
  runsChanged: number;
  rowsChanged: number;
  runs: RepricedRun[];
  projects: RepairProject[];
};

export type CostRowAudit = {
  duplicateRuns: Array<{ runId: string; rows: number; micros: number; largestMicros: number; ticketId: string | null; projectId: string | null; startedAt: string | null }>;
  duplicateRowCount: number;
  orphanRows: Array<{ id: string; micros: number; occurredAt: string; company: string | null; fundingSource: string | null; agentId: string | null }>;
  orphanRowCount: number;
  orphanMicros: number;
  /** Rows whose run belongs to another company or funding source, which the page and the panel read differently. */
  mismatchedRows: Array<{ id: string; runCompany: string | null; rowCompany: string | null; runSource: string | null; rowSource: string }>;
  mismatchedRowCount: number;
};

type Row = { id: string; runId: string | null; micros: number; model: string | null; projectId: string | null; fundingSourceId: string; companyId: string; occurredAt: Date };
type RunRow = { id: string; acpSessionId: string | null; model: string | null; input: number; output: number; cacheRead: number; cacheWrite: number; startedAt: Date | null };

const sumMicros = (rows: Row[]) => rows.reduce((n, r) => n + r.micros, 0);
const tokensOf = (run: RunRow) => ({ input: run.input, output: run.output, cacheRead: run.cacheRead, cacheWrite: run.cacheWrite });

/**
 * What one stretch of a session's runs should really have recorded, run by run. A stretch is every run that used the
 * session between two loads. Before the fix each run of a resumed session recorded the session's running total as its
 * own cost; the first run started the session, so its figure is right, and every run after it is a resumed run that
 * holds a piece of the session's history. Each resumed run really cost its own tokens (at list price where the model
 * has one); its figure is brought down to that, never raised. Returns null when the stretch is too short to hold an
 * excess (one run, or two, which a correct or a fresh adapter makes) or has no list price to price its runs by.
 *
 * `firstStartedIt` is false when the first run here is not the session's first run overall: the session began before the
 * repair's scope, so this first run resumed it and its figure already holds the session's inflated total (BOS-3272). Such
 * a run is priced from its own tokens like the resumed runs, but only ever lowered. When true (the default) the first run
 * keeps its figure, as before.
 *
 * `startedBeforeScope` says the session began earlier still (its pre-scope runs are not in `session`). Then even a short
 * stretch of one or two in-scope runs is judged: its first run is a resumed run whose figure holds the whole total.
 */
export function trueSessionCosts(session: RunRow[], rowsOf: Map<string, Row[]>, firstStartedIt = true, startedBeforeScope = false): Map<string, number> | null {
  // not state: a local built and returned within this call.
  const out = new Map<string, number>();
  if (session.length === 0) return out;
  if (!session.some((run) => expectedCostMicros(run.model, tokensOf(run)) !== null)) return null;
  const recordedOf = (run: RunRow) => sumMicros(rowsOf.get(run.id) ?? []);
  // A session that never resumed anything is one run, and a correct adapter's resumed run is two (its history was
  // already charged before it): anything shorter holds no excess to find. A session begun before the repair's scope is
  // the exception: its history is outside `session`, so its one or two in-scope runs already hold that history.
  if (session.length < 3 && !startedBeforeScope) return null;
  // The first run started the session, so its figure is right; every run after it resumed, and recorded the session's
  // running total instead of its own share. Each run's own cost is its tokens at list price; a model with no price
  // takes its tokens' share of the session's total. The first run keeps what it holds.
  const tokens = session.map((run) => {
    const t = tokensOf(run);
    return t.input + t.output + t.cacheRead + t.cacheWrite;
  });
  // A run is priced only when its model has a price AND it reported tokens: expectedCostMicros returns {lo:0,hi:0}, not
  // null, for a priced model with no tokens, so a bare truthiness test would price a zero-token run at $0 and write that
  // over its real recorded cost. Such a run falls back to its share of the session total, like an unpriced one.
  const priced = session.map((run) => {
    const p = expectedCostMicros(run.model, tokensOf(run));
    return p && p.hi > 0 ? p : null;
  });
  const totalTokens = tokens.reduce((a, b) => a + b, 0);
  const pricedTotal = priced.reduce((n, p) => (p ? n + p.lo : n), 0);
  const trueTotal = pricedTotal > 0 ? pricedTotal : recordedOf(session.at(-1)!);
  let tokenSoFar = 0;
  session.forEach((run, i) => {
    tokenSoFar += tokens[i]!;
    // A priced run takes its own tokens at list price; an unpriced one takes its tokens' share of the total. Either
    // way it is never more than what the run holds (a run at 0.79x of list is not raised to the list figure). A run
    // that reported no tokens has no share to take, so it keeps what it holds rather than becoming $0 or a made-up share.
    const at = priced[i] ? priced[i]!.lo : tokens[i]! > 0 && totalTokens > 0 ? Math.round((trueTotal * tokenSoFar) / totalTokens) : recordedOf(run);
    // The first run keeps its figure only when it really started the session; a first run that resumed a session begun
    // before the repair's scope holds the session's inflated total too, so it is lowered like the resumed runs.
    out.set(run.id, i === 0 && firstStartedIt ? recordedOf(run) : Math.min(at, recordedOf(run)));
  });
  return out;
}

/** The cost rows the repair may touch: rows before the cutoff with no spare figure yet, and rows with no run. */
async function rowsInScope(db: Db, months?: readonly string[]) {
  const rows = (await db
    .select({
      id: costEvents.id,
      runId: costEvents.runId,
      micros: costEvents.costMicros,
      model: costEvents.model,
      projectId: sql<string | null>`coalesce(${costEvents.chargedProjectId}, ${costEvents.projectId})`,
      fundingSourceId: costEvents.fundingSourceId,
      companyId: costEvents.companyId,
      occurredAt: costEvents.occurredAt,
    })
    .from(costEvents)
    .leftJoin(runs, eq(runs.id, costEvents.runId))
    .where(
      and(
        sql`${costEvents.costMicrosRecorded} is null`,
        sql`(${runs.id} is null or ${runs.startedAt} < ${RESUME_FIX_CUTOFF})`,
        months?.length ? sql`date_trunc('month', ${costEvents.occurredAt} at time zone 'UTC') = any(array[${sql.join(months.map((m) => sql`${`${m}-01`}::date`), sql`, `)}])` : undefined,
      ),
    )) as Row[];
  // not state: locals of one repriceResumedSessions call, built and dropped within it.
  const rowsOf = new Map<string, Row[]>();
  for (const row of rows) if (row.runId) rowsOf.set(row.runId, [...(rowsOf.get(row.runId) ?? []), row]);
  const runIds = [...rowsOf.keys()];
  const own = runIds.length
    ? await db
        .select({ id: runs.id, acpSessionId: runs.acpSessionId, model: runs.model, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens, startedAt: runs.startedAt })
        .from(runs)
        .where(inArray(runs.id, runIds))
        .orderBy(asc(runs.startedAt))
    : [];
  // The first run of a session started it; every later one resumed it. The session's runs are read back to the start of
  // the repair's scope, so a first run here that is not the session's earliest overall is known to have resumed one that
  // began before the scope (BOS-3272). Only rows before the fix are changed (the scope query above); these extra runs are
  // read for their tokens.
  // not state: local working maps of one repriceResumedSessions call.
  const byRun = new Map<string, RunRow>();
  for (const r of own) byRun.set(r.id, { ...r, input: Number(r.input ?? 0), output: Number(r.output ?? 0), cacheRead: Number(r.cacheRead ?? 0), cacheWrite: Number(r.cacheWrite ?? 0) });
  const sessionIds = [...new Set(own.map((r) => r.acpSessionId).filter((id): id is string => !!id))];
  for (let i = 0; i < sessionIds.length; i += 200) {
    const others = await db
      .select({ id: runs.id, acpSessionId: runs.acpSessionId, model: runs.model, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens, startedAt: runs.startedAt })
      .from(runs)
      .where(and(inArray(runs.acpSessionId, sessionIds.slice(i, i + 200)), gte(runs.startedAt, REPAIR_SCOPE_START)))
      .orderBy(asc(runs.startedAt));
    for (const r of others) if (!byRun.has(r.id)) byRun.set(r.id, { ...r, input: Number(r.input ?? 0), output: Number(r.output ?? 0), cacheRead: Number(r.cacheRead ?? 0), cacheWrite: Number(r.cacheWrite ?? 0) });
  }
  // not state: see aboves, locals of this call.
  const bySession = new Map<string, RunRow[]>();
  for (const run of byRun.values()) {
    const key = run.acpSessionId ?? `run:${run.id}`;
    bySession.set(key, [...(bySession.get(key) ?? []), run]);
  }
  for (const runs of bySession.values()) runs.sort((a, b) => (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0));
  // A session whose runs reach back before the repair's scope began before it: the first run the repair sees for it is a
  // resumed run holding the session's inflated total, not the one that started it (BOS-3272). Read only to know that.
  // not state: a local set of this call.
  const startedBeforeScope = new Set<string>();
  for (let i = 0; i < sessionIds.length; i += 200) {
    const early = await db
      .select({ sessionId: runs.acpSessionId })
      .from(runs)
      .where(and(inArray(runs.acpSessionId, sessionIds.slice(i, i + 200)), lt(runs.startedAt, REPAIR_SCOPE_START)));
    for (const r of early) if (r.sessionId) startedBeforeScope.add(r.sessionId);
  }
  return { rows, rowsOf, stretches: bySession, startedBeforeScope };
}

type Change = { rows: Row[]; before: number; after: number; afterOf: Map<string, number> };

/**
 * Spreads a run's corrected total (`after`) across its cost rows so they sum to exactly `after` (BOS-3348). A run can
 * hold more than one row (the duplicate rows step 0 looks for); writing the run's whole corrected figure onto every row
 * would end the run at rows x figure, above what it held. Each row keeps the same share of the run it held (its
 * recorded size over the run's recorded sum), with the largest-remainder rule so the shares add up exactly and the first
 * row takes the remainder. A row's new figure is never above its own recorded figure, because the run total only ever
 * goes down; a run whose rows sum to 0 keeps 0 on each.
 */
export function splitRunMicros(rows: readonly { id: string; micros: number }[], after: number): Map<string, number> {
  const out = new Map<string, number>(); // not state: a local built and returned by this call.
  const total = rows.reduce((n, r) => n + r.micros, 0);
  if (rows.length === 0) return out;
  if (rows.length === 1 || total <= 0) {
    rows.forEach((r, i) => out.set(r.id, i === 0 ? after : 0));
    return out;
  }
  // not state: a local built and returned by this call.
  const shares = rows.map((r) => ({ row: r, exact: (after * r.micros) / total, floor: Math.floor((after * r.micros) / total) }));
  let left = after - shares.reduce((n, s) => n + s.floor, 0);
  // Largest fractional part first, so rounding error lands where the share had the most to round.
  for (const s of [...shares].sort((a, b) => (b.exact - b.floor) - (a.exact - a.floor))) {
    if (left <= 0) break;
    s.floor += 1;
    left -= 1;
  }
  for (const s of shares) out.set(s.row.id, s.floor);
  return out;
}

/** What the repair would change, run by run. A stretch of one run, which is a session that never resumed, yields nothing. */
function planChanges(stretches: Map<string, RunRow[]>, rowsOf: Map<string, Row[]>, startedBeforeScope: Set<string>): Array<{ run: RunRow; session: string; change: Change; tokenPriced: boolean }> {
  const out: Array<{ run: RunRow; session: string; change: Change; tokenPriced: boolean }> = [];
  for (const [session, stretchRuns] of stretches) {
    const rows = stretchRuns.filter((r) => rowsOf.has(r.id));
    // The first run of a stretch started the session, so it is not a resumed run and is never touched. But a stretch
    // whose session began before the repair's scope (BOS-3272) begins with a resumed run holding the session's inflated
    // total, so that run is re-priced with the others.
    const firstStartedIt = !startedBeforeScope.has(session) && rowsOf.has(stretchRuns[0]!.id);
    // A session that really started inside the scope needs at least one resumed run to hold an excess; a session begun
    // before it may show as few as one in-scope run (the one whose figure already holds the total), so it is not skipped.
    if (firstStartedIt && rows.length < 2) continue;
    if (rows.length === 0) continue;
    // The repair judges a session by its runs, not just the rows before the fix: a first resumed run whose figure already
    // holds the session's total is lowered from its own tokens, so the stretch must not be skipped for that case.
    const trueCosts = trueSessionCosts(stretchRuns, rowsOf, firstStartedIt, startedBeforeScope.has(session));
    if (!trueCosts) continue;
    for (const run of rows.slice(firstStartedIt ? 1 : 0)) {
      const runRows = rowsOf.get(run.id) ?? [];
      const before = sumMicros(runRows);
      const after = trueCosts.get(run.id) ?? before;
      // The repair only brings a figure down: a share above what the run is recorded as holding is not an excess.
      if (after >= before) continue;
      const priced = listPriceFor(run.model) !== null && (run.input || run.output || run.cacheRead || run.cacheWrite) > 0;
      out.push({ run, session, change: { rows: runRows, before, after, afterOf: splitRunMicros(runRows, after) }, tokenPriced: priced });
    }
  }
  return out;
}

/** The month (UTC) a row falls in, YYYY-MM. */
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

/**
 * Re-prices the runs a reopened session inflated, and reports the per-month figures either way. With `dryRun` (the
 * default) nothing is written. Running it again changes nothing: rows it changed carry cost_micros_recorded, so they
 * are out of scope.
 */
export async function repriceResumedSessions(db: Db, opts: { dryRun?: boolean; months?: readonly string[] } = {}): Promise<RepairReport> {
  const months = opts.months ?? REPAIR_MONTHS;
  const { rows, rowsOf, stretches, startedBeforeScope } = await rowsInScope(db, months);
  const planned = planChanges(stretches, rowsOf, startedBeforeScope);
  // not state: locals of this one repriceResumedSessions call, dropped when it returns.
  // A run's corrected figure is split across its rows (BOS-3348): the live write, the dry run's month/project totals and
  // the token-priced figure all read this one per-row map, so a run with more than one row never sums above its total.
  const newMicros = new Map<string, number>();
  for (const p of planned) for (const [rowId, micros] of p.change.afterOf) newMicros.set(rowId, micros);
  const projectName = new Map<string, string>(); // not state: a local of this call.
  for (const p of await db.select({ id: projects.id, name: projects.name }).from(projects)) projectName.set(p.id, p.name);

  // A month's figures cover the whole month, as the page shows them: every row as recorded, then the corrected total
  // (the rows the repair changes at their new size). Per project the same, so the "within the bounds" check can name it.
  // not state: see aboves, locals of this call.
  const projectTotals = new Map<string | null, RepairProject>();
  for (const row of rows) {
    const p = projectTotals.get(row.projectId) ?? { projectId: row.projectId, project: (row.projectId && projectName.get(row.projectId)) || "No project", recordedMicros: 0, tokenPricedMicros: 0 };
    p.recordedMicros += row.micros;
    p.tokenPricedMicros += newMicros.get(row.id) ?? row.micros;
    projectTotals.set(row.projectId, p);
  }
  // not state: see aboves, locals of this call.
  const monthTotals = new Map<string, CostMonth>();
  for (const [month, t] of await monthTotalsOf(db, months)) monthTotals.set(month, t);
  for (const p of planned) {
    for (const row of p.change.rows) {
      const month = monthOf(row.occurredAt);
      const m = monthTotals.get(month) ?? { month, recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 };
      m.correctedMicros += p.change.afterOf.get(row.id)! - row.micros;
      m.rows += 1;
      monthTotals.set(month, m);
    }
  }
  // The token-priced total is the corrected total wherever the token price agrees; where it does not, it is reported.
  for (const [month, t] of await tokenPricedByMonth(db, months, newMicros)) {
    const m = monthTotals.get(month);
    if (m) m.tokenPricedMicros = t;
  }

  const runsChanged = planned.length;
  const rowsChanged = planned.reduce((n, p) => n + p.change.rows.length, 0);
  if (!opts.dryRun) {
    // The spare column is written by the same UPDATE, so undoing is one statement: cost_micros = cost_micros_recorded.
    // The guard on the spare column keeps a second run of the repair from touching a row it already changed.
    for (const p of planned) {
      for (const row of p.change.rows) {
        await db.update(costEvents).set({ costMicros: p.change.afterOf.get(row.id)!, costMicrosRecorded: row.micros }).where(and(eq(costEvents.id, row.id), sql`${costEvents.costMicrosRecorded} is null`));
      }
    }
  }
  return assembleReport(months, monthTotals, planned, projectTotals, runsChanged, rowsChanged, !!opts.dryRun);
}

/** The report repriceResumedSessions returns, built from what the scan found and either the live rows' change or the stored figures. */
function assembleReport(
  months: readonly string[],
  monthTotals: Map<string, CostMonth>,
  planned: Array<{ run: RunRow; session: string; change: Change; tokenPriced: boolean }>,
  projectTotals: Map<string | null, RepairProject>,
  runsChanged: number,
  rowsChanged: number,
  dryRun: boolean,
): RepairReport {
  const monthsOut = months.map((m) => {
    const t = monthTotals.get(m);
    return { month: m, recordedMicros: t?.recordedMicros ?? 0, correctedMicros: t?.correctedMicros ?? 0, tokenPricedMicros: t?.tokenPricedMicros ?? 0, rows: t?.rows ?? 0 };
  });
  const projectsOut = [...projectTotals.values()].sort((a, b) => b.recordedMicros - a.recordedMicros);
  return {
    cutoff: RESUME_FIX_CUTOFF.toISOString(),
    dryRun,
    months: monthsOut,
    monthsRecordedMicros: monthsOut.reduce((n, m) => n + m.recordedMicros, 0),
    monthsCorrectedMicros: monthsOut.reduce((n, m) => n + m.correctedMicros, 0),
    monthsTokenPricedMicros: monthsOut.reduce((n, m) => n + m.tokenPricedMicros, 0),
    runsChanged,
    rowsChanged,
    runs: planned.map((p) => ({ runId: p.run.id, acpSessionId: p.session, model: p.run.model, tokenPriced: p.tokenPriced, recordedMicros: p.change.before, correctedMicros: p.change.after })),
    projects: projectsOut,
  };
}

/**
 * Step 0: the data checks the ticket asks for. A run should hold one cost row per run.cost event it sent, but the
 * page counts rows and the run history sums them, so two rows for one run count twice and none counts nothing; and a
 * row with no run is read by the page as work with no ticket. Mismatches (a row's company or funding source differing
 * from its run's) are listed because the page joins through the run. All of it is read-only.
 */
export async function costRowAudit(db: Db): Promise<CostRowAudit> {
  // BOS-4258: group the cost rows by run_id before the join to runs, not after. On a live database the join-first form
  // hashed every cost row against runs before grouping, which is what pushed the readout past the browser's timeout;
  // grouping first (a cheap aggregate over cost_events(run_id)) makes the join touch only the runs that really have more
  // than one row.
  const dupeTotals = db
    .select({ runId: costEvents.runId, rows: sql<number>`count(*)::int`.as("rows"), micros: sql<string>`sum(${costEvents.costMicros})`.as("micros"), largest: sql<string>`max(${costEvents.costMicros})`.as("largest") })
    .from(costEvents)
    .where(isNotNull(costEvents.runId))
    .groupBy(costEvents.runId)
    .having(sql`count(*) > 1`)
    .as("dupe_totals");
  const dupes = await db
    .select({ runId: dupeTotals.runId, rows: dupeTotals.rows, micros: dupeTotals.micros, largest: dupeTotals.largest, ticketId: runsTable.ticketId, startedAt: runsTable.startedAt })
    .from(dupeTotals)
    .innerJoin(runsTable, eq(runsTable.id, dupeTotals.runId));
  const ticketIds = [...new Set(dupes.map((d) => d.ticketId).filter((id): id is string => !!id))];
  // not state: a lookup local of this one audit call.
  const ticketProject = new Map<string, string>();
  if (ticketIds.length) for (const t of await db.select({ id: tickets.id, projectId: tickets.projectId }).from(tickets).where(inArray(tickets.id, ticketIds))) if (t.projectId) ticketProject.set(t.id, t.projectId);
  const orphans = await db
    .select({ id: costEvents.id, micros: costEvents.costMicros, occurredAt: costEvents.occurredAt, company: sql<string | null>`(select name from companies where companies.id = ${costEvents.companyId})`, fundingSource: fundingSources.name, agentId: costEvents.agentId })
    .from(costEvents)
    .leftJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
    .where(isNull(costEvents.runId))
    .orderBy(desc(costEvents.occurredAt))
    .limit(200);
  const mismatch = await db
    .select({ id: costEvents.id, runCompany: runsTable.companyId, rowCompany: costEvents.companyId, runSource: runsTable.fundingSourceId, rowSource: costEvents.fundingSourceId })
    .from(costEvents)
    .innerJoin(runsTable, eq(runsTable.id, costEvents.runId))
    .where(and(sql`${runsTable.companyId} <> ${costEvents.companyId} or (${runsTable.fundingSourceId} is not null and ${runsTable.fundingSourceId} <> ${costEvents.fundingSourceId})`))
    .limit(200);
  const [orphanTotals] = await db.select({ rows: sql<number>`count(*)::int`, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(isNull(costEvents.runId));
  return {
    duplicateRuns: dupes.map((d) => ({ runId: d.runId!, rows: Number(d.rows), micros: Number(d.micros), largestMicros: Number(d.largest), projectId: d.ticketId ? (ticketProject.get(d.ticketId) ?? null) : null, ticketId: d.ticketId, startedAt: d.startedAt?.toISOString() ?? null })),
    duplicateRowCount: dupes.length,
    orphanRows: orphans.map((o) => ({ id: o.id, micros: o.micros, occurredAt: o.occurredAt.toISOString(), company: o.company, fundingSource: o.fundingSource, agentId: o.agentId })),
    orphanRowCount: Number(orphanTotals?.rows ?? 0),
    orphanMicros: Number(orphanTotals?.micros ?? 0),
    mismatchedRows: mismatch.map((m) => ({ id: m.id, runCompany: m.runCompany, rowCompany: m.rowCompany, runSource: m.runSource, rowSource: m.rowSource })),
    mismatchedRowCount: mismatch.length,
  };
}

/** Each named month's rows as they stand (recorded), with the row count, over the whole month. */
export async function monthTotalsOf(db: Db, months: readonly string[]): Promise<Map<string, CostMonth>> {
  // not state: built and returned by this call.
  const out = new Map<string, CostMonth>();
  const rows = await db
    .select({ micros: costEvents.costMicros, occurredAt: costEvents.occurredAt })
    .from(costEvents)
    .where(sql`date_trunc('month', ${costEvents.occurredAt} at time zone 'UTC') = any(array[${sql.join(months.map((m) => sql`${`${m}-01`}::date`), sql`, `)}])`);
  for (const r of rows) {
    const month = monthOf(r.occurredAt);
    const m = out.get(month) ?? { month, recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 };
    m.recordedMicros += r.micros;
    m.correctedMicros += r.micros;
    out.set(month, m);
  }
  for (const month of months) if (!out.has(month)) out.set(month, { month, recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 });
  return out;
}

/** Each named month's token-priced total: at list price where the model has a price and the run reported tokens, as recorded otherwise. */
export async function tokenPricedByMonth(db: Db, months: readonly string[], corrected: Map<string, number> = new Map()): Promise<Map<string, number>> {
  // not state: built and returned by this call.
  const out = new Map<string, number>();
  const rows = await db
    .select({ id: costEvents.id, micros: costEvents.costMicros, model: costEvents.model, runId: costEvents.runId, occurredAt: costEvents.occurredAt, input: runsTable.inputTokens, output: runsTable.outputTokens, cacheRead: runsTable.cachedReadTokens, cacheWrite: runsTable.cachedWriteTokens })
    .from(costEvents)
    .leftJoin(runsTable, eq(runsTable.id, costEvents.runId))
    .where(sql`date_trunc('month', ${costEvents.occurredAt} at time zone 'UTC') = any(array[${sql.join(months.map((m) => sql`${`${m}-01`}::date`), sql`, `)}])`);
  for (const r of rows) {
    // A run's rows are token-priced when its model has a price and it reported tokens; a row the repair has just
    // changed is priced at its new size (the corrected figures), so a dry run reports what applying it would show.
    // A row the repair would change is never priced again from tokens: the repair already prices it, and pricing a
    // cached session's replayed history here would overstate the month (a dry run then misses the bounds).
    const atNew = r.id !== undefined ? corrected.get(r.id) : undefined;
    const expected = atNew === undefined && r.runId ? expectedCostMicros(r.model, { input: Number(r.input ?? 0), output: Number(r.output ?? 0), cacheRead: Number(r.cacheRead ?? 0), cacheWrite: Number(r.cacheWrite ?? 0) }) : null;
    const month = monthOf(r.occurredAt);
    out.set(month, (out.get(month) ?? 0) + (expected ? expected.lo : (atNew ?? r.micros)));
  }
  return out;
}

/** A quota sample the bug inflated: its observed level against what the same session's real cost says it was. */
export type QuotaFix = { id: string; fundingSourceId: string; window: string; clearedAt: Date; observedAt: string; current: number; fixed: number };

/**
 * The resumed-session bug also wrote the quota bars wrong (BOS-3206). On the first prompt of a resumed run the agent
 * tool hands over the session's cumulative figures: the whole plan window's use so far, and the session's whole earlier
 * cost. The runner took that history as the run's work, so for a resumed run that reused its session's funding source it
 * wrote a quota sample at the history's level (above what the run really reached), and the peak summary was raised to it
 * and never lowered. This lowers such a sample, and the summary it raised, to the run's real figure: the session's
 * recorded total minus its earlier runs' (the same subtraction the cost repair uses). `clearedAt` is when the adapter
 * began reporting straight away (the cutoff, with a day's allowance for a container still on the old code). It never
 * raises a sample, and skips a run whose adapter never reported while the load was replayed.
 */
export async function refundQuotaHolds(db: Db, opts: { dryRun?: boolean } = {}): Promise<{ dryRun: boolean; fixes: QuotaFix[]; samplesChanged: number; summariesLowered: number }> {
  // Once the one-time correction has applied, every sample it could fix is already repaired (its old level kept in
  // utilization_recorded, the guard below), so a later dry run always finds no fixes. Skip the whole scan (BOS-4258): the
  // readout page asks this on every open, and on a live database the scan of every subscription cost event before the
  // cutoff plus the resumed-event read is what made the panel time out. A repair run (dryRun false) only happens before
  // the done marker is written, so it is never skipped here.
  const [done] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, COST_REPAIR_DONE));
  if (done) return { dryRun: !!opts.dryRun, fixes: [], samplesChanged: 0, summariesLowered: 0 };
  // A run that reopened its session: its own "resumed" update with mode "load", and whether a usage update came while
  // that load was still replaying (an adapter that reported history then; such a run's first sample can't be trusted).
  const resumed = await db
    .select({ payload: runnerEvents.payload, at: runnerEvents.occurredAt })
    .from(runnerEvents)
    // BOS-4258: only events before the cutoff can belong to an inflated sample (`clearedAt` is when the adapter stopped
    // replaying history); the time bound lets the runner_events_type_time index answer this as a small range scan on a
    // live database that has 60 days of events, instead of scanning the whole table on every open of the owner's panel.
    .where(and(eq(runnerEvents.type, "run.update"), lt(runnerEvents.occurredAt, QUOTA_CLEARED), sql`${runnerEvents.payload}->'update'->>'kind' = 'resumed'`, sql`${runnerEvents.payload}->'update'->>'mode' = 'load'`));
  // not state: locals of this one refundQuotaHolds call.
  const loadedAt = new Map<string, { at: Date }>();
  for (const r of resumed) {
    const id = (r.payload as { runId?: string } | null)?.runId;
    if (!id) continue;
    const seen = loadedAt.get(id);
    if (!seen || r.at < seen.at) loadedAt.set(id, { at: r.at });
  }
  const candidates = await db
    .select({
      runId: costEvents.runId,
      sessionId: runsTable.acpSessionId,
      fundingSourceId: costEvents.fundingSourceId,
      recordedMicros: sql<string>`sum(${costEvents.costMicros})`,
    })
    .from(costEvents)
    .innerJoin(runsTable, eq(runsTable.id, costEvents.runId))
    .innerJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
    .where(and(eq(fundingSources.kind, "subscription"), lt(runsTable.startedAt, QUOTA_CLEARED)))
    .groupBy(costEvents.runId, runsTable.acpSessionId, costEvents.fundingSourceId);
  // Nothing to look at once the correction has run: every sample it could fix is done, so skip the per-run reads below
  // (BOS-3415: the readout page asks this on every request, and it must answer at once).
  if (candidates.length === 0) return { dryRun: !!opts.dryRun, fixes: [], samplesChanged: 0, summariesLowered: 0 };
  const fixes: QuotaFix[] = [];
  let summariesLowered = 0;
  // not state: see aboves, locals of this call.
  const loweredPeaks = new Set<string>();
  for (const c of candidates) {
    if (!c.runId || !c.sessionId) continue;
    const load = loadedAt.get(c.runId);
    if (!load) continue;
    const [sessionRuns, sessionCosts, samples] = await Promise.all([
      db
        .select({ id: runsTable.id, startedAt: runsTable.startedAt })
        .from(runsTable)
        .where(and(eq(runsTable.acpSessionId, c.sessionId), gte(runsTable.startedAt, QUOTA_WINDOW_START)))
        .orderBy(asc(runsTable.startedAt)),
      db
        .select({ runId: costEvents.runId, micros: sql<string>`sum(${costEvents.costMicros})` })
        .from(costEvents)
        .innerJoin(runsTable, eq(runsTable.id, costEvents.runId))
        .where(and(eq(runsTable.acpSessionId, c.sessionId), gte(runsTable.startedAt, QUOTA_WINDOW_START)))
        .groupBy(costEvents.runId),
      db
        .select({ id: quotaSamples.id, window: quotaSamples.window, utilization: quotaSamples.utilization, recorded: quotaSamples.utilizationRecorded, observedAt: quotaSamples.observedAt, resetsAt: quotaSamples.resetsAt })
        .from(quotaSamples)
        .where(and(eq(quotaSamples.fundingSourceId, c.fundingSourceId), gte(quotaSamples.observedAt, load.at), lt(quotaSamples.observedAt, QUOTA_CLEARED)))
        .orderBy(asc(quotaSamples.observedAt)),
    ]);
    if (samples.length === 0) continue;
    const firstSample = samples[0]!;
    // Already repaired: the sample keeps the level it held in utilization_recorded, so a second run must not lower it
    // again (undone by putting utilization_recorded back).
    if (firstSample.recorded !== null) continue;
    // The same window's level just before the session loaded: the sample the inflated one stepped up from.
    const [prior] = await db
      .select({ utilization: quotaSamples.utilization })
      .from(quotaSamples)
      .where(and(eq(quotaSamples.fundingSourceId, c.fundingSourceId), eq(quotaSamples.window, firstSample.window), lt(quotaSamples.observedAt, load.at)))
      .orderBy(desc(quotaSamples.observedAt))
      .limit(1);
    if (prior && prior.utilization >= firstSample.utilization) continue;
    // The session's real total: every run of it in the window, re-priced with the same subtraction the cost repair uses.
    const costs = new Map(sessionCosts.map((s) => [s.runId, Number(s.micros)]));
    const totalRecorded = [...costs.values()].reduce((a, b) => a + b, 0);
    if (totalRecorded <= 0) continue;
    const before = sessionRuns.filter((r) => r.startedAt < load.at).reduce((n, r) => n + (costs.get(r.id) ?? 0), 0);
    const runShare = Math.max(0, Math.min(1, (totalRecorded - before) / totalRecorded));
    const fixed = firstSample.utilization * runShare;
    if (fixed >= firstSample.utilization - 1e-6) continue;
    fixes.push({ id: firstSample.id, fundingSourceId: c.fundingSourceId, window: firstSample.window, clearedAt: QUOTA_CLEARED, observedAt: firstSample.observedAt.toISOString(), current: firstSample.utilization, fixed });
    if (opts.dryRun) continue;
    // The lowering keeps the old level in the spare column in the same UPDATE, so it can be undone and a second run
    // (the guard on utilization_recorded above) leaves it alone. A peak summary a later week raised to the same level
    // is lowered to the repaired figure too, with its old peak kept the same way.
    const key = `${c.fundingSourceId}|${firstSample.window}`;
    await db.transaction(async (tx) => {
      await tx.update(quotaSamples).set({ utilization: fixed, utilizationRecorded: firstSample.utilization }).where(and(eq(quotaSamples.id, firstSample.id), isNull(quotaSamples.utilizationRecorded)));
      // The same step-up in the later samples of this stretch on this source (it changes only when usage does).
      for (const s of samples.slice(1)) {
        const level = fixed + (s.utilization - firstSample.utilization);
        if (level < (s.recorded ?? s.utilization)) await tx.update(quotaSamples).set({ utilization: level, utilizationRecorded: s.recorded ?? s.utilization }).where(and(eq(quotaSamples.id, s.id), isNull(quotaSamples.utilizationRecorded)));
      }
      // The peak summary for the window was raised to the inflated level and never lowered: bring it down to the
      // repaired sample (it keeps the peak of every later week it was raised for).
      if (!loweredPeaks.has(key)) {
        loweredPeaks.add(key);
        await tx
          .update(fundingWindowSummaries)
          .set({ peakUtilization: sql`least(${fundingWindowSummaries.peakUtilization}, ${fixed})`, peakUtilizationRecorded: sql`${fundingWindowSummaries.peakUtilization}` })
          .where(and(eq(fundingWindowSummaries.fundingSourceId, c.fundingSourceId), eq(fundingWindowSummaries.window, firstSample.window), gte(fundingWindowSummaries.peakUtilization, fixed), isNull(fundingWindowSummaries.peakUtilizationRecorded)));
        summariesLowered += 1;
      }
    });
  }
  return { dryRun: !!opts.dryRun, fixes, samplesChanged: fixes.length, summariesLowered };
}

/** The settings key that marks the one-time correction as done, so a restart never re-runs it. */
export const COST_REPAIR_DONE = "cost_repair_3206";
/**
 * The settings key that marks a correction held back by the bounds check, with the figure it saw. A skip is a human
 * decision, so the marker stops a restart re-running the three full scans on every leader promotion until someone acts.
 * Deleting this row alone does not release the correction: the figure is still outside the code's bounds, so the next
 * start would hold again. It is released by the owner's "apply anyway" (see COST_REPAIR_APPROVED). Live steps undo it too.
 */
export const COST_REPAIR_HELD = "cost_repair_3206_held";
/**
 * The settings key that records the owner's "apply anyway" on a held correction (BOS-3206 review, infra round 3). A
 * held correction cannot be un-held by deleting the marker, because the figure is still outside the code's bounds: an
 * owner who has looked at it records the figure they accept here, and the next start applies the correction at that
 * figure instead of holding again. The owner-only route POST /api/projects/:id/cost-repair/apply writes it; a run that
 * applies clears it.
 */
export const COST_REPAIR_APPROVED = "cost_repair_3206_apply_anyway";
/**
 * The dry run's figures, written when the correction is done or held (BOS-3415). A completed correction never changes
 * again, so the readout page shows these instead of re-running repriceResumedSessions over every October and November
 * cost row on each request, which took minutes on the live database and never answered.
 */
export const COST_REPAIR_FIGURES = "cost_repair_3206_figures";

type StoredQuota = { dryRun: boolean; fixes: QuotaFix[]; samplesChanged: number; summariesLowered: number };
type StoredFigures = { at?: string; months?: CostMonth[]; runsChanged?: number; rowsChanged?: number; runs?: RepricedRun[]; projects?: RepairProject[]; audit?: CostRowAudit; quota?: StoredQuota };

/**
 * The figures the readout serves, written once when the correction is done or held (BOS-3415). A correction that has
 * already passed that point on a server upgraded to this code has its done/held marker but no figures row: there the
 * marker carries enough to fill one in (both it and the dry run's report name the months; the done marker carries the
 * applied counts and the held marker its November figure), so the page never falls back to the minutes-long dry run.
 * Returns null when there is no marker, so the caller knows a fresh dry run is still needed.
 */
async function storedFigures(db: Db): Promise<StoredFigures | null> {
  const [figures] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_FIGURES));
  if (figures?.value) return figures.value as StoredFigures;
  const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_DONE));
  const [held] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
  const marker = (done ?? held)?.value as { at?: string; months?: CostMonth[] } | undefined;
  // No marker means the correction has not run yet: only then does the page need a fresh dry run.
  if (!marker?.months) return null;
  return { at: marker.at, months: marker.months, runsChanged: 0, rowsChanged: 0, runs: [], projects: [] };
}

/** What the readout shows for the dry run: the stored figures when the correction has run, else a fresh dry run. */
export async function repairReadout(db: Db, months?: readonly string[]): Promise<{ report: RepairReport; figuresAt: string | null }> {
  const asked = months ?? [...REPAIR_MONTHS];
  const v = await storedFigures(db);
  // The stored run names which months its figure covers: a request for another month (or every month) still needs a dry run.
  const covers = !!v?.months && asked.every((m) => v.months!.some((x) => x.month === m));
  if (v?.months && covers) {
    const monthsOut = asked.map((m) => v.months!.find((x) => x.month === m) ?? { month: m, recordedMicros: 0, correctedMicros: 0, tokenPricedMicros: 0, rows: 0 });
    const sums = (k: "recordedMicros" | "correctedMicros" | "tokenPricedMicros") => monthsOut.reduce((n, m) => n + m[k], 0);
    // The stored report is for exactly the months it names; a request for them alone shows it as it was written.
    return {
      report: {
        cutoff: RESUME_FIX_CUTOFF.toISOString(),
        dryRun: true,
        months: monthsOut,
        monthsRecordedMicros: sums("recordedMicros"),
        monthsCorrectedMicros: sums("correctedMicros"),
        monthsTokenPricedMicros: sums("tokenPricedMicros"),
        runsChanged: v.runsChanged ?? 0,
        rowsChanged: v.rowsChanged ?? 0,
        runs: v.runs ?? [],
        projects: v.projects ?? [],
      },
      figuresAt: v.at ?? null,
    };
  }
  return { report: await repriceResumedSessions(db, { dryRun: true, months: asked }), figuresAt: null };
}

/**
 * The stored step-0 audit and quota check, or null when they have not been computed yet (BOS-4268). The readout reads
 * this and never scans: the startup backfill (backfillReadoutExtras) computes and stores them off the request path, so
 * the owner's open only ever reads a row. A null answer is "not ready yet", not a reason to scan inside the request:
 * when the figures are not computed yet, the panel shows the audit as not ready rather than paying for the full scans.
 */
export async function storedReadoutExtras(db: Db): Promise<{ audit: CostRowAudit; quota: StoredQuota } | null> {
  const stored = await storedFigures(db);
  if (stored?.audit && stored.quota) return { audit: stored.audit, quota: stored.quota };
  return null;
}

/**
 * Computes the readout's step-0 audit and quota check and stores them on the figures row (BOS-4258). Both scan the whole
 * cost and runner-event tables, so this is never called inside a request: runCostRepairOnce calls it at server start, and
 * it is called once more on its own shortly after start (main.ts) so a database whose store failed at start, or whose
 * figures were written by an older build without them (BOS-3415), gets them without the owner's open ever scanning.
 *
 * It only runs once the correction has a done or held marker (its figures are stable then) and has never computed them:
 * - no marker at all (the correction has not run): nothing to store yet; -1 means "not applicable", so a caller stops.
 * - a stored row already carries them: nothing to do; returns 0.
 * Otherwise it computes the two scans and writes them next to the figures. Returns 1 when it wrote them, so the caller
 * knows the store is fresh and does not retry.
 */
export async function backfillReadoutExtras(db: Db): Promise<number> {
  const stored = await storedFigures(db);
  if (!stored) return -1;
  if (stored.audit && stored.quota) return 0;
  const [audit, quota] = await Promise.all([costRowAudit(db), refundQuotaHolds(db, { dryRun: true })]);
  // Fill in from the done/held marker's stored figures (storedFigures fills one in from the marker when there is no
  // figures row), so the report's months and the two scans stay one row under COST_REPAIR_FIGURES.
  const next: StoredFigures = { ...stored, audit, quota };
  await db
    .insert(settings)
    .values({ key: COST_REPAIR_FIGURES, value: next })
    .onConflictDoUpdate({ target: settings.key, set: { value: next } });
  return 1;
}

/** The November token-priced total BOS-3205 expects; the dry run outside it means the price assumption is wrong. */
export const NOVEMBER_BOUNDS = { lo: 10_000_000_000, hi: 25_000_000_000 } as const;

/** A raise of Boss Man's own alert, as the alert ladder takes it (alert-ladder.ts). */
export type RepairAlert = (input: Record<string, unknown>) => Promise<unknown>;

/**
 * The one-time correction, run once after this ships (BOS-3206). It checks a setting and does nothing if it is set, so
 * however many times the server starts it repairs the past rows once. The dry run's figures go to the log first, so the
 * CEO and the owner can read recorded against corrected against token-priced in the server log; then the correction is
 * applied, and only ever lowers a figure (see repriceResumedSessions). The marker is written by the same database the
 * rows are, so a standby and a leader can never both apply it twice. Never throws: a failure leaves the marker unset and
 * the next start tries again. Returns what it did (whether it applied, and the counts) so the owner's apply route can
 * tell an applied correction from a held or failed one.
 *
 * A skip is never silent (BOS-3206 review, infra round 2). If November's token-priced total falls outside the BOS-3205
 * bounds the whole correction is held: a held marker (with the figure it saw) is written so a restart does not re-scan
 * on every leader promotion, and one CEO card is raised naming the figure. The owner releases it through the owner-only
 * route POST /api/projects/:id/cost-repair/apply, which records the figure they accept so the next start applies it;
 * deleting the held marker alone would only hold again. Without an `alert`, the card is only logged.
 */
export async function runCostRepairOnce(db: Db, log: (message: string) => void = (m) => console.warn(m), alert?: RepairAlert): Promise<{ applied: boolean; runsChanged: number; rowsChanged: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_DONE));
    if (done) {
      // BOS-4258/BOS-4268: a server corrected before this shipped has its done marker but a figures row with no
      // audit/quota. Backfill them here at start (off the request path), so the owner's open after the deploy reads the
      // stored row instead of running the two full scans inside its 30 s request.
      await backfillReadoutExtras(db).catch((err) => log(`cost repair (BOS-4268) readout backfill failed, will try again shortly: ${err instanceof Error ? err.message : String(err)}`));
      return { applied: false, runsChanged: 0, rowsChanged: 0 };
    }
    // Held by the bounds check: no re-scan until someone acts (the review asked for this, so a skip is not three full
    // scans at every promotion). The owner's "apply anyway" marker releases it (a held correction cannot be un-held by
    // code, because the figure is still outside the bounds); otherwise the held marker stands and the CEO card stays open.
    const [held] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
    if (held) {
      const [approved] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_APPROVED));
      if (!approved) {
        log(`cost repair (BOS-3206) held since ${(held.value as { at?: string }).at ?? "an earlier start"} (November token-priced $${((held.value as { novMicros?: number }).novMicros ?? 0) / 1e6}). The owner can apply it anyway through the owner-only apply route, or it stays held.`);
        // BOS-4258/BOS-4268: the held figures may predate the audit/quota being stored; backfill them at start so the
        // readout serves them rather than scanning inside the owner's request.
        await backfillReadoutExtras(db).catch((err) => log(`cost repair (BOS-4268) readout backfill failed, will try again shortly: ${err instanceof Error ? err.message : String(err)}`));
        return { applied: false, runsChanged: 0, rowsChanged: 0 };
      }
      log(`cost repair (BOS-3206) applying the held correction anyway: the owner accepted the figure at $${(((approved.value as { novMicros?: number }).novMicros) ?? 0) / 1e6}.`);
    }
    const dry = await repriceResumedSessions(db, { dryRun: true });
    const months = dry.months.map((m) => `${m.month}: recorded $${(m.recordedMicros / 1e6).toFixed(2)}, token-priced $${(m.tokenPricedMicros / 1e6).toFixed(2)}, corrected $${(m.correctedMicros / 1e6).toFixed(2)} over ${m.rows} rows`).join("; ");
    log(`cost repair (BOS-3206) dry run: ${dry.runsChanged} runs, ${dry.rowsChanged} rows to change. ${months}`);
    // A bad price assumption must not be written before anyone can see it: if November's token-priced total falls
    // outside the BOS-3205 bounds, hold the whole correction, record the figure, and tell the CEO.
    const novTotal = dry.months.find((m) => m.month === "2026-11")?.tokenPricedMicros ?? 0;
    // An owner who looked at a held figure and chose "apply anyway" has settled the bounds question for this correction.
    const [approved] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_APPROVED));
    if (!approved && (novTotal < NOVEMBER_BOUNDS.lo || novTotal > NOVEMBER_BOUNDS.hi)) {
      const at = new Date().toISOString();
      log(`cost repair (BOS-3206) held: November token-priced total $${(novTotal / 1e6).toFixed(2)} is outside $${(NOVEMBER_BOUNDS.lo / 1e6).toFixed(0)}-$${(NOVEMBER_BOUNDS.hi / 1e6).toFixed(0)}; nothing was changed.`);
      await db.insert(settings).values({ key: COST_REPAIR_HELD, value: { at, novMicros: novTotal, months: dry.months } }).onConflictDoNothing();
      // The readout page reads these instead of re-running the dry run on every request (BOS-3415): the figures never change.
      // The step-0 audit and quota check are stored too (BOS-4258), so the panel never scans the cost tables on open.
      const [audit, quota] = await Promise.all([costRowAudit(db), refundQuotaHolds(db, { dryRun: true })]);
      const heldFigures = { at, months: dry.months, runsChanged: dry.runsChanged, rowsChanged: dry.rowsChanged, runs: dry.runs, projects: dry.projects, audit, quota };
      await db.insert(settings).values({ key: COST_REPAIR_FIGURES, value: heldFigures }).onConflictDoUpdate({ target: settings.key, set: { value: heldFigures } });
      await raiseHeldAlert(db, { novMicros: novTotal, at, runsChanged: dry.runsChanged, rowsChanged: dry.rowsChanged }, log, alert);
      return { applied: false, runsChanged: 0, rowsChanged: 0 };
    }
    const applied = await repriceResumedSessions(db, { dryRun: false });
    const quota = await refundQuotaHolds(db, { dryRun: false });
    log(`cost repair (BOS-3206) applied: ${applied.runsChanged} runs, ${applied.rowsChanged} rows; ${quota.samplesChanged} quota samples lowered.`);
    // The readout page reads these instead of re-running the dry run on every request (BOS-3415). Written before the
    // done marker: the page and the repair always need it, so losing it to a crash here would otherwise mean minutes of
    // scans again. Upsert: a correction applied from a held marker already has that hold's figures stored (they list the
    // rows still "to change"), so they are replaced. The page keeps showing the report as planned (dryRun true, the
    // dry run's row counts and per-run corrections), so the owner still reads what the correction was; the rows are now
    // corrected, so no new dry run would see it, and nothing in the report claims otherwise.
    // The step-0 audit and quota check are stored too (BOS-4258), so the panel never scans the cost tables on open. The
    // quota was just applied above, so its dry-run answer is known without another scan: no fixes left to show.
    const quotaDone = { dryRun: true, fixes: [], samplesChanged: 0, summariesLowered: 0 };
    const auditDone = await costRowAudit(db);
    const figuresValue = { at: new Date().toISOString(), months: dry.months, runsChanged: dry.runsChanged, rowsChanged: dry.rowsChanged, runs: dry.runs, projects: dry.projects, audit: auditDone, quota: quotaDone };
    await db.insert(settings).values({ key: COST_REPAIR_FIGURES, value: figuresValue }).onConflictDoUpdate({ target: settings.key, set: { value: figuresValue } });
    // The correction is done: both the held marker and the owner's approval are spent, so the held card's closer sees
    // nothing waiting. Written before the done marker so a crash between them re-runs (harmless: the rows are out of scope).
    await db.delete(settings).where(inArray(settings.key, [COST_REPAIR_HELD, COST_REPAIR_APPROVED]));
    await db.insert(settings).values({ key: COST_REPAIR_DONE, value: { at: new Date().toISOString(), runsChanged: applied.runsChanged, rowsChanged: applied.rowsChanged, months: dry.months } }).onConflictDoNothing();
    return { applied: true, runsChanged: applied.runsChanged, rowsChanged: applied.rowsChanged };
  } catch (err) {
    log(`cost repair (BOS-3206) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, runsChanged: 0, rowsChanged: 0 };
  }
}

/**
 * The owner's "apply anyway" on a held correction (BOS-3206 review, infra round 3). A held correction cannot be released
 * by code, because its figure is still outside the bounds; the owner, having looked at it, records the figure they
 * accept in COST_REPAIR_APPROVED and the next start applies the correction at that figure. This only writes the marker
 * (read back in runCostRepairOnce); the owner-only route POST /api/projects/:id/cost-repair/apply calls it. Returns
 * approved: false when there is nothing held to apply.
 */
export async function approveHeldCostRepair(db: Db, now: () => Date = () => new Date()): Promise<{ approved: boolean; novMicros: number | null }> {
  const [held] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
  if (!held) return { approved: false, novMicros: null };
  const novMicros = (held.value as { novMicros?: number }).novMicros ?? null;
  await db
    .insert(settings)
    .values({ key: COST_REPAIR_APPROVED, value: { at: now().toISOString(), novMicros } })
    .onConflictDoUpdate({ target: settings.key, set: { value: { at: now().toISOString(), novMicros } } });
  return { approved: true, novMicros };
}

/**
 * The CEO's card when the bounds check holds the correction back. One card per company, folded by its dedupe key; it
 * closes by itself once the held marker is gone (the owner applying it anyway through the owner-only route, or a later
 * start applying it), so the card's closer is its own costRepairReleased kind: the held marker is gone.
 */
async function raiseHeldAlert(db: Db, held: { novMicros: number; at: string; runsChanged: number; rowsChanged: number }, log: (m: string) => void, alert?: RepairAlert): Promise<void> {
  const usd = (m: number) => `$${(m / 1e6).toFixed(2)}`;
  const cos = await db.select({ id: companies.id }).from(companies);
  for (const c of cos) {
    if (!alert) {
      log(`cost repair (BOS-3206) held for company ${c.id}: no alert hook, the CEO card was not raised.`);
      continue;
    }
    try {
      await alert({
        companyId: c.id,
        kind: "cost_repair_held",
        question: `The one-time correction of the past cost rows (BOS-3206) was held back: November's token-priced total came out at ${usd(held.novMicros)}, outside the $10,000-$25,000 range the analysis expected. Nothing was changed. It would have re-priced ${held.runsChanged} runs (${held.rowsChanged} cost rows). The spend page keeps showing November's recorded figure until this is settled. If the figure is right, the owner releases it through the owner-only action POST /api/projects/:id/cost-repair/apply, which records the figure they accept and applies the correction at once (there is no on-screen button for this yet; it is an API for the owner's session, so an engineer has to run it with the owner's help, or a small follow-up adds a button); if the analysis should change instead, BOS-3206 needs a code ticket. This card closes itself once the correction is applied.`,
        from: "ceo",
        why: "a price assumption that disagrees with the analysis is the CEO's to check, not the owner's",
        dedupeKey: `cost-repair-held:${c.id}`,
        clearWhen: [{ kind: "costRepairReleased", companyId: c.id }],
        context: { type: "question", heldMicros: held.novMicros, heldAt: held.at },
      });
    } catch (err) {
      log(`cost repair (BOS-3206) held for company ${c.id}: raising the CEO card failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

