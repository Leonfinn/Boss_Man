// The merge rounds of one merge attempt (BOS-1903, move 3 of the BOS-1886 split): regions J and K of landOnce (the server
// merge and its check rounds, the legacy and CI-gated merges, the plain merge and the merge train), moved out of
// merge-attempt.ts unchanged. landOnce calls it once, after its CI step (merge-ci-step.ts), with the service as `this`,
// the shared context as `ctx`, the attempt's setup values as `a` and the CI step's closures as `c`. It returns what the
// merge came to (`m1`) and the pull-request target, which landOnce's outcome reads; a merge-train re-run that passed
// sets `a.flakyCheck`.
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { gateMergeMessage } from "./missed-merges.js";
import { parseRepoUrl, type MergeResult, type PushResult, VERIFY_ASK_TIMEOUT_MS } from "@boss-man/shared";
import { activity, checkJobs, checkResults, checkWorkers, projects, tickets } from "../db/schema.js";
import { RunnerGone } from "./runners.js";
import { clearMergeCards } from "./decisions.js";
import { FIX_FIRST_TEXT, MACHINE_RUNNER, MERGE_CANCELLED_CHECK_TEXT, SUPERSEDED_TEXT } from "./check-queue.js";
import { record } from "./activity.js";
import { lastLandingAt, lineEvent, MERGE_LINE_KIND, TRAIN_CLASH_FILES, type SeatWaitWhy } from "./merge-line.js";
import { classifyGitPushError } from "./github-calls.js";
import { parseGitPushRateLimitUntil } from "./github-rate-limit.js";
import { mainGen, setTrainSpare, trainFor, trainView, type MergeTrain, type RestackWhy, type TrainClash } from "./merge-train.js";
import { landingTurns } from "./landing-turn.js";
import { ciRedFix, fixFirstReason } from "./fix-first.js";
import { mainCiFailures } from "./main-ci.js";
import { mainGainedFilesSince } from "./main-rot.js";
import { failingTestFiles, mainTouchesTests } from "./main-rerun.js";
import { mergeHolds, mergeWaits } from "./review-holds.js";
import { gateFaultPlace, gatePushSucceeded, standingProjectGateFault } from "./gate-fault-hold.js";
import { currentUpdateHold, liveSeatWaitReason } from "./seat-wait-reason.js";
import { readyToMerge, urgentYieldBlockers } from "./overlap-hold.js";
import { CHECK_JOB_POLL_MS, checkCommands, checkNeverFinished, checkVerdict, failedToCompile, isSignoffPending, MAX_CI_REFRESHES, MERGE_RETARGET_MS, MERGE_WAIT_MS, ReviewHeldError, RUNNER_BACK_MS, TRAIN_TRIAL_FALLBACK_MS, TRAIN_TRIAL_MIN_MS, WAIT_RECHECK_MS } from "./review-common.js";
import type { ReviewCtx } from "./review-ctx.js";
import type { ReviewSelf } from "./review.js";
import type { MergeAttempt } from "./merge-attempt.js";
import { COVERED_WHY, type CiStepParts, type Early } from "./merge-ci-step.js";
import { createCiStop, type CiOutcome, type CiStop } from "./ci-publish.js";
import { GIT_RETRY_NOTE, isGitTransportFault } from "./git-transport-fault.js";
import { gitRetryWait } from "./merge-land.js";

/** BOS-3983: how often a train landing reads whether it is a red main's fix (three polls: 9 s live). */
const CLAIM_READ_MS = CHECK_JOB_POLL_MS * 3;

/**
 * BOS-4336: why a merge-train landing ended when its place in the train was gone with no newer attempt holding it. Not expected
 * to happen; if it does, the attempt ends with this reason (a gate_fault row and the merge card) instead of waiting for ever.
 */
export const LOST_PLACE_TEXT = "This merge attempt lost its place in the merge queue without leaving it, so it was ended rather than left waiting; nothing was pushed. retry_merge starts a fresh attempt.";

/** BOS-4657: why a running merge check was stopped for an approved urgent ticket with the same files. */
export const URGENT_YIELD_STOP_TEXT = "An approved urgent ticket that changes the same files lands first, so this merge check was stopped at once instead of run to the end and thrown away. The ticket stays approved and merges by itself after that one.";

/**
 * BOS-4657: true while the ticket's merge waits on an urgent ticket it yielded to (an open link from overlapHold's yield)
 * and that urgent ticket is itself ready to merge (approved, signed off where needed, nothing holding it), so it really lands
 * first. A yield link to an urgent ticket that isn't ready (written before BOS-4657, or by hand) stops nothing: the check runs
 * on, and a red result still sends the ticket back (BOS-3747). The open links are read first on each poll; most tickets have
 * none, so the activity rows and the urgent ticket's own state are rarely read.
 */
