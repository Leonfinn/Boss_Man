import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, decisions, settings } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";
import { policyRulesService } from "./policy-rules.js";

/** BOS-4755: live data ceiling for runner_events (estimated table + indexes); over it the oldest unprotected rows go first and the CEO is alerted. */
export const RUNNER_EVENTS_CEILING_BYTES = 8 * 1024 ** 3;
/** BOS-4755: the size ceiling never trims rows younger than this, so recent runs keep their transcript and tool calls. */
export const RUNNER_EVENTS_MIN_KEEP_DAYS = 7;
/** BOS-4755: index and page overhead allowance over live row bytes when checking the ceiling. */
export const RUNNER_EVENTS_INDEX_ALLOWANCE = 1.5;
/** BOS-4755: the daily growth breakdown covers this many recent days. */
export const RUNNER_EVENTS_GROWTH_DAYS = 7;
const DAY_MS = 86_400_000;

export type RunnerEventGrowthRow = { day: string; type: string; kind: string; rows: number; bytes: number };
export type RunnerEventsGrowthRecord = { measuredAt: string; rows: RunnerEventGrowthRow[] };
export const RUNNER_EVENTS_GROWTH_KEY = "runner_events_growth";

const RUN_ID_UUID = sql`(case when e.payload->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (e.payload->>'runId')::uuid else null end)`;

/**
 * Rows that must not be removed even over the size ceiling:
 *  - the newest event of each runner, because the runner's resume point (lastSeq) is read from it;
 *  - events of runs still going, so a long run's transcript and recovery never lose their start;
 *  - run.ended (its usage may not have been applied if the event fell back after an apply error);
 *  - run.cost rows with no cost_events row for that exact figure (same run and occurred_at), so a partly saved run never loses a lost turn.
 */
export const KEEP_FOR_CONTEXT = sql`exists (select 1 from runner_events n where n.runner_id = e.runner_id and n.seq > e.seq)
  and not exists (select 1 from runs r where r.ended_at is null and r.id = ${RUN_ID_UUID})
  and e.type <> 'run.ended'
  and not (e.type = 'run.cost' and not exists (
    select 1 from cost_events ce
    where ce.run_id is not null and ce.run_id = ${RUN_ID_UUID} and ce.occurred_at = e.occurred_at
  ))`;

