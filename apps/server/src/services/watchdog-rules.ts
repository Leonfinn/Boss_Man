// The watchdog's rules (BOS-58) as one pure function over a snapshot of the board, so the live
// sweep and the backtest over history run exactly the same checks. No database, no model.
import type { WatchdogRule, WatchdogSettings } from "@boss-man/shared";

export type SnapTicket = {
  id: string;
  state: "backlog" | "ready" | "in_progress" | "blocked" | "watching" | "review" | "done";
  assigneeAgentId: string | null;
  assignedToOwner: boolean;
  stateChangedAt: Date;
  blockedUntil: Date | null;
  /** Something is set to wake the assignee and will happen: a scheduled check or a wake that is not parked behind a paused agent. */
  scheduled: boolean;
  /** Plan-first and its plan isn't approved yet: it waits on the approver, not the assignee. */
  awaitingPlan: boolean;
  /** Already in the owner's queue through another sweep (missed work, merge stuck, review stall). */
  withOwner: boolean;
  /** In review with every review passed: it waits for the merge sweep, not for a reviewer or its author (BOS-362). */
  mergeWaiting?: boolean;
  /** A reviewer passed it but holds the merge on purpose (BOS-808): quiet, whatever the other reviews say. */
  held?: boolean;
  /** The ticket was made ready and then released from its last blocker at this time (BOS-659). */
  unblockedAt?: Date | null;
  /** BOS-2875: refs of the in-progress tickets that fill the assignee's in-progress limit (set only while they are at it): this ready ticket is queued behind them. */
  queuedBehind?: string[];
  /** BOS-3143: refs of the tickets whose merge holds this one before review (the same-file overlap hold, BOS-2968) while that merge is still ahead: it is held, not stalled. */
  heldBehind?: string[];
  /** BOS-4003: held in Ready by an active non-agent start hold (merge/check/owner queue, company WIP limit, or Next up behind the assignee's live run): it cannot start yet, so `unstarted` skips it. Agent-limit holds stay on `queuedBehind` (BOS-2875). */
  startHeld?: boolean;
  /** Send-backs so far. */
  bounces: number;
  /**
   * BOS-1760: the ticket's checks on its current head and its merges, from the check queue: queued at `from`, ended at `to`
   * (null while queued or running). An in-progress ticket waits on these, so it is not chased while one is live, and its
   * idle clock restarts when the last one ends. Absent in the backtest, which has no check history.
   */
  checks?: Array<{ from: Date; to: Date | null; /** Place in the check line while queued (1 = next). Absent once running or ended. */ position?: number }>;
  /**
   * BOS-3740: a ticket in review that Boss Man holds as "Being checked" (`check_hold_at` set): no review is open and none can be
   * until its quick check (and any GitHub CI before review) ends. Read from the same mark the board shows, so a check job the
   * `checks` list misses (a newer cancelled row, a pass waiting on GitHub's CI) cannot turn the wait into a "no movement in review" flag.
   */
  beingChecked?: boolean;
  /** BOS-4542: a ticket in review waiting for its author to merge main or hand it in again (no review is open on purpose); missedWork's safety net watches it. */
  needsMainMerged?: boolean;
  /**
   * BOS-4304: a Blocked or Backlog ticket parked until a date still ahead: what its own reason or note names (a ticket, a card)
   * has ended since it was parked, and nothing links it (a link's end is told by the release notice). One plain line saying what.
   */
  waitEnded?: string;
};

export type SnapRun = { id: string; ticketId: string; agentId: string | null; startedAt: Date; endedAt: Date | null; outcome: string | null };

/** What holds a ticket: another ticket, an engagement, or a decision (with its age when open). */
export type SnapHold =
  | { blockedTicketId: string; kind: "ticket"; holderTicketId: string; resolved: boolean }
  | { blockedTicketId: string; kind: "engagement"; resolved: boolean }
  | { blockedTicketId: string; kind: "decision"; decisionId: string; resolved: boolean; openedAt: Date };

export type Snapshot = { tickets: SnapTicket[]; runs: SnapRun[]; holds: SnapHold[] };