async function yieldsToUrgentIn(db: Parameters<typeof mergeWaits>[0], ticketId: string): Promise<boolean> {
  const [t] = await db.select({ id: tickets.id, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return false;
  const waits = await mergeWaits(db, t);
  if (!waits.length) return false;
  const urgent = await urgentYieldBlockers(db, ticketId);
  for (const id of waits) if (urgent.has(id) && (await readyToMerge(db, id))) return true;
  return false;
}

/**
 * BOS-3115: a train seat whose own GitHub run failed still waits on GitHub CI: the runs of the members ahead decide its fate.
 * Records that wait (landing status and server_status read ciWaits) while it loops on the train's verdict, and clears it on every exit.
 */
export async function waitOutFailedSeat(
  ciWaits: Map<string, { since: number; waiting: string[] }>,
  train: Pick<MergeTrain, "ciFailure">,
  ticketId: string,
  ciStop: { stopped: boolean; disabled?: boolean },
  pause: () => Promise<unknown>,
  ciOff?: () => Promise<boolean>,
  /** BOS-4336: true once this attempt no longer holds the ticket's place: it stops, and leaves the newer attempt's marker alone. */
  notMine?: () => boolean,
): Promise<"stopped" | "covered" | "restack" | "stands"> {
  const marker = { since: Date.now(), waiting: [] };
  ciWaits.set(ticketId, marker);
  try {
    for (;;) {
      if (ciStop.stopped || notMine?.()) return "stopped";
      if (ciOff && (await ciOff().catch(() => false))) {
        ciStop.disabled = true;
        ciStop.stopped = true;
        return "stopped";
      }
      const v = train.ciFailure(ticketId);
      if (v !== "wait") return v;
      await pause();
    }
  } finally {
    if (ciWaits.get(ticketId) === marker) ciWaits.delete(ticketId);
  }
}

/**
 * BOS-2479: marks the merge as pushing for the length of a runner call that can push to main, the only time a runner swap
 * waits for it (merge-status.ts landingMergeIds). "merging" is set at the start of every round, before a train seat, a
 * landing turn, a check slot or GitHub CI, all of which an update hold can stall: on 24 Nov (10:11, BOS-2408) and again at
 * 17:22 (BOS-2484, BOS-2521) the swap waited 20 minutes for merges that were only waiting for a train seat. A call that
 * did not merge (main moved, a refusal, an error) stops counting at once; a merged one counts until land() ends (its
 * `finally` clears it), so the swap never falls between the push and its record (BOS-1645).
 */
export async function markPushing<R extends { status: string }>(pushing: Map<string, number>, ticketId: string, push: () => Promise<R>): Promise<R> {
  pushing.set(ticketId, Date.now());
  let merged = false;
  try {
    const r = await push();
    merged = r.status === "merged";
    return r;
  } finally {
    if (!merged) pushing.delete(ticketId);
  }
}

export async function mergeRounds(this: ReviewSelf, ctx: ReviewCtx, a: MergeAttempt, c: CiStepParts) {
  const { db, deps, gate, queue, phases, clashOnMain, namedTickets, prTarget, mergeCarry, mergeRetarget, mergeTurnMinutes, holdForWaits, holdForWindow, refuseIfHeld, turnWaits, pushing, gitRetried, setGitNote } = ctx;
  const { t, ticketId, opts, runner, repoUrl, defaultBranch, landing, gitHost, gitApiBase, touch, inReview, leftReview, stopped, whileActive, askMerge, checks, named, kindOf, timedCheck, checkPrio, serverChecks } = a;
  const holdBypass = opts?.gateFaultProbe ? { bypassFaultCardId: opts.gateFaultProbe } : undefined;
  const { ciNow, ciWantedNow, publishAndWait, ciVerdict, alongsideCi, unqueuedChecks, ciCovered, stopWhy } = c;
  // A pull request: the host must be known and reachable before anything is pushed (R59).
  const pr = landing === "pull_request" ? await prTarget(t.companyId, repoUrl, gitHost, gitApiBase, t.projectId) : null;
  // The runner does one git job per repo at a time, so a merge can queue behind other agents' fetches and
  // worktree set-ups before its own fetch and push; two minutes wasn't enough on a busy project. A merge
  // that finishes after this is still safe: trying again finds the branch already merged.
  await touch();
  phases.set(ticketId, "merging");
  type Stuck = { status: "job_stuck"; command: string; reason: string; output: string };
  type Prepared = Extract<MergeResult, { status: "prepared" }>;
  type CheckFailed = Extract<MergeResult, { status: "check_failed" }> & { checkSince?: Date | null };
  // "stopped": GitHub CI failed while the round's job ran (BOS-1070); CI's verdict is the attempt's answer.
  // "refreshed" (BOS-1820): with CI gating, the queued job took a new merge (`prep`) the old one's pass couldn't be carried onto.
  type RoundEnd = { status: "passed" } | { status: "stopped" } | { status: "branch_moved"; head: string; pinned: string } | { status: "restack"; why: RestackWhy } | Stuck | { status: "job_superseded" } | { status: "left_review" } | { status: "handed_over" } | CheckFailed | { status: "refreshed"; prep: Prepared };
  const message = gateMergeMessage(t.title, ticketId);
  const retargetSwitch = mergeRetarget;
  // Never while CI gating is on (BOS-1070): CI was published for this commit, and a retargeted tree is one CI never ran on.
  // With CI, ciRefreshOn below (BOS-1820) refreshes only a merge whose pass couldn't be carried, and restarts its CI run.
  const retargetOn = async () => !(await ciNow()) && (await retargetSwitch());
  // BOS-1365: one job per merge. Two jobs on one tree each waited for a slot and a quick merge landed in between. When the
  // deep check differs from the project check, one job runs both (project check first, with FULL_CHECK_NEXT so it skips what
  // the deep check repeats). The deep check is "also", never instead. skipChecks leaves `checks` empty, so nothing is queued.
  const queuedChecks = checkCommands(a);
  // base / expectBase only reach a runner that announced "merge-base" (the train checks that before it runs).
  // carryFrom (BOS-1820) only reaches a runner that announced "merge-refresh" (ciRefreshOn checks that).
  const prepare = (base?: string, carryFrom?: { commit: string; tree: string }) => askMerge((requestId) => ({ type: "workspace.merge", requestId, projectId: t.projectId, ticketId, target: defaultBranch, message, phase: "prepare", ...(base ? { base } : {}), ...(carryFrom ? { carryFrom } : {}) }), MERGE_WAIT_MS);
  const whilePushing = <R extends { status: string }>(push: () => Promise<R>) => markPushing(pushing, ticketId, push);
  const parsedGithubRepo = gitHost === "github" && repoUrl ? parseRepoUrl(repoUrl) : null;
  const githubRepoName = parsedGithubRepo ? `${parsedGithubRepo.owner}/${parsedGithubRepo.repo}` : null;
  const recordMainPush = async <R extends MergeResult | PushResult>(run: () => Promise<R>): Promise<R> => {
    if (githubRepoName) await deps.githubRateLimit?.wait(githubRepoName);
    const exec = () => (githubRepoName && deps.githubWrites ? deps.githubWrites.runPush({ repo: githubRepoName, token: "GIT_TOKEN", kind: "push" }, run) : run());
    try {
      const res = await exec();
      // BOS-4262: the push went through, so a gate fault raised for this kind of push is over.
      if (res.status === "merged" || res.status === "pushed") await gatePushSucceeded(db, { companyId: t.companyId, projectId: t.projectId, ticketId, push: res.status === "merged" ? "main" : "pr", now: ctx.now?.() ?? new Date() }).catch(() => 0);
      if (gitHost === "github" && (res.status === "merged" || res.status === "pushed")) {
        await Promise.resolve(deps.recordGithubCall?.({ companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN", kind: "push", result: "ok" })).catch(() => undefined);
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (gitHost === "github" && /couldn't push/i.test(msg)) {
        const result = classifyGitPushError(msg);
        await Promise.resolve(deps.recordGithubCall?.({ companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN", kind: "push", result })).catch(() => undefined);
        if (result === "rate_limited" && githubRepoName) {
          await deps.githubRateLimit?.record({ repo: githubRepoName, companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN", until: parseGitPushRateLimitUntil(msg), status: /\b429\b/.test(msg) ? 429 : 403, said: msg }).catch(() => undefined);
        }
      }
      throw err;
    }
  };
  const finish = (prep: Prepared, expectBase?: string, carry?: boolean) =>
    whilePushing(() => recordMainPush(() => askMerge((requestId) => ({ type: "workspace.merge", requestId, projectId: t.projectId, ticketId, target: defaultBranch, message, phase: "finish", commit: prep.commit, tree: prep.tree, ...(expectBase ? { expectBase } : {}), ...(carry ? { carry: true } : {}) }), MERGE_WAIT_MS)));
  // BOS-1762: carry only to a runner that announced "merge-carry" (an older one's zod would drop it), and only while the
  // owner's switch is on. Read once per attempt.
  const carryOn = deps.runners.can(runner.id, "merge-carry") && (await mergeCarry());
  /**
   * BOS-1820: with GitHub CI gating, a queued merge is refreshed only when main moved in a way its pass couldn't be carried
   * across (finish would refuse it and rebuild after both the check and GitHub had run). A file-disjoint move is left alone:
   * the carry lands it with no second GitHub run. Needs the carry itself, a runner that answers prepare's carryFrom, and
   * the owner's merge_retarget switch (Settings → Checks, "Rebuild waiting merges when main moves"), which turns both refreshes off.
   */
  const ciRefreshOn = async () => !!(await ciNow()) && carryOn && deps.runners.can(runner.id, "merge-refresh") && (await retargetSwitch());
  const turnCapMs = (await mergeTurnMinutes()) * 60_000;
  const inReviewNow = async (id: string) => (await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, id)))[0]?.state === "review";
  type WaitEnd = { status: "left_review" } | { status: "handed_over" };
  /**
   * BOS-4360, BOS-4596: a push (finish) cut off because the runner went away (a runner update or setting-change recreate) is
   * tried again here once the runner is back, keeping the place, the prepared commit and its pass (both in the merge queue and
   * with it switched off). On 17 Dec 04:49 UTC a setting-change recreate came 3 s after BOS-4331's full check passed: the throw
   * left the train, the four members behind restacked, and BOS-4331 waited 51 minutes for a seat and ran its 72-minute check
   * again on a new tree. finish is safe to repeat: the runner rebuilds the merge from its kept repo, pushes only when main is
   * still the expected base and the merge still gives the checked tree (or can carry), and otherwise answers main_moved. A
   * runner that is not back within RUNNER_BACK_MS, a copy no longer in charge, or a second loss: thrown as before, and land()
   * retries. The wait can last minutes, so `call` reads the holds, the place and any restack marks again itself, every time it runs.
   */
  const runnerBackOnce = async <R>(checkGone: () => Promise<WaitEnd | null>, call: () => Promise<R>): Promise<R | WaitEnd> => {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof RunnerGone) || (deps.isLeader && !deps.isLeader())) throw err;
      const phase = phases.get(ticketId);
      phases.set(ticketId, "waiting_to_retry");
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `Runner went away while the merge was being pushed (${err.message}); its check passed, so the same checked merge is pushed again once the runner is back, keeping its place. Nothing to do.` });
      const end = Date.now() + RUNNER_BACK_MS;
      while (!deps.runners.isConnected(runner.id)) {
        if (Date.now() >= end) throw err;
        await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
        await touch();
        const stop = await checkGone();
        if (stop) return stop;
      }
      const stop = await checkGone();
      if (stop) return stop;
      if (phase) phases.set(ticketId, phase);
      return call();
    }
  };
  const goneOff = async (): Promise<WaitEnd | null> => {
    if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
    if (await leftReview()) return { status: "left_review" };
    return null;
  };
  /**
   * The wait while another ticket holds the project's landing turn (BOS-1762), shared by the push of a passed merge
   * (landPassed, then "push") and, since BOS-2119, by a merge in line for the turn before it builds its next round
   * (then "rebuild"). It ends (null) once no other ticket holds the turn: the holder landed or failed (done), left review
   * (its turn ends here), or ran out its cap (expired, written here); a promoted ticket in line then holds it itself. It
   * stops early when this ticket leaves review or this copy hands over. `onPoll` runs once per poll after those checks:
   * a result ends the wait with it, "break" ends it as if the turn were free. While it waits, `turnWaits` says so (R43).
   */
  const waitForTurn = async <R>(then: "rebuild" | "push", note: (holder: string) => string, onPoll?: () => Promise<R | "break" | undefined>): Promise<R | WaitEnd | null> => {
    let waiting = false;
    const since = Date.now();
    try {
      for (;;) {
        const c = landingTurns.check(t.projectId);
        if (c.expired) await lineEvent(db, { id: c.expired.ticketId, companyId: t.companyId }, { event: "landing_turn", action: "expired", capMin: Math.round(c.expired.capMs / 60_000) });
        if (!c.holder || c.holder.ticketId === ticketId) return null;
        if (!(await inReviewNow(c.holder.ticketId))) {
          // The holder was sent back or moved by hand while its merge waited: its turn ends here.
          if (landingTurns.done(t.projectId, c.holder.ticketId)) await lineEvent(db, { id: c.holder.ticketId, companyId: t.companyId }, { event: "landing_turn", action: "ended" });
          continue;
        }
        turnWaits.set(ticketId, { holderId: c.holder.ticketId, since, then });
        if (!waiting) {
          waiting = true;
          const [h] = await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, c.holder.ticketId));
          await lineEvent(db, t, { event: "hold_started", hold: "turn", note: note(h?.title ?? c.holder.ticketId) });
        }
        // BOS-1769: also an out-and-back move since this attempt began, like every other wait in the landing.
        if (await leftReview()) return { status: "left_review" };
        // BOS-1752: a copy that handed over while it waited for the turn must not push or prepare; the server now in charge restarts it.
        if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
        const r = onPoll ? await onPoll() : undefined;
        if (r === "break") return null;
        if (r !== undefined) return r;
        await touch();
        await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
      }
    } finally {
      turnWaits.delete(ticketId);
    }
  };
  /**
   * BOS-1762: the push after both checks passed. Waits while another ticket holds the project's landing turn (its checks
   * and GitHub run are done; only the push waits), then finishes, carrying across a file-disjoint main move when allowed.
   * A carry that lost a push race is tried again on the newer tip without preparing (three times at most). A main move it
   * can't carry counts as a rebuild, and the second one takes the landing turn.
   */
  const landPassed = async (prep: Prepared, fin0?: () => Promise<MergeResult | null>): Promise<MergeResult | WaitEnd | null> => {
    // BOS-1821: while it waits for another ticket's turn, the merge asks the runner (BOS-1820's carry question) whether its
    // pass could still be carried onto today's main: at the start of the wait, whenever the gate pushes to main, and every
    // WAIT_RECHECK_MS for pushes from elsewhere. A refusal is the rebuild finish would have ordered when the turn ended, so
    // it happens now; a conflict goes back to the author now. Same gate as BOS-1820 (carry, runner, merge_retarget switch).
    let waitCheck: boolean | undefined;
    let askedEpoch = -1;
    let askedAt = 0;
    // An object, not a `let`: TypeScript doesn't follow a `let` assigned inside the callback.
    const st: { early: Extract<MergeResult, { status: "main_moved" }> | null } = { early: null };
    const waited = await waitForTurn("push", (h) => `"${h}" has the landing turn; this merge pushes when it lands or the turn ends`, async () => {
      waitCheck ??= carryOn && deps.runners.can(runner.id, "merge-refresh") && (await retargetSwitch());
      const epoch = landingTurns.mainEpoch(t.projectId);
      if (waitCheck && (epoch !== askedEpoch || Date.now() - askedAt >= WAIT_RECHECK_MS)) {
        askedEpoch = epoch;
        askedAt = Date.now();
        // Any trouble but a lost runner: keep waiting, and finish decides when the turn ends, as before.
        const fresh = await prepare(undefined, { commit: prep.commit, tree: prep.tree }).catch((err: Error) => {
          if (err instanceof RunnerGone) throw err;
          return null;
        });
        if (fresh?.status === "conflicts" || fresh?.status === "migration_journal" || fresh?.status === "branch_moved") return fresh;
        if (fresh?.status === "prepared" && fresh.tree !== prep.tree && fresh.carry?.ok === false) {
          st.early = { status: "main_moved", notCarried: { why: fresh.carry.why, ...(fresh.carry.files ? { files: fresh.carry.files } : {}) } };
          return "break" as const;
        }
      }
      return undefined;
    });
    if (waited) return waited;
    const early = st.early;
    if (early) {
      const files = early.notCarried?.files;
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `Main changed ${files?.length ? files.slice(0, 3).join(", ") + (files.length > 3 ? ", …" : "") : "shared files"} while this merge waited for another ticket's landing turn, so it is rebuilt and checked again now rather than when that turn ends. Nothing to do.` });
    }
    let fin: MergeResult | WaitEnd | null = early;
    if (!early) {
      // BOS-4596: one try of the push, with holds read just before it. runnerBackOnce runs the whole of it again once the runner
      // is back, so a hold placed during that wait (up to RUNNER_BACK_MS) stops the push, and a push that already reached main
      // before the runner dropped is recorded without pushing twice.
      let asked = false;
      const push = async (): Promise<MergeResult | WaitEnd | null> => {
        if (asked) {
          const now = await this.diff(ticketId).catch((err: Error) => {
            throw new RunnerGone(`The runner couldn't say whether the merge had reached ${defaultBranch} (${err.message}).`);
          });
          if (now.mergedInto?.commit === prep.commit) {
            return await whilePushing(async () => ({ status: "merged" as const, commit: prep.commit, checked: { sha: prep.commit, tree: prep.tree, ms: 0 }, ...(prep.renamed ? { renamed: prep.renamed } : {}) }));
          }
          // BOS-4596: any other landed commit (e.g. a carried push whose answer was lost, or a branch head moved onto main
          // while the runner was away) is not the checked commit. Hand back to land() via RunnerGone so recordLanded
          // compares the reviewed head and records a real landing without claiming its tree passed checks.
          if (now.mergedInto?.commit && !now.files.length) {
            throw new RunnerGone(`The branch appears to have landed on ${defaultBranch} at a different commit (${now.mergedInto.commit.slice(0, 12)}) while the runner was away.`);
          }
        }
        await heldBeforePush();
        const stop = await goneOff();
        if (stop) return stop;
        await touch();
        asked = true;
        let r = fin0 ? await fin0() : await finish(prep, undefined, carryOn);
        for (let race = 0; r?.status === "main_moved" && r.carryEligible && race < 3; race++) r = await finish(prep, undefined, carryOn);
        return r;
      };
      fin = await runnerBackOnce(goneOff, push);
    }
    if (fin?.status === "merged" && fin.carried) await lineEvent(db, t, { event: "carried_across", ...fin.carried });
    if (fin?.status === "main_moved") {
      const r = landingTurns.rebuilt(t.projectId, ticketId, turnCapMs);
      await lineEvent(db, t, { event: "rebuilt", rebuilds: r.count, ...(fin.notCarried ? { why: fin.notCarried.why, ...(fin.notCarried.files ? { files: fin.notCarried.files } : {}) } : {}) });
      if (r.turn) await lineEvent(db, t, { event: "landing_turn", action: r.turn, rebuilds: r.count, capMin: Math.round(turnCapMs / 60_000) });
    }
    return fin;
  };
  /** BOS-1762: a merge that ended any way but main_moved gives up its count and its landing turn. */
  const turnOver = async <R extends { status: string }>(r: R): Promise<R> => {
    if (r.status !== "main_moved" && landingTurns.done(t.projectId, ticketId)) await lineEvent(db, t, { event: "landing_turn", action: "ended" });
    return r;
  };
  /**
   * BOS-2119: so does one that throws ("Passed, held", a lost runner). Before this it kept the turn until the cap, and every
   * ticket in line, which now waits to re-prepare, waited that long for nothing. The error goes on unchanged.
   */
  const withTurn = <R extends { status: string }>(p: Promise<R>): Promise<R> =>
    p.then(turnOver, async (err: unknown) => {
      if (landingTurns.done(t.projectId, ticketId)) await lineEvent(db, t, { event: "landing_turn", action: "ended" }).catch(() => undefined);
      throw err;
    });
  /**
   * BOS-2119: a merge in line for the landing turn waits for it before it builds its next round. Built at once (as before),
   * it was checked on a main the holder's own landing then moved, and rebuilt a third time (19 Nov: c5008b3b, 9c9b4596
   * ran out of rounds that way). Nothing is prepared or queued while it waits, so it holds no slot. Runs after
   * heldBeforeRebuild, and again after a wait (a hold set meanwhile still stops the rebuild). Null: build now.
   */
  const beforeRebuild = async (round: number): Promise<WaitEnd | null> => {
    await heldBeforeRebuild(round);
    if (!landingTurns.queued(t.projectId, ticketId)) return null;
    const w = await waitForTurn<never>("rebuild", (h) => `"${h}" has the landing turn and this merge is in line for it; it builds and checks again once that ticket lands or the turn ends`);
    if (w) return w;
    await heldBeforeRebuild(round);
    return null;
  };
  /** BOS-1762, BOS-2119: a ticket that holds the landing turn, or is in line for it, gets one more round, so its turn isn't lost to the round cap. */
  const roundsLeft = (round: number) => round < 3 || (round < 4 && (landingTurns.holds(t.projectId, ticketId) || landingTurns.queued(t.projectId, ticketId)));
  /**
   * One round: the merge's check job(s) on one prepared tree (BOS-316), waited on through their rows. `ref.prep` is that tree;
   * the BOS-1344 refresh may move it while the round's first job is still queued. `stale` (merge train, BOS-1366) is asked on
   * every poll: once it names a reason the round ends and the caller prepares again. Queueing the new tree then replaces a
   * queued job and keeps its place (BOS-1328); a running one is cancelled as a leftover, which frees its slot.
   */
  /**
   * BOS-3983: main is red and this ticket is marked as its fix (fixesMergeCheck), both read now. The train reads it on every poll
   * while the ticket waits for a seat or for the members ahead, so a red or a mark that comes after it joined still puts it
   * first; runRound reads the mark (markedFix) for each merge job it queues, so that job is one the red main doesn't hold back.
   */
  const fixesRedMain = async (): Promise<boolean> => {
    const [r] = await db.select({ fix: tickets.fixesMergeCheck, s: projects.mainState }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(eq(tickets.id, ticketId));
    if (!r) return false;
    if (r.s === "red") return r.fix;
    // BOS-4326: main red on GitHub only (the gate's check of main passed): the ticket for main's failing GitHub CI, or a marked
    // one, is its fix too. 16 Dec: BOS-4303 was restacked three times behind tickets failing on the test it fixed.
    return !!ciRedFix({ id: ticketId, fixesMergeCheck: r.fix }, await mainCiFailures(db, t.projectId));
  };
  /** The ticket's fixesMergeCheck mark as it is now (false when it can't be read). */
  const markedFix = async (): Promise<boolean> => {
    const [r] = await db.select({ fix: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, ticketId)).catch(() => []);
    return !!r?.fix;
  };
  /**
   * BOS-4388: the check list is fixed from the project's GitHub CI setting when the attempt starts (merge-attempt.ts needsDeep).
   * A project changed to "Before a release only" while this merge already ran its quick check (or waited on a live GitHub run)
   * would land on the quick check alone, though the owner's note says every merge now runs the full check. So the full check
   * joins the list here, once, and the merge lands only after it passed. It stays on the list for later rounds of this attempt
   * (a restack, a rerun) even if the setting is changed back.
   */
  let fullCheckAdded = false;
  /**
   * True when the full check was added by this call, so the caller runs it before landing. Three places call it: after each
   * passed check (runRound), after the GitHub wait ends with the quick check already passed (serverMerge, the train's head
   * turn) and, with `unqueued`, after the CI wait of a merge that began with no check at all (unqueuedCiMerge).
   */
  const addFullCheckIfSwitched = async (unqueued = false): Promise<boolean> => {
    if (fullCheckAdded || (!serverChecks && !unqueued)) return false;
    const full = await c.fullCheckNow();
    if (!full || checks.includes(full)) return false;
    fullCheckAdded = true;
    checks.push(full);
    queuedChecks.push(full);
    a.deepAdded.add(full);
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `This project's GitHub CI setting was changed to "Before a release only" while this merge was waiting, so Boss Man's own full check now runs before it lands (the merge had started without it). Nothing to do.` }).catch(() => undefined);
    return true;
  };
  /**
   * BOS-4792: this tree's newest merge job, when it failed to compile and no send-back or hold has followed (a restart
   * while the ticket waited on one ahead loses that wait, and enqueue only reuses a pass or a live job).
   */
  const unansweredCompileFailure = async (tree: string, command: string) => {
    const [last] = await db.select().from(checkJobs).where(and(eq(checkJobs.projectId, t.projectId), eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), eq(checkJobs.tree, tree), eq(checkJobs.command, command))).orderBy(desc(checkJobs.queuedAt)).limit(1);
    if (last?.state !== "failed" || !last.endedAt || /timed out/i.test(last.reason ?? "") || checkNeverFinished({ timedOut: false, exitCode: last.exitCode, output: last.logTail ?? "" }) !== null) return null;
    const log = (await queue.readLog(t.companyId, ticketId, last.id).catch(() => null))?.log ?? last.logTail ?? "";
    if (!failedToCompile(log)) return null;
    const answered = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, MERGE_LINE_KIND), gte(activity.at, last.endedAt), sql`(${activity.detail}->>'event' = 'attempt_failed' or (${activity.detail}->>'event' = 'hold_started' and ${activity.detail}->>'hold' not in ('train', 'turn', 'quick_check')))`))
      .limit(1);
    return answered.length ? null : last;
  };
  const runRound = async (ref: { prep: Prepared; baseTree?: string | null },o: { refresh: () => Promise<boolean>; ciRefresh?: () => Promise<boolean>; stale?: () => RestackWhy | null; poll?: () => Promise<void>; onRetarget?: (p: Prepared) => void; onStarted?: (commit: string) => void; train?: () => { place: number; ahead: number } | undefined; stop?: CiStop; leftReview?: () => Promise<boolean>; oom?: { avoid: string; placeAt: Date }; notMine?: () => boolean; skip?: number }): Promise<RoundEnd> => {
    let lastRefresh = Date.now();
    // BOS-4388: the for-of below reads queuedChecks' length at every step, so a command added here is run in this same round.
    // `skip`: the checks already passed on this very tree (a round that runs only the full check added after the GitHub wait).
    for (const [index, command] of queuedChecks.entries()) {
      if (index < (o.skip ?? 0)) continue;
      {
        let prep = ref.prep;
        // BOS-3247: while the project's main is red, the ticket marked as fixing the merge check is the one merge job the queue still
        // serves (check-queue serving(): a red main holds every other merge job). Without this mark the red the writer now sets
        // would hold the very fix for it. BOS-3569 rule D: a ticket whose branch changes one of main's red files is main's fix too.
        // BOS-3983: read the mark now, not from `t` (read when the landing started): a mark set after it joined lets claimFix seat
        // it alone, and a job queued without the mark would then be held by the red for good.
        // BOS-4223: a merge stopped while it was being prepared queues no check: cancelMerge found no job to stop then, and
        // nobody would wait for one queued now.
        if (await stopped()) return { status: "left_review" };
        const fixesMain = !!(await fixFirstReason(db, { ...t, fixesMergeCheck: await markedFix() }).catch(() => null));
        const uncompiled = o.oom ? null : await unansweredCompileFailure(prep.tree, command);
        const { job, reused } = uncompiled
          ? { job: uncompiled, reused: "failed" as const }
          : await queue.enqueue({ companyId: t.companyId, projectId: t.projectId, ticketId, kind: "merge", scope: "full", commit: prep.commit, tree: prep.tree, mergeBase: prep.targetSha || null, mergeBaseTree: ref.baseTree ?? null, command, priority: checkPrio, ...(fixesMain ? { fixesMain: true } : {}), ...(o.oom ? { avoidMachine: o.oom.avoid, placeAt: o.oom.placeAt } : {}) });
        // A recorded result ran before this attempt, so only its queued and ended rows are written, now.
        const recorded = reused === "passed" || reused === "failed";
        // BOS-1289: a merge that starts again after a restart has no waiter on the old process's job. It was adopted above when
        // the tree is the same; a job for another tree (main moved) is left over and would hold a slot beside this one.
        if (!reused && deps.cancelCheck) {
          const leftovers = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"]), ne(checkJobs.id, job.id)));
          for (const o of leftovers) await deps.cancelCheck(o.id, SUPERSEDED_TEXT).catch(() => undefined);
        }
        // The merge-line record (BOS-769) takes the job's own start and end times; the poll only notices them.
        const line = { check: named(command), way: "queue" as const, jobId: job.id };
        const seat = o.train?.();
        await lineEvent(db, t, { event: "check_queued", ...line, ...(reused ? { reused: true } : {}), ...(seat ? { train: seat } : {}) });
        let seenStart = 0;
        const started = async (j: typeof job) => {
          if (j.startedAt && j.startedAt.getTime() !== seenStart) {
            seenStart = j.startedAt.getTime();
            // BOS-4239: the merge train's last member pushes to GitHub once its stack's checks have begun (MergeTrain.ciPlan).
            o.onStarted?.(prep.commit);
            // BOS-1435: where it runs, so the merge-line record shows a check that ran on a check worker.
            const ranOn = j.workerId ? ((await db.select({ name: checkWorkers.name }).from(checkWorkers).where(eq(checkWorkers.id, j.workerId)))[0]?.name ?? "a check worker") : "company runner";
            await lineEvent(db, t, { event: "check_started", ...line, ranOn }, j.startedAt);
          }
        };
        if (!recorded) await started(job);
        let cur = job;
        while (cur.state === "queued" || cur.state === "running") {
          // BOS-1752: a copy that handed over (blue/green deploy) stops here. The server now in charge waits on this same job
          // (it adopts or reuses it), so this copy writes no line rows: before this, its second check_started and its early
          // check_ended (when the new leader's CI push superseded this copy's run) looked like a check nobody waited on.
          if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
          // GitHub CI failed meanwhile (BOS-1070): the job runs on (a pass is reused next time), but this attempt is over.
          // BOS-3747: unless CI's verdict takes the ticket out of the line (sent back, held): then ciVerdict stops the job.
          if (o.stop?.stopped) {
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "GitHub CI failed first; the job carries on for a pass to reuse, unless the ticket left the merge queue" });
            return { status: "stopped" };
          }
          await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
          // Handed over during the pause: stop before the left-review cancel, restack or retarget below act on the leader's job.
          if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
          // BOS-4336 (Dougal's round-1 point 2): a merge-train landing whose place a newer attempt holds, or that lost it, ends
          // its round now, not when the job ends 30-50 min later (retry_merge said "already being checked" all that time). The
          // job is left running: a newer attempt on the same tree reuses it. The caller's own-place check gives the reason. No
          // read here: notMine is the train's in-memory record, so this costs nothing while the landing holds its place.
          if (o.notMine?.()) {
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "the merge attempt no longer holds its place in the merge queue" });
            return { status: "left_review" };
          }
          const [row] = await db.select().from(checkJobs).where(eq(checkJobs.id, cur.id));
          if (!row) {
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "the check job disappeared from the queue" });
            return { status: "job_stuck", command, reason: "The check job disappeared from the queue.", output: "" };
          }
          cur = row;
          await started(cur);
          // The ticket left review (sent back, moved by hand) while its check waited or ran (BOS-1504 for the train, BOS-1757
          // and BOS-1769 for every path: a check for a ticket that can't merge must not hold a slot). The round ends; in the
          // train, trainMerge's `finally` then gives up the seat and the members behind restack. `leftReview` also counts a
          // ticket that went out and straight back (BOS-1769). The job is cancelled only while the ticket is still out of
          // review: one already back in review gets a new landing, which reuses this job on the same tree (enqueue's "live")
          // and keeps its place, so cancelling it here would fail that landing with "job stuck".
          if ((cur.state === "queued" || cur.state === "running") && (await (o.leftReview ?? leftReview)())) {
            // BOS-4110 / BOS-4223: a stopped attempt (cancel_merge) keeps the ticket in review, but no new landing reuses its job,
            // so it is cancelled too. This covers a stop that came while the landing was still preparing, before the job was queued.
            const wasStopped = await stopped();
            if (wasStopped) await deps.cancelCheck?.(cur.id, MERGE_CANCELLED_CHECK_TEXT).catch(() => undefined);
            else if (!(await inReview())) await deps.cancelCheck?.(cur.id, "The ticket left review, so its merge check was stopped.").catch(() => undefined);
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: wasStopped ? "the merge attempt was stopped" : "the ticket left review" });
            return { status: "left_review" };
          }
          // BOS-1833: a hold set after the attempt began (a merge-check fix hold, a card, a waits-on link) still applies to a
          // check that has not started. refuseIfHeld ran only at the attempt's start, so a check waiting for a slot, or queued
          // again after main moved, used to start under a hold (18 Nov: BOS-1774, BOS-1669, BOS-1670). A running check is left
          // alone: stopping it wastes work. Its hold is read again just before the push (heldBeforePush, BOS-3888): until then a
          // link added while a check ran was only read on a failure, so a passing check pushed past it.
          // BOS-3983: the train's own per-poll work (a red main's fix claims the train while its check waits or runs). Read before
          // the hold below, so a member the fix moves back while its check is queued has it cancelled with FIX_FIRST_TEXT (its
          // place kept), not as held (Dougal's round-2 note).
          await o.poll?.();
          const why = cur.state === "queued" || cur.state === "running" ? o.stale?.() : null;
          if (why !== "fix_first" && cur.state === "queued" && (await mergeHolds(db, ticketId, holdBypass)).length > 0) {
            await deps.cancelCheck?.(cur.id, "The merge is held, so its queued check was stopped.").catch(() => undefined);
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "the merge was held while the check waited" });
            await refuseIfHeld(ticketId, holdBypass);
          }
          // BOS-4657: one exception to "a running check is left alone": this ticket now yields to an urgent same-files ticket
          // (added mid-check only once the urgent one is ready to merge: overlapHold, takeTurnWhenReady). The check
          // can't land before the urgent merge moves main under it, so running it to the end, as on 23 Dec (65 minutes, then
          // held, and the two checks stacked behind it restarted), only holds the slot. It stops now and the ticket waits
          // in "Passed, held". A waits-on link a person added still waits for the push (heldBeforePush), as before.
          if (why !== "fix_first" && cur.state === "running" && (await yieldsToUrgentIn(db, ticketId))) {
            await deps.cancelCheck?.(cur.id, URGENT_YIELD_STOP_TEXT).catch(() => undefined);
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "stopped at once: an approved urgent ticket that changes the same files lands first" });
            await refuseIfHeld(ticketId, holdBypass);
          }
          // Merge train: the base this tree was built on no longer holds. Leave the job to the next round (it replaces it).
          if (why) {
            // BOS-3983: moved back to wait for a red main's fix. Its tree was built on the broken main and won't land, so the
            // slot goes to the fix now; the next seat prepares and queues a new check. FIX_FIRST_TEXT, like SUPERSEDED_TEXT,
            // lends the job's place and "Move to front" to the next merge job (mergePlace), across a restart too.
            if (why === "fix_first") await deps.cancelCheck?.(cur.id, FIX_FIRST_TEXT).catch(() => undefined);
            await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: `restacked: ${why}` });
            return { status: "restack", why };
          }
          // BOS-1344: still waiting for a slot. When main moved, the job takes the new merged tree before it starts, so the check
          // never begins on a tree that is already stale. A failed refresh (conflict, migration) is left to the normal round.
          // Only the round's first command: a later one would push a tree an earlier command never ran on (finish then says main_moved).
          const refreshDue = command === queuedChecks[0] && cur.state === "queued" && Date.now() - lastRefresh >= MERGE_RETARGET_MS;
          // BOS-1820: GitHub CI gates this merge. Ask whether the queued merge's pass could still be carried onto a fresh one;
          // only a refusal retargets the job (keeping its place) and ends the round, so the caller restarts GitHub on the new
          // commit. Carry ok or the same tree: nothing changes, the running GitHub run stands and finish carries.
          // BOS-2301: never while GitHub's failure on this copy is undecided (the gate's re-run of the failed tests, or GitHub's
          // one retry, still to answer): a real failure sends the ticket back once from this copy, instead of a fresh copy with
          // the same fault going red again (BOS-2196, 21 Nov). The refresh is asked again once the CI wait has ended.
          if (refreshDue && o.ciRefresh && !o.stop?.undecided && (await o.ciRefresh())) {
            lastRefresh = Date.now();
            const fresh = await prepare(undefined, { commit: prep.commit, tree: prep.tree }).catch(() => null);
            if (fresh?.status === "branch_moved") return fresh;
            if (fresh?.status === "prepared" && fresh.tree !== cur.tree && fresh.carry?.ok === false) {
              const moved = await queue.retarget(cur.id, { commit: fresh.commit, tree: fresh.tree, mergeBase: fresh.targetSha || null, mergeBaseTree: null });
              // null: a runner claimed the job meanwhile, so it runs on the old tree and finish decides, as before.
              if (moved) {
                ref.prep = fresh;
                ref.baseTree = null;
                await lineEvent(db, t, { event: "check_ended", ...line, passed: null, why: "main changed files a pass couldn't be carried across; the job takes the new merge, keeping its place" });
                return { status: "refreshed", prep: fresh };
              }
            }
          } else if (refreshDue && (await o.refresh())) {
            lastRefresh = Date.now();
            const fresh = await prepare().catch(() => null);
            // BOS-1413: a commit made while the check waited for a slot: the queued job is dropped and nothing is merged.
            if (fresh?.status === "branch_moved") return fresh;
            if (fresh?.status === "prepared" && fresh.tree !== cur.tree) {
              const moved = await queue.retarget(cur.id, { commit: fresh.commit, tree: fresh.tree, mergeBase: fresh.targetSha || null, mergeBaseTree: null });
              // null: a runner claimed the job meanwhile, so it runs on the old tree and "finish" decides.
              if (moved) {
                prep = fresh;
                ref.prep = fresh;
                ref.baseTree = null;
                o.onRetarget?.(fresh);
                cur = moved;
                await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: "Main moved while the merge check waited, so the check now runs on the current main. Nothing to do." });
              }
            }
          }
        }
        // BOS-1752: the job ended while this copy handed over (between two polls): the server in charge records and lands it.
        if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
        await lineEvent(db, t, { event: "check_ended", ...line, passed: cur.state === "passed" ? true : cur.state === "failed" ? checkVerdict({ ok: false, exitCode: cur.exitCode, timedOut: /timed out/i.test(cur.reason ?? ""), output: cur.logTail ?? "", ms: 0 }) : null, ...(cur.reason && cur.state !== "passed" ? { why: cur.reason.slice(0, 200) } : {}) }, recorded ? new Date() : (cur.endedAt ?? new Date()));
        if (cur.state === "passed") {
          await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: kindOf(command), passed: true, detail: null });
          // A merge card left by an earlier attempt no longer applies once the check has passed.
          await clearMergeCards(db, ticketId, { by: "system", note: "The merge check has now passed, so this retry card is no longer needed.", at: new Date().toISOString() });
        }
        if (cur.state === "cancelled" && (await (o.leftReview ?? leftReview)())) return { status: "left_review" };
        if (cur.state === "cancelled" && cur.reason === SUPERSEDED_TEXT) return { status: "job_superseded" };
        // BOS-4223: the CEO or the owner stopped this merge attempt and cancelMerge stopped its check with it: the attempt ends
        // as stopped (the same as the left-review end above), not as a stuck check with a merge card.
        if (cur.state === "cancelled" && cur.reason === MERGE_CANCELLED_CHECK_TEXT) return { status: "left_review" };
        if (cur.state === "stuck" || cur.state === "cancelled") return { status: "job_stuck", command, reason: cur.reason ?? `The check job was ${cur.state}.`, output: cur.logTail ?? "" };
        // BOS-2218: a test process lost to the kernel's out-of-memory kill is the machine's fault, not the code's. Once, the check
        // runs again keeping its place, off that machine while another is up (the queue falls back to it when none is), before
        // any card. A second loss goes to checkFailed, whose card names the machine.
        if (cur.state === "failed" && !o.oom && checkNeverFinished({ timedOut: false, exitCode: cur.exitCode, output: cur.logTail ?? "" }) === "out_of_memory") {
          const avoid = cur.workerId ?? MACHINE_RUNNER;
          const name = cur.workerId ? ((await db.select({ name: checkWorkers.name }).from(checkWorkers).where(eq(checkWorkers.id, cur.workerId)))[0]?.name ?? "a check worker") : "the company runner";
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `The merge check \`${named(command)}\` lost a test process to an out-of-memory kill on ${name}; running it again once on another machine (this machine again only if no other is online), keeping its place. Nothing to do.` });
          return runRound(ref, { ...o, oom: { avoid, placeAt: cur.queuedAt } });
        }
        if (cur.state === "failed") {
          const chars = await queue.logChars(cur.id).catch(() => null);
          return { status: "check_failed", command, result: { ok: false, exitCode: cur.exitCode, timedOut: /timed out/i.test(cur.reason ?? ""), output: cur.logTail ?? "", ms: cur.startedAt && cur.endedAt ? cur.endedAt.getTime() - cur.startedAt.getTime() : 0, ...(chars ? { keptLog: { jobId: cur.id, chars, ticketId } } : {}) }, checkSince: cur.queuedAt ?? cur.startedAt };
        }
        // BOS-4388: read after each passed check, so the project's full check is queued next when its setting changed meanwhile.
        await addFullCheckIfSwitched();
      }
    }
    return { status: "passed" };
  };
  /**
   * BOS-1805: main moved, so the next round builds a new merge and queues a new 30-50 min check. A merge-check fix that
   * merged (or was marked) after this attempt began holds every other merge until it is live (mergeWaits), but the hold
   * was only read when an attempt started or failed, so an attempt already in flight kept rebuilding and re-queuing
   * checks past it (18 Nov, after BOS-1762 merged). Read it again before each rebuild: held, the attempt ends as
   * "Passed, held" (ReviewHeldError), with nothing queued.
   */
  const heldBeforeRebuild = async (round: number) => {
    if (round === 0) return;
    const waiting = await holdForWaits(ticketId);
    if (waiting) throw waiting;
    const window = await holdForWindow(ticketId);
    if (window) throw window;
  };
  /**
   * The last read before the push, after the check (and GitHub CI) passed. Held, the attempt ends as "Passed, held" with the
   * approvals kept and nothing pushed.
   * BOS-3888, BOS-3925: re-reads every hold kind (mergeHolds via refuseIfHeld: open owner sign-off card, reviewer hold,
   * holding card, pending own check, waits-on link or merge-check fix, release window) so nothing added while a running
   * check finished can be pushed past. A running check is left alone (BOS-1833) because the hold stops the merge here.
   * The cost is accepted: the pass is wasted if main moves before the hold lifts, and the merge is checked again.
   * BOS-3211: a release window that opened while the check ran still stops a workflow-file change before it reaches main: the
   * push is the moment a Release's docs-check record would be spoiled. The window's close starts the attempt again.
   */
  const heldBeforePush = async () => {
    await refuseIfHeld(ticketId, { beforePush: true, ...holdBypass });
  };
  type ServerMergeEnd = MergeResult | Stuck | { status: "job_superseded" } | { status: "left_review" } | { status: "handed_over" };
  // Server mode: build the merge commit, queue a merge job for its tree, wait on the job's row (and GitHub CI beside it when
  // on, BOS-1070), then push exactly what was checked.
  const serverMerge = async (): Promise<ServerMergeEnd | Early> => {
    // BOS-1371: the first round of an adopted merge uses the live job's commit and tree; any trouble falls back to a normal prepare.
    // The train doesn't adopt: it re-prepares, and the same tree reuses the live job through enqueue. Nor does CI gating: an
    // adopted commit was never published, so CI would start from scratch on it anyway, and a normal prepare does that.
    let adopted = (await ciNow()) ? undefined : opts?.adopt;
    // BOS-1820: the merge a refreshed round moved its queued job to. The next round starts on it without preparing again and
    // isn't counted: nothing was checked or landed, so it is no rebuild and earns no landing turn.
    let refreshed: Prepared | undefined;
    let refreshes = 0;
    for (let round = 0; roundsLeft(round); round++) {
      if (!refreshed) {
        const w = await beforeRebuild(round);
        if (w) return w;
        if (!adopted) await refuseIfHeld(ticketId, holdBypass);
      }
      const prep: MergeResult = refreshed ?? (adopted ? { status: "prepared", commit: adopted.commit, tree: adopted.tree, targetSha: adopted.mergeBase ?? "" } : await prepare());
      refreshed = undefined;
      if (prep.status !== "prepared") return prep;
      const wasAdopted = !!adopted;
      const adoptedBaseTree = adopted?.mergeBaseTree ?? null;
      adopted = undefined;
      const ref = { prep, baseTree: wasAdopted ? adoptedBaseTree : null };
      // BOS-4239: GitHub gets this merge copy only once its check has started (alongsideCi), so a refresh while it waits for a
      // slot costs no push.
      const started = { started: false };
      let r = await alongsideCi(prep, async (stop) => {
        const end = await runRound(ref, { refresh: retargetOn, ...(refreshes < MAX_CI_REFRESHES ? { ciRefresh: ciRefreshOn } : {}), stop, leftReview, onStarted: () => (started.started = true) });
        return end.status === "passed" || end.status === "stopped" ? null : end;
      }, started);
      // BOS-4388: the quick check passed and the merge waited on GitHub; the project changed to "Before a release only" during
      // that wait (the GitHub wait ended as no longer needed). The full check runs on this same merge before it lands.
      if (!r && !(await leftReview()) && (await addFullCheckIfSwitched())) {
        const end = await runRound(ref, { refresh: retargetOn, leftReview, skip: queuedChecks.length - 1 });
        r = end.status === "passed" || end.status === "stopped" ? null : end;
      }
      if (r?.status === "refreshed") {
        refreshes++;
        const why = r.prep.carry?.ok === false ? r.prep.carry : { why: "main changed", files: undefined };
        await lineEvent(db, t, { event: "refreshed", why: why.why, ...(why.files?.length ? { files: why.files } : {}), refreshes });
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `Main changed ${why.files?.length ? why.files.slice(0, 3).join(", ") + (why.files.length > 3 ? ", …" : "") : "shared files"} while the merge check waited for a slot, so the merge was rebuilt on the current main before its check started (it keeps its place, and GitHub CI starts again on the new merge). Nothing to do.` });
        refreshed = r.prep;
        round--;
        continue;
      }
      if (r?.status === "restack") continue; // only the train restacks; kept for the type
      if (r) return r;
      // BOS-1769: the check (and CI) passed, but the ticket left review meanwhile: a pass that is over never pushes. A landing
      // started for its next pass reuses the passed job on the same tree.
      if (await leftReview()) return { status: "left_review" };
      await touch();
      phases.set(ticketId, "merging");
      // The runner may have lost the adopted commit (it restarted too): prepare again rather than fail. A runner that went away stays an error.
      const fin = await landPassed(ref.prep, wasAdopted ? () => finish(ref.prep, undefined, carryOn).catch((err: Error) => { if (err instanceof RunnerGone) throw err; return null; }) : undefined);
      if (fin && fin.status !== "main_moved") return fin;
    }
    return { status: "main_moved" };
  };
  // CI gating (BOS-1070) on a merge the check queue doesn't take (the project names no checks): the same split merge, with
  // the branch's own checks (none, today) beside the CI wait. They test the branch, not the merge, so a rebuilt merge (main
  // moved) doesn't run them again.
  const unqueuedCiMerge = async (): Promise<ServerMergeEnd | Early> => {
    for (let round = 0; roundsLeft(round); round++) {
      const w = await beforeRebuild(round);
      if (w) return w;
      await refuseIfHeld(ticketId, holdBypass);
      const prep = await prepare();
      if (prep.status !== "prepared") return prep;
      const r = await alongsideCi(prep, async (stop): Promise<Early | null> => {
        if (round > 0) return null;
        const own = await unqueuedChecks(stop);
        return own ? { status: "early", result: own } : null;
      });
      if (r) return r;
      // BOS-4388: this merge began with no check of its own; the project changed to "Before a release only" while it waited on
      // GitHub, so the full check runs on the merge copy before it lands (the queue takes it as it does any merge check).
      // A ticket that left review while it waited queues nothing (and writes no note). Once the full check was added it stays on
      // the list, so a rebuilt merge (main moved after the full check passed) runs it again on the new merge copy.
      if (await leftReview()) return { status: "left_review" };
      if ((await addFullCheckIfSwitched(true)) || fullCheckAdded) {
        const ref = { prep };
        const end = await runRound(ref, { refresh: async () => false, leftReview });
        if (end.status !== "passed" && end.status !== "stopped") {
          if (end.status === "refreshed" || end.status === "restack") throw new Error("A merge check round was refreshed or restacked for a merge that asked for neither.");
          return end;
        }
      }
      // BOS-3542: the CI wait also ends when the merge attempt is stopped (alongsideCi); a stopped wait is never a pass.
      if (await leftReview()) return { status: "left_review" };
      await touch();
      phases.set(ticketId, "merging");
      const fin = (await landPassed(prep))!;
      if (fin.status !== "main_moved") return fin;
    }
    return { status: "main_moved" };
  };
  // A merge with no checks of its own (the project names none): the runner merges and pushes in one call. BOS-1503 removed
  // the "check merged result" variant (the runner checking inside this call): with the server queue always on, a merge
  // that has checks goes through serverMerge or the train.
  function plainMerge() {
    return whileActive(() => whilePushing(() => recordMainPush(() => askMerge(
      (requestId) => ({ type: "workspace.merge", requestId, projectId: t.projectId, ticketId, target: defaultBranch, message: gateMergeMessage(t.title, ticketId) }),
      MERGE_WAIT_MS,
    ))));
  }
  /**
   * Merge train (BOS-1366, DR-059): seated in line order with up to one member still needing a check per check slot (BOS-4015:
   * a member whose check passed and only waits on GitHub CI or the member ahead frees its seat), prepared on main plus the
   * members ahead, checked, and landed only as the head, with finish's expectBase = the base it was prepared on. The runner
   * refuses any other push, so a wrong train costs checks, never main. Notes on the rules:
   * - a stacked prepare that isn't clean (a clash with a member ahead that may never land) is not sent back: the ticket
   *   re-joins as head only and gets the real answer on main alone, unless it already clashes with main alone (asked at
   *   once, BOS-1518), which sends it back without waiting;
   * - a failed check counts only once every member ahead has passed (attribution); a stale member restacks instead, uncharged;
   * - a failure of the gate's own check that stands runs once more on the same tree (a flaky test then costs one check, no
   *   restarts behind); killed, timed-out or unanswered checks keep today's handling. A GitHub CI failure is not run again
   *   here: its one retry is GitHub's re-run of the failed jobs on the same commit (publishAndWait), and a failure that
   *   stands after it sends the ticket back (ciVerdict; BOS-3747: a same-file ordering link no longer holds it instead);
   * - a member that leaves without landing (sent back, held, GitHub given up on) makes every member behind it stale: each
   *   restacks and its running check is dropped, uncharged. On 5 Dec urgent BOS-3654 left the head when GitHub CI was given
   *   up on, and the four seats behind restacked about 30 minutes into their checks (each shows on the merge line as a
   *   check_ended with no result followed by restacked);
   * - any exit that isn't a landing leaves the train (finally), so a seat is never held by a dead landing.
   */
  const trainMerge = async (): Promise<ServerMergeEnd | Early> => {
    // BOS-1435: seats grow with ready check workers; a worker that drops shrinks them, and admit never evicts a seated member.
    // BOS-1803: the background-lane age is re-read on every landing (the owner's save also sets it at once).
    const capacity = deps.checkCapacity ? await deps.checkCapacity(t.companyId) : await queue.slots();
    const { train, created } = trainFor(t.projectId, capacity, (await queue.laneAge()) * 60_000, await queue.trainUnprovenCap());
    // BOS-3940: free check slots with nothing queued to use them let more members be unproven (merge-train.ts, capHolds). Read
    // before each seat check, so tickets waiting for a seat don't sit behind the cap while the line has idle capacity. A read that
    // fails leaves the cap as it was (no spare).
    const refreshSpare = async () => {
      try {
        setTrainSpare(t.projectId, await queue.spareSlots(t.companyId, capacity));
      } catch {
        setTrainSpare(t.projectId, 0);
      }
    };
    if (created) {
      // BOS-1289: the first landing after a server start seeds the old order from the merge jobs still live, ordered the way
      // admit orders (tier, then place: BOS-1504), so a background-lane ticket isn't seated right behind the head.
      train.seedOrder(await queue.liveMergeOrder(t.projectId));
      // BOS-3192: and its stall clocks from the database, so a stall that spans a server update (a takeover rebuilds the train)
      // is still told at 45 minutes instead of starting its clock again. Any trouble: unseeded, as before.
      const busy = await queue.liveMergeSince(t.projectId).catch(() => null);
      const landed = await lastLandingAt(db, t.companyId, t.projectId).catch(() => null);
      train.seedClocks({ busySince: busy?.getTime() ?? null, lastLandingAt: landed?.getTime() ?? null });
    }
    const pl = await queue.place(ticketId);
    // BOS-4262: a ticket held on a shared gate fault keeps the place it had.
    const kept = await gateFaultPlace(db, ticketId);
    // BOS-1403 tiers: urgent/fix 0, ordinary 1, background lane 2; a ticket at the front of the line counts as 0.
    const at = { priority: pl.front ? 0 : checkPrio, place: (kept && (!pl.at || kept < pl.at) ? kept : (pl.at ?? new Date())).getTime() };
    const pause = () => new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
    const seatOf = () => {
      const p = train.place(ticketId);
      return p ? { place: p.place, ahead: p.ahead.length } : undefined;
    };
    // False once the cap is reached: the caller returns main_moved, `finally` gives up the seat (the members behind restack
    // without it and carry on) and land()'s back-off tries this ticket again later (Brains' build point 3).
    const restack = async (why: RestackWhy): Promise<boolean> => {
      // BOS-3983: moved back to wait for a red main's fix: nothing to restack here and nothing counted toward the cap (the move
      // wasn't this member's doing); the loop goes back to the seat wait, which drops the fix_first mark.
      if (why === "fix_first" || train.movedBack(ticketId) || !train.place(ticketId)) {
        await lineEvent(db, t, { event: "restacked", why, restacks: 0 });
        return true;
      }
      const ok = train.restack(ticketId);
      const restacks = train.list().find((m) => m.ticketId === ticketId)?.restacks ?? 0;
      await lineEvent(db, t, { event: "restacked", why: ok ? why : "cap", restacks });
      return ok;
    };
    // BOS-4336: this landing's own name in the train. The train was keyed by ticket only, so a stopped attempt's exit removed
    // the place of the retry that had joined meanwhile (16 Dec: BOS-4303 waited for ever, BOS-4258 failed "not in the merge
    // train"). Now each landing joins and leaves under its own id, and a newer attempt's join takes the place over.
    const attempt = randomUUID();
    const notMine = () => train.attemptOf(ticketId) !== attempt;
    // A copy that is no longer in charge (blue/green hand-over, BOS-1289) stops: the server in charge rebuilds its own train.
    // BOS-4336: so does a landing whose place a newer attempt of this ticket holds (it was stopped, or judged stale, and
    // retried). One whose place is simply gone ends with that reason (land() records it and raises the merge card) rather
    // than polling for ever for a seat or a head turn it can't have.
    const gone = async (): Promise<{ status: "left_review" } | { status: "handed_over" } | null> => {
      if (deps.isLeader && !deps.isLeader()) return { status: "handed_over" };
      if (await leftReview()) return { status: "left_review" };
      const held = train.attemptOf(ticketId);
      if (held === attempt) return null;
      if (held !== undefined) return { status: "left_review" };
      throw new Error(LOST_PLACE_TEXT);
    };
    /** BOS-4336: gone()'s answer when this landing no longer holds its place, else null; cheap (no read) while it does. */
    const ownPlace = async () => (notMine() ? gone() : null);
    type Gone = { status: "left_review" } | { status: "handed_over" };
    const isGone = (r: unknown): r is Gone => !!r && typeof r === "object" && "status" in r && (r.status === "left_review" || r.status === "handed_over");
    /**
     * BOS-3192: a call to the git host (prepare, finish, the GitHub CI publish) that fails on the network is tried once more
     * here, after BOS-1860's 30 s wait, keeping the seat. Before, the throw left the train (`finally`): the commit this member
     * had prepared went to `lost`, every seat behind it restacked and lost its GitHub run, and land()'s retry seated it again
     * behind them. Retrying the same call keeps the same commit, so nothing behind changes. The retry is the landing's one
     * (ctx.gitRetried, shared with land()): a second fault is thrown, and land() raises BOS-1860's card for it. A lost runner,
     * a copy no longer in charge, or a retry already used: thrown as before. `cancelled` (the CI side halted meanwhile) and a
     * ticket gone from review during the wait end it with no second call.
     */
    const gitOnce = async <R>(call: () => Promise<R>, cancelled?: () => boolean): Promise<R | Gone | "cancelled"> => {
      try {
        return await call();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A hold read just before the push (the train head's, BOS-4360) ends the attempt whatever its words say, as in land().
        if (err instanceof RunnerGone || err instanceof ReviewHeldError || isSignoffPending(err) || !isGitTransportFault(message) || gitRetried.has(ticketId) || (deps.isLeader && !deps.isLeader())) throw err;
        gitRetried.add(ticketId);
        const phase = phases.get(ticketId);
        await gitRetryWait(ctx, t, message);
        if (cancelled?.()) return "cancelled";
        const stop = await gone();
        if (stop) return stop;
        if (phase) phases.set(ticketId, phase);
        await setGitNote(ticketId, null, [GIT_RETRY_NOTE]).catch(() => undefined);
        return call();
      }
    };
    /** prepare() through gitOnce; a ticket gone during the wait comes back as its stop, which the caller returns. */
    const prepareOnce = async (base?: string): Promise<MergeResult | Gone> => {
      const r = await gitOnce(() => prepare(base));
      return r === "cancelled" ? { status: "left_review" } : r;
    };
    /**
     * BOS-2360: GitHub CI for one prepared member, beside its own check (the train's alongsideCi). Each member publishes its
     * own stacked commit to its own bossman-ci branch. A GitHub pass on a member behind it in an unbroken stack covers it:
     * its own wait stops (the run is cancelled, "is covered by ..."), and it may land once its own check passed and it is
     * the head. A failure goes through the gate's flake handling first (publishAndWait), then the train decides whose it is
     * (ciFailure): covered by a pass behind (a one-off, it lands), wait for those ahead, restack without one that left, or it
     * stands, and ciVerdict sends it back as on the one-at-a-time path. Every other outcome keeps ciVerdict's meaning.
     * `ownStop` is the member's own round's stop: set when CI ends the attempt, so the round ends at once.
     */
    type TrainCiEnd = { kind: "ok" } | { kind: "restack" } | { kind: "early"; early: Early } | { kind: "stopped" } | { kind: "error"; err: unknown };
    const trainCi = (prep: Prepared, ownStop: CiStop) => {
      const ciStop = createCiStop();
      const side: { end: TrainCiEnd | null } = { end: null };
      let finished = false;
      let coveredBy: { ticketId: string; commit: string } | null = null;
      const behind = () => {
        const c = train.ciCoveredBy(ticketId);
        return c && c.ticketId !== ticketId ? c : null;
      };
      const refOf = async (id: string) => {
        const [n] = await namedTickets([id]).catch(() => []);
        return n?.ref ?? (n ? `"${n.title}"` : "a ticket behind it");
      };
      // Stops this member's own wait as soon as a pass behind covers it, or when the project's GitHub CI setting moves away from "Every merge" (BOS-4325, BOS-4243, BOS-4370).
      const watch = (async () => {
        while (!finished && !ciStop.stopped) {
          // BOS-4336: this attempt no longer holds the place (a newer attempt does, or it is gone): its GitHub wait ends now,
          // so it pushes nothing more and never answers for the newer attempt's member (Dougal's round-1 point 1).
          if (notMine()) {
            ciStop.why ??= "the merge attempt no longer holds its place in the merge queue";
            ciStop.stopped = true;
            return;
          }
          const c = behind();
          if (c) {
            coveredBy = c;
            ciStop.why ??= `${COVERED_WHY} ${await refOf(c.ticketId)}'s GitHub run, which holds this change`;
            ciStop.stopped = true;
            return;
          }
          if (!(await ciWantedNow())) {
            ciStop.disabled = true;
            ciStop.stopped = true;
            return;
          }
          await pause();
        }
      })();
      const covered = async (c: { ticketId: string; commit: string }, failed: Extract<CiOutcome, { kind: "failed" }> | null): Promise<TrainCiEnd> => {
        train.ciState(ticketId, prep.commit, "accepted");
        await ciCovered(prep, { by: c.ticketId, byRef: await refOf(c.ticketId), byCommit: c.commit }, failed);
        return { kind: "ok" };
      };
      /**
       * BOS-4239: before pushing, ask the train (ciPlan) on every poll. While a member behind it runs on GitHub for it, this one
       * pushes nothing and writes no ci_wait_started: the watch above lands it on that member's pass (ci_covered). While it is the
       * last member and no check of its stack has started, it waits too. True: push now; false: the wait was stopped (covered,
       * restacked or the attempt ended).
       * The member's GitHub wait marker (ctx.ciWaits: Merges tab, mergeState, server_status, the update quiet check) is set only
       * once the member it rides on has pushed (its run is pending or passed): before that nothing is on GitHub for it, and its
       * own check's phase is the true one. Leaving the deferral (hold or push) puts its train state back to "none".
       */
      const planCi = async (): Promise<boolean> => {
        let shown: string | null = null;
        let since = 0;
        // BOS-4336: the marker this wait set, so it never deletes one a newer attempt of the ticket set meanwhile.
        let marker: { since: number; waiting: string[]; rides: string } | null = null;
        const hide = () => {
          if (shown !== null && marker && ctx.ciWaits.get(ticketId) === marker) ctx.ciWaits.delete(ticketId);
          shown = null;
          marker = null;
        };
        try {
          for (;;) {
            // A copy that handed over (blue/green) never pushes: the server now in charge has its own train and pushes for it.
            // BOS-4336: nor does an attempt whose place a newer one holds, or that lost it: ciPlan reads a ticket that isn't
            // seated as "push", and ciUndefer and ciState below would act on the newer attempt's member.
            if (ciStop.stopped || notMine() || (deps.isLeader && !deps.isLeader())) return false;
            const plan = train.ciPlan(ticketId);
            if (plan.kind !== "defer") {
              train.ciUndefer(ticketId);
              hide();
              if (plan.kind === "push") {
                if (!(await ciWantedNow())) {
                  ciStop.disabled = true;
                  ciStop.stopped = true;
                  return false;
                }
                return true;
              }
            } else {
              train.ciState(ticketId, prep.commit, "deferred");
              const pushed = train.ciOf(plan.to);
              if (pushed !== "pending" && pushed !== "passed") hide();
              else if (plan.to !== shown) {
                const first = since === 0;
                if (first) since = Date.now();
                shown = plan.to;
                const ref = await refOf(plan.to);
                if (ciStop.stopped || notMine()) return false;
                marker = { since, waiting: [], rides: ref };
                ctx.ciWaits.set(ticketId, marker);
                if (first) await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI for this merge rides on ${ref}'s run: ${ref} is stacked on this one in the merge queue, so its merge copy holds this change, and its pass lets this one land too. This merge pushes a copy of its own only if that run fails or ${ref} leaves the merge queue. Nothing to do.` }).catch(() => undefined);
              }
            }
            await pause();
          }
        } finally {
          hide();
        }
      };
      const done = (async (): Promise<TrainCiEnd> => {
        let o: CiOutcome;
        try {
          // BOS-4336: read again after planCi's last await (ciWantedNow), so a place lost or taken over there pushes nothing.
          if (!(await planCi()) || notMine()) o = { kind: "stopped" };
          else {
            train.ciState(ticketId, prep.commit, "pending");
            // BOS-4239: a deferral that ended after this member's own check passed (the member behind failed on GitHub or
            // left): GitHub's time after the gate's pass counts from this push, not from that pass.
            if (ciStop.ownPassedAt !== undefined) ciStop.ownPassedAt = Date.now();
            // BOS-3192: a network fault on the publish push is retried in place (same commit), so the seat and the seats behind keep theirs.
            const r = await gitOnce(() => publishAndWait(prep, ciStop), () => ciStop.stopped);
            o = r === "cancelled" || isGone(r) ? { kind: "stopped" } : r;
          }
        } finally {
          finished = true;
        }
        // BOS-4336: an attempt that no longer holds its place has no say: no train state, no GitHub verdict, no send-back. The
        // attempt now holding it (if any) runs its own GitHub wait.
        if (notMine()) return { kind: "stopped" };
        const covering = ciStop.why?.startsWith(COVERED_WHY) ? (behind() ?? coveredBy) : null;
        if (covering) return covered(covering, null);
        // BOS-4325: the project's GitHub CI setting was changed away from "Every merge" while waiting: mark accepted so unproven counts and
        // any member behind in ciFailure unblock, and let this member land on Boss Man's own check.
        if (ciStop.disabled) {
          train.ciState(ticketId, prep.commit, "accepted");
          return { kind: "ok" };
        }
        // Halted (the member restacked, or its own side ended the attempt): this answer is for a commit that won't land, so
        // it is dropped, as alongsideCi drops CI's answer once the gate's own side has ended the attempt.
        if (o.kind === "stopped" || ciStop.stopped) return { kind: "stopped" };
        if (o.kind === "failed") {
          train.ciState(ticketId, prep.commit, "failed");
          // BOS-3115: publishAndWait cleared this seat's GitHub wait when its own run ended, but it is still waiting on GitHub
          // CI: the runs of the members ahead decide its fate. Say so, not "building the merge copy or pushing".
          const v = await waitOutFailedSeat(ctx.ciWaits, train, ticketId, ciStop, pause, async () => !(await ciWantedNow()), notMine);
          if (notMine()) return { kind: "stopped" };
          if (ciStop.disabled) {
            train.ciState(ticketId, prep.commit, "accepted");
            return { kind: "ok" };
          }
          if (v === "stopped") return { kind: "stopped" };
          if (v === "covered") return covered(train.ciCoveredBy(ticketId)!, o);
          if (v === "restack") return { kind: "restack" };
          if (ciStop.stopped) return { kind: "stopped" };
        }
        // Before ciVerdict, so the members ahead see the pass (or a no-pass landing) at once.
        if (o.kind === "passed") train.ciState(ticketId, prep.commit, "passed");
        else if (o.kind === "known_red" || o.kind === "none" || o.kind === "no_workflows") train.ciState(ticketId, prep.commit, "accepted");
        if (notMine()) return { kind: "stopped" };
        const v = await ciVerdict(o, prep);
        if (!v) return { kind: "ok" };
        ownStop.why ??= "GitHub CI ended the merge attempt";
        ownStop.stopped = true;
        return { kind: "early", early: { status: "early", result: v } };
      })().then(
        (e) => (side.end = e),
        (err: unknown) => {
          ownStop.why ??= "the GitHub CI wait failed";
          ownStop.stopped = true;
          return (side.end = { kind: "error", err });
        },
      );
      return {
        /** BOS-3542: this member's own check passed: GitHub's wait for it has CI_AFTER_GATE_PASS_MS from now (publishAndWait reads it). */
        ownPassed: () => {
          ciStop.ownPassedAt ??= Date.now();
        },
        /** null while undecided; "restack": the member must prepare again; an Early ends the attempt; "ok": it may land. */
        end: (): "ok" | "restack" | Early | null => {
          const e = side.end;
          if (!e || e.kind === "stopped") return null;
          if (e.kind === "error") throw e.err;
          return e.kind === "early" ? e.early : e.kind;
        },
        /** Stop waiting (the member restacks or its attempt ends), and wait for the wait to end, so its branch delete can't follow a new push. */
        halt: async (why: string) => {
          // Also after GitHub answered: a failed member may still be waiting on the members ahead.
          if (!finished) ciStop.why ??= why;
          ciStop.stopped = true;
          await done;
          await watch;
        },
      };
    };
    /**
     * BOS-3983: take the train alone as the head (merge-train.ts fixFirst); the members it displaces wait, keeping their places.
     * A fix already at the head keeps the members behind it (they are built on its commit, so on the fix, not on the broken
     * main), but nobody new is seated until it lands.
     */
    let claimReadAt = 0;
    const claimFix = async () => {
      if (train.fixHolding() !== null) return;
      // Read at most every CLAIM_READ_MS: every seated member polls here through its whole check.
      if (Date.now() - claimReadAt < CLAIM_READ_MS) return;
      claimReadAt = Date.now();
      if (!(await fixesRedMain().catch(() => false))) return;
      const head = train.isHead(ticketId);
      const displaced = head ? [] : train.seatedIds().filter((id) => id !== ticketId);
      if (!train.fixFirst(ticketId)) return;
      if (head) {
        // Its merge check may still be queued from before the red or the mark, without fixesMain: the red main would hold it back
        // for good while nothing else is seated (Dougal's round-2 point 1). Lift it, so it is the one merge job the queue serves.
        // Not when it was further back: that job is on a stacked tree it drops now, and the one it queues on main carries the mark.
        await db.update(checkJobs).set({ fixesMain: true }).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "queued")));
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: "Main is broken and this ticket fixes it. It is already first in the merge queue, so nothing new joins the queue until it lands. Nothing to do." }).catch(() => undefined);
        return;
      }
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `Main is broken and this ticket fixes it, so it lands first, alone on main${displaced.length ? `; ${displaced.length} merge${displaced.length > 1 ? "s" : ""} already in the merge queue go back to wait, keeping their places, and their checks and GitHub runs are stopped` : ""}. Nothing to do.` }).catch(() => undefined);
    };
    let headOnly = false;
    let clash: TrainClash | null = null;
    // BOS-1515 (B2): while it waits, a read-only merge on main after main moves. A clash there is certain (the gate's own
    // tryMerge, renumbering included), so it goes back now, not when it gets a seat. Null (can't tell) never sends it back.
    let triedGen = -1;
    let triedAt = 0;
    const trialClash = async (): ReturnType<typeof clashOnMain> => {
      const gen = mainGen(t.projectId);
      const nowMs = Date.now();
      const due = (gen !== triedGen && nowMs - triedAt >= TRAIN_TRIAL_MIN_MS) || nowMs - triedAt >= TRAIN_TRIAL_FALLBACK_MS;
      if (!due) return null;
      triedGen = gen;
      triedAt = nowMs;
      return clashOnMain(t, defaultBranch);
    };
    let joined = false;
    try {
      /**
       * BOS-4217: why this ticket waits for a place, worked out from live state when the hold starts, so the next reading can
       * tell a full queue from an update hold or a restart. Holds that stop new merges are read first; then the train's own
       * answer (every place taken, or the unproven cap keeping it out of a free one). Read only here, so a failed lookup can't
       * stop the landing.
       */
      const seatWaitReason = async (): Promise<{ why: SeatWaitWhy; whyText?: string }> => {
        const updateHold = await currentUpdateHold(db);
        const trainOn = await queue.train();
        const view = trainView(t.projectId);
        const w = view?.waitingWhy(ticketId) ?? null;
        const a = liveSeatWaitReason({ updateHold, trainOn, waitingWhy: w });
        return { why: a.why, ...(a.detail !== null ? { whyText: a.detail } : {}) };
      };
      seat: for (;;) {
        // BOS-4336: only the first join may take over a place another attempt holds; back here later, a newer attempt's place is not taken back.
        // (Its own place given up just before, to land alone, it simply joins again.)
        const holder = train.attemptOf(ticketId);
        if (joined && holder !== undefined && holder !== attempt) {
          const stop = await gone();
          if (stop) return stop;
        }
        joined = true;
        // BOS-3983: back at the seat wait, this landing holds no check or GitHub run on the broken main any more (the round
        // cancelled the one, `finally` halted the other), so the fix_first mark is dropped and its next seat prepares as usual.
        train.movedBackSeen(ticketId);
        train.join(ticketId, { ...at, headOnly, clash, attempt });
        let holdWhy: { why: SeatWaitWhy; whyText?: string } | null = null;
        await refreshSpare();
        await claimFix();
        while (!train.seated(ticketId)) {
          const seatWhy = await seatWaitReason();
          if (!holdWhy || holdWhy.why !== seatWhy.why || holdWhy.whyText !== seatWhy.whyText) {
            holdWhy = seatWhy;
            await lineEvent(db, t, { event: "hold_started", hold: "train", ...seatWhy, note: headOnly ? "waiting to land on main alone, after the merges ahead in the merge queue" : "waiting for a place in the merge queue" });
          }
          await pause();
          await refreshSpare();
          {
            const stop = await gone();
            if (stop) return stop;
          }
          // BOS-4262: if a project-wide gate fault opened while this ticket waited for a merge slot, exit and enter "Passed, held" immediately.
          const openFault = await standingProjectGateFault(db, t.companyId, t.projectId);
          if (openFault && openFault.id !== opts?.gateFaultProbe) await refuseIfHeld(ticketId, holdBypass);
          // BOS-1516: Priority 1 set (or Move to front) after this ticket joined: the tier was fixed at join, so read it again.
          // A copy that missed the owner's switch (another server copy, a restart) still picks it up here.
          {
            const [mark] = await db.select({ urgent: tickets.urgent }).from(tickets).where(eq(tickets.id, ticketId));
            if (mark?.urgent) train.retier(ticketId, 0);
          }
          await claimFix();
          const onMain = await trialClash();
          if (onMain) {
            await lineEvent(db, t, { event: "train_clash", on: "main", with: clash ? await namedTickets(clash.with) : [], files: onMain.files.slice(0, TRAIN_CLASH_FILES), fileCount: onMain.files.length, action: "sent_back" });
            train.leave(ticketId, attempt);
            return { status: "conflicts", ...onMain };
          }
          // The owner turned the train off meanwhile: land the way it did before.
          if (!(await queue.train())) {
            train.leave(ticketId, attempt);
            return withTurn(serverMerge());
          }
        }
        // A stacked prepare that came back main_moved: its base isn't on main any more. Wait for a new base rather than spin.
        let badBase: string | null = null;
        let again = false;
        // BOS-2360: see the CI side's `finally` below.
        let lateCi: Early | null = null;
        for (;;) {
          if (lateCi) return lateCi;
          {
            const stop = await ownPlace();
            if (stop) return stop;
          }
          // BOS-3983: moved back to wait (keeping its place) while a red main's fix lands first: wait for a seat again.
          if (train.movedBack(ticketId) || !train.place(ticketId)) continue seat;
          // BOS-1604: the owner turned the train off. A member about to prepare again holds no checked tree, so it leaves
          // and lands the way it did before, like one still waiting for a seat. Before this, a seated member kept restacking
          // until the cap (with the back-off, up to ~20 min). A member with a passed check never gets here, so it keeps its base.
          if (again && !(await queue.train())) {
            train.leave(ticketId, attempt);
            return withTurn(serverMerge());
          }
          again = true;
          // BOS-1604: a member restacking again and again before any check could run backs off instead of re-preparing
          // every poll (the train's thrash fact raises one alarm meanwhile). It still leaves at once if it leaves review.
          for (const until = Date.now() + train.backoffMs(ticketId); Date.now() < until; ) {
            await pause();
            const stop = await gone();
            if (stop) return stop;
          }
          if (train.movedBack(ticketId) || !train.place(ticketId)) continue seat;
          let b = train.baseFor(ticketId);
          while (b.wait || (badBase !== null && b.base === badBase)) {
            await pause();
            {
            const stop = await gone();
            if (stop) return stop;
          }
            if (train.movedBack(ticketId) || !train.place(ticketId)) continue seat;
            b = train.baseFor(ticketId);
          }
          await refuseIfHeld(ticketId, holdBypass);
          const baseTree = b.base ? train.treeOf(b.base) : null;
          const prep = await prepareOnce(b.base ?? undefined);
          if (isGone(prep)) return prep;
          // BOS-4336: a newer attempt took the place while this prepare ran: what came back is not written into its seat.
          {
            const stop = await ownPlace();
            if (stop) return stop;
          }
          // Moved back to wait while it prepared: that copy is dropped (nothing was published for it).
          if (train.movedBack(ticketId) || !train.place(ticketId)) continue seat;
          if (prep.status === "main_moved" && b.base) {
            badBase = b.base;
            continue;
          }
          badBase = null;
          if (prep.status !== "prepared") {
            if (b.base && prep.status !== "uncommitted") {
              // Not clean on the tickets ahead: maybe theirs, not this ticket's. BOS-1518: ask main alone now (a merge-tree,
              // no check job, the same call the head makes). A clash with main itself is the real answer, so it goes back at
              // once instead of holding the line until the train drains; only a clash with the tickets ahead waits as head
              // only. main_moved isn't an answer, so that case waits too (fails safe).
              const alone = await prepareOnce();
              if (isGone(alone)) return alone;
              if (alone.status !== "prepared" && alone.status !== "main_moved") return alone;
              // That was a try on main just now: the waiting trial starts from here.
              if (alone.status === "prepared") {
                [triedGen, triedAt] = [mainGen(t.projectId), Date.now()];
                train.onMain(alone.targetSha);
              }
              // BOS-1515 (B1): say so on the merge line, naming the members ahead (the stacked base holds all of them) and
              // the files. Not a passive event, so it closes the seat hold and the land-alone wait below is a hold of its own.
              const ahead = train.place(ticketId)?.ahead ?? [];
              const files = "files" in prep && Array.isArray(prep.files) ? (prep.files as string[]) : [];
              clash = { with: ahead, files: files.slice(0, TRAIN_CLASH_FILES), at: Date.now() };
              await lineEvent(db, t, { event: "train_clash", on: "ahead", with: await namedTickets(ahead), files: clash.files, fileCount: files.length, action: "land_alone" });
              train.leave(ticketId, attempt);
              headOnly = true;
              continue seat;
            }
            return prep;
          }
          // onMain: prepared on main, so targetSha is main's tip and can never be a lost commit (BOS-1604).
          train.prepared(ticketId, { base: prep.targetSha, commit: prep.commit, tree: prep.tree, onMain: !b.base });
          const ref = { prep, baseTree: b.base && prep.targetSha === b.base ? baseTree : null };
          // BOS-2360: with CI gating, GitHub runs on this member's commit beside its own check; `halt` in `finally` stops
          // the wait whenever this member restacks or its attempt ends without landing.
          // BOS-4325: re-read the project's GitHub CI setting live on every merge slot and restack so changing it never pushes a new CI branch.
          const ownStop: CiStop = { stopped: false };
          const activeCi = await ciNow();
          const side = activeCi ? trainCi(prep, ownStop) : null;
          let haltWhy = "the merge queue prepared it again on a new base";
          /**
           * The member's own side ends the attempt: GitHub's wait stops first (as alongsideCi's `stop`). If GitHub's verdict
           * was decided meanwhile (it may already have sent the ticket back), that is the answer, so nobody is sent back twice.
           */
          const settle = async <R extends object>(r: R): Promise<R | Early> => {
            if (!side) return r;
            await side.halt(stopWhy(r));
            const ce = side.end();
            return ce && ce !== "ok" && ce !== "restack" ? ce : r;
          };
          /**
           * gone(), but GitHub's verdict first: its send-back moves the ticket out of review, which mustn't read as "left review".
           * A stop waits for the CI side to end (settle), so a send-back under way is seen.
           */
          const goneOrCi = async (): Promise<ServerMergeEnd | Early | null> => {
            const ce = side?.end();
            if (ce && ce !== "ok" && ce !== "restack") return ce;
            const stop = await gone();
            return stop ? settle(stop) : null;
          };
          try {
          const round = (skip?: number) =>
            runRound(ref, {
              ...(skip ? { skip } : {}),
              // Only the head refreshes on a moved main (BOS-1344): the others are built on the member ahead, not on main.
              // With CI gating retargetOn is off: GitHub runs on this commit.
              refresh: async () => !notMine() && train.isHead(ticketId) && (!side || side.end() === "ok") && (await retargetOn()),
              stale: () => (notMine() ? null : train.stale(ticketId)),
              // BOS-3983: a fix already seated (the head, or behind members built on the broken main) claims the train when
              // main turns red while its check waits or runs, so nobody new is seated meanwhile.
              // BOS-4336: these callbacks act on the train by ticket, so a landing whose place a newer attempt holds makes none
              // of them: it would claim, retarget or mark the newer attempt's member.
              poll: async () => {
                if (!notMine()) await claimFix();
              },
              // Only the head retargets, and its refresh prepares on main.
              onRetarget: (f) => {
                if (!notMine()) train.retargeted(ticketId, { base: f.targetSha, commit: f.commit, tree: f.tree, onMain: true });
              },
              onStarted: (c) => {
                if (!notMine()) train.checkStarted(ticketId, c);
              },
              notMine,
              train: seatOf,
              leftReview,
              ...(side ? { stop: ownStop } : {}),
            });
          let r = await round();
          // BOS-4336: a round's result counts only for the attempt that still holds the place (a newer one's member isn't marked).
          {
            const stop = notMine() ? await goneOrCi() : null;
            if (stop) return stop;
          }
          if (r.status === "check_failed") {
            // Killed, timed out or unanswered keep today's handling; anything else may be a real test failure.
            const infra = r.result.timedOut || (r.result as { noAnswer?: boolean }).noAnswer || checkNeverFinished(r.result) !== null;
            train.failed(ticketId);
            let verdict = train.failure(ticketId);
            while (verdict === "wait") {
              await pause();
              // BOS-2360: GitHub's own failure, decided meanwhile, is the answer (as alongsideCi's CI-first case).
              {
                const stop = await goneOrCi();
                if (stop) return stop;
              }
              await claimFix();
              verdict = side?.end() === "restack" ? "restack" : train.failure(ticketId);
            }
            if (verdict === "restack") {
              // A member ahead failed or changed: this failure may be theirs. Again without them, nothing charged.
              if (!(await restack(train.stale(ticketId) ?? "ahead_changed"))) return { status: "main_moved" };
              continue;
            }
            // The failure stands: every member ahead has passed (or this member is the head), so the failure is its own.
            // BOS-4520: when no commit main gained since this check was queued (its tree was built no later than then) touched
            // a failing test, a re-run on the newer main
            // cannot fix it. Send it back at once without the one automatic flaky re-run (DR-059 answer 3b, amended on purpose
            // for an untouched test), so the tickets stacked behind restack and check again straight away. A touched test, a
            // stale member, an unknown reading (no "main-log", a failed read, more than 20 new main commits, no failed test file
            // named) or an infra failure keeps today's handling; main's red rule (BOS-3983) still holds it in checkFailed.
            {
              const stop = notMine() ? await goneOrCi() : null;
              if (stop) return stop;
            }
            if (infra) return settle(r);
            if (!train.stale(ticketId)) {
              const kept = r.result.keptLog;
              const whole = kept ? ((await queue.readLog(t.companyId, ticketId, kept.jobId).catch(() => null))?.log ?? null) : null;
              const tests = failingTestFiles(whole ?? r.result.output, kept?.jobId);
              let mainFiles: string[] | null = null;
              if (tests.length) {
                const since = r.checkSince ?? null;
                mainFiles = since ? await mainGainedFilesSince(deps.runners, runner.id, t.projectId, defaultBranch, since) : null;
              }
              // BOS-4336: the reads above awaited (the log read and a main-log call, up to 15 s behind the runner's repo lock):
              // a cancel, hand-over, newer attempt or fix-first move meanwhile decides this attempt, before any send-back.
              {
                const stop = await goneOrCi();
                if (stop) return stop;
              }
              const staleNow = train.stale(ticketId);
              if (staleNow) {
                if (!(await restack(staleNow))) return { status: "main_moved" };
                continue;
              }
              if (mainFiles !== null && tests.length && !mainTouchesTests(mainFiles, tests)) return settle(r);
              // BOS-4792: the same code fails to compile the same way, so there is no second try unless main now makes a
              // different merge (only the head is built on main); that one is prepared and checked afresh.
              if (failedToCompile(whole ?? r.result.output)) {
                const fresh = train.isHead(ticketId) && (await retargetOn()) ? await prepare().catch(() => null) : null;
                const stop = await goneOrCi();
                if (stop) return stop;
                if (fresh?.status !== "prepared" || fresh.tree === ref.prep.tree) return settle(r);
                if (!(await restack("main_moved"))) return { status: "main_moved" };
                continue;
              }
            }
            // BOS-4356: the in-memory train.rerun flag is lost on a server restart. Read the failed merge jobs already recorded
            // for this tree and command (non-infra): this failure makes two, so that tree already had its one automatic re-run
            // (or was checked twice across a restart) and is never run again automatically.
            const failedRows = await db
              .select({ exitCode: checkJobs.exitCode, reason: checkJobs.reason, logTail: checkJobs.logTail })
              .from(checkJobs)
              .where(and(eq(checkJobs.projectId, t.projectId), eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), eq(checkJobs.tree, ref.prep.tree), eq(checkJobs.command, r.command), eq(checkJobs.state, "failed")));
            const alreadyRunTwice = failedRows.filter((j) => !/timed out/i.test(j.reason ?? "") && checkNeverFinished({ timedOut: false, exitCode: j.exitCode, output: j.logTail ?? "" }) === null).length >= 2;
            if (alreadyRunTwice || !train.rerun(ticketId)) return settle(r);
            const failedCheck = named(r.command);
            const failedJob = r.result.keptLog?.jobId;
            r = await round();
            await lineEvent(db, t, { event: "rerun", check: failedCheck, passed: r.status === "passed" ? true : r.status === "check_failed" ? false : null, ...(failedJob ? { failedJobId: failedJob } : {}) });
            if (r.status === "passed") a.flakyCheck = failedCheck;
            if (r.status === "passed") await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `The merge check \`${failedCheck}\` failed, then passed when run again on the same tree: a flaky failure. It is counted in the merge queue record. Nothing to do.` });
          }
          if (r.status === "restack") {
            if (!(await restack(r.why))) return { status: "main_moved" };
            continue;
          }
          // BOS-2360: GitHub CI ended the attempt (its failure stands, a card, a timeout): its verdict is the answer.
          if (r.status === "stopped") {
            await side?.halt("GitHub CI ended the merge attempt");
            const ce = side?.end();
            if (ce === "restack") {
              if (!(await restack(train.stale(ticketId) ?? "ahead_changed"))) return { status: "main_moved" };
              continue;
            }
            if (ce && ce !== "ok") return ce;
            // Only CI stops a train round; never read "stopped" as a pass.
            throw new Error("A merge queue check round was stopped, but GitHub CI gave no verdict.");
          }
          // The train passes no ciRefresh (BOS-1820): its members' bases are the train's, not main.
          if (r.status === "refreshed") throw new Error("A merge queue check round was refreshed for a CI wait that the merge queue doesn't run.");
          if (r.status !== "passed") return settle(r);
          {
            const stop = notMine() ? await goneOrCi() : null;
            if (stop) return stop;
          }
          train.passed(ticketId);
          side?.ownPassed();
          // Land only as the head, on exactly the base this tree was prepared on, and (BOS-2360) once GitHub CI lets it: its
          // own run passed, or a pass behind it covers it.
          let why = train.stale(ticketId);
          for (;;) {
            // BOS-4336: never wait for a head turn (or take one) on a place this attempt no longer holds: BOS-4303 polled
            // here for 34 minutes after its place was removed, and retry_merge said "already being checked" meanwhile.
            {
              const stop = notMine() ? await goneOrCi() : null;
              if (stop) return stop;
            }
            const ce = side?.end();
            if (ce === "restack") why ??= train.stale(ticketId) ?? "ahead_changed";
            else if (ce && ce !== "ok") return ce;
            if (why || (train.isHead(ticketId) && (!side || ce === "ok"))) {
              // BOS-4388: the quick check passed and this member waited on GitHub CI or on its head turn; the project changed to
              // "Before a release only" meanwhile (the GitHub wait ended as no longer needed). As head, on exactly the tree the
              // quick check passed, the full check runs now, before the push; a failure stands as the head's own.
              if (!why && (await addFullCheckIfSwitched())) {
                const more = await round(queuedChecks.length - 1);
                if (more.status === "stopped" || more.status === "refreshed") throw new Error("A merge queue full check round was stopped or refreshed, which the merge queue doesn't run it for.");
                if (more.status === "restack") why = more.why;
                else if (more.status !== "passed") {
                  if (more.status === "check_failed") train.failed(ticketId);
                  return settle(more);
                } else {
                  const stop = notMine() ? await goneOrCi() : null;
                  if (stop) return stop;
                  why = train.stale(ticketId);
                }
              }
              break;
            }
            await pause();
            {
              const stop = await goneOrCi();
              if (stop) return stop;
            }
            // BOS-3983: a fix for a red main waiting behind members built on the broken main takes the head now; its base (a
            // displaced member's commit) is then lost, so it restacks onto main alone.
            await claimFix();
            why = train.stale(ticketId);
          }
          if (why) {
            if (!(await restack(why))) return { status: "main_moved" };
            continue;
          }
          haltWhy = "the merge attempt ended";
          // One try of the push, with everything that can stop it read just before it. Both retries below run the whole of it, so
          // a hold, a sign-off card or a red main that came during their wait (up to RUNNER_BACK_MS, or 30 s) stops the push too.
          let asked = false;
          const push = async () => {
            // A second try: the first may have reached main with only its answer lost. Asked before anything else, because it is
            // a fact by now: preparing again would find nothing left to merge and send the ticket back as if it had no work.
            // A runner that can't say counts as gone, so nothing is guessed: land() retries and records a landed head (BOS-1647).
            if (asked) {
              const now = await this.diff(ticketId).catch((err: Error) => {
                throw new RunnerGone(`The runner couldn't say whether the merge had reached ${defaultBranch} (${err.message}).`);
              });
              if (now.mergedInto?.commit === ref.prep.commit) return { fin: await whilePushing(async () => ({ status: "merged" as const, commit: ref.prep.commit, checked: { sha: ref.prep.commit, tree: ref.prep.tree, ms: 0 }, ...(ref.prep.renamed ? { renamed: ref.prep.renamed } : {}) })) };
            }
            await heldBeforePush();
            // BOS-4336: heldBeforePush reads the database, so the place is read again after it: a newer attempt that took it
            // over meanwhile pushes its own commit; this one pushes nothing.
            const stop = notMine() ? await goneOrCi() : null;
            if (stop) return { stop };
            // BOS-3983: main's fix may have taken the head meanwhile (or a member ahead changed): built on it again, not pushed.
            const stale = train.stale(ticketId);
            if (stale) return { stale };
            await touch();
            asked = true;
            return { fin: await finish(ref.prep, ref.prep.targetSha) };
          };
          // BOS-3192: a network fault on the push is retried in place: same commit, same expectBase.
          // BOS-4360: a runner lost during the push is waited for and the same push tried again, keeping the seat.
          const pushed = await runnerBackOnce(gone, () => gitOnce(push));
          if (pushed === "cancelled") return settle({ status: "left_review" as const });
          if (isGone(pushed)) return settle(pushed);
          if ("stop" in pushed) return pushed.stop!;
          if ("stale" in pushed) {
            haltWhy = "the merge queue prepared it again on a new base";
            if (!(await restack(pushed.stale!))) return { status: "main_moved" };
            continue;
          }
          const fin = pushed.fin!;
          if (fin.status === "merged") {
            train.landed(ticketId);
            return fin;
          }
          if (fin.status === "main_moved") {
            // Something landed outside the train (a hand merge, a ticket on the old path): prepare again on main.
            haltWhy = "the merge queue prepared it again on a new base";
            if (!(await restack("main_moved"))) return fin;
            continue;
          }
          return fin;
          } finally {
            await side?.halt(haltWhy);
            // GitHub's verdict landed while this member restacked (a send-back already under way): it ends the attempt.
            try {
              const ce = side?.end();
              if (ce && ce !== "ok" && ce !== "restack") lateCi = ce;
            } catch {
              // An error from the CI wait after a restack: the new round's own wait reports its own.
            }
          }
        }
      }
    } finally {
      train.leave(ticketId, attempt);
    }
  };
  // Train mode (BOS-1366): the owner's switch, a runner that honours base/expectBase, and a green main. A red main keeps
  // today's path, so the fix for main never waits behind a train whose jobs the red main holds back.
  // BOS-2360: also with CI gating on (BOS-1070). Before, both switches on meant the one-at-a-time path, where every landing
  // waited for a GitHub run of its own and busy shared files made each one earn the landing turn; now each member's stacked
  // commit runs on GitHub and a pass further back covers the members ahead (trainCi).
  const trainMode =
    serverChecks &&
    queuedChecks.length > 0 &&
    // Only the server in charge builds a train (BOS-1289); a standby's landing keeps today's path.
    (!deps.isLeader || deps.isLeader()) &&
    (await queue.train()) &&
    deps.runners.can(runner.id, "merge-base") &&
    // BOS-3983: the fix itself does take the train while main is red: it is seated as the head on main alone, and the members
    // seated before the red (built on the broken main) go back to wait. On the old path it raced their landings instead.
    (t.fixesMergeCheck || (await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, t.projectId)))[0]?.s !== "red");
  const m1: MergeResult | PushResult | ServerMergeEnd | Early = serverChecks
    ? await whileActive(trainMode ? trainMerge : () => withTurn(serverMerge()))
    : pr
    ? await whileActive(() => recordMainPush(() => askMerge<PushResult>((requestId) => ({ type: "workspace.push", requestId, projectId: t.projectId, ticketId, target: defaultBranch }), MERGE_WAIT_MS)))
    : (await ciNow())
    ? await whileActive(() => withTurn(unqueuedCiMerge()))
    : await plainMerge();
  return { m1, pr };
}
