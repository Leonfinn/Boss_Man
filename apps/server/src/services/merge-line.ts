// The merge line's timeline (BOS-769): when approved work was approved, checked, held and merged, so a jam's
// length can be measured afterwards (BOS-590's "how we will know it worked"). Each moment is one activity row
// of kind "merge_line" with the facts in `detail`; there is no screen. Agents read the rows with the read-only
// `merge_line_records` tool (BOS-1210, mcp-merge-line.ts); on the database directly:
//
//   select at, ticket_id, detail from activity where kind = 'merge_line' order by ticket_id, at;
//
// Events, in `detail.event`:
//   approved       the approval that sent it to the line (by, reviewerAgentId)
//   attempt        a merge attempt started (by: who or what started it; retries and sweeps count)
//   check_queued   a merge check started waiting for a slot (check, way: gate | merged | queue, jobId)
//   check_started  it got a slot and started running
//   check_ended    it ended: passed true/false, or null when it never finished (killed, runner gone, stuck)
//   restacked      merge train (BOS-1366): prepared again on a new base (why: ahead_left | ahead_changed | main_moved)
//   rerun          merge train: a failed check that stood ran once more on the same tree (passed: true is a flaky pass)
//   hold_started   the line held it: hold carried | sign_off | card | review_hold | host | unchecked | waits_on | train (waiting for a seat)
//                  | turn (BOS-1762: waiting to push while another ticket has the landing turn)
//                  | quick_check (BOS-2303: approved while its own first quick check runs), with carried/note/decisionId
//   hold_ended     the hold ended (hold, since, heldMs); written by the next event that moves the line (a check,
//                  a merge, leaving, another hold), so a hold always closes. A retry ("attempt") or a repeat
//                  approval that is held again doesn't end it, so one jam reads as one hold, not many short ones.
//   merged         it merged (commit; null when there was nothing to merge)
//   attempt_failed a merge attempt did not land (reason: check_failed | landing_refused | main_moved | conflict |
//                  lock_timeout | restart | gate_fault | git_transport_retried | git_transport; jobId; note). BOS-1461:
//                  server_status counts the last hour by reason, and three of one reason in 30 minutes raise one CEO
//                  alert (merge-failures.ts), except git_transport_retried (BOS-1860: a blip the merge retried by itself).
//   train_clash    merge train (BOS-1515): on ahead = held to land on main alone (with: the members it clashed with, files),
//                  on main = a trial merge on main clashed after main moved, so it is sent back at once (files)
//   carried_across BOS-1762: its passed merge landed on a main that moved since it was tested, because main's new
//                  commits touched none of its files (from, to, commits, files: how many files main changed)
//   rebuilt        BOS-1762: main moved after its check and GitHub passed, so it is built and tested again
//   ci_wait_started BOS-1871: the landing began waiting for GitHub CI on its merge copy (commit)
//   ci_wait_ended  BOS-1871: that wait ended (commit, outcome: passed | failed | timeout | stopped | error | …, waitedMs)
//                  (rebuilds: how many times this merge; why/files: why it couldn't be carried, when it was asked).
//                  BOS-1821: also written while it waits for another ticket's landing turn, as soon as the carry is refused
//   refreshed      BOS-1820: with GitHub CI gating, main moved while its check waited for a slot in a way a pass couldn't
//                  be carried across, so the queued job took the new merge (and a new GitHub run) before it started
//                  (why/files: why no carry; refreshes: how many times this attempt)
//   ci_covered     BOS-2360: merge train with CI gating: it lands on the GitHub pass of a ticket behind it (by, commit)
//   landing_turn   BOS-1762: its landing turn was taken | queued | ended | expired (rebuilds, capMin)
//   left           it left review without merging (to: the state it moved to)
//   takeover       a server took charge (by: the cause, see TakeoverCause; commit: the live commit). One row per
//                  company per takeover, with ticket_id null, written whether or not a merge is waiting; the
//                  "attempt" rows it causes follow it in time (BOS-1399).
//
// The hold's reason is in `hold`, not `reason`: wake-classes.test reads every `reason: "..."` in the source
// as a wake reason.
//
// Design notes. The open hold is found from the ticket's last merge_line row (a partial index keeps that
// lookup off the company-wide range), so it survives a server restart. Recording never fails the merge it
// describes: a write error is swallowed. The rows carry no agent, so the brief and "what did this run do"
// readers that count an agent's activity never see them; the brief also skips the kind outright.
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, checkJobs, companies, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";

export const MERGE_LINE_KIND = "merge_line";
/** BOS-3542: the `to` of a "left" row written when the CEO or the owner stops a merge attempt that is still in review. */
export const CANCELLED = "cancelled";

export type HoldReason = "carried" | "sign_off" | "card" | "review_hold" | "host" | "unchecked" | "waits_on" | "train" | "turn" | "quick_check" | "release_window";

