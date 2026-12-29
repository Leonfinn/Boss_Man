/**
 * DR-085 (BOS-3248): the hand-over deadline kinds of the stuck-work ledger (design classes B, E and H, BOS-3232 section 4
 * and 10). Each kind is a rule in the shape of stuck-ledger.ts EXPECT_RULES, with no exemptions: the only thing that meets a
 * deadline is the thing it expects (a run, a verdict, a move, a new date), never "the reviewer is busy" or "an agent has a
 * check booked". A ticket in Watching is the one standing exception: that wait is by design (DR-080), so every kind says
 * it is met for it (stuck-ledger-guard.test.ts runs every kind over a watching ticket).
 *
 * The rules live here so stuck-ledger.ts stays small; it adds them to EXPECT_RULES and calls `startHandoverKinds` in its pass.
 * Rows are started by that reconcile from stored rows only (a state move's activity row, a review request's createdAt, an
 * answered card's answeredAt), so a crash or a restart between the event and the write loses nothing: the same row is
 * written again on the next pass, and writing it twice is a no-op.
 *
 * This file imports only TYPES from stuck-ledger.ts (no runtime cycle).
 */
import { boardLane, stateWords } from "@boss-man/shared";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, agents, decisions, reviewRequests, runs, ticketReviews, tickets } from "../db/schema.js";
import { APPROVE_MERGE, APPROVE_WORK } from "./decisions.js";
import { openBlockers } from "./ticket-links.js";
import { BOSS_MAN_SEND_BACK } from "./boss-man-moves.js";
import type { ExpectRule } from "./stuck-ledger.js";

export const HANDOVER_KINDS = ["blocked-until-passed", "review-no-verdict", "signed-off-not-in-review", "backwards-move"] as const;
export type HandoverKind = (typeof HANDOVER_KINDS)[number];

/** A deadline a reconcile wants written (stuck-ledger.ts startExpectation does the insert). */
export type StartInput = { companyId: string; kind: HandoverKind; subject: string; ref: unknown; startedAt: Date };

/** How far back a reconcile looks for a start it missed (a crash, a first deploy): older waits are the watchdog's, not new faults. */
const LOOKBACK_MS = 24 * 3_600_000;
const REVIEW_LOOKBACK_MS = 3 * 24 * 3_600_000;

const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const dayAndTime = (d: Date) => `${d.toISOString().slice(0, 10)} ${hhmm(d)}`;

async function ticketOf(db: Db, id: string) {
  // A non-uuid subject (the guard test's stand-in) is no ticket, so it never reaches the uuid column.
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (await db.select().from(tickets).where(eq(tickets.id, id)))[0] ?? null;
}
async function titleOf(db: Db, id: string): Promise<string> {
  const t = await ticketOf(db, id);
  return t ? `"${t.title}"` : "a ticket";
}
/** The assignee when they can act (not paused, not retired); null otherwise, which hands the fault to the CEO. */
async function activeAgent(db: Db, id: string | null | undefined): Promise<{ id: string; name: string } | null> {
  if (!id) return null;
  const [a] = await db.select({ id: agents.id, name: agents.name, paused: agents.paused, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, id));
  return a && !a.paused && !a.retiredAt ? { id: a.id, name: a.name } : null;
}
/** A run on the ticket that started since `since`, or one still live. */
async function runSince(db: Db, ticketId: string, since: Date): Promise<boolean> {
  const [r] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.ticketId, ticketId), sql`(${runs.startedAt} >= ${since} or ${runs.endedAt} is null)`))
    .limit(1);
  return !!r;
}

const STANDING_STATES = ["watching", "done"];
/** The standing answers every kind shares: the ticket is gone, finished, or in Watching (a wait by design). */
function standing(t: Awaited<ReturnType<typeof ticketOf>>): string | null {
  if (!t) return "the ticket is gone";
  if (STANDING_STATES.includes(t.systemState)) return `the ticket is in ${stateWords(t.systemState)}`;
  return null;
}

type ReviewRef = { ticketId: string; reviewerAgentId: string | null; round: number; kind: string };

/**
 * When a review slot was asked: its own createdAt, or, where the CEO ordered the reviews, no earlier than the last verdict
 * of its round (a later slot is asked only then). Read by the start and by `met`, so a renewed ask makes a new row.
 */
