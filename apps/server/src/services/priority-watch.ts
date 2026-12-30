// Priority watch (BOS-1514, fix A of BOS-1511): every 5 minutes, each urgent ticket must have a next step
// under way, and the CEO hears at once when it has not. The only idle alarm before this (urgentIdle in
// sweeps.ts) covered urgent In-progress tickets and could only wake the assignee.
//
// A next step is under way when the ticket has one of: a live run, a queued wake, a queued or running check
// job, a review with a reviewer, a merge check on the line, an open owner card (or a card waiting on the
// ticket), an open waits-on, or a booked check / blocked-until date still ahead.
//
// An alarm is raised for: nothing under way; a run cut off; a move backwards; "left" the merge line; or
// waiting for a merge-train seat while one is free. The CEO is woken at once (a "waiting" class wake, which
// is never dropped). The owner gets one notification per stop if it is still stopped OWNER_AFTER_MS later,
// read again when the ticket moves. Every alert quotes live rows (runs, check jobs, merge-line rows), never
// ticket notes. Merge-line records and check jobs are read only; review.ts is not touched.
//
// BOS-4587: a pass that finds no alarm does not end a stop (the watch's own wake puts a run on the ticket, and
// clearing on that made one stop new for ever). It ends when the ticket really moves (movementMark below, or a new
// commit) or starts waiting on a step that is more than a run or a wake (Verdict.waiting).
//
// BOS-1509 (CEO told when urgent work goes backwards) had not merged when this was written, so the
// backwards-move case is read here from the ticket's state history instead.
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { ageWords, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { notOwnCheck, ticketBlockerFinished } from "./ticket-links.js";
import { activity, agents, checkJobs, companies, decisions, notifications, reviewRequests, runs, settings, ticketDependencies, tickets, wakes } from "../db/schema.js";
import { CHECK_SLOTS_KEY, DEFAULT_CHECK_SLOTS } from "./check-queue.js";
import { MERGE_LINE_KIND, PASSIVE } from "./merge-line.js";
import { STARTED_ON_WAKE } from "./ticket-transition.js";
import { trainFacts } from "./merge-train.js";
import { HELD_AGENT } from "./fair-share.js";
import { isBackgroundLaneTitle } from "./check-gate.js";
import { heldTicketIds, pendingPreflight } from "./review-holds.js";
import { CI_TIMING } from "./ci-publish.js";
import { CARRY_ON_NOTE } from "./check-wording.js";
import { tellOnce, type Told } from "./tell-once.js";

export const PRIORITY_WATCH_REASON = "priority watch";
/** The sweep runs on every pass; it does its work this often. */
export const WATCH_EVERY_MS = 5 * 60_000;
/** Nothing under way for this long before it counts as stopped (a run that has just ended is not a stop). */
export const QUIET_AFTER_MS = 5 * 60_000;
/** The owner hears if the ticket is still stopped this long after the CEO was told. */
export const OWNER_AFTER_MS = 15 * 60_000;
/** An event (a move back, a cut-off run, leaving the line) older than this is no longer news. */
export const EVENT_WINDOW_MS = 15 * 60_000;

/** BOS-1774: a review -> blocked state row this close to the ticket's merge time is the merge's own move. */
const MERGE_MOVE_WINDOW_MS = 10 * 60_000;
const RANK:Record<string, number> = { backlog: 0, ready: 1, in_progress: 2, review: 3 };
const CUT_OFF = /^(interrupted|cancelled|lost:|error:|stopped)/i;

/** BOS-1547: a merged ticket waiting for go-live this long (the update card or deploy still open) tells the CEO. */
export const GO_LIVE_SLOW_MS = 2 * 60 * 60_000;

/** BOS-1635: an urgent Ready ticket whose wake has waited this long behind its busy agent tells the CEO, once. */
export const HELD_BUSY_AFTER_MS = 30 * 60_000;

/**
 * BOS-3410: a GitHub CI run the ticket waits for (its CI before review, or the merge copy's CI wait) takes 40 to 50 minutes and
 * is a step under way. Past this it has outrun its normal limit (the run's own wait gives up at the same ceiling and records
 * a result), and the CEO is told once.
 */
export const CI_RUN_SLOW_MS = CI_TIMING.ceilingMs;

export type Cause = "nothing" | "cut_off" | "moved_back" | "left_line" | "seat_free" | "go_live_slow" | "held_busy" | "ci_slow";

export type Facts = {
  state: string;
  /** Latest sign of life on the ticket: its last change, last run event, last wake. */
  lastActiveAt: Date;
  liveRuns: Array<{ agent: string | null; startedAt: Date }>;
  queuedWakes: number;
  deferredWakes: Array<string | null>;
  checkJobs: Array<{ kind: string; state: string; reason: string | null }>;
  pendingReviews: number;
  openCards: number;
  /** BOS-4587: how many of openCards are permission cards, which a run that only looked can raise. */
  permissionCards?: number;
  openWaitsOn: number;
  bookedUntil: Date | null;
  /** BOS-4587: bookedUntil is only Boss Man's own carry-on after a run, not a date anyone chose to wait for. */
  carryOn?: boolean;
  /** The ticket's last merge-line row, if it is in the line; `at` is the start of the current train-hold run. */
  line: { event: string; hold?: string; why?: string; at: Date; to?: string } | null;
  seatsFree: boolean;
  /** BOS-3879: how many places of the project's merge line are taken (seated members) and how many it has in all, from the
   * project's train, for the seat alert's words. Both null when this server has no train for the ticket's project. */
  taken: number | null;
  capacity: number | null;
  /** `lookOnlyWatch` (BOS-4587): the CEO's own watch run that changed nothing, so its cut-off is not news to the CEO. */
  lastRun: { id: string; outcome: string | null; endedAt: Date | null; lookOnlyWatch?: boolean } | null;
  /** The newest backwards state move in the event window, from the history. */
  movedBack: { id: string; text: string } | null;
  /** The merge-line "left" row in the event window. */
  left: { id: string; to: string } | null;
  /** BOS-1547: merged, with after-merge checks waiting for go-live; null once it is live (or if it never waited). */
  goLive?: { wait: string; since: Date | null } | null;
  /** BOS-1635: the ticket's wake waits on "this agent is busy"; who, since when, the run it waits behind, and the free foreground agents. */
  heldBusy?: { agent: string; since: Date; behind: string | null; free: string[]; key: string } | null;
  /** BOS-1717: the ticket's hold is recorded: an open waits-on link or an open system hold. */
  heldOnRecord?: boolean;
  /** BOS-3410: its GitHub CI before review has started and not ended (check_results rows), and when it started. */
  githubCi?: { since: Date; commit: string } | null;
};

export type Verdict = {
  /** What is under way, in words from live rows; empty when nothing is. */
  underWay: string[];
  /** BOS-4587: one of them is a step the ticket waits on, not only a run, a wake or Boss Man's own retry. */
  waiting: boolean;
  /** The alarms, one key each; the key says which stop this is, so one stop is told once. */
  alarms: Array<{ cause: Cause; key: string; text: string }>;
};

/** Pure: what is under way and what to alarm on, from the facts. */
export function judge(f: Facts, now: Date): Verdict {
  // BOS-1717: an approved ticket held in review on a waits-on link or a system hold is waiting on purpose; its hold
  // ending wakes its assignee, so no alarm (and no wake) is raised for it here.
  if (f.state === "review" && f.heldOnRecord) return { underWay: ["held in review on a recorded waits-on link or system hold"], waiting: true, alarms: [] };
  const under: string[] = [];
  let waiting = false;
  const step = (what: string) => {
    under.push(what);
    waiting = true;
  };
  if (f.liveRuns.length) under.push(`a run is live (${f.liveRuns.map((r) => r.agent ?? "an agent").join(", ")})`);
  if (f.queuedWakes) under.push(`${f.queuedWakes} wake${f.queuedWakes === 1 ? "" : "s"} queued`);
  const jobs = f.checkJobs.filter((j) => j.state === "queued" || j.state === "running");
  if (jobs.length) step(`${jobs.map((j) => `${j.kind} check ${j.state}`).join(", ")}`);
  if (f.pendingReviews) step(`${f.pendingReviews} review${f.pendingReviews === 1 ? "" : "s"} with a reviewer`);
  const lineEv = f.line;
  const restartHeld = lineEv?.event === "hold_started" && lineEv.hold === "train" && lineEv.why === "interrupted";
  const waitingSeat = lineEv?.event === "hold_started" && lineEv.hold === "train" && !restartHeld;
  // BOS-4217: a restart-capped merge is deliberately held a few at a time, not waiting on a free place.
  if (restartHeld) under.push("waiting to restart after the server update, a few restarts at a time");
  if (lineEv && (lineEv.event === "check_queued" || lineEv.event === "check_started")) step(`merge check ${lineEv.event === "check_started" ? "running" : "queued"}`);
  if (lineEv && lineEv.event === "hold_started" && (lineEv.hold === "sign_off" || lineEv.hold === "card") && f.openCards) under.push("merge held on an open card");
  if (lineEv && lineEv.event === "hold_started" && lineEv.hold === "waits_on" && f.openWaitsOn) step("merge held on a waits-on");
  // BOS-3410: GitHub's CI run before review, or the merge copy's CI wait (its start row is the newest line row), is running
  // normally: a step under way for as long as it is inside its limit; past it the CEO is told once (below), not "nothing".
  const ciRuns: Array<{ what: string; since: Date }> = [];
  if (f.githubCi) ciRuns.push({ what: `GitHub's CI before review (on ${f.githubCi.commit.slice(0, 8)})`, since: f.githubCi.since });
  // A start row with no end row for longer than the pre-review hold limit was lost (a restart), as pendingPreflight reads it.
  if (lineEv?.event === "ci_wait_started" && now.getTime() - lineEv.at.getTime() <= CI_RUN_SLOW_MS + 30 * 60_000) ciRuns.push({ what: "the merge copy's GitHub CI", since: lineEv.at });
  for (const c of ciRuns) step(`${c.what} running since ${c.since.toISOString()}`);
  if (f.openCards) {
    under.push(`${f.openCards} open owner card${f.openCards === 1 ? "" : "s"}`);
    if (f.openCards > (f.permissionCards ?? 0)) waiting = true;
  }
  if ((f.state === "blocked" || f.state === "backlog") && f.openWaitsOn) step(`waiting on ${f.openWaitsOn} open blocker${f.openWaitsOn === 1 ? "" : "s"}`);
  if (f.bookedUntil && f.bookedUntil > now) {
    under.push(`a check or date is booked for ${f.bookedUntil.toISOString()}`);
    if (!f.carryOn) waiting = true;
  }
  // BOS-1547: a merged ticket whose after-merge checks wait for go-live is a step under way, kept in view until
  // it is live (the wait is then cleared and the ticket is woken). Too long a wait tells the CEO, never "stopped".
  let slowGoLive: string | null = null;
  if (f.goLive) {
    const what = f.goLive.wait === "own" ? "the company's own deploy" : f.goLive.wait === "runner" ? "the runner rebuild" : f.goLive.wait === "both" ? "the server update and the runner rebuild" : f.goLive.wait === "later" ? "the later commits to be merged" : "the server update";
    step(`merged, waiting for ${what}`);
    if (f.goLive.since && now.getTime() - f.goLive.since.getTime() >= GO_LIVE_SLOW_MS) slowGoLive = `merged ${ageWords(now.getTime() - f.goLive.since.getTime())} ago and still waiting for ${what}`;
  }
  // A merge attempt that has just started has not yet queued its check.
  if (lineEv && (lineEv.event === "attempt" || lineEv.event === "approved") && now.getTime() - lineEv.at.getTime() < QUIET_AFTER_MS) under.push("merge attempt starting");
  const live = under.length > 0;

  const alarms: Verdict["alarms"] = [];
  const seen = (what: string) => `${what}; still on live state: ${under.length ? under.join("; ") : "nothing under way"}`;
  if (f.movedBack) alarms.push({ cause: "moved_back", key: `moved_back:${f.movedBack.id}`, text: seen(`moved backwards (${f.movedBack.text})`) });
  if (f.left) alarms.push({ cause: "left_line", key: `left:${f.left.id}`, text: seen(`sent back from the merge queue (left, moved to ${f.left.to})`) });
  const lr = f.lastRun;
  // BOS-4404: a run cut off while a wake is already queued or held for the ticket (the never-started retry, a resume) is
  // not news: that wake is the next step. On 17-18 Dec these alarms woke the CEO every few minutes for runs Boss Man was
  // already starting again, and every one of those CEO runs only looked.
  const nextWake = f.queuedWakes > 0 || f.deferredWakes.length > 0;
  if (lr && lr.endedAt && lr.outcome && CUT_OFF.test(lr.outcome) && !lr.lookOnlyWatch && !f.liveRuns.length && !nextWake && now.getTime() - lr.endedAt.getTime() < EVENT_WINDOW_MS) {
    alarms.push({ cause: "cut_off", key: `cut_off:${lr.id}`, text: seen(`its last run was cut off (${lr.outcome}, ended ${ageWords(now.getTime() - lr.endedAt.getTime())} ago)`) });
  }
  // BOS-3879: the alarm's words say which wait it is. A seat waiter whose train's places are all taken (seated >= capacity) is
  // stuck behind a full queue, and Move to front is the lever: the places taken and the capacity come from the project's queue,
  // never from the check-slot count. A place free while the ticket waits is the odd state this alarm exists to flag; when the
  // queue's facts are unknown (no queue on this server) fall back to the check-slot reading and the older words.
  if (waitingSeat && now.getTime() - lineEv!.at.getTime() >= QUIET_AFTER_MS) {
    const took = `it has waited ${ageWords(now.getTime() - lineEv!.at.getTime())}`;
    const full = f.taken !== null && f.capacity !== null && f.capacity > 0 && f.taken >= f.capacity;
    // No queue facts on this server: the older check-slot reading, kept so a free slot is still flagged.
    const text = full
      ? `${took} for a place in the merge queue (all ${f.capacity} places taken): moves first once one frees`
      : f.taken !== null
        ? `${took} for a place in the merge queue (${f.taken} of ${f.capacity ?? "?"} places taken) while a place is free: moves first once one frees`
        : f.seatsFree
          ? `${took} for a place in the merge queue while a check slot is free`
          : null;
    if (text) alarms.push({ cause: "seat_free", key: `seat_free:${lineEv!.at.toISOString()}`, text });
  }
  for (const c of ciRuns) {
    const ran = now.getTime() - c.since.getTime();
    if (ran >= CI_RUN_SLOW_MS) alarms.push({ cause: "ci_slow", key: `ci_slow:${c.since.toISOString()}`, text: `${c.what} has been running ${ageWords(ran)}, past its usual limit of ${ageWords(CI_RUN_SLOW_MS)}; this is the CI run, not a stopped ticket` });
  }
  if (slowGoLive) alarms.push({ cause: "go_live_slow", key: `go_live_slow:${f.goLive!.since!.toISOString()}`, text: `${slowGoLive}; this is the update step, not a stopped ticket` });
  if (f.state === "ready" && f.heldBusy && now.getTime() - f.heldBusy.since.getTime() >= HELD_BUSY_AFTER_MS) {
    const h = f.heldBusy;
    alarms.push({
      cause: "held_busy",
      key: `held_busy:${h.key}`,
      text: `its wake has been held ${ageWords(now.getTime() - h.since.getTime())} because ${h.agent} is busy${h.behind ? `, with a run on ${h.behind}` : ""}. Free foreground agents: ${h.free.length ? h.free.join(", ") : "none"}. Boss Man doesn't move started work by itself: reassign it with assign_ticket if another agent fits`,
    });
  }
  const quiet = now.getTime() - f.lastActiveAt.getTime() >= QUIET_AFTER_MS;
  if (!live && quiet && !waitingSeat) {
    const why = f.deferredWakes.length ? `; ${f.deferredWakes.length} wake${f.deferredWakes.length === 1 ? " is" : "s are"} held (${f.deferredWakes[0] ?? "no reason recorded"})` : "";
    const last = lr ? `; last run ${lr.endedAt ? `ended ${lr.outcome ?? "without an outcome"}` : "has no end"}` : "; it has never had a run";
    // One key whatever the state: the watch's own wake moves a Ready ticket to In progress, which is not a new stop.
    alarms.push({ cause: "nothing", key: "nothing", text: `nothing is under way (${f.state}, quiet for ${ageWords(now.getTime() - f.lastActiveAt.getTime())}${last}${why})` });
  }
  return { underWay: under, waiting, alarms };
}

/** Whether the ticket is stopped now (not just news): nothing under way, or a merge-train seat idle. */
export const stopped = (v: Verdict) => v.alarms.some((a) => a.cause === "nothing" || a.cause === "seat_free");

type LineRow = { id: string; at: Date; detail: unknown };
const lineEventOf = (r: LineRow) => (r.detail ?? {}) as { event?: string; hold?: string; why?: string };

/** BOS-4217: a merge-line row that records real progress (not a passive row, a hold ending, or a restart's interrupted hold). */
const lineMovesTicket = (r: LineRow) => {
  const e = lineEventOf(r);
  if (!e.event || PASSIVE.includes(e.event) || e.event === "hold_ended") return false;
  return !(e.event === "hold_started" && e.hold === "train" && e.why === "interrupted");
};

async function lineRowsBefore(db: Db, ticketId: string, before?: LineRow): Promise<LineRow[]> {
  const older = before ? or(lt(activity.at, before.at), and(eq(activity.at, before.at), lt(activity.id, before.id))) : undefined;
  return db
    .select({ id: activity.id, at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), older))
    .orderBy(desc(activity.at), desc(activity.id))
    .limit(50);
}