/**
 * BOS-4217: why a merge waits for a place in the merge queue (hold "train" only). The merge line used to
 * say only "waiting for a place in the merge train", so a reading could not tell a full queue from a server update or a
 * restart holding it (BOS-4014: 233 min of waits with slots looking free). "other" always carries its `whyText`.
 *   slots_full       every place in the merge queue is taken
 *   check_slots_full every check place is busy, so the unproven cap keeps it out of a free place
 *   update_hold      a server update, runner update or wrap-up is holding new checks
 *   interrupted      the server restarted during its merge, and the restart cap is holding it back
 *   queue_off        the owner turned the merge queue off, so it waits for its landing turn in the old way
 *   held_alone       it clashed with merges ahead, so it must land on main alone
 *   behind_held_alone a ticket ahead must land on main alone and holds the line
 *   other            anything else, named in `whyText`
 */
export type SeatWaitWhy = "slots_full" | "check_slots_full" | "update_hold" | "interrupted" | "queue_off" | "held_alone" | "behind_held_alone" | "other";
export type CheckWay = "gate" | "merged" | "queue";

export type MergeLineEvent =
  | { event: "approved"; by: string; reviewerAgentId?: string | null }
  | { event: "attempt"; by: string }
  | { event: "check_queued"; check: string; way: CheckWay; jobId?: string; reused?: boolean; train?: { place: number; ahead: number } }
  /** Merge train (BOS-1366): prepared again on a new base. ahead_left / ahead_changed / main_moved; fix_first (BOS-3983): moved back to wait for the red main's fix. */
  | { event: "restacked"; why: "ahead_left" | "ahead_changed" | "main_moved" | "fix_first" | "cap"; restacks: number }
  /** Merge train: a failed check that stood got its one re-run on the same tree; `passed` says how the re-run went (a flaky pass). */
  | { event: "rerun"; check: string; passed: boolean | null; failedJobId?: string }
  /** ranOn (BOS-1435): "company runner" or the check worker's name, for a queued check. */
  | { event: "check_started"; check: string; way: CheckWay; jobId?: string; ranOn?: string }
  | { event: "check_ended"; check: string; way: CheckWay; jobId?: string; passed: boolean | null; why?: string }
  /** BOS-4217: `why`/`whyText` say why a "train" wait for a place is happening (see SeatWaitWhy). */
  | { event: "hold_started"; hold: HoldReason; note?: string; why?: SeatWaitWhy; whyText?: string; carried?: Array<{ ticketId: string; title: string }>; decisionId?: string | null }
  | { event: "hold_ended"; hold: HoldReason; since: string; heldMs: number }
  /** BOS-4157: CEO (or owner) let one held ticket past a release-window hold by hand, with who did it and why. */
  | { event: "hold_overridden"; hold: HoldReason; by: string; note: string }
  | { event: "merged"; commit: string | null }
  /** BOS-1461: a merge attempt that did not land, with why (`reason`) and the check job it was about, when there is one. */
  | { event: "attempt_failed"; reason: FailReason; jobId?: string; note?: string }
  /**
   * BOS-1515: a merge-train clash. on "ahead": it didn't merge cleanly on the members ahead (`with`), so it waits to land on main
   * alone (action land_alone). on "main": a trial merge on main clashed after main moved, so it goes back now (action sent_back);
   * `with` then names the tickets it was held alone for, if any. `files` is capped at TRAIN_CLASH_FILES.
   */
  | { event: "train_clash"; on: "ahead" | "main"; with: Array<{ ticketId: string; ref: string | null; title: string }>; files: string[]; fileCount?: number; action: "land_alone" | "sent_back" }
  /** `to` "cancelled" (BOS-3542): the CEO or the owner stopped the merge attempt; the ticket is still in review. `by` says who. */
  | { event: "left"; to: string; by?: string }
  | { event: "takeover"; by: TakeoverCause; commit: string | null }
  /** BOS-1762: landed on a moved main without a new test; main's `commits` new commits touched `files` files, none of its own. */
  | { event: "carried_across"; from: string; to: string; commits: number; files: number }
  /** BOS-1762: main moved after both passed, so the merge is built and tested again; `why`/`files`: why no carry. */
  | { event: "rebuilt"; rebuilds: number; why?: string; files?: string[] }
  /** BOS-1820: main moved while its check still waited for a slot, in a way a pass couldn't be carried across, so the queued job took the new merge first (place kept). */
  | { event: "refreshed"; why: string; files?: string[]; refreshes: number }
  | { event: "landing_turn"; action: "taken" | "queued" | "ended" | "expired"; rebuilds?: number; capMin?: number }
  /** BOS-1871: the landing began waiting for GitHub CI on its merge copy (`commit`). */
  | { event: "ci_wait_started"; commit: string }
  /** BOS-1871: that wait ended: `outcome` is how (passed, failed, timeout, stopped, error, …), `waitedMs` how long it took. */
  | { event: "ci_wait_ended"; commit: string; outcome: string; waitedMs: number }
  /**
   * BOS-2360: merge train with GitHub CI gating: this member lands on the GitHub pass of `by` (a ticket behind it, stacked on
   * it), on that ticket's commit `commit`, not on a run of its own. `failed`: its own run had failed (a one-off failure).
   */
  | { event: "ci_covered"; by: string; commit: string; failed?: boolean };

