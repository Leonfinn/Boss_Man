// Overlap hold (BOS-2968). The BOS-2179 overlap note only advises, so on 28 Nov eight tickets that changed the deployer
// script were reviewed side by side, and each merge made the others merge main after approval, which reset their
// reviews and the owner's sign-off. This holds the later ticket instead, at the one place review rounds open
// (scheduler.onTicketReview: the move to review, the board move, and the "Being checked" pass all end there):
//
//  - B is about to open its reviews and its branch shares a counted file with A, and A is in the merge line (approved,
//    held for the owner's sign-off, or merging): B gets a waits-on link to A until merged and goes to Blocked, with one
//    note naming the files. Its reviews don't open.
//  - When A merges, the existing release (onTicketMerged → releaseIfUnblocked) moves B to Ready and wakes its assignee
//    once; the wake's note (unblockedNote) says A is on main, merge main if it clashes, then move to review.
//  - A only in progress, or in review and not approved: nothing held, the BOS-2179 note stays advisory.
//  - B urgent (urgent flag or fixesLive) and A not: B is never held. A waits on B instead (it waits in review as
//    "Passed, held" with its approvals kept, BOS-1509).
//  - BOS-4155: a ticket keeps the place it first asked for. Once B has been held once (its oldest overlap_hold row's
//    `at`), a later move to review holds it only behind tickets that were already in the merge queue at that time. A
//    ticket approved later yields to it through the same path (it keeps its approvals and merges afterwards), unless
//    it is urgent: an urgent ticket is never held behind a non-urgent one. The place yield ends by itself when B leaves
//    review without merging (releaseStrandedPlaceYields): the approved ticket's merge then starts again.
//  - B already waits on A through a link the hold didn't make (the author's or the CEO's): nothing held; that link orders
//    the merges and B waits in review as "Passed, held" (BOS-4384).
//  - A leaves the line without merging (sent back): the sweep removes the link and releases B (releaseLeftOverlapHolds).
//    BOS-3889: except a priority A (urgent, fixesLive or owner-signed-off) sent back only for a clash with main: it keeps
//    its place for up to 4 hours (remerge-pending.ts), holding B tickets that move to review and keeping these links.
//  - BOS-3663: either way B gets one line, "No longer held before review" only when nothing else holds it; otherwise
//    "Still held" naming what does (another same-files hold, a waits-on link, a card, a date).
//
// Which links this made is read from the database, never memory: each hold writes an activity row (kind
// "overlap_hold", detail { blockerIds, files }). Nothing here changes assignment or how approvals reset on a new head.
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, companies, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { namedFiles, sharedWithOpenTickets } from "./branch-overlaps.js";
import { inMergeLine, inMergeLineAsOf } from "./merge-line-conflicts.js";
import { holdsSameFilesPlace, remergePendingNow } from "./remerge-pending.js";
import { addTicketDependency, openBlockers, openCardIds, ticketBlockerFinished } from "./ticket-links.js";
import { systemMoveTicket } from "./ticket-transition.js";

export const OVERLAP_HOLD_KIND = "overlap_hold";
/** How long the hold waits for the runner to say which files the branch changes before it uses what is recorded. */
export const RECORD_FILES_WAIT_MS = 15_000;

type Named = { ref: string | null; title: string };
const nameOf = (t: Named) => (t.ref ? `${t.ref} "${t.title}"` : `"${t.title}"`);
const list = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

export function overlapHoldNote(ahead: Array<Named & { pending?: boolean }>, files: string[]): string {
  const one = ahead.length === 1;
  // BOS-3889: a priority ticket sent back only to fix a clash with main keeps its place; say so instead of "approved".
  const where = ahead.some((a) => a.pending)
    ? `${one ? "is" : "are"} ahead in the merge line (${one ? "it was" : "one or more were"} sent back only to fix a clash with main and ${one ? "keeps its" : "keep their"} place)`
    : `${one ? "is" : "are"} approved and in the merge line`;
  return `Held before review: ${list(ahead.map(nameOf))} ${where}, and ${one ? "it changes" : "they change"} the same files as this branch: ${namedFiles(files)}. Reviewing now would be undone when ${one ? "it lands" : "they land"}, so this ticket waits on ${one ? "it" : "them"} (until merged) and its reviews don't open yet. You'll be woken once ${one ? "it is" : "they are"} on main: merge main if it clashes, then move this ticket to review.`;
}

