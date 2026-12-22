/**
 * The check queue's growth reading for the stuck-work ledger's `queue-growing` kind (BOS-3247, design section 10 row 1).
 * The queue length is sampled every QUEUE_SAMPLE_MIN minutes (a settings row, the last 6 readings), so a restart or a takeover
 * keeps the history. "Growing" is: on 3 samples in a row the length is higher than it was 3 samples before, the latest 3-sample
 * window shows net growth at or above MIN_GROWING_LEN (BOS-4116), and the oldest non-yielding waiting check has waited over 60
 * minutes. Sampling every 5 minutes (6 readings = 25 minutes of history, 15-minute comparison span) measures sustained growth
 * instead of 1-minute arrival jitter against 10-25 minute checks (BOS-4509). Whatever the slots are doing: on 17 Nov every slot
 * was busy and the queue still reached 50.
 */
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, checkJobs, projects, settings, tickets } from "../db/schema.js";
import { checkPriority, isBackgroundLaneTitle, laneAgeMinutes } from "./check-gate.js";
import { QUICK_CEILING_MIN, QUICK_STARVE_MS, checkQueue } from "./check-queue.js";
import { trainView } from "./merge-train.js";

export const QUEUE_READINGS_KEY = (companyId: string) => `queue_readings:${companyId}`;
export const QUEUE_READINGS_KEPT = 6;
/** BOS-4509: the minimum gap between stored readings, so arrivals between checks do not move one 5-minute window. */
export const QUEUE_SAMPLE_MIN = 5;
export const QUEUE_PASSES = 3;
export const MIN_GROWING_LEN = 3;
export const OLDEST_WAIT_MIN = 60;

export type QueueReading = { at: string; len: number };

/**
 * Pure: genuine sustained queue growth over the last 3 samples (needs 6 readings).
 * Requires each of the last 3 readings to exceed the one 3 samples earlier, net growth across the last 3 readings
 * (`r[5] > r[3]`) so a single +1/+k step held flat (e.g. [1, 1, 1, 2, 2, 2]) or a draining burst does not fire,
 * and a latest depth of at least MIN_GROWING_LEN so tiny 0→1→2 blips do not fire (BOS-4116).
 */
export function lengthGrowing(readings: QueueReading[]): boolean {
  if (readings.length < QUEUE_READINGS_KEPT) return false;
  const r = readings.slice(-QUEUE_READINGS_KEPT).map((x) => x.len);
  for (let i = QUEUE_PASSES; i < QUEUE_READINGS_KEPT; i++) if (!(r[i]! > r[i - QUEUE_PASSES]!)) return false;
  const latest = r[QUEUE_READINGS_KEPT - 1]!;
  return latest >= MIN_GROWING_LEN && latest > r[QUEUE_PASSES]!;
}

/**
 * Pure: when a servable queued check's non-yielding wait begins, or null if it yields indefinitely (BOS-4116).
 * Ordinary, urgent, fixesMain, and moved-to-front checks count from `enqueuedAt` (BOS-4327: not `queuedAt`, which
 * a restacked merge keeps from its earlier job for its place in line).
 * A tier-2 background-lane check intentionally yields to newer ordinary work (BOS-1403 / BOS-1803):
 * - pre_review stops yielding at `laneAgeMs` (when > 0), because check-queue ranks a starved tier-1 quick check ahead
 *   of a tier-2 one until the lane age ends (BOS-4463); when ageing is off (0) it counts from `QUICK_STARVE_MS`;
 * - merge stops yielding at `laneAgeMs` (when > 0), or yields indefinitely when `laneAgeMs <= 0`.
 */
export function effectiveWaitStart(
  job: { kind: string; enqueuedAt: Date; priority: number; fixesMain: boolean; frontAt: Date | null },
  laneAgeMs: number,
): Date | null {
  if (job.fixesMain || job.frontAt || job.priority !== 2) return job.enqueuedAt;
  if (job.kind === "pre_review") {
    const deferMs = laneAgeMs > 0 ? laneAgeMs : QUICK_STARVE_MS;
    return new Date(job.enqueuedAt.getTime() + deferMs);
  }
  if (laneAgeMs <= 0) return null;
  return new Date(job.enqueuedAt.getTime() + laneAgeMs);
}

export type OverdueQuickCheck = { id: string; ticketId: string; title: string | null; minutes: number; deferred: boolean };

/**
 * BOS-4463: queued pre-review checks whose wait past the line's ceiling is overdue, ordered oldest first. A tier-2
 * background-lane check is measured only after its deferral window ends (the lane age, or QUICK_STARVE_MS when ageing is
 * off), matching check-queue's ranking, so intentional yielding does not raise quick-check-overdue. `floor` (an update
 * hold's end) is applied after the deferral, as in queue-growth's readings.
 */