/**
 * Why a server took charge of the merge line (BOS-1399). A restart and a crash look the same from inside, so
 * both are "restart".
 *   deploy             first start of this process, on a different commit from the one that last took charge
 *   restart            first start of this process, on the same commit (plain restart or crash recovery)
 *   deployer_switch    the host deployer promoted a standby copy (SIGUSR2)
 *   standby_promotion  the lock came free and this copy, already running, won it
 */
export type TakeoverCause = "deploy" | "restart" | "deployer_switch" | "standby_promotion";

const LAST_COMMIT_KEY = "merge_line_last_takeover_commit";

/**
 * Works out the cause from what the process knows, and remembers the commit for the next takeover. `first` is
 * true for this process's first promotion, `signalled` when SIGUSR2 (the deployer's switch) asked for it.
 */
export async function takeoverCause(db: Db, p: { first: boolean; signalled: boolean; commit: string | null }): Promise<TakeoverCause> {
  let before: unknown = null;
  try {
    before = (await db.select({ value: settings.value }).from(settings).where(eq(settings.key, LAST_COMMIT_KEY)))[0]?.value ?? null;
    await db.insert(settings).values({ key: LAST_COMMIT_KEY, value: p.commit }).onConflictDoUpdate({ target: settings.key, set: { value: p.commit } });
  } catch {
    // The cause is a note; never stop a takeover for it.
  }
  if (p.signalled) return "deployer_switch";
  if (!p.first) return "standby_promotion";
  return before !== null && p.commit !== null && before !== p.commit ? "deploy" : "restart";
}

/**
 * Writes one "takeover" row for each company, with no ticket, so a takeover shows in the records even when no
 * merge is waiting. Never throws: a record of the line must never stop the line.
 */
export async function recordTakeover(db: Db, t: { cause: TakeoverCause; commit: string | null }, at: Date = new Date()): Promise<void> {
  try {
    const e: MergeLineEvent = { event: "takeover", by: t.cause, commit: t.commit };
    for (const c of await db.select({ id: companies.id }).from(companies)) {
      await record(db, { companyId: c.id, ticketId: null, kind: MERGE_LINE_KIND, summary: summaryOf(e), detail: e as unknown as Record<string, unknown>, at });
    }
  } catch {
    // see above
  }
}

/** At most this many files are kept on a train_clash row (the count says how many there were). */
export const TRAIN_CLASH_FILES = 30;

/** "BOS-1471 in 7 files (a.ts, b.ts, c.ts, …)": the clash in words, for the record, the merge queue and the stall alarm. */
export function clashWords(withRefs: string[], files: string[], total = files.length): string {
  const who = withRefs.length ? withRefs.join(", ") : "the tickets ahead";
  const shown = files.slice(0, 3).join(", ");
  const list = shown ? ` (${shown}${total > 3 ? ", …" : ""})` : "";
  return `${who}${total ? ` in ${total} file${total === 1 ? "" : "s"}${list}` : ""}`;
}

/** Why a merge attempt did not land (BOS-1461). */
// BOS-1860: git_transport_retried = a push or fetch to the git host failed on the network and the merge retries once by itself
// (never alerted); git_transport = it failed again on the retry, so a merge card went to the CEO.
export const FAIL_REASONS = ["check_failed", "landing_refused", "main_moved", "conflict", "lock_timeout", "restart", "gate_fault", "git_transport_retried", "git_transport"] as const;
export type FailReason = (typeof FAIL_REASONS)[number];
export const FAIL_REASON_TEXT: Record<FailReason, string> = {
  check_failed: "the merge check failed",
  landing_refused: "landing was refused (uncommitted work or a migration problem)",
  main_moved: "main moved while the merge ran",
  conflict: "the branch conflicts with main",
  lock_timeout: "the merge check gave up waiting for a check slot",
  restart: "the runner restarted or went away under the merge",
  gate_fault: "the merge gate itself failed (check stuck or an error)",
  git_transport_retried: "a push or fetch to the git host failed on the network; retried once by itself",
  git_transport: "a push or fetch to the git host failed on the network twice",
};

