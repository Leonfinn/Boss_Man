// BOS-4217: why a merge waits for a place in the merge line, from live state. The Merge queue page shows it beside a waiting
// ticket, and a reading (merge_line_records) reads the reason the landing recorded when the hold started. Read here so both go
// through one rule: the newest seat hold's own reason first (it is what the line recorded at the moment), otherwise it is worked
// out now from the train, the update hold and the restart mark.
import type { Db } from "../db/client.js";
import { tickets } from "../db/schema.js";
import { eq } from "drizzle-orm";
import type { SeatWaitWhy } from "./merge-line.js";
import { newestSeatHold, restartedSinceStart } from "./merge-line.js";
import { trainView } from "./merge-train.js";
import { getHold, holdBlocksStarts } from "./maintenance.js";

export type SeatWaitAnswer = { why: SeatWaitWhy; detail: string | null };

/** The reason a ticket that is not seated waits for a place, or null when it is not in a seat wait at all. */
export async function seatWaitReasonFor(db: Db, ticketId: string): Promise<SeatWaitAnswer | null> {
  const held = await newestSeatHold(db, ticketId).catch(() => null);
  if (held) return { why: (held.reason as SeatWaitWhy) ?? "other", detail: held.detail };
  const [tk] = await db.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)).catch(() => []);
  if (!tk) return null;
  const w = trainView(tk.projectId)?.waitingWhy(ticketId) ?? null;
  const hold = await currentUpdateHold(db);
  if (hold) return { why: "update_hold", detail: hold };
  if (await restartedSinceStart(db, ticketId).catch(() => false)) return { why: "interrupted", detail: null };
  if (w === "fix") return { why: "other", detail: "the fix for a broken main is landing first" };
  if (w === "failed_ahead") return { why: "other", detail: "a merge ahead failed its check and is waiting on the ticket ahead, so nothing new is seated behind it" };
  if (w === "seeding") return { why: "other", detail: "places are held for the merges that were in line before the server restarted" };
  return { why: "slots_full", detail: null };
}

/** The update hold that is holding new checks back (its reason), or null. A wrap-up holds runs, not checks, so it is not one. */
export async function currentUpdateHold(db: Db): Promise<string | null> {
  const hold = await getHold(db).catch(() => null);
  if (!hold || hold.kind === "wrapup" || !holdBlocksStarts(hold, new Date(), "checks")) return null;
  return hold.reason || "";
}
