// Periodic sweeps that put forgotten work in front of the owner:
// - stale blockers (R21): a dependency whose blocker has had no activity for too long;
// - stalled runs (R32): a running agent that has gone quiet. Advisory only: nothing is cancelled
//   (but a run the runner has lost, or a cancel it never confirmed, is ended by the server);
// - missed work (R82): an assigned ticket that is ready to go but that nobody is working on;
// - stalled reviews: a review whose reviewer was woken but never gave a verdict.
// Rows that no longer apply are withdrawn, so the queue only shows live problems.
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lte, max, ne, notInArray, or, sql } from "drizzle-orm";
import { ageWords, boardLane, cleanRecommendedWhy, describeRecurSchedule, failedAfterMerge, goLiveWaitWords, isInfiniteModel, MERGE_MISSED_AFTER_MS, nextRecurDue, parkedOnPurpose, parseRecurSchedule, readCriteria, redact, shortWhyTitle, stateWords, stateWordsInSentence, unreportedAfterMerge, ticketRef, untrusted, type WorkspaceLanded } from "@boss-man/shared";
import { moveTicket } from "./ticket-moves.js";
import { systemMoveTicket } from "./ticket-transition.js";
import { attributeLegacyHoldLinks, heldPriorityTickets, releaseLeftOverlapHolds, settleHeldBeforeReview, type ReconsiderResult } from "./overlap-hold.js";
import { retestOverlapHolds } from "./overlap-retest.js";
import { TRIAL_STEP_BUDGET_MS, trialWithin, type TrialRunners } from "./trial-clash.js";
import { endRemergePending } from "./remerge-pending.js";
import { alertNoBlocker } from "./no-blocker-alert.js";
import { alertUndeliveredQuestions } from "./undelivered-messages.js";
import { reviewReadLine, ticketHasRepo } from "./no-repo-wording.js";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { activity, agents, checkJobs, companies, decisions, engagementMessages, engagements, keyResults, milestones, notifications, objectives, reviewHolds, reviewHoldWaits, reviewRequests, runnerEvents, runners, runs, settings, ticketDependencies, ticketMessages, tickets, wakes } from "../db/schema.js";
import { CANCEL_RUN, ceoFirstMergeNote, CHASE, DROP, KEEP_WAITING, LEAVE_IT, raiseMergeStuck, REASSIGN, REASSIGN_REVIEW, SEND_BACK_FOR_MERGE, TAKE_REVIEW, unblockedNote, WAIT_ANOTHER_HOUR, type DecisionContext } from "./decisions.js";
import type { AlertInput, Ladder } from "./alert-ladder.js";
import { accountUsedUp, heldWords } from "./account-used-up.js";
import type { alertClearing } from "./alert-clearing.js";
import { raiseDueGoalChecks } from "./goal-check.js";
import { raiseHeldPortalCards } from "./feature-portal.js";
import { record } from "./activity.js";
import { planLiveNote, notifyCeoPlansCardClosed } from "./plan-refs.js";
import { agentWipHold, anyCandidateStartOpen, awaitingPlanApprovalSql, busyAgentIds, canStartNow, fullInHandAgentIds, NEXT_UP_STALE_MS, cantMoveFor, nextInHandToLand, nothingToDoFor, readInHandLimits, readWipLimits, ticketIsBlocked, wasStarted, WIP_REFUSED_REASON, workInHandCount } from "./agent-wip.js";
import { openLinkSql } from "./blocker-sql.js";
import { startIdleMergeFixes } from "./merge-check-fix.js";
import { blockedHolds, notOwnCheck, openBlockers, ticketBlockerFinished, ticketBlockerOpenSql, WorkError } from "./ticket-links.js";
import { checkPriority } from "./check-gate.js";
import { getHold, holdBlocksStarts } from "./maintenance.js";
import { sweepPhoneApprove } from "./approve-tokens.js";
import { chaseReadyHolds, heldTicketIds, mergeHolds, mergeWaits, wakeReadyHolds } from "./review-holds.js";
import { escalateStuckLineHolders } from "./line-holder.js";
import { activeRows, endedNormally, endedNormallySql, evaluate, latestRows, fallbackReason, reviewAskPattern, reviewWaitedSince } from "./review-kinds.js";
import { ownerWaitWatch } from "./owner-todo.js";
import { reportDueInfoAnswers } from "./owner-result.js";
import type { NotifyInput } from "./notifications.js";
import { idleSlotsSweep } from "./idle-slots-alert.js";
import type { DetectedFault } from "./stuck-ledger-detectors.js";
import { derivedSignoff, refreshSignoffCards, sweepMissingSignoffs, sweepNoReviewerCards, sweepSignedOffStuck, type SignoffCover } from "./signoff.js";
import { progressSweep } from "./progress.js";
import { noProgressSweep } from "./no-progress.js";
import { runTimeLimitSweep } from "./run-time-limit.js";
import { stepAlone, sweepStepGuard } from "./sweep-step-guard.js";
import { closeOldReportCards } from "./chat-report-back.js";
import { spendRateSweep } from "./spend-rate.js";
import { CHECK_SCRIPT, runRepeatWatch } from "./run-repeat-watch.js";
import { reconcileSweep } from "./spend-reconcile.js";
import { fenceDefaultSweep, guardHoldSweep } from "./fence-default.js";
import { HELD_AGENT } from "./fair-share.js";
import { CARRY_ON_NOTE, IDLE_AGENTS_REASON, IDLE_ENGAGEMENTS_REASON, IDLE_SLOT_REASON, MISSED_REASON, NOTHING_STARTABLE_REASON, REVIEW_REASON, URGENT_IDLE_REASON, type WakeInput } from "./scheduler.js";
import { goLiveWaitOf } from "./go-live-wait.js";
import { PLAN_GRACE_MS, planHoldsAlerts } from "./ceo-plan.js";
import { GIT_RETRY_NOTE } from "./git-transport-fault.js";
import { checkPassedSince, lastAttemptCancelled, lineEvent } from "./merge-line.js";
import { STALE_BLOCKER_CLEANUP_NOTE } from "./queue-cleanup.js";
import { BANNER_FAULT_KINDS } from "./line-faults.js";
import { STANDING_GATE_FAULT } from "./gate-fault-hold.js";
import { waitingForSeat } from "./merge-train.js";
import type { LineFound } from "./stuck-line-rules.js";
import { startForRegularJobs } from "./stuck-ledger.js";
import { engagementCards, STATUS_WORDS, type IdleEngagement } from "./engagement-cards.js";
import { OPEN_ENGAGEMENT, WAITING_ON } from "./engagements.js";
import { shareHeldAgentIds } from "./share-holds.js";

export type SweepLimits = {
  staleAfterMs: number;
  stallAfterMs: number;
  /** A ready, assigned ticket with no activity for this long counts as forgotten (R82). */
  missedAfterMs: number;
  /**
   * An approved ticket whose merge never finished is tried again after this long. It is longer than
   * the server's wait for a merge check, so a check that is still running is never mistaken for one
   * that stopped.
   */
  mergeMissedAfterMs: number;
  /** After a server takes charge, at most this many merges are started from scratch at once; the rest follow as these finish (BOS-1371). Merges whose check is still live are not counted. */
  resumeRestartsAtOnce: number;
  /** BOS-4010: the longest the restart cap may hold one merge back. Past it the merge starts anyway and a "restart-cap-held" fault is raised. */
  restartCapMaxHoldMs: number;
  /** An urgent ticket in progress whose assignee has no live or queued run is woken after this long idle (BOS-346). */
  urgentIdleAfterMs: number;
  /** An agent is nudged about the same ticket at most once per this long (R82). */
  missedEveryMs: number;
  /** "Keep waiting" holds a stall alert off for this long; if the run is still quiet it is raised again. */
  keepWaitingMs: number;
  /** A run whose runner is offline (or never reported it) this long past the stall limit is ended by the server. */
  lostAfterMs: number;
  /** A run with no ticket after this long is flagged to the Scrum Master (BOS-254). */
  ticketlessAfterMs: number;
  /** While the run waits inside a long command (check-all, vitest, tsc), the stall alert waits this long instead (BOS-217). */
  busyStallAfterMs: number;
  /** A quiet run whose runner is connected and still answering pings is probably inside a long command: wait this long too (BOS-217). */
  busyRunnerAfterMs: number;
  /** A run inside scripts/check-quick.sh or check-all.sh may sit silent in the shared check queue; its alert waits this long (BOS-518). */
  checkQueueAfterMs: number;
  /** A run that has said nothing this long after launch, on a connected and settled runner, never began: it is started again (BOS-480). */
  neverStartedAfterMs: number;
  /** How many times a never-started run's wake is queued again before the CEO is told (BOS-480). */
  neverStartedRetries: number;
  /** An in-progress ticket quiet this long may be given a free run slot (BOS-574). Short, but long enough for a run's own carry-on or check to be set first. */
  idleFillAfterMs: number;
  /** One idle-slot wake per ticket per this long (BOS-574). */
  idleFillEveryMs: number;
  /** Idle-slot wakes per ticket in a day; after that the missed-work sweep and its "looks stuck" card take over (BOS-574). */
  idleFillsPerDay: number;
  /** Runs with no progress (no new commit, state change or review verdict) after which the "looks stuck" card recommends Reassign (BOS-612). */
  emptyRunsBeforeReassign: number;
  /** After a CEO plan's deadline the stuck card stays quiet this much longer (BOS-612). */
  planGraceMs: number;
  /** One "agents are idle, hand out work" wake to the CEO per company per this long (BOS-615). */
  idleAskEveryMs: number;
  /** BOS-4206: re-ask the CEO about idle agents this long after the last prompt even when nothing has changed since it (the safety net). */
  idleAskFloorMs: number;
  /** BOS-4301: an open engagement with no message, state change, delivery or sign-off for this long is idle. */
  engagementIdleAfterMs: number;
  /** BOS-4301: how often the idle-engagement check runs; at most once a day. */
  engagementSweepEveryMs: number;
  /** BOS-4301: an engagement the idle check named is not named again for this long, unless something moved on it. */
  engagementReflagMs: number;
  /** More tickets than this in review and the CEO's idle-agents list puts no-code work first (BOS-615). */
  mergeLineLongAt: number;
  /** Free slots and idle agents with nothing that can start for this long: the CEO is told what everything waits on (BOS-1662). */
  nothingStartableAfterMs: number;
  /** After a runner restart, how long its replayed "interrupted" reports get before a run it never reported is closed as lost (BOS-579). */
  restartReplayMs: number;
  /**
   * A run on an `infinite:` model (BOS-279) sends nothing between turns, and Infinite mode can pause for a long
   * time between tokens. Silence this long is normal there, so the stall alert waits this much longer (30 min),
   * and the server's "lost run" ending waits this much longer again past that.
   */
  infiniteStallAfterMs: number;
  /**
   * BOS-3363: a run silent this long on a connected runner, with no command going, is hung: Boss Man stops it, queues its
   * ticket's wake again and raises a "hung_run" card. Before this only a stall card was raised, and on 2 Dec a review run
   * silent from 14:10 was still going at 18:36, holding an update drain. Inside a command it is `hungInCommandAfterMs`, on an
   * `infinite:` model the longer of that and this, and inside a check script (which waits in the shared queue) `checkQueueAfterMs`.
   */
  hungAfterMs: number;
  hungInCommandAfterMs: number;
  /**
   * BOS-3528: while an update or wrap-up hold is on (not a "building" one), an update drain waits on every live run, so a
   * run with no command going is stopped as hung after this much silence instead of `hungAfterMs`. On 4 Dec a run silent
   * from 10:49 held a wrap-up pressed at 11:12 until the CEO stopped it at 11:22. An `infinite:` model keeps its own limit.
   */
  hungDuringDrainMs: number;
  /** BOS-3528: during such a hold, a run inside a command (not a check script) this silent raises one card to the CEO naming it as the run the update waits on. */
  hungDrainCommandAlertMs: number;
};
export const DEFAULT_SWEEP_LIMITS: SweepLimits = {
  staleAfterMs: 24 * 3_600_000,
  stallAfterMs: 5 * 60_000,
  missedAfterMs: 30 * 60_000,
  mergeMissedAfterMs: MERGE_MISSED_AFTER_MS,
  resumeRestartsAtOnce: 4,
  restartCapMaxHoldMs: 60 * 60_000,
  urgentIdleAfterMs: 2 * 60_000,
  missedEveryMs: 4 * 3_600_000,
  keepWaitingMs: 30 * 60_000,
  lostAfterMs: 30 * 60_000,
  ticketlessAfterMs: 10 * 60_000,
  busyStallAfterMs: 15 * 60_000,
  busyRunnerAfterMs: 15 * 60_000,
  checkQueueAfterMs: 2 * 3_600_000,
  neverStartedAfterMs: 3 * 60_000,
  neverStartedRetries: 2,
  idleFillAfterMs: 10 * 60_000,
  idleFillEveryMs: 60 * 60_000,
  idleFillsPerDay: 4,
  emptyRunsBeforeReassign: 3,
  planGraceMs: PLAN_GRACE_MS,
  idleAskEveryMs: 30 * 60_000,
  idleAskFloorMs: 2 * 3_600_000,
  // BOS-4301: 3 days idle; the check runs daily, and a named engagement stays quiet for 7 days.
  engagementIdleAfterMs: 3 * 86_400_000,
  engagementSweepEveryMs: 86_400_000,
  engagementReflagMs: 7 * 86_400_000,
  mergeLineLongAt: 10,
  nothingStartableAfterMs: 30 * 60_000,
  hungAfterMs: 30 * 60_000,
  hungInCommandAfterMs: 50 * 60_000,
  hungDuringDrainMs: 10 * 60_000,
  hungDrainCommandAlertMs: 20 * 60_000,
  restartReplayMs: 2 * 60_000,
  // 30 minutes: six times the normal 5, and twice the busy-command limit. A beta throttle on a free model can
  // easily pause a minute or two at a time; a truly hung free run is still caught, just later (BOS-279).
  infiniteStallAfterMs: 30 * 60_000,
};
/** How many unassigned tickets the CEO's idle-agents wake lists (BOS-615). */
const IDLE_ASK_TICKETS = 8;
/** The wake reason for starting a ticket the WIP limit held, once there is room (BOS-1180); it is the ordinary "assigned" wake, so it is outside the idle-slot allowance. */
const HELD_START_REASON = "assigned";
/** The CEO's idle-agents wake lists work held behind an agent's WIP cap for longer than this (BOS-1180). */
const HELD_LISTED_AFTER_MS = 30 * 60_000;
/** The settings row, per company, holding when "slots free, agents idle, nothing can start" began (BOS-1662). */
const NOTHING_STARTABLE_KEY = "nothing_startable_since:";
/** BOS-4206 / BOS-4594: the last idle-agents prompt's work-list fingerprint, when it was sent, whether starts could open and the idle set it named, per company. */
const IDLE_ASK_KEY = "idle_agents_last:";
/** BOS-4301: when the idle-engagement check last ran, so it runs at most once a day. */
const IDLE_ENGAGEMENTS_SINCE_KEY = "idle_engagements_since";
/** BOS-4301: per company, the engagements its CEO's idle-engagement wake named and when (ISO), so one isn't named again for a week unless it moves. */
const IDLE_ENGAGEMENTS_FLAGGED_KEY = "idle_engagements_flagged:";

/**
 * BOS-4301: the suggested next step for an idle engagement, in plain words. Ours when it is this side's move, theirs otherwise;
 * the tool names wait on the other company's name, which the caller passes in.
 */
function suggestedEngagementStep(status: string, ourMove: boolean, other: string): string {
  switch (status) {
    case "delivered":
      return ourMove ? "sign it off, or ask for a revision if it doesn't meet the criteria" : "chase them to sign off or ask for a revision";
    case "requested":
      return ourMove ? "accept, counter or reject it" : `chase ${other} to respond, or withdraw it`;
    case "countered":
      return ourMove ? "accept or decline their changes, or withdraw" : `chase ${other} to accept or decline your changes`;
    case "accepted":
    case "in_progress":
      return ourMove ? "get the work going and deliver it" : `chase ${other} for progress, or agree a later date`;
    default:
      return ourMove ? "decide the next step" : `chase ${other}, or agree a later date`;
  }
}
/**
 * The line a re-queued wake carries at the end of its note: it is how the retries of one original
 * wake are counted without a column (BOS-480), and it tells the agent why it was started again.
 */
/** BOS-3363: the line a hung run's re-queued wake carries; a run started from it is not re-queued a second time. */
const HUNG_MARK = /\[Boss Man started this again: the earlier run sent nothing for .+ and was stopped as hung\]/;
// BOS-4404: matched anywhere in the note, not only at its end: a note that joined the wake after the mark hid the count,
// which then read 0 again and the retries never stopped.
const RETRY_MARK = /\n*\[Boss Man started this again: the earlier start never began \(retry (\d+) of \d+\)\]/g;
/** The highest retry count marked in a wake's note (0 for none). */
export function neverStartedTries(note: string | null | undefined): number {
  return Math.max(0, ...[...(note ?? "").matchAll(RETRY_MARK)].map((m) => Number(m[1])));
}
// After this many nudges in a day the owner is told instead (R82).
const MISSED_NUDGES_PER_DAY = 2;
/** The wake that tells an author their branch no longer merges while a review waits (BOS-426). */
const CLASH_REASON = "review clash";

/** A clock time in plain words, e.g. "14:05" (UTC, like the rest of the server's notes). */
const hhmm = (d: Date) => d.toISOString().slice(11, 16);
/** The same as CHECK_SCRIPT (run-repeat-watch.ts), as a Postgres regular expression over a stored command or title (BOS-574). */
const CHECK_SCRIPT_SQL = "scripts/check-(quick|all)\\.sh";
/**
 * A run that ended by itself (BOS-574): not cut off (those get a resume wake), not stopped or
 * cancelled by someone, and not failed: a failed run is classed once when it ends (run-error-retry.ts,
 * BOS-2357): resumed by itself if the error passes, a CEO card at once if not. No sweep guesses at it.
 */
const endedByItself = (outcome: string | null) => !!outcome && endedNormally(outcome) && outcome !== "cancelled" && !outcome.startsWith("stopped") && !outcome.startsWith("error");
const ago = (ms: number) => ageWords(ms);
/**
 * BOS-4206 / BOS-4594: what the CEO's idle-agents prompt is about: the unassigned ticket ids, the WIP-held ticket ids
 * and the parked ticket ids. While this is unchanged and nothing could start, the same prompt is not sent again
 * (bar the floor), so a pass where only the idle set or the free-slot count moves does not repeat it.
 */
function idleAskFingerprint(lists: { unassigned: string[]; held: string[]; parked: string[] }): string {
  const sorted = (xs: string[]) => [...xs].sort();
  return JSON.stringify({ unassigned: sorted(lists.unassigned), held: sorted(lists.held), parked: sorted(lists.parked) });
}
const later = (a: Date | null | undefined, b: Date | null | undefined) => (!a ? (b ?? null) : !b || a > b ? a : b);

