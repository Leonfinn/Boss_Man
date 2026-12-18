// BOS-4386: a ticket marked as the fix for the merge check (fixesMergeCheck) is the one thing every approved merge waits on, so
// marking it starts it: a ticket in Backlog goes to Ready, its assignee is woken at once (the mark also lets it past the agent's
// limits, see jumpsLimits in agent-wip.ts), and the CEO is told. Before this, a fix marked while in Backlog was never woken and the
// red banner on Decisions said "nobody is working on it" for hours (17 Dec, BOS-4381).
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, runs, tickets, wakes } from "../db/schema.js";
import { systemMoveTicket } from "./ticket-transition.js";
import { openBlockers } from "./ticket-links.js";

/** The wake reason for the CEO; a waiting-class reason in wake-classes.ts. */
export const MERGE_FIX_MARKED_REASON = "merge fix marked";
/** The assignee's wake: the ordinary "assigned" one, which starts a ticket in Ready. */
const ASSIGNED_REASON = "assigned";
/** High priority: it is not held by quiet hours, and it is queued ahead of the assignee's ordinary work. */
const WAKE_PRIORITY = 3;

type Wake = (agentId: string, input: { reason: string; note: string; ticketId?: string | null; causedByRunId?: string | null; priority?: number }) => Promise<unknown>;

/**
 * Starts a ticket just marked as the merge-check fix. Returns one plain sentence for the caller's reply ("" when the ticket was
 * already past the start, e.g. in progress or in review: nothing to move or wake).
 */
export async function startMergeCheckFix(
  db: Db,
  wake: Wake | undefined,
  input: { ticketId: string; byAgentId: string | null; runId: string | null },
): Promise<string> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, input.ticketId));
  if (!t || (t.systemState !== "backlog" && t.systemState !== "ready")) return "";
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  const tellCeo = async (note: string) => {
    // The CEO who made the mark heard it from their own call.
    if (ceo && wake && ceo.id !== input.byAgentId) await Promise.resolve(wake(ceo.id, { reason: MERGE_FIX_MARKED_REASON, ticketId: t.id, causedByRunId: input.runId, priority: WAKE_PRIORITY, note })).catch(() => undefined);
  };
  if (!t.assigneeAgentId) {
    await tellCeo(`"${t.title}" is marked as the fix for the merge check, but nobody is assigned, so nobody will start it. Assign it to someone now: the banner on Decisions says merges are stuck until it lands.`);
    return "It is marked as the fix, but nobody is assigned, so nobody will start it: assign it now.";
  }
  const [assignee] = await db.select({ name: agents.name, paused: agents.paused }).from(agents).where(eq(agents.id, t.assigneeAgentId));
  const who = assignee?.name ?? "its assignee";
  let moved = "";
  if (t.systemState === "backlog") {
    // Boss Man's own move (it skips the column's limit); the wake below is the start.
    const to = await systemMoveTicket(db, { ticketId: t.id, from: ["backlog"], to: "ready", reason: "Boss Man: marked as the fix for the merge check, moved to Ready so its assignee starts at once.", now: new Date() });
    if (!to) {
      await tellCeo(`"${t.title}" is marked as the fix for the merge check but could not be moved out of Backlog (it changed while it was being moved). Look at it so ${who} can start it.`);
      return `It is marked as the fix, but it could not be moved out of Backlog, so ${who} was not woken.`;
    }
    moved = "moved from Backlog to Ready, ";
  }
  if (assignee?.paused) {
    await tellCeo(`"${t.title}" is marked as the fix for the merge check, but ${who} is paused, so nobody will start it. Give it to someone who is not paused.`);
    return `It is marked as the fix, ${moved}but ${who} is paused, so nobody will start it: give it to someone else.`;
  }
  if (wake && t.assigneeAgentId !== input.byAgentId) {
    await Promise.resolve(wake(t.assigneeAgentId, { reason: ASSIGNED_REASON, ticketId: t.id, causedByRunId: input.runId, priority: WAKE_PRIORITY, note: `"${t.title}" is now marked as the fix for the merge check: every approved merge waits on it. Start it now, ahead of your other work that is not urgent.` })).catch(() => undefined);
  }
  await tellCeo(`"${t.title}" is marked as the fix for the merge check: ${moved}${who} was woken to start it at once. Once their run starts, the banner on Decisions says who is fixing it and since when.`);
  return `It is marked as the fix, ${moved}${who} was woken to start it now and the CEO was told.`;
}

/** A start is not repeated for the same fix within this long (the assignee's wake or the CEO's note was already sent). */
export const MERGE_FIX_RETRY_MS = 15 * 60_000;

/**
 * BOS-4386 (Brains): the sweep's own pass, so a fix created already marked, or sent back to Backlog later, is started too (no other
 * sweep covers Backlog: R82 covers Ready, urgent idle covers In progress). A marked fix still in Backlog or Ready, assigned, open,
 * with no live run, no open blocker and no start sent in the last 15 minutes gets the same start as the mark does. Returns how many.
 */
export async function startIdleMergeFixes(db: Db, wake: Wake, at: Date): Promise<number> {
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.fixesMergeCheck, true), inArray(tickets.systemState, ["backlog", "ready"]), isNull(tickets.mergeCommit), eq(companies.paused, false)));
  let started = 0;
  for (const { id } of rows) {
    const [t] = await db.select({ assignee: tickets.assigneeAgentId, projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, id));
    if (!t?.assignee) continue;
    // A live run on it is a start already; a start sent lately (the mark's own, or the last pass) holds off the next.
    const live = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, id), isNull(runs.endedAt))).limit(1);
    if (live.length) continue;
    if ((await openBlockers(db, id)).length) continue;
    const since = new Date(at.getTime() - MERGE_FIX_RETRY_MS);
    const recent = await db.select({ id: wakes.id }).from(wakes).where(and(eq(wakes.ticketId, id), inArray(wakes.reason, [ASSIGNED_REASON, MERGE_FIX_MARKED_REASON]), gt(wakes.createdAt, since))).limit(1);
    if (recent.length) continue;
    if (await startMergeCheckFix(db, wake, { ticketId: id, byAgentId: null, runId: null })) started++;
  }
  return started;
}
