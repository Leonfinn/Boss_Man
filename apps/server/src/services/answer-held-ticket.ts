// BOS-3631: the ticket an answer to one of Boss Man's own alerts about an agent should wake that agent on, when the
// alert itself names none (the "running without a ticket" alert). A wake with no ticket opens a run with no checkout,
// which can build nothing, so the caller wakes nobody when this returns null.
import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { tickets } from "../db/schema.js";

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const REF = /\b[a-z][a-z0-9]*-(\d{1,9})\b/gi;

/** Ticket numbers ("BOS-12") and ids written in the answer, in the order written. */
export function namedTickets(text: string): { numbers: number[]; ids: string[] } {
  const ids = [...new Set((text.match(UUID) ?? []).map((s) => s.toLowerCase()))];
  // A uuid's own groups look like refs ("abcd-1234"), so read refs from the text with the uuids taken out.
  const rest = text.replace(UUID, " ");
  const numbers = [...new Set([...rest.matchAll(REF)].map((m) => Number(m[1])))];
  return { numbers, ids };
}

/**
 * The open ticket the agent holds that the card or its answer names; else, with `inProgress`, the agent's in-progress
 * ticket (the latest moved); else null. "Open" is not done and not merged.
 */
export async function heldTicketForAnswer(db: Db, q: { companyId: string; agentId: string; text: string; inProgress: boolean }): Promise<{ id: string } | null> {
  const open = and(eq(tickets.companyId, q.companyId), eq(tickets.assigneeAgentId, q.agentId), ne(tickets.systemState, "done"), isNull(tickets.mergeCommit));
  const { numbers, ids } = namedTickets(q.text);
  if (numbers.length || ids.length) {
    const named = await db
      .select({ id: tickets.id, number: tickets.number })
      .from(tickets)
      .where(and(open, or(...(numbers.length ? [inArray(tickets.number, numbers)] : []), ...(ids.length ? [inArray(tickets.id, ids)] : []))));
    if (named.length) return { id: named[0]!.id };
  }
  if (!q.inProgress) return null;
  const [inProgress] = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(open, eq(tickets.systemState, "in_progress")))
    .orderBy(desc(tickets.stateChangedAt))
    .limit(1);
  return inProgress ?? null;
}