/**
 * BOS-4217: the start of the current unbroken run of merge-train seat holds, from the rows already read (`rows`, newest first)
 * and the hold row the run starts at (`newest`, at `newestIndex`). A change of cause writes a new hold_started row with a
 * hold_ended row between, so the run is followed back to the oldest train hold. With `skipInterrupted`, a restart's
 * "interrupted" hold row is not a start (BOS-4587: a restart or retry writes no movement by itself).
 */
async function trainHoldRunStartRow(db: Db, ticketId: string, rows: LineRow[], newest: LineRow, newestIndex: number, skipInterrupted = false): Promise<LineRow> {
  let start = newest;
  let pageRows = rows;
  let from = newestIndex + 1;
  for (;;) {
    for (let i = from; i < pageRows.length; i++) {
      const r = pageRows[i]!;
      const e = lineEventOf(r);
      if (e.event === "hold_started" && e.hold === "train") {
        if (!skipInterrupted || e.why !== "interrupted") start = r;
        continue;
      }
      if (e.event === "hold_ended" && e.hold === "train") continue;
      return start;
    }
    const cursor = pageRows[pageRows.length - 1]!;
    const page = await lineRowsBefore(db, ticketId, cursor);
    if (!page.length) return start;
    pageRows = page;
    from = 0;
  }
}

