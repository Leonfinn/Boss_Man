// BOS-3536: what each kind of work cost, per funding source, for one company and window. Read from the same records as runs
// history (`runs` tool, action history): ended runs that started in [from, to), their wake reason (`wakeReasonOf`), and the
// sum of their cost rows. Boss Man's own model calls (BOS-3334) are their cost rows with a caller, in the window by when they
// happened; cost rows with no run and no caller (a run since deleted, or a cost booked by hand) are counted too, as "Not
// itemised", so the section's total is every cost of the company that sits on no ticket.
//
// The kinds come from packages/shared/src/work-kinds.ts. The total is read on its own (grouped by funding source only), so the
// kinds plus "Not itemised" are checked against a figure that was not built from them (the BOS-3472 rule).
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { workKindSpend, type WorkKindSpend, type WorkSpendRow } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { costEvents, fundingSources, runs } from "../db/schema.js";

/**
 * The account that served the run, the same rule as served-account.ts `servedAccount`: its own, else the first account its
 * cost rows were booked to. Null: not recorded.
 */
// Written with the table name in full: in a one-table select drizzle writes `${runs.id}` as a bare "id", which inside the
// sub-select means the sub-select's own row (wakes.id, cost_events.id), not the run.
const servedSource = () =>
  sql<string | null>`coalesce("runs"."funding_source_id", (select ce."funding_source_id" from "cost_events" ce where ce."run_id" = "runs"."id" order by ce."occurred_at" limit 1))`;
/** The same rule as run-wakes.ts `wakeReasonOf` (runs history reads that one), with the table name in full for the reason above. */
const reasonOfRun = () => sql<string | null>`coalesce("runs"."origin", (select w."reason" from "wakes" w where w."run_id" = "runs"."id" limit 1))`;

export async function workKindSpendFor(db: Db, companyId: string, from: Date, to: Date): Promise<WorkKindSpend> {
  const reason = reasonOfRun();
  const onTicket = sql<boolean>`("runs"."ticket_id" is not null)`;
  const source = servedSource();
  const runWhere = and(eq(runs.companyId, companyId), isNotNull(runs.endedAt), sql`${runs.startedAt} >= ${from}`, sql`${runs.startedAt} < ${to}`);
  const callWhere = and(eq(costEvents.companyId, companyId), sql`${costEvents.occurredAt} >= ${from}`, sql`${costEvents.occurredAt} < ${to}`);
  const micros = sql<string>`coalesce(sum(${costEvents.costMicros}), 0)`;

  const [runCounts, runCosts, calls, loose, totalRuns, totalRunCost, names] = await Promise.all([
    // Runs per reason, ticket or not, and the account that served them.
    // Grouped by position: drizzle writes a one-table select's columns unqualified and its GROUP BY qualified, which Postgres
    // does not see as the same expression.
    db.select({ reason, onTicket, source, n: sql<number>`count(*)::int` }).from(runs).where(runWhere).groupBy(sql`1, 2, 3`),
    // Their cost, per the account each cost row was booked to.
    db
      .select({ reason, onTicket, source: costEvents.fundingSourceId, micros })
      .from(runs)
      .innerJoin(costEvents, eq(costEvents.runId, runs.id))
      .where(runWhere)
      .groupBy(sql`1, 2, 3`),
    // Boss Man's own calls.
    db
      .select({ caller: costEvents.caller, source: costEvents.fundingSourceId, n: sql<number>`count(*)::int`, micros })
      .from(costEvents)
      .where(and(callWhere, isNotNull(costEvents.caller)))
      .groupBy(costEvents.caller, costEvents.fundingSourceId),
    // Cost with no run and no caller.
    db
      .select({ source: costEvents.fundingSourceId, micros })
      .from(costEvents)
      .where(and(callWhere, isNull(costEvents.caller), isNull(costEvents.runId)))
      .groupBy(costEvents.fundingSourceId),
    // The total, read on its own: runs with no ticket, per account.
    db.select({ source, n: sql<number>`count(*)::int` }).from(runs).where(and(runWhere, isNull(runs.ticketId))).groupBy(sql`1`),
    db
      .select({ source: costEvents.fundingSourceId, micros })
      .from(runs)
      .innerJoin(costEvents, eq(costEvents.runId, runs.id))
      .where(and(runWhere, isNull(runs.ticketId)))
      .groupBy(costEvents.fundingSourceId),
    db.select({ id: fundingSources.id, name: fundingSources.name }).from(fundingSources),
  ]);

  const rows: WorkSpendRow[] = [
    ...runCounts.map((r) => ({ what: "run" as const, reason: r.reason, onTicket: !!r.onTicket, source: r.source, runs: Number(r.n), costMicros: 0 })),
    ...runCosts.map((r) => ({ what: "run" as const, reason: r.reason, onTicket: !!r.onTicket, source: r.source, runs: 0, costMicros: Number(r.micros) })),
    ...calls.map((r) => ({ what: "call" as const, reason: r.caller, onTicket: false, source: r.source, runs: Number(r.n), costMicros: Number(r.micros) })),
    ...loose.map((r) => ({ what: "loose" as const, reason: null, onTicket: false, source: r.source, runs: 0, costMicros: Number(r.micros) })),
  ];
  const outsideTotals: WorkSpendRow[] = [
    ...totalRuns.map((r) => ({ what: "run" as const, reason: null, onTicket: false, source: r.source, runs: Number(r.n), costMicros: 0 })),
    ...totalRunCost.map((r) => ({ what: "run" as const, reason: null, onTicket: false, source: r.source, runs: 0, costMicros: Number(r.micros) })),
    // Boss Man's calls and loose cost have no ticket by definition: their total is their own rows.
    ...calls.map((r) => ({ what: "call" as const, reason: null, onTicket: false, source: r.source, runs: Number(r.n), costMicros: Number(r.micros) })),
    ...loose.map((r) => ({ what: "loose" as const, reason: null, onTicket: false, source: r.source, runs: 0, costMicros: Number(r.micros) })),
  ];
  // The second group (checks and chasers on tickets) is defined by its kinds: its total is its own rows.
  return workKindSpend({
    from: from.toISOString(),
    to: to.toISOString(),
    rows,
    totals: { outsideTickets: outsideTotals },
    sourceNames: Object.fromEntries(names.map((n) => [n.id, n.name])),
  });
}
