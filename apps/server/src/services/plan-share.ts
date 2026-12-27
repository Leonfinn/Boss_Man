// BOS-4674 (DR-099): reads what @boss-man/shared's plan-share.ts needs (a subscription's stored readings and what each
// company's runs cost on it) and hands it over. The one reader: the Funding card, server_status and the
// scheduler (share-holds.ts) use it, so no two of them can give a different figure. It keeps nothing in memory, so an update or a
// restart changes no figure.
import { and, eq, gt, gte, isNull, notExists, or, sql } from "drizzle-orm";
import { isWeeklyMeter, meterAccuracy, shareMeter, shareMeterWeek, weighUse, type CompanyStanding, type MeterAccuracy, type MeterInput, type MeterShare, type PlanReading, type ShareStep } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, costEvents, fundingSources, quotaSamples, runs } from "../db/schema.js";
import { servedBy } from "./served-account.js";

/** How far back the plan's normal rise is learned from. Readings are kept 30 days (housekeeping.ts pruneQuotaSamples). */
export const PLAN_SHARE_DAYS = 30;

type Source = { id: string; provider: string | null };
const ms = (e: ReturnType<typeof sql>) => sql<number>`(extract(epoch from ${e}) * 1000)::float8`;
/** Use is added up in quarter hours (0.15 points of a week used evenly), so a month of runs stays a short read. */
const bucket = (e: ReturnType<typeof sql>) => sql`date_bin('15 minutes', ${e}, 'epoch'::timestamptz)`;

/**
 * Runs a subscription served since `since` with no cost recorded (a model with no list price, or a cost that never came):
 * their tokens. The cost check is `not exists`, never `not in (select ...)`: Postgres answers that one from a hash table only
 * while it expects the list to fit in work_mem, and past that (about 210,000 cost rows on every account together) reads
 * the whole list again for each run, 20 s instead of 0.02 s. Exported so the test can read its query plan.
 *
 * `offset 0` makes Postgres find the runs with no cost first and ask `servedBy` only about those (BOS-4698). Asked together,
 * it looked up the bookings of every older run with no account of its own, then threw nearly all of them away for having a
 * cost: two lookups a run instead of one.
 */
export function uncostedRuns(db: Db, sourceId: string, since: Date, now: Date) {
  const done = sql`coalesce(${runs.endedAt}, ${runs.startedAt})`;
  // Another account's runs are left out here already: a plain column check, before any lookup.
  const maybeServed = or(eq(runs.fundingSourceId, sourceId), isNull(runs.fundingSourceId));
  const costed = db
    .select({ one: sql`1` })
    .from(costEvents)
    .where(and(eq(costEvents.runId, runs.id), gt(costEvents.costMicros, 0), gte(costEvents.occurredAt, new Date(since.getTime() - 2 * 86_400_000))));
  const inRange = and(gte(runs.startedAt, new Date(since.getTime() - 86_400_000)), sql`${done} >= ${since.toISOString()}::timestamptz`, sql`${done} <= ${now.toISOString()}::timestamptz`);
  return db
    .select({
      at: ms(sql`max(${done})`),
      companyId: sql<string>`${runs.companyId}`,
      model: sql<string | null>`${runs.model}`,
      input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)::float8`,
      output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)::float8`,
      cacheRead: sql<number>`coalesce(sum(${runs.cachedReadTokens}), 0)::float8`,
      cacheWrite: sql<number>`coalesce(sum(${runs.cachedWriteTokens}), 0)::float8`,
    })
    .from(sql`(select * from ${runs} where ${and(inRange, maybeServed, notExists(costed))} offset 0) as ${runs}`)
    .where(servedBy(sourceId))
    .groupBy(bucket(done), runs.companyId, runs.model);
}

