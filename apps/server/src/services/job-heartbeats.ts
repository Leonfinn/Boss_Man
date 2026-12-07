/**
 * Job heartbeats (DR-085, BOS-3246; design 3.4 of engineering/stuck-work-caught-from-deadlines-and-failure-events-not-timers-bos-3232).
 *
 * Every recurring job leaves one row at the end of each pass (background.ts calls `record`), and two readers use the rows:
 *   - the watcher (stuck-ledger.ts `watchJobs`, its own 30 s timer, never a sweep step) raises `job:<name>` when a job has not
 *     had a good pass for its deadline;
 *   - /api/health shows each job's age and answers 503 when the minute sweep has had no good pass for 5 minutes.
 *
 * Both measure from `max(the job's last good pass, this process's start, this process's promotion to leader)`: the row a
 * previous leader left behind is never held against a server that has only just started, so a restart or a blue/green switch
 * starts every clock at zero (the grace in the plan's "Real use"). A standby runs no loops and is never judged.
 */
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { jobHeartbeats } from "../db/schema.js";

/** The job /api/health answers 503 for: the minute sweep (main.ts "sweep"). */
export const SWEEP_JOB = "sweep";
/** How long the minute sweep may go without a good pass before /api/health answers 503 (BOSSMAN_JOB_STALE_MS overrides it). */
export const SWEEP_STALE_MS = 5 * 60_000;
/** A job's deadline is twice its interval, but never under this: a pass that legitimately takes minutes must not trip it. */
export const DUE_FLOOR_MS = 3 * 60_000;
/** The heartbeat the host-report receipt writes (host-facts.ts) when a report with a new `reportedAt` arrives. */
export const HOST_REPORT_JOB = "host-report";

/** Plain names for the card words; a job not listed is shown by its loop name. */
export const JOB_LABELS: Record<string, string> = {
  sweep: "minute sweep",
  watchdog: "Scrum Master watchdog",
  "github watch": "GitHub issues watcher",
  "main CI watch": "main CI watcher",
  "daily backup watch": "daily backup watch",
  "self-deploy sync": "update and release-log sync",
  "stuck ledger": "stuck-work ledger",
  "alert ladder": "alert ladder",
  "host-report": "host report",
};

/** One job the watcher judges: its loop name, how often it runs, its own deadline if it has one, and whether it is judged only once it has a row. */
export type JobWatch = { name: string; intervalMs: number; dueMs?: number; rowOnly?: boolean };

export type JobAge = { name: string; ageMs: number; dueMs: number; ok: boolean; result: string; lastFinishedAt: string | null };

/**
 * How one finished pass is recorded. A pass that returns (the minute sweep catches every step's error and timeout and returns
 * `failedSteps`) is only a good pass when no step failed: a sweep whose steps fail every minute is the 28 Nov shape and must
 * not keep `okAt` fresh. One failed step in one pass costs nothing (the next clean pass moves `okAt`); the deadline only
 * trips when no pass has been clean for the whole of it.
 */
export function passOutcome(end: { ok: boolean; result: unknown; error?: unknown }): { ok: boolean; result: string } {
  if (!end.ok) return { ok: false, result: `error: ${end.error instanceof Error ? end.error.message : String(end.error)}` };
  const failed = (end.result as { failedSteps?: unknown } | null | undefined)?.failedSteps;
  const names = Array.isArray(failed) ? failed.map(String) : [];
  const n = names.length || (typeof failed === "number" ? failed : 0);
  if (n === 0) return { ok: true, result: "ok" };
  return { ok: false, result: `ended, ${n} step${n === 1 ? "" : "s"} failed${names.length ? `: ${names.slice(0, 5).join(", ")}` : ""}` };
}

export const dueFor =(intervalMs: number, own?: number) => own ?? Math.max(2 * intervalMs, DUE_FLOOR_MS);

