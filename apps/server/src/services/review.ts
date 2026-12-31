// Review (R39): the review state carries the ticket's diff against its base, line comments
// go back to the agent as one message, and commit and PR steps are prompts from templates
// the owner can edit. Approving finishes the ticket until the merge step (R46) exists.
import type { Db } from "../db/client.js";
import { recordDiffFiles } from "./branch-overlaps.js";

// BOS-1901 (BOS-1886 plan): region A lives in review-common.ts and the closure's state and helpers in review-ctx.ts. Every name
// review.ts exported before is re-exported here, so callers keep importing review.ts.
export { BOUNCE_RECORD_MAX, checkNeverFinished, checkQueueStuck, checkWaitedForLock, CI_TIMING, ciBounceRecord, FLAKE_RERUN_MAX_MS, FULL_CHECK_NEXT, gateBounceRecord, highestRisk, INFRA_CAUSE_TEXT, INFRA_RETRY_ATTEMPTS, INFRA_RETRY_BASE_MS, isSignoffPending, landingText, LOCK_RETRY_ATTEMPTS, LOCK_RETRY_BASE_MS, LOCK_RETRY_TEXT, MERGE_ACTIVITY_MS, MERGE_CARRY_KEY, MERGE_RETARGET_KEY, MERGE_TURN_DEFAULT_MIN, MERGE_TURN_KEY, MERGE_TURN_MAX_MIN, MERGE_WAIT_MS, NOTHING_CHANGED, ReviewError, ReviewHeldError, RUNNER_WAIT_MS, setInfraRetryBase, setLockRetryBase, SETTLE_FREE_TRIES, SignoffPendingError } from "./review-common.js";
export type { GitTemplates, HoldActor, HoldInput, InfraCause, LandingStatus, LandingView, LandOptions } from "./review-common.js";
import type { NotifyHook } from "./review-common.js";
import { reviewContext, type ReviewDeps, type Rest } from "./review-ctx.js";
import { cancelHold, holdActorCheck, markLive, moveAfterMerge, releaseGoLiveWaiters, releaseHold } from "./review-hold-actions.js";
import { landOnce, mergePullRequest } from "./merge-attempt.js";
import { approve, canDiffPath, diff, diffPath, diffPin, head, keptRound, landedCheck, landApproved, migrations, needsChanges, uncommittedRefusal, unsyncedReason, noteRead, overrule, passedHead, passedThisHead, readFile, reAskChangesRequested, requireSignoff, reviewStall, saveDiffPin, sendBack, sendBackRound, sequence, settle, signoffCovers, signoffStale, submit, sweepStuckChangesRequested, withdrawRepeatRounds, withdrawStaleSignoff } from "./review-rounds.js";
import { registerBoardBuilds } from "./board-build.js";
import { afterLandingSweep, cancelMerge, claimLanding, land, landVisible, recordLanded, releaseHolds, retryHeldBy, retryMerge, startLanding } from "./merge-land.js";
import { branchChecks, branchChecksLine, branchChecksOrThrow, branchClash, ciBranchBatcher, type CiBranchPassResult, ciWaitCount, imagesJobLines, followUpFailedChecks, gitAction, landing, landingActive, landingMergeIds, landingMergesByCompany, landingTurnStatus, landingWaitFacts, seatPhase, mergeLineClashes, mergeState, notifyChecks, recordMissedMerge, recordMissedMerges, runningMerges, setMergeCarry, setMergeRetarget, setMergeTurnMinutes, setTemplates, sweepCiBranches, syncPullRequests, branchHasLaterCommits, branchLaterCheck } from "./merge-status.js";

/**
 * The assembled review service: the `this` a moved part (review-hold-actions.ts, merge-attempt.ts and later moves) calls other methods on.
 * An interface, not `type ReviewSelf = ReturnType<…>`: a type alias is resolved as soon as a moved function's `this: ReviewSelf`
 * is read, which reviewService's own return type needs, so the alias would refer to itself (TS2456, TS2502). An interface's
 * members are resolved only when used. The other half of the fix is Rest in review-ctx.ts.
 */
export interface ReviewSelf extends ReviewService {}
type ReviewService = ReturnType<typeof reviewService>;

