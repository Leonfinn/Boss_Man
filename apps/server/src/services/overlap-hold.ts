// Overlap hold (BOS-2968). The BOS-2179 overlap note only advises, so on 28 Nov eight tickets that changed the deployer
// script were reviewed side by side, and each merge made the others merge main after approval, which reset their
// reviews and the owner's sign-off. This holds the later ticket instead, at the one place review rounds open
// (scheduler.onTicketReview: the move to review, the board move, and the "Being checked" pass all end there):
//
//  - B is about to open its reviews and its branch shares a counted file with A, and A is in the merge line (approved,
//    held for the owner's sign-off, or merging): B gets a waits-on link to A until merged and stays in Review marked
//    "held before review" (tickets.reviewHeldAt, BOS-3884: finished work never counts as Blocked), with one note naming
//    the files. Its reviews don't open.
//  - When A merges, the release (onTicketMerged → releaseIfUnblocked → releaseHeldReview) opens B's reviews when its branch
//    is unchanged, passed and clean (overlap-return.ts); otherwise it moves B to Ready and wakes its assignee once; the
//    wake's note (unblockedNote) says A is on main, merge main only if it clashes (an unneeded merge is a new head and
//    costs a new quick check), then move to review. A branch that is unchanged and merges cleanly goes back to review by
//    itself.
//  - A only in progress, or in review and not approved: nothing held, the BOS-2179 note stays advisory.
//  - B urgent (urgent flag or fixesLive) and A not: B is never held. A waits on B instead (it waits in review as
//    "Passed, held" with its approvals kept, BOS-1509). BOS-4657: unless A's merge check is already running or passed
//    and B is not itself ready to merge (readyToMerge: approved in the merge queue, signed off, nothing holding it): then
//    A lands first, no link, and B gets one note saying so. When B's own merge starts, that is looked at again
//    (takeTurnWhenReady): an A whose check hasn't passed by then waits for B after all, and its running check stops.
//  - B already waits on A through a link the hold didn't make (the author's or the CEO's): nothing held; that link orders
//    the merges and B waits in review as "Passed, held" (BOS-4384).
//  - A leaves the line without merging (sent back) or is itself blocked (BOS-4383: an open waits-on link, a
//    merge-stopping card, a merge stopped for an outside cause): the sweep removes the hold's own link and releases B
//    (releaseLeftOverlapHolds), saying why. BOS-3889: except a priority A (urgent, fixesLive or owner-signed-off) sent
//    back only for a clash with main: it keeps its place for up to 4 hours (remerge-pending.ts), holding B tickets that
//    move to review and keeping these links.
//  - BOS-3663: either way B gets one line, "No longer held before review" only when nothing else holds it; otherwise
//    "Still held" naming what does (another same-files hold, a waits-on link, a card, a date).
//  - BOS-4383: every link records its origin ("overlap_hold", "remerge_hold" or "manual"). A hold cleanup removes only
//    the links the hold made; a hand-made link, or an older one that no hold record can claim, is kept. Links written
//    before the column (null) are attributed from their hold record by the repeatable sweep step
//    (attributeLegacyHoldLinks), so an older server's links during a blue/green swap are stamped before any release
//    reads or removes them.
//
// Which links this made is read from the database, never memory: each hold writes an activity row (kind
// "overlap_hold", detail { blockerIds, files }) and the link's origin column. Nothing here changes assignment or how
// approvals reset on a new head.
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, checkJobs, companies, decisions, reviewHoldWaits, runners, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { namedFiles, sharedWithOpenTickets, type BranchOverlap } from "./branch-overlaps.js";
import { CI_PAUSED } from "./ci-publish.js";
import { STANDING_GATE_FAULT } from "./gate-fault-hold.js";
import { closeWaits } from "./event-waits.js";
import { inMergeLine } from "./merge-line-conflicts.js";
import { holdsSameFilesPlace, remergePendingNow } from "./remerge-pending.js";
import { mergeHolds, openHold, ticketInForce, waitsOnFix } from "./review-holds.js";
import { derivedSignoff } from "./signoff.js";
import { addTicketDependency, LINK_ORIGIN_OVERLAP_HOLD, linkFinished, openBlockers, openCardIds, remergingBlockers, ticketBlockerFinished } from "./ticket-links.js";
import { isPlanApprovalError, moveTicket, notePlanMoveRefused, planMoveRefusedIds, type PlanMoveWake } from "./ticket-moves.js";
import { hasUnansweredChangeRequests, openChangeRequestsOnHead } from "./review-change-requests.js";
import { clearClashesOf, openClashFile, recordClashes } from "./branch-clashes.js";
import { realClashes, type TrialAnswer, type TrialRunners } from "./trial-clash.js";

export const OVERLAP_HOLD_KIND = "overlap_hold";
/** How long the hold waits for the runner to say which files the branch changes before it uses what is recorded. */
export const RECORD_FILES_WAIT_MS = 15_000;

type Named = { ref: string | null; title: string };
const nameOf = (t: Named) => (t.ref ? `${t.ref} "${t.title}"` : `"${t.title}"`);
const list = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * The note on a held ticket (BOS-4470): it names one ticket and one file, the first real clash in merge-queue order. The
 * activity row keeps every ticket and file.
 */
export function overlapHoldNote(ahead: Array<Named & { pending?: boolean; files: string[] }>, files: string[]): string {
  const first = ahead[0]!;
  const file = first.files[0] ?? files[0] ?? "";
  // BOS-3889: a priority ticket sent back only to fix a clash with main keeps its place; say so instead of "approved".
  const where = first.pending ? "is ahead in the merge queue (it was sent back only to fix a clash with main and keeps its place)" : "is approved and ahead in the merge queue";
  const others = ahead.length - 1;
  const more = files.length - 1;
  const also = others || more ? ` (${[others ? `${others} other ticket${others === 1 ? "" : "s"}` : "", more ? `${more} other file${more === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")} too)` : "";
  return `Held before review: this branch's changes clash with ${nameOf(first)} in ${file}${also}. A trial merge found the clash, and ${first.ref ?? "that ticket"} ${where}. Reviewing now would be undone when it lands, so this ticket waits on it (until merged) and its reviews don't open yet. You'll be woken once it is on main: merge main only if it still clashes (an unneeded merge is a new head and costs a new quick check), settle the clash, then move this ticket to review. A branch that is unchanged and merges cleanly goes back to review by itself.`;
}

export function overlapYieldNote(urgent: Named, files: string[]): string {
  return `Waits for urgent ${nameOf(urgent)} to land first: a trial merge found its changes clash with this branch's (${namedFiles(files)}), and an urgent ticket is never held behind one that isn't. Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.`;
}

/**
 * BOS-4470: the runner gave no trial answer (none connected, an older one with neither trial feature, a timeout), so
 * nothing is held and the reviews open. One activity row says so, at most once an hour per ticket.
 */
export const OVERLAP_TRIAL_UNAVAILABLE_KIND = "overlap_trial_unavailable";
async function trialUnavailable(db: Db, t: { id: string; companyId: string }, ahead: string[], at: Date) {
  try {
    const [recent] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, t.id), eq(activity.kind, OVERLAP_TRIAL_UNAVAILABLE_KIND), sql`${activity.at} > ${new Date(at.getTime() - 3_600_000).toISOString()}::timestamptz`))
      .limit(1);
    if (recent) return;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: OVERLAP_TRIAL_UNAVAILABLE_KIND, summary: "No new hold: the runner couldn't try the merge with the approved work ahead; the merge queue still refuses a real clash at merge", detail: { aheadIds: ahead }, at });
  } catch {
    /* a log only */
  }
}

/**
 * What the "unblocked" wake adds when the blockers that merged were an overlap hold's (empty otherwise).
 * BOS-3327: when the branch's update was already renumbered (main merged in and the number moved by Boss Man), the
 * line says so in one plain line instead of telling the author to merge main by hand.
 */
export function overlapReleasedLine(merged: Named[], renamed: Array<{ from: string; to: string }> = []): string {
  const one = merged.length === 1;
  if (renamed.length) {
    const moved = renamed.map((r) => `${r.from.slice(0, 4)} to ${r.to.slice(0, 4)}`).join(", ");
    return `- ${list(merged.map((m) => m.ref ?? `"${m.title}"`))} ${one ? "is" : "are"} on main. Boss Man merged main into your branch and renumbered your database update (${moved}); the SQL is unchanged. Run your checks, then move this ticket to review.`;
  }
  return `- ${list(merged.map((m) => m.ref ?? `"${m.title}"`))} ${one ? "is" : "are"} on main. Merge main only if it clashes; if it doesn't, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.`;
}

/** The state note a held ticket carries (BOS-3884: the ticket is in Review, so the note says why no review is open). */
export const heldStateNote = (behind: string, file?: string) =>
  file ? `Held: clashes with ${behind} in ${file}. It stays in Review; its reviews open after ${behind} merges.` : `Held before review: waits for ${behind} to merge (same files). It stays in Review; its reviews open after that.`;

const isUrgent = (t: { urgent: boolean | null; fixesLive: string | null }) => !!t.urgent || !!t.fixesLive?.trim();

