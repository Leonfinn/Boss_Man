// BOS-4304: a ticket parked "until a date" that names, in words, the ticket or card it really waits on.
// Two halves: at park time the named wait is linked for it (linkParkedWaits), and for parks that were never
// linked the watchdog reads whether what they named has since ended (endedWaitsByTicket).
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, decisions, ticketDependencies, tickets } from "../db/schema.js";
import { addTicketDependency, ticketBlockerFinished } from "./ticket-links.js";

/** At most this many named tickets are linked from one park; more than that is a list, not a wait. */
export const PARK_LINK_MAX = 5;

/** The ticket numbers a text names by reference (PREFIX-number) for this company's prefix, other than the ticket's own. Case-sensitive on the prefix, like the other ref readers. */
export function namedTicketNumbers(text: string, prefix: string | null, ownNumber: number | null): number[] {
  if (!prefix) return [];
  const out: number[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9-])([A-Z]{2,10})-(\d{1,9})(?![A-Za-z0-9-])/g)) {
    const n = Number(m[2]);
    if (m[1] !== prefix || n === ownNumber || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

const refOf = (prefix: string | null, n: number | null) => (prefix && n !== null ? `${prefix}-${n}` : "that ticket");

/**
 * Parking Blocked or Backlog with a date, the reason or note naming an unfinished ticket of the company: that ticket is
 * linked as a wait (until merged), and an open question card on this ticket is linked too, so the answer or the finish wakes
 * the assignee and the date stays only the deadline. Returns what was linked, as plain lines for the reply. `link` is the
 * caller's own ticket-link writer; one it refuses (a cycle, a review task) is skipped, never fatal.
 */
export type ParkLinks = { lines: string[]; ticketIds: string[]; cardIds: string[] };

export async function linkParkedWaits(db: Db, input: { companyId: string; ticketId: string; agentId: string | null; text: string; link: (blockerTicketId: string) => Promise<unknown>; now?: () => Date }): Promise<ParkLinks> {
  const [own] = await db.select({ number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, input.ticketId));
  const made: ParkLinks = { lines: [], ticketIds: [], cardIds: [] };
  if (!own) return made;
  const lines = made.lines;
  const numbers = namedTicketNumbers(input.text, own.prefix, own.number).slice(0, PARK_LINK_MAX);
  if (numbers.length) {
    const named = await db
      .select({ id: tickets.id, number: tickets.number, state: tickets.systemState, mergeCommit: tickets.mergeCommit })
      .from(tickets)
      .where(and(eq(tickets.companyId, input.companyId), inArray(tickets.number, numbers)));
    const linked = new Set((await db.select({ id: ticketDependencies.blockerTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, input.ticketId))).map((r) => r.id));
    for (const b of named) {
      if (b.id === input.ticketId || linked.has(b.id) || ticketBlockerFinished({ ticketState: b.state, mergeCommit: b.mergeCommit, until: "merged" })) continue;
      try {
        await input.link(b.id);
        made.ticketIds.push(b.id);
        lines.push(`Linked: it now waits on ${refOf(own.prefix, b.number)} until merged, because your note names it. The date is only the deadline; remove the link with update_ticket waitsOn remove if it is not what holds this ticket.`);
      } catch {
        // A link the writer refuses (a cycle, a review task) is not made; the note still stands as written.
      }
    }
  }
  const cards = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.companyId, input.companyId), eq(decisions.status, "open"), eq(decisions.kind, "question"), sql`${decisions.context}->>'ticketId' = ${input.ticketId}`));
  if (cards.length) {
    const have = new Set((await db.select({ id: ticketDependencies.blockerDecisionId }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, input.ticketId))).map((r) => r.id));
    for (const c of cards) {
      if (have.has(c.id)) continue;
      try {
        await addTicketDependency(db, { companyId: input.companyId, blockedTicketId: input.ticketId, blockerDecisionId: c.id, actor: { type: "agent", agentId: input.agentId }, now: input.now });
        made.cardIds.push(c.id);
        lines.push(`Linked: it now waits on the open card ${c.id}, so answering it wakes you. The date is only the deadline.`);
      } catch {
        // As above: a refused link is skipped.
      }
    }
  }
  return made;
}

