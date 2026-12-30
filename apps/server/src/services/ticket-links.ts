// Ticket dependencies (BOS-86 round 12): one guarded writer for every row in `ticket_dependencies`
// and every move it makes. Rounds 8-12 closed one route at a time; this is the data layer, so a new
// tool or service can't reopen the hole by forgetting its own check.
import { and, eq, inArray, sql } from "drizzle-orm";
import { SYSTEM_STATES, criterionText, longWatchIndexes, readCriteria, readVerdicts, unreportedAfterMerge, watchPhrase } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, engagements, projects, tickets, ticketDependencies } from "../db/schema.js";
import { remergePending } from "./merge-line-conflicts.js";
import { reviewTicketWriteRefusal } from "./skill-proposals.js";
import { systemMoveTicket } from "./ticket-transition.js";

export class WorkError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Which field a 409 is about, so the page can offer a reload for it (BOS-905). */
    readonly field?: string,
  ) {
    super(message);
  }
}

/**
 * Whether a ticket blocker has finished for the ticket waiting on it (BOS-989): done always counts; a link
 * that waits "until merged" is also free once the blocker's merge commit is on main.
 */
export function ticketBlockerFinished(d: { ticketState: string | null; mergeCommit: string | null; until: string }): boolean {
  return d.ticketState === "done" || (d.until === "merged" && !!d.mergeCommit);
}

/**
 * BOS-4565: whether a check ticket made for this unmerged build should wait on the build's merge, instead of the build
 * waiting on the check. Only a build that will get a merge commit: a noCode ticket, or one in a project with no repo,
 * closes its after-merge step with none (merge-attempt closeAfterMerge(t, null)), so a check -> build "until merged"
 * link would never clear while the build can't close before the check reports. Those keep build -> check until done;
 * mergeWaits ignores that link, so it never holds a merge either way.
 */
export async function checkWaitsOnBuildMerge(db: Db, build: { mergeCommit: string | null; noCode: boolean; projectId: string }): Promise<boolean> {
  if (build.mergeCommit || build.noCode) return false;
  const [p] = await db.select({ repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, build.projectId));
  return !!p?.repoUrl;
}

/**
 * BOS-3568: of these blocker tickets, the ones a link "until merged" still waits for although they have a merge commit:
 * merged once, approved again and not landed again (remergePending, BOS-3414). For the screens that judge many links
 * from loaded rows (the Board, the ticket page) so they agree with openBlockers. Only merged, not-done rows are read.
 */
export async function remergingBlockers(db: Db, blockers: Array<{ id: string; systemState: string | null; mergeCommit: string | null; mergedAt: Date | null }>): Promise<Set<string>> {
  // not state: a local built and returned per call.
  const out = new Set<string>();
  for (const b of blockers) if (b.mergeCommit && b.systemState !== "done" && (await remergePending(db, b.id, b.mergedAt))) out.add(b.id);
  return out;
}

/** BOS-3568: ticketBlockerFinished, with a blocker in `remerging` (remergingBlockers) still open on a link "until merged". */
export function linkFinished(d: { blockerId: string | null; ticketState: string | null; mergeCommit: string | null; until: string }, remerging: Set<string>): boolean {
  if (!ticketBlockerFinished(d)) return false;
  return !(d.ticketState !== "done" && d.until === "merged" && !!d.blockerId && remerging.has(d.blockerId));
}

export { ticketBlockerOpenSql } from "./blocker-sql.js";

/**
 * BOS-3999: for each ticket in `ticketIds`, when its latest finished ticket blocker stopped holding it (absent if it
 * has no finished ticket blockers). `until = 'merged'` with `mergedAt` uses `mergedAt`; `until = 'merged'` with
 * `mergeCommit` set and `mergedAt` still null on a non-done blocker is in the mid-merge window (merge-attempt.ts writes
 * `mergeCommit` before `closeAfterMerge` sets `mergedAt` and releases dependents), so `now`; otherwise `stateChangedAt`.
 */