/** Blocker IDs from clash-remerge yield links (remerge-pending.ts, BOS-3889): bounded to 4h, not an indefinite block. */
async function remergeYieldBlockers(db: Db, ticketId: string): Promise<Set<string>> {
  const rows = await db
    .select({ detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND), sql`${activity.detail}->>'remerge' = 'true'`));
  const ids: string[] = [];
  for (const r of rows) {
    const d = r.detail as { blockerIds?: unknown } | null;
    if (Array.isArray(d?.blockerIds)) for (const id of d.blockerIds) if (typeof id === "string") ids.push(id);
  }
  return new Set(ids);
}

/**
 * BOS-4383: a wait on an open "fixes the merge check" ticket F that comes only from the project gate (the ticket ahead
 * has no waits-on link to it) is not a block when the held ticket B would wait on F too: B could not move either, and
 * releasing B would open its reviews ahead of the same gate. B being the fix itself, or a fix for a GitHub-only red B
 * doesn't touch, does not count: then B is released. A's own waits-on links still count.
 */
async function gateOnlyFixWaitSharedByHeld(db: Db, aheadTicketId: string, waitId: string, heldTicketId: string): Promise<boolean> {
  if (waitId === heldTicketId || waitId === aheadTicketId) return false;
  const [fix] = await db.select({ id: tickets.id, fixesMergeCheck: tickets.fixesMergeCheck, projectId: tickets.projectId, systemState: tickets.systemState }).from(tickets).where(eq(tickets.id, waitId));
  if (!fix?.fixesMergeCheck || fix.systemState === "done") return false;
  const [own] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, aheadTicketId), eq(ticketDependencies.blockerTicketId, waitId))).limit(1);
  if (own) return false;
  const [held] = await db.select({ id: tickets.id, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, heldTicketId));
  if (!held || held.fixesMergeCheck || held.id === fix.id || held.projectId !== fix.projectId) return false;
  return waitsOnFix(db, { id: held.id, projectId: held.projectId }, fix.id);
}

/**
 * BOS-4383: why a ticket ahead in the merge queue (or re-merge pending) is itself blocked and cannot move right now,
 * or null when it is free to move. Uses the canonical merge-holds answer (mergeHolds), so ignored here on purpose: normal
 * owner sign-off (risk_review), the ticket's own running quick/pre-review check, and a harmless open question card that
 * does not hold its merge. An active 4-hour clash-remerge yield to an unblocked priority ticket is not a block either.
 * `heldTicketId` is the ticket waiting behind it (B), when there is one: an open merge-check fix that B would wait on
 * too does not make A "blocked" for B's hold.
 */
export async function aheadBlockedReason(db: Db, ticketId: string, now: Date = new Date(), seen: Set<string> = new Set(), heldTicketId?: string): Promise<string | null> {
  if (seen.has(ticketId)) return null;
  seen.add(ticketId);
  const [t] = await db
    .select({
      id: tickets.id,
      companyId: tickets.companyId,
      projectId: tickets.projectId,
      fixesMergeCheck: tickets.fixesMergeCheck,
      blockedUntil: tickets.blockedUntil,
    })
    .from(tickets)
    .where(eq(tickets.id, ticketId));
  if (!t) return null;

  const remergeYields = await remergeYieldBlockers(db, ticketId);
  const activeRemergeYield = async (blockerId: string) =>
    remergeYields.has(blockerId) && (await remergePendingNow(db, blockerId, now)) && !(await aheadBlockedReason(db, blockerId, now, seen, heldTicketId));
  const skipGateWait = async (waitId: string) => !!heldTicketId && (await gateOnlyFixWaitSharedByHeld(db, ticketId, waitId, heldTicketId));

  // A request to another company is a real wait, but not a merge hold in mergeHolds.
  if ((await openBlockers(db, ticketId)).some((b) => b.kind === "engagement")) return "waits on a request to another company";

  for (const h of await mergeHolds(db, ticketId)) {
    // Normal owner sign-off and the ticket's own check do not stop it moving; they are not another blocker.
    if (h.kind === "signoff" || h.kind === "check") continue;
    if (h.kind === "card") return "has an open card that holds its merge";
    if (h.kind === "release_window") return "its merge is held for a release window";
    if (h.kind === "waits") {
      for (const id of h.ids) {
        if (await activeRemergeYield(id)) continue;
        if (await skipGateWait(id)) continue;
        return "has an open waits-on link";
      }
      continue;
    }
    if (h.kind === "hold") {
      const hold = await openHold(db, ticketId);
      if (!hold) continue;
      if (hold.reviewerAgentId || hold.reviewRequestId) return "its merge is held by a reviewer";
      // BOS-4383 review: a company-wide GitHub CI pause holds every merge, so it does not make one ticket ahead "blocked"
      // while another can move: releasing same-files holds on it would open reviews for tickets that still cannot merge.
      const paused = !!hold.releaseAt && hold.releaseAt.getTime() > now.getTime();
      const ciPause = paused && !hold.reviewerAgentId && !hold.reviewRequestId && hold.reason.startsWith(CI_PAUSED);
      if (paused && !ciPause) return "its merge is paused";
      const holdWaits = await db
        .select({ ticketId: reviewHoldWaits.blockerTicketId, decisionId: reviewHoldWaits.blockerDecisionId })
        .from(reviewHoldWaits)
        .where(eq(reviewHoldWaits.holdId, hold.id));
      for (const w of holdWaits) {
        if (w.decisionId) {
          const [d] = await db
            .select({ status: decisions.status, gateFault: sql<boolean>`coalesce(${STANDING_GATE_FAULT}, false)` })
            .from(decisions)
            .where(eq(decisions.id, w.decisionId));
          // BOS-4262 / BOS-4202: a project-wide shared gate fault pauses every merge in the project (like ciPause above),
          // so it does not mark a ticket ahead as individually blocked and release same-files holds behind it.
          if (d?.status === "open" && !d.gateFault) return "has an open card";
        }
        if (w.ticketId && !(await ticketInForce(db, w.ticketId)) && !(await activeRemergeYield(w.ticketId)) && !(await skipGateWait(w.ticketId))) return "waits on another ticket before it can merge";
      }
    }
  }

  if (t.blockedUntil && t.blockedUntil.getTime() > now.getTime()) return "is blocked until a later time";

  return null;
}

/**
 * BOS-4383: the note posted when same-files holds lift because the ticket(s) ahead are themselves blocked. `blocked`
 * names each ticket and why it is blocked; `still` names what holds this ticket after that. "No longer held" is said
 * only when `still` is empty.
 */
export function overlapBlockedAheadNote(blocked: Array<{ name: string; why: string }>, still: string[], left: string[] = []): string {
  const one = blocked.length === 1;
  const uniqueReasons = [...new Set(blocked.map((b) => b.why))];
  const whyText = uniqueReasons.length === 1 ? uniqueReasons[0]! : blocked.map((b) => `${b.name} (${b.why})`).join("; ");
  const blockedPart = blocked.length ? `${list(blocked.map((b) => b.name))} ${one ? "is itself" : "are themselves"} blocked (${whyText})` : "";
  const leftPart = left.length ? `${list(left)} left the merge queue without merging` : "";
  const lifted = [leftPart, blockedPart].filter(Boolean).join(", and ");
  if (!still.length) return `No longer held before review: ${lifted}, so this ticket is released (it may need one merge of main later).`;
  return stillHeldNote(lifted, still);
}

async function linked(db: Db, blocked: string, blocker: string): Promise<boolean> {
  const [row] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, blocked), eq(ticketDependencies.blockerTicketId, blocker))).limit(1);
  return !!row;
}

/** BOS-4383: remove only the link this same-files hold made; a link a person added (manual) or with no maker (legacy) is kept. */
const unlink = (db: Db, blocked: string, blocker: string) =>
  db.delete(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, blocked), eq(ticketDependencies.blockerTicketId, blocker), eq(ticketDependencies.origin, LINK_ORIGIN_OVERLAP_HOLD)));

async function post(db: Db, companyId: string, ticketId: string, text: string, at: Date) {
  await db.insert(ticketMessages).values({ companyId, ticketId, author: "system", text });
  await db.update(tickets).set({ lastActivityAt: at }).where(eq(tickets.id, ticketId));
}

/**
 * `tested` (BOS-4470): "skipped" when no approved ticket ahead shares a file (nothing to try), "unavailable" when the runner
 * gave no answer, "error" when something failed here before an outcome (a database error), otherwise "clash" or "clean".
 * `unreadable`: tickets ahead the runner couldn't read (neither clean nor a clash).
 * `landsFirst` (BOS-4657): tickets ahead that clash with this urgent one but land first, their merge check being under way.
 */
export type OverlapHoldResult = { held: boolean; behind: string[]; yielded: string[]; landsFirst?: string[]; tested?: "skipped" | "unavailable" | "error" | "clean" | "clash"; unreadable?: string[] };

/**
 * Run just before a ticket's review rounds open. True `held` means the ticket was marked held before review (in Review) behind the approved
 * tickets in `behind`, and the caller must not open its reviews. Never throws: a failure here opens the reviews as
 * before (advisory is the safe side).
 */
