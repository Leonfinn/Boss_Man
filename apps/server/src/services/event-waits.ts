/**
 * BOS-3450 (design BOS-3438 9.4): "wake me when X" in place of a timed re-check.
 *
 * schedule_check's `waitFor` names one event Boss Man records itself: a reply from a colleague (or the owner) on the ticket, a
 * ticket's state change, a merge, a check result, or a card answered. The wait is a stored row (`event_waits`), so a restart
 * keeps it. Every slow pass (30 s, the scheduler) reads the event from the same stored tables the rest of Boss Man writes and
 * wakes the agent once when it is there: no agent runs just to look. The time the agent gave is the wait's deadline: if it
 * passes with the row still open, the stuck-work ledger (stuck-ledger-event-waits.ts) raises one fault, once.
 *
 * This file holds the pure-ish parts (reading what the agent asked for, reading the event, the pass). It imports no scheduler
 * code: the pass is handed the scheduler's own `notify`.
 */
import { and, desc, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, checkJobs, companies, decisions, eventWaits, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { WorkError } from "./ticket-links.js";

export const WAIT_EVENTS = ["reply", "state_change", "merge", "check_result", "card_answered"] as const;
export type WaitEvent = (typeof WAIT_EVENTS)[number];
export const WAIT_STATES = ["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"] as const;

/** What the agent passes as `waitFor`. */
export type WaitForInput = { event: WaitEvent; from?: string; ticketId?: string; state?: (typeof WAIT_STATES)[number]; decisionId?: string };
/** What is stored in `event_waits.spec`. */
export type WaitSpec = { from?: string; fromAgentId?: string; ticketId?: string; state?: string; decisionId?: string };
export type ResolvedWait = { event: WaitEvent; spec: WaitSpec };

/** The reason a wake carries when the awaited event has been recorded (wake-classes.ts). */
export const EVENT_ARRIVED_REASON = "event arrived";
/** BOS-4735: what readEvent says of the events someone has to act on, read by the rule that drops wakes on an approved ticket waiting to merge. */
export const EVENT_REPLIED = "replied on the ticket";
export const EVENT_CARD = "the card was ";
export const EVENT_CHECK_FAILED = "a check failed";
/** The states a ticket's wait can run in: where schedule_check itself is accepted. */
const WORKING_STATES: readonly string[] = ["in_progress", "review", "blocked", "watching"];

/** One plain phrase for the wait, for the agent's confirmation, the history line and the fault card. */
export function describeWait(event: string, spec: WaitSpec, ticketLabel = "this ticket"): string {
  switch (event) {
    case "reply":
      return `a reply from ${spec.from ?? "the colleague"} on ${ticketLabel}`;
    case "state_change":
      return spec.state ? `${spec.ticketId ? "the named ticket" : ticketLabel} to move to ${spec.state}` : `${spec.ticketId ? "the named ticket" : ticketLabel} to change state`;
    case "merge":
      return `${spec.ticketId ? "the named ticket" : ticketLabel} to merge`;
    case "check_result":
      return `a check result for ${spec.ticketId ? "the named ticket" : ticketLabel}`;
    case "card_answered":
      return "the card to be answered";
    default:
      return "the event";
  }
}

/**
 * Turns the agent's `waitFor` into what is stored, refusing one that cannot work (an unknown colleague, a card or ticket from
 * another company, an event that has already happened) so the agent is told at the call, not left waiting for nothing.
 */
export async function resolveWaitFor(db: Db, ticket: { id: string; companyId: string; assigneeAgentId: string | null }, input: WaitForInput): Promise<ResolvedWait> {
  const bad = (m: string) => new WorkError(422, m);
  switch (input.event) {
    case "reply": {
      if (!input.from?.trim()) throw bad('waitFor reply needs `from`: the name of the colleague whose reply you wait for (or "owner").');
      const from = input.from.trim();
      if (from.toLowerCase() === "owner") return { event: "reply", spec: { from: "owner" } };
      const named = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, ticket.companyId), isNull(agents.retiredAt)));
      const a = named.find((x) => x.name.toLowerCase() === from.toLowerCase());
      if (!a) throw bad(`No colleague named "${from}" in your company. Use the exact name, or "owner".`);
      if (a.id === ticket.assigneeAgentId) throw bad("You cannot wait for your own reply.");
      return { event: "reply", spec: { from: a.name, fromAgentId: a.id } };
    }
    case "state_change":
    case "merge":
    case "check_result": {
      const id = input.ticketId ?? ticket.id;
      const [t] = await db.select({ id: tickets.id, systemState: tickets.systemState, mergedAt: tickets.mergedAt, mergeCommit: tickets.mergeCommit }).from(tickets).where(and(eq(tickets.id, id), eq(tickets.companyId, ticket.companyId)));
      if (!t) throw bad("No ticket with that ID in your company.");
      const spec: WaitSpec = id === ticket.id ? {} : { ticketId: id };
      if (input.event === "merge" && (t.mergedAt || t.mergeCommit)) throw bad("That ticket has already merged, so there is nothing to wait for. Read its state and carry on.");
      if (input.event === "state_change" && input.state) {
        if (t.systemState === input.state) throw bad(`That ticket is already in ${input.state}, so there is nothing to wait for.`);
        spec.state = input.state;
      }
      return { event: input.event, spec };
    }
    case "card_answered": {
      if (!input.decisionId) throw bad("waitFor card_answered needs `decisionId`: the card you raised.");
      const [d] = await db.select({ id: decisions.id, status: decisions.status }).from(decisions).where(and(eq(decisions.id, input.decisionId), eq(decisions.companyId, ticket.companyId)));
      if (!d) throw bad("No card with that ID in your company.");
      if (d.status !== "open") throw bad(`That card is already ${d.status}, so there is nothing to wait for.`);
      return { event: "card_answered", spec: { decisionId: d.id } };
    }
  }
}