async function askedAt(db: Db, req: { id: string; ticketId: string; round: number; createdAt: Date }, reviewOrdered: boolean): Promise<Date> {
  if (!reviewOrdered) return req.createdAt;
  const [last] = await db
    .select({ at: reviewRequests.decidedAt })
    .from(reviewRequests)
    .where(and(eq(reviewRequests.ticketId, req.ticketId), eq(reviewRequests.round, req.round), isNotNull(reviewRequests.decidedAt), ne(reviewRequests.id, req.id)))
    .orderBy(desc(reviewRequests.decidedAt))
    .limit(1);
  return last?.at && last.at > req.createdAt ? last.at : req.createdAt;
}

export const HANDOVER_RULES: Record<HandoverKind, ExpectRule> = {
  // Design 4 class B (B2): a stored re-check date passed (any state, Backlog too: BOS-2997) and 30 minutes later nothing has
  // happened on the ticket. The date is the deadline's start; a new date, a run or any move meets it.
  "blocked-until-passed": {
    dueAfterMin: 30,
    actByMin: 30,
    source: "table",
    closesWhen: "a run has started on the ticket after its re-check date, the ticket has moved, or that date is changed or cleared",
    async met(db, row) {
      const t = await ticketOf(db, row.subject);
      const s = standing(t);
      if (s) return s;
      if (!t!.blockedUntil || t!.blockedUntil.getTime() !== row.startedAt.getTime()) return "its re-check date was changed or cleared";
      if (!(await activeAgent(db, t!.assigneeAgentId))) return t!.assigneeAgentId ? "the assignee cannot act (paused or gone)" : "nobody is assigned to the ticket";
      if (t!.stateChangedAt.getTime() > row.startedAt.getTime()) return "the ticket moved after its date";
      return (await runSince(db, t!.id, row.startedAt)) ? "a run started on the ticket after its date" : null;
    },
    async fixer(db, row) {
      return (await ticketOf(db, row.subject))?.assigneeAgentId ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `blocked-until-passed:${row.subject}`,
    async words(db, row) {
      return `${await titleOf(db, row.subject)} was parked until ${dayAndTime(row.startedAt)}; 30 minutes after that date nobody has run on it or moved it.`;
    },
    ticketOf: async (db, row) => (await ticketOf(db, row.subject))?.id ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4 class B (B7): a review slot was asked and 2 hours later has no verdict. No busy-reviewer exemption: a reviewer who
  // is busy on something else still owes it, and the CEO hears when they do not act.
  "review-no-verdict": {
    dueAfterMin: 120,
    actByMin: 30,
    source: "table",
    closesWhen: "the review's verdict is given or the ticket has left Review (a run alone does not close it)",
    async met(db, row) {
      const ref = row.subjectRef as Partial<ReviewRef>;
      const [req] = /^[0-9a-f-]{36}$/i.test(row.subject) ? await db.select().from(reviewRequests).where(eq(reviewRequests.id, row.subject)) : [];
      if (!req) return "that review slot is gone";
      if (req.status !== "pending") return `the review is ${req.status.replace("_", " ")}`;
      const t = await ticketOf(db, req.ticketId);
      const s = standing(t);
      if (s) return s;
      if (t!.systemState !== "review") return `the ticket is ${boardLane({ systemState: t!.systemState }).words}, not in review`;
      if (t!.checkHoldAt) return "the ticket is still being checked, so no review is open";
      if (t!.reviewHeldAt) return "the ticket is held before review, so no review is open";
      const ordered = Array.isArray(t!.reviewOrder) && t!.reviewOrder.length > 0;
      if ((await askedAt(db, req, ordered)).getTime() > row.startedAt.getTime()) return "the review was asked again later (a newer deadline covers it)";
      if (ref.round !== undefined && ref.round !== req.round) return "a newer review round replaced it";
      return null;
    },
    async fixer(db, row) {
      const [req] = /^[0-9a-f-]{36}$/i.test(row.subject) ? await db.select().from(reviewRequests).where(eq(reviewRequests.id, row.subject)) : [];
      return (await activeAgent(db, req?.reviewerAgentId))?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `review-no-verdict:${row.subject}`,
    async words(db, row) {
      const ref = row.subjectRef as Partial<ReviewRef>;
      const reviewer = ref.reviewerAgentId ? (await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ref.reviewerAgentId)))[0]?.name : null;
      return `The ${ref.kind ?? "code"} review of ${ref.ticketId ? await titleOf(db, ref.ticketId) : "a ticket"} was asked of ${reviewer ?? "its reviewer"} at ${hhmm(row.startedAt)} and has no verdict 2 hours later.`;
    },
    ticketOf: async (_db, row) => (row.subjectRef as Partial<ReviewRef>).ticketId ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4 class B (B3): the owner signed a ticket off and 10 minutes later it is not in Review (and has not merged). The owner
  // is waiting on it, so this one may always reach them.
  "signed-off-not-in-review": {
    dueAfterMin: 10,
    actByMin: 30,
    source: "table",
    closesWhen: "the ticket is back in Review or has merged, a reviewer has sent it back for changes since the sign-off, or the owner has answered again (a run alone does not close it)",
    async met(db, row) {
      const t = await ticketOf(db, row.subject);
      const s = standing(t);
      if (s) return s;
      if (t!.systemState === "review") return "the ticket is in review";
      if (t!.mergeCommit && t!.mergedAt && t!.mergedAt.getTime() >= row.startedAt.getTime()) return "the ticket merged";
      const [sentBack] = await db
        .select({ id: ticketReviews.id })
        .from(ticketReviews)
        .where(and(eq(ticketReviews.ticketId, t!.id), eq(ticketReviews.verdict, "changes_requested"), gt(ticketReviews.createdAt, row.startedAt)))
        .limit(1);
      if (sentBack) return "the ticket was sent back for changes after the sign-off";
      const [newer] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.status, "answered"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${t!.id}`, gt(decisions.answeredAt, row.startedAt)))
        .limit(1);
      return newer ? "the owner answered again after that sign-off" : null;
    },
    async fixer(db, row) {
      return (await ticketOf(db, row.subject))?.assigneeAgentId ?? null;
    },
    blocksOwner: async () => true,
    faultKey: (row) => `signed-off-not-in-review:${row.subject}`,
    async words(db, row) {
      const t = await ticketOf(db, row.subject);
      return `The owner signed off ${await titleOf(db, row.subject)} at ${hhmm(row.startedAt)}, and 10 minutes later it is ${t ? boardLane({ systemState: t.systemState }).words : "in no state"}, not in review, so it cannot merge.`;
    },
    ticketOf: async (db, row) => (await ticketOf(db, row.subject))?.id ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
  // Design 4 class B (B8): finished work (every review of its round passed) was moved out of Review by someone, with no
  // waits-on link to explain it. A short grace lets a move that is undone at once pass.
  "backwards-move": {
    dueAfterMin: 5,
    actByMin: 30,
    source: "table",
    closesWhen: "the ticket is back in Review or has merged, has a waits-on link, or a reviewer has asked for changes since the move",
    async met(db, row) {
      const t = await ticketOf(db, row.subject);
      const s = standing(t);
      if (s) return s;
      if (t!.systemState === "review") return "the ticket is back in review";
      if (t!.mergeCommit) return "the ticket merged";
      if ((await openBlockers(db, t!.id)).length) return "the ticket now waits on something";
      const [again] = await db
        .select({ id: reviewRequests.id })
        .from(reviewRequests)
        .where(and(eq(reviewRequests.ticketId, t!.id), eq(reviewRequests.status, "changes_requested"), gte(reviewRequests.decidedAt, row.startedAt)))
        .limit(1);
      return again ? "a reviewer asked for changes after the move" : null;
    },
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `backwards-move:${row.subject}`,
    async words(db, row) {
      const ref = row.subjectRef as { from?: string; to?: string };
      return `${await titleOf(db, row.subject)} had every review passed and was moved ${ref.from ?? "out of review"} -> ${ref.to ?? "back"} at ${hhmm(row.startedAt)} with no waits-on link to say why.`;
    },
    ticketOf: async (db, row) => (await ticketOf(db, row.subject))?.id ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
};

/** "blocked-until-passed" starts: every open ticket whose re-check date passed within the look-back (the date is the start). */
async function blockedUntilStarts(db: Db, at: Date): Promise<StartInput[]> {
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, at: tickets.blockedUntil })
    .from(tickets)
    .where(and(isNotNull(tickets.blockedUntil), ne(tickets.systemState, "done"), ne(tickets.systemState, "watching"), lte(tickets.blockedUntil, at), gte(tickets.blockedUntil, new Date(at.getTime() - LOOKBACK_MS))));
  return rows.map((r) => ({ companyId: r.companyId, kind: "blocked-until-passed" as const, subject: r.id, ref: {}, startedAt: r.at! }));
}

/** "review-no-verdict" starts: each pending slot of a ticket in review that is open (not being checked), from when it was asked. */
async function reviewStarts(db: Db, at: Date): Promise<StartInput[]> {
  const rows = await db
    .select({ req: reviewRequests, companyId: tickets.companyId, order: tickets.reviewOrder })
    .from(reviewRequests)
    .innerJoin(tickets, eq(tickets.id, reviewRequests.ticketId))
    .where(and(eq(reviewRequests.status, "pending"), eq(tickets.systemState, "review"), isNull(tickets.checkHoldAt), gte(reviewRequests.createdAt, new Date(at.getTime() - REVIEW_LOOKBACK_MS))));
  const out: StartInput[] = [];
  for (const r of rows) {
    const ordered = Array.isArray(r.order) && r.order.length > 0;
    out.push({ companyId: r.companyId, kind: "review-no-verdict", subject: r.req.id, ref: { ticketId: r.req.ticketId, reviewerAgentId: r.req.reviewerAgentId, round: r.req.round, kind: r.req.kind } satisfies ReviewRef, startedAt: await askedAt(db, r.req, ordered) });
  }
  return out;
}

/** "signed-off-not-in-review" starts: each "Approve and merge" (or "Approve" with no code repo) answer on a risk-review card in the look-back, from when it was answered. */
async function signoffStarts(db: Db, at: Date): Promise<StartInput[]> {
  const cards = await db
    .select({ companyId: decisions.companyId, at: decisions.answeredAt, ticketId: sql<string | null>`${decisions.context}->>'ticketId'` })
    .from(decisions)
    .where(and(eq(decisions.status, "answered"), inArray(decisions.answer, [APPROVE_MERGE, APPROVE_WORK]), sql`${decisions.context}->>'type' = 'risk_review'`, gte(decisions.answeredAt, new Date(at.getTime() - LOOKBACK_MS))));
  return cards.filter((c) => c.at && c.ticketId).map((c) => ({ companyId: c.companyId, kind: "signed-off-not-in-review" as const, subject: c.ticketId!, ref: {}, startedAt: c.at! }));
}

/**
 * "backwards-move" starts: a move out of review by a person or agent (not Boss Man's own step) on a ticket whose round had
 * passed. BOS-4636: Boss Man's own send-backs are recognised by the structured mark on their state row (`detail.source`),
 * not by wording; the old ": Boss Man" summary check stays only so rows written before that mark are still skipped.
 */
async function backwardsStarts(db: Db, at: Date): Promise<StartInput[]> {
  const moves = await db
    .select({ ticketId: activity.ticketId, companyId: activity.companyId, summary: activity.summary, at: activity.at })
    .from(activity)
    .where(
      and(
        eq(activity.kind, "state"),
        sql`${activity.summary} ~ '^review -> (in_progress|ready|backlog)'`,
        sql`coalesce(${activity.detail}->>'source', '') <> ${BOSS_MAN_SEND_BACK}`,
        sql`${activity.summary} !~ ': Boss Man'`,
        gte(activity.at, new Date(at.getTime() - LOOKBACK_MS)),
      ),
    );
  const out: StartInput[] = [];
  for (const m of moves) {
    if (!m.ticketId) continue;
    const reqs = await db.select({ status: reviewRequests.status, round: reviewRequests.round }).from(reviewRequests).where(eq(reviewRequests.ticketId, m.ticketId));
    const latest = Math.max(0, ...reqs.map((r) => r.round));
    const round = reqs.filter((r) => r.round === latest);
    // Finished = a round exists and every slot passed (approved, overruled or skipped behind a pass).
    if (!round.length || !round.every((r) => ["approved", "overruled", "skipped"].includes(r.status))) continue;
    const to = /^review -> (\w+)/.exec(m.summary)?.[1] ?? "back";
    out.push({ companyId: m.companyId, kind: "backwards-move", subject: m.ticketId, ref: { from: "review", to }, startedAt: m.at });
  }
  return out;
}

/** Everything the hand-over kinds want started this pass, from stored rows only. */
export async function startHandoverKinds(db: Db, at: Date): Promise<StartInput[]> {
  return [...(await blockedUntilStarts(db, at)), ...(await reviewStarts(db, at)), ...(await signoffStarts(db, at)), ...(await backwardsStarts(db, at))];
}