export async function overlapHold(db: Db, ticketId: string, o: { recordFiles?: (ticketId: string) => Promise<unknown>; now?: () => Date; /** BOS-4470: the runners, for the trial merge; without them nothing is held. */ trial?: TrialRunners; /** An answer already asked for (the re-test asks in batches), used instead of asking again. */ answer?: TrialAnswer; /** The caller already ran attributeLegacyHoldLinks for this sweep. */ attributed?: boolean } = {}): Promise<OverlapHoldResult> {
  const none: OverlapHoldResult = { held: false, behind: [], yielded: [], tested: "skipped" };
  try {
    const now = o.now ?? (() => new Date());
    const read = async () => (await db.select().from(tickets).where(eq(tickets.id, ticketId)))[0];
    const before = await read();
    if (!before || before.systemState !== "review") return none;
    // The branch's files as they are now (the same runner diff the move records), bounded so a slow runner never stalls
    // the move; without an answer, what was recorded last is used.
    if (o.recordFiles) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.resolve(o.recordFiles(ticketId)).catch(() => undefined), new Promise((r) => (timer = setTimeout(r, RECORD_FILES_WAIT_MS)))]);
      clearTimeout(timer);
    }
    const t = (await read()) ?? before;
    if (t.systemState !== "review") return none;
    const inLine = await approvedAhead(db, t, now());
    if (!inLine.length) return none;
    // BOS-4470: a shared file name is only the shortlist. The runner tries the merge (this branch on main with each ticket
    // ahead merged first) and only a real clash holds. No answer is never a hold: the reviews open, and the merge queue
    // still refuses a real clash at merge. The file-name rule is never used as a fallback.
    const answer = o.answer ?? (o.trial ? await realClashes(db, o.trial, t, inLine.map((a) => a.ticketId)) : null);
    if (!answer) {
      await trialUnavailable(db, t, inLine.map((a) => a.ticketId), now());
      return { ...none, tested: "unavailable" };
    }
    await recordClashes(db, t, answer, now());
    // BOS-4383: stamp any link an old server wrote without an origin before this hold cleans links up.
    if (!o.attributed) await attributeLegacyHoldLinks(db, t.id);
    const clashOf = new Map(answer.clashes.map((c) => [c.ticketId, c.files]));
    // A ticket ahead the answer says nothing about (approved since it was asked for) is no better known than an unreadable one.
    const unreadable = inLine.map((a) => a.ticketId).filter((id) => !clashOf.has(id) && !answer.clean.includes(id));
    // Links this hold made earlier behind a ticket now tested clean are removed, so a hold lifted by hand stays lifted.
    // BOS-4383: only links this hold actually made (origin overlap_hold); a hand-made link or an existing link with no maker stays.
    const madeBefore = await ownedHoldBlockers(db, t.id);
    for (const id of answer.clean) if (madeBefore.has(id)) await unlink(db, t.id, id);
    const ahead = inLine.filter((a) => clashOf.has(a.ticketId)).map((a) => ({ ...a, files: clashOf.get(a.ticketId)! }));
    if (!ahead.length) return { ...none, tested: "clean", unreadable };
    const flags = await db.select({ id: tickets.id, urgent: tickets.urgent, fixesLive: tickets.fixesLive }).from(tickets).where(inArray(tickets.id, ahead.map((a) => a.ticketId)));
    const urgentA = new Set(flags.filter(isUrgent).map((f) => f.id));
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const me = { ref: ticketRef(c?.prefix, t.number), title: t.title };
    const at = now();
    const out: OverlapHoldResult = { held: false, behind: [], yielded: [], tested: "clash", unreadable };
    const hold: typeof ahead = [];
    // BOS-4384: links this hold made earlier (a second move to review while A is still ahead) keep holding as before.
    // BOS-4383: only links this hold actually made (origin overlap_hold, or null still claimed by a hold record).
    const made = await ownedHoldBlockers(db, t.id);
    // BOS-4657: whether this (urgent) ticket is ready to merge itself, read once and only when needed.
    let meReady: boolean | undefined;
    for (const a of ahead) {
      if (isUrgent(t) && !urgentA.has(a.ticketId)) {
        // BOS-4470: a hold made before this ticket was urgent still has it waiting on A. That link is the hold's own, so it
        // is turned round; a link someone chose is left as it is.
        const mine = made.has(a.ticketId) && (await linked(db, t.id, a.ticketId));
        // BOS-3889: A is out fixing a clash, not approved: nothing to yield, and an urgent B is never held behind it.
        if (a.pending) {
          if (mine) await unlink(db, t.id, a.ticketId);
          continue;
        }
        // BOS-4657: A's merge check is already running or has passed. A link now only bites when that check ends: the
        // passed check is thrown away and the checks stacked behind A restart (65 + 75 minutes of check slot on 23 Dec),
        // while B can't merge yet. So A keeps its slot and B's reviews open now; a hold made before B was urgent is lifted
        // too. This has a price for B: when A lands first, B usually has to merge main in, and its reviews start again.
        // So it isn't final: if B is ready while A's check still runs, takeTurnWhenReady gives B the turn after all.
        if (!(await linked(db, a.ticketId, t.id)) && (await mergeCheckUnderWay(db, a.ticketId))) {
          meReady ??= await readyToMerge(db, t.id);
          if (!meReady) {
            if (mine) await unlink(db, t.id, a.ticketId);
            await noteLandsFirst(db, t, me, a, at);
            (out.landsFirst ??= []).push(a.ticketId);
            continue;
          }
        }
        // The hold goes the other way round: the approved, non-urgent ticket waits for this one.
        if (!(await linked(db, a.ticketId, t.id)) && (mine || !(await linked(db, t.id, a.ticketId)))) {
          await yieldTo(db, t, me, a, at, { turnRound: mine });
        }
        out.yielded.push(a.ticketId);
        continue;
      }
      // Already waiting the other way (an urgent yield, or the CEO's own link): holding this one too would deadlock.
      if (await linked(db, a.ticketId, t.id)) continue;
      // BOS-4384: the ticket already waits on A through a link someone chose (the author, the CEO), not one this hold made.
      // That link already orders the merges: the ticket's reviews open and it waits in review as "Passed, held" until A
      // merges. Holding it here wrote no overlap_hold row, so when A left the merge line releaseLeftOverlapHolds never saw
      // the link and the ticket sat Blocked, unreviewed, under a "same files" note (BOS-3671 behind BOS-3246, 12 days).
      if (!made.has(a.ticketId) && (await linked(db, t.id, a.ticketId))) continue;
      // BOS-4383: don't hold B behind an A that is itself blocked and cannot move.
      if (await aheadBlockedReason(db, a.ticketId, at, new Set(), t.id)) continue;
      hold.push(a);
    }
    if (!hold.length) return out;
    const files = [...new Set(hold.flatMap((a) => a.files))];
    const behind = list(hold.map((a) => a.ref ?? `"${a.title}"`));
    // BOS-4470: the notes name one ticket and one file, the first clash in merge-queue order; the activity row keeps them all.
    const first = { ref: hold[0]!.ref ?? `"${hold[0]!.title}"`, file: hold[0]!.files[0]! };
    // BOS-4573: the links, the mark and the overlap_hold row are one write under the ticket's row lock. They used to be
    // separate, so a release running alongside could see the mark with no link behind it, take the hold as lifted and end it.
    const held = await db.transaction(async (tx) => {
      const [cur] = await lockTicket(tx, t.id);
      // A ticket moved out of review meanwhile is left alone.
      if (cur?.state !== "review") return false;
      const added: typeof hold = [];
      for (const a of hold) {
        if (await linked(tx, t.id, a.ticketId)) continue;
        await addTicketDependency(tx, { companyId: t.companyId, blockedTicketId: t.id, blockerTicketId: a.ticketId, until: "merged", actor: { type: "system" }, origin: LINK_ORIGIN_OVERLAP_HOLD, now: () => at });
        added.push(a);
      }
      // BOS-3884: the ticket's own work is finished, so it stays in Review, marked held (no review round opens while the mark
      // is set), never Blocked: Blocked is for work that can't go on, and set_ticket_state refuses the same move from an agent.
      // BOS-4177: also clear any pre-hold scheduled check and close pre-hold event waits so holding does not fire them while held.
      await tx
        .update(tickets)
        .set({ reviewHeldAt: cur.reviewHeldAt ?? at, stateNote: heldStateNote(first.ref, first.file), stateNoteAt: at, stateNoteStaleAt: null, lastActivityAt: at, monitorAt: null, monitorNote: null, monitorOutside: null, monitorRestartAt: null })
        .where(eq(tickets.id, t.id));
      if (!cur.reviewHeldAt) await record(tx, { companyId: t.companyId, ticketId: t.id, kind: "review_held", summary: `Boss Man: held before review: its changes clash with ${behind}. It stays in Review; its reviews open after that merges.`, at });
      await closeWaits(tx, t.id, "held before review behind another ticket's merge", at);
      // One note per new link: a second move to review while the same ticket is still ahead posts nothing more.
      if (added.length) {
        await post(tx, t.companyId, t.id, overlapHoldNote(hold, files), at);
        await record(tx, {
          companyId: t.companyId,
          ticketId: t.id,
          kind: OVERLAP_HOLD_KIND,
          summary: `Held before review: clashes with ${list(hold.map((a) => a.ref ?? a.title))}: ${namedFiles(files)}`,
          detail: { blockerIds: hold.map((a) => a.ticketId), files, clashes: hold.map((a) => ({ ticketId: a.ticketId, files: a.files })), trial: true },
          at,
        });
      }
      return true;
    });
    if (!held) return out;
    out.held = true;
    out.behind = hold.map((a) => a.ticketId);
    return out;
  } catch (err) {
    // The reviews open (advisory is the safe side), but the caller is told nothing was tested: a re-test never lifts a hold on it.
    console.warn(`[overlap-hold] ${ticketId}: ${err instanceof Error ? err.message : String(err)}`);
    return { ...none, tested: "error" };
  }
}

