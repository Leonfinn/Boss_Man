// BOS-3548: watches each Boss Man folder the Server health disk card measures against its ceiling (packages/shared/src/folder-ceilings.ts).
//
// Two things make a folder worth telling the CEO about, and both are read from stored figures, never from a clock kept in memory:
//   - over: the folder has a ceiling and has been above it for 24 hours (the first hourly reading above it starts the clock);
//   - growing: the folder has NO ceiling and its size went up on each of the last 7 days in a row, by at least 1 GB in all.
// The disk pass (data-health.ts) records what it sees in one settings row each time it reads the folders; the stuck-work ledger
// (stuck-ledger-folders.ts) reads that row every minute to raise one CEO fault per folder, and the closer reads it to close the
// fault by itself when the folder is back under (or has stopped growing). Nothing here names a path or a host: only folder keys.
import { eq } from "drizzle-orm";
import { ceilingFor, GROWTH_DAYS_BEFORE_FAULT, GROWTH_FLOOR_BYTES, OVER_CEILING_HOURS } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

const WATCH_KEY = "folder_ceiling_watch";
const RAISED_KEY = "folder_ceiling_raised";
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** A folder no runner has reported for this long is of a runner that is gone: its watch is dropped, and its fault closes. */
const GONE_AFTER_MS = 3 * DAY_MS;

/** What was last seen of one folder. `ceiling` is the one in force when it was read (null: none). */
export type FolderWatch = {
  bytes: number;
  ceiling: number | null;
  /** When the folder was first seen above its ceiling in this stretch (null: not above it). */
  aboveSince: string | null;
  /** Days in a row (ending at the latest daily reading) the folder grew, and by how much over them. */
  growingDays: number;
  growthBytes: number;
  seenAt: string;
};
export type Watch = Record<string, FolderWatch>;

export type FolderFlag =
  | { key: string; mode: "over"; bytes: number; ceiling: number; since: string; hours: number }
  | { key: string; mode: "growing"; bytes: number; days: number; growthBytes: number };

/** A daily reading row: its day and the per-key sizes of that day (what server_size_readings keeps). */
export type DayParts = { day: string; parts: Record<string, number> | null };

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/**
 * How many days in a row, ending at the newest day, the folder's size went up, and by how much in all. A day with no reading ends
 * the run (a gap is not growth). `rows` may be in any order; only the last `GROWTH_DAYS_BEFORE_FAULT + 1` calendar days count.
 */
export function growthRun(key: string, rows: readonly DayParts[], at: Date): { days: number; bytes: number } {
  const byDay = new Map<string, number>(); // not state: a local of this one call
  for (const r of rows) {
    const v = r.parts?.[key];
    if (typeof v === "number" && Number.isFinite(v)) byDay.set(r.day, v);
  }
  // Newest reading is today's, or yesterday's when today has none yet (a fresh day before the first reading is not a break).
  let cursor = new Date(at.getTime());
  if (!byDay.has(dayKey(cursor))) cursor = new Date(cursor.getTime() - DAY_MS);
  let days = 0;
  let bytes = 0;
  for (let i = 0; i < GROWTH_DAYS_BEFORE_FAULT + 1; i++) {
    const cur = byDay.get(dayKey(new Date(cursor.getTime() - i * DAY_MS)));
    const before = byDay.get(dayKey(new Date(cursor.getTime() - (i + 1) * DAY_MS)));
    if (cur === undefined || before === undefined || cur <= before) break;
    days++;
    bytes += cur - before;
  }
  return { days, bytes };
}

/** A folder as the disk pass measured it; `runners` is how many runners' folders its bytes add up (left out: one). */
type MeasuredFolder = { key: string; bytes: number; runners?: number };

