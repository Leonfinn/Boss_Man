// What a run changed, and of what kind (BOS-3441, BOS-3705; design BOS-3438 section 9.1). A wake reason whose runs change
// nothing 9 times in 10 is a check, and a check moves into code; this is the evidence for that rule. The reading is worked
// out once, when the run ends, from the records the run left on the board:
//   - a record keyed by the run's id (a ticket or chat reply, a wiki write, a file or link attached, a Scrum Master action)
//     is credited to that run, whatever else ran at the same time;
//   - a record that carries only the agent and a time (a ticket move, a nudge, a card, a check request, a review) is
//     credited to the run whose window it falls in: the earliest run of that agent that started at or before it and had not
//     ended by it. Two overlapping runs of one agent therefore never share one record's credit.
// A run whose only records are notes (a ticket reply, a chat answer) counts as look-only ("note"); every other kind is work.
import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { activity, checkJobs, decisions, nudges, ownerChatMessages, projects, reviewRequests, runs, ticketArtifacts, ticketMessages, tickets, watchdogActions, wikiRevisions } from "../db/schema.js";

/** BOS-3726: the branch head at launch was unreadable, so a commit during the run cannot be judged (next run uses own model). */
export const START_HEAD_UNKNOWN = "?";
/** BOS-3726: the ticket had no branch at launch (the runner says so, or it returned no head): an end head at the ticket's
 * base commit is no commit, and a different head is new work. */
export const START_HEAD_ABSENT = "";
/** BOS-3726: no commit is possible for this run (no repo, or a chat/reply/watch run), so it is read as look-only. */
export const START_HEAD_NONE = "-";

/** Whether a branch-head read failed because the ticket has no branch on the runner yet, not because of another error. */
export function isNoBranchHeadError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ((err as { message?: unknown } | null)?.message ?? "");
  return typeof message === "string" && /no workspace or branch/i.test(message);
}

/** What a run did, named by the kind of record that shows it. "note" is a ticket reply or a chat answer: it only looked. */
export type RunChange =
  | "note"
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

/** The kinds that count as work: anything but a note. A run whose change kind is not work only looked. */
export function isWorkChange(kind: RunChange | null | undefined): boolean {
  return kind != null && kind !== "note";
}

/**
 * Activity kinds an agent's own act leaves, with the agent on the row. "state" is a ticket move (ticket-moves.ts),
 * "assigned" a reassignment, "ticket_created" a new ticket. A "message" row is a ticket reply; the ticket message
 * itself is keyed by the run, so it is read there.
 */
const ACTIVITY_CHANGES: Array<{ kind: string; change: RunChange }> = [
  { kind: "state", change: "ticket_move" },
  { kind: "assigned", change: "ticket_move" },
  { kind: "ticket_created", change: "ticket_created" },
];

type Span = { id: string; startedAt: Date; endedAt: Date | null };

/**
 * The kind of change the run made, or null when its records show nothing. A work change outranks a note, and a note is
 * returned only when that is all there is.
 */