type SqlRow = Record<string, unknown>;
function rowsOf(res: unknown): SqlRow[] {
  return Array.isArray(res) ? (res as SqlRow[]) : ((res as { rows?: SqlRow[] }).rows ?? []);
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function deleteRunnerEventBatch(db: Db, where: ReturnType<typeof sql>, batch: number): Promise<number> {
  const res = await db.execute(sql`
    delete from runner_events where id in (
      select e.id from runner_events e
      where ${where}
      order by e.occurred_at asc, e.id asc
      limit ${batch}
    ) returning id`);
  return rowsOf(res).length;
}

async function deleteOldestRunnerEventBatch(db: Db, cutoff: Date, batch: number): Promise<{ n: number; bytes: number }> {
  const res = await db.execute(sql`
    with target as (
      select e.id, pg_column_size(e) as sz
      from runner_events e
      where e.occurred_at < ${cutoff.toISOString()}::timestamptz
        and ${KEEP_FOR_CONTEXT}
      order by e.occurred_at asc, e.id asc
      limit ${batch}
    ), removed as (
      delete from runner_events d
      where d.id in (select id from target)
      returning d.id
    )
    select (select count(*)::int from removed) as n,
           coalesce((select sum(t.sz)::bigint from target t join removed r on r.id = t.id), 0) as bytes`);
  const row = rowsOf(res)[0] ?? {};
  return { n: Number(row.n ?? 0), bytes: Number(row.bytes ?? 0) };
}

async function runnerEventsTableBytes(db: Db): Promise<number | null> {
  try {
    const r = (await db.execute(sql`select pg_total_relation_size('runner_events')::bigint as bytes`)) as unknown;
    const row = rowsOf(r)[0];
    return row ? Number(row.bytes) : null;
  } catch {
    return null;
  }
}

async function readGrowthSlice(db: Db, from: Date, to: Date): Promise<Array<{ type: string; kind: string; rows: number; bytes: number }>> {
  const res = await db.execute(sql`
    select e.type as type,
           coalesce(e.payload->'update'->>'kind', '(none)') as kind,
           count(*)::int as rows,
           coalesce(sum(pg_column_size(e)), 0)::bigint as bytes
      from runner_events e
     where e.occurred_at >= ${from.toISOString()}::timestamptz
       and e.occurred_at < ${to.toISOString()}::timestamptz
     group by 1, 2`);
  return rowsOf(res).map((r) => ({ type: String(r.type), kind: String(r.kind), rows: Number(r.rows), bytes: Number(r.bytes) }));
}

async function readOlderBytes(db: Db, before: Date): Promise<number> {
  const res = await db.execute(sql`
    select coalesce(sum(pg_column_size(e)), 0)::bigint as bytes
      from runner_events e
     where e.occurred_at < ${before.toISOString()}::timestamptz`);
  return Number(rowsOf(res)[0]?.bytes ?? 0);
}

/**
 * BOS-4755: live stored bytes (sum of pg_column_size, day slice by day slice to stay inside the statement
 * limit) plus rows and bytes per event type/update kind for the recent growth window. The table file size is
 * not used for the ceiling because DELETE does not shrink it.
 */
export async function measureRunnerEvents(
  db: Db,
  opts: { now?: Date; cutoff?: Date; breakdownDays?: number; stop?: () => boolean } = {},
): Promise<{ heapBytes: number; estimatedBytes: number; breakdown: RunnerEventGrowthRow[] }> {
  const at = opts.now ?? new Date();
  const cutoff = opts.cutoff ?? new Date(at.getTime() - runnerEventsDays(undefined) * DAY_MS);
  const breakdownDays = opts.breakdownDays ?? RUNNER_EVENTS_GROWTH_DAYS;
  const breakdownFrom = at.getTime() - breakdownDays * DAY_MS;
  const measureFrom = Math.min(cutoff.getTime(), breakdownFrom);
  const loopFrom = Math.floor(measureFrom / DAY_MS) * DAY_MS;
  const breakdownFloor = Math.floor(breakdownFrom / DAY_MS) * DAY_MS;
  const breakdown: RunnerEventGrowthRow[] = [];
  let heapBytes = 0;
  for (let s = loopFrom; s <= at.getTime(); s += DAY_MS) {
    if (opts.stop?.()) break;
    const end = Math.min(s + DAY_MS, at.getTime() + 1);
    if (end <= s) break;
    const rows = await readGrowthSlice(db, new Date(s), new Date(end));
    const day = new Date(s).toISOString().slice(0, 10);
    for (const r of rows) {
      heapBytes += r.bytes;
      if (s >= breakdownFloor) breakdown.push({ day, ...r });
    }
  }
  heapBytes += await readOlderBytes(db, new Date(loopFrom));
  return { heapBytes, estimatedBytes: Math.ceil(heapBytes * RUNNER_EVENTS_INDEX_ALLOWANCE), breakdown };
}

export async function readRunnerEventsGrowth(db: Db): Promise<RunnerEventsGrowthRecord | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUNNER_EVENTS_GROWTH_KEY)).limit(1);
  const v = row?.value as Partial<RunnerEventsGrowthRecord> | undefined;
  if (!v || typeof v.measuredAt !== "string" || !Array.isArray(v.rows)) return null;
  return {
    measuredAt: v.measuredAt,
    rows: v.rows.map((r) => ({
      day: String(r.day ?? ""),
      type: String(r.type ?? ""),
      kind: String(r.kind ?? ""),
      rows: Number(r.rows ?? 0),
      bytes: Number(r.bytes ?? 0),
    })),
  };
}