/** The event's own words once it is on record, or null while it is not. Only records after `since` count. */
export async function readEvent(db: Db, w: typeof eventWaits.$inferSelect): Promise<string | null> {
  const spec = (w.spec ?? {}) as WaitSpec;
  const targetId = spec.ticketId ?? w.ticketId;
  switch (w.event as WaitEvent) {
    case "reply": {
      const who = spec.from === "owner" ? eq(ticketMessages.author, "owner") : and(eq(ticketMessages.author, "agent"), spec.fromAgentId ? eq(ticketMessages.agentId, spec.fromAgentId) : undefined);
      const [m] = await db.select({ id: ticketMessages.id }).from(ticketMessages).where(and(eq(ticketMessages.ticketId, w.ticketId), who, gt(ticketMessages.createdAt, w.since))).limit(1);
      return m ? `${spec.from ?? "A colleague"} ${EVENT_REPLIED}` : null;
    }
    case "state_change": {
      const [t] = await db.select({ systemState: tickets.systemState, stateChangedAt: tickets.stateChangedAt }).from(tickets).where(eq(tickets.id, targetId));
      if (!t || t.stateChangedAt.getTime() <= w.since.getTime()) return null;
      if (spec.state && t.systemState !== spec.state) return null;
      return `the ticket moved to ${t.systemState}`;
    }
    case "merge": {
      const [t] = await db.select({ mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.id, targetId));
      return t?.mergedAt && t.mergedAt.getTime() > w.since.getTime() ? "the ticket merged" : null;
    }
    case "check_result": {
      const [j] = await db
        .select({ state: checkJobs.state, endedAt: checkJobs.endedAt })
        .from(checkJobs)
        .where(and(eq(checkJobs.ticketId, targetId), inArray(checkJobs.state, ["passed", "failed"]), gt(checkJobs.endedAt, w.since)))
        .orderBy(desc(checkJobs.endedAt))
        .limit(1);
      return j ? (j.state === "failed" ? EVENT_CHECK_FAILED : `a check ${j.state}`) : null;
    }
    case "card_answered": {
      const [d] = await db.select({ status: decisions.status }).from(decisions).where(and(eq(decisions.id, spec.decisionId ?? ""), ne(decisions.status, "open")));
      return d ? `${EVENT_CARD}${d.status}` : null;
    }
  }
  return null;
}