export async function runChange(db: Db, runId: string, branchHead?: (ticketId: string) => Promise<string | null>): Promise<RunChange | "unknown" | null> {
  const [run] = await db.select({ companyId: runs.companyId, agentId: runs.agentId, ticketId: runs.ticketId, startedAt: runs.startedAt, endedAt: runs.endedAt, steppedDown: runs.steppedDown, startHead: runs.startHead }).from(runs).where(eq(runs.id, runId));
  if (!run) return null;
  const since = run.startedAt;
  const agentId = run.agentId;
  // BOS-3726: a stepped-down run that committed code must send the next run on its ticket back to the agent's own model.
  // The launch recorded the branch head then, so count a commit only when the head moved during this run (earlier
  // commits on the branch are not this run's work). A project with no repo, or a chat/reply/watch run, can never commit,
  // so it is read as look-only. If the head can't be read, the reading is left unknown so the next run safely uses the
  // agent's own model.
  let commitSeen = false;
  let headUnknown = false;
  if (run.steppedDown && run.ticketId && branchHead) {
    const [ticket] = await db
      .select({ progressHead: tickets.progressHead, baseCommit: tickets.baseCommit, repoUrl: projects.repoUrl })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(eq(tickets.id, run.ticketId));
    if (ticket && ticket.repoUrl && run.startHead !== START_HEAD_NONE) {
      if (run.startHead === null || run.startHead === START_HEAD_UNKNOWN) {
        headUnknown = true;
      } else {
        let head: string | null = null;
        let readable = true;
        try {
          head = await branchHead(run.ticketId);
        } catch (err) {
          // "No workspace or branch" at run end means the run created no branch: look-only. Any other read error leaves
          // the reading unknown so the next run safely uses the agent's own model.
          if (!isNoBranchHeadError(err)) readable = false;
        }
        if (!readable) headUnknown = true;
        else if (run.startHead === START_HEAD_ABSENT) {
          // No branch at launch: a branch now sitting at the ticket's base commit is no commit, and a missing head is
          // still no branch. Without a recorded base commit the head cannot be judged, so leave it unknown.
          if (head !== null) {
            if (!ticket.baseCommit) headUnknown = true;
            else if (head !== ticket.baseCommit) {
              const at = run.endedAt ?? new Date();
              await db.update(tickets).set({ progressHead: head, progressAt: at }).where(eq(tickets.id, run.ticketId));
              commitSeen = true;
            }
          }
        } else if (head === null) {
          headUnknown = true;
        } else if (head !== run.startHead) {
          const at = run.endedAt ?? new Date();
          await db.update(tickets).set({ progressHead: head, progressAt: at }).where(eq(tickets.id, run.ticketId));
          commitSeen = true;
        }
      }
    }
  }

  // Records keyed by the run: they belong to it alone, so two overlapping runs cannot share them.
  const [reply] = await db.select({ id: ticketMessages.id }).from(ticketMessages).where(and(eq(ticketMessages.runId, runId), eq(ticketMessages.author, "agent"))).limit(1);
  const [chat] = await db.select({ id: ownerChatMessages.id }).from(ownerChatMessages).where(and(eq(ownerChatMessages.runId, runId), eq(ownerChatMessages.role, "assistant"))).limit(1);
  const note = reply !== undefined || chat !== undefined;
  const [wiki] = await db.select({ id: wikiRevisions.id }).from(wikiRevisions).where(eq(wikiRevisions.runId, runId)).limit(1);
  if (wiki) return "wiki_write";
  const [artifact] = await db.select({ id: ticketArtifacts.id }).from(ticketArtifacts).where(eq(ticketArtifacts.runId, runId)).limit(1);
  if (artifact) return "artifact";
  const [watchdog] = await db.select({ id: watchdogActions.id }).from(watchdogActions).where(eq(watchdogActions.actorRunId, runId)).limit(1);
  if (watchdog) return "scrum_master_action";

  // Every run of this agent, ordered by start (then id): a record made at a time belongs to the earliest run that had
  // started and not yet ended, so two overlapping runs of one agent never both claim it. Only the agent held as a value
  // up front, so the commit branch below reads it too.
  const mine: Span[] = agentId
    ? await db.select({ id: runs.id, startedAt: runs.startedAt, endedAt: runs.endedAt }).from(runs).where(and(eq(runs.companyId, run.companyId), eq(runs.agentId, agentId))).orderBy(runs.startedAt, runs.id)
    : [];
  const ownIndex = mine.findIndex((r) => r.id === runId);
  const owns = (at: Date) => {
    const first = mine.findIndex((r) => r.startedAt.getTime() <= at.getTime() && (r.endedAt === null || r.endedAt.getTime() >= at.getTime()));
    return first !== -1 && first === ownIndex;
  };

  if (agentId) {
    // The company and the time lead, so this reads the activity_company_at index over the run's own span.
    for (const { kind, change } of ACTIVITY_CHANGES) {
      const candidates = await db
        .select({ id: activity.id, at: activity.at })
        .from(activity)
        .where(and(eq(activity.companyId, run.companyId), gte(activity.at, since), eq(activity.agentId, agentId), eq(activity.kind, kind)))
        .orderBy(activity.at)
        .limit(50);
      if (candidates.some((c) => owns(c.at))) return change;
    }
    const nudgesHere = await db.select({ id: nudges.id, at: nudges.createdAt }).from(nudges).where(and(eq(nudges.fromAgentId, agentId), eq(nudges.dropped, false), gte(nudges.createdAt, since))).orderBy(nudges.createdAt).limit(50);
    if (nudgesHere.some((c) => owns(c.at))) return "nudge";
    // A permission card is the run asking to be let do something, not something it did.
    const raised = await db.select({ id: decisions.id, at: decisions.createdAt }).from(decisions).where(and(eq(decisions.raisedByAgentId, agentId), sql`${decisions.kind} <> 'permission'`, gte(decisions.createdAt, since))).orderBy(decisions.createdAt).limit(50);
    if (raised.some((c) => owns(c.at))) return "card_raised";
    const answered = await db
      .select({ id: decisions.id, at: decisions.answeredAt })
      .from(decisions)
      .where(and(sql`${decisions.answeredAt} is not null`, gte(decisions.answeredAt, since), sql`${decisions.context}->'settled'->>'agentId' = ${agentId}`))
      .orderBy(decisions.answeredAt)
      .limit(50);
    if (answered.some((c) => c.at !== null && owns(c.at))) return "card_answered";
    const checks = await db.select({ id: checkJobs.id, at: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.requestedBy, agentId), gte(checkJobs.queuedAt, since))).orderBy(checkJobs.queuedAt).limit(50);
    if (checks.some((c) => owns(c.at))) return "check_request";
    const reviews = await db.select({ id: reviewRequests.id, at: reviewRequests.decidedAt }).from(reviewRequests).where(and(eq(reviewRequests.reviewerAgentId, agentId), sql`${reviewRequests.decidedAt} is not null`, gte(reviewRequests.decidedAt, since))).orderBy(reviewRequests.decidedAt).limit(50);
    if (reviews.some((c) => c.at !== null && owns(c.at))) return "review";
  }
  if (commitSeen) return "commit";
  // A commit the sweep saw on the ticket's branch head while the run was going. The sweep stores only the head and its
  // time (no run id), so this is the one record that cannot name its run; a run is given it only when it holds the window.
  if (agentId && run.ticketId) {
    const [ticket] = await db.select({ at: tickets.progressAt }).from(tickets).where(and(eq(tickets.id, run.ticketId), isNotNull(tickets.progressHead), isNotNull(tickets.progressAt), gte(tickets.progressAt, since))).limit(1);
    if (ticket?.at && owns(ticket.at)) return "commit";
  }
  if (headUnknown) return "unknown";
  return note ? "note" : null;
}

