// BOS-4386: a ticket marked as the fix for the merge check (fixesMergeCheck) is the one thing every approved merge waits on, so
// marking it starts it: a ticket in Backlog goes to Ready, its assignee is woken at once (the mark also lets it past the agent's
// limits, see jumpsLimits in agent-wip.ts), and the CEO is told. Before this, a fix marked while in Backlog was never woken and the
// red banner on Decisions said "nobody is working on it" for hours (17 Dec, BOS-4381).
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, tickets } from "../db/schema.js";
import { WorkError, type workService } from "./work.js";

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
  work: ReturnType<typeof workService>,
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
    try {
      await work.updateTicket(t.id, { byAgentId: input.byAgentId ?? undefined, state: "ready", moveReason: "Marked as the fix for the merge check: moved to Ready so its assignee starts at once." });
      moved = "moved from Backlog to Ready, ";
    } catch (err) {
      if (!(err instanceof WorkError)) throw err;
      await tellCeo(`"${t.title}" is marked as the fix for the merge check but could not be moved out of Backlog: ${err.message} Fix that so ${who} can start it.`);
      return `It is marked as the fix, but it could not be moved out of Backlog (${err.message}), so ${who} was not woken.`;
    }
  }
  if (assignee?.paused) {
    await tellCeo(`"${t.title}" is marked as the fix for the merge check, but ${who} is paused, so nobody will start it. Give it to someone who is not paused.`);
    return `It is marked as the fix, ${moved}but ${who} is paused, so nobody will start it: give it to someone else.`;
  }
  if (wake && t.assigneeAgentId !== input.byAgentId) {
    await Promise.resolve(wake(t.assigneeAgentId, { reason: ASSIGNED_REASON, ticketId: t.id, causedByRunId: input.runId, priority: WAKE_PRIORITY, note: `"${t.title}" is now marked as the fix for the merge check: every approved merge waits on it. Start it now, ahead of your other work that is not urgent.` })).catch(() => undefined);
  }
  await tellCeo(`"${t.title}" is marked as the fix for the merge check: ${moved}${who} was woken to start it at once. The banner on Decisions names who has it and since when once their run starts.`);
  return `It is marked as the fix, ${moved}${who} was woken to start it now and the CEO was told.`;
}
