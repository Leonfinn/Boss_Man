// BOS-3729 (from the Dec 2026 review, F5): the price of frequent updates, per UTC day, so it can be judged.
// A new server took charge 29 times in 7 days and 25 merge attempts were restarted by it; on 4 Dec four
// update waits of 32 to 36 minutes held new run starts for over two hours. This does not try to cut updates
// (the owner chose fast fixes); it only measures them.
//
// Everything here comes from records Boss Man already keeps:
//   - server switches: one "takeover" merge_line row per company each time a server takes charge (merge-line.ts)
//   - merge checks restarted by a switch: a ticket whose merge check was running when a takeover happened and which
//     had to run a different job afterwards. A merge only waiting for a place in the merge queue at the switch, and a
//     check that carried on (reused, same jobId), are not counted: neither lost a check. BOS-4868.
//   - update holds: one update_holds row per hold, kept after the hold itself is gone (update-hold-history.ts); the
//     minutes a day held new starts is the UNION of the intervals of holds that belong to an update: runner updates
//     ("update"), the build of a new image ("building", even when the build fails), and wrap-ups tied to a server or
//     runner update. A standalone owner wrap-up and a settings-change hold are left out on purpose: neither is the
//     price of an update. Two holds that overlap count once.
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
/** Bump when the counting rule changes so days stored under an older rule are recounted at once (BOS-4868). */
export const UPDATE_IMPACT_RULE_VERSION = 2;
/** Stored rows are recomputed at most this often when read, so today's figures stay current without a write per poll. */
export const REFRESH_EVERY_MS = 5 * 60_000;
/** The event text update-hold-history.ts records when a hold released new work at its hard cap; counting stops there. */
export const CAP_RELEASED_EVENT = "Hard cap passed with work still going: new work is no longer held";
/** The event text update-hold-history.ts records for what a wrap-up is tied to ("Wrap-up tied to: ..."). */
const WRAP_TIE_EVENT = "Wrap-up tied to:";
const WRAP_STANDALONE = "nothing (no update was waiting)";

export type UpdateImpactDay = {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  /** How many times a server took charge (a deploy, deployer switch, promotion or restart). */
  serverUpdates: number;
  /** How many runner updates started. */
  runnerUpdates: number;
  /** Minutes new run starts were held by an update hold, overlapping holds counted once. */
  heldMinutes: number;
  /** Merge checks running when a server switch took over that had to be run again. */
  restartedMerges: number;
};

type Stored = { refreshedAt: string; ruleVersion?: number; days: UpdateImpactDay[] };
type LineDetail = { event?: unknown; passed?: unknown; jobId?: unknown; reused?: unknown };
type LineRow = { at: Date; detail: LineDetail };
type HoldInterval = { start: number; end: number };
type HoldRow = { startedAt: Date; endedAt: Date | null; kind: string; reason: string; events: { at: string; text: string }[] };

/**
 * When a hold begins to count as the price of an update, or null when it never does. "update" is a runner update
 * waiting for runs; "building" is the build of the new runner image, counted even if the build fails (its row stays
 * "building" and no update follows). A "wrapup" counts only when it was tied to a server or runner update: the tie is
 * in its "Wrap-up tied to:" event, or in its reason for rows recorded before that event existed. A wrap-up can start
 * tied to nothing and later join an update, which adds a second tie event; any tie event naming an update counts it,
 * and counting starts at that event's time so the standalone part before it stays out. An owner's standalone wrap-up
 * and a "settings" hold (a setting change, not an update) return null. So does a server update's own wait (kind "server",
 * BOS-4330): it caps how many runs go at once and pauses merge checks, but new runs still start under the cap.
 */