export async function overdueQuickChecks(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<OverdueQuickCheck[]> {
  const queued = await db
    .select({
      id: checkJobs.id,
      ticketId: checkJobs.ticketId,
      queuedAt: checkJobs.queuedAt,
      priority: checkJobs.priority,
      fixesMain: checkJobs.fixesMain,
      frontAt: checkJobs.frontAt,
      hasTicket: tickets.id,
      urgent: tickets.urgent,
      fixesMergeCheck: tickets.fixesMergeCheck,
      ticketTitle: tickets.title,
      agentTitle: agents.title,
    })
    .from(checkJobs)
    .leftJoin(tickets, eq(tickets.id, checkJobs.ticketId))
    .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "queued"), eq(checkJobs.kind, "pre_review")))
    .orderBy(asc(checkJobs.queuedAt));
  let laneAgeMs: number | null = null;
  const out: OverdueQuickCheck[] = [];
  for (const j of queued) {
    const priority = j.hasTicket
      ? checkPriority({ urgent: j.urgent, fixesMergeCheck: j.fixesMergeCheck, title: j.ticketTitle, background: isBackgroundLaneTitle(j.agentTitle) })
      : j.priority;
    const deferred = priority === 2 && !j.fixesMain && !j.frontAt;
    let start = j.queuedAt;
    if (deferred) {
      laneAgeMs ??= (await laneAgeMinutes(db)) * 60_000;
      start = effectiveWaitStart({ kind: "pre_review", enqueuedAt: j.queuedAt, priority, fixesMain: j.fixesMain, frontAt: j.frontAt }, laneAgeMs) ?? j.queuedAt;
    }
    if (floor && floor.getTime() > start.getTime()) start = floor;
    const elapsed = at.getTime() - start.getTime();
    if (elapsed <= QUICK_CEILING_MIN * 60_000) continue;
    out.push({ id: j.id, ticketId: j.ticketId, title: j.ticketTitle ?? null, minutes: Math.floor(elapsed / 60_000), deferred });
  }
  return out;
}

export async function readings(db: Db, companyId: string): Promise<QueueReading[]> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, QUEUE_READINGS_KEY(companyId)));
  const v = row?.value;
  return Array.isArray(v) ? (v as QueueReading[]).filter((x) => x && typeof x.at === "string" && typeof x.len === "number") : [];
}

/**
 * How many servable checks of the company wait in the queue (state queued) and since when the oldest non-yielding check has waited.
 * Excludes merge jobs that no check machine can currently claim, matching checkQueue.serving(): non-fixesMain merges held by a
 * red main, and (while the merge queue is on) non-fixesMain merges withheld while waiting for a merge slot (BOS-1504, BOS-4088).
 * Tier-2 background-lane checks still count in `len`, but their intentional deferral window is excluded from `oldestQueuedAt` (BOS-4116).
 */
export async function queueNow(db: Db, companyId: string, at?: Date): Promise<{ len: number; oldestQueuedAt: Date | null }> {
  const queued = await db
    .select({
      projectId: checkJobs.projectId,
      ticketId: checkJobs.ticketId,
      kind: checkJobs.kind,
      priority: checkJobs.priority,
      fixesMain: checkJobs.fixesMain,
      frontAt: checkJobs.frontAt,
      enqueuedAt: checkJobs.enqueuedAt,
      mainState: projects.mainState,
      hasTicket: tickets.id,
      urgent: tickets.urgent,
      fixesMergeCheck: tickets.fixesMergeCheck,
      ticketTitle: tickets.title,
      agentTitle: agents.title,
    })
    .from(checkJobs)
    .leftJoin(projects, eq(projects.id, checkJobs.projectId))
    .leftJoin(tickets, eq(tickets.id, checkJobs.ticketId))
    .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "queued")));

  const mayBeTrainHeld = queued.some((j) => j.kind === "merge" && !j.fixesMain && j.mainState !== "red");
  // not state: per-call cache of project merge-queue views for this queue snapshot.
  const views = new Map<string, ReturnType<typeof trainView>>();
  if (mayBeTrainHeld && (await checkQueue(db).train())) {
    for (const j of queued) {
      if (j.kind === "merge" && !j.fixesMain && j.mainState !== "red" && !views.has(j.projectId)) {
        views.set(j.projectId, trainView(j.projectId));
      }
    }
  }

  const servable: Array<{ kind: string; enqueuedAt: Date; priority: number; fixesMain: boolean; frontAt: Date | null }> = [];
  for (const j of queued) {
    if (j.kind === "merge" && !j.fixesMain) {
      if (j.mainState === "red") continue;
      if (views.get(j.projectId)?.withheld(j.ticketId)) continue;
    }
    const priority = j.hasTicket
      ? checkPriority({
          urgent: j.urgent,
          fixesMergeCheck: j.fixesMergeCheck,
          title: j.ticketTitle,
          background: isBackgroundLaneTitle(j.agentTitle),
        })
      : j.priority;
    const enqueuedAt = j.enqueuedAt instanceof Date ? j.enqueuedAt : new Date(j.enqueuedAt);
    const frontAt = j.frontAt ? (j.frontAt instanceof Date ? j.frontAt : new Date(j.frontAt)) : null;
    servable.push({ kind: j.kind, enqueuedAt, priority, fixesMain: j.fixesMain, frontAt });
  }

  const hasYieldingTier2 = servable.some((j) => !j.fixesMain && !j.frontAt && j.priority === 2);
  const laneAgeMs = hasYieldingTier2 ? (await laneAgeMinutes(db)) * 60_000 : 0;

  let oldestQueuedAt: Date | null = null;
  for (const j of servable) {
    const waitStart = effectiveWaitStart(j, laneAgeMs);
    if (!waitStart) continue;
    if (at && waitStart.getTime() > at.getTime()) continue;
    if (!oldestQueuedAt || waitStart.getTime() < oldestQueuedAt.getTime()) oldestQueuedAt = waitStart;
  }
  return { len: servable.length, oldestQueuedAt };
}