/**
 * BOS-4217: the newest merge-line row that records the ticket's real progress, or null. A restart's "interrupted" hold is
 * skipped (BOS-4587), and a train hold resolves to the first row of its unbroken run, so a change of cause in the wait does
 * not move the mark either.
 */
async function lineMovementRow(db: Db, ticketId: string): Promise<LineRow | null> {
  let rows = await lineRowsBefore(db, ticketId);
  for (;;) {
    const index = rows.findIndex(lineMovesTicket);
    if (index !== -1) {
      const newest = rows[index]!;
      const e = lineEventOf(newest);
      if (!(e.event === "hold_started" && e.hold === "train")) return newest;
      return trainHoldRunStartRow(db, ticketId, rows, newest, index, true);
    }
    const cursor = rows[rows.length - 1];
    if (!cursor) return null;
    const page = await lineRowsBefore(db, ticketId, cursor);
    if (!page.length) return null;
    rows = page;
  }
}

type Episode = {
  /** Keys already told to the CEO for this ticket. */
  told: string[];
  /** When the ticket was first seen stopped, in this stop. Null until then. */
  stoppedAt: string | null;
  ownerNotificationId: string | null;
  ownerTold: boolean;
  /** BOS-4587: the ticket's movement mark at the last pass; a different one ends the stop. */
  mark?: string;
  /** BOS-4587: the branch head last read; a different one is a commit, which ends the stop. */
  head?: string;
  /** BOS-4404: when and which assignee was last woken for "nothing is under way", in code, before the CEO is told. */
  assigneeWokenAt?: string | null;
  assigneeWokenId?: string | null;
  assigneeWokenForStop?: boolean;
};

