// BOS-3143: when the same-file hold (overlap-hold.ts, BOS-2968) lifts, a ticket whose branch still merges cleanly with main and
// whose head has not moved since its last passing quick check goes straight back to review, with no run for its author. It is
// held as "Being checked" like any hand-in, so check-hold's settle opens the reviews (the quick check on that code has passed;
// GitHub's CI before review, where the branch needs it, is still waited for). Anything else (a clash, a new head, no pass on
// record) returns false and the caller wakes the author once, as before.
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { checkJobs, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { overlapHoldBlockers } from "./overlap-hold.js";
import { openBlockers } from "./ticket-links.js";
import { moveTicket } from "./ticket-moves.js";

export const OVERLAP_RETURN_KIND = "overlap_hold_returned";

export type OverlapReturnDeps = {
  /** The head of the ticket's branch now (null when it can't be read). */
  head: (ticketId: string) => Promise<string | null>;
  /** Whether the branch merges cleanly with main as it is now (a read-only try); false when unsure. */
  cleanWithMain: (ticketId: string) => Promise<boolean>;
  /** check-hold's settle: opens the reviews of a held ticket whose quick check passed. */
  settle: (ticketId: string) => Promise<unknown>;
  now?: () => Date;
};

/** True when the ticket went back to review by itself and its author needs no wake. Never throws. */
export async function returnHeldToReview(db: Db, ticketId: string, d: OverlapReturnDeps): Promise<boolean> {
  try {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t || (t.systemState !== "blocked" && t.systemState !== "ready" && t.systemState !== "backlog") || !t.assigneeAgentId || t.noCode || t.mergedAt) return false;
    // Still waiting on something: not released, so not ours to return.
    if ((await openBlockers(db, ticketId)).length) return false;
    // Only a ticket the overlap hold sent out of review: its rows name the blockers.
    if (!(await overlapHoldBlockers(db, ticketId)).size) return false;
    const head = await d.head(ticketId);
    if (!head) return false;
    const [last] = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt)).limit(1);
    if (!last || last.state !== "passed" || last.commit !== head) return false;
    if (!(await d.cleanWithMain(ticketId))) return false;
    const at = d.now?.() ?? new Date();
    const moved = await moveTicket(db, ticketId, "review", { from: ["blocked", "ready", "backlog"], expectedVersion: t.version, internal: true, overLimit: true, reviewRound: "keep", note: "Boss Man: the same-file hold lifted and the branch is unchanged and merges cleanly", fields: { checkHoldAt: at }, now: at }).then((r) => r.changed, () => false);
    if (!moved) return false;
    await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text: `The ticket it was held behind has merged. Your branch is unchanged since its passing quick check (${head.slice(0, 8)}) and merges cleanly with main, so Boss Man put it back in review itself. You need to do nothing.` });
    await record(db, { companyId: t.companyId, ticketId, kind: OVERLAP_RETURN_KIND, summary: `Back in review by itself: the same-file hold lifted, head ${head.slice(0, 8)} unchanged since its passing quick check.`, at });
    await Promise.resolve(d.settle(ticketId)).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
