// Re-merge pending (BOS-3889, from the cock-ups answer of 6 Dec 21:00, Q1). The same-files hold (overlap-hold.ts) keeps
// later tickets behind A only while A is in the merge line. A send-back for a clash with main takes A out of the line
// ("left"), so the sweep let every ticket it held go, and on 6 Dec those same-files tickets landed ahead of the
// owner-signed-off BOS-3379 and caused its next clash. Each bump cost the owner another sign-off.
//
//  - A ticket that is urgent, fixesLive or owner-signed-off and is sent back only for a clash with main (merge conflicts,
//    including a merge-train clash on main, or a migration journal clash) gets a "remerge_pending" row.
//  - While it is pending, holdsSameFilesPlace counts A as in the line: overlapHold holds B tickets moving to review behind
//    it and releaseLeftOverlapHolds keeps the links it made.
//  - At the send-back, approved same-files tickets whose merge check has not started get the existing yield link (B waits
//    on A until merged, approvals kept). A ticket whose merge check is already running is left alone.
//  - Ceiling, so nothing starves: pending ends when A is approved again (the merge line holds it from there), leaves for
//    another reason (a review sends it back, it is closed or parked), or after REMERGE_PENDING_MS. Ending without a
//    return, the sweep (endRemergePending) removes the yield links it made, the same-files holds drop through the
//    existing release with its "No longer held" notes, and the CEO gets one line.
//
// Everything is read from stored rows, never memory, so a restart keeps it.
import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, checkJobs, companies, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { namedFiles, sharedWithOpenTickets } from "./branch-overlaps.js";
import { inMergeLine } from "./merge-line-conflicts.js";
import { OVERLAP_HOLD_KIND } from "./overlap-hold.js";
import { priorSignoff } from "./signoff.js";
import { addTicketDependency } from "./ticket-links.js";

export const REMERGE_PENDING_KIND = "remerge_pending";
export const REMERGE_ENDED_KIND = "remerge_pending_ended";
/** How long a priority ticket sent back for a clash keeps its place before the tickets it holds are let go. */
export const REMERGE_PENDING_MS = 4 * 3_600_000;
/** The merge gate's send-back reasons (merge-attempt.ts sendBack) that mean only "clashes with main". */
export const CLASH_SEND_BACK_REASONS: ReadonlySet<string> = new Set(["merge conflicts", "migration journal"]);
/** States a pending ticket may be in while its author fixes the clash and its reviews run again. */
const PENDING_STATES = ["in_progress", "blocked", "ready", "review"] as const;

type PendingDetail = { reason: string; why: string[]; yielded?: string[] };
type Named = { ref: string | null; title: string };
const nameOf = (t: Named) => (t.ref ? `${t.ref} "${t.title}"` : `"${t.title}"`);

/** Why this ticket keeps its place when sent back for a clash: urgent, fixesLive, or the owner's sign-off still stands. Empty: it doesn't. */
export async function priorityReasons(db: Db, t: typeof tickets.$inferSelect): Promise<string[]> {
  const why: string[] = [];
  if (t.urgent) why.push("urgent");
  if (t.fixesLive?.trim()) why.push("fixes the live server");
  try {
    if ((await priorSignoff(db, t, null)).current) why.push("signed off by the owner");
  } catch {
    // A sign-off that can't be read counts as none: the ticket is treated as before.
  }
  return why;
}

export function remergeYieldNote(a: Named, files: string[]): string {
  return `Waits for ${nameOf(a)} to land first: it was sent back only to fix a clash with main and keeps its place in the merge line, and it changes the same files (${namedFiles(files)}). Your approvals are kept; this merges by itself once it has landed, or in at most 4 hours if it hasn't come back by then.`;
}

export function remergeEndedNote(a: Named, why: "expired" | "left"): string {
  const lead = why === "expired" ? "has not come back to the merge line within 4 hours of being sent back for a clash" : "left without coming back to the merge line";
  return `${nameOf(a)} ${lead}, so it no longer keeps its place: the same-files tickets held behind it are let go.`;
}

/**
 * Called by the merge gate when it sends a ticket back (merge-attempt.ts sendBack), after the move. Writes the
 * pending row for a priority ticket sent back only for a clash, and gives approved same-files tickets whose merge check
 * has not started the yield link. Returns whether it is pending. Never throws: the send-back itself must go on.
 */