export const OVERLAP_PRIORITY_RELEASED_KIND = "overlap_priority_released";
export const OVERLAP_PRIORITY_HELD_KIND = "overlap_priority_held";
export const OVERLAP_PRIORITY_PENDING_KIND = "overlap_priority_pending";

/**
 * BOS-4743: records that a held priority ticket is being re-checked. A pending row newer than the latest settled
 * (held/released) row keeps the sweep trying even when an earlier mark was settled or the runner's unavailable row
 * was throttled. It is written once per unsettled re-check, not once per sweep pass.
 */
async function notePriorityRecheck(db: Db, t: { id: string; companyId: string }, at: Date): Promise<Date> {
  const settled = [OVERLAP_PRIORITY_HELD_KIND, OVERLAP_PRIORITY_RELEASED_KIND];
  const [last] = await db.select({ at: activity.at }).from(activity).where(and(eq(activity.ticketId, t.id), inArray(activity.kind, settled))).orderBy(desc(activity.at)).limit(1);
  const settledAt = last ? last.at.getTime() : -Infinity;
  const [pending] = await db.select({ at: activity.at }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, OVERLAP_PRIORITY_PENDING_KIND))).orderBy(desc(activity.at)).limit(1);
  if (pending && pending.at.getTime() > settledAt) return pending.at;
  // Sorts strictly after any settlement even on a pinned test clock.
  const when = new Date(last ? Math.max(at.getTime(), last.at.getTime() + 1) : at.getTime());
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: OVERLAP_PRIORITY_PENDING_KIND, summary: "Re-checking the same-files hold after it was marked urgent or as a live fix", at: when }).catch(() => undefined);
  return when;
}

export type ReconsiderOutcome = "not_held" | "held" | "retry" | "lifted";
export type ReconsiderResult = {
  outcome: ReconsiderOutcome;
  tested?: OverlapHoldResult["tested"];
  /** When lifted: what the ticket's conversation and state note should say about why the hold no longer applies. */
  release?: { note?: string; stateNote: string };
};

/**
 * BOS-4743: a ticket held before review that is marked urgent or as a live fix was only checked when its reviews were
 * about to open, so it stayed behind ordinary work. Re-run the same overlapHold with a fresh trial merge: an ordinary
 * ticket ahead yields to it, both urgent keep their order, one whose merge check is under way lands first, and a runner
 * with no answer leaves the hold as it was for the sweep to try again. No second set of hold rules: overlapHold decides.
 */
