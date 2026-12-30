// The system (not a person or an agent) moves a ticket from one state to another because of something that
// happened elsewhere: a blocker finished, a decision closed, a dependency was added (BOS-898). It goes through
// moveTicket (DR-047 points 4 to 6, BOS-922), so the column follows the state and the history line says why.
import type { SystemState } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import type { tickets } from "../db/schema.js";
import { moveTicket } from "./ticket-moves.js";
import { WorkError } from "./ticket-links.js";

/** The reason on the move a launch makes by itself; readers of the history use it to tell that move from real progress. */
export const STARTED_ON_WAKE = "Boss Man: started on the wake";

/**
 * Moves the ticket to `to` only if it is now in one of the `from` states (any state when `from` is left out). Returns the updated row, or null when
 * the guard didn't match or the ticket is gone (nothing changes and nothing is recorded). Writes "<old> -> <new>: <reason>".
 * Boss Man's own move: it skips the column's WIP limit, and wakes stay with the caller. BOS-3632: `onFeature` lets the
 * system's own moves re-check the feature too, like a person's or agent's move does.
 */
export async function systemMoveTicket(
  db: Db,
  input: {
    ticketId: string;
    from?: SystemState[];
    to: SystemState;
    outcome?: "completed" | "cancelled";
    reason: string;
    now: Date;
    /** Replaces the ticket's state note in the same write (a release says what freed it). */
    stateNote?: string;
    /** Structured detail for the history row (BOS-4636). */
    detail?: Record<string, unknown>;
    /** BOS-3632: works out the feature this ticket delivers again (the same hook a person's move passes). */
    onFeature?: (featureId: string) => unknown;
  },
): Promise<typeof tickets.$inferSelect | null> {
  try {
    const fields = input.stateNote ? { stateNote: input.stateNote, stateNoteAt: input.now } : undefined;
    const hooks = input.onFeature ? { onFeature: input.onFeature } : undefined;
    const { ticket } = await moveTicket(db, input.ticketId, input.to, { from: input.from, outcome: input.outcome, note: input.reason, detail: input.detail, overLimit: true, internal: true, now: input.now, fields, hooks });
    return ticket;
  } catch (e) {
    if (e instanceof WorkError && (e.status === 409 || e.status === 404)) return null;
    throw e;
  }
}