export function overlapYieldNote(ahead: Named, files: string[], why: "urgent" | "place" = "urgent"): string {
  if (why === "place") {
    return `Waits for ${nameOf(ahead)} to land first: it asked for review before this ticket joined the merge queue, and it changes the same files (${namedFiles(files)}). Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.`;
  }
  return `Waits for urgent ${nameOf(ahead)} to land first: it changes the same files (${namedFiles(files)}), and an urgent ticket is never held behind one that isn't. Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.`;
}

/** BOS-4155: the line a place-yielded ticket gets when the ticket it waited for leaves review without merging. */
export function placeYieldReleasedNote(ahead: Named): string {
  return `No longer waits: ${nameOf(ahead)} left review without merging, so it no longer holds the place it asked for in the merge queue. Your approvals are kept; this merges by itself, unless main now clashes.`;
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
  return `- ${list(merged.map((m) => m.ref ?? `"${m.title}"`))} ${one ? "is" : "are"} on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.`;
}

const isUrgent = (t: { urgent: boolean | null; fixesLive: string | null }) => !!t.urgent || !!t.fixesLive?.trim();

async function linked(db: Db, blocked: string, blocker: string): Promise<boolean> {
  const [row] = await db.select({ id: ticketDependencies.id }).from(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, blocked), eq(ticketDependencies.blockerTicketId, blocker))).limit(1);
  return !!row;
}

async function post(db: Db, companyId: string, ticketId: string, text: string, at: Date) {
  await db.insert(ticketMessages).values({ companyId, ticketId, author: "system", text });
  await db.update(tickets).set({ lastActivityAt: at }).where(eq(tickets.id, ticketId));
}

export type OverlapHoldResult = { held: boolean; behind: string[]; yielded: string[] };

/**
 * BOS-4155: when this ticket was first held before review by the same-files hold (its oldest real hold row's `at`), or
 * null when it has never been held. Yield rows (written on the ticket that was made to wait) are skipped: they are not
 * a hold of this ticket. Read from the activity rows, so a restart or a release keeps the ticket's first place. With
 * `after` (the ticket's last merge), rows at or before it are ignored: a ticket that merged, reopened and was held
 * again keeps the place of its current work, not the one it had before that merge.
 */
export async function firstOverlapHoldAt(db: Db, ticketId: string, after?: Date | null): Promise<Date | null> {
  const rows = await db.select({ at: activity.at, detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, OVERLAP_HOLD_KIND))).orderBy(asc(activity.at));
  for (const r of rows) {
    if (after && r.at.getTime() <= after.getTime()) continue;
    const d = r.detail as { yieldTo?: unknown } | null;
    if (d?.yieldTo) continue;
    return r.at;
  }
  return null;
}

/**
 * Run just before a ticket's review rounds open. True `held` means the ticket was moved to Blocked behind the approved
 * tickets in `behind`, and the caller must not open its reviews. Never throws: a failure here opens the reviews as
 * before (advisory is the safe side).
 */