const SUMMARY: { [K in MergeLineEvent["event"]]: (e: Extract<MergeLineEvent, { event: K }>) => string } = {
  approved: (e) => `Merge queue: approved by ${e.by}`,
  attempt: (e) => `Merge queue: merge attempt started (${e.by})`,
  check_queued: (e) => `Merge queue: check waiting for a slot${e.reused ? " (reused an earlier result)" : ""}${e.train ? ` (merge queue, place ${e.train.place})` : ""}`,
  restacked: (e) =>
    e.why === "cap"
      ? `Merge queue: gave up its place in the merge queue after ${e.restacks} fresh start${e.restacks === 1 ? "" : "s"}; it tries again later`
      : e.why === "fix_first"
      ? "Merge queue: moved back to wait, keeping its place, while the fix for the broken main lands first; it is checked again on the fixed main"
      : `Merge queue: restacked (${e.why === "main_moved" ? "main moved outside the queue" : e.why === "ahead_left" ? "a ticket ahead left the queue" : "a ticket ahead was prepared again"})`,
  rerun: (e) => `Merge queue: failed check run once more${e.passed === true ? ": passed (a flaky failure)" : e.passed === false ? ": failed again" : ""}`,
  check_started: () => "Merge queue: check started",
  check_ended: (e) => `Merge queue: check ${e.passed === true ? "passed" : e.passed === false ? "failed" : "did not finish"}`,
  hold_started: (e) =>
    e.hold === "turn"
      ? `Merge queue: waiting behind another ticket's landing turn${e.note ? `: ${e.note}` : ""}`
      : `Merge queue: held (${e.hold})${e.why ? ` [${e.why}${e.whyText ? `: ${e.whyText}` : ""}]` : ""}${e.note ? `: ${e.note}` : ""}`,
  hold_ended: (e) => `Merge queue: hold (${e.hold}) ended after ${Math.round(e.heldMs / 60_000)} min`,
  hold_overridden: (e) => `Merge queue: hold (${e.hold}) overridden by ${e.by}: ${e.note}`,
  merged: (e) => `Merge queue: merged${e.commit ? ` as ${e.commit.slice(0, 12)}` : ""}`,
  attempt_failed: (e) => `Merge queue: merge attempt failed (${e.reason})${e.note ? `: ${e.note}` : ""}`,
  train_clash: (e) => {
    const names = e.with.map((w) => w.ref ?? `"${w.title}"`);
    const total = e.fileCount ?? e.files.length;
    return e.on === "ahead"
      ? `Merge queue: held to land alone: clashes with ${clashWords(names, e.files, total)}`
      : `Merge queue: sent back: clashes with ${clashWords(["main"], e.files, total)}${names.length ? `, after ${names.join(", ")} landed` : ""}`;
  },
  left: (e) => (e.to === CANCELLED ? `Merge queue: the merge attempt was stopped${e.by ? ` by ${e.by}` : ""}; it gave up its place in the merge queue` : `Merge queue: left without merging (moved to ${e.to})`),
  takeover: (e) => `Merge queue: a server took charge (${e.by}${e.commit ? `, ${e.commit.slice(0, 12)}` : ""})`,
  carried_across: (e) => `Merge queue: main moved ${e.commits} commit${e.commits === 1 ? "" : "s"} since its tests passed, touching ${e.files} file${e.files === 1 ? "" : "s"}, none of this ticket's; landed without a new test`,
  rebuilt: (e) => `Merge queue: main moved after its checks passed, so it is built and tested again (${e.rebuilds} time${e.rebuilds === 1 ? "" : "s"})${e.why ? `; no carry, ${e.why}${e.files?.length ? ` (${e.files.slice(0, 3).join(", ")}${e.files.length > 3 ? ", …" : ""})` : ""}` : ""}`,
  refreshed: (e) => `Merge queue: main changed since this merge was built (${e.why}${e.files?.length ? `: ${e.files.slice(0, 3).join(", ")}${e.files.length > 3 ? ", …" : ""}` : ""}), so it was rebuilt before its check started, keeping its place`,
  landing_turn: (e) =>
    e.action === "taken"
      ? `Merge queue: took the landing turn after ${e.rebuilds} rebuilds; other merges wait to push for up to ${e.capMin} min`
      : e.action === "queued"
      ? `Merge queue: next in line for the landing turn after ${e.rebuilds} rebuilds`
      : e.action === "expired"
      ? `Merge queue: the landing turn ran out after ${e.capMin} min; other merges push again`
      : "Merge queue: the landing turn ended",
  ci_wait_started: (e) => `Merge queue: waiting for GitHub CI on the merge copy ${e.commit.slice(0, 12)}`,
  ci_wait_ended: (e) => `Merge queue: GitHub CI wait ended (${e.outcome}) after ${Math.round(e.waitedMs / 60_000)} min`,
  ci_covered: (e) => `Merge queue: GitHub CI passed on ${e.commit.slice(0, 12)}, a ticket behind it in the merge queue that holds this change${e.failed ? " (its own run had failed once)" : ""}`,
};

const summaryOf = (e: MergeLineEvent) => (SUMMARY[e.event] as (x: MergeLineEvent) => string)(e);

/** Events that say the line is still where it was: a retry or a repeat approval while held does not end the hold. */
export const PASSIVE = ["approved", "attempt", "takeover"];