export async function markRemergePending(db: Db, ticketId: string, reason: string, at: Date = new Date()): Promise<boolean> {
  try {
    if (!CLASH_SEND_BACK_REASONS.has(reason)) return false;
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t) return false;
    const why = await priorityReasons(db, t);
    if (!why.length) return false;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const me = { ref: ticketRef(c?.prefix, t.number), title: t.title };
    const yielded: string[] = [];
    for (const b of t.diffFiles?.length ? await sharedWithOpenTickets(db, t, t.diffFiles) : []) {
      if (b.state !== "review" || !(await inMergeLine(db, b.ticketId)).inLine) continue;
      // Its merge check already runs: left alone (stopping it is the CEO's call).
      const [running] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, b.ticketId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running"))).limit(1);
      if (running) continue;
      const [either] = await db
        .select({ id: ticketDependencies.id })
        .from(ticketDependencies)
        .where(sql`(${ticketDependencies.blockedTicketId} = ${b.ticketId} and ${ticketDependencies.blockerTicketId} = ${t.id}) or (${ticketDependencies.blockedTicketId} = ${t.id} and ${ticketDependencies.blockerTicketId} = ${b.ticketId})`)
        .limit(1);
      if (either) continue;
      await addTicketDependency(db, { companyId: t.companyId, blockedTicketId: b.ticketId, blockerTicketId: t.id, until: "merged", actor: { type: "system" }, now: () => at });
      await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId: b.ticketId, author: "system", text: remergeYieldNote(me, b.files) });
      // The same row an urgent yield writes, so the link reads as ordering only (overlapLinkBlockers) and is never swept as a hold.
      await record(db, { companyId: t.companyId, ticketId: b.ticketId, kind: OVERLAP_HOLD_KIND, summary: `Waits for ${me.ref ?? me.title} to land first (sent back for a clash, keeps its place)`, detail: { blockerIds: [t.id], files: b.files, yieldTo: true, remerge: true }, at });
      yielded.push(b.ticketId);
    }
    const detail: PendingDetail = { reason, why, yielded };
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: REMERGE_PENDING_KIND, summary: `Sent back only for a clash with main (${reason}); keeps its place in the merge line for up to 4 hours (${why.join(", ")})`, detail, at });
    return true;
  } catch (err) {
    console.warn(`re-merge pending not recorded for ticket ${ticketId}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

type Pending = { at: Date; detail: PendingDetail };

/** The ticket's newest pending row with no end row after it, or null. */
async function openPending(db: Db, ticketId: string): Promise<Pending | null> {
  const [row] = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, REMERGE_PENDING_KIND)))
    .orderBy(desc(activity.at))
    .limit(1);
  if (!row) return null;
  const [ended] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, REMERGE_ENDED_KIND), gte(activity.at, row.at)))
    .limit(1);
  return ended ? null : { at: row.at, detail: row.detail as PendingDetail };
}

/**
 * Where an open pending row stands now: "pending" (still keeps its place), "returned" (approved again: the merge line
 * holds it), "left" (a review sent it back, or it was closed or parked) or "expired" (the ceiling passed).
 */
async function pendingState(db: Db, ticketId: string, p: Pending, now: Date): Promise<"pending" | "returned" | "left" | "expired"> {
  if ((await inMergeLine(db, ticketId)).inLine) return "returned";
  const [t] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t || !(PENDING_STATES as readonly string[]).includes(t.state)) return "left";
  // Back in review and sent back again by a review (not by the gate, which writes a new pending row for a clash).
  const [out] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "state"), gt(activity.at, p.at), sql`${activity.summary} like 'review -> %'`))
    .limit(1);
  if (out) return "left";
  return now.getTime() - p.at.getTime() >= REMERGE_PENDING_MS ? "expired" : "pending";
}

/** True while the ticket keeps its place after a clash send-back (see the top of this file). */
export async function remergePendingNow(db: Db, ticketId: string, now: Date = new Date()): Promise<boolean> {
  const p = await openPending(db, ticketId);
  return !!p && (await pendingState(db, ticketId, p, now)) === "pending";
}

/** The same-files hold's question: does this ticket hold its place ahead of later work? In the merge line, or re-merge pending. */
export async function holdsSameFilesPlace(db: Db, ticketId: string, now: Date = new Date()): Promise<boolean> {
  return (await inMergeLine(db, ticketId)).inLine || (await remergePendingNow(db, ticketId, now));
}

/**
 * Sweep step: closes every open pending row that has ended. A return (approved again) closes quietly. An end without a
 * return removes the yield links it made (a held merge then starts by itself, releaseReadyHolds), posts one line on each
 * yielded ticket and tells the CEO once; the same-files holds drop in releaseLeftOverlapHolds, with their notes.
 * Returns how many ended.
 */
export async function endRemergePending(db: Db, tellCeo: (companyId: string, note: string) => Promise<unknown>, now: () => Date = () => new Date()): Promise<number> {
  const at = now();
  // Rows older than twice the ceiling were closed long ago (or never can be): bounded on the activity index.
  const rows = await db
    .selectDistinct({ ticketId: activity.ticketId })
    .from(activity)
    .where(and(eq(activity.kind, REMERGE_PENDING_KIND), gte(activity.at, new Date(at.getTime() - 2 * REMERGE_PENDING_MS))));
  let ended = 0;
  for (const r of rows) {
    if (!r.ticketId) continue;
    const p = await openPending(db, r.ticketId);
    if (!p) continue;
    const state = await pendingState(db, r.ticketId, p, at);
    if (state === "pending") continue;
    const [t] = await db.select({ companyId: tickets.companyId, number: tickets.number, title: tickets.title }).from(tickets).where(eq(tickets.id, r.ticketId));
    if (!t) continue;
    await record(db, { companyId: t.companyId, ticketId: r.ticketId, kind: REMERGE_ENDED_KIND, summary: `No longer keeps its place in the merge line (${state})`, detail: { state }, at });
    ended++;
    if (state === "returned") continue;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const a = { ref: ticketRef(c?.prefix, t.number), title: t.title };
    const yielded = p.detail.yielded ?? [];
    if (yielded.length) {
      const gone = await db
        .delete(ticketDependencies)
        .where(and(eq(ticketDependencies.blockerTicketId, r.ticketId), inArray(ticketDependencies.blockedTicketId, yielded)))
        .returning({ blocked: ticketDependencies.blockedTicketId });
      for (const g of gone) if (g.blocked) await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId: g.blocked, author: "system", text: `No longer waits: ${remergeEndedNote(a, state)} Its merge starts again by itself; nothing to do.` });
    }
    await tellCeo(t.companyId, `Merge line: ${remergeEndedNote(a, state)} It was sent back for a clash with main (${p.detail.reason}) and kept its place since ${p.at.toISOString().slice(11, 16)} UTC. If it should still go first, add waits-on links by hand.`).catch(() => undefined);
  }
  return ended;
}