export async function overlapHold(db: Db, ticketId: string, o: { recordFiles?: (ticketId: string) => Promise<unknown>; now?: () => Date } = {}): Promise<OverlapHoldResult> {
  const none: OverlapHoldResult = { held: false, behind: [], yielded: [] };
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
    if (t.systemState !== "review" || !t.diffFiles?.length) return none;
    const overlaps = await sharedWithOpenTickets(db, t, t.diffFiles);
    if (!overlaps.length) return none;
    const ahead: Array<(typeof overlaps)[number] & { pending?: boolean }> = [];
    for (const ov of overlaps) {
      if ((await inMergeLine(db, ov.ticketId)).inLine) ahead.push(ov);
      // BOS-3889: sent back only for a clash with main, a priority ticket keeps its place for up to 4 hours.
      else if (await remergePendingNow(db, ov.ticketId, now())) ahead.push({ ...ov, pending: true });
    }
    if (!ahead.length) return none;
    const flags = await db.select({ id: tickets.id, urgent: tickets.urgent, fixesLive: tickets.fixesLive }).from(tickets).where(inArray(tickets.id, ahead.map((a) => a.ticketId)));
    const urgentA = new Set(flags.filter(isUrgent).map((f) => f.id));
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const me = { ref: ticketRef(c?.prefix, t.number), title: t.title };
    const at = now();
    // BOS-4155: the place this ticket first asked for. A ticket that joined the queue after that yields to it. Holds
    // from before its last merge are ignored, so a reopened ticket keeps the place of its current work.
    const firstHeldAt = await firstOverlapHoldAt(db, t.id, t.mergedAt);
    const out: OverlapHoldResult = { held: false, behind: [], yielded: [] };
    // Classify before acting: whether this ticket stays in review decides whether a later-approved ticket yields to it
    // or is held with the rest. A ticket that is about to be parked in Blocked is not landing first, so nothing yields
    // to it now; when it comes back, its first-hold time still makes the later tickets yield then.
    const urgentYields: typeof ahead = [];
    const placeYields: typeof ahead = [];
    const hold: typeof ahead = [];
    // BOS-4384: links this hold made earlier (a second move to review while A is still ahead) keep holding as before.
    const made = await overlapHoldBlockers(db, t.id);
    for (const a of ahead) {
      const aUrgent = urgentA.has(a.ticketId);
      // A joined the merge queue after this ticket was first held: it yields, keeping its approvals and merging
      // afterwards. A pending (priority, sent back for a clash) ticket keeps its place, and an urgent one is never
      // held behind a non-urgent ticket, so neither yields this way.
      const joinsLater = !aUrgent && !a.pending && !!firstHeldAt && !(await inMergeLineAsOf(db, a.ticketId, firstHeldAt));
      if (!aUrgent && isUrgent(t)) {
        // BOS-3889: A is out fixing a clash, not approved: nothing to yield, and an urgent B is never held behind it.
        if (a.pending) continue;
        urgentYields.push(a);
      } else if (!aUrgent && joinsLater) {
        placeYields.push(a);
      } else {
        // Already waiting the other way (an urgent yield, or the CEO's own link): holding this one too would deadlock.
        if (await linked(db, a.ticketId, t.id)) continue;
        // BOS-4384: the ticket already waits on A through a link someone chose (the author, the CEO), not one this hold made.
        // That link already orders the merges: the ticket's reviews open and it waits in review as "Passed, held" until A
        // merges. Holding it here wrote no overlap_hold row, so when A left the merge line releaseLeftOverlapHolds never saw
        // the link and the ticket sat Blocked, unreviewed, under a "same files" note (BOS-3671 behind BOS-3246, 12 days).
        if (!made.has(a.ticketId) && (await linked(db, t.id, a.ticketId))) continue;
        hold.push(a);
      }
    }
    // BOS-4155: a place yield stands only while this ticket really stays in review. When other approved work holds it
    // (it is parked in Blocked), the later-approved tickets are held too instead of yielding to a ticket that isn't
    // landing first now.
    if (hold.length) {
      for (const a of placeYields) {
        if (await linked(db, a.ticketId, t.id)) continue;
        if (!made.has(a.ticketId) && (await linked(db, t.id, a.ticketId))) continue;
        hold.push(a);
      }
      placeYields.length = 0;
    }
    // The hold goes the other way round: the approved, non-urgent ticket waits for this one.
    const yields = [...urgentYields.map((a) => ({ a, why: "urgent" as const })), ...placeYields.map((a) => ({ a, why: "place" as const }))];
    for (const { a, why } of yields) {
      if (!(await linked(db, a.ticketId, t.id)) && !(await linked(db, t.id, a.ticketId))) {
        await addTicketDependency(db, { companyId: t.companyId, blockedTicketId: a.ticketId, blockerTicketId: t.id, until: "merged", actor: { type: "system" }, now: () => at });
        await post(db, t.companyId, a.ticketId, overlapYieldNote(me, a.files, why), at);
        await record(db, {
          companyId: t.companyId,
          ticketId: a.ticketId,
          kind: OVERLAP_HOLD_KIND,
          summary: why === "urgent" ? `Waits for urgent ${me.ref ?? me.title} to land first` : `Waits for ${me.ref ?? me.title} to land first: it asked for review before this ticket joined the merge queue`,
          detail: { blockerIds: [t.id], files: a.files, yieldTo: true, ...(why === "place" ? { place: true } : {}) },
          at,
        });
      }
      out.yielded.push(a.ticketId);
    }
    if (!hold.length) return out;
    const added: typeof hold = [];
    for (const a of hold) {
      if (await linked(db, t.id, a.ticketId)) continue;
      await addTicketDependency(db, { companyId: t.companyId, blockedTicketId: t.id, blockerTicketId: a.ticketId, until: "merged", actor: { type: "system" }, now: () => at });
      added.push(a);
    }
    const files = [...new Set(hold.flatMap((a) => a.files))];
    const behind = list(hold.map((a) => a.ref ?? `"${a.title}"`));
    await systemMoveTicket(db, { ticketId: t.id, from: ["review"], to: "blocked", reason: `Boss Man: held before review behind ${behind} (same files)`, now: at, stateNote: `Held before review: waits for ${behind} to merge (same files). Its reviews open after that.` });
    // One note per new link: a second move to review while the same ticket is still ahead posts nothing more.
    if (added.length) {
      await post(db, t.companyId, t.id, overlapHoldNote(hold, files), at);
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: OVERLAP_HOLD_KIND, summary: `Held before review behind ${list(hold.map((a) => a.ref ?? a.title))}: ${namedFiles(files)}`, detail: { blockerIds: hold.map((a) => a.ticketId), files }, at });
    }
    out.held = true;
    out.behind = hold.map((a) => a.ticketId);
    return out;
  } catch {
    return none;
  }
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
 * The note posted when same-files holds lift because their tickets left the merge line (BOS-3663). `left` names those
 * tickets; `still` names what holds the ticket after that. "No longer held" is said only when `still` is empty.
 */