/** The ticket's last merge_line row (or its last one that isn't passive), through the partial index on (ticket_id, at). */
async function lastEvent(db: Db, ticketId: string, skipPassive = false): Promise<{ at: Date; detail: MergeLineEvent } | null> {
  const [row] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), skipPassive ? notInArray(sql`${activity.detail}->>'event'`, PASSIVE) : undefined))
    .orderBy(desc(activity.at))
    .limit(1);
  return row ? { at: row.at, detail: row.detail as unknown as MergeLineEvent } : null;
}

/**
 * BOS-1769: true when the ticket left review (a "left" row) at or after `since`, even if it is back in review now. A landing
 * started before that belongs to a pass through the line that is over: asking "is it in review now?" misses a quick
 * out-and-back, which left BOS-1706's old landing polling for hours and refusing every retry. Through the partial index.
 */
export async function leftLineSince(db: Db, ticketId: string, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ at: activity.at })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, since), sql`${activity.detail}->>'event' = 'left'`))
    .limit(1);
  return !!row;
}

/** BOS-4262: when the ticket entered the merge queue: its first "attempt" row since it last left. */
export async function queueEnteredAt(db: Db, ticketId: string): Promise<Date | null> {
  const rows = await db
    .select({ at: activity.at, event: sql<string>`${activity.detail}->>'event'` })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, ["attempt", "left"])))
    .orderBy(activity.at);
  let entered: Date | null = null;
  for (const r of rows) entered = r.event === "left" ? null : (entered ?? r.at);
  return entered;
}

/** The rows that start a pass through the line (an approval, a merge attempt) or end it unmerged. */
const PASS_EDGES = ["approved", "attempt", "left"];

/**
 * BOS-4110: the ticket's latest "left" row when no "approved" or "attempt" row has followed it, or null otherwise. Lets the
 * orphan sweep tell whether a landing owns a merge check job even while the ticket stays in review (e.g. after cancel_merge).
 * Only those rows count: an exiting landing can still write others after "left" (its check's start or end, its landing
 * turn's end), and they start no new pass. An adopted merge (BOS-1371) writes no "attempt", but the attempt it carries on
 * did, after any earlier "left". Through the partial index on (ticket_id, at).
 */
export async function lastLineLeft(db: Db, ticketId: string): Promise<{ at: Date; to: string; by?: string } | null> {
  const [row] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, PASS_EDGES)))
    .orderBy(desc(activity.at))
    .limit(1);
  if (!row) return null;
  const e = row.detail as unknown as MergeLineEvent;
  return e.event === "left" ? { at: row.at, to: e.to, ...(e.by ? { by: e.by } : {}) } : null;
}

/**
 * BOS-4223: true when the merge attempt was stopped (cancel_merge: a "left" row with to "cancelled") at or after `since`. A
 * stopped attempt's merge check has nobody to reuse it (the ticket stays in review, but no new landing starts until a retry), so
 * the landing cancels it even though the ticket is in review, unlike a ticket that went out of review and straight back.
 */
export async function stoppedSince(db: Db, ticketId: string, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ at: activity.at })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, since), sql`${activity.detail}->>'event' = 'left'`, sql`${activity.detail}->>'to' = ${CANCELLED}`))
    .limit(1);
  return !!row;
}

/**
 * A wait for GitHub CI that no longer counts as open: the wait's own 90-minute ceiling (ci-publish.ts) ends it with a
 * `ci_wait_ended` row, so a `ci_wait_started` row older than this with no end row was lost to a crash, not still waiting.
 */
export const OPEN_CI_WAIT_MAX_MS = 120 * 60_000;

/**
 * BOS-3518: when the ticket's open wait for GitHub CI started, or null. Open means its newest `ci_wait_started` or
 * `ci_wait_ended` row is a start and is younger than OPEN_CI_WAIT_MAX_MS. Read from the stored rows, so a restart keeps it. The
 * landing writes the start row when its merge check starts and the end row when the wait ends, with nothing between, so a seat
 * whose check has passed and which waits for GitHub shows no newer row than that start.
 */
export async function openCiWaitSince(db: Db, ticketId: string, now: Date): Promise<Date | null> {
  const [row] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, ["ci_wait_started", "ci_wait_ended"])))
    .orderBy(desc(activity.at))
    .limit(1);
  if (!row || (row.detail as unknown as MergeLineEvent).event !== "ci_wait_started") return null;
  return now.getTime() - row.at.getTime() <= OPEN_CI_WAIT_MAX_MS ? row.at : null;
}

/**
 * BOS-4020: every open wait for GitHub CI of a ticket still in review, across projects: the same test as openCiWaitSince (the
 * ticket's newest `ci_wait_started` or `ci_wait_ended` row is a start, not older than OPEN_CI_WAIT_MAX_MS), read in one query
 * for the stuck-work ledger's no-landing clock. `since` is the start row's time.
 */
