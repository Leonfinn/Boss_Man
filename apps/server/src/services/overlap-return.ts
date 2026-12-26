// BOS-3143: when the same-file hold (overlap-hold.ts, BOS-2968) lifts, a ticket whose branch still merges cleanly with main and
// whose head has not moved since its last passing quick check goes straight back to review, with no run for its author. It is
// held as "Being checked" like any hand-in, so check-hold's settle opens the reviews (the quick check on that code has passed;
// GitHub's CI before review, where the branch needs it, is still waited for). Anything else (a clash, a new head, no pass on
// record) returns false and the caller wakes the author once, as before. The clean try comes first: only a branch whose
// update number clashes is renumbered, so a clean one uses no GitHub push slot (BOS-4470).
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, checkJobs, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { endHoldIfSame, heldBeforeReviewBy, holdStamp, onMain, OVERLAP_HOLD_KIND, overlapHoldBlockers, sameHold, type HoldStamp } from "./overlap-hold.js";
import { openBlockers } from "./ticket-links.js";
import { moveTicket } from "./ticket-moves.js";

export const OVERLAP_RETURN_KIND = "overlap_hold_returned";
/** BOS-3327: a marker carried from the release pass to the wake that follows it, so a slow wake still names the renumber. */
export const MIGRATION_RENAMED_MARKER_KIND = "migration_renamed_for_wake";

export type MigrationRenamed = { from: string; to: string };

/**
 * BOS-3327: holds the renames a release made until the wake that follows reads them, so the wake names the renumber even
 * when the sweep that wakes the author runs later than the release (a 15-minute time window would miss it).
 */
export async function markMigrationRenamed(db: Db, ticketId: string, companyId: string, renamed: MigrationRenamed[], at: Date) {
  await record(db, { companyId, ticketId, kind: MIGRATION_RENAMED_MARKER_KIND, summary: `Renumbered for the wake that follows: ${renamed.map((r) => `${r.from} became ${r.to}`).join("; ")}.`, detail: { renamed }, at });
}

/** BOS-3327: the wake that names the renumber has read it; drop the marker so a later release isn't coloured by it. Never throws. */
export async function consumeMigrationRenamedMarker(db: Db, ticketId: string) {
  await db.delete(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MIGRATION_RENAMED_MARKER_KIND)));
}

/** BOS-4495: one row per release that did not go back to review by itself, so the next burst can be read (it was silent before). */
export const OVERLAP_DECLINED_KIND = "overlap_return_declined";

/** BOS-4495: why a lifted hold did not return the ticket to review. `clash` and `new_head` are the two that rightly wake the author. */
export const DECLINED_WHY = {
  not_eligible: "the ticket is not a held, assigned, unmerged code ticket",
  still_waiting: "it still waits on something else",
  migration_renumbered: "its update number clashed with main and was renumbered on the branch, so the head changed",
  head_unreadable: "the branch head could not be read (no diff, or the workspace is not synced)",
  no_passing_check: "it has no quick check before review on record, or the last one did not pass",
  new_head: "the branch head moved since its last passing quick check",
  clash: "the branch does not merge cleanly with main",
  no_answer: "the runner gave no answer to the clean-with-main try (timeout or offline)",
  try_failed: "the clean-with-main try failed or gave no verdict (about this ticket only)",
  no_runner: "no runner or project was found to try the merge with main",
  held_again: "it was held again behind another ticket while this release was still working, so the newer hold stands",
  move_lost: "the move to review was refused or lost (the ticket changed meanwhile)",
  error: "an error stopped the return",
} as const;
export type DeclinedWhy = keyof typeof DECLINED_WHY;

/**
 * BOS-4542 review: the "needs main merged" mark covers several reasons (a real clash, a renumber Boss Man did, a new
 * head, a try that gave no answer). Only a real clash asks the author to merge main; the rest ask for a hand-in on the
 * head they have. One source for the Board tag, wake, state note and ticket message, so they never contradict.
 */
export function needsMainMergedLabel(why: DeclinedWhy | null | undefined): string {
  if (!why || why === "clash") return "merge main";
  if (why === "migration_renumbered") return "hand in the new head";
  return "hand in again";
}

/** The name the wake note gives the mark itself, so it matches the reason (only a clash is "needs main merged"). */
export function needsMainMergedMarkLabel(why: DeclinedWhy | null | undefined): string {
  if (!why || why === "clash") return "needs main merged";
  if (why === "migration_renumbered") return "needs hand-in on the new head";
  return "needs hand-in again";
}

