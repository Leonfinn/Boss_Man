// BOS-3729 (from the Dec 2026 review, F5): the price of frequent updates, per UTC day, so it can be judged.
// A new server took charge 29 times in 7 days and 25 merge attempts were restarted by it; on 4 Dec four
// update waits of 32 to 36 minutes held new run starts for over two hours. This does not try to cut updates
// (the owner chose fast fixes); it only measures them.
//
// Everything here comes from records Boss Man already keeps:
//   - server switches: one "takeover" merge_line row per company each time a server takes charge (merge-line.ts)
//   - merge attempts restarted by a switch: the "attempt" rows the resume-after-a-switch pass writes, whose `by`
//     begins with RESTARTED_ATTEMPT_PREFIX (sweeps.ts resumeMergesOnPromotion, DR-026)
//   - update holds: one update_holds row per runner-update hold, kept after the hold itself is gone
//     (update-hold-history.ts); the minutes a day held new starts is the UNION of their intervals, so two holds
//     that overlap count once.
// No new per-request logging: the figures are read from those records and kept as one settings row per company.
// Size ceiling: at most UPDATE_IMPACT_KEEP_DAYS (30) daily entries, five small numbers each, about 5 KB per company.
// writeStored() slices to the newest 30 and drops anything outside the window, so the row cannot grow past that
// ceiling; nothing needs to alert on it because the pruning is structural. refresh() recomputes the window and prunes
// older entries in the same pass.
import { and, eq, gte, isNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, settings, updateHolds } from "../db/schema.js";

/** How many days the owner's screens show. */
export const UPDATE_IMPACT_SHOW_DAYS = 14;
/** Retention ceiling: at most this many daily rows per company. */
export const UPDATE_IMPACT_KEEP_DAYS = 30;
/** A server's row for one company's daily figures lives under this key, followed by the company id. */
export const UPDATE_IMPACT_KEY = "update_impact_days:";
/** The `by` the resume-after-a-switch pass writes on an `attempt` row (BOS-1399/DR-026). */
export const RESTARTED_ATTEMPT_PREFIX = "Boss Man (the server restarted";
/** Stored rows are recomputed at most this often when read, so today's figures stay current without a write per poll. */
export const REFRESH_EVERY_MS = 5 * 60_000;

export type UpdateImpactDay = {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  /** How many times a server took charge (a deploy, deployer switch, promotion or restart). */
  serverUpdates: number;
  /** How many runner updates started. */
  runnerUpdates: number;
  /** Minutes new run starts were held by an update hold, overlapping holds counted once. */
  heldMinutes: number;
  /** Merge attempts the resume-after-a-switch pass restarted. */
  restartedMerges: number;
};

type Stored = { refreshedAt: string; days: UpdateImpactDay[] };
type HoldInterval = { start: number; end: number };

const DAY_MS = 86_400_000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const dayStart = (day: string) => new Date(`${day}T00:00:00.000Z`);
const addDays = (day: string, n: number) => dayKey(new Date(dayStart(day).getTime() + n * DAY_MS));

function blank(day: string): UpdateImpactDay {
  return { day, serverUpdates: 0, runnerUpdates: 0, heldMinutes: 0, restartedMerges: 0 };
}

/**
 * Sums the parts of each interval inside one UTC day, counting minutes shared by two overlapping holds once.
 * Exported so the overlap rule can be tested on its own.
 */
export function heldMinutesOnDay(day: string, intervals: HoldInterval[]): number {
  const start = dayStart(day).getTime();
  const end = start + DAY_MS;
  const parts = intervals
    .map((i) => ({ s: Math.max(i.start, start), e: Math.min(i.end, end) }))
    .filter((p) => p.e > p.s)
    .sort((a, b) => a.s - b.s);
  let total = 0;
  let openStart = 0;
  let openEnd = 0;
  let open = false;
  for (const p of parts) {
    if (!open) {
      openStart = p.s;
      openEnd = p.e;
      open = true;
    } else if (p.s <= openEnd) openEnd = Math.max(openEnd, p.e);
    else {
      total += openEnd - openStart;
      openStart = p.s;
      openEnd = p.e;
    }
  }
  if (open) total += openEnd - openStart;
  return Math.round(total / 60_000);
}

function isDay(v: unknown): v is UpdateImpactDay {
  if (!v || typeof v !== "object") return false;
  const d = v as Record<string, unknown>;
  return typeof d.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.day) && ["serverUpdates", "runnerUpdates", "heldMinutes", "restartedMerges"].every((k) => typeof d[k] === "number" && Number.isFinite(d[k]));
}