export async function reconsiderOverlapHold(db: Db, ticketId: string, o: { trial?: TrialRunners; now?: () => Date } = {}): Promise<ReconsiderResult> {
  try {
    const now = o.now ?? (() => new Date());
    const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId, systemState: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId));
    if (!t || t.systemState !== "review" || !t.reviewHeldAt) return { outcome: "not_held" };
    const before = await heldBeforeReviewBy(db, ticketId);
    if (!before.length) return { outcome: "not_held" };
    const pendingAt = await notePriorityRecheck(db, t, now());
    const settledAt = (base: Date) => new Date(Math.max(base.getTime(), pendingAt.getTime() + 1));
    const r = await overlapHold(db, ticketId, { now, ...(o.trial ? { trial: o.trial } : {}) });
    // No answer or a server error: nothing is lifted; the hold stays and the sweep tries again.
    if (r.tested === "unavailable" || r.tested === "error") return { outcome: "retry", tested: r.tested };
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const name = (b: { number: number | null; title: string }) => ticketRef(c?.prefix, b.number) ?? `"${b.title}"`;
    // A same-files hold still stands (for example the ticket ahead is urgent too, or its branch could not be read).
    const after = await heldBeforeReviewBy(db, ticketId);
    if (after.length) {
      const at = settledAt(now());
      // A real answer was given and the hold still stands (for example the ticket ahead is urgent too). Record it so
      // the sweep retries only a hold whose trial merge got no answer, not this one every minute.
      await record(db, { companyId: t.companyId, ticketId, kind: OVERLAP_PRIORITY_HELD_KIND, summary: `Still held after being marked urgent or as a live fix: waits on ${list(after.map(name))}`, detail: { blockerIds: after.map((b) => b.id) }, at }).catch(() => undefined);
      // Another ordinary ticket ahead yielded, but one that is urgent too (or could not be tested) still holds it:
      // keep the hold and say what still holds it, once (a repeat pass yields nothing new and posts nothing).
      if (r.yielded?.length) {
        const first = after[0]!;
        const behind = name(first);
        const clash = await openClashFile(db, ticketId, [first.id]).catch(() => null);
        const yielded = list(r.yielded.map((id) => before.find((b) => b.id === id)).filter((b): b is (typeof before)[number] => !!b).map(name));
        await db.update(tickets).set({ stateNote: heldStateNote(behind, clash?.file ?? undefined), stateNoteAt: at, stateNoteStaleAt: null }).where(and(eq(tickets.id, ticketId), eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt)));
        await post(db, t.companyId, ticketId, `Still held before review: this ticket is urgent or a live fix, so ${yielded} now waits for it, but it still waits on ${behind}${clash?.file ? ` (clashing in ${clash.file})` : ""}; its reviews stay closed.`, at);
      }
      return { outcome: "held", tested: r.tested };
    }
    const which = r.yielded?.length ? before.filter((b) => r.yielded!.includes(b.id)) : r.landsFirst?.length ? before.filter((b) => r.landsFirst!.includes(b.id)) : before;
    const names = list((which.length ? which : before).map(name));
    const why = r.yielded?.length
      ? `a trial merge found a real clash with ${names}, but this ticket is urgent or a live fix, so it goes first and ${names} now waits for it`
      : r.landsFirst?.length
        ? `a trial merge found a real clash with ${names}, and ${names} lands first because its merge check is already under way`
        : r.tested === "clash"
          ? `a trial merge found a real clash with ${names}, but ${names} is not approved now, so it doesn't go first`
          : `a trial merge found no real clash with ${names}`;
    return {
      outcome: "lifted",
      tested: r.tested,
      release: {
        // The ticket ahead landing first already gets its own note from noteLandsFirst; don't post a second one.
        ...(r.landsFirst?.length ? {} : { note: `No longer held before review: ${why}. Its reviews are open now.` }),
        stateNote: r.yielded?.length
          ? `No longer held: marked urgent or as a live fix, so it goes before ${names}; its reviews are open.`
          : r.landsFirst?.length
            ? `No longer held: ${names} lands first because its merge check is already running; its reviews are open.`
            : r.tested === "clash"
              ? `No longer held: marked urgent or as a live fix, and ${names} is not approved now; its reviews are open.`
              : `No longer held: a trial merge found no real clash with ${names}; its reviews are open.`,
      },
    };
  } catch (err) {
    console.warn(`[overlap-hold] ${ticketId}: could not re-check the hold after it was marked urgent: ${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "retry", tested: "error" };
  }
}

/**
 * BOS-4743: held tickets that are urgent or a live fix and still need their same-files hold re-checked. Oldest hold
 * first, bounded per pass so one slow runner never holds the sweep. A ticket with no settled (held/released) row since
 * its hold, or with a pending re-check newer than its latest settlement, is picked up: that covers a restart between the
 * mark and the answer, a server error, an unavailable row throttled for an hour, a repeat mark after an answer, and
 * Boss Man's own crowded-blocker mark. Only companies with a connected trial-capable runner are asked, so an offline
 * company can't starve the others.
 */
export async function heldPriorityTickets(db: Db, trial: TrialRunners, limit = 3): Promise<string[]> {
  const runnerRows = await db.select({ id: runners.id, companyId: runners.companyId }).from(runners);
  const connected = new Set(
    runnerRows.filter((r) => trial.isConnected(r.id) && (trial.can(r.id, "trial-merge") || trial.can(r.id, "merge-conflicts"))).map((r) => r.companyId),
  );
  if (!connected.size) return [];
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.systemState, "review"),
        isNotNull(tickets.reviewHeldAt),
        isNull(tickets.mergedAt),
        isNull(tickets.checkHoldAt),
        inArray(tickets.companyId, [...connected]),
        or(eq(tickets.urgent, true), sql`coalesce(trim(${tickets.fixesLive}), '') <> ''`),
        sql`(
          not exists (
            select 1 from "activity" s
            where s."ticket_id" = ${tickets.id}
              and s."kind" in (${OVERLAP_PRIORITY_HELD_KIND}, ${OVERLAP_PRIORITY_RELEASED_KIND})
              and s."at" >= ${tickets.reviewHeldAt}
          )
          or exists (
            select 1 from "activity" p
            where p."ticket_id" = ${tickets.id}
              and p."kind" = ${OVERLAP_PRIORITY_PENDING_KIND}
              and p."at" > coalesce(
                (select max(s2."at") from "activity" s2
                 where s2."ticket_id" = ${tickets.id}
                   and s2."kind" in (${OVERLAP_PRIORITY_HELD_KIND}, ${OVERLAP_PRIORITY_RELEASED_KIND})),
                ${tickets.reviewHeldAt}
              )
          )
        )`,
      ),
    )
    .orderBy(asc(tickets.reviewHeldAt), asc(tickets.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * Makes the approved ticket `a` wait for the urgent ticket `t` until it merges: the link, a note and the "yieldTo" row the merge
 * round reads (urgentYieldBlockers). `turnRound` also removes the hold's own link the other way. With `unlessPassed`, nothing is
 * written when `a`'s merge check has passed meanwhile. Returns whether it was written.
 */
async function yieldTo(db: Db, t: { id: string; companyId: string }, me: Named, a: { ticketId: string; files: string[] }, at: Date, o: { turnRound?: boolean; unlessPassed?: boolean } = {}): Promise<boolean> {
  // All or nothing: a failure part-way would leave a real clash with no order, or a link the merge round can't tell from a person's.
  return db.transaction(async (tx) => {
    if (o.unlessPassed && (await mergeCheckPassed(tx, a.ticketId))) return false;
    if (o.turnRound) await unlink(tx, t.id, a.ticketId);
    await addTicketDependency(tx, { companyId: t.companyId, blockedTicketId: a.ticketId, blockerTicketId: t.id, until: "merged", actor: { type: "system" }, origin: LINK_ORIGIN_OVERLAP_HOLD, now: () => at });
    await post(tx, t.companyId, a.ticketId, overlapYieldNote(me, a.files), at);
    await record(tx, { companyId: t.companyId, ticketId: a.ticketId, kind: OVERLAP_HOLD_KIND, summary: `Waits for urgent ${me.ref ?? me.title} to land first`, detail: { blockerIds: [t.id], files: a.files, yieldTo: true }, at });
    return true;
  });
}

/**
 * BOS-4657: could this ticket's merge go ahead now? Approved in the merge queue, signed off when its risk needs that, and
 * nothing holding it (mergeHolds). "In the merge queue" alone isn't enough: the approval is recorded before the sign-off card
 * is raised, so a ticket can sit in the queue for hours waiting for that answer.
 */
export async function readyToMerge(db: Db, ticketId: string): Promise<boolean> {
  if (!(await inMergeLine(db, ticketId)).inLine) return false;
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.systemState !== "review") return false;
  const { state } = await derivedSignoff(db, t);
  if (state !== "not_needed" && state !== "signed_off") return false;
  return (await mergeHolds(db, ticketId)).length === 0;
}

/**
 * BOS-4657: called as a ticket's own merge starts (landOnce), so after its approval, its sign-off, a lifted hold or a restart.
 * An urgent ticket may have let same-files tickets land first because it wasn't ready then (noteLandsFirst). It is now, so each
 * one that still clashes and whose merge check hasn't passed waits for it after all; the merge round then stops its running
 * check (yieldsToUrgentIn). One whose check has passed is only being pushed and lands. Returns the tickets that now wait.
 * Never throws: the merge itself must go on.
 */
export async function takeTurnWhenReady(db: Db, ticketId: string, o: { trial?: TrialRunners; now?: () => Date } = {}): Promise<string[]> {
  const yielded: string[] = [];
  try {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t || !isUrgent(t)) return yielded;
    const rows = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, LANDS_FIRST_KIND)));
    const filesOf = new Map<string, string[]>();
    for (const r of rows) {
      const d = r.detail as { aheadId?: unknown; files?: unknown } | null;
      if (typeof d?.aheadId === "string") filesOf.set(d.aheadId, Array.isArray(d.files) ? d.files.filter((f): f is string => typeof f === "string") : []);
    }
    if (!filesOf.size) return yielded;
    const landed = await onMain(db, [...filesOf.keys()]);
    const flags = await db.select({ id: tickets.id, urgent: tickets.urgent, fixesLive: tickets.fixesLive }).from(tickets).where(inArray(tickets.id, [...filesOf.keys()]));
    const ahead: string[] = [];
    for (const f of flags) {
      // Urgent itself by now: two urgent tickets keep their order, as in overlapHold.
      if (landed.has(f.id) || isUrgent(f)) continue;
      if (!(await inMergeLine(db, f.id)).inLine || (await mergeCheckPassed(db, f.id))) continue;
      if ((await linked(db, f.id, t.id)) || (await linked(db, t.id, f.id))) continue;
      ahead.push(f.id);
    }
    if (!ahead.length || !(await readyToMerge(db, t.id))) return yielded;
    // The branches may have changed since the clash was found. With no answer now, that earlier trial merge still stands.
    const answer = o.trial ? await realClashes(db, o.trial, t, ahead) : null;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const me = { ref: ticketRef(c?.prefix, t.number), title: t.title };
    for (const id of ahead) {
      if (answer?.clean.includes(id)) continue;
      const files = answer?.clashes.find((x) => x.ticketId === id)?.files ?? filesOf.get(id)!;
      if (await yieldTo(db, t, me, { ticketId: id, files }, (o.now ?? (() => new Date()))(), { unlessPassed: true })) yielded.push(id);
    }
  } catch (err) {
    console.warn(`[overlap-hold] ${ticketId}: could not look again at the tickets let through first: ${err instanceof Error ? err.message : String(err)}`);
  }
  return yielded;
}

/** BOS-4657: the ticket's newest merge check for its current approval has passed (an older pass, before main moved, doesn't count). */
async function mergeCheckPassed(db: Db, ticketId: string): Promise<boolean> {
  const { inLine, approvedAt } = await inMergeLine(db, ticketId);
  if (!inLine) return false;
  const [job] = await db
    .select({ state: checkJobs.state })
    .from(checkJobs)
    .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), approvedAt ? gte(checkJobs.enqueuedAt, approvedAt) : undefined))
    .orderBy(desc(checkJobs.enqueuedAt))
    .limit(1);
  return job?.state === "passed";
}

/**
 * BOS-4657: true when the ticket's merge check for its current approval is running or has passed (it has a merge slot and
 * the check's work is under way or done). A merge job only queued holds no slot, so yielding then throws nothing away. Jobs
 * enqueued before the latest approval belong to an earlier pass through the line and don't count. Read from check_jobs.
 */
export async function mergeCheckUnderWay(db: Db, ticketId: string): Promise<boolean> {
  const { inLine, approvedAt } = await inMergeLine(db, ticketId);
  if (!inLine) return false;
  const [job] = await db
    .select({ id: checkJobs.id })
    .from(checkJobs)
    .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["running", "passed"]), approvedAt ? gte(checkJobs.enqueuedAt, approvedAt) : undefined))
    .limit(1);
  return !!job;
}

export const LANDS_FIRST_KIND = "overlap_lands_first";

export function landsFirstNote(ahead: Named, files: string[]): string {
  return `${nameOf(ahead)} lands first, although this ticket is urgent: its merge check was already running or had passed when this ticket's reviews were due to open. A trial merge found the two clash in ${namedFiles(files)}. Making it wait now would throw that check away and restart the checks behind it. This ticket isn't held: its reviews open as usual. If it is ready to merge (approved, and signed off where that is needed) while the other's check still runs, that check is stopped and this ticket goes first after all. If the other lands first, merge main only if it still clashes; that is a new commit, so this ticket's reviews will probably start again.`;
}

/** BOS-4657: one note on the urgent ticket per ticket let land first (read from an activity row, so a re-run posts nothing). */
async function noteLandsFirst(db: Db, t: { id: string; companyId: string }, me: Named, a: Named & { ticketId: string; files: string[] }, at: Date) {
  const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, LANDS_FIRST_KIND), sql`${activity.detail}->>'aheadId' = ${a.ticketId}`)).limit(1);
  if (done) return;
  await post(db, t.companyId, t.id, landsFirstNote(a, a.files), at);
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: LANDS_FIRST_KIND, summary: `${a.ref ?? a.title} lands first: its merge check was under way when ${me.ref ?? me.title} became due for review`, detail: { aheadId: a.ticketId, files: a.files }, at });
}

/**
 * BOS-4657: the urgent tickets this one yielded to (overlapHold's "waits for urgent X to land first" rows). Not the
 * BOS-3889 re-merge yields (remerge-pending.ts): those keep a sent-back ticket's place and are not about urgency.
 */
export async function urgentYieldBlockers(db: Db, ticketId: string): Promise<Set<string>> {
  const rows = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND), sql`${activity.detail}->>'yieldTo' = 'true'`));
  const ids: string[] = [];
  for (const r of rows) {
    const d = r.detail as { blockerIds?: unknown; remerge?: unknown } | null;
    if (d?.remerge || !Array.isArray(d?.blockerIds)) continue;
    for (const id of d.blockerIds) if (typeof id === "string") ids.push(id);
  }
  return new Set(ids);
}

/** The ticket's row, locked until the transaction ends. "no key update" lets other tickets' links to it be written meanwhile. */
const lockTicket = (tx: Db, ticketId: string) => tx.select({ state: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId)).for("no key update");

/**
 * BOS-4573: which hold a ticket is under: its mark, and how many same-files holds were written on it. The mark alone is not
 * enough, because a ticket held again while still marked keeps its first mark.
 */
export type HoldStamp = { heldAt: number; holds: number };

/** The hold a ticket in Review is under now; null when it isn't marked held. */
export async function holdStamp(db: Db, ticketId: string): Promise<HoldStamp | null> {
  const [t] = await db.select({ state: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId));
  if (t?.state !== "review" || !t.reviewHeldAt) return null;
  const [n] = await db.select({ n: count() }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND), sql`${activity.detail}->>'yieldTo' is null`));
  return { heldAt: t.reviewHeldAt.getTime(), holds: Number(n?.n ?? 0) };
}

export const sameHold = (a: HoldStamp | null, b: HoldStamp | null) => !!a && !!b && a.heldAt === b.heldAt && a.holds === b.holds;

/**
 * BOS-4573: ends a hold only if it is still the one the release began under, and still lifted. A release waits minutes on the
 * runner's trial merge; meanwhile the ticket can be released by another, or held afresh behind another ticket. The check and
 * `write` share the ticket's row lock, so no hold can land between them. Null: nothing was written. Use only `tx` in `write`.
 */
export async function endHoldIfSame<T>(db: Db, ticketId: string, began: HoldStamp, write: (tx: Db) => Promise<T>): Promise<T | null> {
  return db.transaction(async (tx) => {
    await lockTicket(tx, ticketId);
    if (!sameHold(await holdStamp(tx, ticketId), began) || (await heldBeforeReviewBy(tx, ticketId)).length) return null;
    return write(tx);
  });
}

/** BOS-4573: the tickets among `ids` that are really on main now: merged, and not reopened to merge again. */
export async function onMain(db: Db, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.select({ id: tickets.id, systemState: tickets.systemState, mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt }).from(tickets).where(inArray(tickets.id, ids));
  const remerging = await remergingBlockers(db, rows);
  return new Set(rows.filter((r) => !!r.mergeCommit && !remerging.has(r.id)).map((r) => r.id));
}

type Ahead = BranchOverlap & { pending?: boolean; approvedAt: number };

/**
 * The approved work ahead of `t` worth a trial merge, in merge-queue order (approved first, first; a re-merge still pending
 * last), so the first real clash is the one a note names: each ticket that shares a counted file name, plus the ones a hold
 * already has it waiting on, whose file lists may have changed or been cleared since (BOS-4470).
 */
export async function approvedAhead(db: Db, t: typeof tickets.$inferSelect, at: Date): Promise<Ahead[]> {
  const near: BranchOverlap[] = t.diffFiles?.length ? await sharedWithOpenTickets(db, t, t.diffFiles) : [];
  const holders = (await heldBeforeReviewBy(db, t.id)).filter((h) => !near.some((n) => n.ticketId === h.id));
  if (holders.length) {
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const rows = await db.select({ id: tickets.id, state: tickets.systemState, urgent: tickets.urgent }).from(tickets).where(inArray(tickets.id, holders.map((h) => h.id)));
    for (const h of holders) {
      const r = rows.find((x) => x.id === h.id);
      if (r) near.push({ ticketId: h.id, ref: ticketRef(c?.prefix, h.number), title: h.title, state: r.state, urgent: !!r.urgent, files: [] });
    }
  }
  const out: Ahead[] = [];
  const landed = await onMain(db, near.map((n) => n.ticketId));
  for (const n of near) {
    // BOS-4573: already on main, with its merge step still closing: the release counts it as finished, so holding behind it
    // here held and released the same ticket every minute (BOS-3864, 23 Dec). The two must use the same rule.
    if (landed.has(n.ticketId)) continue;
    const line = await inMergeLine(db, n.ticketId);
    if (line.inLine) out.push({ ...n, approvedAt: line.approvedAt?.getTime() ?? 0 });
    // BOS-3889: sent back only for a clash with main, a priority ticket keeps its place for up to 4 hours.
    else if (await remergePendingNow(db, n.ticketId, at)) out.push({ ...n, pending: true, approvedAt: Number.MAX_SAFE_INTEGER });
  }
  return out.sort((a, b) => a.approvedAt - b.approvedAt);
}

/** The blockers named by the ticket's overlap-hold rows (it waited on them before review), newest rows first. */
export async function overlapHoldBlockers(db: Db, ticketId: string): Promise<Set<string>> {
  const rows = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND))).orderBy(desc(activity.at)).limit(20);
  const ids: string[] = [];
  for (const r of rows) {
    const d = r.detail as { blockerIds?: unknown; yieldTo?: unknown } | null;
    if (d?.yieldTo) continue;
    if (Array.isArray(d?.blockerIds)) for (const id of d.blockerIds) if (typeof id === "string") ids.push(id);
  }
  return new Set(ids);
}

/**
 * BOS-4383: the blockers of this ticket's same-files hold that still have a link the hold itself made (origin overlap_hold).
 * A link with no maker recorded (null) that a hold record names is still the hold's own: an update must not read a live
 * hold as lifted before the backfill/attribution stamps it. A link a person took over (origin manual) is not the hold's own.
 */
async function ownedHoldBlockers(db: Db, ticketId: string): Promise<Set<string>> {
  const blockers = await overlapHoldBlockers(db, ticketId);
  if (!blockers.size) return new Set();
  const rows = await db
    .select({ blockerId: ticketDependencies.blockerTicketId })
    .from(ticketDependencies)
    .where(and(eq(ticketDependencies.blockedTicketId, ticketId), inArray(ticketDependencies.blockerTicketId, [...blockers]), or(eq(ticketDependencies.origin, LINK_ORIGIN_OVERLAP_HOLD), isNull(ticketDependencies.origin))));
  return new Set(rows.flatMap((r) => (r.blockerId ? [r.blockerId] : [])));
}

/**
 * BOS-4383: stamp origins on links an older server wrote before the origin column (null) when a hold's own activity row
 * names the pair. The sweep runs this once before any release pass (and direct callers run it themselves), so an old
 * colour still writing null links during a blue/green swap is stamped before they are read or removed. A pair with a
 * later hand-made dependency row is left null (maker unknown: kept). The label comes from the newest overlap_hold row
 * naming the pair: remerge=true is remerge_hold, every other hold row is overlap_hold, so an old clash-remerge yield
 * never relabels a live same-files hold.
 */
export async function attributeLegacyHoldLinks(db: Db, ticketId?: string): Promise<void> {
  await db.execute(sql`
    UPDATE "ticket_dependencies" AS d
    SET "origin" = CASE
      WHEN (
        SELECT a."detail"->>'remerge'
        FROM "activity" AS a
        WHERE a."ticket_id" = d."blocked_ticket_id"
          AND a."kind" = 'overlap_hold'
          AND a."detail"->'blockerIds' @> jsonb_build_array(d."blocker_ticket_id"::text)
        ORDER BY a."at" DESC
        LIMIT 1
      ) = 'true' THEN 'remerge_hold'
      ELSE 'overlap_hold'
    END
    WHERE d."origin" IS NULL
      AND d."blocker_ticket_id" IS NOT NULL
      ${ticketId ? sql`AND d."blocked_ticket_id" = ${ticketId}::uuid` : sql``}
      AND EXISTS (
        SELECT 1 FROM "activity" AS a
        WHERE a."ticket_id" = d."blocked_ticket_id"
          AND a."kind" = 'overlap_hold'
          AND a."detail"->'blockerIds' @> jsonb_build_array(d."blocker_ticket_id"::text)
          AND NOT EXISTS (
            SELECT 1 FROM "activity" AS newer
            WHERE newer."ticket_id" = d."blocked_ticket_id"
              AND newer."kind" = 'overlap_hold'
              AND newer."detail"->'blockerIds' @> jsonb_build_array(d."blocker_ticket_id"::text)
              AND newer."at" > a."at"
          )
          AND NOT EXISTS (
            SELECT 1 FROM "activity" AS h
            WHERE h."ticket_id" = d."blocked_ticket_id"
              AND h."kind" = 'dependency'
              AND h."at" > a."at"
              AND (h."summary" LIKE 'Now waits on ticket ' || d."blocker_ticket_id"::text || ' %'
                   OR h."summary" LIKE 'Waits on ticket ' || d."blocker_ticket_id"::text || ' %')
          )
      )
  `);
}

/**
 * BOS-3884: the tickets a "held before review" ticket still waits on through its same-files hold: its overlap-hold blockers
 * whose link is still there and not finished (the same test openBlockers uses, a re-merge still pending included).
 * Empty: the hold has lifted. Sorted by number, so the label reads the same on every pass.
 */
export async function heldBeforeReviewBy(db: Db, ticketId: string): Promise<Array<{ id: string; number: number | null; title: string }>> {
  const overlap = await overlapHoldBlockers(db, ticketId);
  if (!overlap.size) return [];
  // Two reads, not a join: the move-rules ratchet (DR-061) allows no new dependency→blocker joins; "finished" is still
  // decided by the canonical linkFinished below. BOS-4383: origin decides only which links a hold cleanup removes; any
  // open link to a blocker named by the hold record keeps this ticket held (a hand link must not end a live hold).
  const deps = await db
    .select({ blockerId: ticketDependencies.blockerTicketId, until: ticketDependencies.until })
    .from(ticketDependencies)
    .where(and(eq(ticketDependencies.blockedTicketId, ticketId), inArray(ticketDependencies.blockerTicketId, [...overlap])));
  if (!deps.length) return [];
  const blockers = await db
    .select({ id: tickets.id, number: tickets.number, title: tickets.title, ticketState: tickets.systemState, mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt })
    .from(tickets)
    .where(inArray(tickets.id, [...new Set(deps.flatMap((d) => (d.blockerId ? [d.blockerId] : [])))]));
  const byId = new Map(blockers.map((b) => [b.id, b]));
  const links = deps.flatMap((d) => {
    const b = d.blockerId ? byId.get(d.blockerId) : undefined;
    return b ? [{ ...b, until: d.until }] : [];
  });
  const remerging = await remergingBlockers(db, links.map((l) => ({ id: l.id, systemState: l.ticketState, mergeCommit: l.mergeCommit, mergedAt: l.mergedAt })));
  const out: Array<{ id: string; number: number | null; title: string }> = [];
  for (const l of links) {
    const open = !linkFinished({ blockerId: l.id, ticketState: l.ticketState, mergeCommit: l.mergeCommit, until: l.until }, remerging);
    if (open && !out.some((o) => o.id === l.id)) out.push({ id: l.id, number: l.number, title: l.title });
  }
  return out.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
}

/**
 * The Board's line for a held ticket: "clashes with BOS-12 in app.ts" (BOS-4470), from the open clash record of the first
 * ticket it waits on that has one. A hold from before the trial merge has no record: "waits on BOS-12 (same files)" (BOS-3884).
 */
export function heldBeforeReviewLabel(prefix: string | null | undefined, by: Array<{ id?: string; number: number | null; title: string }>, clash?: { otherId: string; file: string } | null): string {
  const other = clash ? by.find((b) => b.id === clash.otherId) : undefined;
  if (clash && other) return `clashes with ${ticketRef(prefix, other.number) ?? `"${other.title}"`} in ${clash.file}`;
  return `waits on ${list(by.map((b) => ticketRef(prefix, b.number) ?? `"${b.title}"`))} (same files)`;
}

/** The Board's line for a held ticket, read from its holds and its clash records (BOS-4470); null when nothing holds it. */
export async function heldBeforeReviewLine(db: Db, ticketId: string, prefix: string | null | undefined): Promise<string | null> {
  const by = await heldBeforeReviewBy(db, ticketId);
  if (!by.length) return null;
  return heldBeforeReviewLabel(prefix, by, await openClashFile(db, ticketId, by.map((b) => b.id)).catch(() => null));
}

/**
 * BOS-3747: every ticket this one waits on through a link the overlap hold made (a hold before review, or a yield to an urgent
 * ticket). Those links only order two same-file merges, so they never explain why this ticket's own check or GitHub CI failed.
 */
export async function overlapLinkBlockers(db: Db, ticketId: string): Promise<Set<string>> {
  const rows = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND)));
  const ids: string[] = [];
  for (const r of rows) {
    const d = r.detail as { blockerIds?: unknown } | null;
    if (Array.isArray(d?.blockerIds)) for (const id of d.blockerIds) if (typeof id === "string") ids.push(id);
  }
  return new Set(ids);
}

/**
 * BOS-4177 / BOS-3884: true while `ticketId` is currently held before review behind at least one unresolved same-files overlap hold
 * (in Review with `reviewHeldAt` set, or still parked in Blocked before migration).
 * Shared by stale-requests.ts and scheduler.ts so every wake guard agrees on what "held before review" means.
 */
export async function isHeldBeforeReview(db: Db, ticketId: string): Promise<boolean> {
  const [t] = await db.select({ state: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return false;
  if (t.state === "review") return !!t.reviewHeldAt && (await heldBeforeReviewBy(db, ticketId)).length > 0;
  if (t.state !== "blocked") return false;
  const blockers = await overlapHoldBlockers(db, ticketId);
  if (!blockers.size) return false;
  return (await openBlockers(db, ticketId)).some((b) => b.kind === "ticket" && !!b.ticketId && blockers.has(b.ticketId));
}

/**
 * The note posted when same-files holds lift because their tickets left the merge line (BOS-3663). `left` names those
 * tickets; `still` names what holds the ticket after that. "No longer held" is said only when `still` is empty.
 */
export function overlapLeftNote(left: string[], still: string[]): string {
  const gone = `${list(left)} left the merge queue without merging, so ${left.length === 1 ? "it is" : "they are"} no longer ahead`;
  if (!still.length) return `No longer held before review: ${gone}. Move this ticket to review again when it's ready.`;
  return stillHeldNote(gone, still);
}

/** The same choice when a same-files blocker merges (BOS-3663): "no longer held" only with nothing left. */
export function overlapMergedNote(merged: string, still: string[]): string {
  if (!still.length) return `No longer held before review: ${merged} is on main, so nothing holds this ticket any more.`;
  return stillHeldNote(`${merged} is on main`, still);
}

const stillHeldNote = (lifted: string, still: string[]) =>
  `Still held: ${lifted}, but this ticket still waits on ${list(still)}. Leave it where it is: it is released when ${still.length === 1 ? "that clears" : "those clear"}.`;

const LIFT_KIND = "overlap_hold_lift";

/**
 * Called when a ticket merges, for each ticket that waited on it (BOS-3663): if the merged ticket was one of that
 * ticket's same-files holds, post one line saying whether it is now free or naming what still holds it. Once per
 * (ticket, merged blocker), read from an activity row, so a second merge signal posts nothing. Never throws.
 */
export async function noteOverlapBlockerMerged(db: Db, ticketId: string, mergedId: string, at: Date = new Date()): Promise<boolean> {
  try {
    if (!(await overlapHoldBlockers(db, ticketId)).has(mergedId)) return false;
    const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, LIFT_KIND), sql`${activity.detail}->>'blockerId' = ${mergedId}`)).limit(1);
    if (done) return false;
    const [t] = await db.select({ companyId: tickets.companyId, state: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId));
    if (!t || (t.state !== "blocked" && t.state !== "backlog" && !(t.state === "review" && t.reviewHeldAt))) return false;
    const [m] = await db.select({ number: tickets.number, title: tickets.title }).from(tickets).where(eq(tickets.id, mergedId));
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const name = ticketRef(c?.prefix, m?.number ?? null) ?? `"${m?.title ?? "the ticket ahead"}"`;
    await post(db, t.companyId, ticketId, overlapMergedNote(name, await stillHeldBy(db, ticketId, c?.prefix ?? null, at)), at);
    await record(db, { companyId: t.companyId, ticketId, kind: LIFT_KIND, summary: `Same-files hold behind ${name} lifted: it merged`, detail: { blockerId: mergedId }, at });
    return true;
  } catch {
    return false;
  }
}