/** The last 20 keys told; "nothing" is never pushed out by event keys, or the same stop would be told again. */
const remember = (told: string[], keys: string[]) => {
  const all = [...told, ...keys];
  const kept = all.slice(-20);
  return all.includes("nothing") && !kept.includes("nothing") ? ["nothing", ...kept.slice(1)] : kept;
};
const KEY = (ticketId: string) => `priority_watch:${ticketId}`;
const blank = (): Episode => ({ told: [], stoppedAt: null, ownerNotificationId: null, ownerTold: false });
/** BOS-4404: when the company's CEO was last woken by the watch; not matched by KEY's `priority_watch:%` sweep. */
const CEO_KEY = (companyId: string) => `priority_watch_ceo_told:${companyId}`;
/** BOS-4404: "nothing is under way" wakes the assignee first; the CEO hears only if it is still so this long after. */
export const ASSIGNEE_FIRST_MS = 15 * 60_000;
/** BOS-4404: one assignee is woken for "nothing" at most this often; a new stop within it goes to the CEO once the first wait is past. */
export const ASSIGNEE_AGAIN_MS = 60 * 60_000;
/** BOS-4404: in the app, the CEO is woken by the watch at most this often per company (alarms in between wait and go together). */
export const CEO_EVERY_MS = 30 * 60_000;