/** The new watch, from the old one and what was just measured. Pure. A folder not measured this time keeps its entry for 3 days. */
export function nextWatch(prev: Watch, folders: readonly MeasuredFolder[], rows: readonly DayParts[], at: Date, ceilingOf: (key: string, runners?: number) => number | null = ceilingFor): Watch {
  const out: Watch = {};
  for (const [key, w] of Object.entries(prev)) {
    if (at.getTime() - Date.parse(w.seenAt) < GONE_AFTER_MS) out[key] = w;
  }
  for (const f of folders) {
    const ceiling = ceilingOf(f.key, f.runners);
    const old = prev[f.key];
    const above = ceiling !== null && f.bytes > ceiling;
    // The same stretch above a ceiling goes on even when the ceiling was moved; a folder that had none starts a new stretch.
    const aboveSince = above ? (old?.aboveSince && old.ceiling !== null ? old.aboveSince : at.toISOString()) : null;
    const g = growthRun(f.key, rows, at);
    out[f.key] = { bytes: f.bytes, ceiling, aboveSince, growingDays: g.days, growthBytes: g.bytes, seenAt: at.toISOString() };
  }
  return out;
}

/** Whether a watched folder is a reason to tell the CEO now. */
export function flagOf(key: string, w: FolderWatch, at: Date): FolderFlag | null {
  if (w.ceiling !== null) {
    if (!w.aboveSince) return null;
    const since = Date.parse(w.aboveSince);
    const hours = (at.getTime() - since) / HOUR_MS;
    return hours >= OVER_CEILING_HOURS ? { key, mode: "over", bytes: w.bytes, ceiling: w.ceiling, since: w.aboveSince, hours: Math.floor(hours) } : null;
  }
  return w.growingDays >= GROWTH_DAYS_BEFORE_FAULT && w.growthBytes >= GROWTH_FLOOR_BYTES ? { key, mode: "growing", bytes: w.bytes, days: w.growingDays, growthBytes: w.growthBytes } : null;
}

async function readRow<T>(db: Db, key: string): Promise<T | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  return (row?.value as T | undefined) ?? null;
}
async function writeRow(db: Db, key: string, value: unknown): Promise<void> {
  await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

export async function readWatch(db: Db): Promise<Watch> {
  const v = await readRow<Watch>(db, WATCH_KEY);
  return v && typeof v === "object" ? v : {};
}

/** Called by the disk pass with the folders it just measured and the daily rows: keeps the watch up to date. No folders: nothing to record. */
export async function trackFolders(db: Db, folders: readonly MeasuredFolder[], rows: readonly DayParts[], at: Date, ceilingOf?: (key: string, runners?: number) => number | null): Promise<void> {
  if (!folders.length) return;
  const prev = await readWatch(db);
  const next = nextWatch(prev, folders, rows, at, ceilingOf);
  // Same facts as a moment ago and seen within the hour: only the "seen" times differ, so a page view does not rewrite the row for nothing.
  const facts = (w: Watch) => JSON.stringify(Object.keys(w).sort().map((k) => [k, w[k]!.bytes, w[k]!.ceiling, w[k]!.aboveSince, w[k]!.growingDays, w[k]!.growthBytes]));
  const newestSeen = Math.max(0, ...Object.values(prev).map((v) => Date.parse(v.seenAt)));
  if (facts(prev) === facts(next) && at.getTime() - newestSeen < HOUR_MS) return;
  await writeRow(db, WATCH_KEY, next);
}

/** Every folder that is a reason to tell the CEO now. */
export async function flaggedFolders(db: Db, at: Date): Promise<FolderFlag[]> {
  const out: FolderFlag[] = [];
  for (const [key, w] of Object.entries(await readWatch(db))) {
    const f = flagOf(key, w, at);
    if (f) out.push(f);
  }
  return out;
}

/** For the closer: the folder's flag now, or null when it is back under (or stopped growing, or is no longer measured). */
export async function folderFlag(db: Db, key: string, at: Date): Promise<FolderFlag | null> {
  const w = (await readWatch(db))[key];
  return w ? flagOf(key, w, at) : null;
}

/** When each folder's fault was raised in its current stretch (an answered card does not start a new one while the folder stays flagged). */
export async function readRaised(db: Db): Promise<Record<string, string>> {
  const v = await readRow<Record<string, string>>(db, RAISED_KEY);
  return v && typeof v === "object" ? v : {};
}
export async function writeRaised(db: Db, raised: Record<string, string>): Promise<void> {
  await writeRow(db, RAISED_KEY, raised);
}