/**
 * What still holds a ticket, in words for a note (BOS-3663): the same holds the release reads (blockedHolds and
 * openBlockers: open ticket links, requests to another company, cards, a blocked-until date still ahead).
 */
export async function stillHeldBy(db: Db, ticketId: string, prefix: string | null, at: Date): Promise<string[]> {
  // BOS-3884: held in Review, only the same-files hold keeps the reviews shut (the release reads the same, releaseHeldReview).
  const [held] = await db.select({ state: tickets.systemState, reviewHeldAt: tickets.reviewHeldAt }).from(tickets).where(eq(tickets.id, ticketId));
  if (held?.state === "review" && held.reviewHeldAt) return (await heldBeforeReviewBy(db, ticketId)).map((b) => ticketRef(prefix, b.number) ?? `"${b.title}"`);
  const out: string[] = [];
  for (const b of await openBlockers(db, ticketId)) {
    if (b.kind === "ticket") out.push(ticketRef(prefix, b.number ?? null) ?? `"${b.title ?? "another ticket"}"`);
    else if (b.kind === "engagement") out.push("a request to another company");
  }
  if ((await openCardIds(db, ticketId)).length) out.push("an open card");
  const [t] = await db.select({ until: tickets.blockedUntil }).from(tickets).where(eq(tickets.id, ticketId));
  if (t?.until && t.until.getTime() > at.getTime()) out.push(`its blocked-until date (${t.until.toISOString().slice(0, 16).replace("T", " ")} UTC)`);
  return [...new Set(out)];
}

