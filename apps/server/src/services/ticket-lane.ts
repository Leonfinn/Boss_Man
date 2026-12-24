// BOS-3711: one server function works out a ticket's lane facts — whether it waits on the owner and which review sub-stage
// it is in — so the Board, the Dashboard, the ticket page's data and the waits-on links cannot disagree about the same
// ticket. Before this, work.ts, planning.ts, dashboard.ts and Ticket.tsx each kept a copy of the rule, and they drifted:
// a ticket held before review, a review with no reviewer, a CEO-tier card and a signed-off merge each read differently.
import type { ReviewStage } from "@boss-man/shared";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, reviewRequests, ticketDependencies, tickets } from "../db/schema.js";
import { hiddenWhileRechecked } from "./card-validity.js";
import { heldBeforeReviewLine } from "./overlap-hold.js";
import { passedReviewTickets } from "./review-kinds.js";
import { heldTicketIds } from "./review-holds.js";
import { derivedSignoff } from "./signoff.js";

/** The ticket fields the lane facts read. A full ticket row satisfies this. */
export type LaneTicket = Pick<typeof tickets.$inferSelect, "id" | "systemState" | "companyId" | "projectId" | "risk" | "checkHoldAt" | "reviewHeldAt" | "pullRequestUrl">;

export type TicketLaneFacts = {
  /** The ticket's next step is the owner's (a sign-off, an owner card, or a review nobody can take). */
  waitingOnOwner: boolean;
  /** For a review ticket that is not the owner's: which sub-stage it is in; null otherwise. */
  reviewStage: ReviewStage | null;
  /** The open sign-off card the ticket waits on, if any. */
  waitingDecisionId: string | null;
  /** The open card (owner question or non-review sign-off) that makes it wait on the owner. */
  askedId: string | null;
  /** A review with no reviewer, or with no open review at all: nobody else can approve it. */
  noReviewer: boolean;
  /** The Board's line for work held before review, or null when it is not held. */
  heldBeforeReview: string | null;
  /** Who approved it when it waits on the owner's sign-off. */
  approvedBy: string | null;
  /** The owner card's question when it waits on one. */
  ownerQuestion: string | null;
  /** The agent re-checking a card the ticket waits on (BOS-1193), or null. */
  recheckingBy: string | null;
  /** Its quick check is queued or running, so no reviewer is asked yet. */
  beingChecked: boolean;
  /** A reviewer's open hold (BOS-808). */
  hasOpenHold: boolean;
};

const EMPTY: TicketLaneFacts = {
  waitingOnOwner: false,
  reviewStage: null,
  waitingDecisionId: null,
  askedId: null,
  noReviewer: false,
  heldBeforeReview: null,
  approvedBy: null,
  ownerQuestion: null,
  recheckingBy: null,
  beingChecked: false,
  hasOpenHold: false,
};

/**
 * The one lane rule. Given any tickets (a Board's rows, the Dashboard's recent list, a ticket page's blocker list or one
 * ticket), returns each one's owner wait and review sub-stage.
 *
 * `mergingIds` lets the Board pass the merges it is running in memory; other callers leave it out and get "merging" for
 * approved work, a pull request or a passed review.
 */
