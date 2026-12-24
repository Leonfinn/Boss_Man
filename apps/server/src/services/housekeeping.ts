import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { policyRulesService } from "./policy-rules.js";

/**
 * Deletes runner events older than `days`, a few thousand rows per statement so no transaction
 * runs long (BOS-416). Kept on purpose:
 *  - the newest event of each runner, because the runner's resume point (lastSeq) is read from it;
 *  - events of runs still going, so a long run's transcript and recovery never lose their start.
 * Nothing else reads old events: cost comes from cost_events and forensics read the session
 * transcript. Only the Runs page transcript reads them, and it says "No events are kept for this run" for an ended pruned run.
 * `stop` lets a demotion end the pass between batches.
 */
export async function pruneRunnerEvents(
  db: Db,
  opts: { days: number; batch?: number; now?: Date; stop?: () => boolean; maxBatches?: number },
): Promise<number> {
  const batch = opts.batch ?? 2000;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.days * 86_400_000);
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 500); i++) {
    if (opts.stop?.()) break;
    const res = await db.execute(sql`
      delete from runner_events where id in (
        select e.id from runner_events e
        where e.occurred_at < ${cutoff.toISOString()}::timestamptz
          and exists (select 1 from runner_events n where n.runner_id = e.runner_id and n.seq > e.seq)
          and not exists (select 1 from runs r where r.ended_at is null and r.id::text = e.payload->>'runId')
        limit ${batch}
      ) returning id`);
    const n = (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
    total += n;
    if (n < batch) break;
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

/** BOSSMAN_RUNNER_EVENTS_DAYS: days to keep (default 60); 0 or junk falls back to the default. */
export function runnerEventsDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 60;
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