/** Takes back the links linkParkedWaits made (and only those), when the move they were made for is refused. */
export async function undoParkedLinks(db: Db, ticketId: string, made: Pick<ParkLinks, "ticketIds" | "cardIds">): Promise<void> {
  if (made.ticketIds.length) await db.delete(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, ticketId), inArray(ticketDependencies.blockerTicketId, made.ticketIds)));
  if (made.cardIds.length) await db.delete(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, ticketId), inArray(ticketDependencies.blockerDecisionId, made.cardIds)));
}

export type ParkedTicket = { id: string; parkedAt: Date; text: string };

/**
 * BOS-4304: for parked tickets (Blocked or Backlog, date still ahead), what ended that their words name but nothing links:
 * a ticket of the company named in the reason or note that was merged or done after the park, or a question card on the
 * ticket answered after it. Waits that are linked are left out: the release notice (BOS-742) already tells the assignee.
 * Returns one plain line per ticket that has something.
 */
export async function endedWaitsByTicket(db: Db, companyId: string, parked: ParkedTicket[]): Promise<Map<string, string>> {
  // not state: a local built and returned per call.
  const out = new Map<string, string>();
  if (!parked.length) return out;
  const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
  const prefix = co?.prefix ?? null;
  const ids = parked.map((p) => p.id);
  const own = new Map((await db.select({ id: tickets.id, number: tickets.number }).from(tickets).where(inArray(tickets.id, ids))).map((r) => [r.id, r.number]));
  const named = new Map(parked.map((p) => [p.id, namedTicketNumbers(p.text, prefix, own.get(p.id) ?? null).slice(0, PARK_LINK_MAX)]));
  const wanted = [...new Set([...named.values()].flat())];
  const found = wanted.length
    ? await db
        .select({ id: tickets.id, number: tickets.number, state: tickets.systemState, mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt, stateChangedAt: tickets.stateChangedAt })
        .from(tickets)
        .where(and(eq(tickets.companyId, companyId), inArray(tickets.number, wanted)))
    : [];
  const links = await db.select({ blocked: ticketDependencies.blockedTicketId, blocker: ticketDependencies.blockerTicketId, card: ticketDependencies.blockerDecisionId }).from(ticketDependencies).where(inArray(ticketDependencies.blockedTicketId, ids));
  const cards = await db
    .select({ id: decisions.id, ticketId: sql<string>`${decisions.context}->>'ticketId'`, answeredAt: decisions.answeredAt })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "answered"), eq(decisions.kind, "question"), sql`${decisions.context}->>'ticketId' in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`));
  for (const p of parked) {
    const what: string[] = [];
    const linkedTickets = new Set(links.filter((l) => l.blocked === p.id && l.blocker).map((l) => l.blocker));
    for (const n of named.get(p.id) ?? []) {
      const b = found.find((f) => f.number === n);
      if (!b || b.id === p.id || linkedTickets.has(b.id)) continue;
      const done = b.state === "done";
      const merged = !done && !!b.mergeCommit;
      if (!done && !merged) continue;
      const at = merged ? (b.mergedAt ?? b.stateChangedAt) : b.stateChangedAt;
      if (at.getTime() > p.parkedAt.getTime()) what.push(`${refOf(prefix, n)} has ${done ? "been marked done" : "merged"}`);
    }
    // A linked card's row is deleted when it is answered, so an answered card here is never a linked one still held; the answer
    // wake went to the assignee, and the rule skips a ticket with a queued or running wake (watchdog-rules `scheduled`).
    const answered = cards.filter((c) => c.ticketId === p.id && c.answeredAt && c.answeredAt.getTime() > p.parkedAt.getTime());
    if (answered.length) what.push(answered.length === 1 ? "a question card on it was answered" : `${answered.length} question cards on it were answered`);
    if (what.length) out.set(p.id, what.join("; ").slice(0, 300));
  }
  return out;
}
