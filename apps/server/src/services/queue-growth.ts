/**
 * The check queue's growth reading for the stuck-work ledger's `queue-growing` kind (BOS-3247, design section 10 row 1).
 * The queue length is stored once per ledger pass (a settings row, the last 6 readings), so a restart or a takeover keeps the
 * history. "Growing" is: on 3 passes in a row the length is higher than it was 3 passes before, and the oldest waiting check
 * has waited over 60 minutes. Whatever the slots are doing: on 17 Nov every slot was busy and the queue still reached 50.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, settings } from "../db/schema.js";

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

/** How many checks of the company wait in the queue (state queued) and since when the oldest has waited. */
export async function queueNow(db: Db, companyId: string): Promise<{ len: number; oldestQueuedAt: Date | null }> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int`, oldest: sql<Date | string | null>`min(${checkJobs.queuedAt})` })
    .from(checkJobs)
    .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.state, "queued")));
  return { len: Number(r?.n ?? 0), oldestQueuedAt: r?.oldest ? new Date(r.oldest) : null };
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
