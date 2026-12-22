// BOS-3143: when the same-file hold (overlap-hold.ts, BOS-2968) lifts, a ticket whose branch still merges cleanly with main and
// whose head has not moved since its last passing quick check goes straight back to review, with no run for its author. It is
// held as "Being checked" like any hand-in, so check-hold's settle opens the reviews (the quick check on that code has passed;
// GitHub's CI before review, where the branch needs it, is still waited for). Anything else (a clash, a new head, no pass on
// record) returns false and the caller wakes the author once, as before.
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, checkJobs, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { openChangeRequestsNote, openChangeRequestsOnHead } from "./review-change-requests.js";
import { heldBeforeReviewBy, overlapHoldBlockers } from "./overlap-hold.js";
import { openBlockers } from "./ticket-links.js";
import { moveTicket } from "./ticket-moves.js";

export const OVERLAP_RETURN_KIND = "overlap_hold_returned";
/** BOS-4580: why a hold release left the ticket where it was instead of reopening its reviews by itself. */
export const OVERLAP_RETURN_DECLINED_KIND = "overlap_hold_return_declined";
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

export type OverlapReturnDeps = {
  /** The head of the ticket's branch now (null when it can't be read). */
  head: (ticketId: string) => Promise<string | null>;
  /** Whether the branch merges cleanly with main as it is now (a read-only try); false when unsure. */
  cleanWithMain: (ticketId: string) => Promise<boolean>;
  /**
   * BOS-3327: when the branch's only clash with main is a database-update number, renumber it on the branch itself (the
   * gate's own step) and return what moved; none/refused/absent when there is nothing to do or it can't be done safely.
   */
  adoptMigrations?: (ticketId: string) => Promise<MigrationRenamed[] | null>;
  /** check-hold's settle: opens the reviews of a held ticket whose quick check passed. */
  settle: (ticketId: string) => Promise<unknown>;
  now?: () => Date;
};

/**
 * BOS-3363: the state note the return writes. The hold wrote "Held before review: waits for X to merge" (overlap-hold.ts)
 * and the return used to leave it, so on 2 Dec a reviewer was woken on two tickets whose note still said they were held.
 */
export const returnedNote = (head: string, at: Date) => ({
  stateNote: `Back in review by itself: the ticket it was held behind has merged, and this branch (${head.slice(0, 8)}) is unchanged since its passing quick check and merges cleanly with main.`,
  stateNoteAt: at,
  stateNoteStaleAt: null,
});

/** True when the ticket went back to review by itself and its author needs no wake. Never throws. */
export async function returnHeldToReview(db: Db, ticketId: string, d: OverlapReturnDeps): Promise<boolean> {
  try {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    // BOS-3884: a ticket held now waits in Review with the "held before review" mark; one held by an older server is in Blocked.
    const heldInReview = t?.systemState === "review" && !!t.reviewHeldAt;
    if (!t || (!heldInReview && t.systemState !== "blocked" && t.systemState !== "ready" && t.systemState !== "backlog") || !t.assigneeAgentId || t.noCode || t.mergedAt) return false;
    // Still waiting on something: not released, so not ours to return. In Review only the same-files hold counts: a card or a
    // plain waits-on link there holds the merge ("Passed, held"), not the reviews.
    if (heldInReview ? (await heldBeforeReviewBy(db, ticketId)).length : (await openBlockers(db, ticketId)).length) return false;
    // Only a ticket the overlap hold sent out of review: its rows name the blockers.
    if (!(await overlapHoldBlockers(db, ticketId)).size) return false;
    // BOS-3327: if main took this branch's update number, renumber it on the branch now, so the author doesn't hand-edit the
    // journal. The head changes with the renumber, so the quick check no longer covers it: the author is woken (below the
    // early return), with the wake's note saying what moved. A clash beyond update numbers, or no clash, falls through.
    const renamed = d.adoptMigrations ? await d.adoptMigrations(ticketId).catch(() => null) : null;
    if (renamed?.length) {
      const at = d.now?.() ?? new Date();
      await record(db, { companyId: t.companyId, ticketId, kind: "migration_renamed", summary: `Migration ${renamed.map((r) => `${r.from} became ${r.to}`).join("; ")}; the SQL is unchanged, renumbered on the branch with main's numbers because another ticket took the number first.`, detail: { renamed }, at });
      await markMigrationRenamed(db, ticketId, t.companyId, renamed, at);
      await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text: `Boss Man merged main into your branch and renumbered your database update (${renamed.map((r) => `${r.from} to ${r.to}`).join(", ")}): another ticket had taken its number. The SQL is unchanged. Run your checks, then move this ticket to review.` });
      return false;
    }
    const head = await d.head(ticketId);
    if (!head) return false;
    // BOS-4580: a reviewer's request for changes on this same head is still unanswered, so do not reopen the reviews
    // over it: the author has to answer the request (with a new head or in words) first.
    const openChanges = await openChangeRequestsOnHead(db, ticketId, head);
    if (openChanges.length) {
      const at = d.now?.() ?? new Date();
      await record(db, {
        companyId: t.companyId,
        ticketId,
        kind: OVERLAP_RETURN_DECLINED_KIND,
        summary: `Not returned to review by itself: a reviewer asked for changes on head ${head.slice(0, 8)} and the request is unanswered. ${openChangeRequestsNote(openChanges)}`,
        detail: { reason: "changes_requested", head, requestIds: openChanges.map((r) => r.id) },
        at,
      });
      return false;
    }
    const [last] = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt)).limit(1);
    if (!last || last.state !== "passed" || last.commit !== head) return false;
    if (!(await d.cleanWithMain(ticketId))) return false;
    const at = d.now?.() ?? new Date();
    const moved = heldInReview
      ? // Already in Review: the mark becomes "Being checked" (its check passed, so check-hold's settle opens the reviews), guarded
        // on the mark so two passes never return it twice.
        (await db.update(tickets).set({ reviewHeldAt: null, checkHoldAt: at, ...returnedNote(head, at), lastActivityAt: at }).where(and(eq(tickets.id, ticketId), eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt))).returning({ id: tickets.id })).length > 0
      : await moveTicket(db, ticketId, "review", { from: ["blocked", "ready", "backlog"], expectedVersion: t.version, internal: true, overLimit: true, reviewRound: "keep", note: "Boss Man: the same-file hold lifted and the branch is unchanged and merges cleanly", fields: { checkHoldAt: at, ...returnedNote(head, at) }, now: at }).then((r) => r.changed, () => false);
    if (!moved) return false;
    await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text: `The ticket it was held behind has merged. Your branch is unchanged since its passing quick check (${head.slice(0, 8)}) and merges cleanly with main, so Boss Man ${heldInReview ? "is opening its reviews" : "put it back in review"} itself. You need to do nothing.` });
    await record(db, { companyId: t.companyId, ticketId, kind: OVERLAP_RETURN_KIND, summary: `Back in review by itself: the same-file hold lifted, head ${head.slice(0, 8)} unchanged since its passing quick check.`, at });
    await Promise.resolve(d.settle(ticketId)).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
