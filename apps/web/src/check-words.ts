/** The words the app uses for a stored check job (BOS-3648). Shared so a ticket's Checks tab and
 * Settings → check machines' "Last 10 checks" say the same thing, and no stored value is printed as kept. */

/** The check names the ticket's Checks tab uses: what ran, read from the job's kind and scope. */
export const CHECK_WHAT = { quick: "Quick check", full: "Full check", merge: "Merge check" } as const;
export type CheckWhat = keyof typeof CHECK_WHAT;

/** kind is stored as merge or pre_review; scope as quick or full. Together they name the check. */
export const checkWhatOf = (kind: string, scope: string): CheckWhat => (kind === "merge" ? "merge" : scope === "full" ? "full" : "quick");
export const checkKindWords = (kind: string, scope: string): string => CHECK_WHAT[checkWhatOf(kind, scope)];

/** How wide the check ran, in a plain word; the check's own name above already says it, so no code is printed. */
export const CHECK_SCOPE = { quick: "Quick", full: "Full" } as const;
export const checkScopeWords = (scope: string): string => (CHECK_SCOPE as Record<string, string>)[scope] ?? scope.replace(/_/g, " ");

/** Every state a check job is stored in, in the words the ticket's Checks tab uses. */
export const CHECK_RESULT = {
  queued: "queued",
  running: "running",
  passed: "passed",
  failed: "failed",
  stuck: "stuck",
  cancelled: "cancelled",
} as const;
export type CheckResult = keyof typeof CHECK_RESULT;
/** A stored state as the app words it; anything not yet named loses its underscores rather than print a code. */
export const checkResultWords = (state: string): string => (CHECK_RESULT as Record<string, string>)[state] ?? state.split("_").join(" ");