export function needsMainMergedStateNote(why: DeclinedWhy, reasonText: string): string {
  if (why === "clash") return `Needs main merged: the same-files hold lifted, but ${reasonText}. It stays in Review; merge main into your branch, run your checks, then move this ticket to review again.`;
  if (why === "migration_renumbered") return `Needs hand-in: the same-files hold lifted, but ${reasonText}. It stays in Review; run your checks on the new head, then move this ticket to review again.`;
  return `Needs hand-in again: the same-files hold lifted and it could not return to review by itself (${reasonText}). It stays in Review; merge main only if it clashes, run your checks, then move this ticket to review again.`;
}

export function needsMainMergedMessage(why: DeclinedWhy, reasonText: string): string {
  if (why === "clash") return `The ticket it was held behind has merged. Boss Man could not open this ticket's reviews by itself: ${reasonText}. It stays in Review; merge main into your branch, run your checks, then move this ticket to review again.`;
  if (why === "migration_renumbered") return `The ticket it was held behind has merged. Boss Man merged main into your branch and renumbered its database update: ${reasonText}. It stays in Review; run your checks on the new head, then move this ticket to review again.`;
  return `The ticket it was held behind has merged. Boss Man could not open this ticket's reviews by itself: ${reasonText}. It stays in Review; merge main only if it clashes, run your checks, then move this ticket to review again.`;
}

export function needsMainMergedNextStep(why: DeclinedWhy): string {
  if (why === "clash") return "Merge main into your branch, run your checks, then move this ticket to review again: the quick check runs on the new head and the reviews open when it passes.";
  if (why === "migration_renumbered") return "Run your checks on the new head, then move this ticket to review again: the quick check runs on it and the reviews open when it passes.";
  return "Merge main only if it clashes; if it doesn't, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review again: the quick check runs on the new head and the reviews open when it passes.";
}

/**
 * BOS-4495: the answer to the clean-with-main try. A plain boolean still works (true is clean, false is a clash).
 * `renumber` (BOS-4470): it merges, but only once its database update takes a new number.
 */
export type CleanVerdict = { clean: true; renumber?: true } | { clean: false; why: "clash" | "no_answer" | "try_failed" | "no_runner"; detail?: string };

export type OneAtATimeOptions<T> = {
  /**
   * BOS-4495: a result that means the runner itself gave no answer (a timeout, or offline/disconnected), not an error reply
   * or a verdict about one ticket (a lost workspace, main moved, already merged). Only a silent runner trips the queue.
   */
  noAnswer?: (result: T) => boolean;
  /** BOS-4495: what a try queued behind a no-answer try returns at once, instead of waiting out its own full timeout. */
  whenTripped?: () => T;
};

/**
 * BOS-4495: once a try gets no answer, the queue turns the rest of the batch away as no_answer without asking the runner.
 * The trip must outlast an empty queue: tickets released one after another are the same batch of trouble. It clears when a
 * try gets a real answer, when the runner reconnects (clearTrip), or after this much idle time, when the next try probes a
 * possibly recovered runner again. One wait per batch, and a recovered runner is reused.
 */
export const TRIP_IDLE_CLEAR_MS = 10 * 60_000;

/**
 * BOS-4495: runs the clean-with-main and migration-adopt tries one after another. Two merges a minute apart lifted about
 * 20 holds, and 20 `workspace.merge` prepare requests at once on one runner ran out their 10-minute wait together, which
 * read as "does not merge cleanly" and woke every author. One at a time, each try has the runner to itself for its own
 * full wait. A try that throws never stops the ones behind it.
 *
 * BOS-4495 review (infra/security): a connected runner that never answers must not make every queued try wait its full wait
 * in turn, and the trip must not be forgotten when the queue empties between tickets. Only a real timeout or an
 * offline/disconnected runner trips it; one ticket's error reply does not. See TRIP_IDLE_CLEAR_MS for when it clears.
 */