export type Trip = {
  ticketId: string;
  rule: WatchdogRule;
  detail: { idleMs?: number; limitMs?: number; runId?: string; runOutcome?: string | null; decisionId?: string; holds?: number; bounces?: number; blockedUntil?: string; queuePosition?: number; queuedBehind?: string[]; ended?: string };
};

/** BOS-2875: a Ready ticket whose assignee is at their in-progress limit is "queued behind" their tickets, and is flagged "ready, no run started" only after this long. */
export const QUEUED_BEHIND_FLAG_MS = 24 * 3_600_000;

/** BOS-2416: a quick check of a ticket in review that has waited this long in the check line (queued, not yet running) raises one "check line backed up" note. */
export const CHECK_LINE_BACKED_UP_MS = 3 * 3_600_000;

/**
 * How long after a run ends before "crashed" or "ended without moving" trips. Long enough for
 * Boss Man's own free fixes to go first: recovery of an interrupted run (R42), its 15-minute
 * "carry on" check, and the missed-work nudge after 30 minutes (R82). The Scrum Master is told
 * only when those didn't move it.
 */
export const RUN_ENDED_GRACE_MS = 45 * 60_000;

/** Run endings that are normal: the agent finished its turn, or someone stopped it. Anything else is a crash. */
const NORMAL_ENDINGS = new Set(["end_turn", "cancelled", "max_tokens", "max_turn_requests"]);
export const isCrash = (outcome: string | null) => outcome !== null && !NORMAL_ENDINGS.has(outcome);

const H = 3_600_000;

