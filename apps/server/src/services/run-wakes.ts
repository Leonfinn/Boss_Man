// "runs wakes" (BOS-3441, design BOS-3438 section 9.1): why agents were woken, and which wakes led to a run that
// changed something. A wake reason whose runs change nothing 9 times in 10 is a check, and moves into code.
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, costEvents, runs, tickets, wakes } from "../db/schema.js";

/** The run's wake reason: what the scheduler stored on the run, else the reason on the wake row that started it (`wakes.run_id`). */
export const wakeReasonOf = () => sql<string | null>`coalesce(${runs.origin}, (select w."reason" from "wakes" w where w."run_id" = ${runs.id} limit 1))`;

/** BOS-3703: how many colleagues' notes the run's wake carried when it was the CEO's batch (wakes.batch_items); null for any other run. */
export const batchSizeOfRun = () => sql<number | null>`(select jsonb_array_length(w."batch_items") from "wakes" w where w."run_id" = ${runs.id} and w."batch_items" is not null limit 1)`;

/** A reason is called a check when it has at least this many runs with a reading and this share of them changed nothing. */
export const CHECK_MIN_RUNS = 10;
export const CHECK_SHARE = 0.9;

export type WakeWaitKind = "time-only" | "event";

export type WakeLine = {
  id: string;
  reason: string;
  status: string;
  statusReason: string | null;
  agent: string | null;
  ticketNumber: number | null;
  createdAt: Date;
  runId: string | null;
  /** BOS-3703: the notes a "ceo batch" wake holds; null for any other wake. */
  batchSize: number | null;
  /** BOS-4173: for a schedule_check / monitor wake, "time-only" ("check due") or "event" ("event arrived"); null for other wakes and rows before this. */
  waitKind: WakeWaitKind | null;
  /** BOS-4173: for a time-only wake, the one-line `outside` reason given when booked; null when none was given or on any other wake. */
  waitOutside: string | null;
};

export type WakeLineFilter = {
  waitKind?: WakeWaitKind;
  /** BOS-4173: when true, return only time-only wakes that have no outside reason. */
  missingOutside?: boolean;
};

/** Wake rows created in [from, to), newest first. */
export async function wakeLines(db: Db, companyId: string, from: Date, to: Date, limit: number, offset: number, filter: WakeLineFilter = {}): Promise<WakeLine[]> {
  return db
    .select({
      id: wakes.id,
      reason: wakes.reason,
      status: wakes.status,
      statusReason: wakes.statusReason,
      agent: agents.name,
      ticketNumber: tickets.number,
      createdAt: wakes.createdAt,
      runId: wakes.runId,
      batchSize: sql<number | null>`jsonb_array_length(${wakes.batchItems})`,
      waitKind: wakes.waitKind,
      waitOutside: wakes.waitOutside,
    })
    .from(wakes)
    .leftJoin(agents, eq(agents.id, wakes.agentId))
    .leftJoin(tickets, eq(tickets.id, wakes.ticketId))
    .where(
      and(
        eq(wakes.companyId, companyId),
        sql`${wakes.createdAt} >= ${from}`,
        sql`${wakes.createdAt} < ${to}`,
        filter.waitKind ? eq(wakes.waitKind, filter.waitKind) : undefined,
        filter.missingOutside ? and(eq(wakes.waitKind, "time-only"), sql`nullif(btrim(${wakes.waitOutside}), '') is null`) : undefined,
      ),
    )
    .orderBy(desc(wakes.createdAt), desc(wakes.id))
    .limit(limit)
    .offset(offset);
}

export type WakeSummaryLine = {
  agent: string | null;
  reason: string;
  /** Runs that started in the window and have ended. */
  runs: number;
  changed: number;
  /** Runs that ended with nothing changed, or only a note (a ticket reply or a chat answer): they only looked (BOS-3705). */
  changedNothing: number;
  /** Of those, the runs whose only change was a note (BOS-3705); the rest changed nothing at all. */
  lookOnly: number;
  /** Ended runs with no reading (they ended before BOS-3441 kept one). Not counted in the share. */
  unread: number;
  costMicros: number;
  /** changedNothing over the runs that have a reading; null when none has. */
  nothingShare: number | null;
  /** Enough readings, and nearly all changed nothing or only a note: by the design's rule this wake is a check, and moves into code. */
  looksLikeCheck: boolean;
};

/** Ended runs that started in [from, to), grouped by agent and wake reason, most expensive first. */
export async function wakeSummary(db: Db, companyId: string, from: Date, to: Date): Promise<WakeSummaryLine[]> {
  const reason = sql<string>`coalesce(${wakeReasonOf()}, 'unknown')`;
  const where = and(eq(runs.companyId, companyId), sql`${runs.endedAt} is not null`, sql`${runs.startedAt} >= ${from}`, sql`${runs.startedAt} < ${to}`);
  const rows = await db
    .select({
      agentId: runs.agentId,
      agent: agents.name,
      reason,
      runs: sql<number>`count(*)::int`,
      changed: sql<number>`(count(*) filter (where ${runs.changedAnything} is true))::int`,
      changedNothing: sql<number>`(count(*) filter (where ${runs.changedAnything} is false))::int`,
      // BOS-3705: a look-only run is one whose only change was a note (change_kind 'note'); a run with no reading is not one.
      lookOnly: sql<number>`(count(*) filter (where ${runs.changeKind} = 'note'))::int`,
      unread: sql<number>`(count(*) filter (where ${runs.changedAnything} is null))::int`,
    })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(where)
    .groupBy(runs.agentId, agents.name, reason);
  // Cost is read once for the whole window, joined and grouped (as `runs.ts` does), not once per run.
  const costRows = await db
    .select({ agentId: runs.agentId, reason, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
    .from(runs)
    .innerJoin(costEvents, eq(costEvents.runId, runs.id))
    .where(where)
    .groupBy(runs.agentId, reason);
  const costOf = new Map(costRows.map((c) => [`${c.agentId ?? ""}|${c.reason}`, Number(c.micros)]));
  return rows
    .map((r): WakeSummaryLine => {
      const read = r.changed + r.changedNothing;
      const share = read > 0 ? r.changedNothing / read : null;
      return {
        agent: r.agent,
        reason: r.reason,
        runs: r.runs,
        changed: r.changed,
        changedNothing: r.changedNothing,
        lookOnly: r.lookOnly,
        unread: r.unread,
        costMicros: costOf.get(`${r.agentId ?? ""}|${r.reason}`) ?? 0,
        nothingShare: share === null ? null : Math.round(share * 1000) / 1000,
        looksLikeCheck: read >= CHECK_MIN_RUNS && share !== null && share >= CHECK_SHARE,
      };
    })
    .sort((a, b) => b.costMicros - a.costMicros || b.runs - a.runs || (a.agent ?? "").localeCompare(b.agent ?? "") || a.reason.localeCompare(b.reason));
}
