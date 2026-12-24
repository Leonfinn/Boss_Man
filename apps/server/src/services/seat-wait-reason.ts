// BOS-4217: why a merge waits for a place in the merge queue, from live state. The Merge queue page shows it beside a waiting
// ticket, and a reading (merge_line_records) reads the reason the landing recorded when the hold started. Both go through
// liveSeatWaitReason below: the newest seat hold's own reason first (it is what the line recorded at the moment), otherwise it
// is worked out now from the update hold and the train.
import type { Db } from "../db/client.js";
import { tickets } from "../db/schema.js";
import { eq } from "drizzle-orm";
import type { SeatWaitWhy } from "./merge-line.js";
import { newestSeatHold } from "./merge-line.js";
import { trainView, type TrainWaitWhy } from "./merge-train.js";
import { getHold, holdBlocksStarts } from "./maintenance.js";

export type SeatWaitAnswer = { why: SeatWaitWhy; detail: string | null };

/** The train's answer mapped to the recorded reason, in one place for the landing and the Merge queue page. */
export function seatWaitWhyFromTrain(w: TrainWaitWhy | null): SeatWaitAnswer {
  switch (w) {
    case "full":
      return { why: "slots_full", detail: null };
    case "cap":
      return { why: "check_slots_full", detail: null };
    case "held_alone":
      return { why: "held_alone", detail: null };
    case "behind_held_alone":
      return { why: "behind_held_alone", detail: null };
    case "fix":
      return { why: "other", detail: "the fix for a broken main is landing first" };
    case "failed_ahead":
      return { why: "other", detail: "a merge ahead failed its check and is waiting on the ticket ahead, so nothing new takes a place behind it" };
    case "seeding":
      return { why: "other", detail: "places are held for the merges that were in the queue before the server restarted" };
    default:
      return { why: "other", detail: "the merge queue had not given it a place yet" };
  }
}

/**
 * The one rule for a live seat wait: an update hold (including a wrap-up, which holds checks too) comes first, then the merge
 * queue being off, then the train's own answer.
 */
export function liveSeatWaitReason(live: { updateHold: string | null; trainOn: boolean; waitingWhy: TrainWaitWhy | null }): SeatWaitAnswer {
  if (live.updateHold !== null) return { why: "update_hold", detail: live.updateHold || null };
  if (!live.trainOn) return { why: "queue_off", detail: null };
  return seatWaitWhyFromTrain(live.waitingWhy);
}

/** The reason a ticket that is not seated waits for a place, or null when it is not in a seat wait at all. */
export async function seatWaitReasonFor(db: Db, ticketId: string): Promise<SeatWaitAnswer | null> {
  const held = await newestSeatHold(db, ticketId).catch(() => null);
  if (held) return { why: (held.reason as SeatWaitWhy) ?? "other", detail: held.detail };
  const [tk] = await db.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)).catch(() => []);
  if (!tk) return null;
  const updateHold = await currentUpdateHold(db);
  const waitingWhy = trainView(tk.projectId)?.waitingWhy(ticketId) ?? null;
  return liveSeatWaitReason({ updateHold, trainOn: true, waitingWhy });
}

/** The update hold that is holding new checks back (its reason), or null. A wrap-up holds checks too (BOS-2786, BOS-3963). */
export async function currentUpdateHold(db: Db): Promise<string | null> {
  const hold = await getHold(db).catch(() => null);
  if (!hold || !holdBlocksStarts(hold, new Date(), "checks")) return null;
  return hold.reason || "";
}
