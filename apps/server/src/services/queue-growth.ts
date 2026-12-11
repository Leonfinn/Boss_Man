/**
 * The check queue's growth reading for the stuck-work ledger's `queue-growing` kind (BOS-3247, design section 10 row 1).
 * The queue length is stored once per ledger pass (a settings row, the last 6 readings), so a restart or a takeover keeps the
 * history. "Growing" is: on 3 passes in a row the length is higher than it was 3 passes before, and the oldest waiting check
 * has waited over 60 minutes. Whatever the slots are doing: on 17 Nov every slot was busy and the queue still reached 50.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, projects, settings } from "../db/schema.js";
import { checkQueue } from "./check-queue.js";
import { trainView } from "./merge-train.js";

export const QUEUE_READINGS_KEY = (companyId: string) => `queue_readings:${companyId}`;
export const QUEUE_READINGS_KEPT = 6;
export const QUEUE_PASSES = 3;
export const OLDEST_WAIT_MIN = 60;

export type QueueReading = { at: string; len: number };

/** Pure: each of the last 3 readings is higher than the one 3 passes before it. Needs 6 readings. */
export function lengthGrowing(readings: QueueReading[]): boolean {
  if (readings.length < QUEUE_READINGS_KEPT) return false;
  const r = readings.slice(-QUEUE_READINGS_KEPT).map((x) => x.len);
  for (let i = QUEUE_PASSES; i < QUEUE_READINGS_KEPT; i++) if (!(r[i]! > r[i - QUEUE_PASSES]!)) return false;
  return true;
}

export async function readings(db: Db, companyId: string): Promise<QueueReading[]> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, QUEUE_READINGS_KEY(companyId)));
  const v = row?.value;
  return Array.isArray(v) ? (v as QueueReading[]).filter((x) => x && typeof x.at === "string" && typeof x.len === "number") : [];
}

/**
 * How many servable checks of the company wait in the queue (state queued) and since when the oldest has waited.
 * Excludes merge jobs that no check machine can currently claim, matching checkQueue.serving(): non-fixesMain merges held by a
 * red main, and (while the merge train is on) non-fixesMain merges withheld while waiting for a merge-train seat (BOS-1504, BOS-4088).
 */
export async function queueNow(db: Db, companyId: string): Promise<{ len: number; oldestQueuedAt: Date | null }> {
  const queued = await db
    .select({
      projectId: checkJobs.projectId,
      ticketId: checkJobs.ticketId,
      kind: checkJobs.kind,
      fixesMain: checkJobs.fixesMain,
      queuedAt: checkJobs.queuedAt,
      mainState: projects.mainState,
    })
    .from(checkJobs)
    .leftJoin(projects, eq(projects.id, checkJobs.projectId))
    .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "queued")));

  const mayBeTrainHeld = queued.some((j) => j.kind === "merge" && !j.fixesMain && j.mainState !== "red");
  // not state: per-call cache of project train views for this queue snapshot.
  const views = new Map<string, ReturnType<typeof trainView>>();
  if (mayBeTrainHeld && (await checkQueue(db).train())) {
    for (const j of queued) {
      if (j.kind === "merge" && !j.fixesMain && j.mainState !== "red" && !views.has(j.projectId)) {
        views.set(j.projectId, trainView(j.projectId));
      }
    }
  }

  let len = 0;
  let oldestQueuedAt: Date | null = null;
  for (const j of queued) {
    if (j.kind === "merge" && !j.fixesMain) {
      if (j.mainState === "red") continue;
      if (views.get(j.projectId)?.withheld(j.ticketId)) continue;
    }
    len++;
    const at = j.queuedAt instanceof Date ? j.queuedAt : new Date(j.queuedAt);
    if (!oldestQueuedAt || at.getTime() < oldestQueuedAt.getTime()) oldestQueuedAt = at;
  }
  return { len, oldestQueuedAt };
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

/** One ledger pass's reading: appended and kept (last 6). Returns the readings now stored and the live facts. */
export async function recordQueueReading(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<{ readings: QueueReading[]; len: number; oldestMin: number }> {
  const now = await queueNow(db, companyId);
  const next = [...(await readings(db, companyId)), { at: at.toISOString(), len: now.len }].slice(-QUEUE_READINGS_KEPT);
  await db.insert(settings).values({ key: QUEUE_READINGS_KEY(companyId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
  return { readings: next, len: now.len, oldestMin: oldestMinFrom(now.oldestQueuedAt, at, floor) };
}

/** The condition the kind fires on, from the stored readings and the live queue. */
export async function queueGrowing(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<{ growing: boolean; len: number; oldestMin: number; before: number | null }> {
  const stored = await readings(db, companyId);
  const now = await queueNow(db, companyId);
  const oldestMin = oldestMinFrom(now.oldestQueuedAt, at, floor);
  return { growing: lengthGrowing(stored) && oldestMin > OLDEST_WAIT_MIN, len: now.len, oldestMin, before: stored.length >= QUEUE_READINGS_KEPT ? stored[stored.length - 1 - QUEUE_PASSES]!.len : null };
}

/** The closer and the rule's `met`: why the queue is no longer growing, or null while it still is. */
export async function queueGrowthOverReason(db: Db, companyId: string, at: Date, floor: Date | null = null): Promise<string | null> {
  const g = await queueGrowing(db, companyId, at, floor);
  if (g.growing) return null;
  return g.oldestMin <= OLDEST_WAIT_MIN ? `the oldest waiting check has waited ${g.oldestMin} minutes, not over ${OLDEST_WAIT_MIN}` : "the queue is no longer longer than 3 passes ago";
}
