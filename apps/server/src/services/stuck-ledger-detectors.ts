/**
 * DR-085 (BOS-3345): the detectors that keep their own code and raise through the stuck-work ledger (design BOS-3232
 * section 7, "Folded in"): a review hold nobody released (review-holds.ts chaseReadyHolds, BOS-2870) and "nothing is
 * running" (idle-slots-alert.ts, BOS-2358). They have no rows in `expectations`: each already stores its own clock
 * (`review_holds`, `settings`), so the ledger only gives them its one fault key per card, its fixer and receipt, and its
 * tallies. Their card wording and where each card goes are the detectors' own and did not change.
 *
 * Imports nothing from the ledger (the ledger imports this file), so the two detectors can use it without a cycle.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";

// BOS-3568 adds "blocked-no-blocker" (no-blocker-alert.ts): a ticket the Board shows as "no blocker recorded" past its promise.
// BOS-4289 adds "blocked-undelivered-question" (undelivered-messages.ts): a blocked ticket waiting on a dropped nudge or chain-cut wake.
export const DETECTOR_KINDS = ["review-hold-unreleased", "idle-slots", "blocked-no-blocker", "blocked-undelivered-question"] as const;
export type DetectorKind = (typeof DETECTOR_KINDS)[number];

/** Minutes a detector's card gets on its rung. Each stops at the CEO (or starts with the owner), so nothing climbs on it. */
export const DETECTOR_ACT_BY_MIN: Record<DetectorKind, number> = { "review-hold-unreleased": 30, "idle-slots": 30, "blocked-no-blocker": 30, "blocked-undelivered-question": 30 };

/** What a detector hands the ledger: the card's words and place (its own), and the closer it already had. */
export type DetectedFault = {
  companyId: string;
  kind: DetectorKind;
  /** One key per hold or per stretch: the same key folds into the open card, a new one is a new card. */
  key: string;
  ticketId: string | null;
  /** The card's question, word for word as the detector wrote it before. */
  evidence: string;
  /** One closer, or several (BOS-3397: the owner's idle-slots notice also closes when the CEO's card is answered). */
  clearWhen: ClearWhen | ClearWhen[];
  /** The card's "why" line, as the detector wrote it before. */
  why: string;
  /** Agents the card is about (the ladder never hands it to them). */
  about?: string[];
  /** The card starts with the owner, not the CEO (the CEO holds the hold, or the owner's notice after the CEO's). */
  toOwner?: boolean;
};

/** One card per hold: the review-hold detector's key. A hold is raised once, to the CEO or to the owner, never both. */
export const reviewHoldKey = (holdId: string) => `review-hold-unreleased:${holdId}`;
/** One CEO card and one owner notice per stretch of "nothing running": the stretch starts when its clock does. */
export const idleSlotsStretchKey = (companyId: string, since: string) => `idle-slots:${companyId}:${since}`;
export const idleSlotsStretchOwnerKey = (companyId: string, since: string) => `idle-slots-owner:${companyId}:${since}`;

/** The ladder's own fold key for a fault: its open card holds it (alert-kinds.ts faultGroup). */
export const faultFoldKey = (companyId: string, key: string) => `fault:${companyId}:${key}`;

/** The open fault card with this key (its id and when it was raised), or undefined. BOS-3397 needs the id: the owner notice that follows it closes when it is answered. */
export async function openFault(db: Db, companyId: string, key: string): Promise<{ id: string; createdAt: Date } | undefined> {
  const [d] = await db
    .select({ id: decisions.id, createdAt: decisions.createdAt })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.dedupeKey, faultFoldKey(companyId, key)), eq(decisions.status, "open")))
    .limit(1);
  return d;
}

/** Whether a fault card with this key is open now: the detectors raise only when it is not, so one stretch is not raised each pass. */
export async function faultOpen(db: Db, companyId: string, key: string): Promise<boolean> {
  return !!(await openFault(db, companyId, key));
}