export function oneAtATime(opts: { clearAfterMs?: number } = {}) {
  // lost on restart, harmless because a restart drops every pending try and the next release asks again
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let tripped = false;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelClear = () => {
    if (clearTimer) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  };
  const clearTrip = () => {
    tripped = false;
    cancelClear();
  };
  const scheduleClear = () => {
    if (clearTimer || !tripped || pending > 0) return;
    clearTimer = setTimeout(() => {
      clearTimer = null;
      // only once nothing is queued: a queue still draining stays tripped for the tries behind it
      if (pending === 0) tripped = false;
      else scheduleClear();
    }, opts.clearAfterMs ?? TRIP_IDLE_CLEAR_MS);
    clearTimer.unref?.();
  };
  const trip = () => {
    tripped = true;
    cancelClear();
    scheduleClear();
  };
  const queue = <T>(work: () => Promise<T>, o?: OneAtATimeOptions<T>): Promise<T> => {
    pending++;
    const counted = async () => {
      try {
        if (tripped && o?.whenTripped) return o.whenTripped();
        const result = await work();
        if (o?.noAnswer?.(result)) trip();
        else if (tripped) clearTrip(); // the runner answered, so it is no longer silent
        return result;
      } finally {
        pending--;
        if (pending === 0 && tripped) scheduleClear();
      }
    };
    const run = tail.then(counted, counted);
    tail = run.catch(() => undefined);
    return run;
  };
  return Object.assign(queue, { pending: () => pending, tripped: () => tripped, clearTrip, canDrop: () => pending === 0 && !tripped });
}

/**
 * BOS-4495: what the runner's "prepare" answer says about merging with main. Only an answer that names a problem in the
 * branch itself (a clash, a journal problem, uncommitted files) is a clash. No reply at all is "no_answer" (a silent
 * runner); any other reply, or an error reply, is "try_failed": it is about this ticket, not the runner, so it never trips
 * the batch.
 */
export function cleanVerdictOf(r: { status: string; renamed?: unknown } | null): CleanVerdict {
  if (!r) return { clean: false, why: "no_answer", detail: "no reply within the wait" };
  // BOS-4470: "prepared" with renames is a branch whose only clash is a database-update number (the runner renumbered it in the try).
  if (r.status === "prepared") return Array.isArray(r.renamed) && r.renamed.length ? { clean: true, renumber: true } : { clean: true };
  if (r.status === "conflicts" || r.status === "migration_journal" || r.status === "uncommitted") return { clean: false, why: "clash", detail: r.status };
  return { clean: false, why: "try_failed", detail: r.status };
}

export type OverlapReturnDeps = {
  /** The head of the ticket's branch now (null when it can't be read). */
  head: (ticketId: string) => Promise<string | null>;
  /** Whether the branch merges cleanly with main as it is now (a read-only try); not clean when unsure, with the reason (BOS-4495). */
  cleanWithMain: (ticketId: string) => Promise<boolean | CleanVerdict>;
  /**
   * BOS-3327: when the branch's only clash with main is a database-update number, renumber it on the branch itself (the
   * gate's own step) and return what moved; none/refused/absent when there is nothing to do or it can't be done safely.
   * Asked only when cleanWithMain answered `renumber` (BOS-4470): it takes a GitHub push slot.
   */
  adoptMigrations?: (ticketId: string) => Promise<MigrationRenamed[] | null>;
  /** check-hold's settle: opens the reviews of a held ticket whose quick check passed. */
  settle: (ticketId: string) => Promise<unknown>;
  now?: () => Date;
};

/**
 * BOS-3363: the state note the return writes. The hold wrote "Held before review: waits for X to merge" (overlap-hold.ts)
 * and the return used to leave it, so on 2 Dec a reviewer was woken on two tickets whose note still said they were held.
 * BOS-4470, BOS-4573: `why` is liftedBecause's answer, so it says "has merged" only when that is true.
 */
export const returnedNote = (head: string, at: Date, why: string = BLOCKER_MERGED) => ({
  stateNote: `Back in review by itself: ${why}, and this branch (${head.slice(0, 8)}) is unchanged since its passing quick check and merges cleanly with main.`,
  stateNoteAt: at,
  stateNoteStaleAt: null,
});

/**
 * BOS-4542: what a release attempt decided. `declined` carries the BOS-4495 reason so the caller can stay in Review with
 * that reason in its state note and wake (or, for `still_waiting`/`not_eligible`, do nothing).
 */
export type ReturnHeldOutcome = { returned: true } | { returned: false; why: DeclinedWhy | null; detail?: Record<string, unknown> };

const BLOCKER_MERGED = "the ticket it was held behind has merged";
/** The activity row the go-live re-test (overlap-retest.ts) writes when it lifts a hold; its detail.why is the reason in words. */
export const RETEST_RELEASED_KIND = "overlap_retest_released";

/**
 * BOS-4470: why the hold lifted, for the notes. A merge was the only reason once; now a trial merge can lift a hold while the
 * other ticket is still in the merge queue, or that ticket can leave the queue. Read from the activity rows, so a release a
 * later sweep or a restarted server finishes still says the right thing. BOS-4573: "has merged" needs every ticket of the
 * newest hold to be on main now; one closed without a merge, or reopened since its merge, doesn't count.
 */
