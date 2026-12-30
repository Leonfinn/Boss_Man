/**
 * BOS-3450 (design BOS-3438 9.4): the ledger's deadline for an event wait ("wake me when X", event-waits.ts).
 *
 * `event-wait-overdue`: the agent asked schedule_check to wake them when an event is recorded, and gave a time as the deadline.
 * Code reads the event and wakes the agent when it arrives (that closes the row, so this kind is met). If the deadline passes
 * with the row still open, one fault goes to the waiting agent on the normal rungs, once per wait, and never again on a clock:
 * a later fault needs the agent to book a new wait. The deadline row is written at booking (work.setMonitor) and by every
 * ledger pass, so a crash between the two is covered. Like the other rule files this imports only types from stuck-ledger.ts.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, eventWaits, tickets } from "../db/schema.js";
import { describeWait, type WaitSpec } from "./event-waits.js";
import type { ExpectRule } from "./stuck-ledger.js";

export const EVENT_WAIT_KINDS = ["event-wait-overdue"] as const;
export type EventWaitKind = (typeof EVENT_WAIT_KINDS)[number];

type WaitRef = { waitId?: string };
const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKING = ["in_progress", "review", "blocked", "watching"];

async function waitRow(db: Db, id: string) {
  if (!UUID.test(id)) return null;
  const [w] = await db.select().from(eventWaits).where(eq(eventWaits.id, id));
  return w ?? null;
}

/** The deadline rows the ledger pass wants written: one per open wait (writing the same one twice is a no-op). */
export async function startEventWaitKinds(db: Db): Promise<{ companyId: string; kind: EventWaitKind; subject: string; ref: unknown; startedAt: Date; dueAt: Date }[]> {
  const open = await db.select().from(eventWaits).where(isNull(eventWaits.closedAt));
  return open.map((w) => ({ companyId: w.companyId, kind: "event-wait-overdue" as const, subject: w.id, ref: { waitId: w.id } satisfies WaitRef, startedAt: w.createdAt, dueAt: w.deadlineAt }));
}

export const EVENT_WAIT_RULES: Record<EventWaitKind, ExpectRule> = {
  "event-wait-overdue": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "table",
    closesWhen: "the wait ends (the event is recorded, or you book a new wait with schedule_check waitFor), or the ticket is handed to someone else or finished",
    async met(db, row) {
      const w = await waitRow(db, row.subject);
      if (!w) return "that wait is no longer on record";
      if (w.closedAt) return w.closedReason?.startsWith("event") ? "the event it waited for was recorded and the agent was woken" : `the wait ended (${w.closedReason ?? "closed"})`;
      const [t] = await db.select({ assigneeAgentId: tickets.assigneeAgentId, systemState: tickets.systemState }).from(tickets).where(eq(tickets.id, w.ticketId));
      if (!t) return "the ticket is gone";
      if (t.assigneeAgentId !== w.agentId) return "the ticket is no longer the waiting agent's";
      if (!WORKING.includes(t.systemState)) return `the ticket is in ${t.systemState}`;
      return null;
    },
    // The agent that waits. Nobody active (paused or retired): the CEO.
    async fixer(db, row) {
      const w = await waitRow(db, row.subject);
      if (!w) return null;
      const [a] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, w.agentId), eq(agents.paused, false), isNull(agents.retiredAt)));
      return a?.id ?? null;
    },
    blocksOwner: async () => false,
    faultKey: (row) => `event-wait-overdue:${row.subject}`,
    async words(db, row) {
      const w = await waitRow(db, row.subject);
      if (!w) return "A wait for an event passed its deadline.";
      const [t] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, w.ticketId));
      return `On "${t?.title ?? "a ticket"}" you asked to be woken when ${describeWait(w.event, (w.spec ?? {}) as WaitSpec)} (booked ${hhmm(w.createdAt)}: ${w.note}). It had not happened by your deadline, ${hhmm(w.deadlineAt)}. Decide what to do: carry on without it, ask the person who owes it, or book a new wait with schedule_check waitFor and a later deadline. You are not woken again on a clock for this wait.`;
    },
    ticketOf: async (db, row) => (await waitRow(db, row.subject))?.ticketId ?? null,
    clearWhen: (row) => ({ kind: "expectationMet", expectationId: row.id ?? "" }),
  },
};
