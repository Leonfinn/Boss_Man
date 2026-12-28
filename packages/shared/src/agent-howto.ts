// BOS-3713: the two things agents were told in three or four slightly different ways, written once. "How to wait" is
// reused by the schedule_check and set_ticket_state tool texts, the wake prompt and the starter rules; "how to run your
// check" by the request_check and set_ticket_state tool texts and the starter rules. The repo's hand-in file (CLAUDE.md)
// quotes the check text word for word, and a test fails when it drifts. Generic wording only: no company, agent, ticket
// or script names, so the texts hold for any company and repo (the starter-rules test checks this).
import { BLOCKED_DATE_MAX_DAYS, BLOCKED_UNTIL_MAX_DAYS } from "./watchdog.js";

/** How long after a run that made progress Boss Man wakes the agent to carry on, when it set no check itself. */
export const CARRY_ON_MINUTES = 15;

/**
 * What a quick check of Boss Man's own repo took in the week measured by the BOS-3696 review (run time before any wait in the
 * check line): the median, and the time 1 in 10 checks passes. The old claim, "2 to 5 minutes", was the time on an idle machine.
 * Only the repo's hand-in file states these: another project's check is another length.
 */
export const QUICK_CHECK_MEDIAN_MINUTES = 11.3;
export const QUICK_CHECK_SLOW_MINUTES = 22.8;
export const QUICK_CHECK_TIME_TEXT = `A quick check takes about ${Math.round(QUICK_CHECK_MEDIAN_MINUTES)} minutes (1 in 10 take ${Math.round(QUICK_CHECK_SLOW_MINUTES)} or more) once it starts, plus any time it waits in the check line.`;

/**
 * How to wait, in the order to pick: the first line that matches what you wait for. The one place that says how long a
 * Blocked date may be (BLOCKED_DATE_MAX_DAYS) and where a longer wait goes (Backlog, up to BLOCKED_UNTIL_MAX_DAYS).
 */
export const HOW_TO_WAIT =
  "How to wait: pick the first that fits what you wait for. " +
  "(1) Another ticket: update_ticket waitsOn (until merged, the default, or done); a note is not a waits-on link. Work nobody has started stays in Backlog with the link and Boss Man starts it when the link is met; work you already started that now waits moves to Blocked with the link. " +
  "(2) The owner: raise_decision with blocksTicketId. " +
  "(3) Something Boss Man records (a reply, a ticket changing state, a merge, a check result, a card answered): schedule_check with waitFor; its time is only the deadline, and you are not woken just to look. " +
  `(4) An outside service or a known time Boss Man cannot see: Blocked with blocked_until at most ${BLOCKED_DATE_MAX_DAYS} days ahead and a blocked_reason, or for a longer wait Backlog with blocked_until as its re-check date (up to ${BLOCKED_UNTIL_MAX_DAYS} days); a time-only schedule_check needs outside, one line saying what Boss Man cannot see. ` +
  `(5) Your own next batch of work: schedule_check for when to carry on and say when in your state note; if you set nothing, Boss Man wakes you ${CARRY_ON_MINUTES} minutes after a run that made progress. ` +
  "Started work that only waits is Blocked, never In progress. Finished work goes to review and stays there, even while it waits on another ticket.";

/**
 * Record a check failure whose proven cause is not the ticket's own change (a flaky test or a machine fault), so a later
 * failure with the same signature shows the cause and fix on its bounce message (BOS-3671, BOS-4708).
 */
export const WHEN_TO_RECORD_FAILURE =
  "When a check failure has a proven cause that is not the ticket's own change (a flaky test or a machine fault), record the cause and fix with tickets record_failure, so a later check that fails the same way shows a \"Seen before\" line with them on its bounce message.";

/**
 * How to run your check. Before review: the project's typecheck and the tests you added or changed, by path. During the work:
 * request_check. At the end: the move to review, which queues the check itself. The script by hand only when request_check fails.
 */
export const HOW_TO_RUN_CHECK =
  "How to run your check: before you move a ticket to review, run the project's typecheck and the test files you added or changed, named by path (never the whole suite), and fix what you broke. " +
  "For a check in the middle of the work, commit and call request_check: the runner runs it outside your session and wakes you with the result. " +
  "When your code is finished, move the ticket to review: Boss Man queues the quick check itself, holds the ticket as \"Being checked\", opens the reviews on a pass and sends it back with the failing step on a failure. " +
  "Do not also request a check, poll, start a background loop or run the check script by hand, and do not wait in In progress; run the script yourself only if request_check is missing or the request fails. " +
  "Say in your note what you ran and what passed. " +
  WHEN_TO_RECORD_FAILURE;
