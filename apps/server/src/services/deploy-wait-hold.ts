// The soft hold of a waiting server update (BOS-420; the wait itself is deploy-wait.ts). Its own small module,
// with no imports beyond the schema and the wait table (update-waits.ts, itself schema-only), so the scheduler and both
// merge-check paths can read it without pulling in the decisions service. While a `deploy_wait` row exists (and is under
// 3 hours old) no new merge check starts and the scheduler starts at most `maxRuns` runs at once; what is already going
// finishes normally.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import { DEPLOY_WAIT_KEY, quietWaitEnd, serverWaitOf, type DeployWaitRow, type QuietWaitEnd } from "./update-waits.js";

export { DEPLOY_WAIT_KEY };
export const DEFAULT_QUIET_RUNS = 3;
/** The soft hold never lasts longer than this, in any phase; deploy-wait.ts then ends the wait with a page. */
export const SOFT_HOLD_MAX_MS = 3 * 60 * 60_000;

/** DEPLOY_QUIET_RUNS in the server's environment, else 3. */
export function quietRuns(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.DEPLOY_QUIET_RUNS);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : DEFAULT_QUIET_RUNS;
}

/**
 * `endsAt` (BOS-4330): when the wait the update is in now ends, by its own rule (update-waits.ts serverWaitOf), the same time
 * server_status updateWaits gives. `startedBy`: who or what started the update, in plain words, when the wait recorded it.
 * `endsBy`: what happens at the end of the quiet wait (quietWaitEnd): it goes ahead, goes ahead only with memory, or just lifts.
 */
export type SoftHold = { on: false } | { on: true; phase: string; maxRuns: number; approvedAt: string; endsAt?: string; startedBy?: string; endsBy?: QuietWaitEnd };

/**
 * BOS-1634: a limit as saved and as enforced. `because`, `since` and `until` are set only when `inForce` is lower than
 * `saved`, so a screen that shows this object can never show a silent difference.
 */
export type LimitInForce = { saved: number; inForce: number; because: string | null; since: string | null; until: string | null };

/**
 * BOS-1634: why the hold is on, in the owner's words, since when, and when the wait it is in now ends. BOS-4330: `until` is
 * that wait's own end (serverWaitOf, the time updateWaits shows), never later than the 3-hour cap; it was the cap alone, so
 * the banner said 20:42 for a wait that went ahead at 18:42. The hold carries on into the next wait (the build, the trial),
 * and `until` then moves to that wait's end. `startedBy` is added only when the wait recorded it.
 */
export function softHoldReason(h: Extract<SoftHold, { on: true }>): { because: string; since: string; until: string; startedBy?: string; endsBy?: QuietWaitEnd } {
  const because =
    h.phase === "waiting"
      ? "a server update is waiting for a quiet machine"
      : h.phase === "sent"
        ? "a server update is being applied"
        : "a server update has just gone live and its trial is still running";
  const cap = Date.parse(h.approvedAt) + SOFT_HOLD_MAX_MS;
  const own = h.endsAt ? Date.parse(h.endsAt) : NaN;
  const until = new Date(Number.isFinite(own) ? Math.min(own, cap) : cap).toISOString();
  return { because, since: h.approvedAt, until, ...(h.startedBy ? { startedBy: h.startedBy } : {}), ...(h.endsBy ? { endsBy: h.endsBy } : {}) };
}

/** BOS-1634: `saved` as the hold leaves it (at most `capTo` while it is on), with the reason when that is lower. */
export function limitUnderHold(saved: number, soft: SoftHold, capTo: number): LimitInForce {
  const inForce = soft.on ? Math.min(saved, capTo) : saved;
  const why = soft.on && inForce < saved ? softHoldReason(soft) : null;
  return { saved, inForce, because: why?.because ?? null, since: why?.since ?? null, until: why?.until ?? null };
}

export async function softHold(db: Db, now: Date = new Date(), maxRuns: number = quietRuns()): Promise<SoftHold> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
  const w = row?.value as (DeployWaitRow & { startedBy?: string }) | undefined;
  if (!w?.approvedAt) return { on: false };
  const since = Date.parse(w.approvedAt);
  if (!Number.isFinite(since) || now.getTime() - since > SOFT_HOLD_MAX_MS) return { on: false };
  const wait = serverWaitOf(w);
  const endsBy = quietWaitEnd(w);
  return { on: true, phase: w.phase ?? "waiting", maxRuns, approvedAt: w.approvedAt, ...(wait ? { endsAt: wait.endsAt } : {}), ...(w.startedBy ? { startedBy: w.startedBy } : {}), ...(endsBy ? { endsBy } : {}) };
}