export async function lastBlockerFinishedAt(db: Db, ticketIds: string[], now: Date): Promise<Map<string, Date>> {
  // not state: a local built and returned per call.
  const out = new Map<string, Date>();
  if (!ticketIds.length) return out;
  const rows = await db
    .select({
      blockedId: ticketDependencies.blockedTicketId,
      until: ticketDependencies.until,
      state: tickets.systemState,
      mergeCommit: tickets.mergeCommit,
      mergedAt: tickets.mergedAt,
      stateChangedAt: tickets.stateChangedAt,
    })
    .from(ticketDependencies)
    .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
    .where(inArray(ticketDependencies.blockedTicketId, ticketIds));
  for (const r of rows) {
    if (!ticketBlockerFinished({ ticketState: r.state, mergeCommit: r.mergeCommit, until: r.until })) continue;
    const at =
      r.until === "merged" && r.mergeCommit && r.mergedAt
        ? r.mergedAt
        : r.until === "merged" && r.mergeCommit && r.state !== "done"
          ? now
          : r.stateChangedAt;
    const prev = out.get(r.blockedId);
    if (!prev || at.getTime() > prev.getTime()) out.set(r.blockedId, at);
  }
  return out;
}

/** BOS-3480: the longest an "until done" reason may be, and the one place the refusal reads. */
export const UNTIL_REASON_MAX = 240;

/** BOS-3480: the refusal for an "until done" link to a ticket with a long after-merge watch and no reason, or null. */
export async function doneLinkRefusal(db: Db, blockerTicketId: string, until: "merged" | "done" | undefined, reason: string | null | undefined): Promise<string | null> {
  if (until !== "done" || reason?.trim()) return null;
  const watch = await afterMergeWatchOn(db, blockerTicketId);
  return watch ? `That ticket has an after-merge watch ("${watch}"), so waiting on it until done holds this ticket for the whole watch. Wait until merged (the default) instead, or if the wait must last until done, give an until reason: one line on why.` : null;
}

/**
 * BOS-3480: the watch that keeps a ticket from being done long after it merges, or null. A ticket not done whose own
 * after-merge criteria name a watch of a day or more (or a future event) and have no reported result yet; a check ticket
 * (checksTicketId) is its watch, so any criterion of it that names one counts. Waiting on it "until done" holds the
 * waiting ticket for the whole watch, which is almost never what "after this lands" means (the Gemini plan sat behind a
 * 7-day watch on 3 Dec).
 */
export async function afterMergeWatchOn(db: Db, ticketId: string): Promise<string | null> {
  const [t] = await db.select({ state: tickets.systemState, criteria: tickets.acceptanceCriteria, note: tickets.stateNote, checks: tickets.checksTicketId }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.state === "done") return null;
  const criteria = readCriteria(t.criteria);
  const verdicts = readVerdicts(criteria, t.note);
  const open = (i: number) => !verdicts[i]?.verdict;
  const hits = t.checks ? criteria.flatMap((c, i) => (watchPhrase(criterionText(c)) && open(i) ? [i] : [])) : longWatchIndexes(criteria).filter(open);
  return hits.length ? (watchPhrase(criterionText(criteria[hits[0]!]!)) ?? "a watch") : null;
}

/**
 * BOS-4632: leaves out a link from a build to its own check (the blocker's checksTicketId is the waiting ticket). For a
 * query on ticketDependencies that joins `tickets` as the blocker; rows with no blocker ticket are kept. A build that
 * gets no merge commit (noCode, no repo: checkWaitsOnBuildMerge) links to its checks until done, but a check can only
 * report on the finished build. So the link is a record (the Board, the ticket page, and the release when the check
 * closes), never a reason to hold the build or to leave its developer asleep. The build's done is held by the criterion
 * the check reports on (set_ticket_state), not by this link.
 */
export const notOwnCheck = sql`${tickets.checksTicketId} is distinct from ${ticketDependencies.blockedTicketId}`;