/** Every weekly meter of one subscription, ready for the shared rules: the split below, and who waits (share-holds.ts). */
export async function weeklyMeters(db: Db, source: Source, now: Date): Promise<MeterInput[]> {
  // When each whole point was first and last seen: a busy account reports the same level thousands of times. A reading Boss
  // Man wrote itself (BOS-463, a reset exactly an hour away) is not the account's.
  const reset = sql`date_trunc('hour', ${quotaSamples.resetsAt} + interval '30 minutes')`;
  const level = sql`round(${quotaSamples.utilization}::numeric, 2)`;
  const levels = await db
    .select({ window: quotaSamples.window, u: sql<number>`${level}::float8`, resetsAt: ms(sql`max(${quotaSamples.resetsAt})`), at: ms(sql`min(${quotaSamples.observedAt})`), lastAt: ms(sql`max(${quotaSamples.observedAt})`) })
    .from(quotaSamples)
    .where(and(eq(quotaSamples.fundingSourceId, source.id), sql`${quotaSamples.observedAt} <= ${now.toISOString()}::timestamptz`, sql`(${quotaSamples.resetsAt} is null or ${quotaSamples.resetsAt} - ${quotaSamples.observedAt} <> interval '1 hour')`))
    .groupBy(quotaSamples.window, reset, level);
  const readings = new Map<string, PlanReading[]>(); // not state: a local built and returned within this call
  for (const r of levels) {
    const list = readings.get(r.window) ?? [];
    list.push({ utilization: Number(r.u), resetsAt: r.resetsAt === null ? null : new Date(Number(r.resetsAt)), at: new Date(Number(r.at)), lastAt: new Date(Number(r.lastAt)) });
    readings.set(r.window, list);
  }
  const weekly = [...readings.entries()].filter(([window, list]) => isWeeklyMeter(window, list));
  if (!weekly.length) return [];

  const since = new Date(now.getTime() - PLAN_SHARE_DAYS * 86_400_000);
  const upTo = (e: ReturnType<typeof sql>) => sql`${e} <= ${now.toISOString()}::timestamptz`;
  // What was recorded as each turn ended, Boss Man's own calls included.
  const costed = await db
    .select({
      at: ms(sql`max(${costEvents.occurredAt})`),
      companyId: costEvents.companyId,
      model: costEvents.model,
      costMicros: sql<number>`sum(${costEvents.costMicros})::float8`,
      input: sql<number>`coalesce(sum(${costEvents.inputTokens}), 0)::float8`,
      output: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::float8`,
      cacheRead: sql<number>`coalesce(sum(${costEvents.cacheReadTokens}), 0)::float8`,
      cacheWrite: sql<number>`coalesce(sum(${costEvents.cacheWriteTokens}), 0)::float8`,
    })
    .from(costEvents)
    // A run's own zero row is read from the run below.
    .where(and(eq(costEvents.fundingSourceId, source.id), gte(costEvents.occurredAt, since), upTo(sql`${costEvents.occurredAt}`), sql`(${costEvents.costMicros} <> 0 or ${costEvents.runId} is null)`))
    .groupBy(bucket(sql`${costEvents.occurredAt}`), costEvents.companyId, costEvents.model, sql`(${costEvents.costMicros} = 0)`);
  const uncosted = await uncostedRuns(db, source.id, since, now);

  const known = new Set((await db.select({ id: companies.id }).from(companies)).map((c) => c.id));
  const use = weighUse(
    [...costed, ...uncosted.map((r) => ({ ...r, costMicros: null }))].map((r) => ({
      at: new Date(Number(r.at)),
      // A deleted company's rows: no company, or one that is no longer there.
      companyId: r.companyId && known.has(r.companyId) ? r.companyId : null,
      model: r.model,
      costMicros: r.costMicros === null ? null : Number(r.costMicros),
      tokens: { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheWrite: Number(r.cacheWrite) },
    })),
    source.provider,
  );
  // One report is stored with one time, so the latest report's limits are the ones last seen at the newest time.
  const newest = Math.max(...levels.map((r) => Number(r.lastAt)));
  const reported = [...new Set(levels.filter((r) => Number(r.lastAt) === newest).map((r) => r.window))];
  return weekly.map(([window, list]) => ({ window, provider: source.provider, readings: list, use, since, now, reported }));
}

export type WeeklyShare = Omit<MeterShare, "parts"> & {
  parts: Array<{ companyId: string | null; name: string; share: number }>;
  /** Hourly stretches and time left, for shareLending on the card (BOS-4677); the same week the hold reads. */
  steps?: ShareStep[];
  weekLeft?: number;
  /** When the current week ends (after a reset, the next reset). */
  weekEndsAt?: string;
  /** Where each company stands as the hold reads it, added by the Funding card's status (BOS-4677). */
  standing?: Record<string, CompanyStanding>;
};

/** Each company's part of each weekly meter of one subscription now, as the Funding card shows it. */
export async function weeklyShares(db: Db, source: Source, now: Date, meters?: MeterInput[]): Promise<WeeklyShare[]> {
  const shares = (meters ?? (await weeklyMeters(db, source, now))).flatMap((m) => {
    const share = shareMeter(m);
    if (!share) return [];
    const week = shareMeterWeek(m);
    return [{ ...share, ...(week ? { steps: week.steps, weekLeft: week.weekLeft, weekEndsAt: week.weekEndsAt.toISOString() } : {}) }];
  });
  if (!shares.length) return [];
  const names = new Map((await db.select({ id: companies.id, name: companies.name }).from(companies)).map((c) => [c.id, c.name]));
  return shares.sort((a, b) => a.window.localeCompare(b.window)).map((s) => ({ ...s, parts: s.parts.map((p) => ({ ...p, name: (p.companyId && names.get(p.companyId)) || "Deleted company" })) }));
}

/** How far the split is from each plan's own meter, week by week. No company is named: every company's agents may read it. */
export async function planShareAccuracy(db: Db, now: Date): Promise<Array<{ fundingSourceId: string; name: string; provider: string | null; meters: MeterAccuracy[] }>> {
  const sources = await db.select().from(fundingSources).where(eq(fundingSources.kind, "subscription")).orderBy(fundingSources.name);
  const out = [];
  for (const s of sources) {
    const meters = (await weeklyMeters(db, s, now)).map(meterAccuracy).filter((m) => m !== null);
    if (meters.length) out.push({ fundingSourceId: s.id, name: s.name, provider: s.provider, meters });
  }
  return out;
}
