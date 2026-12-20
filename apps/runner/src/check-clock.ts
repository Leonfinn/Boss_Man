// BOS-2877: the time limit of a server-queued check job. The limit used to be one wall clock from "slot taken": on a busy host
// (3 checks and 2 merge checks sharing the CPU) a quick check whose steps all passed, one after the other, was stopped
// at 30 minutes while a later step (shell tests, the squeeze report) was still running.
// Now the limit is per step: every finished step line (check-quick's PASS/FAIL/SKIP or check-all's "check-all: step ...")
// restarts the clock, so a check that keeps finishing steps is slow, not stuck. A hard cap (CHECK_CAP_FACTOR times the
// limit, from the slot) still stops a check that never ends. A single step that runs past the limit alone is stopped as before.

import { CHECK_CAP_FACTOR } from "@boss-man/shared";

/** The hard cap on a whole check, as a multiple of its per-step limit (BOS-4115: shared with the server's stuck-work ledger). */
export { CHECK_CAP_FACTOR };

// BOS-4461: match check-all's own "check-all: step <name> took <N>s" / "skipped" lines as well as check-quick's PASS/FAIL/SKIP.
const STEP_LINE = /^(?:(?:PASS|FAIL|SKIP) {1,2}\S|check-all: step [A-Za-z0-9:._-]+ (?:took \d+s|skipped)\b)/;

/** True when the output chunk holds a finished-step line as check-quick and check-all print them. */
export function finishesStep(chunk: string): boolean {
  for (const raw of chunk.split("\n")) {
    if (STEP_LINE.test(raw.replace(/\r$/, ""))) return true;
  }
  return false;
}

/**
 * Stateful step detector over streamed output chunks (BOS-4461): buffers the trailing incomplete line across chunks so a
 * finished-step line split between two stdout writes still restarts the clock.
 */
export function createStepWatch() {
  let partial = "";
  return {
    feed(chunk: string): boolean {
      const parts = (partial + chunk).split("\n");
      partial = (parts.pop() ?? "").slice(-300);
      return parts.some((raw) => STEP_LINE.test(raw.replace(/\r$/, "")));
    },
  };
}

/** The time to give the check from `now`: the per-step limit, cut to what is left of the hard cap. 0 means the cap is reached. */
export function stepLimitMs(opts: { now: number; slotTakenAt: number; limitMs: number }): number {
  const capAt = opts.slotTakenAt + opts.limitMs * CHECK_CAP_FACTOR;
  return Math.max(0, Math.min(opts.limitMs, capAt - opts.now));
}