export function updateImpactService(db: Db, now: () => Date = () => new Date()) {
  function keyFor(companyId: string) {
    return `${UPDATE_IMPACT_KEY}${companyId}`;
  }

  async function readStored(companyId: string): Promise<Stored | null> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, keyFor(companyId)));
    const v = row?.value as Partial<Stored> | undefined;
    if (!v || !Array.isArray(v.days)) return null;
    const days = v.days.filter(isDay).slice().sort((a, b) => a.day.localeCompare(b.day));
    return { refreshedAt: typeof v.refreshedAt === "string" ? v.refreshedAt : "", days };
  }

  async function writeStored(companyId: string, days: UpdateImpactDay[]): Promise<UpdateImpactDay[]> {
    const today = dayKey(now());
    const cutoff = addDays(today, -(UPDATE_IMPACT_KEEP_DAYS - 1));
    // The ceiling: keep only the newest window, at most UPDATE_IMPACT_KEEP_DAYS rows.
    const kept = days
      .filter((d) => d.day >= cutoff && d.day <= today)
      .sort((a, b) => a.day.localeCompare(b.day))
      .slice(-UPDATE_IMPACT_KEEP_DAYS);
    const value: Stored = { refreshedAt: now().toISOString(), days: kept };
    await db.insert(settings).values({ key: keyFor(companyId), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return kept;
  }

  /** The figures for each day in [fromDay, toDay], computed from the records Boss Man already keeps. */
  async function sourceDays(companyId: string, fromDay: string, toDay: string): Promise<UpdateImpactDay[]> {
    const from = dayStart(fromDay);
    const to = new Date(dayStart(toDay).getTime() + DAY_MS);
    const byDay = new Map<string, UpdateImpactDay>();
    for (let d = fromDay; d <= toDay; d = addDays(d, 1)) byDay.set(d, blank(d));

    // Server switches and the merges a switch restarted: merge_line rows of this company.
    const rows = await db
      .select({ at: activity.at, detail: activity.detail })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), eq(activity.kind, "merge_line"), gte(activity.at, from), lt(activity.at, to)));
    for (const r of rows) {
      const d = byDay.get(dayKey(r.at));
      if (!d) continue;
      const e = r.detail as { event?: unknown; by?: unknown };
      if (e.event === "takeover") d.serverUpdates++;
      else if (e.event === "attempt" && typeof e.by === "string" && e.by.startsWith(RESTARTED_ATTEMPT_PREFIX)) d.restartedMerges++;
    }

    // Update holds are server-wide: one row per hold, kept after the hold's settings row is gone. A hold that began
    // before the window can still cover the first day, so it is read too; a wrap-up is not an update and is left out.
    const holds = await db
      .select({ startedAt: updateHolds.startedAt, endedAt: updateHolds.endedAt, kind: updateHolds.kind })
      .from(updateHolds)
      .where(and(lt(updateHolds.startedAt, to), or(isNull(updateHolds.endedAt), gte(updateHolds.endedAt, from))));
    // Only runner-update holds count as "held for an update": a settings or wrap-up hold also keeps starts out but is
    // not the price of an update, so it is left out.
    const at = now();
    const intervals: HoldInterval[] = [];
    for (const h of holds) {
      if (h.kind !== "update") continue;
      const start = h.startedAt.getTime();
      const end = (h.endedAt ?? at).getTime();
      if (end <= start) continue;
      intervals.push({ start, end });
      const d = byDay.get(dayKey(h.startedAt));
      if (d) d.runnerUpdates++;
    }
    for (const d of byDay.values()) d.heldMinutes = heldMinutesOnDay(d.day, intervals);
    return [...byDay.values()];
  }

  /**
   * Recompute the retained window for one company and prune older rows in the same pass. The source records
   * (merge_line activity and update_holds) cover the whole retained window here, so the fresh figures are the
   * stored ones; writeStored drops anything older than UPDATE_IMPACT_KEEP_DAYS days.
   */
  async function refresh(companyId: string): Promise<UpdateImpactDay[]> {
    const today = dayKey(now());
    const from = addDays(today, -(UPDATE_IMPACT_KEEP_DAYS - 1));
    return writeStored(companyId, await sourceDays(companyId, from, today));
  }

  /**
   * The last `days` UTC days, oldest first, zeros where a day had nothing. Recomputes first when the stored rows are
   * missing or older than REFRESH_EVERY_MS, so today's figures stay current without a write on every poll.
   */
  async function recent(companyId: string, days = UPDATE_IMPACT_SHOW_DAYS): Promise<UpdateImpactDay[]> {
    const today = dayKey(now());
    let stored = await readStored(companyId);
    const stale = !stored || !stored.refreshedAt || now().getTime() - Date.parse(stored.refreshedAt) > REFRESH_EVERY_MS;
    if (stale) stored = { refreshedAt: now().toISOString(), days: await refresh(companyId) };
    const byDay = new Map((stored?.days ?? []).map((d) => [d.day, d]));
    const out: UpdateImpactDay[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const k = addDays(today, -i);
      out.push(byDay.get(k) ?? blank(k));
    }
    return out;
  }

  return { refresh, recent, sourceDays };
}
export type UpdateImpactService = ReturnType<typeof updateImpactService>;