async function storeRunnerEventsGrowth(db: Db, at: Date, rows: RunnerEventGrowthRow[]): Promise<void> {
  const value: RunnerEventsGrowthRecord = {
    measuredAt: at.toISOString(),
    rows: rows.map((r) => ({ day: r.day, type: r.type, kind: r.kind, rows: r.rows, bytes: r.bytes })),
  };
  await db.insert(settings).values({ key: RUNNER_EVENTS_GROWTH_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

function topGrowthText(rows: RunnerEventGrowthRow[], limit = 5): string {
  // not state: local aggregate, rebuilt for each call
  const agg = new Map<string, { type: string; kind: string; rows: number; bytes: number }>();
  for (const r of rows) {
    const key = `${r.type}/${r.kind}`;
    const cur = agg.get(key) ?? { type: r.type, kind: r.kind, rows: 0, bytes: 0 };
    cur.rows += r.rows;
    cur.bytes += r.bytes;
    agg.set(key, cur);
  }
  const top = [...agg.values()].sort((a, b) => b.bytes - a.bytes || b.rows - a.rows).slice(0, limit);
  return top.length ? top.map((r) => `${r.type}/${r.kind}: ${r.rows.toLocaleString("en-GB")} rows, ${formatBytes(r.bytes)}`).join("; ") : "none recorded";
}

function logGrowth(rows: RunnerEventGrowthRow[], log: ((msg: string) => void) | undefined) {
  if (!log || !rows.length) return;
  // not state: local grouping, rebuilt for each call
  const byDay = new Map<string, RunnerEventGrowthRow[]>();
  for (const r of rows) {
    const list = byDay.get(r.day) ?? [];
    list.push(r);
    byDay.set(r.day, list);
  }
  for (const [day, list] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = list
      .sort((a, b) => b.bytes - a.bytes || b.rows - a.rows)
      .map((r) => `${r.type}/${r.kind}=${r.rows} rows ${formatBytes(r.bytes)}`);
    log(`runner_events growth ${day}: ${parts.join("; ")}`);
  }
}

/**
 * Deletes runner events older than `days`, a few thousand rows per statement so no transaction
 * runs long (BOS-416). Kept on purpose:
 *  - the newest event of each runner, because the runner's resume point (lastSeq) is read from it;
 *  - events of runs still going, so a long run's transcript and recovery never lose their start;
 *  - run.ended and every run.cost whose exact figure is not in cost_events (BOS-4755).
 * BOS-4755 adds a size ceiling on live stored bytes (row bytes plus an index allowance): while live
 * data is over `ceilingBytes`, the oldest unprotected rows above `minDays` are deleted first in small
 * batches until it is under, and one CEO card is raised when the ceiling forced a trim or could not be
 * reached. The table file size is reported as information only; DELETE lets the table reuse space and
 * only a compaction (VACUUM FULL / pg_repack) returns it to the host. `stop` lets a demotion end the pass
 * between batches.
 */
export async function pruneRunnerEvents(
  db: Db,
  opts: {
    days?: number;
    ceilingBytes?: number;
    minDays?: number;
    batch?: number;
    now?: Date;
    stop?: () => boolean;
    maxBatches?: number;
    breakdownDays?: number;
    alert?: (input: AlertInput) => Promise<unknown>;
    homeCompany?: () => Promise<string | null>;
    log?: (msg: string) => void;
  },
): Promise<number> {
  const at = opts.now ?? new Date();
  const days = opts.days ?? runnerEventsDays(undefined);
  const batch = opts.batch ?? 2000;
  const maxBatches = opts.maxBatches ?? 500;
  const ceiling = opts.ceilingBytes ?? RUNNER_EVENTS_CEILING_BYTES;
  const minDays = opts.minDays ?? RUNNER_EVENTS_MIN_KEEP_DAYS;
  const breakdownDays = opts.breakdownDays ?? RUNNER_EVENTS_GROWTH_DAYS;
  const cutoff = new Date(at.getTime() - days * DAY_MS);
  let total = 0;
  let stopped = false;
  for (let i = 0; i < maxBatches; i++) {
    if (opts.stop?.()) {
      stopped = true;
      break;
    }
    const n = await deleteRunnerEventBatch(db, sql`e.occurred_at < ${cutoff.toISOString()}::timestamptz and ${KEEP_FOR_CONTEXT}`, batch);
    total += n;
    if (n < batch) break;
  }

  let measured: Awaited<ReturnType<typeof measureRunnerEvents>> | null = stopped ? null : await measureRunnerEvents(db, { now: at, cutoff, breakdownDays, stop: opts.stop });
  if (opts.stop?.()) {
    stopped = true;
    measured = null;
  }
  const heapCeiling = Math.floor(ceiling / RUNNER_EVENTS_INDEX_ALLOWANCE);
  let heapBytes = measured?.heapBytes ?? 0;
  const overBefore = !!measured && heapBytes > heapCeiling;
  let trimmed = 0;
  let lastBatchShort = false;
  if (!stopped && overBefore) {
    const minCutoff = new Date(at.getTime() - minDays * DAY_MS);
    for (let i = 0; i < maxBatches; i++) {
      if (opts.stop?.()) {
        stopped = true;
        break;
      }
      const gone = await deleteOldestRunnerEventBatch(db, minCutoff, batch);
      total += gone.n;
      trimmed += gone.n;
      heapBytes -= gone.bytes;
      if (gone.n < batch) {
        lastBatchShort = true;
        break;
      }
      if (heapBytes <= heapCeiling) break;
    }
  }
  const stillOver = !stopped && !!measured && heapBytes > heapCeiling;
  const overAlert = stillOver && lastBatchShort;
  const ranOutOfBatches = stillOver && !lastBatchShort;
  if (ranOutOfBatches) {
    opts.log?.(`runner_events size clean-up continues tomorrow: still over the ceiling after ${maxBatches} batch(es) of ${batch}`);
  }
  const fileBytes = stopped ? null : await runnerEventsTableBytes(db);

  if (measured) {
    try {
      await storeRunnerEventsGrowth(db, at, measured.breakdown);
    } catch (err) {
      opts.log?.(`runner_events growth could not be stored: ${err instanceof Error ? err.message : String(err)}`);
    }
    logGrowth(measured.breakdown, opts.log);
    opts.log?.(
      `runner_events live estimate ${formatBytes(measured.estimatedBytes)} (ceiling ${formatBytes(ceiling)}), file ${fileBytes === null ? "unknown" : formatBytes(fileBytes)} (information only), trimmed ${trimmed} row(s)`,
    );
  }

  const shouldAlert = !stopped && overBefore && (trimmed > 0 || overAlert) && !ranOutOfBatches;
  const clearlyUnder = !stopped && !!measured && !overBefore && measured.estimatedBytes * 10 < ceiling * 9;
  if (!stopped && opts.alert && (shouldAlert || clearlyUnder)) {
    let companyId = (await opts.homeCompany?.().catch(() => null)) ?? null;
    if (!companyId) companyId = (await db.select({ id: companies.id }).from(companies).limit(1))[0]?.id ?? null;
    if (companyId) {
      const overKey = `runner-events-size-over:${companyId}`;
      const trimmedKey = `runner-events-size-trimmed:${companyId}`;
      const key = overAlert ? overKey : trimmedKey;
      if (shouldAlert) {
        const [existing] = await db.select({ id: decisions.id }).from(decisions).where(eq(decisions.dedupeKey, key)).limit(1);
        if (!existing) {
          const top = topGrowthText(measured!.breakdown);
          const fileText = fileBytes === null ? "unknown" : formatBytes(fileBytes);
          const action = overAlert
            ? `The clean-up could not get under the ceiling: protected rows and rows younger than ${minDays} days already use that much. Check the daily growth log or server_status runnerEventsGrowth for the largest event types; if the minimum keep is the cause, the owner can lower BOSSMAN_RUNNER_EVENTS_MIN_DAYS or raise BOSSMAN_RUNNER_EVENTS_MAX_BYTES in the host's .env (images.env on a packaged install).`
            : `The clean-up removed the oldest rows older than ${minDays} days (cutting into the ${days}-day keep) to get back under the ceiling. Check the daily growth log or server_status runnerEventsGrowth for the largest event types; the owner can raise BOSSMAN_RUNNER_EVENTS_MAX_BYTES or lower BOSSMAN_RUNNER_EVENTS_MIN_DAYS in the host's .env (images.env on a packaged install) if that trade-off is not wanted.`;
          await opts.alert({
            companyId,
            kind: "runner_events_table_size",
            from: "ceo",
            why: overAlert
              ? `runner messages live data is over its ${formatBytes(ceiling)} ceiling and could not be trimmed under it`
              : `runner messages live data passed its ${formatBytes(ceiling)} ceiling and was trimmed to fit`,
            dedupeKey: key,
            question:
              `Runner messages (runner_events) hold about ${formatBytes(measured!.estimatedBytes)} of live data, above the ${formatBytes(ceiling)} ceiling (BOS-4755). ` +
              `${trimmed > 0 ? `The clean-up trimmed ${trimmed.toLocaleString("en-GB")} oldest rows older than ${minDays} days. ` : ""}${action} ` +
              `The table file is ${fileText}; that figure is information only, because deleting rows lets the table reuse space rather than shrinking the file, and returning disk to the host needs a separate compaction. ` +
              `Top growth over the last ${breakdownDays} days: ${top}. ` +
              `This card is raised once for this condition and does not repeat while it persists.`,
          });
        }
      } else {
        await db
          .update(decisions)
          .set({ dedupeKey: null })
          .where(and(inArray(decisions.dedupeKey, [overKey, trimmedKey]), ne(decisions.status, "open")));
      }
    }
  }
  return total;
}

/**
 * Deletes failure signatures older than `days`, a few thousand rows per statement so no transaction
 * runs long (BOS-611). The longest window any reader uses is the loop guards' two-hour circular-failure
 * window (loop-guards.ts, DEFAULT_LOOP_LIMITS.circularWindowMs); nothing else reads old rows, and
 * they only make every scan of the table bigger. `stop` lets a demotion end the pass between batches.
 */
export async function pruneFailureSignatures(db: Db, opts: { days: number; batch?: number; now?: Date; stop?: () => boolean; maxBatches?: number }): Promise<number> {
  const batch = opts.batch ?? 2000;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.days * 86_400_000);
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 500); i++) {
    if (opts.stop?.()) break;
    const res = await db.execute(sql`
      delete from failure_signatures where id in (
        select f.id from failure_signatures f
        where f.created_at < ${cutoff.toISOString()}::timestamptz
        limit ${batch}
      ) returning id`);
    const n = (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
    total += n;
    if (n < batch) break;
  }
  return total;
}

/** BOSSMAN_FAILURE_SIGNATURES_DAYS: days to keep (default 30, far past the 2-hour loop-guard window); 0 or junk falls back to the default. */
export function failureSignaturesDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
}

