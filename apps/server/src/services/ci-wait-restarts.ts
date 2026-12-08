// BOS-3945: why a seat's GitHub CI wait went back to a few minutes.
//
// A merge seat's wait for GitHub CI is measured from the current run's start, so when the run restarts (the ticket
// ahead failed or changed, the merge copy was rebuilt, the server restarted) the figure drops to zero with no
// explanation. This reads the seat's own merge-line rows (and the company's takeover rows) and lists each earlier
// run as a restart, with the recorded cause. It never guesses: a cause that wasn't recorded reads "reason not
// recorded". Read-only; nothing here writes or changes the line.
import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity } from "../db/schema.js";
import { FAIL_REASON_TEXT, MERGE_LINE_KIND, type FailReason } from "./merge-line.js";

/** One restart of the seat's GitHub CI run, with the cause the merge records give it. `at` is ISO, `reason` plain words. */
export type CiRestart = { at: string; reason: string };

/** Where a seat's wait began, and each earlier run that ended before the current one. */
export type CiRestartHistory = { restarts: CiRestart[]; since: string | null };

/** How far back a company's takeover rows are read for a restart cause (a takeover is rare; the window is only a bound). */
export const CI_RESTART_TAKEOVER_LOOKBACK_MS = 24 * 60 * 60_000;

/** A merge-line row as the readers hand it over: the ticket (null for a company takeover), when, and its event. */
export type MergeLineRow = { ticketId: string | null; at: Date; detail: unknown };

const detailOf = (row: MergeLineRow): Record<string, unknown> => (row.detail && typeof row.detail === "object" ? (row.detail as Record<string, unknown>) : {});
const eventOf = (row: MergeLineRow): string => {
  const e = detailOf(row).event;
  return typeof e === "string" ? e : "";
};

/** What a recorded GitHub CI wait ending means, in the owner's words. Unknown outcomes say the recorded word, never a guess. */
export function ciOutcomeText(outcome: string): string {
  const words: Record<string, string> = {
    failed: "its GitHub run failed",
    timeout: "its GitHub run timed out",
    timed_out: "its GitHub run timed out",
    stopped: "its GitHub run was stopped, so the merge was rebuilt",
    superseded: "a newer push replaced its GitHub run",
    cancelled: "GitHub cancelled its run",
    error: "GitHub's CI result could not be read",
    refused: "GitHub refused to start the run",
    not_found: "its merge copy could not be found on GitHub",
    known_red: "only a known failure on main showed",
    no_workflows: "the project has no GitHub workflows to run",
    none: "GitHub had no run for it",
    passed: "its GitHub run passed",
  };
  return words[outcome] ?? `its GitHub run ended (${outcome})`;
}

/** What a recorded takeover means for a seat whose run restarted around it. */
function takeoverText(by: unknown): string {
  switch (by) {
    case "deploy":
      return "the server was updated";
    case "restart":
      return "the server restarted";
    case "deployer_switch":
      return "the server switched to its new copy";
    case "standby_promotion":
      return "another server copy took over";
    default:
      return "the server restarted or was updated";
  }
}

/** The one recorded cause a merge-line event gives a restart, or null when the event says nothing about a cause. */
export function restartReasonOf(row: MergeLineRow): string | null {
  const d = detailOf(row);
  const event = eventOf(row);
  if (event === "restacked") {
    switch (d.why) {
      case "ahead_left":
        return "the ticket ahead left the merge train";
      case "ahead_changed":
        return "the ticket ahead changed";
      case "main_moved":
        return "main moved outside the merge train";
      case "cap":
        return "it left the merge train after too many restacks";
      default:
        return "the merge train rebuilt it";
    }
  }
  if (event === "rebuilt") return "main moved and the merge copy was rebuilt";
  if (event === "refreshed") return "main changed while it waited, so the merge was rebuilt";
  if (event === "attempt_failed" && typeof d.reason === "string") return FAIL_REASON_TEXT[d.reason as FailReason] ?? `the merge attempt failed (${d.reason})`;
  if (event === "ci_wait_ended" && typeof d.outcome === "string") return ciOutcomeText(d.outcome);
  // A check the train dropped for a restack is the same cause as the restacked row that follows it; this is the
  // fallback when that row was lost (a crash between the two writes).
  if (event === "check_ended" && typeof d.why === "string" && d.why.startsWith("restacked")) return "its merge check was dropped for a restack";
  return null;
}