export function sweepService(db: Db, opts: { limits?: Partial<SweepLimits>; now?: () => Date; wake: (input: WakeInput) => Promise<unknown>; /** Closes every card whose conditions have cleared (DR-016, BOS-470). */ clearAlerts?: () => Promise<number>; /** Raises the CEO card for each roadmap feature with no open ticket (BOS-595); without it that sweep does nothing. */ featuresWithoutTickets?: () => Promise<number>; /** BOS-3632: works out every open feature's release rule again, so one left behind gets put right without a one-off script; without it that step does nothing. */ syncOpenFeatures?: () => Promise<unknown>; /** BOS-3632: re-checks the feature a ticket delivers after this sweep's own moves (`systemMoveTicket` with `onFeature`), so a release is not left for the next pass. */ featureHook?: (featureId: string) => unknown; isConnected: (runnerId: string) => boolean; /** The runner connected only just now, so its queued runs are still starting (BOS-331). */ runnerSettling?: (runnerId: string) => boolean; /** BOS-4404: the time up to which everything the runner sent has been applied (runner-socket.ts runnerCaughtUpTo); without it, now. */ caughtUpTo?: (runnerId: string, t: Date) => Date; /** When the runner's current process was seen to start after a restart, if it was (BOS-579). */ runnerRestartedAt?: (runnerId: string) => Date | null; endRun: (runId: string, outcome: string, at: Date, how?: { interrupted?: boolean }) => Promise<unknown>; /** How many more work runs the company could start now (BOS-574); without it the idle-slot sweep does nothing. */ freeSlots?: (companyId: string) => Promise<number>; /** Queues a wake as given, never merged into another or steered into a live run (BOS-480). */ requeue?: (input: WakeInput) => Promise<unknown>; /** Tells the runner to drop a run it may still be setting up. */ cancelOnRunner?: (runnerId: string, runId: string) => unknown; endUnconfirmedCancels: (t: Date) => Promise<unknown>; /** BOS-4583: queues again the wakes steered into a run that ended without reading them, when the run-ended step missed them; without it that step does nothing. */ requeueSteered?: () => Promise<number>;/** Stops a run through the Stop button's cancel, with the reason it ends under (the run time limit, BOS-846); without it that sweep does nothing. */ cancelRun?: (runId: string, reason: string) => Promise<unknown>; expireAdvice?: () => Promise<unknown>; retryLand?: (ticketId: string) => Promise<unknown>; /** BOS-1647: records the merge of a ticket whose approved head is already in the default branch; false when it isn't there. Without it that sweep does nothing. BOS-5053: `known` is a landed answer already read by `landedCheck`, so no second full diff is needed. */ recordLanded?: (ticketId: string, known?: WorkspaceLanded, timeoutMs?: number) => Promise<boolean>; /** BOS-5053: cheap read-only landed lookup; null when the runner can't answer (older runner), so the sweep falls back to recordLanded's full diff. Throws when the runner fails, so a timeout is not read as "not landed". `timeoutMs` caps the request to the step budget the sweep has left. */ landedCheck?: (ticketId: string, timeoutMs?: number) => Promise<WorkspaceLanded | null>; /** Ends Boss Man's own merge holds whose waits are merged and live, and starts those merges (BOS-1173). */ releaseHolds?: () => Promise<unknown>; /** Withdraws a review round with no verdicts opened on code an earlier round passed (BOS-1173). */ withdrawRepeatRounds?: (judged: Set<string>) => Promise<unknown>; /** Starts an approved merge again when a server takes charge (DR-026). */ resumeLand?: (ticketId: string, adopt?: { commit: string; tree: string; mergeBase?: string | null; mergeBaseTree?: string | null }) => Promise<unknown>; /** Releases a backlog or blocked ticket whose blockers are all done (BOS-603); true if it did something. */ releaseUnblocked?: (ticketId: string) => Promise<boolean>; /** True while a merge for the ticket is running and alive (BOS-362). */ landingActive?: (ticketId: string) => boolean; /** True only while a merge for the ticket is actually running in this process (BOS-1371: the cap counts these, not the alive-beat that outlives a finished merge). */ landingRunning?: (ticketId: string) => boolean; /** The files the ticket's branch would clash with on the default branch; null when that can't be told (BOS-426). */ branchClash?: (ticketId: string) => Promise<{ files: string[]; why?: string } | null>; expireSkills?: () => Promise<unknown>; /** Raises a stalled run or review on the alert ladder (BOS-119). */ alert: (input: AlertInput) => Promise<{ id: string } | null>; /** DR-085 (BOS-3249): raises a detector's card through the ledger's one fault writer, with a fault key; without it that step uses `alert`. */ fault?: (kind: string, input: AlertInput) => Promise<{ id: string } | null>; /** The owner's unanswered ticket messages (BOS-425): the 5-minute re-wake and the 10-minute stand-in. */ ownerReplies?: (t: Date) => Promise<{ rewoken: number; standIns: number }>; /** BOS-3659: the owner chat's unanswered messages: the 180 s "why" line and the restart of a cut-off chat run; without it that step does nothing. */ chatSilence?: (t: Date) => Promise<unknown>; /** The head commit of a ticket's branch on its runner, for telling a run that committed from one that did not (BOS-612). Throws or returns null when it can't be read. */ branchHead?: (ticketId: string) => Promise<string | null>; /** Whether the owner's sign-off on an earlier commit still covers the branch head (BOS-734); null when the runner can't say. */ signoffCovers?: (ticketId: string, signed: string, head?: string) => Promise<SignoffCover | null>; /** Withdraws a card for older code and sends the ticket back for a new review (BOS-734). */ signoffWithdraw?: (ticketId: string, cardHead: string, head: string, why: string) => Promise<unknown>; /** The priority watch (BOS-1514): urgent tickets with no next step under way; without it that sweep does nothing. */ priorityWatch?: () => Promise<unknown>;   /** The merge stall alarm (BOS-1515): an empty train seat or no landing while tickets wait; without it that sweep does nothing. */ mergeStall?: () => Promise<unknown>; /** BOS-2581: a managed milestone turning At risk or Late wakes its CEO once; without it that step does nothing. */ milestoneRisk?: () => Promise<unknown>; /** BOS-2863: event checks past their end date close as "not observed"; those ending within a day warn their assignee; without it that step does nothing. */ eventChecks?: () => Promise<unknown>;/** R46: the idle check slot alarm (a free slot not taking a queued job); without it that sweep does nothing. */ checkIdle?: () => Promise<unknown>; /** BOS-1906: settles tickets "Being checked" whose check has ended; without it that sweep does nothing. */ checkHold?: () => Promise<unknown>; /** The merge line jam alerts (BOS-766); without it that sweep does nothing. */ mergeJam?: () => Promise<{ alerted: number; reminded: number; cleared: number }>; /** Where a failing background step is logged (BOS-2160). */ log?: (message: string) => void; /** BOS-2555: the owner's feed, for a card answer whose result never reached them; without it that step logs and wakes the CEO only. */ notify?: (n: NotifyInput) => Promise<unknown>; /** The company Boss Man's own cards go to; without it a step that keeps failing is logged but raises no card (BOS-2160). */ homeCompany?: () => Promise<string | null>; /** BOS-3345: raises a detector's card through the stuck-work ledger (stuck-ledger.ts raiseDetected): the unreleased review hold and "nothing is running". Without it those two steps do nothing. */ detected?: (input: DetectedFault) => Promise<unknown>; /** BOS-4010: raises a merge-line fault through the stuck-work ledger (ledger.found); without it a merge the restart cap held too long still starts, with no card. */ lineFault?: LineFound; /** BOS-4010: whether a ticket's landing waits for a merge-train seat; defaults to the server's own trains (merge-train.ts). */ waitingForSeat?: (ticketId: string) => boolean; /** BOS-4242: runs a queued delete pass for the gate's bossman-ci/* branches once its window opens, so a ticket's CI branch is never deleted at each push or merge and idle minutes make no GitHub request. Without it that step does nothing. */ ciBranchSweep?: () => Promise<{ deleted: string[] } | unknown>; /** BOS-4575: sends back a ticket left in review past a changes-requested verdict. */ stuckChangesRequested?: (t: Date) => Promise<number>; /** BOS-4470: the runners, for the trial merge that decides a same-files hold; without them nothing is held and the go-live re-test does nothing. */ trialRunners?: TrialRunners; /** BOS-3715: an open ticket three or more finished ones wait on is marked urgent, and the CEO told once; without it that step does nothing. */ raiseCrowded?: () => Promise<unknown> }) {
  const priorityHooks = opts as typeof opts & { reconsiderPriorityHold?: (ticketId: string, trial?: TrialRunners) => Promise<ReconsiderResult> };
  const limits = { ...DEFAULT_SWEEP_LIMITS, ...opts.limits };
  /** BOS-4404: the time up to which the runner's events have been applied (`t` when nothing waits, or without the gauge). */
  const heard = (runnerId: string | null, t: Date): Date => (runnerId && opts.caughtUpTo ? opts.caughtUpTo(runnerId, t) : t);
  const now = opts.now ?? (() => new Date());
  // Repeat review rounds already judged this server run (BOS-1173), so the runner isn't asked about each one every minute.
  // shortcut: in memory; a restart judges each open round once more, which is harmless.
  const judgedRounds = new Set<string>();

  const ownerWait = ownerWaitWatch(db, (companyId, note) => tellCeo(companyId, note), now);
  // BOS-3701: stalled reviews check the used-up account hold first and name the account.
  const usedUp = accountUsedUp(db, { now, alert: opts.alert });

  async function withdraw(ids: string[]) {
    if (!ids.length) return;
    const closed = await db.update(decisions).set({ status: "withdrawn", answeredAt: now(), dedupeKey: null }).where(and(inArray(decisions.id, ids), eq(decisions.status, "open"))).returning({ id: decisions.id, companyId: decisions.companyId });
    // Withdrawn without an answer: their notifications are read now (BOS-413).
    await db.update(notifications).set({ readAt: now() }).where(and(inArray(notifications.decisionId, ids), isNull(notifications.readAt)));
    for (const c of closed) await notifyCeoPlansCardClosed(db, c.companyId, c.id, { how: "closed by Boss Man", detail: "the condition it was raised for no longer applies" });
  }

  /** Tells the company's CEO once, as a ticketless decision wake (one per raised card). */
  async function tellCeo(companyId: string, note: string) {
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (ceo) await opts.wake({ agentId: ceo.id, ticketId: null, reason: "decision", note });
  }

  async function openOfKind(kind: "stale_blocker" | "stalled_run") {
    return db.select().from(decisions).where(and(eq(decisions.kind, kind), eq(decisions.status, "open")));
  }

  /**
   * BOS-4056: what holds the waiting ticket live once its blocker ticket has merged and is only watching: the link is "until
   * done" (an "until merged" one was released at the merge), the blocker has not finished, and the watch is either the
   * blocker's own after-merge criteria not yet reported (no failed one: a failed check is real work, so it can really stall)
   * or a check ticket the blocker created that is still open. That is the blocker working, not a stall; without it the
   * blocker would be watched on its last activity alone. An after-merge check (blocked.checksTicketId) is watched by
   * BOS-3862's rule instead, so it is not counted here.
   *
   * `ownCheckOpen` is true when the blocker has an open check ticket (a ticket with checksTicketId = the blocker, not done).
   */
  const watchHolds = (b: { id: string; systemState: string | null; mergeCommit: string | null; acceptanceCriteria: unknown; stateNote: string | null }, blocked: { checksTicketId: string | null }, until: string, ownCheckOpen: boolean) => {
    if (until !== "done" || !b.mergeCommit || b.systemState === "done" || blocked.checksTicketId === b.id) return false;
    if (ownCheckOpen) return true;
    const criteria = readCriteria(b.acceptanceCriteria);
    return unreportedAfterMerge(criteria, b.stateNote).length > 0 && !failedAfterMerge(criteria, b.stateNote).length;
  };

  /** Company-level stuck-work fault kinds that mean merges are blocked by a shared gate fault (BOS-4286). */
  const SHARED_GATE_FAULT_KINDS = [...BANNER_FAULT_KINDS, "merge-failures"] as const;

  /**
   * BOS-4286: approved blockers in review that are held only by an active merge pause, a shared gate fault (including an
   * answered "Got it" standing gate-fault card, BOS-4262), or an open merge card (a refused push raises one). Only what is
   * live now counts: a past failed attempt with nothing open or standing is a stall. Batched into O(1) queries so the sweep
   * stays constant-query per live dependency count (BOS-409).
   */
  async function approvedHeldByGateOrPause(reviewBlockers: Array<{ id: string; companyId: string }>, t: Date): Promise<Set<string>> {
    if (!reviewBlockers.length) return new Set();
    const reviewIds = reviewBlockers.map((b) => b.id);
    const allReviews = await db.select().from(reviewRequests).where(inArray(reviewRequests.ticketId, reviewIds));
    const byTicket = new Map<string, Array<typeof reviewRequests.$inferSelect>>();
    for (const r of allReviews) {
      const list = byTicket.get(r.ticketId);
      if (list) list.push(r);
      else byTicket.set(r.ticketId, [r]);
    }
    const approvedIds = [...byTicket].flatMap(([id, rows]) => {
      const round = Math.max(...rows.map((r) => r.round));
      return evaluate(rows.filter((r) => r.round === round)) === "passed" ? [id] : [];
    });
    if (!approvedIds.length) return new Set();

    const openSignoffs = new Set(
      (await db
        .select({ ticketId: sql<string>`${decisions.context}->>'ticketId'` })
        .from(decisions)
        .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, inArray(sql`${decisions.context}->>'ticketId'`, approvedIds))))
        .map((r) => r.ticketId),
    );
    const openHolds = await db.select().from(reviewHolds).where(and(eq(reviewHolds.status, "open"), inArray(reviewHolds.ticketId, approvedIds)));
    const manualHoldTickets = new Set(openHolds.filter((h) => h.reviewerAgentId !== null).map((h) => h.ticketId));
    const candidates = approvedIds.filter((id) => !openSignoffs.has(id) && !manualHoldTickets.has(id));
    if (!candidates.length) return new Set();

    const maint = await getHold(db);
    if (maint && holdBlocksStarts(maint, t, "checks")) return new Set(candidates);

    const candidateSet = new Set(candidates);
    const systemHolds = openHolds.filter((h) => h.reviewerAgentId === null && candidateSet.has(h.ticketId));
    const holdTicketById = new Map(systemHolds.map((h) => [h.id, h.ticketId] as const));
    const systemDecisionHeld = new Set(
      systemHolds.length
        ? (await db
            .select({ holdId: reviewHoldWaits.holdId })
            .from(reviewHoldWaits)
            .innerJoin(decisions, eq(decisions.id, reviewHoldWaits.blockerDecisionId))
            .where(and(inArray(reviewHoldWaits.holdId, systemHolds.map((h) => h.id)), or(eq(decisions.status, "open"), STANDING_GATE_FAULT))))
            .flatMap((r) => {
              const tid = holdTicketById.get(r.holdId);
              return tid ? [tid] : [];
            })
        : [],
    );

    const companyByTicket = new Map(reviewBlockers.map((b) => [b.id, b.companyId] as const));
    const candidateCompanies = [...new Set(candidates.map((id) => companyByTicket.get(id)!))];
    const pausedCompanies = new Set(
      (await db.select({ id: companies.id }).from(companies).where(and(inArray(companies.id, candidateCompanies), eq(companies.paused, true)))).map((c) => c.id),
    );
    const faultOrPauseCompanies = new Set(
      (await db
        .select({ companyId: decisions.companyId })
        .from(decisions)
        .where(
          and(
            inArray(decisions.companyId, candidateCompanies),
            or(
              and(
                eq(decisions.status, "open"),
                or(
                  and(
                    sql`(${decisions.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner')`,
                    sql`${decisions.context}->'fault'->>'kind' in (${sql.join(SHARED_GATE_FAULT_KINDS.map((k) => sql`${k}`), sql`, `)})`,
                  ),
                  like(decisions.dedupeKey, "owner-todo:ci-token-paused:%"),
                  like(decisions.dedupeKey, "merge-pause:%"),
                  sql`${decisions.context}->>'type' = 'merge_pause'`,
                ),
              ),
              STANDING_GATE_FAULT,
            ),
          ),
        ))
        .map((r) => r.companyId),
    );

    const checkStuckTickets = new Set(
      (await db
        .select({ ticketId: sql<string>`${decisions.context}->>'ticketId'` })
        .from(decisions)
        .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'check_stuck'`, inArray(sql`${decisions.context}->>'ticketId'`, candidates))))
        .map((r) => r.ticketId),
    );

    return new Set(
      candidates.filter((id) => {
        const cid = companyByTicket.get(id)!;
        return pausedCompanies.has(cid) || faultOrPauseCompanies.has(cid) || systemDecisionHeld.has(id) || checkStuckTickets.has(id);
      }),
    );
  }

  async function staleBlockers(t: Date) {
    // Only live dependencies: the blocked ticket isn't done and no decision stands in for the blocker.
    const deps = await db
      .select({ dep: ticketDependencies, blocked: tickets })
      .from(ticketDependencies)
      .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockedTicketId))
      .where(and(ne(tickets.systemState, "done"), isNull(ticketDependencies.blockerDecisionId)));
    // BOS-4056: one entry per blocker (older code held one per dependency). The question is composed after the loop from
    // every waiting ticket, so a grouped card names all of them.
    type Stale = {
      kind: "ticket" | "engagement";
      header: string;
      titles: string[];
      idle: number;
      options: string[];
      recommended: string;
      why: string;
      companyId: string;
      ctx: Extract<DecisionContext, { type: "stale_blocker" }>;
    };
    const stale = new Map<string, Stale>();
    // BOS-4056: an "until done" link with no written reason to a merged, only-watching blocker is released as "until merged"
    // (what "Drop dependency" on its card did), rather than one stale card per waiting ticket.
    const release: string[] = [];

    const ticketIds = [...new Set(deps.flatMap(({ dep }) => (dep.blockerTicketId ? [dep.blockerTicketId] : [])))];
    const engagementIds = [...new Set(deps.flatMap(({ dep }) => (!dep.blockerTicketId && dep.blockerEngagementId ? [dep.blockerEngagementId] : [])))];
    const blockers = new Map(
      (ticketIds.length ? await db.select({ t: tickets, assignee: agents.name }).from(tickets).leftJoin(agents, eq(agents.id, tickets.assigneeAgentId)).where(inArray(tickets.id, ticketIds)) : []).map((r) => [r.t.id, r] as const),
    );
    const blockerEngagements = new Map((engagementIds.length ? await db.select().from(engagements).where(inArray(engagements.id, engagementIds)) : []).map((e) => [e.id, e] as const));
    // BOS-4056: check tickets one of these blockers created and that are still open are that blocker's watch, not a stall.
    // checksTicketId on a ticket points at the build it checks, so the check's own checksTicketId is the blocker here.
    const ownCheckOpen = new Set(
      ticketIds.length
        ? (await db.select({ id: tickets.checksTicketId }).from(tickets).where(and(inArray(tickets.checksTicketId, ticketIds), ne(tickets.systemState, "done")))).flatMap((r) => (r.id ? [r.id] : []))
        : [],
    );
    // BOS-4275: a blocker in review that already waits on an open merge card or the owner's sign-off card is held on
    // purpose, not stalled: chasing it would only wake its assignee, who cannot retry or unblock the merge.
    const mergeOrSignoffCard = new Set(
      ticketIds.length
        ? (
            await db
              .select({ ticketId: sql<string>`${decisions.context}->>'ticketId'` })
              .from(decisions)
              .where(
                and(
                  eq(decisions.status, "open"),
                  inArray(sql`${decisions.context}->>'type'`, ["check_stuck", "risk_review"]),
                  inArray(sql`${decisions.context}->>'ticketId'`, ticketIds),
                ),
              )
          ).flatMap((r) => (r.ticketId ? [r.ticketId] : []))
        : [],
    );

    // A ticket counts as active if it moved recently or an agent is reporting on it.
    const runActivity = new Map(
      (ticketIds.length ? await db.select({ ticketId: runs.ticketId, at: max(runs.lastEventAt) }).from(runs).where(inArray(runs.ticketId, ticketIds)).groupBy(runs.ticketId) : []).flatMap((r) => (r.ticketId && r.at ? [[r.ticketId, r.at] as const] : [])),
    );
    const msgActivity = new Map(
      (engagementIds.length
        ? await db.select({ id: engagementMessages.engagementId, at: max(engagementMessages.createdAt) }).from(engagementMessages).where(inArray(engagementMessages.engagementId, engagementIds)).groupBy(engagementMessages.engagementId)
        : []
      ).map((r) => [r.id, r.at]),
    );
    // BOS-4286: a card the CEO answered or withdrew (or the one-off clean-up closed) restarts its blocker's clock.
    const blockerKey = sql<string>`coalesce(${decisions.context}->>'blockerTicketId', ${decisions.context}->>'blockerEngagementId')`;
    const blockerIds = [...ticketIds, ...engagementIds];
    const settledAt = new Map(
      (blockerIds.length
        ? await db
            .select({ id: blockerKey, at: max(decisions.answeredAt) })
            .from(decisions)
            .where(
              and(
                eq(decisions.kind, "stale_blocker"),
                inArray(blockerKey, blockerIds),
                or(
                  eq(decisions.status, "answered"),
                  sql`${decisions.context}->'withdrawn'->>'by' = 'ceo'`,
                  sql`${decisions.context}->'withdrawn'->>'note' = ${STALE_BLOCKER_CLEANUP_NOTE}`,
                ),
              ),
            )
            .groupBy(blockerKey)
        : []
      ).flatMap((r) => (r.id && r.at ? [[r.id, r.at] as const] : [])),
    );
    const reviewBlockers = [...blockers.values()]
      .filter((b) => b.t.systemState === "review" && !b.t.mergeCommit)
      .map((b) => ({ id: b.t.id, companyId: b.t.companyId }));
    const gateHeldBlockers = await approvedHeldByGateOrPause(reviewBlockers, t);
    const ceoOnlyLadder = (ticketId: string | null): Ladder => ({
      rung: "ceo",
      since: t.toISOString(),
      ticketId,
      about: [],
      topRung: "ceo",
      hops: [{ to: "ceo", at: t.toISOString(), why: "stale-blocker alerts go to the CEO only" }],
    });

    for (const { dep, blocked } of deps) {
      const ctx: Extract<DecisionContext, { type: "stale_blocker" }> = {
        type: "stale_blocker",
        dependencyId: dep.id,
        blockedTicketId: blocked.id,
        blockerTicketId: dep.blockerTicketId,
        blockerEngagementId: dep.blockerEngagementId,
        ladder: ceoOnlyLadder(dep.blockerTicketId ?? blocked.id),
      };
      if (dep.blockerTicketId) {
        const b = blockers.get(dep.blockerTicketId);
        if (!b || b.t.systemState === "done") continue;
        // BOS-4286: approved work held only by an active merge pause, shared gate fault or gate push refusal is not a stale blocker.
        if (gateHeldBlockers.has(b.t.id)) continue;
        // BOS-4588: a blocker parked in Backlog with a stored re-check date still ahead is waiting on purpose, not stalled.
        if (b.t.systemState === "backlog" && b.t.blockedUntil && b.t.blockedUntil.getTime() > t.getTime()) continue;
        // BOS-4909: a blocker with a CEO plan whose deadline (plus grace) is still ahead is on plan, not stalled.
        if (planHoldsAlerts(b.t, t, limits.planGraceMs)) continue;
        // BOS-4275: a blocker in review with an open merge card or owner sign-off card is waiting on that, not stalled.
        if (b.t.systemState === "review" && mergeOrSignoffCard.has(b.t.id)) continue;
        // BOS-3862: an after-merge check waits by design on the build ticket it checks, until that merges. The build's own waits-on chain is still watched.
        if (blocked.checksTicketId === b.t.id && !b.t.mergeCommit) continue;
        // BOS-4632: the same pair the other way round (a build that gets no merge commit): its own check never holds it.
        if (b.t.checksTicketId === blocked.id && !blocked.mergeCommit) continue;
        // BOS-4249: a link "until merged" is satisfied once the blocker's merge commit is on main (BOS-989), so a merged,
        // watching blocker cannot stall it. BOS-4056 left these rows behind when it released them, so without this a blocker
        // watching its own after-merge work raised a false stale-blocker card on the next sweep. BOS-3862's after-merge check
        // is the exception: once its build merges the check should run, so it is still watched.
        if (dep.until === "merged" && b.t.mergeCommit && blocked.checksTicketId !== b.t.id) continue;
        // BOS-4056: merged and watching its own after-merge work is activity, not a stall: free the link instead of flagging it.
        if (watchHolds(b.t, blocked, dep.until, ownCheckOpen.has(b.t.id))) {
          // BOS-4696: a written reason says the wait must really last until done, so the link stays; only the card is skipped.
          if (!dep.untilReason) release.push(dep.id);
          continue;
        }
        const idle = t.getTime() - later(later(b.t.lastActivityAt, runActivity.get(b.t.id)), settledAt.get(b.t.id))!.getTime();
        if (idle < limits.staleAfterMs) continue;
        const key = `ticket:${b.t.id}`;
        const one = stale.get(key);
        if (one) {
          one.ctx.blockedTicketIds!.push(blocked.id);
          one.titles.push(blocked.title);
          continue;
        }
        const who = b.assignee ? `assigned to ${b.assignee}` : b.t.assignedToOwner ? "assigned to the owner" : "unassigned";
        // The CEO answers these, and Chase wakes agents only, so it reaches nobody on the owner's own ticket.
        const ownerHeld = !b.assignee && b.t.assignedToOwner;
        const recommended = ownerHeld ? LEAVE_IT : b.t.assigneeAgentId ? CHASE : REASSIGN;
        stale.set(key, {
          kind: "ticket",
          header: `"${b.t.title}" (${who}) has blocked`,
          titles: [blocked.title],
          idle,
          options: ownerHeld ? [REASSIGN, LEAVE_IT, DROP] : [CHASE, REASSIGN, LEAVE_IT, DROP],
          // Nobody to chase means it needs an agent.
          recommended,
          why:
            recommended === LEAVE_IT
              ? `the safe choice. "${shortWhyTitle(b.t.title)}" is with the owner, so nothing changes and the work behind it keeps waiting`
              : recommended === CHASE
                ? `${b.assignee ?? "The assignee"} hasn't moved the blocking ticket for ${ago(idle)}; a nudge may restart it and changes nothing else`
                : `nobody is assigned to the blocking ticket, so reassigning gives it someone to act`,
          companyId: blocked.companyId,
          ctx: { ...ctx, blockedTicketIds: [blocked.id] },
        });
      } else if (dep.blockerEngagementId) {
        const e = blockerEngagements.get(dep.blockerEngagementId);
        if (!e || e.status === "signed_off") continue;
        // BOS-4301: an agreed later date means the engagement is waiting on purpose, not stalled.
        if (e.quietUntil && e.quietUntil.getTime() > t.getTime()) continue;
        const idle = t.getTime() - later(later(e.createdAt, msgActivity.get(e.id)), settledAt.get(e.id))!.getTime();
        if (idle < limits.staleAfterMs) continue;
        const key = `engagement:${e.id}`;
        const one = stale.get(key);
        if (one) {
          one.ctx.blockedTicketIds!.push(blocked.id);
          one.titles.push(blocked.title);
          continue;
        }
        const recommended = e.status === "rejected" ? DROP : CHASE;
        stale.set(key, {
          kind: "engagement",
          header: `The engagement "${e.title}" (${e.status.replace("_", " ")}) has blocked`,
          titles: [blocked.title],
          idle,
          options: [CHASE, LEAVE_IT, DROP],
          recommended,
          why:
            recommended === DROP
              ? `"${shortWhyTitle(e.title)}" was rejected, so it won't be finished; dropping the link lets the waiting work carry on`
              : `"${shortWhyTitle(e.title)}" has had no activity for ${ago(idle)}; a nudge may get it moving`,
          companyId: blocked.companyId,
          ctx: { ...ctx, blockedTicketIds: [blocked.id] },
        });
      }
    }

    // BOS-4056: release the reason-less "until done" links of merged, only-watching blockers as "until merged", which also wakes
    // their assignees (a free ticket released by its blocker's merge). The link is kept; a blocker read as stalled above is not freed.
    if (release.length) {
      await db
        .update(ticketDependencies)
        .set({ until: "merged", doneConfirmWokenAt: null })
        .where(inArray(ticketDependencies.id, release));
    }

    // BOS-4056: the card names every ticket the blocker holds, not just the first. One waiting ticket keeps the old wording.
    const titleList = (titles: string[]) => (titles.length === 1 ? `"${titles[0]}"` : `these ${titles.length} tickets: ${titles.map((tt) => `"${tt}"`).join(", ")}`);
    const entries = [...stale.values()].map((s) => ({ ...s, question: `${s.header} ${titleList(s.titles)} with no activity for ${ago(s.idle)}.` }));

    // Withdraw rows that no longer apply, and refresh the open card for a blocker that is still stale to the current set of
    // tickets (BOS-4056: a later dependent, or a card from before this change, would otherwise keep a stale list).
    const open = await openOfKind("stale_blocker");
    const liveKeys = new Set<string>();
    const fresh = new Map(entries.map((e) => [e.kind === "ticket" ? `ticket:${e.ctx.blockerTicketId}` : `engagement:${e.ctx.blockerEngagementId}`, e] as const));
    let raised = 0;
    for (const d of open) {
      const c = d.context as { dependencyId: string; blockerTicketId?: string | null; blockerEngagementId?: string | null };
      const key = c.blockerTicketId ? `ticket:${c.blockerTicketId}` : c.blockerEngagementId ? `engagement:${c.blockerEngagementId}` : `dep:${c.dependencyId}`;
      const e = fresh.get(key);
      if (!e || liveKeys.has(key)) {
        await withdraw([d.id]);
        continue;
      }
      liveKeys.add(key);
      fresh.delete(key);
      const existingLadder = (d.context as { ladder?: Ladder } | null)?.ladder;
      const needsLadder = !existingLadder || existingLadder.rung !== "ceo" || existingLadder.topRung !== "ceo";
      const why = cleanRecommendedWhy(e.why);
      if (d.question !== e.question || JSON.stringify(d.options) !== JSON.stringify(e.options) || d.recommendedOption !== e.recommended || d.recommendedWhy !== why || needsLadder) {
        const ladder: Ladder = existingLadder ? { ...existingLadder, rung: "ceo", topRung: "ceo" } : e.ctx.ladder!;
        await db
          .update(decisions)
          .set({ tier: "ceo", question: e.question, options: e.options, recommendedOption: e.recommended, recommendedWhy: why, context: { ...e.ctx, ladder } })
          .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
      }
    }
    const toTell = new Map<string, string[]>();
    for (const [key, e] of fresh) {
      const [row] = await db
        .insert(decisions)
        .values({ companyId: e.companyId, kind: "stale_blocker", question: e.question, options: e.options, recommendedOption: e.recommended, recommendedWhy: cleanRecommendedWhy(e.why), dedupeKey: key, tier: "ceo", context: e.ctx })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      if (!row) continue;
      liveKeys.add(key);
      raised += 1;
      toTell.set(e.companyId, [...(toTell.get(e.companyId) ?? []), `Decision ${row.id}: ${untrusted("Boss Man decision", e.question)}`]);
    }
    // One wake per company per sweep: these cards reach nobody else.
    for (const [companyId, lines] of toTell) {
      const more = lines.length > 8 ? `\n${lines.length - 8} more are in the decisions list.` : "";
      await tellCeo(companyId, `${lines.length === 1 ? "A stale-blocker alert is" : `${lines.length} stale-blocker alerts are`} waiting for you; only you see ${lines.length === 1 ? "it" : "them"}. Answer with one of the card's options, or withdraw it. If only the owner can move a blocker, ask them with raise_decision.\n${lines.slice(0, 8).join("\n")}${more}`);
    }
    return { open: liveKeys.size, raised };
  }

  /** A run waiting on a permission decision is waiting on the owner, not stalled or lost. */
  async function waitingOnOwner() {
    return new Set(
      (await db.select({ context: decisions.context }).from(decisions).where(and(eq(decisions.kind, "permission"), eq(decisions.status, "open")))).map(
        (d) => (d.context as { runId: string }).runId,
      ),
    );
  }

  /**
   * Runs nobody can vouch for any more: quiet well past the stall limit, and the runner is
   * offline or never reported the run. The server ends them; the stall alert is then withdrawn.
   * A run on a connected runner that has sent anything is left alone, however long its command,
   * unless that runner has restarted since the run began (BOS-579): the new process has none of the
   * old one's runs, and reports those it knew of as interrupted straight after it connects. Any run
   * still open once that replay has had `restartReplayMs` is one it never knew of, and it is closed
   * as lost so it stops holding its agent's and company's run limits.
   */
  async function lostRuns(t: Date) {
    const live = await db
      .select({ run: runs, runnerId: runners.id, bootId: runners.bootId })
      .from(runs)
      .leftJoin(runners, eq(runners.companyId, runs.companyId))
      .where(isNull(runs.endedAt));
    const waiting = await waitingOnOwner();
    let ended = 0;
    for (const r of live) {
      const restarted = r.runnerId ? opts.runnerRestartedAt?.(r.runnerId) : null;
      if (restarted && r.run.lastEventAt && r.run.startedAt < restarted && t.getTime() - restarted.getTime() >= limits.restartReplayMs) {
        // Cut off by the restart: resumed like a run the runner reports as interrupted (BOS-574).
        await opts.endRun(r.run.id, "lost: runner restarted", t, { interrupted: true });
        ended++;
        continue;
      }
      if (waiting.has(r.run.id)) continue;
      // BOS-4421: measured up to where the server has applied this runner's events (heard), not up to now: a run whose
      // "started" waits in our own queue on a connected runner is not lost. An offline runner has no backlog, so heard() is `t`.
      // (The restart window above stays on the clock: a run begun before the runner's restart is gone whatever the queue holds.)
      const idle = heard(r.runnerId, t).getTime() - (r.run.lastEventAt ?? r.run.startedAt).getTime();
      const stall = isInfiniteModel(r.run.model) ? limits.infiniteStallAfterMs : limits.stallAfterMs;
      if (idle < stall + limits.lostAfterMs) continue;
      if (r.runnerId && opts.isConnected(r.runnerId) && r.run.lastEventAt) continue;
      // Cut off, not stopped by anyone: it is resumed like a run the runner reports as interrupted (BOS-574).
      if (r.run.lastEventAt) await opts.endRun(r.run.id, "lost: runner offline", t, { interrupted: true });
      // Never started (the runner was offline throughout, say): its wake is queued again, to start once the runner is back.
      else await endNeverStarted(r.run, r.runnerId, r.bootId, t);
      ended++;
    }
    return ended;
  }

  /**
   * Whether the runner said the run is waiting for the repo lock (BOS-331). Such a run is alive
   * but sends no event of its own until the lock frees, up to 30 minutes, so it is not lost.
   */
  async function waitingForRepoLock(runId: string) {
    const [hit] = await db
      .select({ id: runnerEvents.id })
      .from(runnerEvents)
      .where(and(eq(runnerEvents.type, "runner.log"), sql`${runnerEvents.payload}->>'message' like ${`Run ${runId} is waiting for the repo lock%`}`))
      .limit(1);
    return !!hit;
  }

  /**
   * Runs the runner never began (BOS-480): `run.started` sets `lastEventAt`, so a run without one,
   * this long after launch on a runner that is connected and past its settling time, was lost (most
   * often in a runner restart). It is ended and its wake queued again; nobody is asked to cancel it.
   */
  async function neverStartedRuns(t: Date) {
    const live = await db
      .select({ run: runs, runnerId: runners.id, bootId: runners.bootId })
      .from(runs)
      .innerJoin(runners, eq(runners.companyId, runs.companyId))
      // A run being cancelled is left to the cancel sweep, which ends it within a minute.
      .where(and(isNull(runs.endedAt), isNull(runs.lastEventAt), isNull(runs.cancelRequestedAt)));
    let ended = 0;
    for (const r of live) {
      // BOS-4404: measured up to where the server has applied this runner's events, not up to now: a "started" still
      // waiting in our own queue behind other runs' events is not a run the runner never began.
      // BOS-4404: a run whose runner says it is still setting up (run.setup, repeated every 30 s) is slow, not lost: the
      // silence is measured from its last setup report. The runner's own deadlines end a step that hangs. An older runner
      // sends no reports, and its runs are judged from launch as before.
      const lastSign = Math.max(r.run.startedAt.getTime(), r.run.setupAt?.getTime() ?? 0);
      if (heard(r.runnerId, t).getTime() - lastSign < limits.neverStartedAfterMs) continue;
      if (!opts.isConnected(r.runnerId) || opts.runnerSettling?.(r.runnerId)) continue;
      if (await waitingForRepoLock(r.run.id)) continue;
      if (await endNeverStarted(r.run, r.runnerId, r.bootId, t)) ended++;
    }
    return ended;
  }

  /**
   * Ends a run that never started and queues its wake again: same agent, ticket, reason, note and
   * priority, keeping the run it resumes, with no cause (a retry is not a new link in a chain).
   * After `neverStartedRetries` retries of one wake, the CEO is told instead (BOS-480).
   */
  async function endNeverStarted(run: typeof runs.$inferSelect, runnerId: string | null, bootId: string | null, t: Date) {
    // BOS-4404: the last setup step the runner reported goes in the outcome, so the next stall is proven from the records.
    if ((await opts.endRun(run.id, run.setupStep ? `lost: never started (last step: ${run.setupStep})` : "lost: never started", t)) === false) return false;
    // The runner may still be setting the run up (slow, not lost): stop it there, so the retry can't
    // end up running beside it. A runner that doesn't know the run just reports it ended.
    if (runnerId && opts.isConnected(runnerId)) opts.cancelOnRunner?.(runnerId, run.id);
    const [w] = await db.select().from(wakes).where(eq(wakes.runId, run.id)).limit(1);
    // A deploy's run is not retried: its deploy failed when the run ended, and only a new approval restarts it.
    if (!w || w.deployId || !opts.requeue) return true;
    // BOS-4404: a chat run is asked again by the chat's own end hook (chat.ts onRunEnded), with its back-off and its
    // one line in the chat. Re-queueing it here too made two wakes per lost run, and the chain never ended.
    if (run.purpose === "chat") return true;
    const tries = neverStartedTries(w.note);
    if (tries >= limits.neverStartedRetries) {
      await tellCeoNeverStarted(run.companyId, w, runnerId, bootId);
      return true;
    }
    const note = (w.note ?? "").replace(RETRY_MARK, "");
    const mark = `[Boss Man started this again: the earlier start never began (retry ${tries + 1} of ${limits.neverStartedRetries})]`;
    await opts.requeue({ agentId: w.agentId, ticketId: w.ticketId, reason: w.reason, waitKind: w.waitKind, waitOutside: w.waitOutside, note: note ? `${note}\n\n${mark}` : mark, priority: w.priority, resumeRunId: w.resumeRunId, causedByRunId: null });
    return true;
  }

  /**
   * One CEO card per runner boot lists every agent whose run never started even after its retries
   * (BOS-480, DR-017 D). A later failure on the same boot is added to the open card, not a new one.
   */
  async function tellCeoNeverStarted(companyId: string, w: typeof wakes.$inferSelect, runnerId: string | null, bootId: string | null) {
    const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, w.agentId));
    const [ticket] = w.ticketId ? await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, w.ticketId)) : [];
    const entry = `${agent?.name ?? "An agent"}${ticket ? ` on "${ticket.title}"` : ""}`;
    const question = (list: string[]) =>
      `${list.length === 1 ? "A run" : `${list.length} runs`} never started on the runner, even after Boss Man started ${list.length === 1 ? "it" : "each"} again ${limits.neverStartedRetries} times: ${list.join("; ")}. Boss Man has stopped trying. Check the runner (Settings → Server and runner), then wake ${list.length === 1 ? "the agent" : "these agents"} again.`;
    const dedupeKey = `runner-boot:${runnerId ?? "none"}:${bootId ?? "unknown"}`;
    // The CEO is this card's highest rung (DR-017 A): the `runner_boot` kind's row holds it there (BOS-469).
    // No `cause`, so the ladder doesn't fold it into its generic "N runs" heading: this card keeps its own
    // list of agents and tickets in the question, added to below under the same dedupe key.
    // No `about` or ticket: it lists several agents, and an agent it is about (the CEO itself) would be skipped as a rung.
    // repeat 0: each call is a new failed run, so an answered card never holds the next one back.
    const raised = await opts.alert({ companyId, kind: "runner_boot", question: question([entry]), from: "ceo", dedupeKey, context: { neverStarted: [entry] }, repeat: 0 });
    if (raised) return;
    const [open] = await db.select().from(decisions).where(and(eq(decisions.dedupeKey, dedupeKey), eq(decisions.status, "open")));
    if (!open) return;
    const list = (open.context as { neverStarted?: string[] }).neverStarted ?? [];
    if (list.includes(entry)) return;
    const next = [...list, entry];
    await db
      .update(decisions)
      .set({ question: question(next), context: { ...(open.context as object), neverStarted: next } })
      .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")));
  }

  /**
   * The last thing a run said, if it is still waiting inside a command (BOS-217): a check-all,
   * vitest or tsc that runs for ten minutes is work, not a run that has gone quiet. The runner
   * reports a tool call when it starts and again when it finishes; only a start counts.
   */
  async function busyInCommand(runId: string) {
    const [last] = await db
      .select({ type: runnerEvents.type, payload: runnerEvents.payload })
      .from(runnerEvents)
      .where(and(eq(runnerEvents.type, "run.update"), sql`${runnerEvents.payload}->>'runId' = ${runId}`))
      .orderBy(desc(runnerEvents.seq))
      .limit(1);
    if (!last) return null;
    const update = (last.payload as { update?: { kind?: unknown; title?: unknown; status?: unknown; rawInput?: unknown } } | null)?.update;
    if (!update || ((update.kind !== "tool_call" && update.kind !== "tool_call_update") || update.status !== "in_progress")) return null;
    const raw = (update as { rawInput?: { command?: unknown } }).rawInput?.command;
    const title = typeof update.title === "string" && update.title ? update.title.slice(0, 120) : "a command";
    return { title, checkScript: CHECK_SCRIPT.test(typeof raw === "string" ? raw : "") || CHECK_SCRIPT.test(typeof update.title === "string" ? update.title : "") };
  }

  /**
   * The runs that count as stalled, and new alerts raised. An alert about a run that has ended, or
   * spoken again, is closed by the one closer (DR-016, BOS-470) on its `runActive` condition, whether
   * it sat with the Scrum Master, the CEO or the owner.
   */
  async function stalledRuns(t: Date) {
    const live = await db
      .select({ run: runs, agentName: agents.name, ticketTitle: tickets.title, ticketState: tickets.systemState, runnerId: runners.id, runnerLastSeenAt: runners.lastSeenAt })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(tickets, eq(tickets.id, runs.ticketId))
      .leftJoin(runners, eq(runners.companyId, runs.companyId))
      .where(isNull(runs.endedAt));
    const open = await openOfKind("stalled_run");
    const waiting = await waitingOnOwner();
    const stalled = new Map<string, (typeof live)[number] & { idle: number }>();
    // Whether a run is stalled has to hold both when its alert is open and when one is about to be
    // raised, so an open alert is closed for the same reasons a new one would not be raised.
    const busy = new Map<string, string>();
    const idleOf = async (run: (typeof live)[number], withBusyChecks: boolean) => {
      // BOS-4421: silence is measured up to where the server has applied this runner's events (heard), not up to now.
      const idle = heard(run.runnerId, t).getTime() - (run.run.lastEventAt ?? run.run.startedAt).getTime();
      // Infinite mode (BOS-279) is slow between tokens, so its runs get a longer silence before they count as stalled.
      const infinite = isInfiniteModel(run.run.model);
      const stallAfter = infinite ? Math.max(limits.stallAfterMs, limits.infiniteStallAfterMs) : limits.stallAfterMs;
      // A finished ticket needs no alert about its run, and neither does one waiting on the owner.
      const eligible = !waiting.has(run.run.id) && !!run.runnerId && run.ticketState !== "done";
      if (!eligible) return { idle, stalled: false };
      // A run that has never said anything is not stalled but not started: the never-started sweep
      // retries it, and nobody is asked to cancel it (BOS-480).
      if (!run.run.lastEventAt) return { idle, stalled: false };
      if (!withBusyChecks) return { idle, stalled: true };
      const limitOf = (busyLimit: number) => (infinite ? Math.max(stallAfter, busyLimit) : busyLimit);
      const command = await busyInCommand(run.run.id);
      if (command) {
        busy.set(run.run.id, command.title);
        // A check script waits silently for the shared check slot; the queue can be long, so it gets the longer limit (BOS-518).
        // An infinite-mode run keeps whichever of its own stall limit and the busy limit is longer, so
        // waiting 45 minutes in the check queue is not called a stall (BOS-279 round 2).
        const limit = command.checkScript ? limitOf(limits.checkQueueAfterMs) : limitOf(limits.busyStallAfterMs);
        return { idle, stalled: idle >= limit };
      }
      // The runner answers Boss Man's pings every 15 seconds even mid-command. Events only arrive at
      // tool-call and turn boundaries, so a runner seen well after the last event is inside a long step.
      const lastSeen = run.runnerLastSeenAt?.getTime() ?? 0;
      if (lastSeen > (run.run.lastEventAt ?? run.run.startedAt).getTime() + stallAfter) {
        busy.set(run.run.id, "a long command");
        return { idle, stalled: idle >= limitOf(limits.busyRunnerAfterMs) };
      }
      // The run has been quiet this long with no sign of a command: it is stalled past its own limit.
      return { idle, stalled: idle >= stallAfter };
    };
    for (const r of live) {
      const v = await idleOf(r, true);
      if (v.stalled) stalled.set(r.run.id, { ...r, idle: v.idle });
    }

    // An alert about a run that has ended, or spoken since the alert was raised, is closed by the
    // one closer on its `runActive` condition (DR-016, BOS-470), so the owner never sees one for a
    // run that has moved on. One still sitting inside a long command keeps its alert until the busy
    // limit, as a new alert would. A card with no condition at all (an older one) is closed here as before.
    const untyped = open.filter((d) => !(d.context as { clearWhen?: unknown }).clearWhen);
    await withdraw(untyped.filter((d) => !stalled.has((d.context as { runId?: unknown }).runId as string)).map((d) => d.id));
    // An answered alert frees its key when the run stirred (a later stall is reported again), or,
    // after "Keep waiting", when the run is still quiet this long after the answer.
    const answered = await db
      .select({ id: decisions.id, context: decisions.context, answer: decisions.answer, answeredAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.kind, "stalled_run"), eq(decisions.status, "answered"), isNotNull(decisions.dedupeKey)));
    const free = answered
      .filter((d) => !stalled.has((d.context as { runId: string }).runId) || (d.answer === KEEP_WAITING && d.answeredAt != null && t.getTime() - d.answeredAt.getTime() >= limits.keepWaitingMs))
      .map((d) => d.id);
    if (free.length) await db.update(decisions).set({ dedupeKey: null }).where(inArray(decisions.id, free));

    // One open alert per run: a card already with the team (on any rung) is not raised again, whichever key it uses.
    const alreadyOpen = new Set(open.map((d) => (d.context as { runId?: unknown }).runId).filter((id): id is string => typeof id === "string"));
    let raised = 0;
    for (const [runId, r] of stalled) {
      if (alreadyOpen.has(runId)) continue;
      // BOS-3528: a run already told to stop (the hung stop, or a person's Stop) is ending: a fresh "may be stuck" card about it asks nothing anyone can act on.
      if (r.run.cancelRequestedAt) continue;
      const ctx: DecisionContext = { type: "stalled_run", runnerId: r.runnerId!, runId };
      // A stalled run is the Scrum Master's first, then the CEO, then the owner (BOS-119). It goes
      // on the ladder whether or not the watchdog is switched on; without a Scrum Master it starts at the CEO.
      const row = opts.alert
        ? await opts.alert({
            companyId: r.run.companyId,
            cardKind: "stalled_run",
            kind: "stalled_run",
            cause: { runId },
            question: `${r.agentName ?? "An agent"} has sent nothing for ${ago(r.idle)}${r.ticketTitle ? ` while working on "${r.ticketTitle}"` : ""}. ${busy.get(runId) ? `It is still inside ${busy.get(runId)}, so it may just be a long command.` : "It may be stuck, or busy with a long command."}`,
            options: [KEEP_WAITING, CANCEL_RUN],
            recommended: KEEP_WAITING,
            recommendedWhy: "the safe choice. The run isn't stopped now, and if it is only busy, cancelling would cut its work short",
            from: "scrum_master",
            duty: true,
            ticketId: r.run.ticketId,
            about: [r.run.agentId],
            raisedByAgentId: r.run.agentId,
            dedupeKey: `stalled:${runId}`,
            context: ctx,
            // The run stirring or its ticket finishing closes it (DR-016; the ticketDone row saves waiting for the run to end).
            clearWhen: [{ kind: "runActive", runId }, ...(r.run.ticketId ? [{ kind: "ticketDone" as const, ticketId: r.run.ticketId }] : [])],
          })
        : null;
      if (row) raised++;
    }
    return { open: stalled.size, raised };
  }

  /**
   * BOS-3363: hung runs. A run on a connected runner that has sent nothing past its hung limit (SweepLimits.hungAfterMs) is
   * stopped through the Stop button's cancel, so no update drain waits on it (the drain counts live runs, and an unconfirmed
   * cancel is ended by endUnconfirmedCancels). Its wake is queued again as a fresh start (not a resume of the hung session),
   * once: a run that hangs again after that retry is only stopped, and the card says so. Each stop raises a `hung_run`
   * card for the CEO. A person's "Keep waiting" answer on the run's stall card holds the stop off for one hung limit from the answer; an
   * agent's answer holds nothing (BOS-3528). While an update or wrap-up drain waits, a run with no command going is stopped after
   * `hungDuringDrainMs`, and one inside a long command raises a `hung_drain_command` card instead (BOS-3528). Left alone: a run waiting on a permission answer, the owner's chat, a run already told to stop, one
   * that never started (neverStartedRuns), one whose runner is offline (lostRuns), and any run while its runner is still settling after a reconnect (BOS-3409).
   */
  async function hungRuns(t: Date) {
    if (!opts.cancelRun) return { stopped: 0 };
    const live = await db
      .select({ run: runs, agentName: agents.name, ticketTitle: tickets.title, ticketState: tickets.systemState, runnerId: runners.id })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(tickets, eq(tickets.id, runs.ticketId))
      .leftJoin(runners, eq(runners.companyId, runs.companyId))
      .where(and(isNull(runs.endedAt), isNull(runs.cancelRequestedAt), isNotNull(runs.lastEventAt), sql`${runs.purpose} is distinct from 'chat'`));
    if (!live.length) return { stopped: 0 };
    const waiting = await waitingOnOwner();
    // BOS-3528: an update or wrap-up hold means a drain is waiting on every live run, so silence costs the whole update.
    // A "building" hold waits on an image build, not on runs. A hold that can't be read counts as none (the normal limits).
    const hold = await getHold(db).catch(() => null);
    const draining = !!hold && hold.kind !== "building";
    let stopped = 0;
    for (const r of live) {
      // A runner that only just reconnected has not replayed its events yet: a healthy run's lastEventAt can be old (BOS-3409).
      if (waiting.has(r.run.id) || !r.runnerId || !opts.isConnected(r.runnerId) || opts.runnerSettling?.(r.runnerId)) continue;
      // BOS-4421: measured up to where the server has applied this runner's events, not up to now: a run whose events wait
      // in our own queue behind other runs' events is working, not hung. Once the queue has caught up, heard() is `t`.
      const idle = heard(r.runnerId, t).getTime() - r.run.lastEventAt!.getTime();
      const infinite = isInfiniteModel(r.run.model);
      const own = infinite ? Math.max(limits.hungAfterMs, limits.hungInCommandAfterMs) : limits.hungAfterMs;
      // During a drain a quiet run with no command going gets the short limit; an infinite-mode run is silent between tokens by nature and keeps its own.
      const quietLimit = draining && !infinite ? Math.min(own, limits.hungDuringDrainMs) : own;
      // Cheap first: below the shortest limit nothing more needs reading.
      if (idle < quietLimit) continue;
      const command = await busyInCommand(r.run.id);
      const limit = command ? Math.max(own, command.checkScript ? limits.checkQueueAfterMs : limits.hungInCommandAfterMs) : quietLimit;
      // BOS-3528: a long command during a drain is not stopped (it may be real work), but the CEO is told once that the update waits on it.
      if (command && draining && !command.checkScript && idle >= limits.hungDrainCommandAlertMs && idle < limit) await raiseDrainCommandCard(r, command.title, idle);
      if (idle < limit) continue;
      // BOS-3528: only a person's "Keep waiting" on the run's stall card holds the stop off, for one hung limit from the answer.
      // An agent's answer (the Scrum Master or the CEO, recorded as `settled` or a handled advice) closes the card but defers
      // nothing: on 4 Dec the Scrum Master's one-tap answer, the card's recommended option, pushed the stop from 30 to 60 min.
      const [kept] = await db
        .select({ at: max(decisions.answeredAt) })
        .from(decisions)
        .where(
          and(
            eq(decisions.kind, "stalled_run"),
            eq(decisions.answer, KEEP_WAITING),
            sql`${decisions.context}->>'runId' = ${r.run.id}`,
            sql`${decisions.context}->'settled' is null`,
            sql`coalesce(${decisions.context}->'advice'->>'state', '') <> 'handled'`,
          ),
        );
      if (kept?.at && t.getTime() - kept.at.getTime() < limit) continue;
      const why = `hung: no events for ${Math.round(idle / 60_000)} min`;
      try {
        await opts.cancelRun(r.run.id, why);
      } catch {
        continue; // ended meanwhile: the next pass looks again
      }
      stopped++;
      const [w] = await db.select().from(wakes).where(eq(wakes.runId, r.run.id)).limit(1);
      const retried = HUNG_MARK.test(w?.note ?? "");
      const ticketOpen = !!r.run.ticketId && r.ticketState !== "done";
      let again = false;
      if (w && ticketOpen && !retried && !w.deployId && opts.requeue) {
        const mark = `[Boss Man started this again: the earlier run sent nothing for ${ago(idle)} and was stopped as hung]`;
        // Queued, never launched past an update hold: the scheduler holds it like any work wake until the swap.
        await opts.requeue({ agentId: w.agentId, ticketId: w.ticketId, reason: w.reason, waitKind: w.waitKind, waitOutside: w.waitOutside, note: w.note ? `${w.note}\n\n${mark}` : mark, priority: w.priority, resumeRunId: null, causedByRunId: null });
        again = true;
      }
      const who = r.agentName ?? "An agent";
      const on = r.ticketTitle ? ` on "${r.ticketTitle}"` : " (no ticket)";
      const next = again
        ? "Boss Man has queued its work again as a fresh start; nothing to do unless that one hangs too."
        : retried
          ? "It had already been started again once after a hang, so Boss Man has not started it a third time: look at the agent's model or provider, then wake it."
          : "Nothing was queued again for it.";
      await opts
        .alert({
          companyId: r.run.companyId,
          kind: "hung_run",
          question: `${who}'s run${on} sent nothing for ${ago(idle)} while its runner stayed connected, so Boss Man stopped it as hung. ${next}`,
          options: ["Got it"],
          recommended: "Got it",
          from: "ceo",
          ticketId: r.run.ticketId,
          about: [r.run.agentId],
          dedupeKey: `hung-run:${r.run.id}`,
          clearWhen: [],
          context: { type: "hung_run", runId: r.run.id, requeued: again },
        })
        .catch(() => null);
    }
    return { stopped };

    async function raiseDrainCommandCard(r: (typeof live)[number], title: string, idle: number) {
      if (!opts.alert) return;
      const who = r.agentName ?? "An agent";
      const on = r.ticketTitle ? ` on "${r.ticketTitle}"` : " (no ticket)";
      await opts
        .alert({
          companyId: r.run.companyId,
          kind: "hung_drain_command",
          cause: { runId: r.run.id },
          question: `${who}'s run${on} has been inside ${title} for ${ago(idle)} with nothing sent, and the update waiting to start is held until it ends. Boss Man stops a silent command by itself only after ${ago(limits.hungInCommandAfterMs)}: stop the run now if it is stuck.`,
          options: ["Got it"],
          recommended: "Got it",
          from: "ceo",
          ticketId: r.run.ticketId,
          about: [r.run.agentId],
          dedupeKey: `hung-drain:${r.run.id}`,
          // It speaking again or ending is the answer to "is it stuck".
          clearWhen: [{ kind: "runActive", runId: r.run.id }],
          context: { type: "hung_drain_command", runId: r.run.id },
        })
        .catch(() => null);
    }
  }

  /**
   * A run that has been going this long with no ticket is flagged to the Scrum Master (BOS-254):
   * a run that found nothing to do should end, not sit there saying nothing useful for quarter of
   * an hour. The owner chat is not a ticketless run, and neither is a run that is only waiting on
   * a permission answer (it is the owner's, not a mystery).
   */
  async function longTicketlessRuns(t: Date) {
    const waiting = await waitingOnOwner();
    const live = await db
      .select({ run: runs, agentName: agents.name })
      .from(runs)
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(and(isNull(runs.endedAt), isNull(runs.ticketId), sql`${runs.purpose} is distinct from 'chat'`));
    let raised = 0;
    for (const { run, agentName } of live) {
      if (waiting.has(run.id)) continue;
      if (t.getTime() - run.startedAt.getTime() < limits.ticketlessAfterMs) continue;
      // Say what it is really doing if it says anything at all; otherwise only how long it has run.
      const doing = run.lastEventAt ? `It last did something ${ago(t.getTime() - run.lastEventAt.getTime())} ago.` : "It hasn't reported anything since it started.";
      const row = await opts.alert({
        companyId: run.companyId,
        kind: "ticketless_run",
        question: `${agentName ?? "An agent"} has been running for ${ago(t.getTime() - run.startedAt.getTime())} without a ticket ("${run.origin ?? run.purpose ?? "no reason recorded"}"). ${doing} Settle it: stop the run if there is nothing for it to do, or tell it on the ticket it should be on.`,
        options: ["Got it"],
        recommended: "Got it",
        from: "scrum_master",
        duty: true,
        about: [run.agentId],
        raisedByAgentId: run.agentId,
        dedupeKey: `ticketless:${run.id}`,
        context: { type: "question" },
      });
      if (row) raised++;
    }
    return { raised };
  }

  /**
   * Assigned tickets that are ready to work on but that nothing is working on (R82): a wake was
   * lost, a runner was down, or the agent ended its run early. Tickets in review, plan-first
   * tickets awaiting approval, and unassigned tickets are left alone. An agent runs one ticket at
   * a time, so only idle agents are considered, and each is woken about one ticket per pass.
   */
  // An agent with a live run (chat aside) or any waiting wake is busy: its other tickets are just queued behind that.
  // The rule lives in agent-wip.ts (`agentBusy`, DR-061 Q3); this is its many-agents form.
  const busyAgents = () => busyAgentIds(db);

  // BOS-3150: a step that must not overlap its own earlier, timed-out run.
  const alone = stepAlone();

  /** A review whose turn it is, with an idle reviewer and no verdict: wake the reviewer again, then tell the owner. */
  const clashAskedAt = new Map<string, number>(); // review id -> when the runner was last asked about a clash (BOS-426); lost on restart, harmless because the sweep just asks once more
  async function stalledReviews(t: Date) {
    const result = { woken: 0, gaveUp: 0 };
    const pending = await db
      .selectDistinct({ ticket: tickets })
      .from(reviewRequests)
      .innerJoin(tickets, eq(tickets.id, reviewRequests.ticketId))
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(eq(reviewRequests.status, "pending"), eq(tickets.systemState, "review"), eq(companies.paused, false), lte(reviewRequests.createdAt, new Date(t.getTime() - limits.missedAfterMs))));
    if (!pending.length) return result;
    const busy = await busyAgents();
    const done = new Set<string>();
    // A held ticket is quiet (BOS-808): no review wake and no "review clash" wake to its author while a reviewer holds the merge.
    const heldIds = await heldTicketIds(db, pending.map((p) => p.ticket.id));
    for (const { ticket } of pending) {
      if (heldIds.has(ticket.id)) continue;
      for (const r of activeRows(await latestRows(db, ticket.id))) {
        const agentId = r.reviewerAgentId;
        if (!agentId || done.has(agentId)) continue;
        // A review held by a stand-in (nobody else could take it) is chased even when its holder is busy:
        // the CEO almost always is, and nothing else would ever ask again (BOS-1526).
        const standIn = await fallbackReason(db, ticket, r);
        if (busy.has(agentId) && !standIn) continue;
        const [reviewer] = await db.select({ name: agents.name, paused: agents.paused, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, agentId));
        if (!reviewer || reviewer.paused || reviewer.retiredAt) continue;
        // BOS-3701: checked first. A reviewer whose account is used up can't review until the reset: no chase wake (it
        // would only be held), and the stall goes on the account's card naming the account, never the reviewer.
        const usedUpHold = await usedUp.holdFor(agentId, t);
        if (usedUpHold) {
          await usedUp.noteHeld(ticket.companyId, usedUpHold, `"${ticket.title}": its ${r.kind} review waits because ${heldWords(usedUpHold)}.`);
          done.add(agentId);
          continue;
        }
        // A run that ended after the request counts as the reviewer having looked; give it the usual
        // quiet time. A run that was cut off (interrupted, or lost by the server) never gave a verdict,
        // so it must not hold the re-wake back (DR-017, decision F). The row's createdAt is when it was
        // last asked for (BOS-4603: a reopened row restarts it), so an earlier ask's runs don't count.
        const rowStart = r.createdAt;
        const [last] = await db.select({ at: max(runs.endedAt) }).from(runs).where(and(eq(runs.agentId, agentId), endedNormallySql(runs.outcome)));
        const lastActive = later(rowStart, last?.at)!;
        // A stand-in's other runs don't count as having looked at this review: only the row's age does.
        if (t.getTime() - (standIn ? rowStart : lastActive).getTime() < limits.missedAfterMs) continue;
        // "Leave it another hour" holds this review for another quiet period, starting from the answer,
        // so the CEO's choice isn't re-asked within a minute (BOS-426, BOS-433 fix B).
        const waited = await reviewWaitedSince(db, r.id);
        if (waited && t.getTime() - waited.getTime() < limits.missedAfterMs) continue;
        // A branch that no longer merges is a reason a reviewer sits idle (BOS-426): wake the author to merge
        // main, not the reviewer again, and don't count it as a missed review. The review stays open and resumes.
        // Review wakes name the ticket at the start of their note; the first one counts too. Only wakes
        // since this review was last asked for count (BOS-433, BOS-4603): a reviewer who answered rounds 1-2
        // isn't reported for round 3, nor for an earlier ask of the same row the author reopened.
        const recent = await db
          .select({ id: wakes.id, createdAt: wakes.createdAt })
          .from(wakes)
          .where(and(eq(wakes.agentId, agentId), eq(wakes.reason, REVIEW_REASON), like(wakes.note, reviewAskPattern(ticket.id)), gte(wakes.createdAt, rowStart)))
          .orderBy(desc(wakes.createdAt));
        if (recent[0] && t.getTime() - recent[0].createdAt.getTime() < limits.missedAfterMs) continue;
        // The runner is only asked when a wake would go out: at most once per missedAfterMs per review, since
        // each answer costs a fetch under the project's repo lock. A check that can't answer (null) changes nothing.
        if (ticket.assigneeAgentId && opts.branchClash) {
          const [lastAsk] = await db
            .select({ createdAt: wakes.createdAt })
            .from(wakes)
            .where(and(eq(wakes.agentId, ticket.assigneeAgentId), eq(wakes.reason, CLASH_REASON), eq(wakes.ticketId, ticket.id)))
            .orderBy(desc(wakes.createdAt))
            .limit(1);
          if (lastAsk && t.getTime() - lastAsk.createdAt.getTime() < limits.missedAfterMs) {
            // The author was just told to merge main; leave the reviewer alone meanwhile.
            done.add(agentId);
            continue;
          }
          // Asked recently (clean, unknown or clash alike)? Don't ask again: the give-up path below wakes nobody,
          // so without this a stuck review would cost a fetch every sweep. Lost on restart, which is harmless.
          const askedAt = clashAskedAt.get(r.id);
          const clash = askedAt !== undefined && t.getTime() - askedAt < limits.missedAfterMs ? null : (clashAskedAt.set(r.id, t.getTime()), await opts.branchClash(ticket.id));
          if (clash) {
            await opts.wake({
              agentId: ticket.assigneeAgentId,
              ticketId: ticket.id,
              reason: CLASH_REASON,
              priority: 3,
              note: `- ${ticket.id} "${ticket.title}": the ${r.kind} review is waiting, but your branch no longer merges with the default branch${clash.files.length ? ` (clashes in: ${clash.files.slice(0, 10).join(", ")})` : ""}.${clash.why ? ` The gate can't renumber the migration itself: ${clash.why}.` : ""} Merge origin's default branch into your branch, resolve the conflicts keeping both sides' intent, run the checks, commit, then move the ticket to review again. The review resumes from there.`,
            });
            done.add(agentId);
            continue;
          }
        }
        // A stand-in's review gets the card after an hour (the first wake, then one chase at 30 minutes), not after three nudges.
        if (recent.length > MISSED_NUDGES_PER_DAY || (standIn && recent.length >= 1 && t.getTime() - rowStart.getTime() >= 2 * limits.missedAfterMs)) {
          // The CEO first: stopping or moving a review is beyond the Scrum Master, and the owner
          // should only see this if the CEO doesn't settle it (BOS-119). Real actions on the review,
          // not "Got it": the CEO can take it over, give it to another reviewer, send it back to the
          // author, or leave it another hour (BOS-404, BOS-426, BOS-433 fix B kept its card).
          const row = await opts.alert({
            companyId: ticket.companyId,
            kind: "review_stall",
            question: `"${ticket.title}" is waiting for ${reviewer.name}'s ${r.kind} review. ${reviewer.name} was woken about it this round ${recent.length} times without giving a verdict. What should happen to the review?`,
            options: [TAKE_REVIEW, REASSIGN_REVIEW, SEND_BACK_FOR_MERGE, WAIT_ANOTHER_HOUR],
            recommended: WAIT_ANOTHER_HOUR,
            recommendedWhy: `the safe choice. ${reviewer.name}'s ${r.kind} review stays as it is for one more hour; nothing is lost`,
            from: "ceo",
            ticketId: ticket.id,
            about: [agentId],
            dedupeKey: `review-stall:${r.id}`,
            context: { type: "review_stall", reviewId: r.id, ticketId: ticket.id, reviewerAgentId: agentId, kind: r.kind },
          });
          if (row) result.gaveUp++;
          continue;
        }
        await opts.wake({
          agentId,
          reason: REVIEW_REASON,
          priority: 3,
          note: `- ${ticket.id} "${ticket.title}": still waiting for your ${r.kind} review (round ${r.round}), requested ${ago(t.getTime() - r.createdAt.getTime())} ago.${standIn ? `\n  You hold the ${r.kind} review as a stand-in, not as its usual reviewer: ${standIn}.` : ""}\n  ${reviewReadLine(await ticketHasRepo(db, ticket.id))}.`,
        });
        done.add(agentId);
        result.woken++;
      }
    }
    return result;
  }

  // Tickets this server has already tried merging again, so each gets one automatic retry per server.
  // shortcut: lost on restart, harmless because a restarted server retrying once more is safe: a merge already done is found and closes the ticket.
  const retried = new Set<string>();

  /**
   * Tickets whose reviews all passed but that still sit in review: the merge never finished (the server
   * stopped mid-way, or a deploy handed over while the runner was merging). The merge is tried again once
   * by itself, which is safe (a branch already merged is found and the ticket closes); if that fails too,
   * the owner is asked to merge again or send back. One waiting on the owner's sign-off is left alone.
   */
  /**
   * Approved tickets still in review whose merge isn't running: reviews all passed, no open sign-off, no open
   * merge-stuck card, company not paused, no live merge in this process. Oldest wait is not judged here.
   */
  async function approvedUnmerged() {
    const stuck = await db
      .select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, urgent: tickets.urgent, refusal: tickets.pullRequestNote })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(eq(tickets.systemState, "review"), eq(companies.paused, false)));
    const out: Array<(typeof stuck)[number] & { approvedAt: number }> = [];
    for (const ticket of stuck) {
      const rows = await latestRows(db, ticket.id);
      if (!rows.length || evaluate(rows) !== "passed") continue;
      // A merge that is alive holds the sweep back. Chat, chases and note refreshes on the ticket don't count (BOS-362).
      if (opts.landingActive?.(ticket.id)) continue;
      // BOS-4171: a merge the CEO or the owner stopped with cancel_merge was not interrupted, so neither the retry nor the
      // "merge didn't finish" card applies until someone starts a new attempt (retry_merge or the owner's merge button). The
      // stop is a stored merge-line row, so a server restart still tells it apart from a merge cut off with no stop.
      if (await lastAttemptCancelled(db, ticket.id)) continue;
      // Held at the merge gate (DR-061 Q2b, mergeHolds): the owner's sign-off, a reviewer's hold (BOS-808), a card that
      // holds the merge or a wait on another ticket. Neither a merge retry nor a merge-stuck card for a ticket held on
      // purpose. A plain question linked to the ticket holds nothing, so it no longer stops the sweep.
      if ((await mergeHolds(db, ticket.id)).length) continue;
      // The carried-work card ("merge that one first") is left out of mergeHolds on purpose (BOS-733), but the sweep still
      // waits for it: the merge starts again by itself once the carried ticket lands.
      const [carriedCard] = await db
        .select({ id: decisions.id })
        .from(ticketDependencies)
        .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
        .where(and(eq(ticketDependencies.blockedTicketId, ticket.id), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'carried'`));
      if (carriedCard) continue;
      // Owed the owner's sign-off, card or not: never retried as a merge; the sign-off sweep raises a lost card (BOS-503, DR-021).
      const [full] = await db.select().from(tickets).where(eq(tickets.id, ticket.id));
      if (!full) continue;
      const so = (await derivedSignoff(db, full)).state;
      if (so !== "not_needed" && so !== "signed_off") continue;
      // Only an open card counts: an answered or withdrawn one must not stop the sweep (BOS-362).
      const [asked] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, `merge-stuck:${ticket.id}`), eq(decisions.status, "open")));
      if (asked) continue;
      out.push({ ...ticket, approvedAt: Math.max(...rows.map((r) => (r.decidedAt ?? r.createdAt).getTime())) });
    }
    return out;
  }

  /**
   * A server has just taken charge (DR-026): it holds no merges, so every approved, unmerged ticket whose last
   * approval came before it took charge is started again now, urgent tickets first. Returns how many
   * started and how many must wait (update hold on, or the company's runner not connected yet): the caller
   * asks again until none wait.
   */
  // BOS-1371: tickets already picked up in the current promotion pass-series, so a merge that ended without landing is not started again by the next 10 s pass.
  let resumedFor = 0;
  // shortcut: lost on restart, harmless because a restarted server runs the resume pass afresh and a merge already done is found and closes the ticket.
  const resumed = new Set<string>();
  async function resumeMergesOnPromotion(promotedAt: Date) {
    if (!opts.resumeLand) return { started: 0, waiting: 0 };
    // A resumed merge runs a merge check, so it waits as checks do (BOS-3963).
    if (holdBlocksStarts(await getHold(db), now(), "checks")) return { started: 0, waiting: 1 };
    if (resumedFor !== promotedAt.getTime()) {
      resumedFor = promotedAt.getTime();
      resumed.clear();
      // BOS-1860: a merge's retry after a push/fetch failure waits in memory, so a restart ended it. Its "retrying" flag on
      // the note says nothing now: drop it before the merges start again (a resumed one sets it afresh if it retries).
      await db.update(tickets).set({ stateNoteStaleAt: null, stateNoteStaleReason: null }).where(eq(tickets.stateNoteStaleReason, GIT_RETRY_NOTE)).catch(() => undefined);
    }
    const list = (await approvedUnmerged()).filter((x) => x.approvedAt < promotedAt.getTime() && !resumed.has(x.id));
    list.sort((a, b) => checkPriority(a) - checkPriority(b) || a.approvedAt - b.approvedAt);
    // Held-back tickets are re-listed by this pass, so a ticket that left the list (failed by another route, landed) is not kept from the stuck sweep.
    heldByCap.clear();
    // BOS-4010: the hour's clock (capClock) is kept apart from this pass's list, so a runner blip or a failed start below does not
    // reset it. A ticket that left the list (landed, failed by another route) drops its clock.
    const listed = new Set(list.map((x) => x.id));
    for (const id of [...capClock.keys()]) if (!listed.has(id)) capClock.delete(id);
    let started = 0;
    let waiting = 0;
    let capped = 0;
    // Full restarts still running from earlier passes count against the cap, until their merge check has passed (BOS-3950):
    // after that a merge only waits for GitHub CI, the push or its landing turn, which hold no check slot, so it must not hold a place.
    // BOS-4010: nor while it waits for a merge-train seat. That wait holds no check slot either, and on a busy day it lasts hours: on
    // 8 Dec the 4 places were held by merges queued for a seat, while approvals made after the update joined the train past them.
    let restarting = 0;
    const holders: string[] = [];
    for (const id of resumed) {
      const at = restartedFull.get(id);
      if (at === undefined || !opts.landingRunning?.(id)) continue;
      if (seatWait(id)) continue;
      if (await checkPassedSince(db, id, new Date(at)).catch(() => false)) continue;
      restarting++;
      holders.push(id);
    }
    const t = now().getTime();
    for (const ticket of list) {
      const companyRunners = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, ticket.companyId));
      if (!companyRunners.some((r) => opts.isConnected(r.id))) {
        waiting++;
        // BOS-4010: a merge the cap was already holding keeps its clock while the runner is away, and still counts as capped, so
        // main.ts keeps asking past its 30 minutes and the hour's start and card still happen once the runner is back.
        if (capClock.has(ticket.id)) capped++;
        continue;
      }
      // A merge whose check job is still queued or running on the runner is picked up, not started over (BOS-1371).
      const [live] = await db
        .select({ commit: checkJobs.commit, tree: checkJobs.tree, mergeBase: checkJobs.mergeBase, mergeBaseTree: checkJobs.mergeBaseTree })
        .from(checkJobs)
        .where(and(eq(checkJobs.ticketId, ticket.id), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])))
        .orderBy(desc(checkJobs.queuedAt))
        .limit(1);
      // BOS-4010: the cap only staggers the restarts. A merge it has held for the limit (an hour) starts anyway, and the fault
      // below says the cap kept its places too long, so a counting fault shows within the hour, not after the loop's 6 hours.
      const heldSince = capClock.get(ticket.id);
      const overdue = heldSince !== undefined && t - heldSince >= limits.restartCapMaxHoldMs;
      if (!live && restarting >= limits.resumeRestartsAtOnce && !overdue) {
        waiting++;
        capped++;
        const since = heldSince ?? t;
        capClock.set(ticket.id, since);
        heldByCap.set(ticket.id, since);
        // BOS-4217: record the wait on the merge line with its reason, so the reading can tell the restart cap from a full
        // merge queue. Starting again writes a newer passive "attempt" row (so it is no longer read as waiting), and the hold
        // ends at the next state change: a new seat hold, a check queued, or the ticket leaving or merging.
        await lineEvent(db, { id: ticket.id, companyId: ticket.companyId }, { event: "hold_started", hold: "train", why: "interrupted", note: "waiting to restart after the server restart, a few restarts at a time" });
        continue;
      }
      // BOS-4010: held for the limit (an hour). The card is raised before the start, so a start that fails below still reports
      // it; it names the restarted merges that held the places at this moment, so it says everything even if it closes on the merge.
      if (overdue) await raiseCapHeld(ticket, heldSince!, t, holders);
      // Taken just before the start: it is compared with the merge-line rows' own times, and a quick merge may pass its check before resumeLand returns.
      const startedAtMs = now().getTime();
      const ok = await opts.resumeLand(ticket.id, live ? { commit: live.commit, tree: live.tree, mergeBase: live.mergeBase, mergeBaseTree: live.mergeBaseTree } : undefined).then(() => true, () => false);
      if (!ok) {
        // BOS-4010: a failed start keeps the merge's clock and keeps the loop asking; the next pass tries it again.
        waiting++;
        if (capClock.has(ticket.id)) capped++;
        continue;
      }
      capClock.delete(ticket.id);
      started++;
      resumed.add(ticket.id);
      if (!live) {
        restarting++;
        restartedFull.set(ticket.id, startedAtMs);
        holders.push(ticket.id);
      }
      await record(db, { companyId: ticket.companyId, ticketId: ticket.id, kind: "merge_check_lock_wait", summary: live ? "The server restarted, but this merge's check is still running, so the merge carries on with it. Nothing to do." : "The server restarted during this merge, so it was started again. Nothing to do." });
    }
    return { started, waiting, ...(capped ? { capped } : {}) };
  }

  /** BOS-4010: the restart-cap-held fault for a merge the cap held for the limit; raised once per ticket. */
  async function raiseCapHeld(ticket: { id: string; title: string; companyId: string }, heldSince: number, t: number, holders: string[]) {
    const mins = Math.round((t - heldSince) / 60_000);
    const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
    // The cap is server-wide, so holders may belong to other companies: the card names only this company's, and counts the rest
    // without a title (security review, BOS-4010 round 2), so one company never reads another's ticket titles.
    const rows = holders.length
      ? await db.select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId }).from(tickets).where(inArray(tickets.id, holders)).catch(() => [])
      : [];
    const named = rows.filter((r) => r.companyId === ticket.companyId);
    const others = holders.length - named.length;
    const otherWords = others ? `${named.length ? " and " : ""}${others} ${others === 1 ? "merge" : "merges"} in other companies` : "";
    const who = holders.length
      ? `The places were held by ${named.map((n) => `"${n.title}"`).join(", ")}${otherWords}: each was restarted, is still running, is not waiting for a merge slot and has no passed check since its restart.`
      : "No restarted merge was holding a place at that moment.";
    const words = `"${ticket.title}" waited ${mins} minutes (since ${hhmm(heldSince)}) to restart after the server took charge, held by the limit of ${limits.resumeRestartsAtOnce} merges restarting at once. Boss Man is starting it now (${hhmm(t)}); nothing needs retrying. ${who} Their merge queue (merge_line_records) since ${hhmm(heldSince)} shows why none freed its place.`;
    await opts.lineFault?.("restart-cap-held", { companyId: ticket.companyId, subject: ticket.id, ticketId: ticket.id, ref: { words }, once: true }).catch(() => null);
  }
  // shortcut: lost on restart, harmless because a restarted server retrying a merge once more is safe: a merge already done is found and closes the ticket.
  // BOS-3950: each value is when the merge was restarted, so only a check pass after that moment frees its place under the cap.
  const restartedFull = new Map<string, number>();
  // BOS-1371: merges held back by the restart cap. The 30-minute stuck sweep leaves them alone, or it would restart them all at once and undo the cap.
  // BOS-4010: each value is when the cap first held the merge (ms), for the Merges tab's "stuck". Only the merges this pass held.
  // shortcut: lost on restart, harmless because a restarted server runs the resume pass afresh and the stuck sweep then covers them as before.
  const heldByCap = new Map<string, number>();
  // BOS-4010: when the cap first held each merge not yet started (ms), for the hour's limit. Unlike heldByCap it survives a pass
  // where the runner is away or the start fails, and is dropped once the merge starts or leaves the approved list.
  // shortcut: in memory, so a server restart starts the hour again. That is meant: a new server start begins a new restart
  // series (every place is free again and the list is sorted afresh), so the hour counts from the start that holds the merge.
  // A server restarting more than once an hour shows on its own in the merge line's takeover rows.
  const capClock = new Map<string, number>();
  // BOS-4010: whether a restarted merge waits for a merge-train seat (merge-train.ts); a test may pass its own.
  const seatWait = opts.waitingForSeat ?? waitingForSeat;

  // BOS-1647: when each ticket's branch was last looked up against the default branch, so a pass asks the runner about it at most every 30 minutes.
  // shortcut: lost on restart, harmless because a restarted server just looks once more.
  const landedLooked = new Map<string, number>();
  const LANDED_LOOK_MS = 30 * 60_000;
  const LANDED_PER_PASS = 8;
  // BOS-5053: no new lookup starts after this much of the step's 20 s limit is spent, so a few slow answers can't run it out.
  // Each request is also capped to what is left of this budget (with a floor, so a tiny remainder isn't sent).
  const LANDED_STEP_BUDGET_MS = 9_000;
  const MIN_LANDED_REQUEST_MS = 1_000;
  // BOS-5053 review: where the last pass stopped, so a silent oldest ticket/company doesn't go first every pass.
  // shortcut: in memory; a restart starts from the oldest once more, harmless because the budget bounds each pass.
  let landedAfter: { createdAt: number; id: string } | null = null;

  /**
   * BOS-1647: approved work whose push landed but whose merge was never recorded, wherever the ticket sits now (review, in
   * progress, blocked, ready). The ticket's own landing finds it when it runs again; this covers a ticket that left review
   * before that. Only a ticket with a passed review round and a branch is looked at; the runner says whether its head is on main.
   * BOS-5053: the lookup is the read-only landed request where the runner has it, so a busy repo lock, copy rebuild or full
   * diff can't time the step out. A failed or timed-out lookup is logged and never cached as "not landed"; passes rotate
   * their starting point so a silent runner can't starve another company, and the legacy full-diff fallback is capped to
   * the remaining budget too.
   */
  async function landedUnrecorded(t: Date) {
    if (!opts.recordLanded) return 0;
    const clockMs = () => now().getTime();
    const startedAt = clockMs();
    const open = await db
      .select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId, createdAt: tickets.createdAt })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      // watching: no (DR-080): unmerged branches only, and a watching ticket has merged (or is a no-code check).
      .where(and(inArray(tickets.systemState, ["review", "in_progress", "blocked", "ready"]), isNull(tickets.mergeCommit), isNotNull(tickets.branch), eq(tickets.noCode, false), eq(companies.paused, false)))
      .orderBy(asc(tickets.createdAt), asc(tickets.id));
    const after = (r: { createdAt: Date; id: string }, c: { createdAt: number; id: string }) => {
      const at = r.createdAt.getTime();
      return at > c.createdAt || (at === c.createdAt && r.id > c.id);
    };
    const cursor = landedAfter;
    const ordered = cursor ? [...open.filter((r) => after(r, cursor)), ...open.filter((r) => !after(r, cursor))] : open;
    let recorded = 0;
    let looked = 0;
    const failedCompanies = new Set<string>();
    const staleProjects = new Set<string>();
    const logFailure = (id: string, why: unknown) =>
      opts.log?.(`landed unrecorded: lookup for ticket ${id} failed: ${redact(why instanceof Error ? why.message : String(why)).slice(0, 300)}`);
    const remaining = () => LANDED_STEP_BUDGET_MS - (clockMs() - startedAt);
    const noteAttempt = (r: { createdAt: Date; id: string }) => {
      landedAfter = { createdAt: r.createdAt.getTime(), id: r.id };
    };
    const rotatePast = (match: (r: (typeof open)[number]) => boolean) => {
      const last = [...open].reverse().find(match);
      if (last && (!landedAfter || after(last, landedAfter))) landedAfter = { createdAt: last.createdAt.getTime(), id: last.id };
    };
    for (const row of ordered) {
      const { id, companyId, projectId } = row;
      if (looked >= LANDED_PER_PASS) break;
      if (remaining() < MIN_LANDED_REQUEST_MS) break;
      if (failedCompanies.has(companyId) || staleProjects.has(projectId)) continue;
      if ((landedLooked.get(id) ?? 0) > t.getTime() - LANDED_LOOK_MS) continue;
      // A merge under way finds this by itself.
      if (opts.landingActive?.(id)) continue;
      const rows = await latestRows(db, id);
      if (!rows.length || evaluate(rows) !== "passed") continue;
      if (opts.landedCheck) {
        const left = remaining();
        if (left < MIN_LANDED_REQUEST_MS) break;
        noteAttempt(row);
        let check: WorkspaceLanded | null;
        try {
          check = await opts.landedCheck(id, left);
        } catch (err) {
          logFailure(id, err);
          // The runner failed for this company; other companies may still answer, so skip only this company this pass.
          failedCompanies.add(companyId);
          rotatePast((r) => r.companyId === companyId);
          continue;
        }
        if (check) {
          if (check.staleBase) {
            logFailure(id, check.staleBase);
            // A stalled or failing fetch/base ref is the project's: skip its remaining tickets this pass.
            // A ticket-local failure (missing branch/copy, merge-base error) skips only this ticket.
            if (check.staleScope !== "ticket") {
              staleProjects.add(projectId);
              rotatePast((r) => r.projectId === projectId);
            }
            continue;
          }
          if (!check.inDefaultBranch) {
            landedLooked.set(id, t.getTime());
            looked++;
            continue;
          }
          if (!check.mergedInto) {
            logFailure(id, "the runner said the head is in the default branch but not which commit brought it in");
            continue;
          }
          landedLooked.set(id, t.getTime());
          looked++;
          if (await opts.recordLanded(id, check).catch((err) => (logFailure(id, err), false))) recorded++;
          continue;
        }
        // null: an older runner that can't answer this cheaply; fall through to the full diff path below.
      }
      // BOS-5053: the legacy full-diff fallback gets only what is left of the step budget, and a timeout stays eligible.
      const left = remaining();
      if (left < MIN_LANDED_REQUEST_MS) break;
      noteAttempt(row);
      let ok: boolean;
      try {
        ok = await opts.recordLanded(id, undefined, left);
      } catch (err) {
        logFailure(id, err);
        // A timed-out or offline runner is retried on a later pass, so the ticket is not cached as looked.
        failedCompanies.add(companyId);
        rotatePast((r) => r.companyId === companyId);
        continue;
      }
      landedLooked.set(id, t.getTime());
      looked++;
      if (ok) recorded++;
    }
    return recorded;
  }

  /**
   * BOS-2210: the branch moved off the commit the approvals were given on (the author pushed a fix after the merge sent it
   * back, and it now waits in review for its quick check or new round with the old approvals still the latest). Nothing
   * stopped there: the merge already said "branch changed after approval" and the ticket is with its author, so neither the
   * retry nor the "nothing merged it" card applies. Like BOS-970's dropped-for-newer check, it is left out. A head that only
   * took clean merges of main still counts as approved (the landing merges it); unknown (no stamped head, head unreadable,
   * runner can't say) keeps the card, so a real stop is never hidden.
   */
  async function approvedHeadMoved(ticketId: string): Promise<boolean> {
    if (!opts.branchHead) return false;
    const approved = (await latestRows(db, ticketId)).filter((r) => r.status === "approved");
    const heads = [...new Set(approved.map((r) => r.head).filter((h): h is string => !!h))];
    if (!heads.length) return false;
    const head = await opts.branchHead(ticketId).catch(() => null);
    if (!head) return false;
    // Approvals on different commits (or some unstamped): the landing refuses that ("approved heads differ", BOS-1528) and sends it back, as for a move.
    if (heads.length > 1 || approved.some((r) => !r.head)) return true;
    if (heads[0] === head) return false;
    const cover = opts.signoffCovers ? await opts.signoffCovers(ticketId, heads[0]!, head).catch(() => null) : null;
    return cover ? !cover.covers : false;
  }

  async function unmergedApprovals(t: Date) {
    let raised = 0;
    for (const ticket of await approvedUnmerged()) {
      // Quiet is measured from the last approval (BOS-362).
      if (ticket.approvedAt > t.getTime() - limits.mergeMissedAfterMs) continue;
      if (heldByCap.has(ticket.id)) continue;
      if (await approvedHeadMoved(ticket.id)) continue;
      if (opts.retryLand && !retried.has(ticket.id)) {
        retried.add(ticket.id);
        await opts.retryLand(ticket.id).catch(() => undefined);
        raised++;
        continue;
      }
      // A stored refusal (BOS-684, the carried-work gate) is the reason; then the last merge failure recorded since the
      // approval (BOS-2210: the card used to guess "the server may have restarted" even when the merge had said why);
      // only with neither did the merge simply never finish. Either way the CEO can answer "Run the check again" on the card.
      const [failed] = ticket.refusal ? [] : await db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, ticket.id), eq(activity.kind, "merge_failed"), gte(activity.at, new Date(ticket.approvedAt)))).orderBy(desc(activity.at)).limit(1);
      const why = ticket.refusal
        ? `the merge was refused and the sweep's one retry is used up: ${ticket.refusal.replace(/\.$/, "")}`
        : failed
          ? `it was approved, but the merge stopped: ${failed.summary.replace(/\.$/, "")}`
          : "it was approved, then nothing merged it and no merge result was recorded; the server may have restarted part-way";
      const [card] = await raiseMergeStuck(db, ticket, why);
      if (!card) continue;
      raised++;
      // BOS-1873: the card is on the CEO's rung; wake the CEO so the handover clock starts.
      if (card.ceoFirst) await tellCeo(ticket.companyId, ceoFirstMergeNote(ticket.title, card.id, `the merge didn't finish (${why.slice(0, 300)})`)).catch(() => undefined);
    }
    return raised;
  }

  /**
   * How many runs the assignee has started on the ticket since it last made progress (BOS-612). Progress is a new
   * commit on the branch, a state change or a review verdict. A run start and a state-note edit are not. Null when
   * a commit can't be ruled out (the branch head could not be read), so the caller does not escalate on a guess.
   */
  async function emptyRuns(ticket: typeof tickets.$inferSelect, t: Date): Promise<number | null> {
    let progressAt = ticket.progressAt;
    let known = !ticket.branch;
    if (ticket.branch && opts.branchHead) {
      const head = await opts.branchHead(ticket.id).catch(() => null);
      if (head) {
        known = true;
        if (head !== ticket.progressHead) {
          // A first sighting at the base commit is no commit; any other change is a commit we saw just now.
          if (ticket.progressHead || head !== ticket.baseCommit) progressAt = t;
          await db.update(tickets).set({ progressHead: head, progressAt }).where(eq(tickets.id, ticket.id));
        }
      }
    }
    if (!known) return null;
    const [verdict] = await db.select({ at: max(reviewRequests.decidedAt) }).from(reviewRequests).where(eq(reviewRequests.ticketId, ticket.id));
    // A ticket with no code to commit (noCode, or no branch) does its work in notes and replies, so those count too (BOS-1015).
    let notesAt: Date | null = null;
    if (ticket.noCode || !ticket.branch) {
      const [reply] = await db.select({ at: max(ticketMessages.createdAt) }).from(ticketMessages).where(and(eq(ticketMessages.ticketId, ticket.id), eq(ticketMessages.author, "agent")));
      notesAt = [ticket.stateNoteAt, reply?.at].reduce<Date | null>((m, d) => (d && (!m || d > m) ? d : m), null);
    }
    const since = [ticket.stateChangedAt, verdict?.at, progressAt, notesAt].reduce<Date>((m, d) => (d && d > m ? d : m), new Date(0));
    const started = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, ticket.id), ticket.assigneeAgentId ? eq(runs.agentId, ticket.assigneeAgentId) : undefined, gt(runs.startedAt, since)));
    return started.length;
  }

  /**
   * Backlog or blocked tickets whose blockers are all resolved but were never released (BOS-603: BOS-290 sat
   * two days). A ticket parked on purpose (a "blocked until" time still ahead, or a note that says parked) is
   * left where it is; its assignee is told the blocker finished, once (BOS-742). Also the one-off catch-up after
   * deploy: a released ticket is ready, so it never matches again.
   */
  async function releaseUnblocked() {
    const result = { released: 0, parked: 0 };
    if (!opts.releaseUnblocked) return result;
    const rows = await db
      .select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, stateNote: tickets.stateNote, blockedUntil: tickets.blockedUntil, state: tickets.systemState, assignee: tickets.assigneeAgentId })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      // watching: no (DR-080): a watch leaves by its own end sweep, never by a waits-on release.
      .where(and(inArray(tickets.systemState, ["backlog", "blocked"]), eq(companies.paused, false), sql`exists (select 1 from ticket_dependencies td where td.blocked_ticket_id = ${tickets.id})`, sql`not exists (select 1 from ticket_dependencies td join tickets b on b.id = td.blocker_ticket_id where td.blocked_ticket_id = ${tickets.id} and ${ticketBlockerOpenSql("td", "b")})`,
        // Only if the last blocker finished after the ticket last changed state: a ticket put back in backlog on purpose stays there.
        // A blocker waited on "until merged" finishes at its merge, which stamps its last activity (BOS-989).
        // BOS-4632: a build's own check that is still open holds nothing (notOwnCheck), but it has not finished either, so it frees nothing.
        sql`(select max(greatest(b.state_changed_at, case when td.until = 'merged' and b.merge_commit is not null then b.last_activity_at end)) from ticket_dependencies td join tickets b on b.id = td.blocker_ticket_id where td.blocked_ticket_id = ${tickets.id} and (b.system_state = 'done' or b.checks_ticket_id is distinct from td.blocked_ticket_id)) >${tickets.stateChangedAt}`));
    const byCompany = new Map<string, string[]>();
    for (const { id, title, companyId, stateNote, blockedUntil, state, assignee } of rows) {
      if (await isBlocked(id)) continue;
      // The release returns true for a parked ticket it told the assignee about (BOS-742): it counted, but it did not start.
      const parked = parkedOnPurpose({ stateNote, blockedUntil }, now());
      if (!(await opts.releaseUnblocked(id))) continue;
      if (parked) {
        result.parked++;
        continue;
      }
      // An unassigned backlog ticket only gets its own card (or a watch): nothing was started.
      if (!assignee && state === "backlog") continue;
      result.released++;
      byCompany.set(companyId, [...(byCompany.get(companyId) ?? []), title]);
    }
    // One summary for the CEO the first time the catch-up releases anything, so a ticket held on purpose can be put back.
    for (const [companyId, titles] of byCompany) {
      await db
        .insert(decisions)
        .values({
          companyId,
          kind: "question",
          question: `Tickets that were waiting on finished work have been started: ${titles.map((x) => `"${x}"`).join(", ")}. If any was held on purpose, move it back to backlog; it stays there.`,
          options: ["Got it"],
          recommendedOption: "Got it",
          dedupeKey: `unblocked-catchup:${companyId}`,
          tier: "ceo",
          context: { type: "question" },
        })
        .onConflictDoNothing();
    }
    return result;
  }

  /**
   * BOS-1209: a Blocked ticket that nothing holds any more goes to Ready with a plain note: no dependency row, no open
   * card naming it, no "blocked until" time, and no merged-but-unreported after-merge check. It catches a hold row lost
   * to older code (BOS-382 sat Blocked after the owner approved its plan). Skips a ticket that only just moved, so it
   * never races the write that adds the hold row.
   */
  async function releaseStrandedBlocked(t: Date) {
    const rows = await db
      .select({ id: tickets.id, assigneeAgentId: tickets.assigneeAgentId })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(eq(tickets.systemState, "blocked"), eq(companies.paused, false), lte(tickets.stateChangedAt, new Date(t.getTime() - 10 * 60 * 1000)),
        // Cheap prefilter so the per-ticket rule below only runs for tickets that might be free (BOS-409: reads must not
        // grow with live dependencies). Each line is a hold blockedHolds also finds; it stays the one judge.
        or(isNull(tickets.blockedUntil), lte(tickets.blockedUntil, t)),
        isNull(tickets.goLiveWait),
        sql`not exists (select 1 from decisions d where d.status = 'open' and d.context->>'ticketId' = ${tickets.id}::text)`,
        sql`not ${openLinkSql(tickets.id)}`));
    let released = 0;
    for (const r of rows) {
      // The one "held in Blocked" rule (DR-061 Q2a, BOS-1532), the same one Blocked is accepted by.
      if ((await blockedHolds(db, r.id, { now: t })).length) continue;
      // BOS-2871: an unassigned ticket has no name to read. Comparing the uuid column with "" threw in Postgres and took
      // every later step of the pass down, every minute, on the live server.
      const [name] = r.assigneeAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, r.assigneeAgentId)) : [];
      // BOS-3632: a system move passes `onFeature`, so releasing this ticket re-checks the feature it delivers now
      // rather than waiting for the next pass.
      const moved = await systemMoveTicket(db, { ticketId: r.id, from: ["blocked"], to: "ready", reason: "Boss Man: nothing holds it any more", now: t, onFeature: opts.featureHook, stateNote: r.assigneeAgentId ? `Ready: nothing is holding it any more. Starts when ${name?.name ?? "its assignee"} has a free slot.` : "Ready: nothing is holding it any more. It has no assignee yet." });
      if (!moved) continue;
      released++;
      if (moved.assigneeAgentId)
        await opts.wake({
          agentId: moved.assigneeAgentId,
          ticketId: moved.id,
          reason: "unblocked",
          note: await unblockedNote(db, moved.id, undefined, async () => (opts.branchHead ? opts.branchHead(moved.id).catch(() => null) : undefined)),
        });
    }
    return released;
  }

  /**
   * BOS-3263: regular jobs. A recurring ticket with a schedule that is not paused and whose next time has come is reopened
   * (Done, Blocked, Backlog or Watching -> Ready) and its assignee (the CEO when it has none, or it is paused or gone) is
   * woken. The next time is written first, in the claiming write, from the old time and the clock now: so a server that was
   * down across three slots reopens it once, two passes at once reopen it once, and a restart loses nothing (the time is a
   * column, not a timer). A job still being worked (Ready, In progress, Review) is not stacked: that slot passes, and the
   * next one is counted as usual. Nothing is booked by an agent.
   */
  async function reopenDueRegularJobs(t: Date) {
    const rows = await db
      .select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix, assigneeAgentId: tickets.assigneeAgentId, schedule: tickets.recurSchedule, dueAt: tickets.recurNextAt, state: tickets.systemState })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(eq(tickets.recurring, true), eq(tickets.recurPaused, false), isNotNull(tickets.recurSchedule), isNotNull(tickets.recurNextAt), lte(tickets.recurNextAt, t), eq(companies.paused, false)));
    let reopened = 0;
    let skipped = 0;
    let firstError: unknown;
    for (const r of rows) {
      try {
        const parsed = parseRecurSchedule(r.schedule);
        if (!parsed.ok || !r.dueAt) continue; // a bad row is left alone: the page shows its schedule as it is
        const [owner] = r.assigneeAgentId ? await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, r.assigneeAgentId), eq(agents.paused, false), isNull(agents.retiredAt))) : [];
        const [ceo] = owner ? [] : await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, r.companyId), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
        const who = owner?.id ?? ceo?.id;
        if (!who) continue; // nobody to wake: keep the due time, the next pass tries again
        const nextAt = nextRecurDue(parsed.schedule, t, r.dueAt);
        const [claimed] = await db.update(tickets).set({ recurNextAt: nextAt }).where(and(eq(tickets.id, r.id), eq(tickets.recurNextAt, r.dueAt), eq(tickets.recurPaused, false))).returning({ id: tickets.id });
        if (!claimed) continue;
        const ref = ticketRef(r.prefix, r.number) ?? r.id;
        const when = describeRecurSchedule(parsed.schedule);
        let moved: typeof tickets.$inferSelect | null = null;
        try {
          ({ ticket: moved } = await moveTicket(db, r.id, "ready", {
            from: ["done", "blocked", "backlog", "watching"],
            note: `Boss Man: regular job due again (${when})`,
            overLimit: true,
            internal: true,
            now: t,
            fields: { stateNote: `Regular job, due again (${when}). Starts when ${owner ? "its assignee has" : "an agent has"} a free slot. The next one is ${nextAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`, stateNoteAt: t, blockedUntil: null, blockedUntilReason: null },
          }));
        } catch (e) {
          if (!(e instanceof WorkError && (e.status === 409 || e.status === 404))) throw e;
        }
        if (!moved) {
          skipped++; // still being worked (or it moved meanwhile): this slot passes, and the history says so
          await record(db, { companyId: r.companyId, ticketId: r.id, kind: "regular job skipped", summary: `Regular job (${when}) was due but it is still being worked, so it was not reopened. The next time is ${nextAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`, at: t });
          continue;
        }
        reopened++;
        // BOS-3271: the stuck-work ledger's deadline for a run to start on it. The ledger's own pass writes the same row from
        // the history line (a no-op twice), so a failure here only delays it by a minute.
        await startForRegularJobs(db, { ticketId: r.id, since: t }).catch((err) => opts.log?.(`regular job deadline failed for ${r.id}: ${String((err as Error)?.message ?? err).slice(0, 200)}`));
        await opts.wake({
          agentId: who,
          ticketId: r.id,
          reason: "regular job due",
          note: `${ref} "${r.title}" is a regular job (${when}) and it is due again, so Boss Man moved it to Ready. Read its note and description for what to do this time, do it, and move it to done (or park it) when finished. It reopens by itself at the next time; you book nothing.${owner ? "" : " It has no active assignee, so you are asked."}`,
        }).catch((err) => opts.log?.(`regular job wake failed for ${r.id}: ${String((err as Error)?.message ?? err).slice(0, 200)}`));
      } catch (err) {
        opts.log?.(`regular job ${r.id} failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
        firstError ??= err;
      }
    }
    // Re-throw after the loop so the step guard still names the failed step; the other jobs were handled first.
    if (firstError) throw firstError;
    return { reopened, skipped };
  }

  /**
   * BOS-2997: a Backlog ticket's re-check date has passed. Its assignee is woken (the CEO when it has none, or its assignee
   * is paused or gone) with the reason it was parked. Nothing is moved: the ticket stays in Backlog, and the one who wakes
   * decides. The date is cleared in the same write that claims the ticket, so each date wakes once, even with two passes at once.
   */
  async function wakeDueBacklog(t: Date) {
    const rows = await db
      .select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix, assigneeAgentId: tickets.assigneeAgentId, reason: tickets.blockedUntilReason, blockedUntil: tickets.blockedUntil })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(eq(tickets.systemState, "backlog"), isNotNull(tickets.blockedUntil), lte(tickets.blockedUntil, t), eq(companies.paused, false)));
    let woken = 0;
    let firstError: unknown;
    for (const r of rows) {
      // BOS-3041: find who to wake before claiming, so a ticket nobody can be woken for keeps its date (the next pass retries).
      const [owner] = r.assigneeAgentId ? await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, r.assigneeAgentId), eq(agents.paused, false), isNull(agents.retiredAt))) : [];
      const [ceo] = owner ? [] : await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, r.companyId), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
      const who = owner?.id ?? ceo?.id;
      if (!who) continue;
      const [claimed] = await db
        .update(tickets)
        .set({ blockedUntil: null, blockedUntilReason: null })
        .where(and(eq(tickets.id, r.id), eq(tickets.systemState, "backlog"), isNotNull(tickets.blockedUntil), lte(tickets.blockedUntil, t)))
        .returning({ note: tickets.stateNote });
      if (!claimed) continue;
      try {
        await opts.wake({
          agentId: who,
          ticketId: r.id,
          reason: "backlog re-check",
          note: `${ticketRef(r.prefix, r.number) ?? r.id} "${r.title}" has sat in Backlog with a re-check date, and the date has passed${r.reason ? ` (it was parked for: ${r.reason})` : ""}. Read its note: ${claimed.note?.trim() || "(none)"}. If what it waited for has happened, assign it and move it to ready (or start it); if not, move it to Backlog again with a new blocked_until, or close it. Boss Man moved nothing.${owner ? "" : " It has no active assignee, so you are asked."}`,
        });
      } catch (err) {
        // The wake failed: put the date and reason back (only if nobody set a new one meanwhile) so the next pass tries again.
        opts.log?.(`backlog re-check wake failed for ${r.id}: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
        await db
          .update(tickets)
          .set({ blockedUntil: r.blockedUntil, blockedUntilReason: r.reason })
          .where(and(eq(tickets.id, r.id), eq(tickets.systemState, "backlog"), isNull(tickets.blockedUntil)));
        firstError ??= err;
        continue;
      }
      woken++;
    }
    // Re-throw after the loop so the step guard (BOS-2997) still names the failed step; other tickets were handled first.
    if (firstError) throw firstError;
    return woken;
  }

  /**
   * BOS-1509: the plan's "deadline passed" card in the states missedWork doesn't look at (Backlog, Blocked, Review).
   * A ticket moved out of Ready or In progress used to lose its plan's deadline card for good. One card per plan.
   */
  async function planDeadlineOutsideWork(t: Date) {
    const rows = await db
      .select({ ticket: tickets, agent: agents.name })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      // watching: no (DR-080): a CEO plan deadline is for work not yet merged.
      .where(and(inArray(tickets.systemState, ["backlog", "blocked", "review"]), isNotNull(tickets.ceoPlanDeadline), isNull(tickets.ceoPlanAlertedAt), isNotNull(tickets.ceoPlan), eq(companies.paused, false), lte(tickets.ceoPlanDeadline, new Date(t.getTime() - limits.planGraceMs))));
    let raised = 0;
    for (const { ticket, agent } of rows) {
      const planAt = ticket.ceoPlanDeadline!;
      // BOS-3953: the live note goes after the 300-character cut so a closed card the plan names is never cut off.
      const planLive = await planLiveNote(db, ticket.companyId, ticket.ceoPlan);
      const row = await opts.alert({
        companyId: ticket.companyId,
        kind: "looks_stuck",
        from: "scrum_master",
        duty: true,
        ticketId: ticket.id,
        about: ticket.assigneeAgentId ? [ticket.assigneeAgentId] : [],
        question: `The plan for "${ticket.title}" had a deadline of ${planAt.toISOString().slice(0, 16).replace("T", " ")} UTC and it has passed. The ticket is ${stateWordsInSentence(ticket.systemState)}${agent ? `, assigned to ${agent}` : ""}. The plan was: ${(ticket.ceoPlan ?? "").slice(0, 300)}${planLive}`,
        options: [REASSIGN, "Got it"],
        recommended: "Got it",
        recommendedWhy: `the safe choice. "${shortWhyTitle(ticket.title)}" stays as it is for now; work elsewhere carries on`,
        dedupeKey: `missed:${ticket.id}:plan:${planAt.getTime()}`,
        clearWhen: [{ kind: "ticketDone", ticketId: ticket.id }],
      });
      await db.update(tickets).set({ ceoPlanAlertedAt: t }).where(eq(tickets.id, ticket.id));
      if (row) raised++;
    }
    return raised;
  }

  async function missedWork(t: Date) {
    const planCards = await planDeadlineOutsideWork(t);
    const msObjective = alias(objectives, "ms_objective");
    const rows = await db
      .select({ ticket: tickets, agent: agents.name, krPriority: objectives.priority, msPriority: msObjective.priority })
      .from(tickets)
      .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .leftJoin(keyResults, eq(keyResults.id, tickets.keyResultId))
      .leftJoin(objectives, eq(objectives.id, keyResults.objectiveId))
      .leftJoin(milestones, eq(milestones.id, tickets.milestoneId))
      .leftJoin(msObjective, eq(msObjective.id, milestones.objectiveId))
      .where(
        and(
          inArray(tickets.systemState, ["ready", "in_progress"]),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
          lte(tickets.lastActivityAt, new Date(t.getTime() - limits.missedAfterMs)),
          // Waiting on a scheduled check is a plan, not missed work.
          isNull(tickets.monitorAt),
          // Work that can't move (waiting on an unfinished ticket, an open plan card, a go-live check) isn't forgotten work (DR-061 Q3, BOS-4008).
          sql`not ${cantMoveFor(tickets, { planByCard: true })}`,
          // A watched tree that has stopped is the watcher's to handle: it was woken about this exact state (watch_stopped_fp is cleared when the tree moves).
          sql`not exists (select 1 from tickets watch_root where watch_root.watch_stopped_fp is not null and watch_root.id in (${tickets.id}, ${tickets.parentTicketId}))`,
        ),
      );
    const busy = await busyAgents();
    // Held by the company's share (DR-099): it starts by itself, so it isn't forgotten and must not end in a "looks stuck" card.
    const shareHeld = await shareHeldAgentIds(db);
    // Most important objective first (a lower number is more important; no objective goes last), then idle longest.
    const rank = (c: (typeof rows)[number]) => Math.min(c.krPriority ?? 99, c.msPriority ?? 99);
    const candidates = rows.filter((c) => !busy.has(c.ticket.assigneeAgentId!) && (c.ticket.urgent || !shareHeld.has(c.ticket.assigneeAgentId!))).sort((a, b) => rank(a) - rank(b) || a.ticket.lastActivityAt.getTime() - b.ticket.lastActivityAt.getTime());
    const result = { woken: 0, gaveUp: planCards };
    const done = new Set<string>();
    for (const { ticket, agent } of candidates) {
      const agentId = ticket.assigneeAgentId!;
      if (done.has(agentId)) continue;
      // Blocked the way decisions.ts decides it: any dependency not yet resolved.
      if ((await openBlockers(db, ticket.id)).length) continue;
      // BOS-4177: a Ready ticket held by a start hold (merge/check/owner queue, WIP limit, Next up) cannot start yet;
      // waking the agent only launches a refused run that writes "still held".
      if (ticket.systemState === "ready" && (await agentWipHold(db, ticket)).hold) continue;
      // Active means a run on this ticket that hasn't ended; the last run's end counts as activity.
      const ticketRuns = await db.select({ lastEventAt: runs.lastEventAt, endedAt: runs.endedAt }).from(runs).where(eq(runs.ticketId, ticket.id));
      if (ticketRuns.some((r) => !r.endedAt)) continue;
      const lastActive = ticketRuns.reduce<Date>((m, r) => later(later(m, r.lastEventAt), r.endedAt)!, ticket.lastActivityAt);
      if (t.getTime() - lastActive.getTime() < limits.missedAfterMs) continue;

      // Every wake counts, dropped ones too, so a dropped wake isn't retried every minute.
      const recent = await db
        .select({ id: wakes.id, createdAt: wakes.createdAt })
        .from(wakes)
        .where(and(eq(wakes.agentId, agentId), eq(wakes.ticketId, ticket.id), eq(wakes.reason, MISSED_REASON), gt(wakes.createdAt, new Date(t.getTime() - 86_400_000))))
        .orderBy(desc(wakes.createdAt));
      if (recent[0] && t.getTime() - recent[0].createdAt.getTime() < limits.missedEveryMs) continue;

      // The owner's note about this ticket holds off further wakes until it's answered.
      const [open] = await db.select({ id: decisions.id }).from(decisions).where(and(like(decisions.dedupeKey, `missed:${ticket.id}:%`), eq(decisions.status, "open"))).limit(1);
      if (open) continue;

      // A CEO plan with a deadline holds the card until the deadline plus a grace; after that one card says it passed (BOS-612).
      const planAt = ticket.ceoPlanDeadline;
      if (planAt && planHoldsAlerts(ticket, t, limits.planGraceMs) && recent.length >= MISSED_NUDGES_PER_DAY) continue;
      if (planAt && t.getTime() >= planAt.getTime() + limits.planGraceMs && !ticket.ceoPlanAlertedAt && recent.length >= MISSED_NUDGES_PER_DAY) {
        // BOS-3953: the live note goes after the 300-character cut so a closed card the plan names is never cut off.
        const planLive = await planLiveNote(db, ticket.companyId, ticket.ceoPlan);
        const row = await opts.alert({
            companyId: ticket.companyId,
            kind: "looks_stuck",
            from: "scrum_master",
            duty: true,
            ticketId: ticket.id,
            about: [agentId],
            question: `The plan for "${ticket.title}" had a deadline of ${planAt.toISOString().slice(0, 16).replace("T", " ")} UTC and it has passed with nothing moving. ${agent} was woken about it ${recent.length} times in the last day and nothing is running on it. The plan was: ${(ticket.ceoPlan ?? "").slice(0, 300)}${planLive}`,
            options: [REASSIGN, "Got it"],
            recommended: REASSIGN,
            recommendedWhy: `${agent} was woken ${recent.length} times in the last day with nothing moving, so reassigning gives it to someone else`,
            dedupeKey: `missed:${ticket.id}:plan:${planAt.getTime()}`,
            clearWhen: [{ kind: "ticketDone", ticketId: ticket.id }],
          });
        await db.update(tickets).set({ ceoPlanAlertedAt: t }).where(eq(tickets.id, ticket.id));
        if (row) result.gaveUp++;
        continue;
      }
      if (recent.length >= MISSED_NUDGES_PER_DAY) {
        // One decision per round of nudges: the key names the latest wake.
        const key = `missed:${ticket.id}:${recent[0]!.id}`;
        // An answered card keeps its key, so the insert below would do nothing: skip the runner lookup too (it is a whole-branch diff).
        const [already] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.companyId, ticket.companyId), eq(decisions.dedupeKey, key))).limit(1);
        if (already) continue;
        // Runs that moved nothing: no new commit, state change or review verdict since the last progress (BOS-612).
        const empty = await emptyRuns(ticket, t);
        const reassign = empty !== null && empty >= limits.emptyRunsBeforeReassign;
        // Scrum Master first, then the CEO; the owner only if the CEO escalates it (BOS-1015).
        const row = await opts.alert({
            companyId: ticket.companyId,
            kind: "looks_stuck",
            from: "scrum_master",
            duty: true,
            ticketId: ticket.id,
            about: [agentId],
            question: `"${ticket.title}" looks stuck. ${agent} was woken about it ${recent.length} times in the last day and nothing is running on it; it was last active ${ago(t.getTime() - lastActive.getTime())} ago.${reassign ? ` ${agent} has run on it ${empty} times with no new commit, state change or review, so reassign it (assign_ticket).` : " Look into it, or reassign it."}`,
            options: reassign ? [REASSIGN, "Got it"] : ["Got it"],
            recommended: reassign ? REASSIGN : "Got it",
            ...(reassign ? { recommendedWhy: `${agent} has run on it ${empty} times with no new commit or move, so reassigning gives it to someone else` } : {}),
            dedupeKey: key,
            clearWhen: [{ kind: "ticketDone", ticketId: ticket.id }],
          });
        if (row) result.gaveUp++;
        continue;
      }
      await opts.wake({
        agentId,
        ticketId: ticket.id,
        reason: MISSED_REASON,
        note: `Nothing is running on this ticket, and it was last active at ${lastActive.toISOString().slice(0, 16).replace("T", " ")} UTC (${ago(t.getTime() - lastActive.getTime())} ago). Pick it up, or say why it's stuck.`,
      });
      done.add(agentId);
      result.woken++;
    }
    return result;
  }

  /**
   * An urgent ticket in progress whose assignee has no live or queued run (BOS-346): wake them now,
   * not after the half hour missedWork waits. Scheduled by Boss Man, one wake per ticket at a time.
   */
  async function urgentIdle(t: Date) {
    const rows = await db
      .select({ ticket: tickets })
      .from(tickets)
      .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(
        and(
          eq(tickets.urgent, true),
          eq(tickets.systemState, "in_progress"),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
          lte(tickets.lastActivityAt, new Date(t.getTime() - limits.urgentIdleAfterMs)),
          isNull(tickets.monitorAt),
          sql`not ${cantMoveFor(tickets, { planByCard: true })}`,
        ),
      )
      .orderBy(asc(tickets.lastActivityAt));
    const busy = await busyAgents();
    const result = { woken: 0 };
    for (const { ticket } of rows) {
      const agentId = ticket.assigneeAgentId!;
      if (busy.has(agentId)) continue;
      if ((await openBlockers(db, ticket.id)).length) continue;
      const ticketRuns = await db.select({ lastEventAt: runs.lastEventAt, endedAt: runs.endedAt }).from(runs).where(eq(runs.ticketId, ticket.id));
      if (ticketRuns.some((r) => !r.endedAt)) continue;
      const lastActive = ticketRuns.reduce<Date>((m, r) => later(later(m, r.lastEventAt), r.endedAt)!, ticket.lastActivityAt);
      if (t.getTime() - lastActive.getTime() < limits.urgentIdleAfterMs) continue;
      // One wake per ticket: a recent one (dropped ones too) holds off the next, so a refusal isn't retried every minute.
      const [recent] = await db
        .select({ id: wakes.id })
        .from(wakes)
        .where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, URGENT_IDLE_REASON), gt(wakes.createdAt, new Date(t.getTime() - limits.missedEveryMs))))
        .limit(1);
      if (recent) continue;
      await opts.wake({
        agentId,
        ticketId: ticket.id,
        reason: URGENT_IDLE_REASON,
        priority: 2,
        note: `This ticket is urgent and nothing is running on it (last active ${ago(t.getTime() - lastActive.getTime())} ago). Pick it up now, or say why it's stuck.`,
      });
      busy.add(agentId);
      result.woken++;
    }
    return result;
  }

  /** Whether the ticket still waits on something unfinished, the way decisions.ts decides it. */
  const isBlocked = (ticketId: string) => ticketIsBlocked(db, ticketId);

  /** Whether the run started or waited on scripts/check-quick.sh or check-all.sh: its agent is in the shared check line (BOS-574). */
  async function ranCheckScript(runId: string) {
    const [hit] = await db
      .select({ id: runnerEvents.id })
      .from(runnerEvents)
      .where(
        and(
          eq(runnerEvents.type, "run.update"),
          sql`${runnerEvents.payload}->>'runId' = ${runId}`,
          sql`(coalesce(${runnerEvents.payload}->'update'->'rawInput'->>'command', '') ~ ${CHECK_SCRIPT_SQL} or coalesce(${runnerEvents.payload}->'update'->>'title', '') ~ ${CHECK_SCRIPT_SQL})`,
        ),
      )
      .limit(1);
    return !!hit;
  }

  /**
   * Free run slots go to in-progress work nobody is running (BOS-574, DR-029). A ticket qualifies when
   * its assignee is idle (no live run, no waiting wake), it has no booked check, isn't blocked or held
   * for a plan, has been quiet `idleFillAfterMs`, and its last run ended by itself. A ticket whose last
   * run used the check scripts is waiting in the check line and is left alone: waking it only buys a
   * "still queued" run (DR-027). Urgent first, then the more important objective, then the longest idle;
   * one ticket per agent and no more than the company's free slots per pass; each ticket at most once
   * per `idleFillEveryMs` and `idleFillsPerDay` times a day, at the lowest priority.
   */
  async function idleSlots(t: Date) {
    const result = { woken: 0 };
    if (!opts.freeSlots) return result;
    const msObjective = alias(objectives, "ms_objective");
    const rows = await db
      .select({ ticket: tickets, krPriority: objectives.priority, msPriority: msObjective.priority })
      .from(tickets)
      .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .leftJoin(keyResults, eq(keyResults.id, tickets.keyResultId))
      .leftJoin(objectives, eq(objectives.id, keyResults.objectiveId))
      .leftJoin(milestones, eq(milestones.id, tickets.milestoneId))
      .leftJoin(msObjective, eq(msObjective.id, milestones.objectiveId))
      .where(
        and(
          eq(tickets.systemState, "in_progress"),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
          lte(tickets.lastActivityAt, new Date(t.getTime() - limits.idleFillAfterMs)),
          // A booked check is a plan (DR-027): that agent is woken when it is due.
          isNull(tickets.monitorAt),
          sql`not ${cantMoveFor(tickets, { planByCard: true })}`,
          sql`not exists (select 1 from tickets watch_root where watch_root.watch_stopped_fp is not null and watch_root.id in (${tickets.id}, ${tickets.parentTicketId}))`,
        ),
      );
    const busy = await busyAgents();
    const rank = (c: (typeof rows)[number]) => Math.min(c.krPriority ?? 99, c.msPriority ?? 99);
    const shareHeld = await shareHeldAgentIds(db); // A free slot is no use to work that waits for its company's share.
    const candidates = rows
      .filter((c) => !busy.has(c.ticket.assigneeAgentId!) && (c.ticket.urgent || !shareHeld.has(c.ticket.assigneeAgentId!)))
      .sort((a, b) => Number(b.ticket.urgent) - Number(a.ticket.urgent) || rank(a) - rank(b) || a.ticket.lastActivityAt.getTime() - b.ticket.lastActivityAt.getTime());
    const room = new Map<string, number>();
    for (const { ticket } of candidates) {
      const agentId = ticket.assigneeAgentId!;
      if (busy.has(agentId)) continue;
      if (!room.has(ticket.companyId)) room.set(ticket.companyId, await opts.freeSlots(ticket.companyId));
      if ((room.get(ticket.companyId) ?? 0) <= 0) continue;
      if (await isBlocked(ticket.id)) continue;
      const [live] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, ticket.id), isNull(runs.endedAt))).limit(1);
      if (live) continue;
      const [last] = await db
        .select({ id: runs.id, outcome: runs.outcome, lastEventAt: runs.lastEventAt, endedAt: runs.endedAt })
        .from(runs)
        .where(and(eq(runs.ticketId, ticket.id), eq(runs.agentId, agentId)))
        .orderBy(desc(runs.startedAt))
        .limit(1);
      const lastActive = later(later(ticket.lastActivityAt, last?.lastEventAt), last?.endedAt)!;
      if (t.getTime() - lastActive.getTime() < limits.idleFillAfterMs) continue;
      if (last) {
        if (!endedByItself(last.outcome)) continue;
        if (t.getTime() - lastActive.getTime() < limits.checkQueueAfterMs && (await ranCheckScript(last.id))) continue;
      }
      // Dropped wakes count too, so a refused one isn't tried again every minute.
      const recent = await db
        .select({ createdAt: wakes.createdAt })
        .from(wakes)
        .where(and(eq(wakes.ticketId, ticket.id), eq(wakes.reason, IDLE_SLOT_REASON), gt(wakes.createdAt, new Date(t.getTime() - 86_400_000))))
        .orderBy(desc(wakes.createdAt));
      if (recent[0] && t.getTime() - recent[0].createdAt.getTime() < limits.idleFillEveryMs) continue;
      if (recent.length >= limits.idleFillsPerDay) continue;
      await opts.wake({
        agentId,
        ticketId: ticket.id,
        reason: IDLE_SLOT_REASON,
        priority: 1,
        note: `A run slot is free and this ticket is in progress with nothing running and no check booked (last active ${ago(t.getTime() - lastActive.getTime())} ago, at ${hhmm(lastActive)} UTC). Carry on with it. If you are waiting on something (a check, a review, a person), call schedule_check with waitFor (the event you wait for; your time is only its deadline), or outside for a service Boss Man cannot see, so Boss Man doesn't wake you before then; if it's finished, move it on.`,
      });
      busy.add(agentId);
      room.set(ticket.companyId, (room.get(ticket.companyId) ?? 0) - 1);
      result.woken++;
    }
    const roomIn = async (companyId: string) => {
      if (!room.has(companyId)) room.set(companyId, await opts.freeSlots!(companyId));
      return room.get(companyId) ?? 0;
    };
    const ready = await readySlots(t, busy, roomIn, (companyId) => room.set(companyId, (room.get(companyId) ?? 0) - 1));
    const asked = (await askCeoForWork(t, busy, roomIn)) + (await askCeoAboutStaleNextUp(t));
    return { ...result, ready, asked };
  }

  /**
   * BOS-1908: a "Next up" (a start held only because its agent is running another ticket) that has waited over a day
   * means that run is not ending, or the agent is stuck on it. The CEO gets the existing idle-agents wake with the list,
   * once per company per `idleAskEveryMs`, and the same list isn't sent twice within `missedEveryMs`. Returns the wakes sent.
   */
  async function askCeoAboutStaleNextUp(t: Date): Promise<number> {
    const stale = await db
      .select({ ticket: tickets, prefix: companies.ticketPrefix, owner: agents.name })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .where(and(eq(tickets.systemState, "ready"), isNotNull(tickets.nextUpAt), lte(tickets.nextUpAt, new Date(t.getTime() - NEXT_UP_STALE_MS)), eq(companies.paused, false)))
      .orderBy(asc(tickets.nextUpAt));
    const byCompany = new Map<string, typeof stale>();
    for (const r of stale) byCompany.set(r.ticket.companyId, [...(byCompany.get(r.ticket.companyId) ?? []), r]);
    let asked = 0;
    for (const [companyId, rows] of byCompany) {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
      if (!ceo) continue;
      const [last] = await db
        .select({ note: wakes.note, createdAt: wakes.createdAt })
        .from(wakes)
        .where(and(eq(wakes.companyId, companyId), eq(wakes.reason, IDLE_AGENTS_REASON), gt(wakes.createdAt, new Date(t.getTime() - limits.missedEveryMs))))
        .orderBy(desc(wakes.createdAt))
        .limit(1);
      if (last && t.getTime() - last.createdAt.getTime() < limits.idleAskEveryMs) continue;
      const body = [
        `Next up for over a day (each waits in Ready for its agent to finish the ticket it is running; Boss Man starts it by itself then):`,
        ...rows.map(({ ticket, prefix, owner }) => `- ${ticketRef(prefix, ticket.number) ?? ticket.id} "${ticket.title}" (next up for ${owner}, waiting ${ageWords(t.getTime() - ticket.nextUpAt!.getTime())})`),
        ``,
        `Check whether ${rows.length === 1 ? "that agent's" : "those agents'"} current run is stuck or too long, or move the ticket to an agent who is free with assign_ticket. You are asked again only when this list changes.`,
      ].join("\n");
      if (last?.note?.endsWith(`\n${body}`)) continue;
      await opts.wake({ agentId: ceo.id, reason: IDLE_AGENTS_REASON, priority: 1, note: `${rows.length === 1 ? "A ticket has" : `${rows.length} tickets have`} been Next up for over a day.\n${body}` });
      asked++;
    }
    return asked;
  }

  /**
   * Tier 2 of the idle-slot sweep (BOS-615): an idle agent's assigned `ready` ticket is its next up (the CEO
   * or PM puts the plan's next ticket there), so a free slot starts it at once rather than after missed
   * work's half hour. Agents with in-progress work that can move and isn't waiting on a booked check are left to
   * tier 1 and missed work, so a ready ticket never pulls an agent off what it was doing; work that can't move
   * (BOS-1172's `cantMoveSql`: waiting on an unfinished ticket, a plan, a go-live check) doesn't make an agent busy.
   * Same order, quiet time and per-ticket limits as tier 1.
   *
   * BOS-1180: this is the one start step for Ready tickets, and it asks the one `canStartNow` test (no live run or
   * queued wake, WIP room, not blocked, plan not waiting). It also starts tickets the WIP limit held (`wip_held_at`)
   * the moment there is room: those skip the quiet time, the busy test and the allowance, as the agent has already
   * been told to wait for room. Wakes the WIP limit refused don't count towards `idleFillsPerDay`, and a
   * missed-work wake no longer stops this step (missed work keeps its own ladder, which ends in the "looks stuck" card).
   */
  async function readySlots(t: Date, busy: Set<string | null>, roomIn: (companyId: string) => Promise<number>, take: (companyId: string) => void) {
    const msObjective = alias(objectives, "ms_objective");
    const doing = alias(tickets, "doing");
    const rows = await db
      .select({ ticket: tickets, krPriority: objectives.priority, msPriority: msObjective.priority })
      .from(tickets)
      .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .leftJoin(keyResults, eq(keyResults.id, tickets.keyResultId))
      .leftJoin(objectives, eq(objectives.id, keyResults.objectiveId))
      .leftJoin(milestones, eq(milestones.id, tickets.milestoneId))
      .leftJoin(msObjective, eq(msObjective.id, milestones.objectiveId))
      .where(
        and(
          eq(tickets.systemState, "ready"),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
          // Plan-first tickets wait for approval only while an open plan card exists, as in missed work (BOS-4008).
          sql`not ${awaitingPlanApprovalSql}`,
          // Quiet as long as tier 1 asks, so a ticket just assigned (its "assigned" wake) or just handed back isn't doubled. A held start isn't: it was refused for room.
          or(isNotNull(tickets.wipHeldAt), lte(tickets.lastActivityAt, new Date(t.getTime() - limits.idleFillAfterMs))),
          isNull(tickets.monitorAt),
          sql`not exists (select 1 from tickets watch_root where watch_root.watch_stopped_fp is not null and watch_root.id in (${tickets.id}, ${tickets.parentTicketId}))`,
          or(isNotNull(tickets.wipHeldAt), sql`not exists (select 1 from tickets doing where doing.assignee_agent_id = ${tickets.assigneeAgentId} and doing.system_state = 'in_progress' and doing.monitor_at is null and not ${nothingToDoFor(doing, { planByCard: true })})`),
        ),
      );
    const rank = (c: (typeof rows)[number]) => Math.min(c.krPriority ?? 99, c.msPriority ?? 99);
    const shareHeld = await shareHeldAgentIds(db); // A free slot is no use to work that waits for its company's share.
    const candidates = rows
      .filter((c) => !busy.has(c.ticket.assigneeAgentId!) && (c.ticket.urgent || !shareHeld.has(c.ticket.assigneeAgentId!)))
      .sort((a, b) => Number(b.ticket.urgent) - Number(a.ticket.urgent) || rank(a) - rank(b) || a.ticket.createdAt.getTime() - b.ticket.createdAt.getTime());
    let woken = 0;
    for (const { ticket } of candidates) {
      const agentId = ticket.assigneeAgentId!;
      if (busy.has(agentId)) continue;
      const held = !!ticket.wipHeldAt;
      // A held start waits for WIP room, not a run slot: its wake queues like any other.
      if (!held && (await roomIn(ticket.companyId)) <= 0) continue;
      if (!(await canStartNow(db, ticket))) continue;
      const ticketRuns = await db.select({ lastEventAt: runs.lastEventAt, endedAt: runs.endedAt }).from(runs).where(eq(runs.ticketId, ticket.id));
      const lastActive = ticketRuns.reduce<Date>((m, r) => later(later(m, r.lastEventAt), r.endedAt)!, ticket.lastActivityAt);
      if (!held && t.getTime() - lastActive.getTime() < limits.idleFillAfterMs) continue;
      const recent = await db
        .select({ createdAt: wakes.createdAt, statusReason: wakes.statusReason, reason: wakes.reason })
        .from(wakes)
        .where(and(eq(wakes.ticketId, ticket.id), inArray(wakes.reason, held ? [IDLE_SLOT_REASON, HELD_START_REASON] : [IDLE_SLOT_REASON]), gt(wakes.createdAt, new Date(t.getTime() - 86_400_000))))
        .orderBy(desc(wakes.createdAt));
      // Dropped and refused wakes keep the gap (so none is retried every minute) but not the allowance: a wake the WIP limit refused wasn't a try at the work.
      // For a held start the wake that was refused for room is the very thing being retried now, so it doesn't hold the next one off.
      const gapOf = held ? recent.filter((w) => w.statusReason !== WIP_REFUSED_REASON) : recent;
      if (gapOf[0] && t.getTime() - gapOf[0].createdAt.getTime() < limits.idleFillEveryMs) continue;
      if (held) {
        // BOS-4062: a ticket a failed check sent back to Ready was started before; its state note holds the failing step, and starting it clears the note.
        const sentBack = ticket.stateNote && (await wasStarted(db, ticket.id)) ? `\n\nWhy it came back: ${ticket.stateNote}\nThe log is under tickets check_log for this ticket. Fix it, commit, and move it to review again.` : "";
        await opts.wake({ agentId, ticketId: ticket.id, reason: HELD_START_REASON, priority: 1, note: `Your WIP limit has room again, so this held ticket can start now.${sentBack}` });
        busy.add(agentId);
        woken++;
        continue;
      }
      if (recent.filter((w) => w.reason === IDLE_SLOT_REASON && w.statusReason !== WIP_REFUSED_REASON).length >= limits.idleFillsPerDay) continue;
      await opts.wake({
        agentId,
        ticketId: ticket.id,
        reason: IDLE_SLOT_REASON,
        priority: 1,
        note: `A run slot is free and you have nothing else running, so start this ticket: it is assigned to you and ready, which makes it your next up. If it can't start yet (it waits on something, or isn't yours to do), say why on the ticket and move it back to backlog or blocked, so Boss Man doesn't offer it again.`,
      });
      busy.add(agentId);
      take(ticket.companyId);
      woken++;
    }
    return woken;
  }

  /**
   * Tier 3 of the idle-slot sweep (BOS-615): slots are still free, and some agents have nothing to do (idle,
   * no ready or in-progress ticket, no review they owe; the stalled-review sweep handles reviewers). The
   * server doesn't pick unassigned work itself, as the fit (role, plan first, risk) is the CEO's call, so the
   * CEO gets one batched wake listing the idle agents and the top unassigned tickets. It is sent again only when
   * the fingerprint of the held, parked and unassigned lists changes, when starts open again, when an idle agent
   * could really take a waiting ticket, or after `idleAskFloorMs` as a safety net (BOS-4206, BOS-4594). While no
   * new start can open, a change in the idle set or the free-slot count alone does not start a CEO run.
   */
  async function askCeoForWork(t: Date, busy: Set<string | null>, roomIn: (companyId: string) => Promise<number>) {
    const mine = alias(tickets, "mine");
    // A Ready ticket the COMPANY limit refuses (held, and its agent has room under its own cap) is no work the agent can do: the agent counts as idle (BOS-1479).
    const agentLimit = (await readWipLimits(db)).agent;
    const heldByCompany = agentLimit == null
      ? sql`(mine.system_state = 'ready' and mine.wip_held_at is not null)`
      : sql`(mine.system_state = 'ready' and mine.wip_held_at is not null and (select count(*) from tickets own where own.assignee_agent_id = mine.assignee_agent_id and own.system_state = 'in_progress' and not ${cantMoveFor(alias(tickets, "own"))}) < ${agentLimit})`;
    const idle = await db
      .select({ id: agents.id, companyId: agents.companyId, name: agents.name, title: agents.title, role: agents.role })
      .from(agents)
      .innerJoin(companies, eq(companies.id, agents.companyId))
      .where(
        and(
          ne(agents.role, "ceo"),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
          // Work that can't move (waiting on an unmerged fix, a plan, a go-live check) doesn't make an agent busy (BOS-1172's rule, BOS-1180).
          // Same excuses as tier 2 (readySlots): a booked check (an in-progress ticket parked on one), and a ticket held by a card or engagement.
          sql`not exists (select 1 from tickets mine where mine.assignee_agent_id = ${agents.id} and mine.system_state in ('ready', 'in_progress') and not (mine.system_state = 'in_progress' and mine.monitor_at is not null) and not ${nothingToDoFor(mine)} and not ${heldByCompany})`,
          sql`not exists (select 1 from review_requests owed join tickets reviewed on reviewed.id = owed.ticket_id where owed.reviewer_agent_id = ${agents.id} and owed.status = 'pending' and reviewed.system_state = 'review')`,
        ),
      )
      .orderBy(asc(agents.name));
    const byCompany = new Map<string, typeof idle>();
    const shareHeld = await shareHeldAgentIds(db);
    // BOS-4468: an agent at or over its own work-in-hand limit counts as full, never as idle, so the CEO isn't asked to hand it work that cannot start.
    const hand = await readInHandLimits(db);
    const fullInHand = await fullInHandAgentIds(db, idle.map((a) => a.id), hand.agent);
    for (const a of idle) if (!busy.has(a.id) && !shareHeld.has(a.id) && !fullInHand.has(a.id)) byCompany.set(a.companyId, [...(byCompany.get(a.companyId) ?? []), a]);
    let asked = 0;
    // Companies whose "nothing can start" clock keeps running (or wasn't judged this pass); every other clock is reset below (BOS-1662).
    const stuckOrUnjudged = new Set<string>();
    /** Whether any assigned Ready ticket of the company could start now: Boss Man starts those itself, so the CEO is not asked. */
    const anyStartable = async (companyId: string): Promise<boolean> => {
      const rows = await db
        .select({ ticket: tickets })
        .from(tickets)
        .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "ready"), eq(agents.paused, false), isNull(agents.retiredAt)))
        .limit(50);
      for (const { ticket } of rows) if (await canStartNow(db, ticket)) return true;
      return false;
    };
    for (const [companyId, people] of byCompany) {
      const free = await roomIn(companyId);
      if (free <= 0) continue;
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
      if (!ceo) continue;
      // BOS-3248 (design `nothing-startable`): the CEO is asked only when nothing can start: free slots, no assigned ticket that
      // could start now (Boss Man starts those itself: slot-free-work-startable), and unassigned work waiting to be handed out.
      if (await anyStartable(companyId)) continue;
      const msObjective = alias(objectives, "ms_objective");
      const open = await db
        .select({ ticket: tickets, prefix: companies.ticketPrefix, krPriority: objectives.priority, msPriority: msObjective.priority })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .leftJoin(keyResults, eq(keyResults.id, tickets.keyResultId))
        .leftJoin(objectives, eq(objectives.id, keyResults.objectiveId))
        .leftJoin(milestones, eq(milestones.id, tickets.milestoneId))
        .leftJoin(msObjective, eq(msObjective.id, milestones.objectiveId))
        .where(and(eq(tickets.companyId, companyId), inArray(tickets.systemState, ["backlog", "ready"]), isNull(tickets.assigneeAgentId)));
      // Assigned work the agent's WIP cap has held for a while: not moved by Boss Man (fit is the CEO's call), only shown (BOS-1180).
      const heldRows = await db
        .select({ ticket: tickets, prefix: companies.ticketPrefix, owner: agents.name })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(
          and(
            eq(tickets.companyId, companyId),
            eq(tickets.systemState, "ready"),
            // Held by a WIP refusal, or by a wake that has waited on "this agent is busy": the wake's own age counts, as wipHeldAt is never set for that (BOS-1635).
            or(
              and(isNotNull(tickets.wipHeldAt), lte(tickets.wipHeldAt, new Date(t.getTime() - HELD_LISTED_AFTER_MS))),
              sql`exists (select 1 from wakes hw where hw.ticket_id = ${tickets.id} and hw.status = 'queued' and hw.status_reason = ${HELD_AGENT} and hw.created_at <= ${new Date(t.getTime() - HELD_LISTED_AFTER_MS)})`,
            ),
          ),
        )
        .orderBy(asc(sql`coalesce(${tickets.wipHeldAt}, ${tickets.lastActivityAt})`))
        .limit(IDLE_ASK_TICKETS);
      // BOS-2997: Backlog tickets assigned to the idle agents themselves, oldest first. They are "gated" work somebody parked and
      // nobody re-checked, so the CEO sees them next to the idle agent's name instead of being told there is nothing to do.
      const parkedRows = await db
        .select({ ticket: tickets, prefix: companies.ticketPrefix, owner: agents.name })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .innerJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "backlog"), inArray(tickets.assigneeAgentId, people.map((p) => p.id))))
        .orderBy(asc(tickets.stateChangedAt), asc(tickets.createdAt))
        .limit(IDLE_ASK_TICKETS * 2);
      const parkedLines: string[] = [];
      const parkedIds: string[] = [];
      for (const { ticket, prefix, owner } of parkedRows) {
        // One waiting on an open link is released by that link; the others have only a note, or a date.
        if (await isBlocked(ticket.id)) continue;
        parkedIds.push(ticket.id);
        if (parkedLines.length >= IDLE_ASK_TICKETS) continue;
        const note = ticket.stateNote?.replace(/\s+/g, " ").trim().slice(0, 200);
        const recheck = ticket.blockedUntil ? (ticket.blockedUntil.getTime() <= t.getTime() ? `re-check date passed ${ticket.blockedUntil.toISOString().slice(0, 10)}` : `re-check ${ticket.blockedUntil.toISOString().slice(0, 10)}`) : "no re-check date";
        parkedLines.push(`- ${ticketRef(prefix, ticket.number) ?? ticket.id} "${ticket.title}" (assigned to ${owner}, in Backlog since ${ticket.stateChangedAt.toISOString().slice(0, 10)}, ${recheck}${ticket.urgent ? ", urgent" : ""}${ticket.risk ? `, ${ticket.risk} risk` : ""})${note ? `: ${note}` : ""}`);
      }
      // Nothing to offer is itself the alarm once it has lasted (BOS-1662): before, the sweep went quiet here.
      if (!open.length && !heldRows.length && !parkedLines.length) {
        stuckOrUnjudged.add(companyId);
        if (await tellCeoNothingStarts(t, companyId, ceo.id, people, free)) asked++;
        continue;
      }
      // While the merge line is long, work that needs no check slot (no-code: research, wiki, docs) goes first.
      const [{ waiting } = { waiting: 0 }] = await db.select({ waiting: sql<number>`count(*)::int` }).from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "review")));
      const lineLong = waiting > limits.mergeLineLongAt;
      const rank = (c: (typeof open)[number]) => Math.min(c.krPriority ?? 99, c.msPriority ?? 99);
      open.sort(
        (a, b) =>
          (lineLong ? Number(b.ticket.noCode) - Number(a.ticket.noCode) : 0) ||
          Number(b.ticket.urgent) - Number(a.ticket.urgent) ||
          rank(a) - rank(b) ||
          Number(b.ticket.systemState === "ready") - Number(a.ticket.systemState === "ready") ||
          a.ticket.createdAt.getTime() - b.ticket.createdAt.getTime(),
      );
      const top: string[] = [];
      const unassignedIds: string[] = [];
      const unassignedTickets: Array<typeof tickets.$inferSelect> = [];
      for (const { ticket, prefix } of open) {
        if (await isBlocked(ticket.id)) continue;
        unassignedIds.push(ticket.id);
        unassignedTickets.push(ticket);
        if (top.length >= IDLE_ASK_TICKETS) continue;
        const marks = [ticket.systemState, ticket.urgent ? "urgent" : null, ticket.noCode ? "no code, needs no check slot" : null, ticket.planFirst ? "plan first" : null, ticket.risk ? `${ticket.risk} risk` : null].filter(Boolean).join(", ");
        top.push(`- ${ticketRef(prefix, ticket.number) ?? ticket.id} "${ticket.title}" (${marks})`);
      }
      if (!top.length && !heldRows.length && !parkedLines.length) {
        stuckOrUnjudged.add(companyId);
        if (await tellCeoNothingStarts(t, companyId, ceo.id, people, free)) asked++;
        continue;
      }
      // BOS-3248: no unassigned work to hand out: the CEO has nothing to decide here (held and parked lines are other kinds' own).
      // BOS-3430: but the "nothing can start" clock must keep running here. Before, this branch left the company out of
      // stuckOrUnjudged, so the sweep below deleted the clock on every pass and neither CEO wake could ever fire (3 Dec 2026).
      if (!top.length) {
        stuckOrUnjudged.add(companyId);
        if (await tellCeoNothingStarts(t, companyId, ceo.id, people, free)) asked++;
        continue;
      }
      const heldLines: string[] = [];
      for (const { ticket, prefix, owner } of heldRows) {
        const scope = (await agentWipHold(db, ticket)).hold?.scope;
        const [busyWake] = await db.select({ id: wakes.id }).from(wakes).where(and(eq(wakes.ticketId, ticket.id), eq(wakes.status, "queued"), eq(wakes.statusReason, HELD_AGENT))).limit(1);
        const why = busyWake && (!scope || scope === "next_up") ? `its wake waits behind ${owner}'s live run` : scope === "queue" ? "held while the check queue or the owner's list is long" : scope === "company" ? "held by the company limit" : scope === "in_hand" ? "held by the work-in-hand limit (starts when there is room)" : scope === "agent" ? `held behind ${owner}'s own limit` : scope === "next_up" ? `next up behind ${owner}'s current run` : "held by a WIP limit";
        heldLines.push(`- ${ticketRef(prefix, ticket.number) ?? ticket.id} "${ticket.title}" (assigned to ${owner}, ${why}${ticket.urgent ? ", urgent" : ""}${ticket.risk ? `, ${ticket.risk} risk` : ""})`);
      }
      // The lists, without the slot count that changes every pass: the same lists already asked about aren't asked again.
      const body = [
        `Idle agents (no live run, no ready or in-progress ticket they can move, no review owed):`,
        ...people.map((p) => `- ${p.name} (${p.title ?? p.role})`),
        ``,
        ...(top.length ? [`Unassigned tickets, most important first${lineLong ? ` (no-code first: ${waiting} tickets wait to merge)` : ""}:`, ...top, ``] : []),
        ...(heldLines.length ? [`Assigned, but held by a WIP limit for over 30 minutes (each line names the limit; Boss Man doesn't move these; move one to an idle agent with assign_ticket if it fits: check its plan, branch and risk first):`, ...heldLines, ``] : []),
        ...(parkedLines.length ? [`Parked in Backlog and assigned to these idle agents, longest parked first (Boss Man moves nothing: check whether what each waited for has happened; if so, move it to ready for its agent):`, ...parkedLines, ``] : []),
        `Give an idle agent its next ticket with assign_ticket and move it to ready; Boss Man then starts it in a free slot. Match the role, keep plan-first and risky work for agents who can carry it, and leave an agent idle if nothing fits. You are asked again when these lists change, when new starts open, or after a couple of hours if they stay the same.`,
      ].join("\n");
      // BOS-4206 / BOS-4594: ask again when the work lists change, when starts open again, when an idle agent could
      // really take a waiting ticket, or after the floor. While no start can open, the idle set and slot count are
      // deliberately left out: they change every time any agent's run starts or ends, which repeated the same prompt
      // every minute or two on a busy day while a start hold blocked all new work.
      const startsOpen = await anyCandidateStartOpen(db, companyId, unassignedTickets, t);
      const inHandAll = await workInHandCount(db, { companyId });
      const companyInHandFull = inHandAll >= hand.company - hand.kept;
      const idleIds = people.map((p) => p.id).sort();
      // BOS-4468: when the company's work-in-hand limit pauses all ordinary new starts (no unassigned ticket can start),
      // tell the CEO once with what is next to land instead of asking them to hand out work that cannot start.
      const companyPaused = companyInHandFull && !startsOpen;
      const fingerprint = companyPaused
        ? "company_in_hand_full"
        : idleAskFingerprint({ unassigned: unassignedIds, held: heldRows.map((r) => r.ticket.id), parked: parkedIds });
      const [last] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, `${IDLE_ASK_KEY}${companyId}`));
      const lastAsk = last?.value as { fingerprint?: string; at?: string; open?: boolean; idle?: string[] } | undefined;
      const lastAt = Date.parse(lastAsk?.at ?? "");
      // Skip the 2-hour re-ask floor while paused at the company's work-in-hand limit: the CEO is told once, and again only when starts reopen.
      const floorPassed = !companyPaused && Number.isFinite(lastAt) && t.getTime() - lastAt >= limits.idleAskFloorMs;
      const workChanged = lastAsk?.fingerprint !== fingerprint;
      const idleChanged = JSON.stringify([...(lastAsk?.idle ?? [])].sort()) !== JSON.stringify(idleIds);
      const reopened = startsOpen && (!lastAsk?.open || idleChanged);
      if (lastAsk && !workChanged && !reopened && !floorPassed) {
        // Remember that starts were closed (keeping the last prompt's time), so opening them again is a fresh prompt
        // even when the idle set has not changed since that prompt.
        if (!startsOpen && lastAsk.open) {
          await db.update(settings).set({ value: { fingerprint, at: lastAsk.at ?? t.toISOString(), open: false, idle: [] } }).where(eq(settings.key, `${IDLE_ASK_KEY}${companyId}`));
        }
        stuckOrUnjudged.add(companyId);
        continue;
      }
      const stored = { fingerprint, at: t.toISOString(), open: startsOpen, idle: startsOpen ? idleIds : [] };
      if (companyInHandFull && !startsOpen) {
        const next = await nextInHandToLand(db, { companyId });
        const ordinaryLimit = Math.max(0, hand.company - hand.kept);
        const keptNote = hand.kept > 0 ? ` (${hand.kept} ${hand.kept === 1 ? "place is" : "places are"} kept for urgent work, so ordinary starts resume under ${ordinaryLimit})` : "";
        const nextLine = next ? `Next closest to landing: ${next.ref} "${next.title}" (${stateWordsInSentence(next.state)}).` : null;
        const note = [
          `Ordinary new starts are paused at the company's work-in-hand limit: ${inHandAll} of ${hand.company} tickets in hand${keptNote}.`,
          ...(nextLine ? [nextLine] : []),
          `Do not hand out ordinary new work while starts are paused; focus on finishing, reviewing, merging or cancelling work already in hand. You are told again once starts reopen.`,
        ].join("\n");
        await opts.wake({ agentId: ceo.id, reason: IDLE_AGENTS_REASON, priority: 1, note });
      } else {
        await opts.wake({ agentId: ceo.id, reason: IDLE_AGENTS_REASON, priority: 1, note: `${free} run slot${free === 1 ? " is" : "s are"} free and ${people.length === 1 ? "an agent has" : `${people.length} agents have`} nothing to work on, and nothing assigned can start.\n${body}` });
      }
      await db.insert(settings).values({ key: `${IDLE_ASK_KEY}${companyId}`, value: stored }).onConflictDoUpdate({ target: settings.key, set: { value: stored } });
      asked++;
    }
    // The condition ended (or never held) everywhere else: its clock starts afresh next time.
    await db.delete(settings).where(and(like(settings.key, `${NOTHING_STARTABLE_KEY}%`), stuckOrUnjudged.size ? notInArray(settings.key, [...stuckOrUnjudged].map((id) => `${NOTHING_STARTABLE_KEY}${id}`)) : undefined));
    return asked;
  }

  /**
   * BOS-1662 (R29): run slots are free and agents idle, but nothing can start: every open ticket waits on another,
   * so askCeoForWork has nothing to offer. Once that has held for `nothingStartableAfterMs` the CEO gets one wake
   * listing what everything waits on, the tickets holding most work first, each with what it waits for in turn.
   * The clock's start is kept in `settings` (not in memory), so a server restart doesn't restart the half hour.
   * The same list isn't sent again: the anti-repeat rule of the idle-agents wake (same text within
   * `missedEveryMs`, at most one per `idleAskEveryMs`). Returns true when the CEO was woken.
   */
  async function tellCeoNothingStarts(t: Date, companyId: string, ceoId: string, people: Array<{ name: string }>, free: number): Promise<boolean> {
    const key = `${NOTHING_STARTABLE_KEY}${companyId}`;
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
    const at = Date.parse((row?.value as { since?: string } | undefined)?.since ?? "");
    if (!Number.isFinite(at)) {
      await db.insert(settings).values({ key, value: { since: t.toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { since: t.toISOString() } } });
      return false;
    }
    if (t.getTime() - at < limits.nothingStartableAfterMs) return false;
    const blockers = await blockerLines(companyId);
    // Nothing waits on anything: the board is simply empty, which is no fault.
    if (!blockers.length) return false;
    const [last] = await db
      .select({ note: wakes.note, createdAt: wakes.createdAt })
      .from(wakes)
      .where(and(eq(wakes.companyId, companyId), eq(wakes.reason, NOTHING_STARTABLE_REASON), gt(wakes.createdAt, new Date(t.getTime() - limits.missedEveryMs))))
      .orderBy(desc(wakes.createdAt))
      .limit(1);
    if (last && t.getTime() - last.createdAt.getTime() < limits.idleAskEveryMs) return false;
    // Without the slot count, idle names or the time, which change every pass: the same list isn't sent twice.
    const body = [
      `What everything waits on, the ticket holding most work first:`,
      ...blockers,
      ``,
      `See whether any of these can move sooner: chase or unblock it, start work that doesn't need it from main, or split a waits-on link that is wider than it needs to be. If nothing can, leave it; you are told again only when this list changes.`,
    ].join("\n");
    if (last?.note?.endsWith(`\n${body}`)) return false;
    const names = people.map((p) => p.name).join(", ");
    await opts.wake({
      agentId: ceoId,
      reason: NOTHING_STARTABLE_REASON,
      priority: 1,
      note: `Nothing can start: ${free} run slot${free === 1 ? " is" : "s are"} free and ${people.length === 1 ? "1 agent is" : `${people.length} agents are`} idle (${names}), and for ${ageWords(t.getTime() - at)} (since ${hhmm(new Date(at))} UTC) no open ticket could be handed out or started.\n${body}`,
    });
    return true;
  }

  /**
   * One line per ticket that holds other work in this company (BOS-1662): open tickets waiting on it through a
   * waits-on link (starts) and approved merges held behind it (`mergeWaits`, which includes a ticket marked as
   * fixing the merge check). Most work held first; each line says in plain words what the blocker waits for.
   */
  async function blockerLines(companyId: string): Promise<string[]> {
    const held = new Map<string, { starts: number; merges: number }>();
    const bump = (id: string, k: "starts" | "merges") => {
      const h = held.get(id) ?? { starts: 0, merges: 0 };
      h[k]++;
      held.set(id, h);
    };
    const waiting = alias(tickets, "waiting");
    const deps = await db
      .select({ blockerId: tickets.id, ticketState: tickets.systemState, mergeCommit: tickets.mergeCommit, until: ticketDependencies.until })
      .from(ticketDependencies)
      .innerJoin(waiting, eq(waiting.id, ticketDependencies.blockedTicketId))
      .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
      .where(and(eq(waiting.companyId, companyId), inArray(waiting.systemState, ["backlog", "ready", "blocked", "in_progress"]), notOwnCheck));
    for (const d of deps) if (!ticketBlockerFinished(d)) bump(d.blockerId, "starts");
    const inReview = await db
      .select({ id: tickets.id, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck })
      .from(tickets)
      .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "review")));
    for (const r of inReview) {
      const rows = await latestRows(db, r.id);
      if (!rows.length || evaluate(rows) !== "passed") continue;
      for (const id of await mergeWaits(db, r)) bump(id, "merges");
    }
    const ranked = [...held].sort(([, a], [, b]) => b.merges + b.starts - (a.merges + a.starts));
    const lines: string[] = [];
    for (const [id, h] of ranked.slice(0, IDLE_ASK_TICKETS)) {
      const [b] = await db
        .select({ ticket: tickets, prefix: companies.ticketPrefix, owner: agents.name })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
        .where(eq(tickets.id, id));
      if (!b) continue;
      const holds = [h.merges ? `${h.merges} merge${h.merges === 1 ? "" : "s"}` : null, h.starts ? `${h.starts} waiting ticket${h.starts === 1 ? "" : "s"}` : null].filter(Boolean).join(" and ");
      const since = b.ticket.stateChangedAt.toISOString().slice(0, 16).replace("T", " ");
      lines.push(`- ${ticketRef(b.prefix, b.ticket.number) ?? b.ticket.id} "${b.ticket.title}" (${await blockerWaitWords(b.ticket, b.owner)}, since ${since} UTC) holds ${holds}`);
    }
    if (ranked.length > IDLE_ASK_TICKETS) lines.push(`- and ${ranked.length - IDLE_ASK_TICKETS} more ticket${ranked.length - IDLE_ASK_TICKETS === 1 ? "" : "s"} that hold less`);
    return lines;
  }

  /** What a ticket that holds other work is itself waiting for, in plain words (BOS-1662), with the go-live wording of `goLiveWaitWords`. */
  async function blockerWaitWords(b: typeof tickets.$inferSelect, owner: string | null): Promise<string> {
    if (opts.landingActive?.(b.id)) return "merging now";
    if (b.mergeCommit) {
      const wait = await goLiveWaitOf(db, b);
      return wait ? `merged, ${goLiveWaitWords(wait)}` : b.systemState === "done" ? "done" : "merged and live, not marked done yet";
    }
    const who = owner ? ` with ${owner}` : ", unassigned";
    const base = stateWords(b.systemState).toLowerCase();
    switch (b.systemState) {
      case "review": {
        const rows = await latestRows(db, b.id);
        const approved = rows.length > 0 && evaluate(rows) === "passed";
        const behind = approved ? await mergeWaits(db, b) : [];
        if (!behind.length) return approved ? boardLane({ systemState: "review", reviewStage: "held" }).words : `${base}${who}`;
        const refs = await db.select({ number: tickets.number, prefix: companies.ticketPrefix, id: tickets.id }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inArray(tickets.id, behind));
        return `${boardLane({ systemState: "review", reviewStage: "held" }).words}, held behind ${refs.map((r) => ticketRef(r.prefix, r.number) ?? r.id).join(", ")}`;
      }
      case "in_progress":
        return `${base}${who}`;
      case "ready":
        return `${base}${who}, not started`;
      case "blocked":
        return `${base} itself${who}`;
      case "backlog":
        return `in the ${base}${who}`;
      default:
        return b.systemState;
    }
  }

  /**
   * BOS-4301: open engagements that nobody has touched for 3 days go unnoticed today: the only sweep that reads engagements
   * is the stale-blocker check, and it sees one only when a ticket waits on it. This runs at most once a day
   * (`IDLE_ENGAGEMENTS_SINCE_KEY`), finds each open engagement whose last activity is older than `engagementIdleAfterMs`,
   * and wakes each company's CEO ONCE with the whole list (age, whose move it is, and a suggested next step). It raises
   * no owner card, unless the owner has "Requests from other companies" at "Straight to me" (BOS-3538): then the list is one
   * card in place of the wake, and an engagement that still has an open card is left out. An engagement named in a company's wake is not named again for `engagementReflagMs` unless something moved
   * on it since (a newer thread message or a newer last activity on a provider ticket). An agreed later date
   * (`engagements.quietUntil`) keeps it quiet until then.
   */
  async function idleEngagements(t: Date) {
    const cards = engagementCards(db, { release: async (ticketId) => opts.releaseUnblocked?.(ticketId), now: () => t });
    const saveMarker = () => db.insert(settings).values({ key: IDLE_ENGAGEMENTS_SINCE_KEY, value: { at: t.toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { at: t.toISOString() } } });
    const [marker] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, IDLE_ENGAGEMENTS_SINCE_KEY));
    const lastRun = Date.parse(((marker?.value as { at?: string } | undefined)?.at ?? "") as string);
    if (Number.isFinite(lastRun) && t.getTime() - lastRun < limits.engagementSweepEveryMs) return { woken: 0 };
    const open = await db.select().from(engagements).where(inArray(engagements.status, OPEN_ENGAGEMENT));
    if (open.length === 0) {
      await saveMarker();
      return { woken: 0 };
    }
    const ids = open.map((e) => e.id);
    // Last activity: the newest thread message, and the newest last activity of the provider's tickets doing the work. Every
    // step but accepted -> in progress writes a message, so the tickets are what catches long work under way (Brains' review).
    const msgAt = new Map((await db.select({ id: engagementMessages.engagementId, at: max(engagementMessages.createdAt) }).from(engagementMessages).where(inArray(engagementMessages.engagementId, ids)).groupBy(engagementMessages.engagementId)).map((r) => [r.id, r.at ? new Date(r.at) : null] as const));
    const ticketAt = new Map((await db.select({ id: tickets.engagementId, at: max(tickets.lastActivityAt) }).from(tickets).where(and(inArray(tickets.engagementId, ids), isNotNull(tickets.engagementId))).groupBy(tickets.engagementId)).flatMap((r) => (r.id && r.at ? [[r.id, new Date(r.at)] as const] : [])));
    const closes = new Set(open.flatMap((e) => [e.requesterCompanyId, e.providerCompanyId]));
    const companyRows = await db.select({ id: companies.id, name: companies.name, paused: companies.paused }).from(companies).where(inArray(companies.id, [...closes]));
    const names = new Map(companyRows.map((c) => [c.id, c.name] as const));
    const paused = new Set(companyRows.filter((c) => c.paused).map((c) => c.id));
    // BOS-4301: an engagement waiting on the owner's approval is the owner's move and already has their card, so it is not
    // reported to either CEO as a move of theirs (withdrawing it would close an agreed deal).
    const awaitingOwner = new Set(
      (
        await db
          .select({ engagementId: sql<string>`${decisions.context}->>'engagementId'` })
          .from(decisions)
          .where(and(eq(decisions.kind, "engagement"), eq(decisions.status, "open"), inArray(sql`${decisions.context}->>'engagementId'`, ids)))
      ).flatMap((r) => (r.engagementId ? [r.engagementId] : [])),
    );

    // One wake per company, each listing only the engagements that company is a side of, so two companies don't both name the same one.
    const byCompany = new Map<string, typeof open>();
    for (const e of open) {
      for (const cid of new Set([e.requesterCompanyId, e.providerCompanyId])) {
        const list = byCompany.get(cid) ?? [];
        list.push(e);
        byCompany.set(cid, list);
      }
    }
    let woken = 0;
    let failed = false;
    for (const [companyId, list] of byCompany) {
      if (paused.has(companyId)) continue;
      try {
        const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), eq(agents.paused, false), isNull(agents.retiredAt)));
        if (!ceo) continue;
        const key = `${IDLE_ENGAGEMENTS_FLAGGED_KEY}${companyId}`;
        const [flagRow] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
        const flagged = ((flagRow?.value as { byEngagement?: Record<string, string> } | undefined)?.byEngagement ?? {}) as Record<string, string>;
        const idle: IdleEngagement[] = [];
        // BOS-3538: with "Straight to me" the owner may still have a card open on one; that card is the reminder.
        const onCards = new Set(await cards.onCards(companyId)); // not state: read afresh each pass
        const nextFlagged: Record<string, string> = {};
        for (const e of list) {
          const namedAt = flagged[e.id];
          const last = later(later(msgAt.get(e.id), ticketAt.get(e.id)), e.createdAt)!;
          // Named before? It is named again only once 7 days have passed since it was named, or something moved on it since.
          if (namedAt) {
            const namedMs = Date.parse(namedAt);
            const movedSince = Number.isFinite(namedMs) && last.getTime() > namedMs;
            if (!movedSince && Number.isFinite(namedMs) && t.getTime() - namedMs < limits.engagementReflagMs) {
              nextFlagged[e.id] = namedAt;
              continue;
            }
          }
          if (awaitingOwner.has(e.id) || onCards.has(e.id)) continue;
          // An agreed later date keeps it quiet; a quiet engagement's mark is dropped so it is judged anew once the date passes.
          if (e.quietUntil && e.quietUntil.getTime() > t.getTime()) continue;
          const idleMs = t.getTime() - last.getTime();
          if (idleMs < limits.engagementIdleAfterMs) continue;
          // Whose move it is: our side (whichever of requester/provider this company is) or the other company's.
          const side = WAITING_ON[e.status];
          const ourSide = e.requesterCompanyId === companyId ? "requester" : "provider";
          const ourMove = side === ourSide;
          const other = names.get(e.requesterCompanyId === companyId ? e.providerCompanyId : e.requesterCompanyId) ?? "the other company";
          // The provider didn't write the title, so it is the requester's text: mark it as untrusted there (R51).
          const title = companyId === e.providerCompanyId ? untrusted(names.get(e.requesterCompanyId) ?? "the other company", `Title: ${e.title}`).trim() : `"${e.title}"`;
          const moveWord = ourMove ? "your move" : `${other}'s move`;
          idle.push({
            id: e.id,
            line: `- “${e.title}” with ${other}: ${STATUS_WORDS[e.status] ?? e.status.replace("_", " ")}, quiet for ${ago(idleMs)}. ${ourMove ? "The next step is your company's" : `The next step is ${other}'s`}.`,
            ceoLine: `- ${title} (${e.id}; ${e.status.replace("_", " ")}, ${ago(idleMs)} idle, ${moveWord}): ${suggestedEngagementStep(e.status, ourMove, other)}`,
          });
          nextFlagged[e.id] = t.toISOString();
        }
        // Carried-over marks are saved when there is nothing to send; a new mark only after the wake succeeds, so a failed
        // wake is retried on the next pass instead of silencing that company for 7 days.
        if (idle.length === 0) {
          await db.insert(settings).values({ key, value: { byEngagement: nextFlagged } }).onConflictDoUpdate({ target: settings.key, set: { value: { byEngagement: nextFlagged } } });
          continue;
        }
        const note = (lines: string[], ownerTold = "The owner has these on a card; ") =>
          [
            `${lines.length === 1 ? "One engagement has" : `${lines.length} engagements have`} sat with nothing happening for 3 days or more. ${ownerTold}you are not told about the same one again for 7 days unless it moves.`,
            ``,
            ...lines,
            ``,
            `For each, take the suggested step: sign off a delivery, deliver, chase the other company, or withdraw a request nobody picked up. If you agree a later date with them, set it quiet with the engagement tool (action quiet, quietUntil) and it stays off this list until then.`,
          ].join("\n");
        await opts.wake({
          agentId: ceo.id,
          ticketId: null,
          reason: IDLE_ENGAGEMENTS_REASON,
          priority: 1,
          note: note(idle.map((x) => x.ceoLine), "Nothing goes to the owner; "),
          ownerCard: () => cards.raiseIdle(companyId, idle, (lines) => note(lines)),
        });
        await db.insert(settings).values({ key, value: { byEngagement: nextFlagged } }).onConflictDoUpdate({ target: settings.key, set: { value: { byEngagement: nextFlagged } } });
        woken += 1;
      } catch (err) {
        // One company's failure must not skip the rest, and the daily gate is left unset so the next pass retries it.
        failed = true;
        opts.log?.(`idle engagements: wake for company ${companyId} failed, retrying next pass: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
      }
    }
    if (!failed) await saveMarker();
    return { woken };
  }

  /**
   * An update's hold has lifted (BOS-574). Every agent was told to end its turn and that it would be
   * woken once the update was done (WRAP_UP); this keeps that promise. Each in-progress ticket whose
   * assignee's run ended by itself after the hold began is woken on that ticket, with why. A ticket
   * with a check its agent booked is woken too and keeps the booking (BOS-1075 stopped a restart
   * bringing it forward, so skipping these left them waiting for the booked time: BOS-1480); Boss Man's
   * own 15-minute carry-on is replaced by this wake. Blocked tickets, and tickets with a run or a wake
   * already, are left alone. Runs cut off by the update already have their resume wake.
   */
  async function resumeAfterUpdate(since: Date, toldRunIds: string[] = []) {
    // BOS-3133: a run the wrap-up told to end and that was then stopped at the deadline ends "cancelled": it was cut off
    // for the update, so it is resumed. A cancelled run nobody told (the owner's own Stop) still is not.
    const told = new Set(toldRunIds);
    const ended = await db
      .select({ run: runs, ticket: tickets })
      .from(runs)
      .innerJoin(tickets, eq(tickets.id, runs.ticketId))
      .innerJoin(agents, eq(agents.id, runs.agentId))
      .innerJoin(companies, eq(companies.id, runs.companyId))
      .where(
        and(
          gte(runs.endedAt, since),
          sql`${runs.purpose} is distinct from 'chat'`,
          eq(tickets.systemState, "in_progress"),
          eq(tickets.assigneeAgentId, runs.agentId),
          eq(agents.paused, false),
          isNull(agents.retiredAt),
          eq(companies.paused, false),
        ),
      )
      .orderBy(desc(runs.endedAt));
    const seen = new Set<string>();
    let woken = 0;
    for (const { run, ticket } of ended) {
      // The newest run on each ticket decides.
      if (seen.has(ticket.id)) continue;
      seen.add(ticket.id);
      if (!endedByItself(run.outcome) && !(run.outcome === "cancelled" && told.has(run.id))) continue;
      if (await isBlocked(ticket.id)) continue;
      const [live] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, ticket.id), isNull(runs.endedAt))).limit(1);
      if (live) continue;
      const [queued] = await db
        .select({ id: wakes.id })
        .from(wakes)
        .where(and(eq(wakes.agentId, run.agentId!), eq(wakes.ticketId, ticket.id), inArray(wakes.status, ["queued", "deferred"])))
        .limit(1);
      if (queued) continue;
      // Waiting on a queued or running check: its result wakes the agent (BOS-1479), so a resume now only finds a check still in line.
      const [liveCheck] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticket.id), eq(checkJobs.kind, "pre_review"), inArray(checkJobs.state, ["queued", "running"]))).limit(1);
      if (liveCheck) continue;
      if (ticket.monitorAt) await db.update(tickets).set({ monitorAt: null, monitorNote: null, monitorOutside: null }).where(and(eq(tickets.id, ticket.id), eq(tickets.monitorNote, CARRY_ON_NOTE)));
      await opts.wake({
        agentId: run.agentId!,
        ticketId: ticket.id,
        reason: "resume",
        priority: 3,
        note: `Your last run on this ticket ended at ${hhmm(run.endedAt!)} UTC because a runner update asked every agent to stop. The update is done, so carry on where you stopped: check the ticket and your branch first, and rerun any background check you had going (a runner restart ends it). If you are waiting on something, call schedule_check with waitFor (the event you wait for; your time is only its deadline), or outside for a service Boss Man cannot see.`,
      });
      woken++;
    }
    return { woken };
  }

  // A whole company with work waiting and nothing finishing (BOS-593). Its cause test asks whether a live run waits in the check line.
  const noProgress = noProgressSweep(db, { alert: opts.alert, isConnected: opts.isConnected, inCheckLine: async (runId) => !!(await busyInCommand(runId))?.checkScript });
  const idleSlots30 = idleSlotsSweep(db, {
    fault: async (f) => void (await opts.detected?.(f)),
    // BOS-3714: no card while an update hold stops runs (the update's own fault covers a hold that outlives its end).
    holdReason: async () => {
      const h = await getHold(db);
      return holdBlocksStarts(h, now()) ? `an update hold since ${h!.since.slice(11, 16)} UTC${h!.reason ? ` (${h!.reason})` : ""}` : null;
    },
    now,
  });
  const spendRate = spendRateSweep(db, { alert: opts.alert, now });
  // BOS-3667: a live run repeating itself or spending with nothing to show; one report-only CEO note per run.
  const repeatWatch = runRepeatWatch(db, { wake: (input) => opts.wake(input), log: opts.log });
  // BOS-3207: each month's recorded cost against its runs' tokens at list price, so an over-recorded figure can't drift
  // unseen the way November's plan use did.
  const spendReconcile = reconcileSweep(db, { alert: opts.fault ? (input) => opts.fault!("spend_reconcile", input as unknown as AlertInput) : (opts.alert as (input: Record<string, unknown>) => Promise<unknown>), now });
  // `run` is a property so a test can stand in for one sweep step and watch the pass around it (BOS-611).
  type Pass = { holdWakes: number; goalChecks: { raised: number }; portalHolds: { raised: number }; closedCards: number | undefined; featuresWithoutTickets: number; staleBlockers: Awaited<ReturnType<typeof staleBlockers>>; /** BOS-4301: CEO wakes sent for idle engagements (one per company with any). */ idleEngagements: { woken: number }; stalledRuns: Awaited<ReturnType<typeof stalledRuns>>; /** BOS-3363: runs stopped as hung. */ hungRuns: { stopped: number }; urgentIdle: { woken: number }; missedWork: { woken: number; gaveUp: number }; releasedUnblocked: { released: number; parked: number }; idleSlots: { woken: number }; stalledReviews: { woken: number; gaveUp: number }; neverStartedRuns: number; lostRuns: number; unmergedApprovals: number; signoffCards: Awaited<ReturnType<typeof sweepMissingSignoffs>>; longTicketlessRuns: { raised: number }; ownerReplies: { rewoken: number; standIns: number }; noProgress: { raised: number }; progress: { steered: number; flagged: number; reviewsMoved: number; unproven: number }; mergeJam: { alerted: number; reminded: number; cleared: number }; phoneApprove: Awaited<ReturnType<typeof sweepPhoneApprove>>; /** BOS-2555: information cards whose result never reached the owner, and the CEO woken for them. */ infoResults: { woken: number }; /** Background steps that threw in this pass (BOS-2160). */ failedSteps: string[] };

  return {
    limits,
    resumeMergesOnPromotion,
    // The resume loop gave up: merges it still held back go back to the stuck-merge sweep, which retries or alerts.
    releaseHeldMerges: () => (heldByCap.clear(), capClock.clear()),
    /**
     * BOS-3950: whether the restart cap is holding this merge back, so the Merges tab can say so. BOS-4010: when it first held it
     * (ms) and the hold limit (limits.restartCapMaxHoldMs), the one value the tab's "stuck" is measured against; null when not held.
     */
    heldByRestartCapSince: (ticketId: string): { since: number; limitMs: number } | null => {
      const since = heldByCap.get(ticketId);
      return since === undefined ? null : { since, limitMs: limits.restartCapMaxHoldMs };
    },
    resumeAfterUpdate,
    /** One pass of every sweep. Safe to call often. */
    run: async (_noProgressRun: (t: Date) => Promise<{ raised: number }> = (t) => noProgress.run(t)): Promise<Pass> => {
      const t = now();
      // BOS-2160: each caught step below goes through `step`, which logs the failure, names it in `failedSteps` and,
      // after three failing passes in a row, raises one alert that closes itself after the step's next success.
      const guard = await sweepStepGuard(db, { log: opts.log, alert: opts.alert, homeCompany: opts.homeCompany });
      const step = guard.step;
      // While the update hold is on nothing can start, so an idle ticket is not forgotten work. A hold that can't be
      // read counts as on: the steps below start work, so they wait a pass rather than start during an update.
      const held = await step("update hold", async () => holdBlocksStarts(await getHold(db), t), true);
      // A review hold whose wait is over (BOS-808): the holding reviewer is asked once to re-check and release. BOS-2870:
      // first in the pass and guarded, so a later step that throws can't stop it (BOS-2713 and BOS-2692 sat ready and
      // unwoken for about a day); and a ready hold nobody released is asked about again after an hour, then raised as a
      // card after two.
      const holdWakes = held ? 0 : await step("review hold wakes", () => wakeReadyHolds(db, t, (input) => opts.wake(input)), 0);
      if (!held && opts.detected) await step("hold chase", () => chaseReadyHolds(db, t, { wake: (input) => opts.wake(input), fault: opts.detected! }), undefined);
      // BOS-2871: every step goes through `step`. One unguarded step that threw (an unassigned Blocked ticket's name
      // lookup) took every later step down each minute, the milestone-risk wake among them, with no card and no count.
      const goalChecks = await step("goal checks", () => raiseDueGoalChecks(db, t), { raised: 0 });
      if (opts.expireSkills) await step("expire skills", async () => void (await opts.expireSkills!()), undefined);
      await step("unconfirmed cancels", async () => void (await opts.endUnconfirmedCancels(t)), undefined);
      // BOS-4583: a wake steered into a run that has ended, which the run-ended step never settled, is queued again.
      if (opts.requeueSteered) await step("steered wakes left", () => opts.requeueSteered!(), 0);
      // Runs past the company's time limit (BOS-846). Off by default; a failing read must not take the pass down.
      if (opts.cancelRun) await step("run time limit", () => runTimeLimitSweep(db, { now, cancel: opts.cancelRun!, alert: opts.alert }).run(), { stopped: 0 });
      // The fence cards: one asking about an old unchosen Off (BOS-940), one per episode of agent work held because
      // the runner can't fence (BOS-373), which goes by itself when the episode ends.
      await step("fence default", () => fenceDefaultSweep(db, t), { raised: 0, heldCards: 0, released: 0 });
      // And one per episode of a runner whose network guard isn't proven on (DR-049 point 1, BOS-938).
      await step("network guard hold", () => guardHoldSweep(db, t), { raised: 0, released: 0 });
      if (opts.expireAdvice) await step("expire advice", async () => void (await opts.expireAdvice!()), undefined);
      // Phone Approve links and tap records are kept a day (BOS-243 rule 8).
      const phoneApprove = await step("phone approve", () => sweepPhoneApprove(db, t), 0);
      // BOS-2555: a card answered with information the owner sent has 30 minutes for the result to reach them; after that the
      // CEO is woken to post it. Runs during a hold too: it starts a CEO run on a ticket, not work on the merge line.
      const infoResults = await step("owner result", () => reportDueInfoAnswers(db, t, { notify: (n) => opts.notify ? opts.notify(n) : Promise.resolve(null), wake: (input) => opts.wake(input as WakeInput), log: opts.log }), { woken: 0 });
      const neverStarted = await step("never-started runs", () => neverStartedRuns(t), 0);
      const lost = await step("lost runs", () => lostRuns(t), 0);
      const staleB = await step("stale blockers", () => staleBlockers(t), { open: 0, raised: 0 });
      // BOS-4301: open engagements nobody has touched for 3 days, one batched CEO wake a day. It wakes the CEO (a run), so it
      // waits during a hold like the other wake steps; it raises no owner card.
      const idleEng = held ? { woken: 0 } : await step("idle engagements", () => idleEngagements(t), { woken: 0 });
      const stalled = await step("stalled runs", () => stalledRuns(t), { open: 0, raised: 0 });
      // BOS-3363: after the stall cards, so a run stopped here has its stall card closed by the closer just below.
      const hung = await step("hung runs", () => hungRuns(t), { stopped: 0 });
      // Cards whose cause has gone close themselves here (DR-016, BOS-470), on any tier: a limit that
      // has reset, an agent that has run cleanly since, a ticket that has finished.
      const closedCards = opts.clearAlerts ? await step("close cards", () => opts.clearAlerts!(), undefined) : undefined;
      await step("old report cards", () => closeOldReportCards(db, { now: () => t, notify: opts.notify }), 0);
      const urgentIdleResult = held ? { woken: 0 } : await step("urgent idle", () => urgentIdle(t), { woken: 0 });
      // BOS-4386: a fix for the merge check left in Backlog or Ready with nobody on it is started, as marking it does (no other pass covers Backlog).
      if (!held) await step("merge fix start", () => startIdleMergeFixes(db, (agentId, w) => opts.wake({ agentId, ...w, ticketId: w.ticketId ?? null } as WakeInput), t), 0);
      // BOS-3263: regular jobs whose next time has come are reopened and their assignee woken; no agent books it.
      // Before the release passes below, so a parked job whose own date has also passed is reopened by its schedule, with its reason.
      if (!held) await step("regular jobs", () => reopenDueRegularJobs(t), { reopened: 0, skipped: 0 });
      // BOS-4383: stamp hold links an older server wrote with no maker (a blue/green swap can still write them after the
      // migration), before any release pass reads or removes them. Runs once per sweep; the partial index
      // activity_hold_links keeps it small, and the release/re-test steps are told it has already run.
      if (!held) await step("attribute hold links", () => attributeLegacyHoldLinks(db), undefined);
      const releasedResult = held ? { released: 0, parked: 0 } : await step("release unblocked", () => releaseUnblocked(), { released: 0, parked: 0 });
      if (!held) releasedResult.released += await step("release stranded blocked", () => releaseStrandedBlocked(t), 0);
      // BOS-2997: a Backlog ticket's re-check date has passed: its assignee (or the CEO) is woken; nothing is moved.
      if (!held) await step("backlog re-check", () => wakeDueBacklog(t), 0);

      // BOS-2968: a ticket held before review behind approved work that then left the merge line without merging is let go.
      // BOS-3889: a priority ticket sent back for a clash keeps its place for up to 4 hours; past that (or once it is back in
      // the line, or gone for another reason) its pending mark ends here, before the left holds below are let go.
      if (!held) await step("end re-merge pending", () => endRemergePending(db, tellCeo, () => t, { attributed: true }), 0);
      // BOS-4573: a release can wait minutes on the runner's trial merge, past this step's time limit, so neither hold step is
      // started again while its earlier run is still going.
      if (!held && opts.releaseUnblocked) await step("release left overlap holds", alone("release left overlap holds", () => releaseLeftOverlapHolds(db, opts.releaseUnblocked!, () => t, { attributed: true })), 0);
      // BOS-3884: finished work held before review waits in Review, not Blocked: one an older server parked in Blocked moves
      // there, and one whose hold lifted with no merge signal seen is released.
      if (!held && opts.releaseUnblocked) await step("held before review", alone("held before review", () => settleHeldBeforeReview(db, opts.releaseUnblocked!, () => t, { headOf: opts.branchHead, wake: (agentId, input) => opts.wake({ agentId, ...input }) })), { moved: 0, released: 0 });
      // BOS-4470: once a project's runner can try a merge, today's same-files holds are tried again; the clean ones are released.
      if (!held && opts.releaseUnblocked && opts.trialRunners)
        await step("overlap re-test", alone("overlap re-test", () => retestOverlapHolds(db, { trial: opts.trialRunners!, release: opts.releaseUnblocked!, tellCeo, now: () => t, attributed: true })), { projects: 0, tested: 0, released: 0, stillHeld: 0, noAnswer: 0 });
      // BOS-4743: a held ticket marked urgent or as a live fix that the runner couldn't re-check when marked is tried again.
      if (!held && priorityHooks.reconsiderPriorityHold && opts.trialRunners)
        await step(
          "reconsider priority holds",
          alone("reconsider priority holds", async () => {
            let released = 0;
            const trial = trialWithin(opts.trialRunners!, TRIAL_STEP_BUDGET_MS);
            for (const id of await heldPriorityTickets(db, opts.trialRunners!)) {
              const r = await priorityHooks.reconsiderPriorityHold!(id, trial).catch(() => null);
              if (r?.outcome === "lifted") released++;
            }
            return released;
          }),
          0,
        );
      // BOS-3568: after every release pass, a ticket the Board still shows as "no blocker recorded" past its promise is the CEO's card.
      if (!held && opts.detected) await step("no blocker recorded", () => alertNoBlocker(db, t, opts.detected!), 0);
      // BOS-4289: a blocked ticket waiting on a dropped nudge or chain-cut wake shows as stuck work.
      if (!held && opts.detected) await step("blocked undelivered question", () => alertUndeliveredQuestions(db, t, opts.detected!), 0);
      const missed = held ? { woken: 0, gaveUp: 0 } : await step("missed work", () => missedWork(t), { woken: 0, gaveUp: 0 });
      // After missed work, so its wakes already count against the free slots (BOS-574).
      const idleSlotsResult: { woken: number } = held ? { woken: 0 } : await step<{ woken: number }>("idle slots", () => idleSlots(t), { woken: 0 });
      // BOS-2358: no work run for 15 minutes with open work waiting tells the CEO once, then the owner; runs during holds too.
      await step("idle slots alert", () => idleSlots30.run(), undefined);
      // BOS-2173: a day's spend over 3 times the usual rate tells the owner once a day.
      await step("spend rate alert", () => spendRate.run(), undefined);
      // Report-only: it never stops a run. A hold stops new runs, and its note would start a CEO run, so it waits a pass.
      if (!held) await step("run repeat watch", () => repeatWatch.run(t), { told: 0, logged: 0 });
      // BOS-3207: a month's recorded cost outside 0.4 to 1.5 of its tokens at list price tells the CEO once per month.
      await step("spend reconcile", () => spendReconcile.run(), undefined);
      // Silent runs, reviews that end without a verdict, and causes left unproven (BOS-314): these run whether or not the watchdog is on.
      const noProgressYet = { steered: 0, flagged: 0, reviewsMoved: 0, unproven: 0 };
      const progress = held ? noProgressYet : await step("progress", () => progressSweep(db, t, { wake: (input) => opts.wake(input as WakeInput), alert: opts.alert, inCheckQueue: async (runId, silentMs) => silentMs < limits.checkQueueAfterMs && !!(await busyInCommand(runId))?.checkScript }), noProgressYet);
      const reviews = held ? { woken: 0, gaveUp: 0 } : await step("stalled reviews", () => stalledReviews(t), { woken: 0, gaveUp: 0 });
      // A ticket that waits on the owner's sign-off always has its card (BOS-503): raised before the merge
      // sweep, so a lost card is put back rather than the ticket being merged or forgotten. Runs while held too:
      // it only raises a card, it starts no work.
      // A card for older code is moved or replaced first, so the owner never holds one that is bound to fail (BOS-734).
      if (opts.branchHead && opts.signoffCovers) await step("refresh sign-off cards", () => refreshSignoffCards(db, { headOf: opts.branchHead!, covers: opts.signoffCovers!, withdraw: opts.signoffWithdraw ?? (async () => undefined) }), 0);
      const signoffCards = await step("missing sign-offs", () => sweepMissingSignoffs(db, tellCeo), 0);
      // BOS-2582: a review no agent can take is the owner's, and an owner task always has a card.
      await step("no-reviewer cards", () => sweepNoReviewerCards(db, tellCeo, opts.branchHead, opts.trialRunners), 0);
      // BOS-4575: a ticket left in review past a changes-requested verdict (a restart or failed send-back) goes back to its assignee.
      if (!held && opts.stuckChangesRequested) await step("stuck changes-requested", () => opts.stuckChangesRequested!(t), 0);
      // BOS-1879: a ticket stuck In progress or Blocked on a head the owner signed off goes back to review, where the gate merges.
      // BOS-1906: a ticket "Being checked" whose check ended without this process seeing it (a restart in between) is settled now.
      if (!held && opts.checkHold) await step("check hold", alone("check hold", () => opts.checkHold!()), undefined);
      if (!held && opts.branchHead) await step("signed-off stuck", () => sweepSignedOffStuck(db, { headOf: opts.branchHead!, now: t, graceMs: 30 * 60_000, wake: (agentId, input) => opts.wake({ agentId, ...input }) }), 0);
      // An owner-wait note with no card (BOS-1576): hourly backup for notes written before the rule or left by a withdrawn card. It wakes the CEO, so not during a hold.
      if (!held) await step("owner wait", () => ownerWait.run(), undefined);
      // The merge line jam alert (BOS-766): after the sign-off sweep, so a ticket that just got its card is
      // the card's to alert and not this sweep's. A failing read must not take the pass down (as above).
      const jam = opts.mergeJam ? await step("merge jam", () => opts.mergeJam!(), { alerted: 0, reminded: 0, cleared: 0 }) : { alerted: 0, reminded: 0, cleared: 0 };
      // BOS-4242: only a delete pass a merge queued for the gate's bossman-ci/* branches runs here, once its 10-minute window
      // opens; idle minutes make no GitHub call. The 5/30-minute timer in app.ts keeps the BOS-1749 leftover sweep.
      if (opts.ciBranchSweep) await step("CI branches", () => opts.ciBranchSweep!(), undefined);
      // Priority watch (BOS-1514): every 5 minutes each urgent ticket must have a next step under way; it throttles itself.
      // It only tells the CEO and the owner, starts no run, and a failing read must not take the pass down.
      if (!held && opts.priorityWatch) await step("priority watch", () => opts.priorityWatch!(), undefined);
      // Merge stall alarm (BOS-1515): an empty train seat or no landing while tickets wait. It reads this server's trains and
      // only tells. Not during a hold: an update parks new checks on purpose, so a stopped line then is expected.
      if (!held && opts.mergeStall) await step("merge stall alarm", () => opts.mergeStall!(), undefined);
      // BOS-2581: a milestone the owner put in the CEO's hands turning At risk or Late. It only tells the CEO, and a
      // failing read must not take the pass down.
      if (!held && opts.milestoneRisk) await step("milestone at risk", () => opts.milestoneRisk!(), undefined);
      // BOS-3715: an open ticket three or more finished ones wait on is marked urgent and the CEO is told once.
      if (!held && opts.raiseCrowded) await step("raise crowded blocker", () => opts.raiseCrowded!(), undefined);
      // BOS-2863: event checks whose end date has come or is a day away.
      if (!held && opts.eventChecks) await step("event checks", () => opts.eventChecks!(), undefined);
      // R46: a free check slot that won't take a queued job. Runs during a hold too: the hold's own reason is "expected" and never alarms.
      if (opts.checkIdle) await step("check idle", () => opts.checkIdle!(), undefined);
      // Before the merge retry: a push that already landed is recorded, not merged again (BOS-1647).
      // BOS-5053: never start a second run while an earlier timed-out one is still going (as "check hold", BOS-3150).
      if (!held) await step("landed unrecorded", alone("landed unrecorded", () => landedUnrecorded(t)), 0);
      const unmerged = held ? 0 : await step("unmerged approvals", () => unmergedApprovals(t), 0);
      // Approved work held on a fix to the merge check (BOS-1173): once the fix is merged and live, Boss Man ends the
      // hold and starts the merge itself; no reviewer re-checks unchanged code. A repeat round on passed code goes too.
      if (!held && opts.releaseHolds) await step("release holds", () => opts.releaseHolds!(), undefined);
      if (!held && opts.withdrawRepeatRounds) await step("withdraw repeat rounds", () => opts.withdrawRepeatRounds!(judgedRounds), undefined);
      // A main fix that has held merges for 2 hours wakes the CEO once with quarantine-or-revert (R40). Only tells.
      if (!held) await step("stuck line holders", () => escalateStuckLineHolders(db, t, (input) => opts.wake(input)), 0);
      // A run with no ticket after ten minutes is the Scrum Master's to settle or stop (BOS-254).
      const ticketless = held ? { raised: 0 } : await step("ticketless runs", () => longTicketlessRuns(t), { raised: 0 });
      // The owner's messages that nobody has answered (BOS-425). A hold stops new runs, so both
      // steps wait, like the other sweeps: an ask to the CEO would start a run too.
      const unanswered = held ? { rewoken: 0, standIns: 0 } : opts.ownerReplies ? await step("owner replies", () => opts.ownerReplies!(t), { rewoken: 0, standIns: 0 }) : { rewoken: 0, standIns: 0 };
      // BOS-3659: the owner's chat messages with no reply after 180 s get a line saying why, and a chat run cut off before it
      // replied is started again. Runs during an update hold too: a restart is itself a reason the line names.
      if (opts.chatSilence) await step("chat silence", () => opts.chatSilence!(t), undefined);
      // After the closer, so a company that has just moved again isn't raised. An update hold stops every
      // company on purpose, so it isn't a stall. A failing query here must not take the whole sweep down
      // every minute (BOS-611), as with the owner replies above.
      const noProgressResult = held ? { raised: 0 } : await step("no progress", () => _noProgressRun(t), { raised: 0 });
      // BOS-3632: every open feature's release rule is worked out again each pass, so a feature a ticket's move
      // or a go-live left behind is put right within a minute without anyone stepping in. This runs after the
      // move steps above, so a system move in this pass is re-checked in it, and before the "features without
      // tickets" card below, so a feature that just released is not asked about.
      if (opts.syncOpenFeatures) await step("sync features", () => opts.syncOpenFeatures!(), undefined);
      // A feature the roadmap commits to with nothing working on it (BOS-595): the CEO is asked to give
      // it a ticket. Raised after the closer, so a feature whose ticket was linked in the same pass gets none.
      const featuresWithoutTickets = opts.featuresWithoutTickets ? await step("features without tickets", () => opts.featuresWithoutTickets!(), 0) : 0;
      // A feature held off the portal (the security guess or a keep-off mark) is put to the owner once (BOS-1358).
      // After the closer, so a feature already settled is not asked about.
      const portalHolds = await step("held portal cards", () => raiseHeldPortalCards(db, t), { raised: 0 });
      await guard.finish().catch((err) => opts.log?.(`sweep step guard failed: ${String(err?.message ?? err).slice(0, 200)}`));
      return { failedSteps: guard.failed(), holdWakes, noProgress: noProgressResult, goalChecks, portalHolds, closedCards, featuresWithoutTickets, staleBlockers: staleB, idleEngagements: idleEng, stalledRuns: stalled, hungRuns: hung, urgentIdle: urgentIdleResult, missedWork: missed, releasedUnblocked: releasedResult, idleSlots: idleSlotsResult, stalledReviews: reviews, neverStartedRuns: neverStarted, lostRuns: lost, unmergedApprovals: unmerged, signoffCards, longTicketlessRuns: ticketless, ownerReplies: unanswered, progress, mergeJam: jam, phoneApprove, infoResults };
    },
  };
}

/**
 * Closes a run's stall alert the moment the run ends or speaks again (BOS-217), so it rarely sits
 * on the CEO's or the owner's queue until the next sweep. The card carries `runActive` and the one
 * closer decides (DR-016, BOS-470), recording one line of why. Safe to call for any event: an event
 * that isn't about a run, or a run with no open alert, does nothing.
 */
export async function closeStallAlertForRun(db: Db, clearing: ReturnType<typeof alertClearing>, runId: string) {
  const [run] = await db.select({ endedAt: runs.endedAt }).from(runs).where(eq(runs.id, runId));
  if (!run) return 0;
  const open = await db
    .select({ id: decisions.id, companyId: decisions.companyId, status: decisions.status, createdAt: decisions.createdAt, question: decisions.question, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.kind, "stalled_run"), eq(decisions.status, "open"), sql`${decisions.context}->>'runId' = ${runId}`));
  return clearing.check(open.map((d) => ({ ...d, status: d.status as string })));
}