/** Total time in [from, to] covered by the given intervals, overlaps counted once. */
function covered(intervals: Array<[number, number]>, from: number, to: number) {
  const xs = intervals
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((p, q) => p[0] - q[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of xs) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

export function evaluate(snap: Snapshot, s: WatchdogSettings, now: Date): Trip[] {
  const t = now.getTime();
  // not state: lookups built fresh on every call.
  const runsBy = new Map<string, SnapRun[]>();
  for (const r of snap.runs) runsBy.set(r.ticketId, [...(runsBy.get(r.ticketId) ?? []), r]);
  // not state: per call.
  const holdsBy = new Map<string, SnapHold[]>();
  for (const h of snap.holds) holdsBy.set(h.blockedTicketId, [...(holdsBy.get(h.blockedTicketId) ?? []), h]);
  // Rule 1: a ticket holding others is chased itself; the count goes into its flag.
  // not state: per call.
  const holding = new Map<string, number>();
  const open = new Set(snap.tickets.filter((x) => x.state !== "done").map((x) => x.id));
  for (const h of snap.holds) if (h.kind === "ticket" && !h.resolved && open.has(h.blockedTicketId)) holding.set(h.holderTicketId, (holding.get(h.holderTicketId) ?? 0) + 1);

  const trips: Trip[] = [];
  for (const x of snap.tickets) {
    // DR-080: Watching is Boss Man's own state for merged work; its end sweep closes or hands it back, so no rule applies.
    // BOS-4304: a Backlog ticket is looked at only for an ended wait (below); every other rule skips Backlog.
    if (x.state === "done" || (x.state === "backlog" && !x.waitEnded) || x.state === "watching") continue;
    const add = (rule: WatchdogRule, detail: Trip["detail"] = {}) => trips.push({ ticketId: x.id, rule, detail: { ...detail, ...(holding.get(x.id) ? { holds: holding.get(x.id) } : {}) } });
    const since = x.stateChangedAt.getTime();
    const runs = (runsBy.get(x.id) ?? []).filter((r) => r.startedAt.getTime() <= t);
    const live = runs.some((r) => !r.endedAt || r.endedAt.getTime() > t);

    // A review hold is on purpose (BOS-808): no bounce flag while it lasts (BOS-1167). The snapshot counts only send-backs after the last hold.
    if (!x.held && x.bounces > s.reviewBounces) add("review_loop", { bounces: x.bounces });

    // Rule 2: waiting on the owner's decision. No agent is chased; the owner is reminded.
    const holds = (holdsBy.get(x.id) ?? []).filter((h) => !h.resolved);
    const decision = holds.filter((h): h is Extract<SnapHold, { kind: "decision" }> => h.kind === "decision").sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime())[0];
    if (decision) {
      const age = t - decision.openedAt.getTime();
      if (age >= s.ownerDecisionHours * H) add("owner_decision_waiting", { decisionId: decision.decisionId, idleMs: age, limitMs: s.ownerDecisionHours * H });
      continue;
    }
    // Rule 1: held by another ticket or an engagement. The holder is judged on its own.
    if (holds.length) continue;
    if (x.withOwner || x.assignedToOwner) continue;

    if (x.state === "ready" || x.state === "in_progress") {
      if (!x.assigneeAgentId) {
        if (t - since >= s.unassignedMinutes * 60_000) add("unassigned", { idleMs: t - since, limitMs: s.unassignedMinutes * 60_000 });
        continue;
      }
    }
    // Nobody is chased while a run is working on it: the clock is stopped.
    if (live) continue;

    // BOS-4304: parked until a date still ahead, but what the reason or note names has already ended (a ticket merged or done,
    // a card answered): the assignee is woken with what ended, not when the date passes. Nothing links it, or the release notice has it.
    // A queued wake for the assignee on this ticket (the card's own answer wake, say) is that wake already: no second one.
    if ((x.state === "blocked" || x.state === "backlog") && x.waitEnded && !x.scheduled && x.assigneeAgentId && x.blockedUntil && x.blockedUntil.getTime() > t) {
      add("wait_already_ended", { ended: x.waitEnded, blockedUntil: x.blockedUntil.toISOString(), idleMs: t - since });
      continue;
    }
    if (x.state === "backlog") continue;

    if (x.state === "in_progress") {
      // A scheduled check (waiting on CI, a deploy) or a queued wake is a plan, not a stall.
      if (x.awaitingPlan || x.scheduled) continue;
      // BOS-1760: a quick check queued or running on its head, or its merge running, is a wait nobody can act on
      // (the queue can be 40 deep). The clock restarts when the check ends: `waitEnd` stands in for a run's end
      // below, so a delivered result with no run after it is flagged at the usual limits, counted from the result.
      const checks = (x.checks ?? []).filter((c) => c.from.getTime() <= t);
      if (checks.some((c) => !c.to || c.to.getTime() > t)) continue;
      const waitEnd = Math.max(-Infinity, ...checks.map((c) => c.to!.getTime()).filter((e) => e > since));
      const mine = runs.filter((r) => r.agentId === x.assigneeAgentId);
      const last = mine.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
      // Rule 1 of the idle-capacity rules (BOS-659): the agent is idle on an in-progress ticket and nothing
      // is scheduled for it. Two shapes, both handed to the Scrum Master at the short limit:
      //   - it never ran on it (or every run it had was before it entered in-progress, so none is kept);
      //   - it picked it up and then let go: a run started just after the ticket moved (the scheduler's
      //     pickup) and has ended normally, nothing since. Its normal end used to fall through to the
      //     45-minute grace and the two-hour long rule, so half the slots sat empty for hours (BOS-659 live
      //     follow-up). A crash keeps its own rule and grace, because Boss Man's free recovery goes first; a
      //     run that straddles or precedes the move stays the long rules' shape, so one idle spell is one flag.
      if (!last) {
        const idle = t - Math.max(since, waitEnd);
        if (idle >= s.idleAgentMinutes * 60_000) add("idle_agent", { idleMs: idle, limitMs: s.idleAgentMinutes * 60_000 });
        continue;
      }
      // When the agent last had something going on it: its run's end, or a later check's (BOS-1760).
      const end = last.endedAt ? Math.max(last.endedAt.getTime(), waitEnd) : null;
      if (end !== null && !isCrash(last.outcome) && since < last.startedAt.getTime() && t - end < RUN_ENDED_GRACE_MS) {
        const idle = t - end;
        if (idle >= s.idleAgentMinutes * 60_000) add("idle_agent", { idleMs: idle, limitMs: s.idleAgentMinutes * 60_000 });
        continue;
      }
      // Inside the grace after a run, Boss Man's own free fixes go first; nothing is flagged yet.
      if (end !== null && t - end < RUN_ENDED_GRACE_MS) continue;
      if (end !== null) {
        if (isCrash(last.outcome)) {
          add("run_crashed", { runId: last.id, runOutcome: last.outcome, idleMs: t - end });
          continue;
        }
        if (since < last.startedAt.getTime()) {
          add("run_ended_unmoved", { runId: last.id, runOutcome: last.outcome, idleMs: t - end });
          continue;
        }
      }
      const busy = [...mine.map((r) => [r.startedAt.getTime(), (r.endedAt ?? now).getTime()] as [number, number]), ...checks.map((c) => [c.from.getTime(), c.to!.getTime()] as [number, number])];
      const idle = t - since - covered(busy, since, t);
      if (idle >= s.inProgressHours * H) add("stale_in_progress", { idleMs: idle, limitMs: s.inProgressHours * H });
    } else if (x.state === "ready") {
      // Rule 2 of the idle-capacity rules (BOS-659): every ticket it waited on is done or cancelled (so
      // `holds` is empty by now), it is assigned, no run has ever started on it, and it has been free for
      // the short limit. Handed straight to the Scrum Master: the slots are free and this work could have
      // started. The short grace lets the scheduler start it first; a ticket made ready with no blocker was
      // never waiting to be started, so it is left to the missed-work sweep.
      // BOS-3143: held before review behind another ticket's merge (same files): it waits for that merge, so "no run started" is false news.
      // BOS-4003: held by a non-agent start hold (merge/check/owner queue, company WIP limit, or Next up): it cannot start yet, so waking the assignee only burns a refused run.
      if (x.heldBehind?.length || x.startHeld) continue;
      if (!runs.length && x.unblockedAt) {
        const idle = t - Math.max(since, x.unblockedAt.getTime());
        // BOS-2875: an assignee at their in-progress limit cannot start it: it is queued behind the tickets that fill their limit,
        // not stalled. Quiet until it has sat queued QUEUED_BEHIND_FLAG_MS, so a real stall still shows.
        const queued = x.queuedBehind?.length ? x.queuedBehind : null;
        if (queued && idle < QUEUED_BEHIND_FLAG_MS) continue;
        if (idle >= s.idleAgentMinutes * 60_000) add("unstarted", { idleMs: idle, limitMs: s.idleAgentMinutes * 60_000, ...(queued ? { queuedBehind: queued } : {}) });
      }
    } else if (x.state === "review") {
      // Approved by everyone: the merge sweep owns it, and raises a merge card of its own if it can't land.
      // BOS-3884: held before review behind a same-files merge: no review is open until that merges.
      // BOS-4542: waiting for its author to merge main or hand in again is watched by missedWork's bounded re-wake and escalation instead.
      if (x.mergeWaiting || x.held || x.heldBehind?.length || x.needsMainMerged) continue;
      // BOS-2416: "Being checked": its quick check is queued or running, so nobody can act. No stale-review alert while it
      // is; one "check line backed up" note once a queued check has waited past CHECK_LINE_BACKED_UP_MS.
      const liveChecks = (x.checks ?? []).filter((c) => c.from.getTime() <= t && (!c.to || c.to.getTime() > t));
      if (liveChecks.length) {
        const waited = Math.max(...liveChecks.filter((c) => c.position !== undefined).map((c) => t - c.from.getTime()), 0);
        if (waited >= CHECK_LINE_BACKED_UP_MS) {
          const place = liveChecks.find((c) => c.position !== undefined)!.position;
          add("check_line_backed_up", { idleMs: waited, limitMs: CHECK_LINE_BACKED_UP_MS, queuePosition: place });
        }
        continue;
      }
      // BOS-3740: held as "Being checked" with no live job in the list: the reviews open when the check settles, so nobody can act.
      if (x.beingChecked) continue;
      const idle = t - since - covered(runs.map((r) => [r.startedAt.getTime(), (r.endedAt ?? now).getTime()]), since, t);
      if (idle >= s.reviewHours * H) add("stale_review", { idleMs: idle, limitMs: s.reviewHours * H });
    } else if (x.state === "blocked") {
      // Rule 3: quiet until "blocked until" plus the grace; with no date, the normal limit.
      if (x.blockedUntil) {
        const at = x.blockedUntil.getTime() + s.blockedUntilGraceHours * H;
        if (t >= at) add("blocked_until_passed", { blockedUntil: x.blockedUntil.toISOString(), idleMs: t - x.blockedUntil.getTime(), limitMs: s.blockedUntilGraceHours * H });
        continue;
      }
      const idle = t - since - covered(runs.map((r) => [r.startedAt.getTime(), (r.endedAt ?? now).getTime()]), since, t);
      if (idle >= s.blockedHours * H) add("stale_blocked", { idleMs: idle, limitMs: s.blockedHours * H });
    }
  }
  return trips;
}

/**
 * BOS-3448 (BOS-3438 design 9.3): rules with one fixed step. The sweep takes that step itself the
 * first time the flag comes due, once per open flag, writes it on the flag, and wakes nobody to decide; a
 * flag still open after it stays on the board and the daily summary, and one that clears and opens again
 * gets the step again. Only a step that can't be taken (nobody assigned, no pending reviewer, the wake
 * dropped) goes to the Scrum Master.
 * `owner_decision_waiting` is not here: Boss Man already reminds the owner and never hands it on.
 * The other three rules (unassigned, run_ended_unmoved, review_loop) need a choice and always go to him.
 */
export const FIXED_STEP: Partial<Record<WatchdogRule, "wake" | "nudge" | "chase_review" | "tell_ceo">> = {
  run_crashed: "wake",
  idle_agent: "wake",
  unstarted: "wake",
  stale_in_progress: "nudge",
  stale_blocked: "nudge",
  blocked_until_passed: "nudge",
  // BOS-4304: what a date-parked ticket named has ended before its date: wake the assignee with what ended.
  wait_already_ended: "wake",
  stale_review: "chase_review",
  check_line_backed_up: "tell_ceo",
};

/** How long a handled flag stays quiet before it can be handed on again: the rule's own limit. */
export function ruleLimitMs(rule: WatchdogRule, s: WatchdogSettings) {
  switch (rule) {
    case "unassigned":
      return s.unassignedMinutes * 60_000;
    case "stale_review":
      return s.reviewHours * H;
    case "stale_blocked":
      return s.blockedHours * H;
    case "blocked_until_passed":
      return Math.max(s.blockedUntilGraceHours, 1) * H;
    case "wait_already_ended":
      // One wake per condition until it clears: the date is days off, so nothing repeats it within a day.
      return BACKOFF_CAP_MS;
    case "owner_decision_waiting":
      return 24 * H;
    case "idle_agent":
    case "unstarted":
    case "check_line_backed_up":
      // One hand-off per condition until it clears (BOS-659): nothing repeats this for a day; a run that
      // gets the agent going closes the flag on the next sweep.
      return BACKOFF_CAP_MS;
    case "review_loop":
      return s.reviewHours * H;
    default:
      return s.inProgressHours * H;
  }
}

/** The longest a repeat flag on the same ticket and rule is made to wait. */
export const BACKOFF_CAP_MS = 24 * H;

/**
 * How long a flag waits after a hand-off before it can be handed on again. `steps` is how many
 * hand-offs in a row nothing happened on the ticket since the last one: the rule's limit, then
 * twice that, then four times, capped at 24 hours (or the limit itself, if that is longer).
 */
export function backoffGapMs(rule: WatchdogRule, s: WatchdogSettings, steps: number) {
  const limit = ruleLimitMs(rule, s);
  return Math.min(limit * 2 ** steps, Math.max(limit, BACKOFF_CAP_MS));
}
