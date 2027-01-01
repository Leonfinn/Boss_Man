// BOS-3390: the one reader for "which account served this run".
//
// A run is on the account the scheduler started it on (`runs.funding_source_id`, stored on every run since BOS-3385), else,
// for an older row with no account of its own, the account its cost rows were booked to. A run with neither record is "not
// recorded": it is shown that way, never guessed from the agent's "Paid from" setting. That setting says where the agent's
// NEXT run will go; after the owner moves an agent to another account it is the wrong answer for every run before the move
// (BOS-3385: the Funding chart counted the old runs on the new account).
//
// Every figure that adds up runs by account (Funding cards, the dashboard's subscription tokens, the runs pages) reads through
// this file. A guard (`apps/server/test/served-account-guard.test.ts`, `scripts/check-guards.sh served-account`) refuses a new
// query that reads `agents.fundingSourceId` outside the places listed there.
import { inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { costEvents, fundingSources, runs } from "../db/schema.js";

export type ServedAccount = { id: string; from: "run" | "booking" } | { id: null; notRecorded: true };

/**
 * The account that served one run, from what the run itself records: its own account, else the accounts its cost rows were
 * booked to (`bookedTo`, from `bookedAccounts`; the first one when a run was booked to several). The pure rule: the SQL
 * helpers below say the same thing for a whole table, and served-account.test.ts checks the two agree.
 */
export function servedAccount(run: { fundingSourceId: string | null }, bookedTo: readonly string[] = []): ServedAccount {
  if (run.fundingSourceId) return { id: run.fundingSourceId, from: "run" };
  const booked = bookedTo[0];
  return booked ? { id: booked, from: "booking" } : { id: null, notRecorded: true };
}

/** The accounts each run's cost rows were booked to (oldest booking first), for the older rows `servedAccount` falls back on. */
export async function bookedAccounts(db: Db, runIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(); // not state: a local built and returned within this call
  if (!runIds.length) return out;
  const rows = await db
    .select({ runId: costEvents.runId, fundingSourceId: costEvents.fundingSourceId })
    .from(costEvents)
    .where(inArray(costEvents.runId, [...runIds]))
    .orderBy(costEvents.occurredAt, costEvents.id);
  for (const r of rows) {
    if (!r.runId) continue;
    const list = out.get(r.runId) ?? [];
    if (!list.includes(r.fundingSourceId)) list.push(r.fundingSourceId);
    out.set(r.runId, list);
  }
  return out;
}

/** SQL equivalent of servedAccount for joins over the run table. */
export const servedAccountId = sql<string | null>`coalesce(${runs.fundingSourceId}, (
  select ${costEvents.fundingSourceId} from ${costEvents}
  where ${costEvents.runId} = ${runs.id}
  order by ${costEvents.occurredAt}, ${costEvents.id} limit 1
))`;

/**
 * The `runs` rows this account served, as a `where` part: the run's own account is it, or the run has none and a cost row
 * of the run is booked to it. Never the agent's setting. The booking is looked up run by run (`exists`, on the
 * cost_events_run index), not as a list (`in (select ...)`): once an account's list outgrows work_mem Postgres prices the
 * filter so high, even when no run needs it, that it picks a bad plan for the rest of the query too (BOS-4674: 71 s).
 */
export function servedBy(id: string): SQL {
  return sql`(${runs.fundingSourceId} = ${id} or (${runs.fundingSourceId} is null and exists (select 1 from ${costEvents} where ${costEvents.runId} = ${runs.id} and ${costEvents.fundingSourceId} = ${id})))`;
}

/**
 * The `runs` rows served by an account of this kind (for example "subscription"): the run's own account is of that kind, or
 * the run has none and a cost row booked on or after `bookedFrom` is on an account of that kind. `bookedFrom` bounds the
 * cost-row read (BOS-672: an unbounded lookup read every cost event ever); give it a day before the earliest run counted.
 * The booking is looked up run by run, for the reason on `servedBy` (BOS-4691). The accounts of the kind stay a list: there
 * are only a few, and for a run with no account of its own that list makes this null, not false, unless a booking matches.
 * So `not servedByKind(...)` leaves such a run out, and changing the list to `exists` would let it in.
 */
export function servedByKind(kind: string, bookedFrom: Date): SQL {
  return sql`(${runs.fundingSourceId} in (select ${fundingSources.id} from ${fundingSources} where ${fundingSources.kind} = ${kind}) or (${runs.fundingSourceId} is null and exists (select 1 from ${costEvents} inner join ${fundingSources} on ${fundingSources.id} = ${costEvents.fundingSourceId} where ${costEvents.runId} = ${runs.id} and ${fundingSources.kind} = ${kind} and ${costEvents.occurredAt} >= ${bookedFrom})))`;
}

/**
 * Runs with no record of an account (no account of their own, no cost row): "not recorded". `not exists`, never `not in`: past
 * work_mem (about 210,000 cost rows) Postgres reads a `not in` list again for each run (BOS-4691).
 */
export function notRecorded(): SQL {
  return sql`(${runs.fundingSourceId} is null and not exists (select 1 from ${costEvents} where ${costEvents.runId} = ${runs.id}))`;
}

/** The name and kind of the account that served each run (the Runs pages' "plan use" or money), keyed by run id; a run not in the map is not recorded. */
export async function servedAccounts(db: Db, rows: readonly { id: string; fundingSourceId: string | null }[]): Promise<Map<string, { id: string; name: string; kind: string; provider: string | null }>> {
  const unrecorded = rows.filter((r) => !r.fundingSourceId).map((r) => r.id);
  const booked = await bookedAccounts(db, unrecorded);
  // not state: locals built and returned within this call
  const ids = new Set<string>();
  const served = new Map<string, string>();
  for (const r of rows) {
    const s = servedAccount(r, booked.get(r.id));
    if (s.id) {
      served.set(r.id, s.id);
      ids.add(s.id);
    }
  }
  const accounts = ids.size ? await db.select({ id: fundingSources.id, name: fundingSources.name, kind: fundingSources.kind, provider: fundingSources.provider }).from(fundingSources).where(inArray(fundingSources.id, [...ids])) : [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out = new Map<string, (typeof accounts)[number]>(); // not state: a local built and returned within this call
  for (const [runId, id] of served) {
    const a = byId.get(id);
    if (a) out.set(runId, a);
  }
  return out;
}