export function jobHeartbeatService(db: Db, deps: { now?: () => Date; log?: (m: string) => void; staleMs?: () => number }) {
  const now = deps.now ?? (() => new Date());
  // shortcut: this process's own start and promotion times, lost with it, which is exactly what they mark (a new process has a new grace).
  const startedAt = now();
  let promotedAt: Date | null = null;

  const baseline = (okAt: Date | null): number => Math.max(okAt?.getTime() ?? 0, startedAt.getTime(), promotedAt?.getTime() ?? 0);

  // shortcut: the jobs the watcher judges, set once by main.ts from its loop list; lost on restart, harmless because main.ts sets it again at start-up.
  let watch: JobWatch[] = [];

  return {
    /** bg.startBackground() ran: from now this server's loops are running, so their clocks start here. */
    markBackgroundStarted() {
      promotedAt = now();
    },

    /** The later of this process's start and its promotion: the "just restarted" clock other watchers (worker-watch.ts) share. */
    startedAtOrPromoted(): Date {
      return promotedAt && promotedAt.getTime() > startedAt.getTime() ? promotedAt : startedAt;
    },

    /** main.ts names the jobs the watcher judges (every loop with `beat`, plus the host report). */
    setWatched(list: JobWatch[]) {
      watch = list;
    },
    watched(): JobWatch[] {
      return watch;
    },

    /**
     * The end of one pass. Best effort: a failed write is logged, never thrown, so a database fault cannot stop a loop.
     * `ok` is a pass that ended without a throw; `okAt` only moves on those.
     */
    async record(name: string, p: { ok: boolean; result: string; intervalMs: number; dueMs?: number }): Promise<void> {
      const at = now();
      const dueMs = dueFor(p.intervalMs, p.dueMs);
      const result = p.result.slice(0, 500);
      try {
        await db
          .insert(jobHeartbeats)
          .values({ name, finishedAt: at, okAt: p.ok ? at : null, result, intervalMs: p.intervalMs, dueMs })
          .onConflictDoUpdate({
            target: jobHeartbeats.name,
            set: { finishedAt: at, result, intervalMs: p.intervalMs, dueMs, ...(p.ok ? { okAt: at } : {}) },
          });
      } catch (err) {
        deps.log?.(`job heartbeat for ${name} not written: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    /** Each stored job with its age (from the later of its last good pass and this process's start) and whether it is in time. */
    async ages(at: Date = now()): Promise<JobAge[]> {
      const rows = await db.select().from(jobHeartbeats).orderBy(jobHeartbeats.name);
      return rows.map((r) => {
        const ageMs = Math.max(0, at.getTime() - baseline(r.okAt));
        return { name: r.name, ageMs, dueMs: r.dueMs, ok: ageMs <= r.dueMs, result: r.result, lastFinishedAt: r.finishedAt.toISOString() };
      });
    },

    /**
     * Jobs in `watch` that are overdue now. A watched job with no row yet is measured from this process's start, so a loop
     * that has never ended a pass raises too, once its deadline has passed. `rowOnly` names (the host report) are watched
     * only once they have a row: a host with no deployer never writes one.
     */
    async overdue(list: JobWatch[], at: Date = now()): Promise<JobAge[]> {
      const rows = new Map((await db.select().from(jobHeartbeats)).map((r) => [r.name, r]));
      const out: JobAge[] = [];
      for (const w of list) {
        const r = rows.get(w.name);
        if (!r && w.rowOnly) continue;
        const dueMs = r?.dueMs ?? dueFor(w.intervalMs, w.dueMs);
        const ageMs = Math.max(0, at.getTime() - baseline(r?.okAt ?? null));
        if (ageMs > dueMs) out.push({ name: w.name, ageMs, dueMs, ok: false, result: r?.result ?? "no pass has ended since this server started", lastFinishedAt: r?.finishedAt.toISOString() ?? null });
      }
      return out;
    },

    /**
     * What /api/health shows and answers. `unhealthy` is true only for a leader (or a single server) whose minute sweep has had
     * no good pass for the stale limit; a standby runs no loops and is never judged. A database failure shows `jobs: null`
     * and a healthy answer: database trouble is /api/ready's to report.
     */
    async health(role: string, at: Date = now()): Promise<{ jobs: Record<string, { ageSeconds: number; ok: boolean }> | null; unhealthy: boolean; why: string | null }> {
      let ages: JobAge[];
      try {
        ages = await Promise.race([this.ages(at), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out")), 2000).unref())]);
      } catch {
        return { jobs: null, unhealthy: false, why: null };
      }
      const jobs: Record<string, { ageSeconds: number; ok: boolean }> = {};
      for (const a of ages) jobs[a.name] = { ageSeconds: Math.round(a.ageMs / 1000), ok: a.ok };
      if (role === "standby") return { jobs, unhealthy: false, why: null };
      const limit = deps.staleMs?.() ?? SWEEP_STALE_MS;
      const sweep = ages.find((a) => a.name === SWEEP_JOB);
      // No row at all: the sweep has never ended a pass in this database; judge it from the process start like any other.
      const ageMs = sweep ? sweep.ageMs : Math.max(0, at.getTime() - baseline(null));
      if (ageMs > limit) {
        jobs[SWEEP_JOB] = { ageSeconds: Math.round(ageMs / 1000), ok: false };
        return { jobs, unhealthy: true, why: `the minute sweep has had no good pass for ${ageMs < 120_000 ? `${Math.round(ageMs / 1000)} seconds` : `${Math.round(ageMs / 60_000)} minutes`}` };
      }
      return { jobs, unhealthy: false, why: null };
    },

    /** One stored row, for tests and server_status. */
    async row(name: string) {
      const [r] = await db.select().from(jobHeartbeats).where(eq(jobHeartbeats.name, name));
      return r ?? null;
    },

    /** Rows older than a week are for jobs that no longer exist; dropping them keeps the table small. */
    async prune(at: Date = now()): Promise<void> {
      await db.delete(jobHeartbeats).where(sql`${jobHeartbeats.finishedAt} < ${new Date(at.getTime() - 7 * 86_400_000)}`);
    },
  };
}

export type JobHeartbeats = ReturnType<typeof jobHeartbeatService>;