export function reviewService(
  db: Db,
  deps: ReviewDeps,
) {
  const ctx = reviewContext(db, deps);
  // `reviewState`, not `state`: settle and others have a local `state` (the review verdict) that would hide it.
  const { state: reviewState, gate, mergeCarry, mergeRetarget, mergeTurnMinutes, templates, ownerSignoffOpen } = ctx;
  // BOS-4242/BOS-4308: the one throttled delete pass for the gate's CI branches (at most 5 deletes per 30-min pass, ≤10/hour);
  // the merge gate asks for it, the minute sweep runs a queued pass, and the 5/30-minute idle timer runs the leftover sweep without queueing one.
  const ciBranches = ciBranchBatcher({ now: deps.now ? () => deps.now!().getTime() : undefined });
  const log = deps.log ?? ((message: string) => console.warn(message));
  const startCiBranchPass = (go: (sweep: () => Promise<{ deleted: string[]; failed: number }>) => Promise<CiBranchPassResult> | null): Promise<CiBranchPassResult> | null => {
    // Only the server in charge deletes (a standby's own sweep would race it); a standby returns null and the leader runs it.
    if (deps.isLeader && !deps.isLeader()) return null;
    const pass = go(() => service.sweepCiBranches());
    // A failed read or a refused delete is logged here and the pass's clock is already set, so a failing GitHub never turns
    // into a spin; every failed pass logs its count, so leftovers cannot pile up unseen.
    pass?.then(
      (r) => {
        if (r.failed > 0) log(`CI branch delete pass: ${r.failed} delete(s) failed (${r.deletes} deleted); those branches stay for the next sweep`);
      },
      (err: Error) => log(`the CI branch delete pass failed: ${err.message}`),
    );
    return pass;
  };

  const service = {
    setWakeHook(hook: NotifyHook) {
      reviewState.wake = hook;
    },

    /** Whether the owner's sign-off card for this ticket is still open, so a press can settle it first (BOS-471). */
    ownerSignoffOpen,

    // BOS-1904: review rounds and verdicts live in review-rounds.ts, the landing start and retry loop in merge-land.ts, and
    // merge status and upkeep in merge-status.ts; each delegate passes the service as `this`.
    diff(...a: Rest<typeof diff>) { return diff.call(this, ctx, ...a); },
    /** BOS-4661: one changed file's diff, fetched from the runner when it can, with a plain answer when it was cut. */
    diffPath(...a: Rest<typeof diffPath>) { return diffPath.call(this, ctx, ...a); },
    /** BOS-4661: whether the runner supports fetching one file's diff, so the move-to-review guards skip older runners. */
    canDiffPath(...a: Rest<typeof canDiffPath>) { return canDiffPath.call(this, ctx, ...a); },
    /** BOS-4656: the pinned base and head of a reviewer's current diff, and saving page 1's. */
    diffPin(...a: Rest<typeof diffPin>) { return diffPin.call(this, ctx, ...a); },
    saveDiffPin(...a: Rest<typeof saveDiffPin>) { return saveDiffPin.call(this, ctx, ...a); },
    /** BOS-3150: the branch head alone, cheaply where the runner can. */
    head(...a: Rest<typeof head>) { return head.call(this, ctx, ...a); },
    /** BOS-5053: whether the branch head is already in the fetched default branch, cheaply and read-only where the runner can. */
    landedCheck(...a: Rest<typeof landedCheck>) { return landedCheck.call(this, ctx, ...a); },
    /** BOS-2179: on a move to review, record the branch's files and post any overlap notes owed. Never throws; a runner that can't answer records nothing. */
    async recordFiles(ticketId: string): Promise<void> {
      const d = await this.diff(ticketId).catch(() => null);
      await recordDiffFiles(db, ticketId, d);
    },
    noteRead(...a: Rest<typeof noteRead>) { return noteRead.call(this, ctx, ...a); },
    migrations(...a: Rest<typeof migrations>) { return migrations.call(this, ctx, ...a); },
    needsChanges(...a: Rest<typeof needsChanges>) { return needsChanges.call(this, ctx, ...a); },
    unsyncedReason(...a: Rest<typeof unsyncedReason>) { return unsyncedReason.call(this, ctx, ...a); },
    uncommittedRefusal(...a: Rest<typeof uncommittedRefusal>) { return uncommittedRefusal.call(this, ctx, ...a); },
    readFile(...a: Rest<typeof readFile>) { return readFile.call(this, ctx, ...a); },
    submit(...a: Rest<typeof submit>) { return submit.call(this, ctx, ...a); },
    settle(...a: Rest<typeof settle>) { return settle.call(this, ctx, ...a); },
    sweepStuckChangesRequested(...a: Rest<typeof sweepStuckChangesRequested>) { return sweepStuckChangesRequested.call(this, ctx, ...a); },
    approve(...a: Rest<typeof approve>) { return approve.call(this, ctx, ...a); },
    landApproved(...a: Rest<typeof landApproved>) { return landApproved.call(this, ctx, ...a); },
    sendBackRound(...a: Rest<typeof sendBackRound>) { return sendBackRound.call(this, ctx, ...a); },
    reAskChangesRequested(...a: Rest<typeof reAskChangesRequested>) { return reAskChangesRequested.call(this, ctx, ...a); },
    sequence(...a: Rest<typeof sequence>) { return sequence.call(this, ctx, ...a); },
    overrule(...a: Rest<typeof overrule>) { return overrule.call(this, ctx, ...a); },
    retryMerge(...a: Rest<typeof retryMerge>) { return retryMerge.call(this, ctx, ...a); },
    cancelMerge(...a: Rest<typeof cancelMerge>) { return cancelMerge.call(this, ctx, ...a); },

    // BOS-1901: the hold and go-live actions live in review-hold-actions.ts; each delegate passes the service as `this`.
    holdActorCheck(...a: Rest<typeof holdActorCheck>) { return holdActorCheck.call(this, ctx, ...a); },
    releaseHold(...a: Rest<typeof releaseHold>) { return releaseHold.call(this, ctx, ...a); },
    cancelHold(...a: Rest<typeof cancelHold>) { return cancelHold.call(this, ctx, ...a); },
    releaseGoLiveWaiters(...a: Rest<typeof releaseGoLiveWaiters>) { return releaseGoLiveWaiters.call(this, ctx, ...a); },
    markLive(...a: Rest<typeof markLive>) { return markLive.call(this, ctx, ...a); },
    moveAfterMerge(...a: Rest<typeof moveAfterMerge>) { return moveAfterMerge.call(this, ctx, ...a); },

    landing(...a: Rest<typeof landing>) { return landing.call(this, ctx, ...a); },
    mergeState(...a: Rest<typeof mergeState>) { return mergeState.call(this, ctx, ...a); },
    branchChecks(...a: Rest<typeof branchChecks>) { return branchChecks.call(this, ctx, ...a); },
    branchChecksOrThrow(...a: Rest<typeof branchChecksOrThrow>) { return branchChecksOrThrow.call(this, ctx, ...a); },
    branchChecksLine(...a: Rest<typeof branchChecksLine>) { return branchChecksLine.call(this, ctx, ...a); },
    // BOS-3681: whether a merged ticket's branch has commits past its merge that aren't merged yet.
    branchHasLaterCommits(...a: Rest<typeof branchHasLaterCommits>) { return branchHasLaterCommits.call(this, ctx, ...a); },
    branchLaterCheck(...a: Rest<typeof branchLaterCheck>) { return branchLaterCheck.call(this, ctx, ...a); },
    imagesJobLines(...a: Rest<typeof imagesJobLines>) { return imagesJobLines.call(this, ctx, ...a); },

    /** The in-memory merge gate's checks: running and waiting (BOS-420 counts them before a server update). */
    gateState: () => gate.state(),
    /**
     * BOS-3116: merges waiting on the git host's CI now (no slot, no machine): the figure beside "merge checks running".
     * A plain count: the Merges tab's rule (through mergeState) is only for a read that can afford it.
     */
    ciWaitCount() { return ciWaitCount.call(this, ctx); },
    /** Looks at the gate's queue again now: a server update's soft hold lifted (BOS-420). */
    gatePump: () => gate.pump(),

    runningMerges(...a: Rest<typeof runningMerges>) { return runningMerges.call(this, ctx, ...a); },
    landingTurnStatus(...a: Rest<typeof landingTurnStatus>) { return landingTurnStatus.call(this, ctx, ...a); },
    seatPhase(...a: Rest<typeof seatPhase>) { return seatPhase.call(this, ctx, ...a); },
    landingMergesByCompany(...a: Rest<typeof landingMergesByCompany>) { return landingMergesByCompany.call(this, ctx, ...a); },
    landingMergeIds(...a: Rest<typeof landingMergeIds>) { return landingMergeIds.call(this, ctx, ...a); },
    landingWaitFacts(...a: Rest<typeof landingWaitFacts>) { return landingWaitFacts.call(this, ctx, ...a); },
    recordMissedMerges(...a: Rest<typeof recordMissedMerges>) { return recordMissedMerges.call(this, ctx, ...a); },
    recordMissedMerge(...a: Rest<typeof recordMissedMerge>) { return recordMissedMerge.call(this, ctx, ...a); },
    landingActive(...a: Rest<typeof landingActive>) { return landingActive.call(this, ctx, ...a); },
    branchClash(...a: Rest<typeof branchClash>) { return branchClash.call(this, ctx, ...a); },
    mergeLineClashes(...a: Rest<typeof mergeLineClashes>) { return mergeLineClashes.call(this, ctx, ...a); },
    signoffCovers(...a: Rest<typeof signoffCovers>) { return signoffCovers.call(this, ctx, ...a); },
    signoffStale(...a: Rest<typeof signoffStale>) { return signoffStale.call(this, ctx, ...a); },
    withdrawStaleSignoff(...a: Rest<typeof withdrawStaleSignoff>) { return withdrawStaleSignoff.call(this, ctx, ...a); },
    claimLanding(...a: Rest<typeof claimLanding>) { return claimLanding.call(this, ctx, ...a); },
    landVisible(...a: Rest<typeof landVisible>) { return landVisible.call(this, ctx, ...a); },
    afterLandingSweep(...a: Rest<typeof afterLandingSweep>) { return afterLandingSweep.call(this, ctx, ...a); },
    startLanding(...a: Rest<typeof startLanding>) { return startLanding.call(this, ctx, ...a); },
    sendBack(...a: Rest<typeof sendBack>) { return sendBack.call(this, ctx, ...a); },
    reviewStall(...a: Rest<typeof reviewStall>) { return reviewStall.call(this, ctx, ...a); },
    land(...a: Rest<typeof land>) { return land.call(this, ctx, ...a); },
    releaseHolds(...a: Rest<typeof releaseHolds>) { return releaseHolds.call(this, ctx, ...a); },
    /** BOS-4243: the project's GitHub CI setting changed: approved tickets that waited on an open GitHub CI card start their merge again. */
    async startCiWaiters(projectId: string): Promise<void> {
      const held = ctx.ciCardWaiting.get(projectId);
      if (!held) return;
      ctx.ciCardWaiting.delete(projectId);
      for (const id of held) {
        void ctx.approvedAndWaiting(id)
          .then((ok) => (ok ? this.startLanding(id, "Boss Man (the project's GitHub CI setting changed)") : undefined))
          .catch(() => undefined);
      }
    },
    passedHead(...a: Rest<typeof passedHead>) { return passedHead.call(this, ctx, ...a); },
    recordLanded(...a: Rest<typeof recordLanded>) { return recordLanded.call(this, ctx, ...a); },
    passedThisHead(...a: Rest<typeof passedThisHead>) { return passedThisHead.call(this, ctx, ...a); },
    keptRound(...a: Rest<typeof keptRound>) { return keptRound.call(this, ctx, ...a); },
    withdrawRepeatRounds(...a: Rest<typeof withdrawRepeatRounds>) { return withdrawRepeatRounds.call(this, ctx, ...a); },
    retryHeldBy(...a: Rest<typeof retryHeldBy>) { return retryHeldBy.call(this, ctx, ...a); },
    requireSignoff(...a: Rest<typeof requireSignoff>) { return requireSignoff.call(this, ctx, ...a); },

    // BOS-1902: one merge attempt (landOnce, mergePullRequest) lives in merge-attempt.ts; each delegate passes the service as `this`.
    landOnce(...a: Rest<typeof landOnce>) { return landOnce.call(this, ctx, ...a); },
    mergePullRequest(...a: Rest<typeof mergePullRequest>) { return mergePullRequest.call(this, ctx, ...a); },

    notifyChecks(...a: Rest<typeof notifyChecks>) { return notifyChecks.call(this, ctx, ...a); },
    followUpFailedChecks(...a: Rest<typeof followUpFailedChecks>) { return followUpFailedChecks.call(this, ctx, ...a); },
    syncPullRequests(...a: Rest<typeof syncPullRequests>) { return syncPullRequests.call(this, ctx, ...a); },

    templates,


    sweepCiBranches(...a: Rest<typeof sweepCiBranches>) { return sweepCiBranches.call(this, ctx, ...a); },
    /** BOS-4242: a merge asks for a delete pass; inside the 10-minute window it is queued for the minute sweep instead. */
    ciBranchPass(): Promise<CiBranchPassResult> | null {
      return startCiBranchPass((sweep) => ciBranches.ask(sweep));
    },
    /** BOS-4242: the minute sweep runs only a queued delete pass once the 10-minute window opens; idle minutes make no GitHub call. */
    ciBranchPending(): Promise<CiBranchPassResult> | null {
      return startCiBranchPass((sweep) => ciBranches.pending(sweep));
    },
    /** BOS-4242/BOS-1749: the idle leftover-branch sweep; runs when the 10-minute window is open and never queues a pass. */
    ciBranchIdle(): Promise<CiBranchPassResult> | null {
      return startCiBranchPass((sweep) => ciBranches.idle(sweep));
    },


    mergeCarry,
    setMergeCarry(...a: Rest<typeof setMergeCarry>) { return setMergeCarry.call(this, ctx, ...a); },

    mergeRetarget,
    setMergeRetarget(...a: Rest<typeof setMergeRetarget>) { return setMergeRetarget.call(this, ctx, ...a); },

    mergeTurnMinutes,
    setMergeTurnMinutes(...a: Rest<typeof setMergeTurnMinutes>) { return setMergeTurnMinutes.call(this, ctx, ...a); },

    setTemplates(...a: Rest<typeof setTemplates>) { return setTemplates.call(this, ctx, ...a); },
    gitAction(...a: Rest<typeof gitAction>) { return gitAction.call(this, ctx, ...a); },
  };
  // BOS-2435: the board's build tags for Review cards ask the git host through this service.
  registerBoardBuilds(db, (id) => service.branchChecksOrThrow(id));
  return service;
}