function updateHoldStart(h: HoldRow): number | null {
  const start = h.startedAt.getTime();
  if (h.kind === "update" || h.kind === "building") return start;
  if (h.kind !== "wrapup") return null;
  const ties = h.events.filter((e) => e.text.startsWith(WRAP_TIE_EVENT));
  if (ties.length) {
    const updateTies = ties.filter((e) => !e.text.includes(WRAP_STANDALONE));
    if (!updateTies.length) return null;
    const times = updateTies.map((e) => Date.parse(e.at)).filter(Number.isFinite);
    return times.length ? Math.max(start, Math.min(...times)) : start;
  }
  return /for the (server|runner) update/i.test(h.reason) ? start : null;
}

/** A hold stops holding new work at its hard cap, so its counted interval ends at that event's time when present. */
function heldUntil(h: HoldRow, fallbackEnd: number): number {
  const cap = h.events.find((e) => e.text === CAP_RELEASED_EVENT);
  const at = cap ? Date.parse(cap.at) : NaN;
  return Number.isFinite(at) ? Math.min(fallbackEnd, at) : fallbackEnd;
}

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

/**
 * BOS-4868: whether this ticket's merge check was running at the takeover and had to be run again before the next
 * takeover. Only merge-line events matter: check_started means a check was running; check_queued, attempt, restacked,
 * an ended attempt or a finished check ends that state. A check_queued/check_started carrying the job already running
 * (reused: true or the same jobId) is the check carrying on, not ending it, and its check_started is backdated to the
 * job's original start (merge-rounds.ts, started(job)), so it may sort before the reused row. After the takeover, only
 * a check_queued/check_started for a different job than the one running at the takeover means it had to run again; a
 * reused or same-job row means it carried on, so the switch is not to blame for anything that happens later either.
 * `rerun` is written after the re-run has ended (merge-rounds.ts), so it is ignored in both loops: the re-run's own
 * check_queued, check_started and check_ended rows already give the state.
 */