async function liftedBecause(db: Db, ticketId: string): Promise<string> {
  const rows = await db
    .select({ kind: activity.kind, at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), inArray(activity.kind, [OVERLAP_HOLD_KIND, RETEST_RELEASED_KIND])))
    .orderBy(desc(activity.at));
  type Detail = { why?: unknown; yieldTo?: unknown; blockerIds?: unknown } | null;
  const retest = rows.find((r) => r.kind === RETEST_RELEASED_KIND);
  const hold = rows.find((r) => r.kind === OVERLAP_HOLD_KIND && !(r.detail as Detail)?.yieldTo);
  const why = (retest?.detail as Detail)?.why;
  if (retest && typeof why === "string" && (!hold || retest.at.getTime() >= hold.at.getTime())) return why;
  const raw = (hold?.detail as Detail)?.blockerIds;
  const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  const merged = await onMain(db, ids);
  return ids.length && ids.every((id) => merged.has(id)) ? BLOCKER_MERGED : "it no longer waits on the ticket it was held behind";
}

/**
 * True when the ticket went back to review by itself and its author needs no wake. Never throws. `under` is the hold the
 * release began with (BOS-4573); left out, it is the one the ticket is under now. Only that hold is ever ended.
 */
export async function returnHeldToReview(db: Db, ticketId: string, d: OverlapReturnDeps, under?: HoldStamp): Promise<boolean> {
  return (await returnHeldToReviewOutcome(db, ticketId, d, under)).returned;
}

