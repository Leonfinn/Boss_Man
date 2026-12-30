// Exit-75 slot timeouts shared by the review gate and the check dispatcher (BOS-169, BOS-4902). A check that only gave up
// waiting for scripts/check-slot.sh's heavy-phase lock ran no step at all, so the result says nothing about the code.
/** True when the check gave up only because it waited too long for the shared heavy-phase lock. Nothing the author wrote failed. */
export function checkWaitedForLock(v: { exitCode: number | null; output: string }): boolean {
  return v.exitCode === 75 && /check-all: gave up waiting for the heavy-phase lock/.test(v.output) && !checkQueueStuck(v);
}
/**
 * True when the queue itself stood still (BOS-370): a check gives up when its place and the slot holders have not changed
 * for CHECK_ALL_STUCK_AFTER (default 2 h, longer than a full check's 90-minute limit and below the runner's 2.5 h
 * no-progress limit, BOS-4902). The merge gate tells the owner at once.
 */
export function checkQueueStuck(v: { exitCode: number | null; output: string }): boolean {
  return v.exitCode === 75 && /check-all: gave up waiting for the heavy-phase lock[^\n]*the queue made no progress for (\d+) min/.test(v.output);
}
/** Either kind of exit-75 slot timeout: the check never ran. */
export function checkTimedOutForSlot(v: { exitCode: number | null; output: string }): boolean {
  return checkWaitedForLock(v) || checkQueueStuck(v);
}
/**
 * BOS-4902: a pre-review check that only timed out waiting for a check slot is queued again, at its old place, this many
 * times in all (the first wait and two more). After the last one, the ticket stays in review and the CEO is told.
 */
export const SLOT_RETRY_ATTEMPTS = 3;