export function overlapLeftNote(left: string[], still: string[]): string {
  const gone = `${list(left)} left the merge line without merging, so ${left.length === 1 ? "it is" : "they are"} no longer ahead`;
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
    const [t] = await db.select({ companyId: tickets.companyId, state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
    if (!t || (t.state !== "blocked" && t.state !== "backlog")) return false;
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
 * Sweep step: an overlap hold whose blocker left the merge line without merging (sent back for changes, moved out of
 * review) no longer holds anything back, so the link is removed and the held ticket released (its assignee is woken
 * by the release). Returns how many links were removed.
 */
export async function releaseLeftOverlapHolds(db: Db, release: (ticketId: string) => Promise<unknown>, now: () => Date = () => new Date()): Promise<number> {
  const rows = await db
    .selectDistinct({ ticketId: tickets.id, companyId: tickets.companyId })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.kind, OVERLAP_HOLD_KIND), or(eq(tickets.systemState, "blocked"), eq(tickets.systemState, "review"))));
  let removed = 0;
  for (const r of rows) {
    // An urgent yield's link waits for the urgent ticket's merge, which is what it is for; only holds behind approved
    // work are checked (overlapHoldBlockers leaves yields out).
    const blockers = await overlapHoldBlockers(db, r.ticketId);
    if (!blockers.size) continue;
    const links = await db
      .select({ id: ticketDependencies.id, blocker: ticketDependencies.blockerTicketId, number: tickets.number, title: tickets.title, mergeCommit: tickets.mergeCommit, ticketState: tickets.systemState, until: ticketDependencies.until })
      .from(ticketDependencies)
      .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
      .where(and(eq(ticketDependencies.blockedTicketId, r.ticketId), inArray(ticketDependencies.blockerTicketId, [...blockers])));
    const gone: typeof links = [];
    for (const l of links) {
      // A finished blocker is the normal release's job (onTicketMerged); only one still open but out of the line is removed.
      if (ticketBlockerFinished(l) || !l.blocker) continue;
      // BOS-3889: a priority ticket sent back only for a clash with main still holds its place (up to 4 hours).
      if (await holdsSameFilesPlace(db, l.blocker, now())) continue;
      await db.delete(ticketDependencies).where(eq(ticketDependencies.id, l.id));
      gone.push(l);
    }
    if (!gone.length) continue;
    removed += gone.length;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, r.companyId));
    const names = gone.map((g) => ticketRef(c?.prefix, g.number) ?? `"${g.title}"`);
    // BOS-3663: "no longer held" only when nothing else holds it (another same-files hold, a waits-on link, a card, a
    // date); otherwise the note names what still does, so nobody moves it or tells the owner it is moving.
    const still = await stillHeldBy(db, r.ticketId, c?.prefix ?? null, now());
    await post(db, r.companyId, r.ticketId, overlapLeftNote(names, still), now());
    await release(r.ticketId);
  }
  return removed;
}