export function priorityWatchService(
  db: Db,
  deps: {
    /** Wakes the company's CEO on the ticket, on a wake that is never dropped. */
    tellCeo: (input: { companyId: string; ticketId: string; note: string }) => Promise<Told>;
    notify: (input: { companyId: string; level: "note" | "flag" | "page"; title: string; body: string; link: string }) => Promise<{ id: string; level: string } | null>;
    now?: () => Date;
    /** Where a tell that did not get through is logged (BOS-2632); it is tried again on the next pass. */
    log?: (message: string) => void;
    /** BOS-4404: wakes the ticket's own assignee for "nothing is under way", before the CEO; without it the CEO is told at once. */
    wakeAssignee?: (input: { companyId: string; ticketId: string; agentId: string; note: string }) => Promise<Told>;
    /** BOS-4404: the CEO is woken by the watch at most this often per company; alarms in between wait and go together. Without it, every pass. */
    ceoEveryMs?: number;
    /** BOS-4587: the ticket branch's head, so a run that only committed counts as a move. Null or a throw says nothing. */
    branchHead?: (ticketId: string) => Promise<string | null>;
  },
) {
  const now = deps.now ?? (() => new Date());
  let lastRunAt = 0;

  async function read(ticketId: string): Promise<Episode | null> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY(ticketId)));
    return (row?.value as Episode | undefined) ?? null;
  }
  async function readOwnerNotification(e: Episode | null, at: Date) {
    if (e?.ownerNotificationId) await db.update(notifications).set({ readAt: at }).where(and(eq(notifications.id, e.ownerNotificationId), isNull(notifications.readAt)));
  }

  /**
   * BOS-4587: the records real progress leaves on a ticket, as one string. Runs and wakes as such are not in it (the watch
   * makes both), nor is anything a launch, a restart or a retry writes by itself.
   */
  async function movementMark(t: typeof tickets.$inferSelect): Promise<string> {
    const [move] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, t.id), inArray(activity.kind, ["state", "assigned"]), sql`${activity.summary} not like ${`%-> in_progress: ${STARTED_ON_WAKE}%`}`))
      .orderBy(desc(activity.at), desc(activity.id))
      .limit(1);
    const line = await lineMovementRow(db, t.id);
    const [check] = await db.select({ at: sql<string | null>`max(${checkJobs.enqueuedAt})::text` }).from(checkJobs).where(eq(checkJobs.ticketId, t.id));
    const [review] = await db
      .select({ asked: sql<string | null>`max(${reviewRequests.createdAt})::text`, decided: sql<string | null>`max(${reviewRequests.decidedAt})::text` })
      .from(reviewRequests)
      .where(eq(reviewRequests.ticketId, t.id));
    // A permission card is a run asking to be let do something, and Boss Man's own cards are not anyone's work.
    const [card] = await db
      .select({ raised: sql<string | null>`max(${decisions.createdAt})::text`, answered: sql<string | null>`(max(${decisions.answeredAt}) filter (where ${decisions.status} = 'answered'))::text` })
      .from(decisions)
      .where(and(eq(decisions.companyId, t.companyId), sql`${decisions.context}->>'ticketId' = ${t.id}`, ne(decisions.kind, "permission"), sql`${decisions.raisedByAgentId} is not null`));
    // The CEO's own watch runs don't count: one grouped wake sits on one ticket and may act on another.
    const [work] = await db
      .select({ id: runs.id })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(and(eq(runs.ticketId, t.id), eq(runs.changedAnything, true), sql`${runs.changeKind} is distinct from 'nudge'`, sql`not (${runs.origin} is not distinct from ${PRIORITY_WATCH_REASON} and ${agents.role} is not distinct from 'ceo')`))
      .orderBy(desc(runs.endedAt), desc(runs.id))
      .limit(1);
    // Not tickets.progressAt: a sweep stamps it when it first sees a commit, which can be long after. The head is read instead.
    return JSON.stringify([t.assigneeAgentId, move?.id, line?.id, check?.at, review?.asked, review?.decided, card?.raised, card?.answered, work?.id]);
  }
  async function write(ticketId: string, e: Episode | null) {
    if (!e) {
      await db.delete(settings).where(eq(settings.key, KEY(ticketId)));
      return;
    }
    await db.insert(settings).values({ key: KEY(ticketId), value: e }).onConflictDoUpdate({ target: settings.key, set: { value: e } });
  }

  async function gather(t: typeof tickets.$inferSelect, at: Date): Promise<Facts> {
    const since = new Date(at.getTime() - EVENT_WINDOW_MS);
    const liveRuns = await db.select({ agent: agents.name, startedAt: runs.startedAt }).from(runs).leftJoin(agents, eq(agents.id, runs.agentId)).where(and(eq(runs.ticketId, t.id), isNull(runs.endedAt)));
    const [lastRun] = await db
      .select({ id: runs.id, outcome: runs.outcome, endedAt: runs.endedAt, startedAt: runs.startedAt, lastEventAt: runs.lastEventAt, origin: runs.origin, changed: runs.changedAnything, role: agents.role })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(eq(runs.ticketId, t.id))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    const wk = await db.select({ status: wakes.status, why: wakes.statusReason, createdAt: wakes.createdAt }).from(wakes).where(and(eq(wakes.ticketId, t.id), inArray(wakes.status, ["queued", "deferred"])));
    const jobs = await db.select({ kind: checkJobs.kind, state: checkJobs.state, reason: checkJobs.reason }).from(checkJobs).where(and(eq(checkJobs.ticketId, t.id), inArray(checkJobs.state, ["queued", "running"])));
    const [{ n: pendingReviews = 0 } = { n: 0 }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(reviewRequests)
      .where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.status, "pending"), sql`${reviewRequests.reviewerAgentId} is not null`));
    const [{ n: openCards = 0, permission: permissionCards = 0 } = { n: 0, permission: 0 }] = await db
      .select({ n: sql<number>`count(*)::int`, permission: sql<number>`(count(*) filter (where ${decisions.kind} = 'permission'))::int` })
      .from(decisions)
      .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'ticketId' = ${t.id}`));
    const deps2 = await db
      .select({ ticketState: tickets.systemState, mergeCommit: tickets.mergeCommit, until: ticketDependencies.until })
      .from(ticketDependencies)
      .leftJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
      .where(and(eq(ticketDependencies.blockedTicketId, t.id), notOwnCheck));
    const openWaitsOn = deps2.filter((d) => !ticketBlockerFinished(d)).length;
    const lineRows = await db
      .select({ id: activity.id, at: activity.at, detail: activity.detail })
      .from(activity)
      .where(and(eq(activity.ticketId, t.id), eq(activity.kind, MERGE_LINE_KIND)))
      .orderBy(desc(activity.at), desc(activity.id))
      .limit(50);
    const last = lineRows.find((r) => !["hold_ended"].includes((r.detail as { event: string }).event));
    const d = last?.detail as { event: string; hold?: string; why?: string; to?: string } | undefined;
    const lineAt = last && d && d.event === "hold_started" && d.hold === "train" ? (await trainHoldRunStartRow(db, t.id, lineRows, last, lineRows.findIndex((r) => r.id === last.id))).at : last?.at;
    const line = last && d && d.event !== "merged" && d.event !== "left" ? { event: d.event, hold: d.hold, why: d.why, at: lineAt! } : null;
    const githubCi = await pendingPreflight(db, t.id, at);
    const leftRow = lineRows.find((r) => (r.detail as { event: string }).event === "left" && r.at >= since);
    const stateRows = await db
      .select({ id: activity.id, summary: activity.summary, at: activity.at })
      .from(activity)
      .where(and(eq(activity.ticketId, t.id), eq(activity.kind, "state"), gte(activity.at, since)))
      .orderBy(desc(activity.at));
    let movedBack: Facts["movedBack"] = null;
    for (const r of stateRows) {
      const m = /^(\w+) -> (\w+)/.exec(r.summary);
      if (!m) continue;
      // BOS-1774: review -> blocked made by the merge itself (merged, waiting for go-live or after-merge checks) is
      // Boss Man's own step, not a move backwards. It is recorded within minutes of the ticket's merge time.
      if (m[1] === "review" && m[2] === "blocked" && t.mergedAt && Math.abs(r.at.getTime() - t.mergedAt.getTime()) <= MERGE_MOVE_WINDOW_MS) continue;
      const from = RANK[m[1]!];
      // Blocked counts as a move back only from review; in_progress -> blocked is a normal wait.
      const to = m[2] === "blocked" ? (m[1] === "review" ? -1 : undefined) : RANK[m[2]!];
      if (from !== undefined && to !== undefined && to < from) {
        movedBack = { id: r.id, text: `${m[1]} -> ${m[2]}` };
        break;
      }
    }
    // Seats free: fewer merge jobs on the line than the check slots.
    const [slotRow] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, CHECK_SLOTS_KEY));
    const slots = typeof slotRow?.value === "number" && slotRow.value > 0 ? slotRow.value : DEFAULT_CHECK_SLOTS;
    const [{ n: busyJobs = 0 } = { n: 0 }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(checkJobs)
      .where(and(eq(checkJobs.companyId, t.companyId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running"), ne(checkJobs.ticketId, t.id)));
    let heldBusy: Facts["heldBusy"] = null;
    const heldWake = t.systemState === "ready" && t.assigneeAgentId ? await db.select({ id: wakes.id, createdAt: wakes.createdAt }).from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.status, "queued"), eq(wakes.statusReason, HELD_AGENT))).orderBy(wakes.createdAt).limit(1) : [];
    if (heldWake[0]) {
      const [owner] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, t.assigneeAgentId!));
      const [behindRun] = await db.select({ title: tickets.title, number: tickets.number }).from(runs).leftJoin(tickets, eq(tickets.id, runs.ticketId)).where(and(eq(runs.agentId, t.assigneeAgentId!), isNull(runs.endedAt))).limit(1);
      const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
      const candidates = await db.select({ id: agents.id, name: agents.name, title: agents.title }).from(agents).where(and(eq(agents.companyId, t.companyId), ne(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt), ne(agents.id, t.assigneeAgentId!)));
      const working = new Set((await db.select({ id: runs.agentId }).from(runs).where(and(eq(runs.companyId, t.companyId), isNull(runs.endedAt)))).map((r) => r.id));
      heldBusy = {
        agent: owner?.name ?? "the assignee",
        since: heldWake[0].createdAt,
        behind: behindRun ? `${ticketRef(co?.prefix ?? null, behindRun.number) ?? "a ticket"} "${behindRun.title}"` : null,
        free: candidates.filter((a) => !isBackgroundLaneTitle(a.title) && !working.has(a.id)).map((a) => `${a.name} (${a.title ?? "agent"})`),
        key: heldWake[0].id,
      };
    }
    const times = [t.lastActivityAt, lastRun?.lastEventAt, lastRun?.endedAt, lastRun?.startedAt, ...wk.map((w) => w.createdAt)].filter((x): x is Date => !!x);
    return {
      state: t.systemState,
      lastActiveAt: new Date(Math.max(...times.map((x) => x.getTime()))),
      liveRuns,
      queuedWakes: wk.filter((w) => w.status === "queued").length,
      deferredWakes: wk.filter((w) => w.status === "deferred").map((w) => w.why),
      checkJobs: jobs,
      pendingReviews,
      openCards,
      permissionCards,
      openWaitsOn,
      bookedUntil: [t.monitorAt, t.blockedUntil].filter((x): x is Date => !!x).sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
      carryOn: t.monitorNote === CARRY_ON_NOTE && !(t.blockedUntil && t.blockedUntil > at),
      line,
      githubCi: githubCi ? { since: githubCi.at, commit: githubCi.commit } : null,
      seatsFree: busyJobs < slots,
      // BOS-3879: the seat alert reads the project's merge train itself, so "all N places taken" is the seated count against
      // the train's own capacity (Rex's review: the earlier code used the check-slot count, which nothing had seated against).
      taken: trainFacts(t.projectId)?.seated.length ?? null,
      capacity: trainFacts(t.projectId)?.seats ?? null,
      lastRun: lastRun ? { id: lastRun.id, outcome: lastRun.outcome, endedAt: lastRun.endedAt, lookOnlyWatch: lastRun.origin === PRIORITY_WATCH_REASON && lastRun.role === "ceo" && lastRun.changed !== true } : null,
      movedBack,
      heldBusy,
      heldOnRecord: openWaitsOn > 0 || (await heldTicketIds(db, [t.id])).has(t.id),
      goLive: t.goLiveWait ? { wait: t.goLiveWait, since: t.goLiveWaitSince } : null,
      left: leftRow ? { id: leftRow.id, to: (leftRow.detail as { to?: string }).to ?? "another state" } : null,
    };
  }

  return {
    /** One pass: at most once every 5 minutes. Safe to call every minute. */
    async run(force = false): Promise<{ checked: number; told: number; ownerTold: number; cleared: number }> {
      const t = now();
      const out = { checked: 0, told: 0, ownerTold: 0, cleared: 0 };
      if (!force && t.getTime() - lastRunAt < WATCH_EVERY_MS) return out;
      lastRunAt = t.getTime();
      const batch = new Map<string, Array<{ ticketId: string; ref: string; title: string; alarms: Verdict["alarms"]; e: Episode }>>();
      const rows = await db
        .select({ ticket: tickets, prefix: companies.ticketPrefix })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .where(and(eq(tickets.urgent, true), ne(tickets.systemState, "done"), eq(companies.paused, false)));
      // A ticket that is no longer urgent or has finished: its episode and owner notification go.
      const liveIds = new Set(rows.map((r) => r.ticket.id));
      const stale = await db.select({ key: settings.key }).from(settings).where(sql`${settings.key} like 'priority_watch:%'`);
      for (const { key } of stale) {
        const id = key.slice("priority_watch:".length);
        if (liveIds.has(id)) continue;
        await readOwnerNotification(await read(id), t);
        await write(id, null);
        out.cleared++;
      }
      for (const { ticket, prefix } of rows) {
        out.checked++;
        const verdict = judge(await gather(ticket, t), t);
        const stored = await read(ticket.id);
        if (!stored && !verdict.alarms.length) continue;
        const e = stored ?? blank();
        const ref = ticketRef(prefix, ticket.number) ?? ticket.id;
        const mark = await movementMark(ticket);
        // Only for a stopped or alarming ticket: a healthy one needs no call to the runner.
        const stop = verdict.alarms.length || e.stoppedAt || e.assigneeWokenForStop || e.told.includes("nothing");
        const head = stop && ticket.branch && deps.branchHead ? await deps.branchHead(ticket.id).catch(() => null) : null;
        const moved = e.mark !== mark || (!!head && !!e.head && head !== e.head);
        let changed = e.mark !== mark || (!!head && head !== e.head);
        e.mark = mark;
        if (head) e.head = head;
        // Waiting on a step ends the stop too: if the wait lapses with nothing done, that is a new one.
        if (moved || (verdict.waiting && !stopped(verdict))) {
          // The stop is over: the owner's card goes, and the next stop is told afresh.
          if (e.stoppedAt || e.ownerNotificationId || e.told.includes("nothing") || e.assigneeWokenForStop) {
            await readOwnerNotification(e, t);
            e.told = e.told.filter((k) => k !== "nothing");
            e.stoppedAt = null;
            e.ownerTold = false;
            e.ownerNotificationId = null;
            e.assigneeWokenForStop = false;
            changed = true;
            out.cleared++;
          }
        }
        if (!verdict.alarms.length) {
          if (changed) await write(ticket.id, e);
          continue;
        }
        let fresh = verdict.alarms.filter((a) => !e.told.includes(a.key));
        // BOS-4404: "nothing is under way" first wakes the ticket's own assignee, in code; the CEO hears only when there is
        // no assignee (or it is the CEO), or the assignee's wake has led nowhere ASSIGNEE_FIRST_MS later.
        const nothing = fresh.find((a) => a.cause === "nothing");
        if (nothing && deps.wakeAssignee && ticket.assigneeAgentId) {
          const [who] = await db.select({ role: agents.role }).from(agents).where(eq(agents.id, ticket.assigneeAgentId));
          if (who && who.role !== "ceo") {
            // Once per stop, and the hourly limit holds only for the same agent, so a newly assigned one is woken.
            const sinceWake = e.assigneeWokenId === ticket.assigneeAgentId && e.assigneeWokenAt ? t.getTime() - Date.parse(e.assigneeWokenAt) : null;
            if (!e.assigneeWokenForStop && (sinceWake === null || sinceWake >= ASSIGNEE_AGAIN_MS)) {
              const note = `Priority watch: ${ref} "${ticket.title}" is urgent and nothing is under way on it (${nothing.text}). Carry it on now, or say on the ticket what it waits for.`;
              if (await tellOnce(`priority watch assignee ${ticket.id}`, () => deps.wakeAssignee!({ companyId: ticket.companyId, ticketId: ticket.id, agentId: ticket.assigneeAgentId!, note }), deps.log)) {
                e.assigneeWokenAt = t.toISOString();
                e.assigneeWokenId = ticket.assigneeAgentId;
                e.assigneeWokenForStop = true;
              }
              fresh = fresh.filter((a) => a !== nothing);
            } else if (sinceWake !== null && sinceWake < ASSIGNEE_FIRST_MS) fresh = fresh.filter((a) => a !== nothing);
          }
        }
        // BOS-4404: with ceoEveryMs, every ticket's fresh alarms in this pass go into one CEO wake per company (sent after
        // the loop), at most once every ceoEveryMs; an alarm held back stays untold, so it goes with the next one.
        if (fresh.length && deps.ceoEveryMs) {
          const list = batch.get(ticket.companyId) ?? [];
          list.push({ ticketId: ticket.id, ref, title: ticket.title, alarms: fresh, e });
          batch.set(ticket.companyId, list);
          fresh = [];
        }
        if (fresh.length) {
          const note = `Priority watch: ${ref} "${ticket.title}" is urgent and its next step is in doubt. ${fresh.map((a) => `Cause: ${a.text}.`).join(" ")} Get it moving now, or say what is blocking it.`;
          // BOS-2632: the causes are marked told only once the wake got through; a failed one is logged and tried again next pass.
          if (await tellOnce(`priority watch CEO ${ticket.id}`, () => deps.tellCeo({ companyId: ticket.companyId, ticketId: ticket.id, note }), deps.log)) {
            e.told = remember(e.told, fresh.map((a) => a.key));
            out.told++;
          }
        }
        if (stopped(verdict)) {
          if (!e.stoppedAt) e.stoppedAt = t.toISOString();
          else if (!e.ownerTold && t.getTime() - new Date(e.stoppedAt).getTime() >= OWNER_AFTER_MS) {
            const worst = verdict.alarms.find((a) => a.cause === "nothing" || a.cause === "seat_free")!;
            const sent = await tellOnce(
              `priority watch owner ${ticket.id}`,
              () => deps.notify({ companyId: ticket.companyId, level: "flag", title: `${ref} is urgent and still stopped`, body: `${ref} "${ticket.title}": ${worst.text}. The CEO was told ${ageWords(t.getTime() - new Date(e.stoppedAt!).getTime())} ago and it has not moved.`, link: `#/tickets/${ticket.id}` }),
              deps.log,
            );
            if (sent) {
              e.ownerTold = true;
              e.ownerNotificationId = sent;
              out.ownerTold++;
            }
          }
        }
        await write(ticket.id, e);
      }
      // BOS-4404: one CEO wake per company for the whole pass, and none within ceoEveryMs of the last one. On 17 Dec the
      // watch woke the CEO 64 times in 7 hours, one ticket at a time, and every one of those runs only looked.
      for (const [companyId, list] of batch) {
        const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, CEO_KEY(companyId)));
        const last = typeof row?.value === "string" ? Date.parse(row.value) : NaN;
        if (Number.isFinite(last) && t.getTime() - last < deps.ceoEveryMs!) continue;
        const head = list.length === 1 ? `${list[0]!.ref} "${list[0]!.title}" is urgent and its next step is in doubt.` : `${list.length} urgent tickets have a next step in doubt.`;
        const body = list.map((x) => `${list.length === 1 ? "" : `${x.ref} "${x.title}": `}${x.alarms.map((a) => `Cause: ${a.text}.`).join(" ")}`).join(" ");
        const note = `Priority watch: ${head} ${body} Get ${list.length === 1 ? "it" : "them"} moving now, or say what is blocking ${list.length === 1 ? "it" : "each"}.`;
        if (await tellOnce(`priority watch CEO ${companyId}`, () => deps.tellCeo({ companyId, ticketId: list[0]!.ticketId, note }), deps.log)) {
          await db.insert(settings).values({ key: CEO_KEY(companyId), value: t.toISOString() }).onConflictDoUpdate({ target: settings.key, set: { value: t.toISOString() } });
          for (const x of list) {
            x.e.told = remember(x.e.told, x.alarms.map((a) => a.key));
            await write(x.ticketId, x.e);
            out.told++;
          }
        }
      }
      return out;
    },
  };
}