/** `number` is the blocker ticket's number (tickets only), so a note can name it by reference (BOS-3663); `ticketId` is its id (BOS-4177). */
export type OpenBlocker = { kind: "ticket" | "engagement" | "decision"; title: string | null; number?: number | null; ticketId?: string | null };

/**
 * What still holds a ticket (BOS-1458): the one answer for starting it, blocking it, waking an urgent one
 * and creating it. A blocker ticket is free by `ticketBlockerFinished` (merged counts when the link waits
 * until merged); an engagement is open until signed off; a decision is open until answered. The ticket's own checks
 * never count (`notOwnCheck`).
 */
export async function openBlockers(db: Db, ticketId: string): Promise<OpenBlocker[]> {
  return (await openBlockersForTickets(db, [ticketId])).get(ticketId) ?? [];
}

/** BOS-5074: openBlockers for many tickets in one query, so a Board read does not ask once per unstarted task. */
export async function openBlockersForTickets(db: Db, ticketIds: string[]): Promise<Map<string, OpenBlocker[]>> {
  const out = new Map<string, OpenBlocker[]>(); // not state: local to this call
  if (!ticketIds.length) return out;
  const deps = await db
    .select({ blockedId: ticketDependencies.blockedTicketId, blockerId: ticketDependencies.blockerTicketId, mergedAt: tickets.mergedAt, ticketState: tickets.systemState, ticketTitle: tickets.title, ticketNumber: tickets.number, mergeCommit: tickets.mergeCommit, until: ticketDependencies.until, engagementStatus: engagements.status, decisionStatus: decisions.status })
    .from(ticketDependencies)
    .leftJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
    .leftJoin(engagements, eq(engagements.id, ticketDependencies.blockerEngagementId))
    .leftJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
    .where(and(inArray(ticketDependencies.blockedTicketId, ticketIds), notOwnCheck));
  for (const d of deps) {
    const open = out.get(d.blockedId) ?? [];
    if (d.ticketState && !ticketBlockerFinished(d)) open.push({ kind: "ticket", title: d.ticketTitle, number: d.ticketNumber, ticketId: d.blockerId });
    // BOS-3414: a blocker that merged once, was reopened and approved again has not made the merge a same-file hold waits
    // for: its stored merge commit is the old one. The hold (overlap-hold.ts) and this lift read the same line, so a held
    // ticket is not released, re-opened for review and held again every minute while the blocker sits in the train.
    else if (d.ticketState && d.ticketState !== "done" && d.until === "merged" && d.blockerId && (await remergePending(db, d.blockerId, d.mergedAt))) open.push({ kind: "ticket", title: d.ticketTitle, number: d.ticketNumber, ticketId: d.blockerId });
    else if (d.engagementStatus && d.engagementStatus !== "signed_off") open.push({ kind: "engagement", title: null });
    else if (d.decisionStatus === "open") open.push({ kind: "decision", title: null });
    if (open.length) out.set(d.blockedId, open);
  }
  return out;
}