/**
 * How long one sweep step waits on releases in all (BOS-4470), under the sweep's 20 s step limit. A release tries the merge
 * with main on the runner, one at a time per runner, so a burst of lifted holds takes longer than a step has. A step that
 * runs out of time counts as failed, and three failed passes raise an owner card.
 */
export const RELEASE_WAIT_MS = 10_000;
export type ReleaseWait = { waitMs?: number; clock?: () => number; headOf?: (ticketId: string) => Promise<string | null>; /** The sweep already ran attributeLegacyHoldLinks before its release passes. */ attributed?: boolean; wake?: PlanMoveWake };

/** Tickets whose release is under way. shortcut: in memory, lost on restart, which drops the releases too; the next pass starts them again. */
const releasing = new Set<string>();

/**
 * Release a ticket but wait at most `ms`: "running" when it isn't finished by then. It goes on by itself, and until it ends
 * no other sweep step starts it again (nor waits on it), so a slow release is never run twice at once.
 */
export async function releaseWithin(release: (ticketId: string) => Promise<unknown>, ticketId: string, ms: number): Promise<boolean | "running"> {
  if (releasing.has(ticketId)) return "running";
  releasing.add(ticketId);
  const going = (async () => !!(await release(ticketId)))().finally(() => releasing.delete(ticketId));
  // A failure after the wait has nobody left to tell; the "held before review" step releases the ticket on a later pass.
  going.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([going, new Promise<"running">((r) => (timer = setTimeout(() => r("running"), Math.max(0, ms))))]);
  } finally {
    clearTimeout(timer);
  }
}

