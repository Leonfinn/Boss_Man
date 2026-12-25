import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, decisions } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";
import { policyRulesService } from "./policy-rules.js";

/** BOS-4755: table + indexes ceiling for runner_events; over it the oldest unprotected rows go first and the CEO is alerted. */
export const RUNNER_EVENTS_CEILING_BYTES = 8 * 1024 ** 3;
/** BOS-4755: the size ceiling never trims rows younger than this, so recent runs keep their transcript and tool calls. */
export const RUNNER_EVENTS_MIN_KEEP_DAYS = 7;

/**
 * Rows that must not be removed even over the size ceiling:
 *  - the newest event of each runner, because the runner's resume point (lastSeq) is read from it;
 *  - events of runs still going, so a long run's transcript and recovery never lose their start;
 *  - run.ended (its usage may not have been applied if the event fell back after an apply error);
 *  - run.cost rows with no cost_events row for that run (a cost figure not stored elsewhere, e.g. a non-plan model or a skipped apply).
 */
const KEEP_FOR_CONTEXT = sql`exists (select 1 from runner_events n where n.runner_id = e.runner_id and n.seq > e.seq)
  and not exists (select 1 from runs r where r.ended_at is null and r.id::text = e.payload->>'runId')
  and e.type <> 'run.ended'
  and not (e.type = 'run.cost' and not exists (select 1 from cost_events ce where ce.run_id::text = e.payload->>'runId'))`;

async function deleteRunnerEventBatch(db: Db, where: ReturnType<typeof sql>, batch: number): Promise<number> {
  const res = await db.execute(sql`
    delete from runner_events where id in (
      select e.id from runner_events e
      where ${where}
      limit ${batch}
    ) returning id`);
  return (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
}

async function deleteOldestRunnerEventBatch(db: Db, cutoff: Date, batch: number): Promise<number> {
  const res = await db.execute(sql`
    delete from runner_events where id in (
      select e.id from runner_events e
      where e.occurred_at < ${cutoff.toISOString()}::timestamptz
        and ${KEEP_FOR_CONTEXT}
      order by e.occurred_at asc, e.id asc
      limit ${batch}
    ) returning id`);
  return (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
}

async function runnerEventsTableBytes(db: Db): Promise<number | null> {
  try {
    const r = (await db.execute(sql`select pg_total_relation_size('runner_events')::bigint as bytes`)) as unknown as
      | { rows?: { bytes: string | number }[] }
      | { bytes: string | number }[];
    const rows = Array.isArray(r) ? r : (r.rows ?? []);
    return rows[0] ? Number(rows[0].bytes) : null;
  } catch {
    return null;
  }
}

/**
 * Deletes runner events older than `days`, a few thousand rows per statement so no transaction
 * runs long (BOS-416). Kept on purpose:
 *  - the newest event of each runner, because the runner's resume point (lastSeq) is read from it;
 *  - events of runs still going, so a long run's transcript and recovery never lose their start;
 *  - run.ended and every run.cost whose figures are not in cost_events (BOS-4755).
 * BOS-4755 adds a size ceiling: when runner_events (table + indexes) is over `ceilingBytes`, the oldest
 * other rows above `minDays` are deleted first in small batches, never touching live runs or unsaved costs,
 * and one CEO card is raised while it is over. Deleting frees space only for the table to reuse; the file
 * size does not shrink until a compaction (VACUUM FULL / pg_repack). `stop` lets a demotion end the pass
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
    tableBytes?: () => Promise<number | null>;
    alert?: (input: AlertInput) => Promise<unknown>;
    homeCompany?: () => Promise<string | null>;
  },
): Promise<number> {
  const at = opts.now ?? new Date();
  const days = opts.days ?? runnerEventsDays(undefined);
  const batch = opts.batch ?? 2000;
  const maxBatches = opts.maxBatches ?? 500;
  const ceiling = opts.ceilingBytes ?? RUNNER_EVENTS_CEILING_BYTES;
  const minDays = opts.minDays ?? RUNNER_EVENTS_MIN_KEEP_DAYS;
  const cutoff = new Date(at.getTime() - days * 86_400_000);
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

  const readBytes = opts.tableBytes ?? (() => runnerEventsTableBytes(db));
  let bytes = await readBytes();
  if (!stopped && bytes !== null && bytes > ceiling) {
    const minCutoff = new Date(at.getTime() - minDays * 86_400_000);
    for (let i = 0; i < maxBatches; i++) {
      if (opts.stop?.()) {
        stopped = true;
        break;
      }
      const n = await deleteOldestRunnerEventBatch(db, minCutoff, batch);
      total += n;
      if (n === 0) break;
      bytes = await readBytes();
      if (bytes === null || bytes <= ceiling || n < batch) break;
    }
    bytes = await readBytes();
  }

  let alerted = false;
  if (!stopped && bytes !== null && bytes > ceiling && opts.alert) {
    let companyId = (await opts.homeCompany?.().catch(() => null)) ?? null;
    if (!companyId) companyId = (await db.select({ id: companies.id }).from(companies).limit(1))[0]?.id ?? null;
    const [open] = companyId
      ? await db
          .select({ id: decisions.id })
          .from(decisions)
          .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'runner_events_table_size'`))
          .limit(1)
      : [];
    if (companyId && !open) {
      const gb = (bytes / 1024 ** 3).toFixed(1);
      const capGb = (ceiling / 1024 ** 3).toFixed(1);
      const res = await opts.alert({
        companyId,
        kind: "runner_events_table_size",
        from: "ceo",
        why: `runner messages passed their ${capGb} GB size ceiling`,
        dedupeKey: `runner-events-size:${companyId}:${at.toISOString().slice(0, 10)}`,
        question:
          `The runner messages table (runner_events) is ${gb} GB after removing rows older than ${days} days and trimming the oldest rows above ${minDays} days, above its ${capGb} GB size ceiling (BOS-4755). ` +
          `Live runs and cost figures not stored elsewhere are kept. Deleting rows only marks space inside the table for reuse: the table file keeps its size until it is compacted, so the Server health card may stay flat at about this size while new events reuse the freed space. ` +
          `If the host disk needs that space back, a supervised VACUUM FULL needs about the table's own size in free disk and blocks writes while it runs; plan it for a quiet time, not during busy work.`,
      });
      alerted = !!res;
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
