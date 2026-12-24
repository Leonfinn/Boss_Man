// BOS-4062 / BOS-4086: a failed check sends a ticket in review back to its agent. In progress means work being done now, so when
// the agent already holds its limit of in-progress tickets the ticket goes to Ready instead, held (`wip_held_at`) with the failing
// step in its state note. The idle-slot sweep wakes the agent once the limit has room (it carries the note), so nothing is woken
// at the move. Two callers: the "Being checked" settle (check-hold.ts) and the merge gate's send-back of an approved ticket
// (merge-attempt.ts). One place, so the two cannot drift apart.
import type { Db } from "../db/client.js";
import type { tickets } from "../db/schema.js";
import type { WipHold } from "./agent-wip.js";
import { moveTicket } from "./ticket-moves.js";
import { WorkError } from "./ticket-links.js";
import { sendBackDetail } from "./boss-man-moves.js";

/**
 * Moves the ticket from review to Ready, held for `hold`, with `why` (its first line) and the hold's reason in the state note.
 * Null when the ticket is no longer in review or is gone (another writer moved it first): the caller does nothing more.
 */
export async function holdInReady(db: Db, ticketId: string, why: string, hold: WipHold, at: Date): Promise<typeof tickets.$inferSelect | null> {
  const note = `${why.split("\n")[0]} It is waiting in Ready because ${hold.reason.replace(/^Waiting: /, "").replace(/; starts when one finishes\.$/, "")}; it starts when there is room, and its agent is woken then.`;
  try {
    const { ticket } = await moveTicket(db, ticketId, "ready", { from: ["review"], note: `Boss Man: ${why.slice(0, 200)} (its agent is at the limit, so it waits in Ready)`, detail: sendBackDetail(why.slice(0, 200)), overLimit: true, internal: true, now: at, fields: { wipHeldAt: at, stateNote: note.slice(0, 480), stateNoteAt: at } });
    return ticket;
  } catch (e) {
    if (e instanceof WorkError && (e.status === 409 || e.status === 404)) return null;
    throw e;
  }
}