/** One wait for all the releases of a step. `used`: the time is up and at least one was started, so every pass gets one further. */
function releasesWithin(release: (ticketId: string) => Promise<unknown>, o: ReleaseWait) {
  const clock = o.clock ?? Date.now;
  const end = clock() + (o.waitMs ?? RELEASE_WAIT_MS);
  let started = false;
  return {
    used: () => started && clock() >= end,
    release: (ticketId: string) => {
      if (!releasing.has(ticketId)) started = true;
      return releaseWithin(release, ticketId, end - clock());
    },
  };
}

/**
 * BOS-3884 sweep step, two parts:
 *  - Finished work an older server held in Blocked (before this change, or the old colour during a blue/green swap) moves to
 *    Review with the "held before review" mark, keeping its links and activity rows, so the release below and the Board treat
 *    it as held from now on. Only a ticket whose same-files hold still stands and is all that holds it moves: another
 *    waits-on link, a card or a blocked-until date still ahead leaves it in Blocked for its own release.
 *  - A held ticket in Review whose hold has lifted with no merge signal seen (a restart between the merge and its hook) is
 *    released, the same as onTicketMerged would have.
 * Idempotent: a moved ticket no longer matches the first part, and a released one no longer has the mark.
 */
export async function settleHeldBeforeReview(db: Db, release: (ticketId: string) => Promise<unknown>, now: () => Date = () => new Date(), o: ReleaseWait = {}): Promise<{ moved: number; released: number }> {
  const out = { moved: 0, released: 0 };
  const parked = await db
    .selectDistinct({ id: tickets.id, companyId: tickets.companyId, blockedUntil: tickets.blockedUntil, version: tickets.version, planFirst: tickets.planFirst, planApprovedAt: tickets.planApprovedAt, assigneeAgentId: tickets.assigneeAgentId })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.kind, OVERLAP_HOLD_KIND), eq(tickets.systemState, "blocked"), isNull(tickets.mergedAt), eq(tickets.noCode, false)));
  const refused = await planMoveRefusedIds(db, parked.filter((p) => p.planFirst && !p.planApprovedAt).map((p) => p.id));
  for (const p of parked) {
    if (p.planFirst && !p.planApprovedAt && refused.has(p.id)) continue;
    const at = now();
    if (p.blockedUntil && p.blockedUntil.getTime() > at.getTime()) continue;
    const by = await heldBeforeReviewBy(db, p.id);
    if (!by.length) continue;
    // Anything besides the same-files hold (a link to unfinished work, a request to another company, a card) keeps it in Blocked.
    if ((await openBlockers(db, p.id)).length !== by.length || (await openCardIds(db, p.id)).length) continue;
    // BOS-4580: a reviewer's request for changes on the same head is still unanswered, so this is not finished work; moving
    // it to Review would put it back in review over the request with nothing fixed. When the head cannot be read, keep the
    // conservative rule and leave any open request in Blocked.
    const head = o.headOf ? await o.headOf(p.id).catch(() => null) : null;
    const stillOpen = head ? (await openChangeRequestsOnHead(db, p.id, head).catch(() => [])).length > 0 : await hasUnansweredChangeRequests(db, p.id).catch(() => false);
    if (stillOpen) continue;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, p.companyId));
    const behind = list(by.map((b) => ticketRef(c?.prefix, b.number) ?? `"${b.title}"`));
    let moved = false;
    try {
      moved = (await moveTicket(db, p.id, "review", { from: ["blocked"], expectedVersion: p.version, internal: true, overLimit: true, reviewRound: "keep", note: `Boss Man: finished work held before review waits in Review, not Blocked (behind ${behind}, same files)`, fields: { reviewHeldAt: at, stateNote: heldStateNote(behind), stateNoteAt: at, stateNoteStaleAt: null }, now: at })).changed;
    } catch (err) {
      if (isPlanApprovalError(err)) await notePlanMoveRefused(db, p, { source: "overlap_hold", at, wake: o.wake });
    }
    if (moved) out.moved++;
  }
  const held = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt)));
  const within = releasesWithin(release, o);
  for (const h of held) {
    if ((await heldBeforeReviewBy(db, h.id)).length) continue;
    if (within.used()) break;
    if ((await within.release(h.id).catch(() => false)) === true) out.released++;
  }
  return out;
}

/**
 * Sweep step: an overlap hold whose blocker left the merge line without merging (sent back for changes, moved out of
 * review), or whose blocker is itself blocked (BOS-4383: an open waits-on link, a merge-stopping card, a merge stopped
 * for an outside cause), no longer holds anything back: the hold's own link is removed and the held ticket released
 * with a note saying why. BOS-4383: only a link the hold made itself is removed; a link someone chose, or one with no
 * maker recorded that no hold record claims, is kept. Returns how many links were removed.
 */
export async function releaseLeftOverlapHolds(db: Db, release: (ticketId: string) => Promise<unknown>, now: () => Date = () => new Date(), o: ReleaseWait = {}): Promise<number> {
  // BOS-4383: an old colour can still write a live hold's link without an origin during a swap: stamp it before releasing.
  if (!o.attributed) await attributeLegacyHoldLinks(db);
  const rows = await db
    .selectDistinct({ ticketId: tickets.id, companyId: tickets.companyId })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.kind, OVERLAP_HOLD_KIND), or(eq(tickets.systemState, "blocked"), eq(tickets.systemState, "review"))));
  let removed = 0;
  const within = releasesWithin(release, o);
  for (const r of rows) {
    // Before any link of the next ticket is removed: what is left keeps its links and its turn comes next pass.
    if (within.used()) break;
    // An urgent yield's link waits for the urgent ticket's merge, which is what it is for; only holds behind approved
    // work are checked (overlapHoldBlockers leaves yields out).
    const blockers = await overlapHoldBlockers(db, r.ticketId);
    if (!blockers.size) continue;
    const links = await db
      .select({ id: ticketDependencies.id, blocker: ticketDependencies.blockerTicketId, origin: ticketDependencies.origin, number: tickets.number, title: tickets.title, mergeCommit: tickets.mergeCommit, ticketState: tickets.systemState, until: ticketDependencies.until })
      .from(ticketDependencies)
      .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
      .where(and(eq(ticketDependencies.blockedTicketId, r.ticketId), inArray(ticketDependencies.blockerTicketId, [...blockers])));
    const at = now();
    const left: typeof links = [];
    const blocked: Array<(typeof links)[number] & { why: string }> = [];
    for (const l of links) {
      // A finished blocker is the normal release's job (onTicketMerged); only one still open is checked here.
      if (ticketBlockerFinished(l) || !l.blocker) continue;
      // BOS-4383: never remove a link a person made, or an existing link with no maker recorded (when unsure, keep it).
      if (l.origin !== LINK_ORIGIN_OVERLAP_HOLD) continue;
      // BOS-3889: a priority ticket sent back only for a clash with main still holds its place (up to 4 hours).
      if (!(await holdsSameFilesPlace(db, l.blocker, at))) {
        await db.delete(ticketDependencies).where(and(eq(ticketDependencies.id, l.id), eq(ticketDependencies.origin, LINK_ORIGIN_OVERLAP_HOLD)));
        // BOS-4470: the clash it was held for is over too (the ticket left the merge queue).
        await clearClashesOf(db, l.blocker, at);
        left.push(l);
        continue;
      }
      // BOS-4383: A is still in the merge queue (or re-merge pending), but is itself blocked and cannot move.
      const why = await aheadBlockedReason(db, l.blocker, at, new Set(), r.ticketId);
      if (!why) continue;
      await db.delete(ticketDependencies).where(and(eq(ticketDependencies.id, l.id), eq(ticketDependencies.origin, LINK_ORIGIN_OVERLAP_HOLD)));
      blocked.push({ ...l, why });
    }
    if (!left.length && !blocked.length) continue;
    removed += left.length + blocked.length;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, r.companyId));
    // BOS-3663: "no longer held" only when nothing else holds it (another same-files hold, a waits-on link, a card, a
    // date); otherwise the note names what still does, so nobody moves it or tells the owner it is moving.
    const still = await stillHeldBy(db, r.ticketId, c?.prefix ?? null, at);
    if (blocked.length) {
      const blockedList = blocked.map((b) => ({ name: ticketRef(c?.prefix, b.number) ?? `"${b.title}"`, why: b.why }));
      const leftNames = left.map((g) => ticketRef(c?.prefix, g.number) ?? `"${g.title}"`);
      await post(db, r.companyId, r.ticketId, overlapBlockedAheadNote(blockedList, still, leftNames), at);
    } else {
      const names = left.map((g) => ticketRef(c?.prefix, g.number) ?? `"${g.title}"`);
      await post(db, r.companyId, r.ticketId, overlapLeftNote(names, still), at);
    }
    await within.release(r.ticketId);
  }
  return removed;
}
