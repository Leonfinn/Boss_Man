// The GitHub CI step of one merge attempt (BOS-1903, move 3 of the BOS-1886 split): region I of landOnce, moved out of
// merge-attempt.ts unchanged. landOnce calls it once, straight after its setup, with the service as `this`, the shared
// context as `ctx` and the attempt's setup values as `a`. It sets `a.ci` and returns the CI wait's closures, which
// landOnce and the merge rounds (merge-rounds.ts) use.
import { and, eq, gt, inArray, ne } from "drizzle-orm";
import { fullCheckAtGate, fullCheckAtGateOn, githubCiMode, gatesMerges, githubCiNotUsedLine, ticketRef, type GithubCiMode, type MergeResult, type VerifyResult, VERIFY_ASK_TIMEOUT_MS, VERIFY_TIMEOUT_MS } from "@boss-man/shared";
import { agents, checkJobs, checkResults, companies, projects, ticketMessages, tickets } from "../db/schema.js";
import { RunnerGone } from "./runners.js";
import { DIFFERENT_APPROACH } from "./loop-guards.js";
import { CI_PAUSED, CiPublishError, cancelRefusalOf, ciAfterGatePassMs, ciStops, createCiStop, publishAndWait as ciPublishAndWait, RERUN_REFUSED, stoppedPushRefusal, timedOutJobs, withActionsToken, type CiOutcome, type CiStop, type CiTarget, type FlakeAnswer } from "./ci-publish.js";
import { ciBudgetWaitWords, publishCiBranch } from "./github-write-limiter.js";
import { describeCiWait, gaveUpReason, readCiWaitBudget, type CiWaitBudget } from "./ci-wait-budget.js";
import { BASELINE_RUNS, CANT_RERUN_EXIT, describeSlow, FLAKE_RETRY_KIND, flakeDecision, gateRerunCommand, namedTestFiles, RETRIES_PER_WEEK, RETRY_WINDOW_MS, retryCounts, SLOW_RETRIES_PER_WEEK, SLOW_ROW_PREFIX, slowJobs, slowRetryCounts, TOUCHED_EXIT, type SlowEvidence, type SlowJob } from "./ci-flake.js";
import type { CancelAnswer, CiRun, CiStatus } from "./git-hosts.js";
import { classifyGitPushError } from "./github-calls.js";
import { parseGitPushRateLimitUntil } from "./github-rate-limit.js";
import { CHECK_AGAIN } from "./decisions.js";
import { serverIsGoLive } from "./go-live-wait.js";
import { ensureCiIdentityCard } from "./ci-identity-card.js";
import { activeCiPause, ciPauseGate, raiseCiPauseCard } from "./ci-token-pause.js";
import { ensurePauseHold } from "./review-holds.js";
import { record } from "./activity.js";
import { lineEvent } from "./merge-line.js";
import { mergeHolds, touchesScope } from "./review-holds.js";
import { knownRedOnly, mainCiFailures, namedFiles, type BranchFailure, type OpenFailure } from "./main-ci.js";
import { CHECK_JOB_POLL_MS, checkCommands, checkNeverFinished, checkVerdict, checkWaitedForLock, ciBounceRecord, FLAKE_RERUN_MAX_MS, HANDED_OVER_WHY, INFRA_CAUSE_TEXT, INFRA_RETRY_ATTEMPTS, INFRA_RETRY_BASE_MS, MERGE_WAIT_MS, ReviewError, type InfraCause, type LandOnceResult } from "./review-common.js";
import type { ReviewCtx } from "./review-ctx.js";
import type { ReviewSelf } from "./review.js";
import type { MergeAttempt } from "./merge-attempt.js";
import { ciFailureKey } from "./check-failure-key.js";
import { gatePushSucceeded, standingProjectGateFault } from "./gate-fault-hold.js";
import { ciSignature } from "./known-failure-signature.js";
import { matchKnownFailure, seenBeforeLine } from "./known-failures.js";

export type Early = { status: "early"; result: LandOnceResult };

/** BOS-2360: the start of a CiStop's `why` when a merge-train member stopped waiting because a GitHub pass behind it covers it. */
export const COVERED_WHY = "is covered by";
/** A CiStop's `why` when the CEO or the owner stopped the merge attempt (cancel_merge). */
const STOPPED_WHY = "the merge attempt was stopped";

/**
 * BOS-3542: check_results.kind of the row that records a merge giving up on GitHub (capped wait, or the merge copy not found).
 * One such row in CI_GAVE_UP_WINDOW_MS buys the one automatic retry; a second ends with the CEO's card. `passed` is true on
 * purpose: it is a record of a wait, not a failed check (merge-queue.ts reads passed=false rows of done tickets).
 */
export const CI_GAVE_UP_KIND = "ci_gave_up";
/** Longer than the cap plus the retry's pause and wait, so the retry's own ending finds the first row, and a later attempt starts fresh. */
export const CI_GAVE_UP_WINDOW_MS = 3 * 60 * 60_000;