/** The start of the run the seat is waiting on now: the start nearest `currentSince`, else the newest start. */
function currentStart(starts: MergeLineRow[], currentSince: Date | null | undefined): MergeLineRow | null {
  if (!starts.length) return null;
  if (!currentSince) return starts[starts.length - 1] ?? null;
  let best: MergeLineRow | null = null;
  let bestDiff = Infinity;
  for (const s of starts) {
    const d = Math.abs(s.at.getTime() - currentSince.getTime());
    if (d < bestDiff) {
      best = s;
      bestDiff = d;
    }
  }
  // The current run's start row is written from the wait's own start time, so it matches closely; anything far off
  // is another seating and the newest start is the honest answer.
  return best && bestDiff <= 5 * 60_000 ? best : starts[starts.length - 1] ?? null;
}

/**
 * The restarts of one seat's GitHub CI wait, oldest first, and when the seat's wait began. `rows` holds the ticket's
 * merge-line rows and the company's takeover rows. Restarts are the earlier `ci_wait_started` runs since the ticket
 * was last approved; each cause is the newest recorded event between the two runs, then a takeover in that window,
 * then "reason not recorded".
 */
export function ciWaitRestarts(rows: MergeLineRow[], ticketId: string, currentSince?: Date | null): { restarts: Array<{ at: Date; reason: string }>; since: Date | null } {
  const own = rows.filter((r) => r.ticketId === ticketId).sort((a, b) => a.at.getTime() - b.at.getTime());
  const takeovers = rows.filter((r) => r.ticketId === null && eventOf(r) === "takeover").sort((a, b) => a.at.getTime() - b.at.getTime());
  if (!own.length) return { restarts: [], since: null };

  const approved = own.filter((r) => eventOf(r) === "approved");
  const since = approved.length ? approved[approved.length - 1]!.at : own[0]!.at;
  // Only runs since the ticket was last approved are this seating's; the first of them is no restart.
  const seated = own.filter((r) => eventOf(r) === "ci_wait_started" && r.at.getTime() >= since.getTime());
  const current = currentStart(seated, currentSince);
  const restarts: Array<{ at: Date; reason: string }> = [];

  // The newest restart is the current run's own start (that is what the seat card counts from), so process starts[1]
  // through the current one; starts[0] is the first run of this seating and was no restart.
  const currentIndex = current ? seated.indexOf(current) : seated.length - 1;
  for (let i = 1; i <= currentIndex; i++) {
    const start = seated[i]!;
    const previous = seated[i - 1]!;
    const window = own.filter((r) => r.at.getTime() > previous.at.getTime() && r.at.getTime() <= start.at.getTime());
    let reason: string | null = null;
    for (let j = window.length - 1; j >= 0 && !reason; j--) reason = restartReasonOf(window[j]!);
    if (!reason) {
      const takeover = takeovers.find((r) => r.at.getTime() > previous.at.getTime() && r.at.getTime() <= start.at.getTime());
      if (takeover) reason = takeoverText(detailOf(takeover).by);
    }
    restarts.push({ at: start.at, reason: reason ?? "reason not recorded" });
  }
  return { restarts, since };
}

/**
 * Reads the restarts of every seat currently waiting on GitHub CI, in one pass: the tickets' merge-line rows plus the
 * company's takeover rows. Returns one entry per ticket (empty restarts included, so a caller can trust "none").
 */
export async function ciWaitRestartsFor(db: Db, companyId: string, waits: Array<{ ticketId: string; since: Date }>, now = new Date()): Promise<Map<string, CiRestartHistory>> {
  // lost on restart, harmless because it is a per-call local result, not module state.
  const out = new Map<string, CiRestartHistory>();
  if (!waits.length) return out;
  const ids = [...new Set(waits.map((w) => w.ticketId))];
  const earliest = waits.reduce((min, w) => (w.since.getTime() < min ? w.since.getTime() : min), waits[0]!.since.getTime());
  const [own, takeovers] = await Promise.all([
    db
      .select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail })
      .from(activity)
      .where(and(eq(activity.companyId, companyId), eq(activity.kind, MERGE_LINE_KIND), inArray(activity.ticketId, ids)))
      .orderBy(asc(activity.at)),
    db
      .select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail })
      .from(activity)
      .where(
        and(
          eq(activity.companyId, companyId),
          eq(activity.kind, MERGE_LINE_KIND),
          isNull(activity.ticketId),
          gte(activity.at, new Date(Math.min(earliest, now.getTime()) - CI_RESTART_TAKEOVER_LOOKBACK_MS)),
          sql`${activity.detail}->>'event' = 'takeover'`,
        ),
      )
      .orderBy(asc(activity.at)),
  ]);
  const rows: MergeLineRow[] = [...own, ...takeovers].map((r) => ({ ticketId: r.ticketId, at: r.at, detail: r.detail }));
  for (const w of waits) {
    const got = ciWaitRestarts(rows, w.ticketId, w.since);
    out.set(w.ticketId, { since: got.since ? got.since.toISOString() : null, restarts: got.restarts.map((r) => ({ at: r.at.toISOString(), reason: r.reason })) });
  }
  return out;
}
