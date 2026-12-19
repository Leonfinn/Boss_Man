// BOS-4355: a queued "after merge" wake is redundant when an open card on the ticket already covers every after-merge
// criterion still unreported: the owner's answer will record them, so the wake would only start a look-only run.
import { and, eq, sql } from "drizzle-orm";
import { isAfterMerge, readCriteria, readVerdicts, type Criterion } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, tickets } from "../db/schema.js";

export const AFTER_MERGE_REASON = "after merge";
export const COVERED_AFTER_MERGE_DROP_WHY = "the remaining after-merge checks are already covered by an open card on the ticket";

/** 0-based indexes of the ticket's after-merge criteria with no verdict yet. */
export function unreportedAfterMergeIndexes(criteria: readonly Criterion[], note: string | null | undefined): number[] {
  return readVerdicts(criteria, note).flatMap((r, i) => (isAfterMerge(criteria[i]!) && r.verdict === null ? [i] : []));
}

/** True when at least one after-merge check is unreported and every one of them is settled by these card indexes. */
export function cardCoversAfterMerge(cardIndexes: readonly number[], unreported: readonly number[]): boolean {
  return unreported.length > 0 && unreported.every((i) => cardIndexes.includes(i));
}

/**
 * Why this waiting "after merge" wake can be dropped instead of starting a run, or null. Only an open card that names
 * the ticket and whose criterionIndexes (BOS-963) cover all its unreported after-merge criteria counts.
 */
export async function coveredAfterMergeWake(
  db: Db,
  w: { companyId: string; ticketId: string | null; reason: string; runId: string | null },
): Promise<string | null> {
  if (w.runId || w.reason !== AFTER_MERGE_REASON || !w.ticketId) return null;
  const [t] = await db
    .select({ criteria: tickets.acceptanceCriteria, note: tickets.stateNote })
    .from(tickets)
    .where(and(eq(tickets.id, w.ticketId), eq(tickets.companyId, w.companyId)));
  if (!t) return null;
  const criteria = readCriteria(t.criteria);
  const unreported = unreportedAfterMergeIndexes(criteria, t.note);
  if (!unreported.length) return null;
  const cards = await db
    .select({ context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.companyId, w.companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'ticketId' = ${w.ticketId}`));
  const covered: number[] = [];
  for (const card of cards) {
    const idx = (card.context as { criterionIndexes?: unknown } | null)?.criterionIndexes;
    if (!Array.isArray(idx)) continue;
    for (const i of idx) if (typeof i === "number" && Number.isInteger(i) && !covered.includes(i)) covered.push(i);
  }
  return cardCoversAfterMerge(covered, unreported) ? COVERED_AFTER_MERGE_DROP_WHY : null;
}