/** BOS-4542: the release attempt with its BOS-4495 reason, so a decline can stay in Review and say why. Never throws. */
export async function returnHeldToReviewOutcome(db: Db, ticketId: string, d: OverlapReturnDeps, under?: HoldStamp): Promise<ReturnHeldOutcome> {
  let companyId: string | null = null;
  /** BOS-4495: say why this release is not going back to review by itself. A failed write never changes the answer. */
  const declined = async (why: DeclinedWhy, detail: Record<string, unknown> = {}): Promise<ReturnHeldOutcome> => {
    if (companyId) await record(db, { companyId, ticketId, kind: OVERLAP_DECLINED_KIND, summary: `Not put back in review by itself: ${DECLINED_WHY[why]}.`, detail: { why, ...detail }, at: d.now?.() }).catch(() => undefined);
    return { returned: false, why, detail };
  };
  /** The hold this release began under is gone: another release returned the ticket (success), or a newer hold stands. */
  const lost = async (detail: Record<string, unknown> = {}): Promise<ReturnHeldOutcome> => {
    const [cur] = await db.select({ systemState: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt, needsMainMergedAt: tickets.needsMainMergedAt }).from(tickets).where(eq(tickets.id, ticketId));
    // BOS-4542 review: another release that marked it needs-main-merged already owns the outcome (and its wake).
    if (cur?.systemState === "review") return cur.reviewHeldAt || cur.needsMainMergedAt ? declined("held_again", detail) : { returned: true };
    return declined("move_lost", detail);
  };
  try {
    const began = await holdStamp(db, ticketId);
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t) return { returned: false, why: null };
    companyId = t.companyId;
    if (under && !sameHold(began, under)) return await lost();
    // Only a ticket the same-file hold actually touched says anything here: ordinary waits-on releases call this too, and
    // must stay silent (no "no same-file hold" row on every unblock).
    const holdRows = await overlapHoldBlockers(db, ticketId);
    if (!t.reviewHeldAt && !holdRows.size) return { returned: false, why: null };
    // BOS-3884: a ticket held now waits in Review with the "held before review" mark; one held by an older server is in Blocked.
    const holdAt = t.reviewHeldAt;
    const heldInReview = t.systemState === "review" && !!holdAt;
    if ((!heldInReview && t.systemState !== "blocked" && t.systemState !== "ready" && t.systemState !== "backlog") || !t.assigneeAgentId || t.noCode || t.mergedAt) return declined("not_eligible", { state: t.systemState });
    // Still waiting on something: not released, so not ours to return. In Review only the same-files hold counts: a card or a
    // plain waits-on link there holds the merge ("Passed, held"), not the reviews.
    if (heldInReview ? (await heldBeforeReviewBy(db, ticketId)).length : (await openBlockers(db, ticketId)).length) return declined("still_waiting");
    const tryClean = async (): Promise<CleanVerdict> => {
      const clean = await d.cleanWithMain(ticketId);
      return typeof clean === "boolean" ? (clean ? { clean: true } : { clean: false, why: "clash" }) : clean;
    };
    let verdict = await tryClean();
    // BOS-4573: the try can take minutes. Held afresh meanwhile, the ticket is the newer hold's: a late release must not
    // renumber its branch or post on it. The final write below checks once more, under the row lock.
    if (heldInReview && !sameHold(await holdStamp(db, ticketId), began)) return await lost();
    // BOS-3327: if main took this branch's update number, renumber it on the branch now, so the author doesn't hand-edit the
    // journal. The head changes with the renumber, so the quick check no longer covers it: the author is woken (below the
    // early return), with the wake's note saying what moved. BOS-4470: only when the clean try says a number has to move: the
    // renumber takes one of the repo's 4 GitHub push slots a minute, so a burst of clean releases used to queue for them.
    const adopt = verdict.clean && verdict.renumber ? d.adoptMigrations : undefined;
    const renamed = adopt ? await adopt(ticketId).catch(() => null) : null;
    // Nothing was renumbered after all (refused, or the runner went quiet): ask again rather than trust the first answer.
    if (adopt && !renamed?.length) verdict = await tryClean();
    if (renamed?.length) {
      const at = d.now?.() ?? new Date();
      await record(db, { companyId: t.companyId, ticketId, kind: "migration_renamed", summary: `Migration ${renamed.map((r) => `${r.from} became ${r.to}`).join("; ")}; the SQL is unchanged, renumbered on the branch with main's numbers because another ticket took the number first.`, detail: { renamed }, at });
      await markMigrationRenamed(db, ticketId, t.companyId, renamed, at);
      await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text: `Boss Man merged main into your branch and renumbered your database update (${renamed.map((r) => `${r.from} to ${r.to}`).join(", ")}): another ticket had taken its number. The SQL is unchanged. Run your checks, then move this ticket to review.` });
      return declined("migration_renumbered", { renamed });
    }
    const head = await d.head(ticketId);
    if (!head) return declined("head_unreadable");
    const [last] = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt)).limit(1);
    if (!last || last.state !== "passed") return declined("no_passing_check", { head: head.slice(0, 8), lastCheck: last?.state ?? "none" });
    if (last.commit !== head) return declined("new_head", { head: head.slice(0, 8), checkedHead: last.commit?.slice(0, 8) ?? null });
    if (!verdict.clean) return declined(verdict.why, { head: head.slice(0, 8), ...(verdict.detail ? { detail: verdict.detail.slice(0, 200) } : {}) });
    // BOS-4542: a release begun for an earlier hold must not clear a newer one that was put on while the runner was
    // asked. Re-read the open same-files hold before writing; a ticket re-held now stays held.
    if (heldInReview && (await heldBeforeReviewBy(db, ticketId)).length) return declined("still_waiting");
    const at = d.now?.() ?? new Date();
    const why = await liftedBecause(db, ticketId);
    const moved = heldInReview
      ? // Already in Review: the mark becomes "Being checked" (its check passed, so check-hold's settle opens the reviews). Only the
        // hold this release began under is ended, so two passes never return it twice and a newer hold stands (BOS-4573).
        !!began && !!(await endHoldIfSame(db, ticketId, began, async (tx) => tx.update(tickets).set({ reviewHeldAt: null, checkHoldAt: at, ...returnedNote(head, at, why), lastActivityAt: at }).where(eq(tickets.id, ticketId)).returning({ id: tickets.id })))
      : await moveTicket(db, ticketId, "review", { from: ["blocked", "ready", "backlog"], expectedVersion: t.version, internal: true, overLimit: true, reviewRound: "keep", note: "Boss Man: the same-file hold lifted and the branch is unchanged and merges cleanly", fields: { checkHoldAt: at, ...returnedNote(head, at, why) }, now: at }).then((r) => r.changed, () => false);
    // A second release that ran alongside this one may already have returned it: that is success, not a lost move.
    if (!moved) return await lost({ head: head.slice(0, 8) });
    await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text: `${why[0]!.toUpperCase()}${why.slice(1)}. Your branch is unchanged since its passing quick check (${head.slice(0, 8)}) and merges cleanly with main, so Boss Man ${heldInReview ? "is opening its reviews" : "put it back in review"} itself. You need to do nothing.` });
    await record(db, { companyId: t.companyId, ticketId, kind: OVERLAP_RETURN_KIND, summary: `Back in review by itself: the same-file hold lifted, head ${head.slice(0, 8)} unchanged since its passing quick check.`, at });
    await Promise.resolve(d.settle(ticketId)).catch(() => undefined);
    return { returned: true };
  } catch (err) {
    return declined("error", { message: String((err as Error)?.message ?? err).slice(0, 200) });
  }
}