export async function openCiWaits(db: Db, now: Date): Promise<Array<{ ticketId: string; projectId: string; companyId: string; since: Date }>> {
  const rows = await db
    .select({ ticketId: activity.ticketId, projectId: tickets.projectId, companyId: tickets.companyId, at: activity.at, detail: activity.detail })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, new Date(now.getTime() - OPEN_CI_WAIT_MAX_MS)), eq(tickets.systemState, "review"), isNull(tickets.mergedAt), inArray(sql`${activity.detail}->>'event'`, ["ci_wait_started", "ci_wait_ended"])))
    .orderBy(desc(activity.at));
  // Rows are newest first, so a ticket's first row is its newest: keep a start row only when it is that one.
  // not state: a local of this call, built from the rows just read and dropped when it returns
  const seen = new Set<string>();
  const open: Array<{ ticketId: string; projectId: string; companyId: string; since: Date }> = [];
  for (const r of rows) {
    if (!r.ticketId || !r.projectId || seen.has(r.ticketId)) continue;
    seen.add(r.ticketId);
    if ((r.detail as unknown as MergeLineEvent).event === "ci_wait_started") open.push({ ticketId: r.ticketId, projectId: r.projectId, companyId: r.companyId, since: r.at });
  }
  return open;
}

/**
 * BOS-3950: true when the ticket's newest `check_ended` row at or after `since` says passed. After a server restart this is the
 * point where a restarted merge stops being heavy work: its check is done and what is left is the wait for GitHub CI, the push
 * and the landing turn, none of which holds a check slot. A pass from before `since` belongs to the attempt the restart ended,
 * so it does not count. Read from the stored rows, through the partial index on (ticket_id, at).
 * BOS-4010: a `ci_covered` row counts as a pass too. The ticket landed on the GitHub pass of a ticket behind it in the train, so its
 * check work is over. On 8 Dec one such merge had its own check restacked (a `check_ended` row with no verdict), landed this way,
 * and never wrote a passed row, so it kept its restart place until its landing ended.
 */
export async function checkPassedSince(db: Db, ticketId: string, since: Date): Promise<boolean> {
  const [row] = await db
    .select({ detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, since), inArray(sql`${activity.detail}->>'event'`, ["check_ended", "ci_covered"])))
    .orderBy(desc(activity.at))
    .limit(1);
  if (!row) return false;
  const e = row.detail as unknown as MergeLineEvent;
  return e.event === "ci_covered" || (e.event === "check_ended" && e.passed === true);
}

/** Merge-line rows after a pass that mean the seat is no longer simply waiting to land on that pass. */
const PASSED_WAIT_ENDED = new Set([
  "restacked",
  "check_queued",
  "check_started",
  "attempt_failed",
  "train_clash",
  "rebuilt",
  "refreshed",
  "left",
  "merged",
  "carried_across",
]);

/**
 * BOS-3991: true when the ticket's newest merge check passed and its GitHub CI passed or was not needed. Both halves are
 * verified together: a passed `ci_wait_ended` or `ci_covered` row counts only when the local merge check passed too, and a
 * `check_ended` pass only when GitHub CI did not already end failed for that check. The newest merge-line rows may be the
 * check's pass (`check_ended`, a flaky `rerun` pass), GitHub's pass after it (`ci_wait_ended` with outcome passed, or
 * `ci_covered`, as on 8 Dec when GitHub finished after the local check), or a later hold/turn row; any later failure,
 * restack or new check means the pass no longer stands. Without a stored merge check job (older rows and tests that write
 * only `check_ended`), the local pass is read from the stored row. Read from stored rows only, so a restart keeps it.
 */
async function passedCheckStands(db: Db, ticketId: string): Promise<boolean> {
  const [j] = await db
    .select({ state: checkJobs.state, startedAt: checkJobs.startedAt, endedAt: checkJobs.endedAt })
    .from(checkJobs)
    .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), isNotNull(checkJobs.endedAt)))
    .orderBy(desc(checkJobs.endedAt))
    .limit(1);
  const [local] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, ["check_ended", "rerun"])))
    .orderBy(desc(activity.at))
    .limit(1);
  const localEvent = local?.detail as unknown as MergeLineEvent | undefined;
  // A reused pass writes a fresh `check_ended` after the job's own endedAt, so the newer of the job and the row decides.
  const rowDecides = !!localEvent && (!j?.endedAt || local!.at.getTime() >= j.endedAt.getTime());
  const localPassed = rowDecides
    ? localEvent!.event === "check_ended"
      ? localEvent!.passed === true
      : localEvent!.event === "rerun" && localEvent!.passed === true
    : j?.state === "passed";
  if (!localPassed) return false;
  const passAt = rowDecides ? local!.at : j!.endedAt!;
  const since = j?.startedAt ?? j?.endedAt ?? passAt;
  // The newest GitHub CI row since the check started decides; a wait still open or ended any other way is not a pass.
  const [ci] = await db
    .select({ detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), inArray(sql`${activity.detail}->>'event'`, ["ci_wait_started", "ci_wait_ended", "ci_covered"]), gte(activity.at, since)))
    .orderBy(desc(activity.at))
    .limit(1);
  if (ci) {
    const d = ci.detail as { event?: string; outcome?: string };
    if (d.event === "ci_wait_started") return false;
    if (d.event === "ci_wait_ended" && d.outcome !== "passed") return false;
  }
  // Any row after the pass that ends it (even one followed by a hold or turn row) means the pass no longer stands.
  const [ended] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(
      and(
        eq(activity.ticketId, ticketId),
        eq(activity.kind, MERGE_LINE_KIND),
        gt(activity.at, passAt),
        or(
          inArray(sql`${activity.detail}->>'event'`, [...PASSED_WAIT_ENDED]),
          sql`(${activity.detail}->>'event' in ('check_ended', 'rerun') and coalesce(${activity.detail}->>'passed', '') <> 'true')`,
          sql`(${activity.detail}->>'event' = 'ci_wait_ended' and coalesce(${activity.detail}->>'outcome', '') <> 'passed')`,
        ),
      ),
    )
    .limit(1);
  return !ended;
}