/** The open cards that name this ticket (a plan card, a permission card or a question), linked or not. */
export async function openCardIds(db: Db, ticketId: string): Promise<string[]> {
  const rows = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'ticketId' = ${ticketId}`));
  return rows.map((r) => r.id);
}

/** True when the ticket has merged and still has after-merge criteria without a reported pass or fail. */
export async function mergedAwaitingChecks(db: Db, ticketId: string): Promise<boolean> {
  const [t] = await db.select({ mergeCommit: tickets.mergeCommit, criteria: tickets.acceptanceCriteria, note: tickets.stateNote }).from(tickets).where(eq(tickets.id, ticketId));
  return !!t?.mergeCommit && unreportedAfterMerge(t.criteria, t.note).length > 0;
}

export type BlockedHold = { kind: "date" | "blocker" | "card" | "go_live" | "merged_watch" | "check_watch" };

/**
 * DR-061 Q2a, the one answer to "is this ticket held in Blocked?" (BOS-1532): what Blocked accepts on the way in
 * and what it must keep on the way out are the same list. Held while any of these is true: a "blocked until" time
 * still ahead; an open blocker (`openBlockers`); an open card naming the ticket, linked or not; a go-live wait (a merged
 * ticket not yet live; once it is live its after-merge checks hold nothing, R36). An empty list means nothing holds it.
 *
 * `blockedUntil` is the date to judge: pass the one being set on the way in (null for none); leave it out to read
 * the stored one. A date that has passed holds nothing. A state note that says "parked" is not a hold here: the
 * scheduler's release tells the assignee about it and leaves the ticket where it is (BOS-742).
 */
export async function blockedHolds(db: Db, ticketId: string, opts: { now?: Date; blockedUntil?: Date | null; watching?: boolean } = {}): Promise<BlockedHold[]> {
  const at = opts.now ?? new Date();
  const [t] = await db.select({ blockedUntil: tickets.blockedUntil, goLiveWait: tickets.goLiveWait, mergeCommit: tickets.mergeCommit, criteria: tickets.acceptanceCriteria, note: tickets.stateNote, checksTicketId: tickets.checksTicketId, watchingFor: tickets.watchingFor }).from(tickets).where(eq(tickets.id, ticketId));
  const until = opts.blockedUntil !== undefined ? opts.blockedUntil : (t?.blockedUntil ?? null);
  const holds: BlockedHold[] = [];
  if (until && until.getTime() > at.getTime()) holds.push({ kind: "date" });
  if ((await openBlockers(db, ticketId)).length) holds.push({ kind: "blocker" });
  if ((await openCardIds(db, ticketId)).length) holds.push({ kind: "card" });
  // R36 (BOS-1679): a merged ticket's after-merge checks hold it only until it is live (the go-live wait, which wakes the
  // assignee). After that nothing ends such a hold, so a ticket whose checks need someone must link them or use a date.
  if (t?.goLiveWait) holds.push({ kind: "go_live" });
  // BOS-1907: BOS-1905 group 2. A merged ticket with after-merge criteria still unreported is held ("Merged, watching"):
  // it waits for its live check or watch, so Blocked needs no made-up date, link or card for it (R36 no longer refuses it).
  // DR-080 (BOS-3108): set_ticket_state no longer accepts Blocked for these two (mergedOrChecksMerged refuses first);
  // they stay here only so a Blocked row from before is never released to Ready: the watching sweep moves it to Watching.
  if (t?.mergeCommit && unreportedAfterMerge(t.criteria, t.note).length > 0) holds.push({ kind: "merged_watch" });
  // BOS-2967: a check ticket never merges, so once the build it checks has merged its watch is its hold (DR-080: with or
  // without watching_for, since Boss Man moves it to Watching).
  if (t && !t.mergeCommit && t.checksTicketId) {
    const [p] = await db.select({ mergeCommit: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, t.checksTicketId));
    if (p?.mergeCommit) holds.push({ kind: "check_watch" });
  }
  return holds;
}

/** Who is asking for the link: an agent's run, or the system acting on its own (loop guards, risk sign-off). */
export type LinkActor = { type: "agent"; agentId: string | null } | { type: "system" };

/** BOS-4383: who made a waits-on link. Only Boss Man's own hold origins are ever cleaned up by the hold sweeps. */
export const LINK_ORIGIN_MANUAL = "manual";
export const LINK_ORIGIN_OVERLAP_HOLD = "overlap_hold";
export const LINK_ORIGIN_REMERGE_HOLD = "remerge_hold";
export type TicketLinkOrigin = typeof LINK_ORIGIN_MANUAL | typeof LINK_ORIGIN_OVERLAP_HOLD | typeof LINK_ORIGIN_REMERGE_HOLD;

export type DependencyWrite = {
  companyId: string;
  blockedTicketId: string;
  blockerTicketId?: string | null;
  blockerDecisionId?: string | null;
  blockerEngagementId?: string | null;
  actor: LinkActor;
  /** For a ticket blocker: finished when it is merged or when it is done (BOS-989). BOS-3480: default merged, for every tool. */
  until?: "merged" | "done";
  /** BOS-3480: one line on why an "until done" link is needed; required for a blocker with an after-merge watch of a day or more. */
  untilReason?: string | null;
  /** Move the blocked ticket to blocked in the same call (a decision or a loop guard holding it). */
  hold?: boolean;
  /** BOS-4383: who made the link; default manual (a person or agent), unless a hold names its own origin. */
  origin?: TicketLinkOrigin;
  now?: () => Date;
};

/** Refuses when this ticket is an open skill-review task and the agent isn't the reviewer assigned to it. */
async function refuseReviewWrite(db: Db, companyId: string, ticketId: string, agentId: string | null) {
  const refusal = await reviewTicketWriteRefusal(db, companyId, ticketId, agentId);
  if (refusal) throw new WorkError(403, refusal);
}

/** Both ends of the link are checked: attaching anything to a review task, or making it wait, is a write. */
async function assertLinkAllowed(db: Db, input: DependencyWrite) {
  if (input.actor.type === "agent") {
    await refuseReviewWrite(db, input.companyId, input.blockedTicketId, input.actor.agentId);
    if (input.blockerTicketId) await refuseReviewWrite(db, input.companyId, input.blockerTicketId, input.actor.agentId);
    return;
  }
  // A system hold must come from the system's own decision. A decision an agent raised is that
  // agent's text, so the agent is the actor and the review gate applies to it (round 12's hole:
  // raise_decision with blocksTicketId aimed at the reviewer's task).
  if (!input.blockerDecisionId) return;
  const [d] = await db.select({ raisedBy: decisions.raisedByAgentId }).from(decisions).where(eq(decisions.id, input.blockerDecisionId));
  if (!d) throw new WorkError(404, "No such decision.");
  await refuseReviewWrite(db, input.companyId, input.blockedTicketId, d.raisedBy);
}

/**
 * The only writer of `ticket_dependencies`. Company-checks both ends, applies the review-task gate,
 * inserts the row and (with `hold`) blocks the waiting ticket. Callers record their own activity.
 */
export async function addTicketDependency(db: Db, input: DependencyWrite) {
  const blockers = [input.blockerTicketId, input.blockerDecisionId, input.blockerEngagementId].filter(Boolean).length;
  if (blockers !== 1) throw new WorkError(422, "Give exactly one blocker: a ticket, a decision or an engagement.");
  const [blocked] = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.id, input.blockedTicketId), eq(tickets.companyId, input.companyId)));
  if (!blocked) throw new WorkError(404, "No such ticket in this company.");
  if (input.blockerTicketId) {
    if (input.blockerTicketId === input.blockedTicketId) throw new WorkError(422, "A ticket can't block itself.");
    const [b] = await db
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(eq(tickets.id, input.blockerTicketId), eq(tickets.companyId, input.companyId)));
    if (!b) throw new WorkError(422, "The blocking ticket must be in the same company. Use an engagement to wait on another company.");
  }
  await assertLinkAllowed(db, input);
  const now = input.now ?? (() => new Date());
  const [dep] = await db
    .insert(ticketDependencies)
    .values({
      blockedTicketId: input.blockedTicketId,
      blockerTicketId: input.blockerTicketId ?? null,
      blockerDecisionId: input.blockerDecisionId ?? null,
      blockerEngagementId: input.blockerEngagementId ?? null,
      until: input.blockerTicketId ? (input.until ?? "merged") : "done",
      untilReason: input.blockerTicketId && input.until === "done" ? (input.untilReason?.trim() || null) : null,
      origin: input.origin ?? LINK_ORIGIN_MANUAL,
      createdAt: now(),
    })
    .returning();
  if (input.hold) {
    // DR-047 point 3 (BOS-919): an agent's card only blocks work that hasn't been handed in. A ticket in review
    // or done keeps its state; the row above still links the card (the board shows it in Your review), landOnce
    // waits for the card (openHoldingCard), and answering it leaves the ticket where it is, so no new review round.
    // The system's own hold (the stuck-review guard, R49) is left as it was: it stops a review on purpose.
    await systemMoveTicket(db, {
      ticketId: input.blockedTicketId,
      // DR-080: a Watching ticket keeps its state (the link is kept, and the card still shows in Your review).
      from: input.actor.type === "agent" ? ["backlog", "ready", "in_progress", "blocked"] : SYSTEM_STATES.filter((s) => s !== "watching"),
      to: "blocked",
      reason: input.blockerTicketId ? "Boss Man: held by a ticket it depends on" : input.blockerDecisionId ? `Waiting on the owner's card ${input.blockerDecisionId}` : "Boss Man: held by an engagement",
      now: (input.now ?? (() => new Date()))(),
    });
  }
  return dep!;
}

