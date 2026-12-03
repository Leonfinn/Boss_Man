/**
 * Whether work the owner already signed off has waited in the merge line for over 2 hours (BOS-3247, design: the line's faults
 * may reach the owner only then). Read from the stored merge checks and the sign-off facts; the stuck-work ledger gets it as a
 * dependency (app.ts) so its rule file does not import the sign-off code.
 */
import { and, eq, inArray, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, tickets } from "../db/schema.js";
import { derivedSignoff } from "./signoff.js";

export const SIGNED_OFF_HELD_MS = 2 * 3_600_000;

export async function ownerSignedOffHeld(db: Db, companyId: string, projectId: string | null, now: Date): Promise<boolean> {
  const waiting = await db
    .selectDistinct({ ticketId: checkJobs.ticketId })
    .from(checkJobs)
    .where(and(eq(checkJobs.companyId, companyId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]), lte(checkJobs.queuedAt, new Date(now.getTime() - SIGNED_OFF_HELD_MS)), ...(projectId ? [eq(checkJobs.projectId, projectId)] : [])));
  for (const w of waiting) {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, w.ticketId));
    if (!t) continue;
    if ((await derivedSignoff(db, t)).state === "signed_off") return true;
  }
  return false;
}