/**
 * BOS-4155: sweep step for the place-yield links a later-approved ticket took because a first-held ticket kept its
 * place. This link is the other way round from a hold: the approved ticket waits for the unreviewed one. It stands only
 * while that unreviewed ticket is still in review or otherwise holds its place; once it is sent back or parked without
 * merging it isn't landing first, so the link is removed and the approved ticket's merge starts again by itself
 * (releaseReadyHolds runs later in the sweep). A finished blocker is the normal release's job (onTicketMerged). The
 * dependency rows are read without joining the blocker ticket, so the finished test stays the canonical one. Returns
 * how many links were removed. Never throws.
 */
export async function releaseStrandedPlaceYields(db: Db, at: Date = new Date()): Promise<number> {
  try {
    const rows = await db
      .select({ ticketId: activity.ticketId, companyId: activity.companyId, detail: activity.detail })
      .from(activity)
      .where(and(eq(activity.kind, OVERLAP_HOLD_KIND), sql`${activity.detail}->>'place' = 'true'`));
    let removed = 0;
    for (const r of rows) {
      if (!r.ticketId) continue;
      const d = r.detail as { blockerIds?: unknown } | null;
      const blockerIds = Array.isArray(d?.blockerIds) ? d.blockerIds.filter((id): id is string => typeof id === "string") : [];
      if (!blockerIds.length) continue;
      const links = await db
        .select({ id: ticketDependencies.id, blocked: ticketDependencies.blockedTicketId, blocker: ticketDependencies.blockerTicketId, until: ticketDependencies.until })
        .from(ticketDependencies)
        .where(and(eq(ticketDependencies.blockedTicketId, r.ticketId), inArray(ticketDependencies.blockerTicketId, blockerIds)));
      for (const l of links) {
        if (!l.blocked || !l.blocker) continue;
        const [b] = await db.select({ state: tickets.systemState, mergeCommit: tickets.mergeCommit, number: tickets.number, title: tickets.title }).from(tickets).where(eq(tickets.id, l.blocker));
        if (!b) continue;
        // A finished blocker is the normal release's job; only one still open but out of review is removed.
        if (ticketBlockerFinished({ ticketState: b.state, mergeCommit: b.mergeCommit, until: l.until })) continue;
        // Still in review, or holding its place another way: the place yield stands.
        if (b.state === "review" || (await holdsSameFilesPlace(db, l.blocker, at))) continue;
        const gone = await db.delete(ticketDependencies).where(eq(ticketDependencies.id, l.id)).returning({ id: ticketDependencies.id });
        if (!gone.length) continue;
        removed++;
        const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, r.companyId));
        await post(db, r.companyId, r.ticketId, placeYieldReleasedNote({ ref: ticketRef(c?.prefix, b.number), title: b.title }), at);
      }
    }
    return removed;
  } catch {
    return 0;
  }
}