/**
 * Which linked cards hold an approved ticket's merge (BOS-1078). The one rule, used by the merge gate
 * (openHoldingCard) and the Merge queue screen alike, so the screen can never name a card the gate ignores:
 * - the stuck-review guard (`review_loop`), the system's own stop;
 * - an agent's card raised with `holdsMerge` (raise_decision with blocksTicketId and holdsMerge: true): the
 *   raiser said on purpose that it must be answered before the code goes in.
 * Any other card linked to the ticket (a plain question, an owner to-do, an after-merge check, a plan card)
 * stays linked, so it is still in the owner's queue and the Your review lane, but it does not hold the merge:
 * the reviews and the owner's sign-off are the merge's gate (BOS-919 had kept every question as a hold).
 * The owner's sign-off card, a reviewer's hold and the merge's own cards have their own checks. The carried-work
 * card is left out on purpose: Boss Man starts that merge again by itself once the carried ticket lands (BOS-733).
 */
export const holdsMergeSql = sql`(${decisions.context}->>'type' = 'review_loop' or (${decisions.context}->>'type' = 'question' and ${decisions.context}->>'holdsMerge' = 'true'))`;

/**
 * BOS-1755: a ticket's own owner-only question (owner_choice, owner_setup, secret...) that blocks it holds it in
 * "Passed, held" (a merge for a code ticket, closing for a no-code one) until the owner answers it. A plan card and an after-merge card (criterion, steps or setsUp: the owner does those after the code is live) never hold, or the ticket would deadlock.
 */
