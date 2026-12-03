// Whether a run changed anything (BOS-3441, design BOS-3438 section 9.1). A wake reason whose runs change nothing
// 9 times in 10 is a check, and a check moves into code; this is the evidence for that rule. The flag is worked out once,
// when the run ends, from the records the run left on the board: a ticket moved, a reply, a nudge, a card raised or
// answered, a commit, a wiki write, a check requested, a review given, a plan or file attached.
import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, checkJobs, decisions, nudges, ownerChatMessages, reviewRequests, runs, ticketArtifacts, ticketMessages, tickets, watchdogActions, wikiRevisions } from "../db/schema.js";

/** What a run did, named by the record that shows it. */
export type RunChange =
  | "reply"
  | "chat_reply"
  | "wiki_write"
  | "artifact"
  | "scrum_master_action"
  | "ticket_move"
  | "ticket_created"
  | "nudge"
  | "card_raised"
  | "card_answered"
  | "check_request"
  | "review"
  | "commit";

/**
 * Activity kinds an agent's own act leaves, with the agent on the row. "state" is a ticket move (ticket-moves.ts),
 * "assigned" a reassignment, "ticket_created" a new ticket. A "message" row is also a reply, but the ticket message
 * itself (keyed by the run) says so more exactly, so it is not counted here.
 */
const ACTIVITY_CHANGES: Array<{ kind: string; change: RunChange }> = [
  { kind: "state", change: "ticket_move" },
  { kind: "assigned", change: "ticket_move" },
  { kind: "ticket_created", change: "ticket_created" },
];

/**
 * The first thing the run changed, or null when its records show nothing. Records that carry the run's id are matched
 * on it. The rest (a ticket move, a nudge, a card, a check request, a review, a commit) carry only the agent and a time,
 * so they count when they were made at or after the run started: this runs at the run's end, so nothing later exists
 * yet. A run that overlaps another run of the same agent can be given that run's changes; the flag is a measure over
 * many runs, not a proof for one.
 */
export async function runChange(db: Db, runId: string): Promise<RunChange | null> {
  const [run] = await db.select({ companyId: runs.companyId, agentId: runs.agentId, ticketId: runs.ticketId, startedAt: runs.startedAt }).from(runs).where(eq(runs.id, runId));
  if (!run) return null;
  const since = run.startedAt;
  const agentId = run.agentId;

  // Records keyed by the run.
  const [reply] = await db.select({ id: ticketMessages.id }).from(ticketMessages).where(and(eq(ticketMessages.runId, runId), eq(ticketMessages.author, "agent"))).limit(1);
  if (reply) return "reply";
  const [chat] = await db.select({ id: ownerChatMessages.id }).from(ownerChatMessages).where(and(eq(ownerChatMessages.runId, runId), eq(ownerChatMessages.role, "assistant"))).limit(1);
  if (chat) return "chat_reply";
  const [wiki] = await db.select({ id: wikiRevisions.id }).from(wikiRevisions).where(eq(wikiRevisions.runId, runId)).limit(1);
  if (wiki) return "wiki_write";
  const [artifact] = await db.select({ id: ticketArtifacts.id }).from(ticketArtifacts).where(eq(ticketArtifacts.runId, runId)).limit(1);
  if (artifact) return "artifact";
  const [watchdog] = await db.select({ id: watchdogActions.id }).from(watchdogActions).where(eq(watchdogActions.actorRunId, runId)).limit(1);
  if (watchdog) return "scrum_master_action";

  if (agentId) {
    for (const { kind, change } of ACTIVITY_CHANGES) {
      // The company and the time lead, so this reads the activity_company_at index over the run's own span, not the whole table.
      const [row] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.companyId, run.companyId), gte(activity.at, since), eq(activity.agentId, agentId), eq(activity.kind, kind))).limit(1);
      if (row) return change;
    }
    const [nudge] = await db.select({ id: nudges.id }).from(nudges).where(and(eq(nudges.fromAgentId, agentId), eq(nudges.dropped, false), gte(nudges.createdAt, since))).limit(1);
    if (nudge) return "nudge";
    // A permission card is the run asking to be let do something, not something it did.
    const [raised] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.raisedByAgentId, agentId), sql`${decisions.kind} <> 'permission'`, gte(decisions.createdAt, since))).limit(1);
    if (raised) return "card_raised";
    const [answered] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(isNotNull(decisions.answeredAt), gte(decisions.answeredAt, since), sql`${decisions.context}->'settled'->>'agentId' = ${agentId}`))
      .limit(1);
    if (answered) return "card_answered";
    const [check] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.requestedBy, agentId), gte(checkJobs.queuedAt, since))).limit(1);
    if (check) return "check_request";
    const [review] = await db.select({ id: reviewRequests.id }).from(reviewRequests).where(and(eq(reviewRequests.reviewerAgentId, agentId), isNotNull(reviewRequests.decidedAt), gte(reviewRequests.decidedAt, since))).limit(1);
    if (review) return "review";
  }
  // A commit: the sweep saw the ticket's branch head change after the run began.
  if (run.ticketId) {
    const [moved] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, run.ticketId), isNotNull(tickets.progressHead), isNotNull(tickets.progressAt), gte(tickets.progressAt, since))).limit(1);
    if (moved) return "commit";
  }
  return null;
}

/**
 * Sets `runs.changed_anything` for a run that has just ended, once: a later end event for the same run (a runner's
 * resend) keeps the first reading.
 */
export async function recordRunChange(db: Db, runId: string): Promise<void> {
  const [row] = await db.select({ changedAnything: runs.changedAnything }).from(runs).where(eq(runs.id, runId));
  if (!row || row.changedAnything !== null) return;
  const changed = (await runChange(db, runId)) !== null;
  // Only while still unread, so two end paths racing keep the first reading.
  await db.update(runs).set({ changedAnything: changed }).where(and(eq(runs.id, runId), isNull(runs.changedAnything)));
}

/**
 * The reading is a statistic, so it must never decide whether a run ends (BOS-3441, infra review). Call this after the
 * end-of-run transaction has committed, on the plain handle: a failure here (a lock wait, a statement timeout) leaves
 * the run with no reading, which the summary already counts as "unread", and loses nothing else. Never throws.
 */
export async function recordRunChangeAfterEnd(db: Db, runId: string): Promise<void> {
  try {
    await recordRunChange(db, runId);
  } catch (err) {
    console.warn(`run ${runId}: could not read whether it changed anything: ${err instanceof Error ? err.message : String(err)}`);
  }
}
