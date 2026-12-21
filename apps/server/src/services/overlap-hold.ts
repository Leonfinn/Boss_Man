// Overlap hold (BOS-2968). The BOS-2179 overlap note only advises, so on 28 Nov eight tickets that changed the deployer
// script were reviewed side by side, and each merge made the others merge main after approval, which reset their
// reviews and the owner's sign-off. This holds the later ticket instead, at the one place review rounds open
// (scheduler.onTicketReview: the move to review, the board move, and the "Being checked" pass all end there):
//
//  - B is about to open its reviews and its branch shares a counted file with A, and A is in the merge line (approved,
//    held for the owner's sign-off, or merging): B gets a waits-on link to A until merged and goes to Blocked, with one
//    note naming the files. Its reviews don't open.
//  - When A merges, the existing release (onTicketMerged → releaseIfUnblocked) moves B to Ready and wakes its assignee
//    once; the wake's note (unblockedNote) says A is on main, merge main only if it clashes, then move to review.
//  - A only in progress, or in review and not approved: nothing held, the BOS-2179 note stays advisory.
//  - B urgent (urgent flag or fixesLive) and A not: B is never held. A waits on B instead (it waits in review as
//    "Passed, held" with its approvals kept, BOS-1509).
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
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, companies, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { namedFiles, sharedWithOpenTickets } from "./branch-overlaps.js";
import { closeWaits } from "./event-waits.js";
import { inMergeLine } from "./merge-line-conflicts.js";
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
  return `Held before review: ${list(ahead.map(nameOf))} ${where}, and ${one ? "it changes" : "they change"} the same files as this branch: ${namedFiles(files)}. Reviewing now would be undone when ${one ? "it lands" : "they land"}, so this ticket waits on ${one ? "it" : "them"} (until merged) and its reviews don't open yet. You'll be woken once ${one ? "it is" : "they are"} on main: merge main only if it clashes (an unneeded merge is a new head and costs a new quick check), then move this ticket to review. A branch that is unchanged and merges cleanly goes back to review by itself.`;
}

export function overlapYieldNote(urgent: Named, files: string[]): string {
  return `Waits for urgent ${nameOf(urgent)} to land first: it changes the same files (${namedFiles(files)}), and an urgent ticket is never held behind one that isn't. Your approvals are kept; this merges by itself once it has landed, unless the merge then clashes.`;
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
    const out: OverlapHoldResult = { held: false, behind: [], yielded: [] };
    const hold: typeof ahead = [];
    // BOS-4384: links this hold made earlier (a second move to review while A is still ahead) keep holding as before.
    const made = await overlapHoldBlockers(db, t.id);
    for (const a of ahead) {
      if (isUrgent(t) && !urgentA.has(a.ticketId)) {
        // BOS-3889: A is out fixing a clash, not approved: nothing to yield, and an urgent B is never held behind it.
        if (a.pending) continue;
        // The hold goes the other way round: the approved, non-urgent ticket waits for this one.
        if (!(await linked(db, a.ticketId, t.id)) && !(await linked(db, t.id, a.ticketId))) {
          await addTicketDependency(db, { companyId: t.companyId, blockedTicketId: a.ticketId, blockerTicketId: t.id, until: "merged", actor: { type: "system" }, now: () => at });
          await post(db, t.companyId, a.ticketId, overlapYieldNote(me, a.files), at);
          await record(db, { companyId: t.companyId, ticketId: a.ticketId, kind: OVERLAP_HOLD_KIND, summary: `Waits for urgent ${me.ref ?? me.title} to land first`, detail: { blockerIds: [t.id], files: a.files, yieldTo: true }, at });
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
      hold.push(a);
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
    // BOS-4177: close any pre-hold event wait or scheduled check so moving into Blocked does not fire an
    // "event arrived" or "check due" wake while the ticket sits held before review.
    await closeWaits(db, t.id, "held before review behind another ticket's merge", at);
    await db.update(tickets).set({ monitorAt: null, monitorNote: null, monitorRestartAt: null }).where(eq(tickets.id, t.id));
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
 * BOS-4177: true while `ticketId` is currently parked in Blocked behind at least one unresolved same-files overlap hold.
 * Shared by stale-requests.ts and scheduler.ts so every wake guard agrees on what "held before review" means.
 */
export async function isHeldBeforeReview(db: Db, ticketId: string): Promise<boolean> {
  const [t] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.state !== "blocked") return false;
  const blockers = await overlapHoldBlockers(db, ticketId);
  if (!blockers.size) return false;
  return (await openBlockers(db, ticketId)).some((b) => b.kind === "ticket" && !!b.ticketId && blockers.has(b.ticketId));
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