/** The open wait on a ticket, if any (one per ticket: booking again replaces it). */
export async function openWaitFor(db: Db, ticketId: string): Promise<typeof eventWaits.$inferSelect | null> {
  const [w] = await db.select().from(eventWaits).where(and(eq(eventWaits.ticketId, ticketId), isNull(eventWaits.closedAt))).limit(1);
  return w ?? null;
}

/** Closes the ticket's open wait (replaced, cleared, no longer theirs). Returns how many rows it closed. */
export async function closeWaits(db: Db, ticketId: string, reason: string, at: Date): Promise<number> {
  const closed = await db.update(eventWaits).set({ closedAt: at, closedReason: reason }).where(and(eq(eventWaits.ticketId, ticketId), isNull(eventWaits.closedAt))).returning({ id: eventWaits.id });
  return closed.length;
}

export type WaitWake = (agentId: string, input: { ticketId: string; reason: string; note: string; waitKind?: "time-only" | "event" | null; waitOutside?: string | null }) => Promise<{ outcome: string }>;

/**
 * One pass over the open waits (the scheduler's slow pass): wakes the agent for each awaited event now on record, and closes
 * a wait whose ticket stopped being theirs. Stored rows only, so a restart or a takeover picks up exactly where the last pass was.
 * The close is conditional on the row still being open, so two passes cannot both wake. Returns how many agents it woke.
 */
export async function eventWaitsPass(db: Db, at: Date, wake: WaitWake): Promise<number> {
  const open = await db.select().from(eventWaits).where(isNull(eventWaits.closedAt));
  if (!open.length) return 0;
  const paused = new Set((await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, true))).map((c) => c.id));
  let woken = 0;
  for (const w of open) {
    if (paused.has(w.companyId)) continue;
    const [t] = await db.select().from(tickets).where(eq(tickets.id, w.ticketId));
    const releaseBooking = () => db.update(tickets).set({ monitorAt: null, monitorNote: null, monitorOutside: null }).where(and(eq(tickets.id, w.ticketId), eq(tickets.monitorAt, w.deadlineAt), eq(tickets.monitorNote, w.note)));
    if (!t || t.assigneeAgentId !== w.agentId || !WORKING_STATES.includes(t.systemState)) {
      const closed = await db.update(eventWaits).set({ closedAt: at, closedReason: "the ticket is no longer theirs to wait on" }).where(and(eq(eventWaits.id, w.id), isNull(eventWaits.closedAt))).returning({ id: eventWaits.id });
      if (closed.length) await releaseBooking();
      continue;
    }
    const found = await readEvent(db, w);
    if (!found) continue;
    const claimed = await db.update(eventWaits).set({ closedAt: at, closedReason: `event: ${found}` }).where(and(eq(eventWaits.id, w.id), isNull(eventWaits.closedAt))).returning({ id: eventWaits.id });
    if (!claimed.length) continue;
    const label = describeWait(w.event, (w.spec ?? {}) as WaitSpec);
    const woke = await wake(w.agentId, {
      ticketId: w.ticketId,
      reason: EVENT_ARRIVED_REASON,
      waitKind: "event",
      waitOutside: null,
      note: `You asked to be woken when ${label}: ${found}. You were waiting to re-check: ${w.note}. Act on it now. If you still need to wait for something else, call schedule_check with waitFor again; otherwise carry on or finish.`,
    });
    if (woke.outcome === "dropped") {
      // Not woken: reopen so the next pass tries again.
      await db.update(eventWaits).set({ closedAt: null, closedReason: null }).where(eq(eventWaits.id, w.id));
      continue;
    }
    await releaseBooking();
    await record(db, { companyId: w.companyId, agentId: w.agentId, ticketId: w.ticketId, kind: "monitor", summary: `The wait for ${label} ended: ${found}. Woke the assignee.`, at });
    woken++;
  }
  return woken;
}