/** Deletes stored permission decisions older than `days` (BOS-2185), in batches like the runner events. */
export async function prunePermissionDecisions(db: Db, opts: { days: number; batch?: number; now?: Date; stop?: () => boolean; maxBatches?: number }): Promise<number> {
  const batch = opts.batch ?? 2000;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.days * 86_400_000);
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 500); i++) {
    if (opts.stop?.()) break;
    const res = await db.execute(sql`
      delete from permission_decisions where id in (
        select id from permission_decisions where at < ${cutoff.toISOString()}::timestamptz limit ${batch}
      ) returning id`);
    const n = (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
    total += n;
    if (n < batch) break;
  }
  return total;
}

/** Deletes timed permission rules that ended more than `days` (default 7) ago (BOS-2188). Never touches a rule with no expiry. */
export async function pruneExpiredPolicyRules(db: Db, opts: { days?: number; now?: Date; stop?: () => boolean } = {}): Promise<number> {
  if (opts.stop?.()) return 0;
  const at = opts.now;
  return policyRulesService(db, at ? () => at : undefined).pruneExpired(opts.days ?? 7);
}

/** BOSSMAN_PERMISSION_LOG_DAYS: days to keep stored permission decisions (default 60). */
export function permissionLogDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 60;
}

/** BOSSMAN_RUNNER_EVENTS_DAYS: days to keep (default 30, BOS-4755: all readers need recent runs only; protected cost rows are kept); 0 or junk falls back to the default. */
export function runnerEventsDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
}