/**
 * BOS-3674/BOS-3991: true when the ticket's own merge check has passed (including when GitHub CI ended passed after it, via
 * `ci_wait_ended` or `ci_covered`, or a later hold/turn row) and some merge check of the project is still queued or running.
 * Such a seat is waiting its turn to land behind the change ahead of it, a normal wait (5 Dec: two seats whose checks had
 * passed waited 18 minutes behind a front check that ran 80 minutes; 8 Dec: BOS-3988 waited behind BOS-3593's check after
 * its own local check and GitHub CI had both passed). It is not a seat with no check. With nothing queued or running in the
 * project the wait has no work ahead of it to explain it, so this is false and the deadline applies again. Read from stored
 * rows, so a restart keeps it.
 */
export async function passedCheckWaitingToLand(db: Db, ticketId: string, projectId: string): Promise<boolean> {
  if (!(await passedCheckStands(db, ticketId))) return false;
  const [ahead] = await db
    .select({ id: checkJobs.id })
    .from(checkJobs)
    .where(and(eq(checkJobs.projectId, projectId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))
    .limit(1);
  return !!ahead;
}

/**
 * True when any of the seats ahead of this one still has its own work running: an open GitHub CI wait, or a merge check
 * that is queued or running. A seat behind such a member waits for attribution or its turn to land, so it is not a seat
 * with no check; once every seat ahead is done the wait has nothing ahead to explain it and the deadline applies again.
 * The ahead list is stored on the seat-no-check and passed-not-landed expectation rows (the train's seat order when the
 * clock started), so a restart keeps it; each ticket's facts are read from stored rows only.
 */
export async function seatAheadStillWorking(db: Db, aheadTicketIds: string[], now: Date): Promise<boolean> {
  for (const id of aheadTicketIds) {
    if (await openCiWaitSince(db, id, now)) return true;
    const [job] = await db
      .select({ id: checkJobs.id })
      .from(checkJobs)
      .where(and(eq(checkJobs.ticketId, id), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))
      .limit(1);
    if (job) return true;
  }
  return false;
}

/** How far back lastLandingAt looks: a line quiet for longer than a day is seeded from its busy time alone. */
export const LAST_LANDING_LOOKBACK_MS = 24 * 60 * 60_000;

/**
 * BOS-3192: when this project's newest landing was (its newest "merged" merge-line row, within LAST_LANDING_LOOKBACK_MS), or
 * null. Seeds the merge train's no-landing clock after a server start. Bounded by time on the company's activity index.
 */
export async function lastLandingAt(db: Db, companyId: string, projectId: string, now = new Date()): Promise<Date | null> {
  const [row] = await db
    .select({ at: activity.at })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.companyId, companyId), gte(activity.at, new Date(now.getTime() - LAST_LANDING_LOOKBACK_MS)), eq(activity.kind, MERGE_LINE_KIND), eq(tickets.projectId, projectId), sql`${activity.detail}->>'event' = 'merged'`))
    .orderBy(desc(activity.at))
    .limit(1);
  return row?.at ?? null;
}

/**
 * BOS-4217: the reason on this ticket's newest merge-line "train" hold, or null when its newest row is not such a hold (it is
 * seated, waiting for a check, merged, gone). Read from the stored rows, so the Merge queue page and a reading agree.
 */
export async function newestSeatHold(db: Db, ticketId: string): Promise<{ reason: string; detail: string | null; at: Date } | null> {
  const [row] = await db
    .select({ detail: activity.detail, at: activity.at })
    .from(activity)
    .where(and(eq(activity.kind, MERGE_LINE_KIND), eq(activity.ticketId, ticketId)))
    .orderBy(desc(activity.at))
    .limit(1);
  const d = row?.detail as { event?: unknown; hold?: unknown; why?: unknown; whyText?: unknown } | null | undefined;
  if (!d || d.event !== "hold_started" || d.hold !== "train") return null;
  const reason = typeof d.why === "string" ? d.why : null;
  return { reason: reason ?? "other", detail: typeof d.whyText === "string" ? d.whyText : null, at: row!.at };
}