export const ownerOnlyQuestionSql = sql`(${decisions.context}->>'type' = 'question' and ${decisions.context}->>'ownerOnly' is not null and coalesce(${decisions.context}->>'plan', '') <> 'true' and ${decisions.context}->'criterionIndexes' is null and ${decisions.context}->'steps' is null and ${decisions.context}->'setsUp' is null)`;

/** The ticket's own open owner-only question card that blocks it (ownerOnlyQuestionSql), or null. A ticket can't be closed as completed while one is open. */
export async function openOwnerOnlyCard(db: Db, ticketId: string): Promise<string | null> {
  const [d] = await db
    .select({ id: decisions.id })
    .from(ticketDependencies)
    .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
    .where(and(eq(ticketDependencies.blockedTicketId, ticketId), eq(decisions.status, "open"), ownerOnlyQuestionSql))
    .limit(1);
  return d?.id ?? null;
}

/** An open card that holds this ticket's merge (see holdsMergeSql), or null. A ticket is also held by its own owner-only card. */
export async function openHoldingCard(db: Db, ticketId: string): Promise<string | null> {
  const [d] = await db
    .select({ id: decisions.id })
    .from(ticketDependencies)
    .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
    .where(and(eq(ticketDependencies.blockedTicketId, ticketId), eq(decisions.status, "open"), sql`(${holdsMergeSql} or ${ownerOnlyQuestionSql})`))
    .limit(1);
  return d?.id ?? null;
}
