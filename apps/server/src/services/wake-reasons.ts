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