/**
 * BOS-3992: the oldest queued check's wait in minutes, measured from `floor` (an update hold's end) when that is later than
 * the check queued, so held time never counts.
 */
export function oldestMinFrom(oldestQueuedAt: Date | null, at: Date, floor: Date | null = null): number {
  if (!oldestQueuedAt) return 0;
  const start = floor && floor.getTime() > oldestQueuedAt.getTime() ? floor : oldestQueuedAt;
  return Math.floor((at.getTime() - start.getTime()) / 60_000);
}

/**
 * One ledger pass's reading: appended and kept (last 6) only once QUEUE_SAMPLE_MIN minutes have passed since the last stored
 * reading (BOS-4509), so the ledger's 1-minute passes do not turn short arrival jitter into sustained growth. Returns the
 * readings now stored and the live facts.
 */
export async function recordQueueReading(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<{ readings: QueueReading[]; len: number; oldestMin: number }> {
  const now = await queueNow(db, companyId, at);
  const stored = await readings(db, companyId);
  const last = stored[stored.length - 1];
  const lastMs = last ? Date.parse(last.at) : NaN;
  const due = !last || !Number.isFinite(lastMs) || at.getTime() - lastMs >= QUEUE_SAMPLE_MIN * 60_000;
  let next = stored;
  if (due) {
    next = [...stored, { at: at.toISOString(), len: now.len }].slice(-QUEUE_READINGS_KEPT);
    await db.insert(settings).values({ key: QUEUE_READINGS_KEY(companyId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
  }
  return { readings: next, len: now.len, oldestMin: oldestMinFrom(now.oldestQueuedAt, at, floor) };
}

/** The condition the kind fires on, from the stored readings and the live queue. */
export async function queueGrowing(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<{ growing: boolean; len: number; oldestMin: number; before: number | null }> {
  const stored = await readings(db, companyId);
  const now = await queueNow(db, companyId, at);
  const oldestMin = oldestMinFrom(now.oldestQueuedAt, at, floor);
  return { growing: lengthGrowing(stored) && oldestMin > OLDEST_WAIT_MIN, len: now.len, oldestMin, before: stored.length >= QUEUE_READINGS_KEPT ? stored[stored.length - 1 - QUEUE_PASSES]!.len : null };
}

/**
 * The closer and the rule's `met`: why an open `queue-growing` fault is over, or null while the overdue backlog stands (BOS-4122).
 * Keeps `queueGrowing` as the opening trigger while refusing to close on a 3-pass plateau while servable checks still wait over
 * `OLDEST_WAIT_MIN`; closes only once the servable queue empties or its oldest wait drops to `OLDEST_WAIT_MIN` or below.
 * BOS-3992: `floor` (an update hold's end) keeps held time from counting, so the deadline re-anchors after a hold.
 */
export async function queueGrowthOverReason(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<string | null> {
  const g = await queueGrowing(db, companyId, at, floor);
  if (g.len === 0) return "no servable checks wait in the queue";
  const oldestMin = Math.max(0, g.oldestMin);
  if (oldestMin <= OLDEST_WAIT_MIN) {
    return `the oldest waiting check has waited ${oldestMin} minutes, not over ${OLDEST_WAIT_MIN}`;
  }
  return null;
}