/**
 * Sets `runs.changed_anything` and `runs.change_kind` for a run that has just ended, once: a later end event for the same
 * run (a runner's resend) keeps the first reading.
 */
export async function recordRunChange(db: Db, runId: string, branchHead?: (ticketId: string) => Promise<string | null>): Promise<void> {
  const [row] = await db.select({ changedAnything: runs.changedAnything }).from(runs).where(eq(runs.id, runId));
  if (!row || row.changedAnything !== null) return;
  const kind = await runChange(db, runId, branchHead);
  // A stepped-down run whose branch head couldn't be read stays unread (null), which sends the next run to the agent's own model.
  if (kind === "unknown") return;
  const changed = isWorkChange(kind);
  // Only while still unread, so two end paths racing keep the first reading.
  await db.update(runs).set({ changedAnything: changed, changeKind: kind }).where(and(eq(runs.id, runId), isNull(runs.changedAnything)));
}

/**
 * The reading is a statistic, so it must never decide whether a run ends (BOS-3441, infra review). Call this after the
 * end-of-run transaction has committed, on the plain handle: a failure here (a lock wait, a statement timeout) leaves
 * the run with no reading, which the summary already counts as "unread", and loses nothing else. Never throws.
 */
export async function recordRunChangeAfterEnd(db: Db, runId: string, branchHead?: (ticketId: string) => Promise<string | null>): Promise<void> {
  try {
    await recordRunChange(db, runId, branchHead);
  } catch (err) {
    console.warn(`run ${runId}: could not read whether it changed anything: ${err instanceof Error ? err.message : String(err)}`);
  }
}