export async function ciStep(this: ReviewSelf, ctx: ReviewCtx, a: MergeAttempt) {
  const { db, deps, now, gate, queue, scanListWarning, phases, ciWaits, ciBudgetWaits, ciPassedTrees, ciCardWaiting, ciTiming, prTarget, approvedAndWaiting, tellCeo, checkStuck, holdForWaits, holdForSharedFailure, refuseIfHeld } = ctx;
  const { t, ticketId, opts, runner, repoUrl, defaultBranch, verifyCommand, landing, gitHost, gitApiBase, githubCi, deepVerifyCommand, touch, inReview, leftReview, stopped, runnerBack, ask, sendBack, keepBounce, whileActive, readDiff, changed, named, kindOf, timedCheck, checkFailed, checkPrio, serverChecks } = a;
  // BOS-1070: with the project's GitHub CI setting on "Every merge", a GitHub project's merge also waits for GitHub CI on the
  // exact merge commit. The gate pushes that commit to bossman-ci/<ticket>, reads its Actions runs (BOS-1630), and merges only
  // on green. BOS-4370: the project setting is the only input (the company switch "Wait for GitHub CI before merging" is gone).
  // BOS-4325: the setting is re-read live via ciNow() on every merge slot, restack and round (never only once at attempt start),
  // so changing it stops queued, restacking and in-flight merges without a manual restart.
  const ciEligible = !opts?.skipChecks && landing !== "pull_request" && gitHost === "github" && !!deps.gitHosts;
  // BOS-4243: any other value than "Every merge" never pushes a merge copy to GitHub or waits on it: `ci` stays null, so every
  // path below that reads it takes its no-GitHub branch, and no second-account card is raised. A locked or refused GitHub
  // account therefore stops nothing for this project. The ticket says so, once per attempt.
  // The setting is re-read live on every call (the attempt's own snapshot `githubCi` is only the first value), so changing it
  // while a merge is queued, restacking or waiting on a GitHub run takes effect at once. A transient DB error keeps the last
  // known mode.
  const projectMayUseGithub = !opts?.skipChecks && landing !== "pull_request" && gitHost === "github";
  let lastMode = githubCiMode(githubCi);
  const projectModeNow = async (): Promise<GithubCiMode> => {
    try {
      const [row] = await db.select({ value: projects.githubCi }).from(projects).where(eq(projects.id, t.projectId));
      if (row) lastMode = githubCiMode(row.value);
    } catch {
      // keep the last known mode
    }
    return lastMode;
  };
  /**
   * Whether a GitHub run is still wanted: the project is on "Every merge". Every wait loop of the merge (here, in
   * merge-rounds.ts and after landing) asks this. A failed read keeps the last known mode (projectModeNow).
   */
  const ciWantedNow = async (): Promise<boolean> => gatesMerges(await projectModeNow());
  /**
   * BOS-4388: whether the project is on "Before a release only" right now. The attempt's check list was fixed from the setting at
   * its start; a change to this mode while the merge waits adds the project's full check (merge-rounds.ts).
   */
  const fullCheckNow = async (): Promise<string | null> => {
    // BOS-4389: the setting only counts on a GitHub project; a project on Gitea keeps its stored value but gets no forced full check.
    if (!fullCheckAtGateOn(gitHost, await projectModeNow())) return null;
    // The command is read live too: the owner may have set it in the same save as the mode (a transient read error keeps the start's).
    const [row] = await db.select({ v: projects.deepVerifyCommand }).from(projects).where(eq(projects.id, t.projectId)).catch(() => []);
    return row?.v?.trim() || deepVerifyCommand || null;
  };
  let projectNoteWritten = false;
  let resolvedCi: CiTarget | null | undefined; // undefined: not yet resolved; null: runner lacks ci-publish
  const ciNow = async (): Promise<CiTarget | null> => {
    const mode = projectMayUseGithub ? await projectModeNow() : "every_merge";
    if (projectMayUseGithub && !gatesMerges(mode)) {
      a.ci = null;
      if (!projectNoteWritten) {
        projectNoteWritten = true;
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `${githubCiNotUsedLine(mode)} ${fullCheckAtGate(mode) ? ((await fullCheckNow()) ?"Boss Man's own full check runs instead; GitHub still runs on the default branch after the merge and before a release." : "This project has no full check command, so only its usual check ran: set one under the project's settings, or choose \"Off\". GitHub still runs on the default branch after the merge and before a release.") : "Boss Man's own check decides; GitHub still runs on the default branch after the merge and before a release."}` });
      }
      return null;
    }
    if (!ciEligible) {
      a.ci = null;
      return null;
    }
    if (resolvedCi === undefined) {
      if (!deps.runners.can(runner.id, "ci-publish")) {
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: "This project's GitHub CI setting is \"Every merge\", but this company's runner is too old to push the merge for CI, so this merge goes ahead on Boss Man's own check only. Update the runners: Settings → Server and runner → Updates → Build and update runners." });
        resolvedCi = null;
      } else {
        let target: CiTarget = await prTarget(t.companyId, repoUrl, gitHost, gitApiBase, t.projectId).catch((err: Error) => {
          throw new ReviewError(409, `Waiting for GitHub CI is on, but Boss Man can't read GitHub for this project: ${err.message}`);
        });
        // BOS-2285: the gate's CI pushes email whoever's token pushes them; ask once for a second account's token.
        const ciToken = await deps.gitCiToken?.(t.companyId).catch(() => undefined);
        await ensureCiIdentityCard(db, t.companyId, ciToken);
        // BOS-2345: with that token granted, the gate's Actions writes (the one flake retry, re-run, cancel) go out with it first.
        // BOS-4238: a refusal of that token as suspended, blocked or revoked is kept as a pause, and GIT_TOKEN never stands in for it.
        // BOS-4254: the runner pushes the merge copy with that same token, so a refused push is read the same way.
        // BOS-4241: carry companyId and projectId so Actions writes go through the per-project hourly write limiter.
        target = { ...target, companyId: t.companyId, projectId: t.projectId, ...(ciToken ? { actionsToken: ciToken, pause: ciPauseGate(db, t.companyId) } : {}) };
        resolvedCi = target;
      }
    }
    a.ci = resolvedCi;
    return resolvedCi;
  };
  await ciNow();
  // BOS-3952: how long GitHub gets after Boss Man's own check passed, from its recent runs (a caller's fixed `afterGatePassMs`, as
  // tests give, wins). Set by each publishAndWait below; the give-up card reads it to say what the wait was.
  let ciWait: CiWaitBudget | null = null;
  const ciWaitMs = () => (ciWait ? ciWait.ms : ciAfterGatePassMs(ciTiming));
  // The push and the read live in ci-publish.ts (BOS-1664), where the pre-flight run reuses them.
  const publishAndWait = async (prep: { commit: string; tree: string; targetSha: string }, stop: CiStop): Promise<CiOutcome> => {
    const target = await ciNow();
    if (!target) {
      stop.disabled = true;
      stop.stopped = true;
      return { kind: "stopped" };
    }
    if (ciTiming.afterGatePassMs === undefined) ciWait = await readCiWaitBudget(deps.gitHosts!, target, defaultBranch);
    const timing = ciWait ? { ...ciTiming, afterGatePassMs: ciWait.ms } : ciTiming;
    // BOS-1871: the wait's start and end in the merge-line records, so a CI wait can be told from a stall afterwards.
    // The start row is written once, on the first wait report; the end row (awaited after it) says how the wait ended.
    let ciWaitFrom: number | null = null;
    let ciWaitStartRow: Promise<void> = Promise.resolve();
    const endCiWait = async (outcome: string) => {
      if (ciWaitFrom === null) return;
      const waitedMs = Math.max(0, Date.now() - ciWaitFrom);
      ciWaitFrom = null;
      await ciWaitStartRow;
      await lineEvent(db, t, { event: "ci_wait_ended", commit: prep.commit, outcome, waitedMs });
    };
    return ciPublishAndWait(
      {
        hosts: deps.gitHosts!,
        target,
        timing,
        passedTrees: ciPassedTrees,
        // BOS-1664: the runner scans before this push with the owner's list too (a runner without "ci-publish-scan" drops the field).
        // BOS-4241: pushes go through the one hourly GitHub write limiter; over the cap they wait and report "waiting for GitHub budget, next slot at HH:MM UTC".
        publish: async (commit) => {
          const openFault = await standingProjectGateFault(db, t.companyId, t.projectId);
          if (openFault && openFault.id !== opts?.gateFaultProbe) await refuseIfHeld(ticketId);
          const scanList = await scanListWarning.forScan();
          const ciTokenName = target.actionsToken ? "GIT_CI_TOKEN" : "GIT_TOKEN";
          const repoName = target.cfg.kind === "github" ? `${target.cfg.owner}/${target.cfg.repo}` : null;
          let budgetAnnouncedAt: number | null = null;
          if (repoName && deps.githubRateLimit) await whileActive(() => deps.githubRateLimit!.wait(repoName, { signal: stop.signal }));
          try {
            const res = await whileActive(() =>
              publishCiBranch(
                deps.githubWrites,
                {
                  token: ciTokenName,
                  companyId: t.companyId,
                  projectId: t.projectId,
                  repo: repoName ?? undefined,
                  signal: stop.signal,
                  onWait: (w) => {
                    if (w) {
                      const prev = ciBudgetWaits?.get(ticketId);
                      ciBudgetWaits?.set(ticketId, { since: prev?.since ?? Date.now(), nextSlotAt: w.nextSlotAt });
                      void touch().catch(() => undefined);
                      if (budgetAnnouncedAt !== w.nextSlotAt) {
                        budgetAnnouncedAt = w.nextSlotAt;
                        void record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Merge gate: ${ciBudgetWaitWords(w.nextSlotAt)}. Nothing to do; Boss Man pushes for GitHub CI automatically when the slot opens.` }).catch(() => undefined);
                      }
                    } else {
                      ciBudgetWaits?.delete(ticketId);
                    }
                  },
                },
                (build) => {
                  ciPushed = true;
                  return ask<MergeResult>(build, MERGE_WAIT_MS);
                },
                { projectId: t.projectId, ticketId, target: defaultBranch, commit, ...(scanList ? { scanList } : {}) },
              ),
            );
            if (res.status === "published" && res.hasWorkflows) {
              await Promise.resolve(deps.recordGithubCall?.({ companyId: t.companyId, projectId: t.projectId, tokenName: ciTokenName, kind: "push", result: "ok" })).catch(() => undefined);
              // BOS-4262: only a publish that really pushed proves anything, and only about the CI branch.
              const cleared = await gatePushSucceeded(db, { companyId: t.companyId, projectId: t.projectId, ticketId, push: "ci", now: now?.() ?? new Date() }).catch(() => 0);
              if (cleared > 0) void this.releaseHolds().catch(() => undefined);
            }
            return res;
          } catch (err) {
            // BOS-4254: GitHub refused the second account's push as suspended, blocked or revoked: nothing reached GitHub, so there is
            // no copy to cancel or delete, and neither call is made with the refused token.
            if (stoppedPushRefusal(target, err)) ciPushed = false;
            const msg = err instanceof Error ? err.message : String(err);
            if (/couldn't push/i.test(msg)) {
              const result = classifyGitPushError(msg);
              await Promise.resolve(deps.recordGithubCall?.({ companyId: t.companyId, projectId: t.projectId, tokenName: ciTokenName, kind: "push", result })).catch(() => undefined);
              if (result === "rate_limited" && repoName) {
                await deps.githubRateLimit?.record({ repo: repoName, companyId: t.companyId, projectId: t.projectId, tokenName: ciTokenName, until: parseGitPushRateLimitUntil(msg), status: /\b429\b/.test(msg) ? 429 : 403, said: msg }).catch(() => undefined);
              }
            }
            throw err;
          } finally {
            ciBudgetWaits?.delete(ticketId);
          }
        },
        announce: async (branch) => {
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Pushed the merge commit ${prep.commit.slice(0, 12)} to ${branch} for GitHub CI; Boss Man's own check runs at the same time. GitHub gets ${ciWait ? describeCiWait(ciWait) : `${Math.round(ciWaitMs() / 60_000)} minutes`} after that check passes. Nothing to do.` });
        },
        announceRerun: async (commit, timedOut) => {
          const summary = timedOut?.length
            ? `GitHub CI ran out of time for ${commit.slice(0, 12)}: ${timedOutJobs(timedOut)} on GitHub's machine, so Boss Man asked GitHub to run it once more, with a full wait of its own. Nothing to do.`
            : `GitHub cancelled the CI run for ${commit.slice(0, 12)} and no newer run replaced it, so Boss Man asked GitHub to run it once more. Nothing to do.`;
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary });
        },
        onWait: (s) => {
          if (s && ciWaitFrom === null) {
            ciWaitFrom = s.since;
            ciWaitStartRow = lineEvent(db, t, { event: "ci_wait_started", commit: prep.commit }, new Date(s.since));
          }
          if (s) ciWaits.set(ticketId, s);
          else ciWaits.delete(ticketId);
        },
        touch,
        // BOS-1733: only in server check-queue mode, where the gate can queue a job on the exact merge commit.
        ...(serverChecks && deps.cancelCheck ? { flakeRetry: (s: CiStatus, st: CiStop) => flakeRetry(prep, s, st), announceFlakeRetry: (a: { files: string[]; slow?: SlowJob[] }, accepted: boolean, refused?: string) => announceFlakeRetry(prep, a, accepted, refused) } : {}),
      },
      prep,
      stop,
    ).then(
      async (got) => {
        // R40: a failure that is only main's known red becomes known_red, which lets the gate's own check finish.
        const red = !stop.disabled && got.kind === "failed" && !got.status.billing ? await knownRed(got.status) : null;
        const o: CiOutcome = stop.disabled && got.kind !== "passed" ? { kind: "stopped" } : red ? { kind: "known_red", ...red } : got;
        await endCiWait(o.kind);
        // BOS-4325: the project's GitHub CI setting was changed away from "Every merge" while waiting: end cleanly with zero extra GitHub writes
        // (no cancel API call, no branch-delete push) and let the merge carry on with Boss Man's own check.
        if (o.kind === "stopped" && stop.disabled) {
          if (ciPushed) {
            await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Stopped waiting for GitHub CI on ${prep.commit.slice(0, 12)} because this project's GitHub CI setting was changed away from "Every merge"; the merge continues on Boss Man's own check. Nothing to do.` });
          }
          return o;
        }
        if (o.kind === "stopped") await cancelAbandoned(prep.commit, stop.why);
        if (o.kind === "failed") await ctx.wakeCiWatchers(t, o.kind);
        // BOS-4242: the branch stays after every ending; the next push force-moves it (a "superseded" ending left it to that
        // push already), and only the throttled sweep (BOS-1749) deletes it once the ticket has merged or gone. Before, a red
        // CI, a refusal or an error deleted it here, and the next attempt created it again: one create/delete pair per retry.
        return o;
      },
      async (err: Error) => {
        await endCiWait("error");
        // BOS-4242: nothing is deleted here; the branch stays for the next push and the throttled sweep, so a failed publish
        // or a dropped attempt never costs a create/delete pair on GitHub. (BOS-4325: nothing is deleted when the switch is off either.)
        throw err instanceof CiPublishError ? new ReviewError(409, err.message) : err;
      },
    );
  };
  let ciPushed = false; // a refusal before the push leaves no run to cancel
  /**
   * BOS-2301: the gate stopped waiting for GitHub on a copy it pushed (its own check failed, the ticket left review, main
   * moved and the merge was rebuilt, ...). Its run would otherwise go on with nobody waiting, go red and email the owner
   * about a merge Boss Man had already dropped (run 4231, BOS-2285, 22 Nov). Cancel what is still going; when GitHub
   * refuses (the token needs Actions: Read and write), say on the ticket that the run goes on and that its result doesn't
   * count. A copy that handed over leaves the runs alone: the server now in charge may be waiting on the same commit.
   */
  const cancelAbandoned = async (commit: string, why: string | undefined) => {
    if (!ciPushed || !deps.gitHosts?.cancelRuns || !resolvedCi) return;
    if (deps.isLeader && !deps.isLeader()) return;
    // BOS-4471 / BOS-4325: re-read whether GitHub CI is still wanted right before cancelling. Another stop (e.g. the
    // ticket leaving review, a restack, or its own check failing) can set stop.stopped before the CI watch loop polls
    // ciWantedNow() and sets stop.disabled; once GitHub CI is turned off (the project setting), stopping
    // an in-flight wait must still make zero GitHub writes. (BOS-4370: a failed read keeps the last known mode.)
    if (!(await ciWantedNow())) return;
    const because = why ? ` (${why})` : "";
    const target = resolvedCi;
    const cancel = (token: string, tokenName: "GIT_CI_TOKEN" | "GIT_TOKEN"): Promise<CancelAnswer> =>
      deps.gitHosts!.cancelRuns({ ...target.cfg, tokenName }, token, commit, { tokenName, companyId: t.companyId, projectId: t.projectId }).catch((err: Error) => ({ cancelled: 0, still: null, refused: err.message.slice(0, 200) }));
    // BOS-2345: the second account's token first; GIT_TOKEN cancels what it left going. Cancelled counts add up.
    // BOS-4238: not when GitHub refused the second account as suspended, blocked or revoked: then nothing more is asked.
    const asked = await withActionsToken(target, cancel, (r) => r.still === 0, cancelRefusalOf, "cancel");
    if (asked.paused) {
      const sha = commit.slice(0, 12);
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Stopped waiting for GitHub CI on ${sha}${because}. ${CI_PAUSED}: GitHub refused the second account's token (${asked.paused.said.slice(0, 120)}), so Boss Man didn't cancel its GitHub run and did not use your own token instead. The run goes on and no longer counts: ignore a GitHub email about ${sha}.` });
      return;
    }
    if (asked.skipped) return; // BOS-4255: only a target that never writes with the owner's token skips; the merge's does not
    const { got: last, first } = asked;
    const got: CancelAnswer = first ? { ...last, cancelled: first.cancelled + last.cancelled } : last;
    if (!got.cancelled && got.still === 0) return;
    const sha = commit.slice(0, 12);
    // Activity summaries are cut at 300 characters: what the reader needs comes first, GitHub's own answer last.
    const going = got.still === null ? "Its GitHub run may still be going" : got.still > 1 ? `${got.still} GitHub runs on it are still going` : "Its GitHub run is still going";
    const summary =
      got.still === 0
        ? `Stopped waiting for GitHub CI on ${sha}${because} and cancelled its GitHub run${got.cancelled > 1 ? "s" : ""}, so no result comes for a merge copy Boss Man dropped. Nothing to do.`
        : `Stopped waiting for GitHub CI on ${sha}${because}. ${going} and no longer counts: ignore a GitHub email about ${sha}. Couldn't cancel: ${got.refused ?? "no reason given"}`;
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary });
  };
  // Other tickets in this project that waited on an open CI card: CI can be read again, so start them.
  const startCiWaiters = () => {
    const held = ciCardWaiting.get(t.projectId);
    if (!held) return;
    ciCardWaiting.delete(t.projectId);
    for (const id of held) {
      if (id === ticketId) continue;
      void approvedAndWaiting(id)
        .then((ok) => (ok ? this.startLanding(id, "Boss Man (GitHub CI can be read again)") : undefined))
        .catch(() => undefined);
    }
  };
  // One owner card per project for what only the owner can fix (the token, the GitHub bill); other tickets wait on it.
  const ciCard = async (why: "access" | "billing" | "error", message: string): Promise<LandOnceResult> => {
    // Only the first company on the server has a GitHub run before review to keep.
    const keepsRun = (await serverIsGoLive(db, t.companyId)) ? `"Only before review of CI and image changes", ` : "";
    const switchOff = `To stop waiting for GitHub CI instead, set "GitHub CI" to ${keepsRun}"Before a release only" or "Off" for this project on the Projects page: the waiting tickets then start again by themselves.`;
    const question =
      why === "access"
        ? `GitHub CI: the company's git token can't read GitHub Actions runs (${message}), so Boss Man can't tell whether CI passed. Nothing in this project merges until it can. To fix it on GitHub: Settings → Developer settings → Personal access tokens → Fine-grained tokens → open the token Boss Man uses → Repository permissions → Actions: Read-only (Metadata: Read-only is set with it) → Update token. Then choose "${CHECK_AGAIN}". ${switchOff}`
        : why === "billing"
          ? `GitHub CI didn't run for "${t.title}": GitHub wouldn't start its jobs because of the account's spending limit or a failed payment. This isn't a problem with the agent's work. To fix it on GitHub: Settings → Billing and licensing → check the payment method and the Actions budget. Then choose "${CHECK_AGAIN}". ${switchOff}`
          : `GitHub CI: Boss Man couldn't read the CI result for "${t.title}" from GitHub after several tries (${message}), so nothing was merged. If GitHub is having trouble (githubstatus.com), wait for it to recover, then choose "${CHECK_AGAIN}". ${switchOff}`;
    // BOS-1873: the token and the bill are the owner's; a read that kept failing (a GitHub outage) the CEO retries first.
    const raised = await checkStuck(t, "GitHub CI", why === "access" ? "couldn't read GitHub Actions runs" : why === "billing" ? "wasn't started by GitHub (billing)" : "couldn't be read from GitHub", message, { question, tier: why === "error" ? "ceo" : "owner", dedupeKey: `ci-${why}:${t.projectId}` });
    if (raised === null) {
      const held = ciCardWaiting.get(t.projectId) ?? new Set<string>();
      held.add(ticketId);
      ciCardWaiting.set(t.projectId, held);
    }
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: ${why === "access" ? "the git token can't read GitHub Actions runs" : why === "billing" ? "GitHub didn't start CI (billing)" : "GitHub's CI result couldn't be read"} (${message.slice(0, 200)}). ${raised === null ? "It waits on the card already open for this project and starts again when it's answered." : why === "error" ? "The card is with the CEO first." : "It's in the owner's Decisions."}` });
    return { outcome: "check_stuck", delivered: null, detail: { ci: why, message } };
  };
  /**
   * BOS-4238: GitHub refused the second account's token as suspended, blocked or revoked, so its Actions writes are paused
   * (ci-token-pause.ts) and the owner's token is not used in its place. Nothing failed and nothing was pushed: the ticket stays
   * approved in "Passed, held" until the pause ends (a new token ends it sooner), the owner has the pause's one card, and the
   * ticket says plainly that GitHub CI is paused.
   */
  const ciPaused = async (said: string): Promise<LandOnceResult> => {
    const p = await activeCiPause(db, t.companyId);
    // A pause that ended just now still holds this attempt for a few minutes, so the retry doesn't land on the same call.
    const until = p?.until ?? new Date(Date.now() + 10 * 60_000);
    if (p) await raiseCiPauseCard(db, t.companyId, p);
    const { added } = await ensurePauseHold(db, ticketId, until, `${CI_PAUSED}: GitHub refused the second account's token, so this merge starts again by itself when the pause ends.`);
    if (added) await lineEvent(db, t, { event: "hold_started", hold: "review_hold", note: `${CI_PAUSED}: GitHub refused the second account's token`.slice(0, 200) });
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: ${CI_PAUSED}. GitHub refused the second account's token (${said.slice(0, 160)}), so Boss Man stopped using it and does not use your own token instead. The merge is held and starts again by itself after about ${until.toISOString().slice(0, 16).replace("T", " ")} UTC, or when a new second-account token is granted. It's in your Decisions.` });
    return { outcome: "check_stuck", delivered: null, detail: { ci: "paused", said } };
  };
  // BOS-1733 (CI fix 2): GitHub failed in named tests this branch doesn't change. The decision table (ci-flake.ts) says
  // whether to try; then the gate runs those tests once more on the exact merge commit, as a merge-kind job on the same
  // commit and tree (so every reader of the ticket's merge jobs treats it as part of this merge: restart pick-up, the
  // branch-moved cancel, its place in line). Failing there means the failure is real; passing buys one GitHub retry.
  /**
   * R40 (BOS-1685): the failure is main's known GitHub-only red, not this branch's. All of: the gate's own check of
   * main isn't red (so the red is GitHub-only); the red's ticket is open and its scope known; this branch's files don't
   * touch that scope (nor .github/ or a root file); and every failed job matches the red exactly (knownRedOnly). The
   * last condition, the gate's own check passing, holds because a known_red outcome doesn't stop that check (ciStops).
   * Any doubt (a read fails, a diff unknown) is null: the usual path.
   */
  const knownRed = async (s: CiStatus): Promise<{ jobs: string[]; refs: string[] } | null> => {
    try {
      const [proj] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, t.projectId));
      if (!proj || proj.s === "red") return null;
      const open = await mainCiFailures(db, t.projectId);
      if (!open.length || !s.failed.length) return null;
      const mine = changed?.files.length ? changed.files.map((f) => f.path) : null;
      if (!mine) return null;
      const reds: Array<OpenFailure & { ref: string }> = [];
      for (const r of open) {
        if (!r.scope?.length || touchesScope(mine, r.scope)) continue;
        const [rt] = await db.select({ state: tickets.systemState, number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, r.ticketId));
        if (!rt || rt.state === "done") continue;
        reds.push({ ...r, ref: ticketRef(rt.prefix, rt.number) ?? r.ticketId });
      }
      if (!reds.length || !resolvedCi) return null;
      const found = await deps.gitHosts!.failures(resolvedCi.cfg, resolvedCi.token, s.failed).catch(() => []);
      const failed: BranchFailure[] = [];
      for (const run of s.failed) {
        const f = found.find((x) => x.run === run);
        const log = run.id ? await deps.gitHosts!.jobLogBlock(resolvedCi.cfg, resolvedCi.token, run.id).catch(() => [] as string[]) : [];
        const files = new Set([...(f?.paths ?? []).filter(Boolean), ...namedFiles([...(f?.lines ?? []), ...log])]);
        failed.push({ job: run.name, ...(run.step ? { step: run.step } : {}), files: [...files] });
      }
      const m = knownRedOnly(failed, reds);
      return m ? { jobs: s.failed.map((r) => r.name), refs: [...new Set(m.map((r) => (r as OpenFailure & { ref: string }).ref))] } : null;
    } catch {
      return null;
    }
  };
  // not state: one landing attempt's flake counts, dropped when it returns.
  let flakeCounts = new Map<string, number>();
  // not state: one landing attempt's slow-machine retry counts per job (BOS-2082), dropped when it returns.
  let slowCounts = new Map<string, number>();
  /**
   * BOS-2082: the failed jobs, when every one ran on a slow GitHub machine (ci-flake.ts slowJobs). GitHub's history is only
   * read when each failed job could qualify: its failures are all timeouts, and its failed step, time and workflow are known.
   */
  const slowFacts = async (s: CiStatus, found: Array<{ run: CiRun; timeoutsOnly?: boolean }>): Promise<SlowJob[] | null> => {
    const jobs = s.failed.map((run) => ({ run, timeoutsOnly: !!found.find((f) => f.run === run)?.timeoutsOnly }));
    if (!resolvedCi || !jobs.length || jobs.some((j) => !j.timeoutsOnly || !j.run.step || j.run.stepSeconds === undefined || !j.run.workflowId)) return null;
    const ev: SlowEvidence[] = [];
    for (const { run, timeoutsOnly } of jobs) {
      const baseline = await deps.gitHosts!.stepTimes(resolvedCi.cfg, resolvedCi.token, { workflowId: run.workflowId!, job: run.name, step: run.step!, ...(run.runId ? { exceptRunId: run.runId } : {}), want: BASELINE_RUNS }).catch(() => [] as number[]);
      ev.push({ job: run.name, step: run.step!, seconds: run.stepSeconds!, baseline, timeoutsOnly });
    }
    return slowJobs(ev);
  };
  const flakeRetry = async (prep: { commit: string; tree: string }, s: CiStatus, stop: CiStop): Promise<FlakeAnswer> => {
    // BOS-1752: a copy that handed over queues no re-run and asks GitHub for no retry; ciVerdict then ends it quietly.
    if (deps.isLeader && !deps.isLeader()) return { retry: false, why: HANDED_OVER_WHY };
    // R40: main's known red would pass a re-run at the gate (GitHub-only) and fail GitHub's retry: neither is worth it.
    if (await knownRed(s)) return { retry: false, why: "it fails the same way on main" };
    if (!resolvedCi) return { retry: false, why: "GitHub CI is not configured" };
    const found = await deps.gitHosts!.failures(resolvedCi.cfg, resolvedCi.token, s.failed).catch(() => []);
    const named = namedTestFiles(s.failed.map((run) => ({ job: run.name, paths: found.find((f) => f.run === run)?.paths ?? null })));
    const diff = await readDiff().catch(() => null);
    const [proj] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, t.projectId));
    const since = new Date(Date.now() - RETRY_WINDOW_MS);
    const rows = await db.select({ sha: checkResults.sha, detail: checkResults.detail }).from(checkResults).where(and(eq(checkResults.companyId, t.companyId), eq(checkResults.kind, FLAKE_RETRY_KIND), gt(checkResults.at, since)));
    flakeCounts = retryCounts(rows.map((r) => r.detail));
    slowCounts = slowRetryCounts(rows.map((r) => r.detail));
    const d = flakeDecision({
      billing: !!s.billing || found.some((f) => f.billing),
      slow: await slowFacts(s, found),
      slowRecent: slowCounts,
      named,
      changed: diff ? diff.files.map((f) => f.path) : null,
      mainRed: proj?.s === "red",
      retriedThisCommit: rows.some((r) => r.sha === prep.commit),
      recent: flakeCounts,
    });
    if (d.act === "bounce") return { retry: false, why: d.why };
    // BOS-4223: cancel_merge ends the re-run job too (stopMergeChecks), and this can read that before alongsideCi's watcher sees
    // the stop. A stopped attempt is not a failed re-run: say so on `stop`, so publishAndWait returns "stopped" and the ticket
    // stays in review. The stop is recorded before the job is cancelled, so the record is always there to read.
    const attemptStopped = async () => {
      if (!(await stopped())) return false;
      stop.why ??= STOPPED_WHY;
      stop.stopped = true;
      return true;
    };
    const ended: FlakeAnswer = { retry: false, why: STOPPED_WHY };
    // Before anything is queued or asked of GitHub: a stop that came earlier found no re-run job to cancel.
    if (await attemptStopped()) return ended;
    // BOS-2082: a slow GitHub machine: nothing to re-run here; GitHub's retry of the failed jobs gets a fresh machine.
    if (d.act === "retry_slow") return { retry: true, files: [], slow: d.jobs };
    const files = d.files;
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI failed in ${files.join(", ")}, which this branch doesn't change. Boss Man is running ${files.length > 1 ? "them" : "it"} once more on the same merge commit (${prep.commit.slice(0, 12)}) before deciding. Nothing to do.` });
    const { job } = await queue.enqueue({ companyId: t.companyId, projectId: t.projectId, ticketId, kind: "merge", scope: "quick", commit: prep.commit, tree: prep.tree, command: gateRerunCommand(files), priority: checkPrio, requestedBy: null });
    const deadline = Date.now() + FLAKE_RERUN_MAX_MS;
    let cur = job;
    while (cur.state === "queued" || cur.state === "running") {
      // BOS-1752: handed over: leave the re-run job alone (the server now in charge reuses it for the same commit and tree).
      if (deps.isLeader && !deps.isLeader()) return { retry: false, why: HANDED_OVER_WHY };
      // The gate's own check failed meanwhile: its send-back is the answer, and the re-run's slot is given back.
      if (stop.stopped || Date.now() > deadline) {
        // BOS-2360: a merge-train member also stops when a GitHub pass behind it covers it (stop.why says so).
        const first = stop.why?.startsWith(COVERED_WHY) ? `It ${stop.why}` : "Boss Man's own merge check failed first";
        await deps.cancelCheck?.(cur.id, stop.stopped ? `${first}, so the re-run of GitHub's failed tests was stopped.` : "The re-run of GitHub's failed tests took too long, so it was stopped.").catch(() => undefined);
        return { retry: false, why: stop.stopped ? first : `the re-run at Boss Man's gate didn't finish within ${Math.round(FLAKE_RERUN_MAX_MS / 60_000)} minutes` };
      }
      await touch();
      await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
      const [row] = await db.select().from(checkJobs).where(eq(checkJobs.id, cur.id));
      if (!row) return { retry: false, why: "the re-run at Boss Man's gate disappeared from the check queue" };
      cur = row;
    }
    if (await attemptStopped()) return ended;
    if (cur.state === "passed") return { retry: true, files };
    const tail = cur.logTail ?? "";
    // BOS-2758: the repo's own rule says the branch touches a shell test that failed: the failure is the branch's.
    if (cur.state === "failed" && cur.exitCode === TOUCHED_EXIT) {
      const said = [...tail.matchAll(/^boss-man re-run: (.+): the branch changes what it tests/gm)].pop()?.[1];
      return { retry: false, why: `the branch changes what ${said ?? files.join(", ")} tests (the same rule the quick check uses to pick shell tests)` };
    }
    if (cur.state === "failed" && cur.exitCode !== CANT_RERUN_EXIT && !/timed out/i.test(cur.reason ?? "")) {
      return { retry: false, why: `${files.join(", ")} failed again when Boss Man re-ran ${files.length > 1 ? "them" : "it"} on the same merge commit, so the failure is real`, gateOutput: tail.slice(-3000) };
    }
    const said = [...tail.matchAll(/^boss-man re-run: (.+)$/gm)].pop()?.[1];
    return { retry: false, why: `Boss Man couldn't re-run ${files.length > 1 ? "them" : "it"} at its gate (${(cur.state === "failed" && cur.exitCode === CANT_RERUN_EXIT && said ? said : cur.reason ?? cur.state).slice(0, 200)})` };
  };
  /**
   * One landing attempt's accepted GitHub retries, by merge commit: the test files that failed once and passed
   * when the gate re-ran them. A merge-train member covered by a pass behind it while its retry still runs (BOS-2360) has
   * its wait stopped, so no retry result comes back; ciCovered reports these files to the CEO instead.
   */
  // not state: local to this landing attempt's closure, gone when the attempt ends.
  const retriedFlaky = new Map<string, string[]>();
  // The one retry is recorded only once GitHub accepted it: the record is what the per-commit and per-week limits count.
  const announceFlakeRetry = async (prep: { commit: string }, { files, slow }: { files: string[]; slow?: SlowJob[] }, accepted: boolean, refused?: string) => {
    // BOS-2082: GitHub's own answer, so the activity says why (on 21 Nov it said only "needs Actions: Read and write").
    const no = `Boss Man couldn't get the retry: ${refused ?? RERUN_REFUSED}`;
    if (slow?.length) {
      const what = `GitHub CI failed with timeouts on a slow GitHub machine: ${describeSlow(slow)}`;
      if (!accepted) {
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `${what}. ${no}, so the ticket goes back as before.` });
        return;
      }
      await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: FLAKE_RETRY_KIND, passed: true, detail: slow.map((j) => `${SLOW_ROW_PREFIX}${j.job}`).join("\n") });
      const counts = slow.map((j) => `${j.job}: slow-machine retry ${(slowCounts.get(j.job) ?? 0) + 1} of ${SLOW_RETRIES_PER_WEEK} this week`).join("; ");
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `${what}. Boss Man asked GitHub to re-run the failed jobs once on a fresh machine (${counts}). Nothing to do.` });
      return;
    }
    if (!accepted) {
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `${files.join(", ")} passed when Boss Man re-ran ${files.length > 1 ? "them" : "it"}, but ${no.charAt(0).toLowerCase()}${no.slice(1)}, so the ticket goes back as before.` });
      return;
    }
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: FLAKE_RETRY_KIND, passed: true, detail: files.join("\n") });
    retriedFlaky.set(prep.commit, files);
    const counts = files.map((f) => `${f}: retry ${(flakeCounts.get(f) ?? 0) + 1} of ${RETRIES_PER_WEEK} this week`).join("; ");
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `${files.join(", ")} passed when Boss Man re-ran ${files.length > 1 ? "them" : "it"} on the same merge commit, so Boss Man asked GitHub to re-run the failed jobs once (${counts}). Nothing to do.` });
  };
  // After a retried run passed: one "Flaky on GitHub: <file>" ticket per file for the CEO, reused while it is open.
  const reportFlaky = async (files: string[], url: string | undefined, commit: string) => {
    const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const ref = ticketRef(co?.prefix ?? null, t.number) ?? `"${t.title}"`;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo")));
    for (const file of files) {
      const n = (flakeCounts.get(file) ?? 0) + 1;
      const line = `GitHub CI failed in \`${file}\` on the merge of ${ref} ("${t.title}", commit ${commit.slice(0, 12)}${url ? `, ${url}` : ""}). It passed when Boss Man re-ran it on the same commit, and again on GitHub's one retry, so ${ref} merged. Retry ${n} of ${RETRIES_PER_WEEK} this week for this file; after ${RETRIES_PER_WEEK}, a failure in it sends the ticket back until it is fixed.`;
      const title = `Flaky on GitHub: ${file}`.slice(0, 200);
      const [open] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, t.companyId), eq(tickets.title, title), ne(tickets.systemState, "done"))).limit(1);
      if (open) {
        await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId: open.id, author: "system", text: line });
        continue;
      }
      const made = await deps.work.createTicket(t.projectId, {
        title,
        body: [`**Why:** ${line}`, "", `**Do:** find why \`${file}\` fails on GitHub's runners and not at Boss Man's gate, and fix the test (CLAUDE.md: "Writing tests: they must pass on GitHub's runners too"). Each further one-off failure is added here.`, "", "Opened by Boss Man's merge gate after a recorded GitHub retry."].join("\n"),
        risk: "medium",
        state: "ready",
        overLimit: true,
        assigneeAgentId: ceo?.id ?? null,
        createdByAgentId: null,
        createdBySystem: true,
      });
      await tellCeo(made, "flaky test on GitHub", `${line} Boss Man opened "${made.title}" for it. Assign it to whoever should fix the test.`).catch(() => undefined);
    }
  };
  /**
   * BOS-3542: GitHub can't give a result in time (a run still going well after Boss Man's own check passed) or can't find the
   * merge copy. The attempt ends and its seat frees; the ticket keeps its approvals. The first time in CI_GAVE_UP_WINDOW_MS
   * Boss Man tries the merge once more by itself (a lock_wait: land() asks again, and the new attempt pushes a fresh copy to
   * GitHub, so a copy GitHub lost is replaced). The second time is one card to the CEO with the reason: never a loop.
   * `what` follows "GitHub CI" in a sentence, e.g. "was still running 30 minutes after ...".
   */
  const giveUp = async (prep: { commit: string }, what: string, detail: Record<string, unknown>): Promise<LandOnceResult> => {
    // GitHub's run may still be going with nobody waiting: cancel it as for any merge copy Boss Man dropped (BOS-2301).
    await cancelAbandoned(prep.commit, "the merge gave up waiting for GitHub CI").catch(() => undefined);
    const since = new Date(Date.now() - CI_GAVE_UP_WINDOW_MS);
    const earlier = await db.select({ id: checkResults.id }).from(checkResults).where(and(eq(checkResults.ticketId, ticketId), eq(checkResults.kind, CI_GAVE_UP_KIND), gt(checkResults.at, since))).limit(1);
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: CI_GAVE_UP_KIND, passed: true, detail: `GitHub CI ${what}`.slice(0, 500) });
    if (!earlier.length) {
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI ${what}, so the merge gave up on it and freed its place in line. Boss Man tries the merge once more by itself with a fresh push. The approvals are kept. Nothing to do.` });
      return { outcome: "lock_wait", delivered: null, detail: { status: "ci_gave_up", ...detail } };
    }
    await checkStuck(t, "GitHub CI", `${what}, and again on the one automatic retry, so the merge gave up and freed its place in line. The approvals are kept. Look at the run on GitHub; then choose "${CHECK_AGAIN}"`, "");
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: GitHub CI ${what}, again on the retry. The merge gave up, its place in line is free and the approvals are kept; the merge card is with the CEO first.` });
    return { outcome: "check_stuck", delivered: null, detail };
  };
  /**
   * BOS-3747: GitHub CI ended the attempt and its verdict took the ticket out of the merge line (sent back, or held on a card,
   * a hold or a link): its merge check can't be reused by a later attempt, so it is stopped now. Before, the job ran on (it is
   * left running for a pass to reuse), and on 5 Dec BOS-3678's held a check slot for 5 minutes after the ticket had left.
   * A verdict that keeps it in the line unheld (a retry after GitHub gave up, a superseded run) leaves the job alone.
   */
  const stopJobIfLeft = async () => {
    // A copy that handed over leaves the job to the server now in charge, which adopts it.
    if (!deps.cancelCheck || (deps.isLeader && !deps.isLeader())) return;
    try {
      const holdBypass = opts?.gateFaultProbe ? { bypassFaultCardId: opts.gateFaultProbe } : undefined;
      if ((await inReview()) && (await mergeHolds(db, ticketId, holdBypass)).length === 0) return;
      const live = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])));
      for (const j of live) await deps.cancelCheck(j.id, "GitHub CI ended the merge attempt and the ticket left the merge queue, so its merge check was stopped.").catch(() => undefined);
    } catch {
      // Best effort: a job left running still ends by itself, as before.
    }
  };
  // What a CI wait means for this attempt: null carries on to the merge, anything else ends it.
  const ciVerdict = async (o: CiOutcome, prep: { commit: string; tree: string }): Promise<LandOnceResult | null> => {
    try {
      const v = await ciVerdictOf(o, prep);
      if (v) await stopJobIfLeft();
      return v;
    } catch (err) {
      await stopJobIfLeft();
      throw err;
    }
  };
  const ciVerdictOf = async (o: CiOutcome, prep: { commit: string; tree: string }): Promise<LandOnceResult | null> => {
    // BOS-1752: a copy that handed over acts on no CI result: the server now in charge published its own merge commit and
    // reads CI on that. Before this, a standby sent tickets back, raised cards or retried on a run the new leader replaced.
    if (deps.isLeader && !deps.isLeader()) return { outcome: "check_stuck", delivered: null, detail: { note: "Handed over while GitHub CI ran; the server now in charge carries on with the merge." } };
    switch (o.kind) {
      case "stopped":
        return null;
      case "passed":
        if (!o.reused) {
          ciPassedTrees.add(prep.tree);
          if (ciPassedTrees.size > 500) ciPassedTrees.delete(ciPassedTrees.values().next().value!);
          await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: "ci", passed: true, detail: null });
        }
        if (o.slow?.length) await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI passed on its one retry on a fresh machine, so the timeouts came from a slow GitHub machine, not this branch. Nothing to do.` });
        if (o.flaky?.length) {
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI passed on its one retry, so ${o.flaky.join(", ")} failed only once; Boss Man told the CEO about the flaky test. Nothing to do.` });
          await reportFlaky(o.flaky, o.retryRunUrl, prep.commit).catch(() => undefined);
        }
        startCiWaiters();
        return null;
      case "known_red":
        // R40: no "ci" pass row on purpose: this tree never passed GitHub CI, so no later run may reuse it as green.
        // The gate's own check still decides: alongsideCi waits for it (known_red isn't in ciStops).
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI failed only in ${o.jobs.join(", ")}, which also fails on main (${o.refs.join(", ")}) and which this branch doesn't touch, so it merges on Boss Man's own check. Nothing to do.` });
        startCiWaiters();
        return null;
      case "no_workflows":
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: "The merged result has no GitHub workflows, so there is no GitHub CI to wait for; it merges on Boss Man's own check." });
        return null;
      case "none":
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI didn't start for this push within ${Math.round(ciTiming.graceMs / 60_000)} minutes (the repo's workflow may not run on bossman-ci/** branches), so it merges on Boss Man's own check only.` });
        startCiWaiters();
        return null;
      case "timeout": {
        // BOS-3542: still running this long after Boss Man's own check passed: the seat is given up (retry once, then a card).
        // BOS-3952: the card says how long the wait was and what GitHub's recent runs took, so a wait that is too short shows.
        if (o.capped) return giveUp(prep, gaveUpReason(ciWaitMs(), ciWait, o.waiting), { ci: "timeout", waiting: o.waiting, capped: true, waitMinutes: Math.round(ciWaitMs() / 60_000), ...(ciWait ? { recentRuns: ciWait.runs, medianMinutes: ciWait.medianMs === null ? null : Math.round(ciWait.medianMs / 60_000), slowestMinutes: ciWait.slowestMs === null ? null : Math.round(ciWait.slowestMs / 60_000) } : {}) });
        const mins = Math.round(ciTiming.ceilingMs / 60_000);
        await checkStuck(t, "GitHub CI", `was still running after ${mins} minutes${o.waiting.length ? ` (${o.waiting.join(", ")})` : ""}`, "");
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: GitHub CI was still running after ${mins} minutes; the merge card is with the CEO first.` });
        return { outcome: "check_stuck", delivered: null, detail: { ci: "timeout", waiting: o.waiting } };
      }
      case "not_found":
        // BOS-3542: GitHub answered "not found" for the pushed merge copy; waiting longer can't help.
        return giveUp(prep, `could not find the merge copy Boss Man pushed for it (${o.message.slice(0, 160)})`, { ci: "not_found", message: o.message });
      case "superseded":
        // A newer push to the CI branch replaced this run: not a failure. Start the attempt again on the current main.
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub cancelled the CI run for ${prep.commit.slice(0, 12)} because a newer run on the same branch (${o.newerSha.slice(0, 12)}) replaced it. No test failed; the merge starts again. Nothing to do.` });
        return { outcome: "lock_wait", delivered: null, detail: { status: "ci_superseded", newerSha: o.newerSha } };
      case "cancelled": {
        const what = o.runs.join(", ") || "the CI run";
        // BOS-1873: owner-first: re-running the run is done on GitHub, which only the owner can reach.
        await checkStuck(t, "GitHub CI", `was cancelled on GitHub (${what})${o.rerunTried ? ", and cancelled again after one re-run" : "; Boss Man's token couldn't re-run it (it needs Actions: Read and write)"}. No test failed. Open the run on GitHub and re-run it, then choose "${CHECK_AGAIN}"`, "", { tier: "owner" });
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: GitHub cancelled the run (${what}); no test failed. It's in your Decisions.` });
        return { outcome: "check_stuck", delivered: null, detail: { ci: "cancelled", runs: o.runs } };
      }
      case "timed_out": {
        // BOS-3114: a job cut off at its timeout-minutes. GitHub calls it "cancelled"; the card says what really happened.
        const what = timedOutJobs(o.jobs);
        const links = o.jobs.map((j) => j.url).filter(Boolean);
        const where = links.length ? ` (${links.join(", ")})` : "";
        if (o.rerunTried) {
          // Twice over the limit: the job is slower than its limit allows, which a third re-run won't change. CEO first.
          await checkStuck(t, "GitHub CI", `ran out of time on GitHub twice: ${what} was reached on the first run and again on its one re-run${where}. No test failed; the job took longer than its limit allows. Raise the job's timeout-minutes in the repo's GitHub workflow file or find what made it slow, then choose "${CHECK_AGAIN}"`, "");
        } else {
          // BOS-1873: owner-first: the token's permission is the owner's to change on GitHub.
          await checkStuck(t, "GitHub CI", `ran out of time on GitHub: ${what} was reached${where}, and Boss Man's token couldn't re-run it (it needs Actions: Read and write). No test failed. Open the run on GitHub and re-run it, then choose "${CHECK_AGAIN}"`, "", { tier: "owner" });
        }
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `Not merged: GitHub CI ran out of time (${what})${o.rerunTried ? " on its first run and on its one re-run" : ""}; no test failed. ${o.rerunTried ? "The merge card is with the CEO first." : "It's in your Decisions."}` });
        return { outcome: "check_stuck", delivered: null, detail: { ci: "timed_out", jobs: o.jobs.map((j) => ({ name: j.name, limitMinutes: j.limitMinutes ?? null })) } };
      }
      case "paused":
        return ciPaused(o.said);
      case "refused":
        return ciCard("access", o.message);
      case "error":
        return ciCard("error", o.message);
      case "failed": {
        startCiWaiters();
        const found = await deps.gitHosts!.failures(resolvedCi!.cfg, resolvedCi!.token, o.status.failed).catch(() => []);
        if (o.status.billing || found.some((f) => f.billing)) return ciCard("billing", o.status.failed.map((r) => r.name).join(", ") || "jobs not started");
        const jobs = o.status.failed.map((r) => r.name);
        const listed = found.length ? found : o.status.failed.map((run) => ({ run, lines: [] as string[] }));
        // The agent can't read GitHub's logs and never holds the token, so the server reads each failed job's log (BOS-1667).
        const logs = new Map<number, string[]>();
        for (const f of listed.slice(0, 5)) if (f.run.id) logs.set(f.run.id, await deps.gitHosts!.jobLogBlock(resolvedCi!.cfg, resolvedCi!.token, f.run.id));
        const body = listed.length
          ? listed
              .map((f) => {
                const log = logs.get(f.run.id);
                return `- ${f.run.name}${f.run.url ? ` (${f.run.url})` : ""}${f.lines.length ? `\n${f.lines.map((l) => `  - ${l}`).join("\n")}` : ""}${log ? `\n  Log lines (secrets redacted):\n${log.map((l) => `  > ${l}`).join("\n")}` : ""}`;
              })
              .join("\n")
          : "- the workflow failed before any job ran; open the commit's checks on GitHub";
        // As for the gate's own check (checkFailed, BOS-1173): a merge-check fix marked, or a waits-on link added, while
        // CI ran means the failure is main's until that fix is in force (BOS-1643). The throw ends the attempt held, the
        // way checkFailed's does: ciVerdict is awaited inside alongsideCi, so it reaches the landing. BOS-3747: a same-file
        // ordering link (the overlap hold's) doesn't hold it: the failure is the branch's, so it goes back.
        const waiting = await holdForWaits(ticketId, { afterFailure: true });
        if (waiting) throw waiting;
        // BOS-3247: the same GitHub job and step failing on other tickets (and not changed by this branch) is one fault for the
        // infra engineer; this ticket is held on it instead of going back. The first failed job names it; a main-CI failure with
        // the same workflow, job and step joins the fault (main-ci.ts).
        const firstFailed = listed[0];
        const ciFacts = firstFailed
          ? {
              workflow: firstFailed.run.workflow,
              job: firstFailed.run.name,
              step: firstFailed.run.step,
              test: firstFailed.lines.find((l) => !/^failed at step/i.test(l)) ?? null,
              paths: "paths" in firstFailed ? (firstFailed.paths as string[] | null) : null,
              lines: [...firstFailed.lines, ...(logs.get(firstFailed.run.id) ?? [])],
            }
          : null;
        const signature = ciFacts ? ciSignature(ciFacts) : null;
        if (ciFacts) {
          const shared = await holdForSharedFailure(ticketId, { ...ciFailureKey(ciFacts), source: "github_ci", signature });
          if (shared) throw shared;
        }
        // BOS-3671: a failure whose cause was found before says so in one line; with no record the message is as before.
        const known = await matchKnownFailure(db, t.companyId, signature);
        await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: "ci", passed: false, detail: (jobs.join(", ") || "workflow failed").slice(0, 500) });
        await keepBounce(ciBounceRecord({ commit: prep.commit, target: defaultBranch, body }));
        const loop = await deps.loops.failure({ companyId: t.companyId, ticketId, agentId: t.assigneeAgentId, text: body, what: "GitHub CI" });
        // BOS-1733: what the gate tried before sending it back.
        const tried = o.retried
          ? "\n\nIt failed on GitHub twice: once, then again after Boss Man re-ran the failed jobs, so it isn't a one-off."
          : o.why
            ? `\n\nBoss Man didn't ask GitHub for a retry: ${o.why}.${o.gateOutput ? `\n\nBoss Man's re-run on the merge commit, last output:\n${o.gateOutput}` : ""}`
            : "";
        const delivered = await sendBack(
          `The review was approved, but GitHub CI failed on the merge of your branch with ${defaultBranch} (commit ${prep.commit.slice(0, 12)}), so it can't be merged yet. Failed:\n${body}${tried}${known ? `\n\n${seenBeforeLine(known)}` : ""}\n\nFix it on your branch (merge origin/${defaultBranch} in if the failure comes from the two together), run the checks${verifyCommand ? ` (\`${verifyCommand}\`)` : ""}, commit, then move the ticket back to review.${loop.circular ? DIFFERENT_APPROACH(loop.count) : ""}`,
          "ci failed",
          `GitHub CI failed on commit ${prep.commit.slice(0, 12)} (${jobs.join(", ") || "workflow failed before any job ran"})`,
          `GitHub CI failed on commit ${prep.commit.slice(0, 12)} (${jobs.join(", ") || "workflow failed before any job ran"})`,
        );
        return { outcome: "verify_failed", delivered, detail: { ci: "failed", jobs } };
      }
    }
  };
  /**
   * BOS-2360: a merge-train member lands on the GitHub pass of a ticket behind it (`by`, on commit `byCommit`), whose stacked
   * tree holds this change. Its own run was stopped (and cancelled) or had failed (`failed`, after the gate's flake handling).
   * The "ci" pass row names the covering commit; the passed trees get only trees GitHub really ran. A failure that a pass
   * behind it covers is a one-off: the files GitHub named go to the CEO's flaky-test tickets, as after a passed retry.
   */
  const ciCovered = async (prep: { commit: string; tree: string }, cover: { by: string; byRef: string; byCommit: string }, failed: Extract<CiOutcome, { kind: "failed" }> | null) => {
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: prep.commit, kind: "ci", passed: true, detail: `covered by ${cover.byCommit}` });
    await lineEvent(db, t, { event: "ci_covered", by: cover.by, commit: cover.byCommit, ...(failed ? { failed: true } : {}) });
    const sha = cover.byCommit.slice(0, 12);
    // A pass behind arrived while GitHub's one retry of this commit's flaky tests was still going: they failed once on
    // GitHub and passed at the gate, so they are a one-off the CEO hears about, as after a passed retry.
    const retried = retriedFlaky.get(prep.commit) ?? [];
    if (!failed && retried.length) {
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI failed once in ${retried.join(", ")} on ${prep.commit.slice(0, 12)}; while its retry ran, GitHub CI passed on ${sha}, the merge of ${cover.byRef} stacked on this one, which holds this change: a one-off failure, so it lands. Boss Man told the CEO about the flaky test. Nothing to do.` });
      await reportFlaky(retried, undefined, prep.commit).catch(() => undefined);
    } else if (!failed) {
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI passed on ${sha}, the merge of ${cover.byRef} stacked on this one in the merge queue, so this change passed GitHub there and lands without waiting for its own run. Nothing to do.` });
    } else {
      const found = await deps.gitHosts!.failures(resolvedCi!.cfg, resolvedCi!.token, failed.status.failed).catch(() => []);
      const named = namedTestFiles(failed.status.failed.map((run) => ({ job: run.name, paths: found.find((f) => f.run === run)?.paths ?? null })));
      const jobs = failed.status.failed.map((r) => r.name).join(", ") || "the workflow";
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_ci", summary: `GitHub CI failed in ${jobs} on ${prep.commit.slice(0, 12)}, but passed on ${sha}, the merge of ${cover.byRef} stacked on this one, which holds this change: a one-off failure, so it lands.${named.files.length ? " Boss Man told the CEO about the flaky test." : ""} Nothing to do.` });
      if (named.files.length) await reportFlaky(named.files, failed.status.failed[0]?.url || undefined, prep.commit).catch(() => undefined);
    }
    startCiWaiters();
  };
  /** BOS-2301: why the gate's own side ended the attempt, in a few words for the ticket (cancelAbandoned). */
  const stopWhy = (r: object): string => {
    switch ((r as { status?: string }).status) {
      case "refreshed":
        return "main changed, so the merge was rebuilt on it";
      case "left_review":
        return "the ticket left review";
      case "check_failed":
        return "Boss Man's own merge check failed";
      case "early":
        return "Boss Man's own check ended the merge attempt";
      case "job_stuck":
        return "Boss Man's own merge check couldn't finish";
      case "job_superseded":
        return "a newer check of this ticket replaced it";
      case "branch_moved":
        return "the branch got a new commit";
      case "handed_over":
        return "another copy of the server took over";
      default:
        return "the merge attempt ended";
    }
  };
  // The gate's own check and the CI wait side by side. Whichever ends the attempt first (a failure) stops the other;
  // its later result is dropped, so the ticket is never sent back twice.
  // BOS-4239: with `started` (a queued merge check), nothing is pushed to GitHub until a runner takes that check (or it passed
  // on a reused job): a check that waits for a slot may be refreshed onto a newer main first (BOS-1820), and each refresh used
  // to cost a push whose run was then thrown away. A stop meanwhile (the refresh, a failure, the ticket leaving) pushes nothing.
  const alongsideCi = async <O extends object>(prep: { commit: string; tree: string; targetSha: string }, own: (stop: CiStop) => Promise<O | null>, started?: { started: boolean }): Promise<O | Early | null> => {
    if (!(await ciNow())) return own({ stopped: false });
    const ciStop = createCiStop();
    const ownStop: CiStop = {
      stopped: false,
      get undecided() {
        return ciStop.undecided;
      },
    };
    const ownP = own(ownStop).then(
      (r) => {
        if (r) {
          ciStop.why ??= stopWhy(r);
          ciStop.stopped = true;
        } else if (!ciStop.stopped) {
          // BOS-3542: the gate's own check passed; GitHub has CI_AFTER_GATE_PASS_MS from now (publishAndWait reads it).
          ciStop.ownPassedAt = Date.now();
        }
        return r;
      },
      (e: unknown) => {
        // The gate's own check threw (the runner went away): stop the CI poll too, or it holds this landing for up to
        // the CI ceiling before the error reaches the retry.
        ciStop.why ??= `the merge attempt stopped: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
        ciStop.stopped = true;
        throw e;
      },
    );
    const ciP = (async (): Promise<CiOutcome> => {
      while (started && !started.started && !ciStop.stopped && ciStop.ownPassedAt === undefined) await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
      if (started && ciStop.stopped) return { kind: "stopped" };
      return publishAndWait(prep, ciStop);
    })().then((o) => {
      if (ciStops(o)) ownStop.stopped = true;
      return o;
    });
    // BOS-3542: while GitHub's run is awaited, a stop of this merge attempt (the CEO's or the owner's cancel, or the ticket leaving
    // review) ends the wait too. The gate's own check polls this by itself; after it has passed nothing else would, and the
    // landing (and its heartbeat) would sit on a GitHub run for as long as GitHub takes. "Stopped" is never a pass: the caller
    // asks leftReview before it pushes. Ends with the wait, so it never outlives the attempt.
    let ciEnded = false;
    void ciP.then(() => (ciEnded = true), () => (ciEnded = true));
    void (async () => {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, CHECK_JOB_POLL_MS));
        if (ciEnded || ciStop.stopped) return;
        if (await leftReview().catch(() => false)) {
          ciStop.why ??= (await inReview().catch(() => true)) ? STOPPED_WHY : "the ticket left review";
          ciStop.stopped = true;
          return;
        }
        // BOS-4325: the project's GitHub CI setting left "Every merge" mid-wait: stop only the CI wait, not Boss Man's own check.
        if (!(await ciWantedNow())) {
          ciStop.disabled = true;
          ciStop.stopped = true;
          return;
        }
      }
    })();
    const first = await new Promise<"both" | "ci">((resolve) => {
      let n = 0;
      const one = () => void (++n === 2 && resolve("both"));
      ownP.then(one, () => {
        ciP.catch(() => undefined);
        resolve("both");
      });
      ciP.then((o) => (ciStops(o) ? resolve("ci") : one()), one);
    });
    if (first === "ci") {
      ownP.catch(() => undefined);
      const v = await ciVerdict(await ciP, prep);
      return v ? { status: "early", result: v } : null;
    }
    const r = await ownP;
    if (r) {
      // BOS-1820: a refreshed merge publishes a new commit to the same CI branch next. Wait for the old wait to end (it
      // sees the stop and deletes the branch) so that delete can't land after the new push.
      if ((r as { status?: string }).status === "refreshed") await ciP.catch(() => undefined);
      else ciP.catch(() => undefined);
      return r;
    }
    const v = await ciVerdict(await ciP, prep);
    return v ? { status: "early", result: v } : null;
  };

  // The project's checks on the branch, through the in-process gate, for a merge the check queue doesn't take: a pull-request
  // landing (BOS-1503 retired legacy check mode, so every other merge with checks is a queued job). Without CI they run here,
  // before the merge; with CI they run inside the split merge, beside the CI wait. BOS-4700: the runner checks a.checkCommit in a
  // fresh clone, fenced where it can fence, as a queued job. A runner without "verify-commit" would run the check in the
  // ticket's own copy, which the agent writes, so it is never asked: the merge waits for the runner update.
  // Each ask is a clone of its own, so the project check and the deeper one go as one command, as in a queued job.
  const unqueuedChecks = async (stop: CiStop): Promise<LandOnceResult | null> => {
  let tooOld = false;
  for (const command of serverChecks ? [] : checkCommands(a)) {
    const both = command === a.combinedCommand; // two checks in one ask: each keeps the time it had by itself
    await touch();
    // Through the gate: at most N checks run at once. A runner that doesn't answer counts as an infra failure too.
    const runCheck = (alone: boolean) =>
      whileActive(() => {
        phases.set(ticketId, "queued");
        return timedCheck(named(command), "gate", (w) => gate.run(checkPrio, alone, w), checkVerdict, () => {
          phases.set(ticketId, "checking");
          return (async () => {
            const scanList = await scanListWarning.forScan();
            await runnerBack(); // what it can do is only known once it is connected
            tooOld = !deps.runners.can(runner.id, "verify-commit");
            if (tooOld) throw new Error("the runner is too old to run this check safely");
            return ask<VerifyResult>((requestId) => ({ type: "workspace.verify", requestId, projectId: t.projectId, ticketId, command, ...(a.checkCommit ? { commit: a.checkCommit } : {}), ...(both ? { timeoutMs: 2 * VERIFY_TIMEOUT_MS } : {}), ...(scanList ? { scanList } : {}) }), VERIFY_ASK_TIMEOUT_MS + (both ? VERIFY_TIMEOUT_MS : 0));
          })().catch((err: Error): VerifyResult & { noAnswer: true } => {
            // The runner went away mid-check: land() runs the merge again once it is back, without using the check retries.
            if (err instanceof RunnerGone) throw err;
            return { ok: false, exitCode: null, timedOut: false, output: err.message, ms: 0, noAnswer: true };
          });
        });
      });
    let v = await runCheck(false);
    // CI failed while this ran (BOS-1070): CI's send-back is the one the agent gets.
    if (stop.stopped) return null;
    // Killed, out of memory, timed out or no answer: the host was cut off, not the work. Run it again by itself,
    // keeping the ticket's place, before any card appears (BOS-446). The lock wait has its own retries in land().
    for (let retry = 1; !v.ok && !tooOld && !checkWaitedForLock(v); retry++) {
      const why: InfraCause | null = (v as { noAnswer?: boolean }).noAnswer ? "no_answer" : checkNeverFinished(v);
      if (!why || retry > INFRA_RETRY_ATTEMPTS) break;
      const pause = INFRA_RETRY_BASE_MS * 2 ** (retry - 1);
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `The merge check ${INFRA_CAUSE_TEXT[why](v.ms)} before it finished; running it again (try ${retry} of ${INFRA_RETRY_ATTEMPTS}, in ${Math.max(1, Math.round(pause / 1000))}s${retry === INFRA_RETRY_ATTEMPTS ? ", on its own" : ""}). Nothing to do.` });
      await whileActive(() => new Promise((resolve) => setTimeout(resolve, pause)));
      const [now] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
      if (now?.state !== "review") return { outcome: "check_stuck", delivered: null, detail: { note: "The ticket left review while the merge check waited, so it was not retried." } };
      v = await runCheck(retry === INFRA_RETRY_ATTEMPTS);
      if (stop.stopped) return null;
    }
    if (tooOld) {
      const update = "Settings → Server and runner → Updates → Build and update runners";
      await checkStuck(t, named(command), `was not started: the runner is older than the safe way to check a pull request. Update it (${update}), then run the check again`, "", {
        question: `"${t.title}": its pull request waits for a runner update. The runner in use is too old to check a pull request's code in a clean copy, so the check \`${named(command)}\` was not started and nothing was merged. Update the runner (${update}), then choose "${CHECK_AGAIN}". The agent's work is not at fault.`,
      });
      return { outcome: "check_stuck", delivered: null, detail: { note: "The runner is too old to check a pull request's code in a clean copy, so the check was not started. Update the runner, then run the check again." } };
    }
    a.checkCommit = v.commit ?? a.checkCommit;
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: a.checkCommit, kind: kindOf(command), passed: v.ok, detail: v.ok ? null : v.output.slice(-500) });
    if (!v.ok) return checkFailed(named(command), v);
  }
  return null;
  };
  return { ciNow, ciWantedNow, fullCheckNow, hasPushedCi: () => ciPushed, publishAndWait, ciVerdict, alongsideCi, unqueuedChecks, ciCovered, stopWhy };
}

export type CiStepParts = Awaited<ReturnType<typeof ciStep>>;
