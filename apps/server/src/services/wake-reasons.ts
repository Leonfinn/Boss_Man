/**
 * Wake reasons shared by the scheduler and the stuck-work ledger (BOS-4111).
 * Kept in this leaf module (no imports) so a rule module can read the same words as the scheduler
 * without an import cycle through scheduler -> stuck-ledger -> stuck-ledger-runs (same idea as fair-share.ts, BOS-3756).
 */

/** BOS-1555: a finished check's result wake; the agent picks it up before starting anything new. */
export const CHECK_RESULT_REASON = "check_result";

/** BOS-4111: the two by-design priority yields the scheduler applies before its concurrency checks (BOS-1136, BOS-1555). */
export const HELD_ASSIGNED_TICKET = "holding while the agent's assigned ticket starts";
export const HELD_CHECK_RESULT = "holding while the agent's check result is picked up";

/** BOS-5187: a new install still in setup has no working account yet, so its agents' wakes wait here until one is connected. */
export const NO_PLAN_REASON = "waiting for an AI account to be connected";

/**
 * BOS-4735: words a wake's note carries when it asks its agent to act. The writer of the note and the rule that reads it
 * (merge-held-wakes.ts, which drops wakes that ask for nothing on an approved ticket waiting to merge) share them here.
 */
/** An "unblocked" note with a card's answer in it (decisions.ts unblockedNote). */
export const CARD_ANSWER = "the answer was: ";
/** The one question about a "waits until done" link whose blocker has merged (scheduler.ts confirmDoneLinks). */
export const ASKED_ONCE = "This is the only time you are asked: ";
/** A "missed work" wake for an approved plan nobody started (stuck-ledger-runs.ts). */
export const PLAN_APPROVED_NOTE = "The owner approved your plan: start building it now.";