export async function ticketLaneFacts(
  db: Db,
  rows: LaneTicket[],
  opts: { mergingIds?: Set<string> } = {},
): Promise<Map<string, TicketLaneFacts>> {
  const out = new Map<string, TicketLaneFacts>(); // not state: built and returned for this call only
  if (!rows.length) return out;
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  const ids = unique.map((r) => r.id);
  const reviewRows = unique.filter((r) => r.systemState === "review");
  const reviewIds = reviewRows.map((r) => r.id);

  // Cards a ticket waits on: only the open ones matter.
  const decisionDeps = await db
    .select({ blockedTicketId: ticketDependencies.blockedTicketId, blockerDecisionId: ticketDependencies.blockerDecisionId })
    .from(ticketDependencies)
    .where(and(inArray(ticketDependencies.blockedTicketId, ids), isNotNull(ticketDependencies.blockerDecisionId)));
  const decisionIds = [...new Set(decisionDeps.map((d) => d.blockerDecisionId!))];
  const openDecisions = decisionIds.length
    ? await db
        .select({ id: decisions.id, question: decisions.question, tier: decisions.tier, staleAt: decisions.staleAt, recheckStage: decisions.recheckStage, context: decisions.context, raisedByAgentId: decisions.raisedByAgentId })
        .from(decisions)
        .where(and(inArray(decisions.id, decisionIds), eq(decisions.status, "open")))
    : [];
  const signoffs = new Map(openDecisions.filter((d) => (d.context as { type?: string }).type === "risk_review").map((d) => [d.id, (d.context as { reviewer?: string }).reviewer ?? null] as const));
  const openOwnerCards = openDecisions.filter((d) => d.tier === "owner");
  const hiddenCards = await hiddenWhileRechecked(db, openOwnerCards);
  const rechecking = new Map<string, string>(); // not state: built and returned for this call only
  if (hiddenCards.size) {
    const idsRaised = openOwnerCards.filter((d) => hiddenCards.has(d.id) && d.raisedByAgentId).map((d) => d.raisedByAgentId!);
    const names = new Map((idsRaised.length ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, idsRaised)) : []).map((a) => [a.id, a.name] as const));
    for (const d of openOwnerCards) if (hiddenCards.has(d.id)) rechecking.set(d.id, (d.raisedByAgentId && names.get(d.raisedByAgentId)) || "the agent");
  }
  const questions = new Map(openOwnerCards.filter((d) => !signoffs.has(d.id) && !hiddenCards.has(d.id)).map((d) => [d.id, d.question] as const));

  // Review rows: who can take it, who has passed it, what holds it.
  const requestRows = reviewIds.length
    ? await db.select({ ticketId: reviewRequests.ticketId, status: reviewRequests.status, reviewerAgentId: reviewRequests.reviewerAgentId }).from(reviewRequests).where(inArray(reviewRequests.ticketId, reviewIds))
    : [];
  const unreviewed = new Set(requestRows.filter((r) => r.status === "pending" && !r.reviewerAgentId).map((r) => r.ticketId));
  const pendingAny = new Set(requestRows.filter((r) => r.status === "pending" || r.status === "approved").map((r) => r.ticketId));

  // BOS-503 / DR-021: an owed sign-off still waiting on the owner, from the facts (not only an open card).
  const signoffWaiting = new Map<string, string>(); // not state: built and returned for this call only
  for (const r of reviewRows) {
    const d = await derivedSignoff(db, r as typeof tickets.$inferSelect);
    if (d.state === "waiting") signoffWaiting.set(r.id, d.reviewer);
  }

  const withPr = new Set(reviewRows.filter((r) => r.pullRequestUrl).map((r) => r.id));
  const beingChecked = new Set(reviewRows.filter((r) => r.checkHoldAt).map((r) => r.id));

  // BOS-3884: finished work held before review (same files) has no review open on purpose; the hold record names its blocker.
  const companyIds = [...new Set(unique.map((r) => r.companyId))];
  const companyRows = companyIds.length ? await db.select({ id: companies.id, prefix: companies.ticketPrefix }).from(companies).where(inArray(companies.id, companyIds)) : [];
  const prefixes = new Map(companyRows.map((c) => [c.id, c.prefix] as const));
  const heldBeforeReview = new Map<string, string>(); // not state: built and returned for this call only
  for (const r of reviewRows) {
    if (!r.reviewHeldAt || r.checkHoldAt) continue;
    const line = await heldBeforeReviewLine(db, r.id, prefixes.get(r.companyId) ?? null);
    if (line) heldBeforeReview.set(r.id, line);
  }

  const passed = await passedReviewTickets(db, reviewIds);
  const holds = await heldTicketIds(db, reviewIds);
  for (const id of reviewIds) {
    const hasOpenSignoffCard = decisionDeps.some((d) => d.blockedTicketId === id && d.blockerDecisionId && signoffs.has(d.blockerDecisionId));
    // A review with no reviewer, or with no open review at all, or with no card and no sign-off, waits on the owner.
    if (!beingChecked.has(id) && !heldBeforeReview.has(id) && !pendingAny.has(id) && !withPr.has(id) && !signoffWaiting.has(id) && !hasOpenSignoffCard) unreviewed.add(id);
  }

  for (const r of unique) {
    const id = r.id;
    const deps = decisionDeps.filter((d) => d.blockedTicketId === id);
    const waitingDecisionId = r.systemState === "review" ? (deps.find((d) => d.blockerDecisionId && signoffs.has(d.blockerDecisionId))?.blockerDecisionId ?? null) : null;
    // A sign-off still open on a ticket no longer in review (moved, blocked) must not vanish from the owner's lane.
    const askedId =
      r.systemState === "done"
        ? null
        : (deps.find((d) => d.blockerDecisionId && (questions.has(d.blockerDecisionId) || (r.systemState !== "review" && signoffs.has(d.blockerDecisionId))))?.blockerDecisionId ?? null);
    const waitingOnOwner = !!waitingDecisionId || signoffWaiting.has(id) || unreviewed.has(id) || !!askedId;
    const hasOpenHold = holds.has(id);
    const reviewStage: ReviewStage | null =
      r.systemState !== "review" || waitingOnOwner
        ? null
        : beingChecked.has(id)
          ? "checking"
          : heldBeforeReview.has(id)
            ? "held_before_review"
            : hasOpenHold
              ? "held"
              : passed.has(id) || withPr.has(id) || !!opts.mergingIds?.has(id)
                ? "merging"
                : "awaiting_review";
    const recheckId = deps.find((d) => d.blockerDecisionId && rechecking.has(d.blockerDecisionId))?.blockerDecisionId ?? null;
    out.set(id, {
      waitingOnOwner,
      reviewStage,
      waitingDecisionId,
      askedId,
      noReviewer: unreviewed.has(id),
      heldBeforeReview: heldBeforeReview.get(id) ?? null,
      approvedBy: waitingDecisionId ? (signoffs.get(waitingDecisionId) ?? null) : (signoffWaiting.get(id) ?? null),
      ownerQuestion: askedId ? (questions.get(askedId) ?? "Waiting for your sign-off.") : null,
      recheckingBy: recheckId ? (rechecking.get(recheckId) ?? null) : null,
      beingChecked: beingChecked.has(id),
      hasOpenHold,
    });
  }
  return out;
}

/** The lane facts for one id, or the neutral facts when it was not in the set. */
export function factsOf(map: Map<string, TicketLaneFacts>, id: string): TicketLaneFacts {
  return map.get(id) ?? EMPTY;
}
