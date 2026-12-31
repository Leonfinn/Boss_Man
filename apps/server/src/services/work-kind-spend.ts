// BOS-3536: what each kind of work cost, per funding source, for one company and window. Read from the same records as runs
// history (`runs` tool, action history): ended runs that started in [from, to), their wake reason (run-wakes.ts
// `wakeReasonOf`: the run's stored origin, else the reason on the wake that started it), and the sum of their cost rows. Boss
// Man's own model calls (BOS-3334) are their cost rows with a caller, in the window by when they happened; cost rows with no
// run and no caller (a run since deleted, or a cost booked by hand) are counted too, as "Not itemised", so the section's
// total is every cost of the company that sits on no ticket.
//
// The kinds come from packages/shared/src/work-kinds.ts. The total is read on its own (runs with no ticket, grouped by
// funding source only), so the kinds plus "Not itemised" are checked against a figure not built from them (the BOS-3472 rule).
//
// One statement: the window's runs are read once (with their reason and account) and their cost rows summed once, then
// grouped several ways. The route is on the hot-path budget (hot-path-budget.test.ts) at live-like volume.
import { sql } from "drizzle-orm";
import { workKindSpend, type WorkKindSpend, type WorkSpendRow } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { fundingSources } from "../db/schema.js";

type Row = { part: "count" | "cost" | "total_count" | "total_cost" | "all_cost" | "call" | "loose"; reason: string | null; on_ticket: boolean | null; source: string | null; n: number | string; micros: number | string; changed_nothing?: number | string; changed_recorded?: number | string; unpriced?: number | string };

export async function workKindSpendFor(db: Db, companyId: string, from: Date, to: Date): Promise<WorkKindSpend> {
  const result = (await db.execute(sql`
    with r0 as materialized (
      select runs.id, runs.origin, runs.ticket_id is not null as on_ticket, runs.funding_source_id as fs, runs.changed_anything, runs.cost_check
        from runs
       where runs.company_id = ${companyId} and runs.ended_at is not null and runs.started_at >= ${from} and runs.started_at < ${to}
    ),
    -- wakeReasonOf's fallback (the reason on a wake that started the run) as one join, not a sub-select per run: per run it
    -- was 10,000 lookups on the hot-path budget's seed (112 ms of 137).
    wr as (
      select distinct on (w.run_id) w.run_id, w.reason from wakes w join r0 on r0.id = w.run_id where r0.origin is null order by w.run_id
    ),
    r as materialized (
      select r0.id, coalesce(r0.origin, wr.reason) as reason, r0.on_ticket, r0.fs, r0.changed_anything, r0.cost_check from r0 left join wr on wr.run_id = r0.id
    ),
    c as materialized (
      select ce.run_id, ce.funding_source_id, sum(ce.cost_micros) as micros, min(ce.occurred_at) as first_at
        from cost_events ce join r on r.id = ce.run_id
       group by ce.run_id, ce.funding_source_id
    ),
    -- The account that served each run (served-account.ts servedAccount): its own, else the first one its cost rows were booked to.
    -- One pass, not a lookup per run: a CTE has no index, and a sub-select into it per run was quadratic.
    fb as (
      select distinct on (c.run_id) c.run_id, c.funding_source_id from c order by c.run_id, c.first_at
    ),
    s as (
      select r.id, r.reason, r.on_ticket, coalesce(r.fs, fb.funding_source_id) as source, r.changed_anything, r.cost_check
        from r left join fb on fb.run_id = r.id
    ),
    calls as (
      select ce.caller, ce.run_id, ce.funding_source_id, ce.cost_micros
        from cost_events ce
       where ce.company_id = ${companyId} and ce.occurred_at >= ${from} and ce.occurred_at < ${to} and ce.run_id is null
    )
    select 'count' as part, reason, on_ticket, source, count(*)::int as n, 0::bigint as micros,
           (count(*) filter (where s.changed_anything is false))::int as changed_nothing,
           (count(*) filter (where s.changed_anything is not null))::int as changed_recorded,
           (count(*) filter (where s.cost_check = 'skipped:no_list_price'))::int as unpriced
      from s group by reason, on_ticket, source
    union all
    select 'cost', r.reason, r.on_ticket, c.funding_source_id, 0, sum(c.micros), 0, 0, 0 from r join c on c.run_id = r.id group by r.reason, r.on_ticket, c.funding_source_id
    union all
    select 'total_count', null, false, source, count(*)::int, 0, 0, 0, 0 from s where not on_ticket group by source
    union all
    select 'total_cost', null, false, c.funding_source_id, 0, sum(c.micros), 0, 0, 0 from r join c on c.run_id = r.id where not r.on_ticket group by c.funding_source_id
    union all
    -- Everything the company spent in the window, ticket work included: the base of "share of all spend".
    select 'all_cost', null, null, c.funding_source_id, 0, sum(c.micros), 0, 0, 0 from c group by c.funding_source_id
    union all
    select 'all_cost', null, null, funding_source_id, 0, sum(cost_micros), 0, 0, 0 from calls group by funding_source_id
    union all
    select 'call', caller, false, funding_source_id, count(*)::int, sum(cost_micros), 0, 0, 0 from calls where caller is not null group by caller, funding_source_id
    union all
    select 'loose', null, false, funding_source_id, 0, sum(cost_micros), 0, 0, 0 from calls where caller is null group by funding_source_id
  `)) as unknown as { rows?: Row[] } | Row[];
  // node-postgres and PGlite both answer db.execute with the rows, but one wraps them.
  const got = Array.isArray(result) ? result : (result.rows ?? []);
  const names = await db.select({ id: fundingSources.id, name: fundingSources.name }).from(fundingSources);

  const rows: WorkSpendRow[] = [];
  const totals: WorkSpendRow[] = [];
  const allSpend: Array<{ source: string | null; costMicros: number }> = [];
  for (const g of got) {
    const fig = { source: g.source, runs: Number(g.n), costMicros: Number(g.micros) };
    if (g.part === "all_cost") allSpend.push(fig);
    else if (g.part === "count")
      rows.push({
        what: "run",
        reason: g.reason,
        onTicket: !!g.on_ticket,
        ...fig,
        changedNothing: Number(g.changed_nothing ?? 0),
        changedRecorded: Number(g.changed_recorded ?? 0),
        unpricedRuns: Number(g.unpriced ?? 0),
      });
    else if (g.part === "cost") rows.push({ what: "run", reason: g.reason, onTicket: !!g.on_ticket, ...fig });
    else if (g.part === "total_count" || g.part === "total_cost") totals.push({ what: "run", reason: null, onTicket: false, ...fig });
    else {
      // Boss Man's calls and cost with no run have no ticket by definition: they are both parts and their own total.
      const row: WorkSpendRow = { what: g.part === "call" ? "call" : "loose", reason: g.reason, onTicket: false, ...fig };
      rows.push(row);
      totals.push(row);
    }
  }
  // The second group (checks and chasers on tickets) is defined by its kinds: its total is its own rows.
  return workKindSpend({ from: from.toISOString(), to: to.toISOString(), rows, totals: { outsideTickets: totals }, allSpend, sourceNames: Object.fromEntries(names.map((n) => [n.id, n.name])) });
}