/**
 * BOS-3542: records that the CEO or the owner stopped this ticket's merge attempt. It is a "left" row (to: cancelled), which every
 * loop of a landing already reads through leftLineSince, so the attempt ends wherever it waits (a train seat, a check round, a
 * GitHub CI wait, a retry pause), from the stored row and so across a restart. lineEvent drops a "left" for a ticket that
 * isn't "in the line" by its last row (an adopted merge writes no "attempt" row), and a dropped row would stop nothing, so
 * then the row is written directly.
 */
export async function recordCancelled(db: Db, t: { id: string; companyId: string }, by: string): Promise<void> {
  const before = new Date();
  const e: MergeLineEvent = { event: "left", to: CANCELLED, by };
  await lineEvent(db, t, e, before);
  if (await leftLineSince(db, t.id, before)) return;
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: MERGE_LINE_KIND, summary: summaryOf(e), detail: e as unknown as Record<string, unknown>, at: new Date() });
}

/**
 * BOS-4171: true when the ticket's last merge-line "approved", "attempt" or "left" row is a stop by cancel_merge (a "left"
 * to cancelled) and nothing has started a merge since. Such a merge was stopped on purpose, not interrupted, so the sweep's
 * automatic retry and its "merge didn't finish" card leave it alone until someone starts a new attempt (retry_merge or the
 * owner's merge button), which writes a newer "attempt" row. A server restart writes no such row, so an interrupted merge is
 * still retried as before. An approval after the stop also ends the skip: it is a fresh decision to merge.
 */
export async function lastAttemptCancelled(db: Db, ticketId: string): Promise<boolean> {
  return (await lastLineLeft(db, ticketId))?.to === CANCELLED;
}

// BOS-4217: the seat-wait's own reason is part of the hold, so a wait that changes cause (cap → update hold → restart) is
// a new hold row, not the same one kept open.
const sameHold =(a:Extract<MergeLineEvent, { event: "hold_started" }>, b: Extract<MergeLineEvent, { event: "hold_started" }>) =>
  a.hold === b.hold &&
  a.why === b.why &&
  a.whyText === b.whyText &&
  (a.carried ?? []).map((c) => c.ticketId).sort().join(",") === (b.carried ?? []).map((c) => c.ticketId).sort().join(",");

/** True when the ticket is in review and has not changed state since `at`. A ticket reopened after its merge has, so its next merge is recorded in full. */
async function stillInReviewSince(db: Db, ticketId: string, at: Date): Promise<boolean> {
  const [row] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.systemState, "review"), lte(tickets.stateChangedAt, at)));
  return !!row;
}

/**
 * Records one moment of a ticket's pass through the merge line. Closes an open hold first when anything else
 * happens. A repeat of the hold already open is not written again, and "left" (and a hold) is only written for
 * a ticket that is in the line, so moving an unapproved ticket out of review leaves no row. Never throws.
 *
 * BOS-4612: a server stop between the "merged" row and the move out of review leaves a landed ticket in review, and the
 * restart lands it again only to finish that move. Nothing is written for that second pass (no "attempt", no second
 * "merged"), so the merge counts once.
 */
export async function lineEvent(db: Db, t: { id: string; companyId: string }, e: MergeLineEvent, at: Date = new Date()): Promise<void> {
  try {
    const before = await lastEvent(db, t.id);
    const prev = before?.detail;
    if (before && prev?.event === "merged" && (await stillInReviewSince(db, t.id, before.at))) return;
    const inLine = !!prev && prev.event !== "merged" && prev.event !== "left";
    if ((e.event === "left" || e.event === "hold_started") && !inLine) return;
    if (e.event === "merged" && prev?.event === "merged") return;
    // The hold still open, if any: the last row that isn't a retry or a repeat approval.
    const last = inLine && !PASSIVE.includes(e.event) ? await lastEvent(db, t.id, true) : null;
    const open = last?.detail.event === "hold_started" ? last.detail : null;
    if (last && open) {
      if (e.event === "hold_started" && sameHold(open, e)) return;
      // Never before the hold began: a check row stamped from a queue job's own time can be older.
      const end = at < last.at ? last.at : at;
      const ended: MergeLineEvent = { event: "hold_ended", hold: open.hold, since: last.at.toISOString(), heldMs: end.getTime() - last.at.getTime() };
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: MERGE_LINE_KIND, summary: summaryOf(ended), detail: ended, at: end });
      // One millisecond later, so "the last row" is never a tie between the two.
      at = new Date(end.getTime() + 1);
    }
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: MERGE_LINE_KIND, summary: summaryOf(e), detail: e as unknown as Record<string, unknown>, at });
  } catch {
    // A record of the line must never stop the line.
  }
}