export function mergeCheckRestarted(events: LineRow[], takeoverAt: number, nextTakeoverAt: number | null): boolean {
  const at = (r: LineRow) => r.at.getTime();
  let running = false;
  let runningJobId: string | null = null;
  for (const r of events) {
    if (at(r) >= takeoverAt) break;
    const event = r.detail.event;
    if (event === "check_started") {
      running = true;
      runningJobId = typeof r.detail.jobId === "string" ? r.detail.jobId : null;
    } else if (event === "check_queued") {
      const carriedOn = r.detail.reused === true || (runningJobId !== null && r.detail.jobId === runningJobId);
      if (!carriedOn) {
        running = false;
        runningJobId = null;
      }
    } else if (event === "check_ended" || event === "merged" || event === "left" || event === "attempt_failed" || event === "restacked" || event === "attempt") {
      running = false;
      runningJobId = null;
    }
  }
  if (!running) return false;
  for (const r of events) {
    const t = at(r);
    if (t <= takeoverAt) continue;
    if (nextTakeoverAt !== null && t >= nextTakeoverAt) break;
    const event = r.detail.event;
    if (event === "check_queued" || event === "check_started") {
      if (r.detail.reused === true) return false;
      if (runningJobId !== null && r.detail.jobId === runningJobId) return false;
      return true;
    }
    if (event === "check_ended") {
      if (r.detail.passed === true || r.detail.passed === false) return false;
      continue;
    }
    if (event === "merged" || event === "left" || event === "attempt_failed") return false;
  }
  return false;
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
    return { refreshedAt: typeof v.refreshedAt === "string" ? v.refreshedAt : "", ruleVersion: typeof v.ruleVersion === "number" ? v.ruleVersion : 0, days };
  }

  async function writeStored(companyId: string, days: UpdateImpactDay[]): Promise<UpdateImpactDay[]> {
    const today = dayKey(now());
    const cutoff = addDays(today, -(UPDATE_IMPACT_KEEP_DAYS - 1));
    // The ceiling: keep only the newest window, at most UPDATE_IMPACT_KEEP_DAYS rows.
    const kept = days
      .filter((d) => d.day >= cutoff && d.day <= today)
      .sort((a, b) => a.day.localeCompare(b.day))
      .slice(-UPDATE_IMPACT_KEEP_DAYS);
    const value: Stored = { refreshedAt: now().toISOString(), ruleVersion: UPDATE_IMPACT_RULE_VERSION, days: kept };
    await db.insert(settings).values({ key: keyFor(companyId), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return kept;
  }

  /** The figures for each day in [fromDay, toDay], computed from the records Boss Man already keeps. */
  async function sourceDays(companyId: string, fromDay: string, toDay: string): Promise<UpdateImpactDay[]> {
    const from = dayStart(fromDay);
    const to = new Date(dayStart(toDay).getTime() + DAY_MS);
    const byDay = new Map<string, UpdateImpactDay>();
    for (let d = fromDay; d <= toDay; d = addDays(d, 1)) byDay.set(d, blank(d));

    // Server switches and the merge checks a switch interrupted: merge_line rows of this company. One day of rows
    // after the window is read too, so a check started again after midnight still belongs to the switch before it.
    const tailEnd = new Date(to.getTime() + DAY_MS);
    const rows = await db
      .select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), eq(activity.kind, "merge_line"), gte(activity.at, from), lt(activity.at, tailEnd)));
    const takeoverTimes: number[] = [];
    const byTicket = new Map<string, LineRow[]>();
    for (const r of rows) {
      const e = r.detail as LineDetail;
      if (e.event === "takeover") {
        takeoverTimes.push(r.at.getTime());
        if (r.at >= from && r.at < to) {
          const d = byDay.get(dayKey(r.at));
          if (d) d.serverUpdates++;
        }
        continue;
      }
      if (!r.ticketId) continue;
      const list = byTicket.get(r.ticketId);
      if (list) list.push({ at: r.at, detail: e });
      else byTicket.set(r.ticketId, [{ at: r.at, detail: e }]);
    }
    takeoverTimes.sort((a, b) => a - b);
    for (let i = 0; i < takeoverTimes.length; i++) {
      const T = takeoverTimes[i]!;
      if (T < from.getTime() || T >= to.getTime()) continue;
      const next = i + 1 < takeoverTimes.length ? takeoverTimes[i + 1]! : null;
      let restarted = 0;
      for (const events of byTicket.values()) {
        events.sort((a, b) => a.at.getTime() - b.at.getTime());
        if (mergeCheckRestarted(events, T, next)) restarted++;
      }
      const d = byDay.get(dayKey(new Date(T)));
      if (d) d.restartedMerges += restarted;
    }

    // Update holds are server-wide: one row per hold, kept after the hold's settings row is gone. A hold that began
    // before the window can still cover the first day, so it is read too.
    const holds = await db
      .select({ startedAt: updateHolds.startedAt, endedAt: updateHolds.endedAt, kind: updateHolds.kind, reason: updateHolds.reason, events: updateHolds.events })
      .from(updateHolds)
      .where(and(lt(updateHolds.startedAt, to), or(isNull(updateHolds.endedAt), gte(updateHolds.endedAt, from))));
    const at = now();
    const intervals: HoldInterval[] = [];
    for (const h of holds) {
      const start = updateHoldStart(h);
      if (start === null) continue;
      const end = heldUntil(h, (h.endedAt ?? at).getTime());
      if (end <= start) continue;
      intervals.push({ start, end });
      // Only a runner-update row counts as a runner update; a failed build or a wrap-up adds held time but no update.
      if (h.kind === "update") {
        const d = byDay.get(dayKey(h.startedAt));
        if (d) d.runnerUpdates++;
      }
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
    const stale =
      !stored ||
      stored.ruleVersion !== UPDATE_IMPACT_RULE_VERSION ||
      !stored.refreshedAt ||
      now().getTime() - Date.parse(stored.refreshedAt) > REFRESH_EVERY_MS;
    if (stale) stored = { refreshedAt: now().toISOString(), ruleVersion: UPDATE_IMPACT_RULE_VERSION, days: await refresh(companyId) };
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