/** BOSSMAN_RUNNER_EVENTS_MAX_BYTES: runner_events table + index ceiling in bytes (default 8 GB); 0 or junk falls back to the default. */
export function runnerEventsCeilingBytes(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : RUNNER_EVENTS_CEILING_BYTES;
}

/** BOSSMAN_RUNNER_EVENTS_MIN_DAYS: rows younger than this are never trimmed by the size ceiling (default 7 days). */
export function runnerEventsMinDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : RUNNER_EVENTS_MIN_KEEP_DAYS;
}

/**
 * Deletes quota samples older than `days` (default 30), a few thousand rows per statement so no
 * transaction runs long (BOS-4164). Keeps the newest sample per (funding_source_id, window) so
 * latest-reading readers (scheduler, watchdog, Funding card, Antigravity sign-in lapse check and
 * source-removal history guard) stay intact even for quiet accounts. The range readers stay within
 * 14 days (forecasting at most 7 days; limit-requeue at most 14 days; funding-figure check 2 days),
 * except plan-share.ts, which learns a plan's normal rise from up to 30 days and works with fewer:
 * fewer days kept only means fewer weeks to learn from. Weekly peaks are kept permanently in
 * `funding_window_summaries`.
 * `stop` lets a demotion end the pass between batches.
 */
export async function pruneQuotaSamples(
  db: Db,
  opts: { days: number; batch?: number; now?: Date; stop?: () => boolean; maxBatches?: number },
): Promise<number> {
  const batch = opts.batch ?? 2000;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.days * 86_400_000);
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 500); i++) {
    if (opts.stop?.()) break;
    const res = await db.execute(sql`
      delete from quota_samples where id in (
        select q.id from quota_samples q
        where q.observed_at < ${cutoff.toISOString()}::timestamptz
          and exists (
            select 1 from quota_samples n
            where n.funding_source_id = q.funding_source_id
              and n."window" = q."window"
              and (n.observed_at > q.observed_at or (n.observed_at = q.observed_at and n.id > q.id))
          )
        limit ${batch}
      ) returning id`);
    const n = (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
    total += n;
    if (n < batch) break;
  }
  return total;
}

/** BOSSMAN_QUOTA_SAMPLES_DAYS: days to keep (default 30, matching provider_quota_readings/provider_usage_readings); 0 or junk falls back to the default. */
export function quotaSamplesDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
}
