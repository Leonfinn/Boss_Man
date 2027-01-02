// The review service's landing start and retry loop (BOS-1904, move 4 of the BOS-1886 split): the CEO's merge retry,
// claiming and starting a landing, land() (which runs landOnce again after a lock wait, a runner restart or a git
// blip), and the merges started again after one lands. Each is a review service method moved out whole: it takes the
// service as `this` (so calls to other methods go through the assembled object, where tests spy on them) and the shared
// context as `ctx`. review.ts keeps one delegate line per method.
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { deepChecks, fullCheckAtGateOn, gatesMerges, githubCiNotUsedLine, type WorkspaceDiff } from "@boss-man/shared";
import { agents, checkJobs, projects, runners, tickets } from "../db/schema.js";
import { MERGE_CANCELLED_CHECK_TEXT } from "./check-queue.js";
import { RunnerGone } from "./runners.js";
import { GIT_RETRY_CARD_NOTE, GIT_RETRY_NOTE, isGitTransportFault } from "./git-transport-fault.js";
import { evaluate, latestRows } from "./review-kinds.js";
import { CHECK_AGAIN, clearCarriedCards, clearMergeCards, raiseMergeStuck } from "./decisions.js";
import { record } from "./activity.js";
import { leftLineSince, lineEvent, recordCancelled, type FailReason } from "./merge-line.js";
import { recordFailedAttempt } from "./merge-failures.js";
import { mainMoved } from "./merge-train.js";
import { foldFromOpenCards } from "./ci-token-pause.js";
import { clearProjectGateFaults, dueGateFaultProbes, noteGateFaultProbe, standingProjectGateFault } from "./gate-fault-hold.js";
import { endHolds, openHold, releaseReadyHolds } from "./review-holds.js";
import { carriedTitles } from "./merge-queue.js";
import { INFRA_RETRY_ATTEMPTS, INFRA_RETRY_BASE_MS, isSignoffPending, landingText, LOCK_RETRY_ATTEMPTS, LOCK_RETRY_BASE_MS, LOCK_RETRY_TEXT, MERGE_ACTIVITY_MS, ReviewError, ReviewHeldError, SETTLE_FREE_TRIES, SignoffPendingError, type LandingStatus, type LandOptions } from "./review-common.js";
import type { ReviewCtx } from "./review-ctx.js";
import type { ReviewSelf } from "./review.js";

/**
 * The CEO starts a fresh merge attempt on an approved ticket the gate refused (BOS-684), the same retry the sweep
 * makes once per server: the whole gate runs again on the connected runner. Only an approved ticket still in review;
 * it never skips the checks (that stays the owner's), and an open sign-off card still holds it (startLanding).
 */
export async function retryMerge(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, input: { byAgentId: string; companyId: string; causedByRunId?: string | null }) {
  const { db, landings, ticketWithRepo, landingStale, ownerSignoffOpen } = ctx;
  const { t } = await ticketWithRepo(ticketId, input.companyId);
  if (t.systemState === "done") throw new ReviewError(409, "That ticket is already done.");
  if (t.systemState !== "review") throw new ReviewError(409, "That ticket isn't in review, so there is no merge to retry.");
  const rows = await latestRows(db, ticketId);
  if (!rows.length || evaluate(rows) !== "passed") throw new ReviewError(409, "That ticket isn't approved yet: every review must pass before a merge can be retried.");
  // Refused before anything is cleared or recorded, so a no-op press leaves the ticket as it was.
  if (landings.get(ticketId)?.state === "running" && !(await landingStale(ticketId))) throw new ReviewError(409, "This ticket is already being checked and merged. If it waits too long, cancel_merge stops that attempt, then retry_merge starts a fresh one.");
  if (await ownerSignoffOpen(ticketId)) throw new ReviewError(409, "The owner's sign-off is open on this ticket; nothing can merge until it is answered.");
  if (await openHold(db, ticketId)) throw new ReviewHeldError();
  // BOS-4262 / BOS-4202: a standing project-wide gate fault pauses every ticket in the project, even one without a hold row yet.
  if (await standingProjectGateFault(db, t.companyId, t.projectId)) {
    throw new ReviewHeldError("The merge queue is paused because of a fault this branch did not cause. This ticket stays approved and merges by itself once merges work again.");
  }
  // BOS-4336: the run id lets another CEO run's retry_merge or cancel_merge list this action as someone else's (merge-control-log.ts).
  await record(db, { companyId: t.companyId, agentId: input.byAgentId, ticketId, kind: "merge_retried", summary: "The CEO started the merge again.", detail: { runId: input.causedByRunId ?? null } });
  // An older merge card no longer describes the state of the ticket: this attempt will raise its own if it fails.
  await clearMergeCards(db, ticketId, { by: "system", note: "Replaced by a new merge attempt the CEO started.", at: new Date().toISOString() });
  return this.startLanding(ticketId, "the CEO (retrying the merge)", input.causedByRunId);
}

export type StoppedMergeCheck = { id: string; was: "queued" | "running" };

/** Plain-language summary of any merge checks stopped by cancelMerge (BOS-4110). */
export function stoppedChecksNote(stopped: StoppedMergeCheck[]): string {
  const running = stopped.some((c) => c.was === "running");
  const queued = stopped.some((c) => c.was === "queued");
  if (running && queued) return "Its running merge check was stopped and the slot freed, and its queued one was cancelled.";
  if (running) return "Its running merge check was stopped and the slot freed.";
  if (queued) return "Its queued merge check was cancelled (none was running).";
  return "No merge check was running or queued.";
}

/**
 * BOS-3542 / BOS-4110: the CEO or the owner stops a merge attempt that is under way on an approved ticket (it waits for a
 * merge slot, a check slot or GitHub CI), so its place in the merge queue is free and nothing behind it or a runner drain
 * waits on it. The ticket stays in review and approved; any queued or running merge check is stopped right away (and its
 * slot freed), the attempt ends from the stored "left" row (merge-line.ts recordCancelled) within about 30 seconds, and
 * retry_merge or the owner's merge button starts a fresh one. It never skips a check, and it stops nothing on GitHub's side.
 * Refused for a ticket with no attempt running, so a press on an idle ticket changes nothing.
 */
export async function cancelMerge(
  this: ReviewSelf,
  ctx: ReviewCtx,
  ticketId: string,
  input: { by: string; byAgentId?: string | null; companyId: string; runId?: string | null },
): Promise<{ stopped: true; stoppedChecks: StoppedMergeCheck[] }> {
  const { db, landings, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId, input.companyId);
  if (t.systemState !== "review") throw new ReviewError(409, "That ticket isn't in review, so it has no merge attempt to stop.");
  if (landings.get(ticketId)?.state !== "running") throw new ReviewError(409, "No merge attempt is running on that ticket, so there is nothing to stop.");
  // Read before the "left" row: the landing polls for that row and may stop its own check first, which must still be reported.
  const before = await liveMergeChecks(db, ticketId).catch(() => []);
  await recordCancelled(db, t, input.by);
  const stoppedChecks = await stopMergeChecks(ctx, ticketId, before);
  const checkSuffix = stoppedChecks.length ? ` ${stoppedChecksNote(stoppedChecks)}` : "";
  await record(db, { companyId: t.companyId, ...(input.byAgentId ? { agentId: input.byAgentId } : {}), ticketId, kind: "merge_cancelled", summary: `${input.by} stopped the merge attempt, so it gave up its place in the merge queue.${checkSuffix} The ticket is still approved and in review; the merge can be started again.`, detail: { runId: input.runId ?? null } });
  return { stopped: true, stoppedChecks };
}

type LiveMergeCheck = { id: string; state: string };
const liveMergeChecks = (db: ReviewCtx["db"], ticketId: string): Promise<LiveMergeCheck[]> =>
  db.select({ id: checkJobs.id, state: checkJobs.state }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"), inArray(checkJobs.state, ["queued", "running"])));

/**
 * BOS-4110 / BOS-4223: a stopped merge attempt gives up its merge check too, queued or running. The ticket stays in review,
 * so the landing's own left-review cancel (merge-rounds.ts) leaves the job alone: it only cancels a job of a ticket that is
 * out of review, since one back in review gets a new landing that reuses the job. Nothing starts a new landing after a stop,
 * so the job ran on with nobody waiting for it, holding a runner slot and blocking runner updates waiting for checks to drain.
 * A later retry_merge reuses a pass on the same tree as before; only the half-run check is lost. `before` is the live jobs
 * read before the stop was recorded: one the landing cancelled by itself since then is reported too.
 */
async function stopMergeChecks(ctx: ReviewCtx, ticketId: string, before: LiveMergeCheck[]): Promise<StoppedMergeCheck[]> {
  const { db, deps, queue } = ctx;
  const cancel = deps.cancelCheck
    ? (id: string, reason: string) => deps.cancelCheck!(id, reason)
    : queue
      ? (id: string, reason: string) => queue.cancel(id, reason)
      : null;
  if (!cancel) return [];
  const stoppedChecks: StoppedMergeCheck[] = [];
  try {
    const live = await liveMergeChecks(db, ticketId);
    for (const j of [...live, ...before.filter((b) => !live.some((l) => l.id === b.id))]) {
      await cancel(j.id, MERGE_CANCELLED_CHECK_TEXT).catch(() => null);
      // Its state now, not the cancel's answer: the landing may have stopped it a moment sooner, or it may have just finished.
      const [now] = await db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.id, j.id));
      if (now?.state === "cancelled") stoppedChecks.push({ id: j.id, was: j.state === "running" ? "running" : "queued" });
    }
  } catch {
    // Best effort: a job left running still ends by itself or on the orphan sweep.
  }
  return stoppedChecks;
}

/** Claims the ticket's merge marker, so the page shows the merge from its first moment. */
export async function claimLanding(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewer: string): Promise<string> {
  const { landings, phases, beatNow, landingStale } = ctx;
  const existing = landings.get(ticketId);
  if (existing?.state === "running") {
    if (!(await landingStale(ticketId))) throw new ReviewError(409, "This ticket is already being checked and merged.");
    // Only replace the marker we judged stale: another approval may have claimed it while we checked the heartbeat.
    if (landings.get(ticketId) !== existing) throw new ReviewError(409, "This ticket is already being checked and merged.");
    landings.delete(ticketId);
  }
  // Claimed before the first await, so two approvals at the same moment cannot both start a landing.
  const startedAt = new Date().toISOString();
  landings.set(ticketId, { state: "running", startedAt, command: null, startedBy: reviewer });
  phases.delete(ticketId);
  // A ticket can sit in review for hours before its last reviewer approves. Count the merge itself as
  // activity now, so the very first poll of a fresh merge is never judged stale from that quiet spell.
  await beatNow(ticketId);
  return startedAt;
}

/**
 * Lands and waits, as land() does (a sign-off card's answer still finishes the merge before it returns),
 * but keeps the running marker for as long as it takes so every page shows the merge in flight.
 */
export async function landVisible(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewer: string, causedByRunId?: string | null, opts?: LandOptions) {
  const { landings } = ctx;
  const startedAt = await this.claimLanding(ticketId, reviewer);
  let ciBranchPass = false;
  try {
    const r = await this.land(ticketId, reviewer, causedByRunId, opts);
    ciBranchPass = !!r.ciBranchPass;
    return r;
  } finally {
    // The ticket page reloads when a running marker goes away; a finished banner comes from startLanding.
    // Only our own marker (BOS-1769): a landing that outlived its pass through the line must not clear the one that replaced it.
    const m = landings.get(ticketId);
    if (m?.state === "running" && m.startedAt === startedAt) landings.delete(ticketId);
    // BOS-4242: ask for the CI branch delete pass only after the landing is no longer "running" and its merged riders are closed.
    if (ciBranchPass) void this.ciBranchPass()?.catch(() => undefined);
    void this.afterLandingSweep(ticketId);
  }
}

/** BOS-1645: after every merge attempt, look at main for a merge that was pushed but not recorded (this one's included). */
export async function afterLandingSweep(this: ReviewSelf, ctx: ReviewCtx, ticketId: string) {
  const { db } = ctx;
  const [t] = await db.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)).catch(() => []);
  if (t) await this.recordMissedMerges(t.projectId).catch(() => undefined);
}

/** Runs land() without holding the request (the check can take minutes); the outcome is kept for the page to poll. */
export async function startLanding(this: ReviewSelf, rctx: ReviewCtx, ticketId: string, reviewer: string, causedByRunId?: string | null, opts?: LandOptions): Promise<LandingStatus> {
  // The shared context is `rctx` here, not `ctx`: the body's own `ctx` (the ticket and its repo) keeps the name it had in review.ts.
  const { db, landings, ticketWithRepo, mergeStuck, refuseIfHeld } = rctx;
  // Nothing can merge while the owner's sign-off card is open (BOS-471), a reviewer holds the merge (BOS-808), a
  // card holds it or it waits on another ticket (BOS-1173): refuse before claiming the landing, so a press cannot
  // leave a retry marker or a retry card behind for a ticket that is simply waiting.
  await refuseIfHeld(ticketId, opts?.gateFaultProbe ? { bypassFaultCardId: opts.gateFaultProbe } : undefined);
  const startedAt = await this.claimLanding(ticketId, reviewer);
  let ctx: Awaited<ReturnType<typeof ticketWithRepo>>;
  try {
    ctx = await ticketWithRepo(ticketId);
  } catch (err) {
    landings.delete(ticketId);
    // Waiting on the sign-off is not a failure: no trail, no card (BOS-471).
    if (isSignoffPending(err)) throw err;
    // The approval is already recorded: leave a trail and a card, as land() does, so the ticket is not silently stuck.
    const message = err instanceof Error ? err.message : String(err);
    const [row] = await db.select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
    if (row) {
      await record(db, { companyId: row.companyId, ticketId, kind: "merge_failed", summary: `Approved, but the merge couldn't start: ${message}` });
      await mergeStuck(row, message);
    }
    throw err;
  }
  const { t, defaultBranch, verifyCommand, deepVerifyCommand, repoUrl, githubCi, gitHost } = ctx;
  const command = repoUrl ? ([verifyCommand, deepChecks(t.risk) || fullCheckAtGateOn(gitHost, githubCi) ? deepVerifyCommand : null].filter(Boolean) as string[]).join(" && ") || null : null;
  const running: LandingStatus = { state: "running", startedAt, command, startedBy: reviewer };
  landings.set(ticketId, running);
  void (async () => {
    let text: string;
    let outcome = "failed";
    let url: string | null = null;
    let ciBranchPass = false;
    try {
      const r = await this.land(ticketId, reviewer, causedByRunId, opts);
      ciBranchPass = !!r.ciBranchPass;
      const [a] = t.assigneeAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, t.assigneeAgentId)) : [];
      outcome = r.outcome;
      url = (r.detail as { url?: string | null } | undefined)?.url ?? null;
      text = landingText(r, { branch: defaultBranch, assignee: a?.name ?? null });
      // BOS-4243: a merge that went ahead without GitHub's run because of the project's setting says so, and why.
      // The setting is read again here: the owner may have changed it while this merge waited, and the line names the mode in force at the end.
      if (r.outcome === "merged" && ctx.landing !== "pull_request" && ctx.gitHost === "github") {
        const [live] = await db.select({ value: projects.githubCi }).from(projects).where(eq(projects.id, t.projectId)).catch(() => []);
        const finalMode = live ? live.value : githubCi;
        if (!gatesMerges(finalMode)) text = `${text} ${githubCiNotUsedLine(finalMode)}`;
        else if (!gatesMerges(githubCi)) text = `${text} ${githubCiNotUsedLine(githubCi)}`;
      }
    } catch (err) {
      // A hold found mid-merge (a merge-check fix, waits-on link, holding card, reviewer hold, pending check, or open
      // owner sign-off card added while the check or CI ran, BOS-1173/1643/3888/3925) is a wait, not a failure: say "held"
      // with its own message, as landApproved does for the visible merge.
      if (err instanceof ReviewHeldError || isSignoffPending(err)) {
        outcome = "held";
        text = (err as Error).message;
      } else text = `Approved, but not merged: ${(err as Error).message}`;
    }
    // Only over our own marker (BOS-1769): a newer landing that replaced this one keeps showing as running.
    if (landings.get(ticketId) === running) landings.set(ticketId, { state: "finished", outcome, text, url, finishedAt: new Date().toISOString() });
    // BOS-4242: ask for the CI branch delete pass only after the landing is no longer "running" and its merged riders are closed.
    if (ciBranchPass) void this.ciBranchPass()?.catch(() => undefined);
    await this.afterLandingSweep(ticketId);
  })();
  return running;
}

/**
 * What approval does (R46, R47). Without a repo the ticket is simply done. With one, the
 * project's check runs in the worktree, then the branch is merged into the project's
 * default branch, and the merge closes the ticket. A failed check, a conflict or
 * uncommitted work sends the ticket back to the agent with what to do.
 */
export async function land(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewer: string, causedByRunId?: string | null, opts?: LandOptions): Promise<{ outcome: "done" | "merged" | "pull_request" | "empty" | "verify_failed" | "check_stuck" | "lock_wait" | "conflicts" | "uncommitted" | "carried" | "migration_journal" | "branch_changed"; delivered: string | null; detail?: unknown; ciBranchPass?: boolean }> {
  const { db, deps, phases, beatNow, ticketWithRepo, tellCeo, mergeStuck, checkStuck, setGitNote } = ctx;
  // BOS-1769: this landing's pass through the line began now; once the ticket leaves review after this, the landing is over.
  const begun = new Date();
  const [lineRow] = await db.select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId));
  // An adopted merge (BOS-1371) carries on a check already running: it is not a new attempt.
  if (lineRow && !opts?.adopt) await lineEvent(db, lineRow, { event: "attempt", by: reviewer.slice(0, 200) });
  // BOS-1461: a merge attempt that does not land leaves an attempt_failed row with its reason.
  const failed = async (reason: FailReason, detail?: unknown, note?: string) => {
    if (!lineRow) return;
    const jobId = (detail as { keptLog?: { jobId?: unknown } } | null | undefined)?.keptLog?.jobId;
    // BOS-1860: a network blip the merge retries by itself raises no "Merges keep failing" alert; only a second failure counts.
    await recordFailedAttempt(db, reason === "git_transport_retried" ? {} : { fault: deps.fault }, lineRow, reason, typeof jobId === "string" ? jobId : undefined, note);
  };
  // BOS-1860: one retry by itself when a push or fetch to the git host failed on the network. gitTwice: it failed again.
  // BOS-3192: the one retry is per landing, shared with the merge train's in-place retry (ctx.gitRetried), which keeps
  // the seat; a fault the train already retried counts here as the second one.
  const { gitRetried } = ctx;
  gitRetried.delete(ticketId);
  let gitTwice = false;
  // An earlier attempt's "retrying" or "card is with the CEO" flag on the note no longer says what is happening.
  await setGitNote(ticketId, null, [GIT_RETRY_NOTE, GIT_RETRY_CARD_NOTE]).catch(() => undefined);
  try {
    // A merge check that only waited too long for the shared lock is queued again, with a longer pause each time.
    // The ticket stays in review; the pause counts as activity so the unmerged-approvals sweep leaves it alone.
    let goneTries = 0;
    let settleTries = 0;
    for (let attempt = 1; ; attempt++) {
      let r: Awaited<ReturnType<typeof this.landOnce>> | { outcome: "runner_gone"; delivered: null; detail: { message: string } };
      try {
        r = await this.landOnce(ticketId, reviewer, causedByRunId, opts, begun);
      } catch (err) {
        if (!(err instanceof RunnerGone)) {
          const message = err instanceof Error ? err.message : String(err);
          const transport = !isSignoffPending(err) && !(err instanceof ReviewHeldError) && isGitTransportFault(message);
          // A copy no longer in charge retries nothing: the outer catch hands it to the server now in charge (DR-026).
          if (transport && !gitRetried.has(ticketId) && (!deps.isLeader || deps.isLeader())) {
            gitRetried.add(ticketId);
            const { t } = await ticketWithRepo(ticketId);
            await gitRetryWait(ctx, t, message);
            const [now] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
            if (now?.state !== "review" || (await leftLineSince(db, ticketId, begun))) return { outcome: "check_stuck", delivered: null, detail: { note: "The ticket left review while the merge waited to retry after a push/fetch failure, so it was not retried." } };
            if (deps.isLeader && !deps.isLeader()) return { outcome: "check_stuck", delivered: null, detail: { note: "Handed over while the merge waited to retry; the server now in charge restarts it." } };
            attempt--;
            continue;
          }
          if (transport && gitRetried.has(ticketId)) gitTwice = true;
          throw err;
        }
        r = { outcome: "runner_gone", delivered: null, detail: { message: err.message } };
      }
      if (r.outcome === "runner_gone") {
        // The runner restarted or went away under the merge (DR-014): the work is fine. Try again by itself, keeping the place in line.
        const { t } = await ticketWithRepo(ticketId);
        const message = (r.detail as { message: string }).message;
        if (!deps.isLeader || deps.isLeader()) await failed("restart", undefined, message);
        // A copy that is no longer in charge stops quietly (DR-026): the server now in charge starts this merge again, so no retries and no card here.
        if (deps.isLeader && !deps.isLeader()) {
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_failed", summary: "The merge was cut off by the hand-over; the server now in charge starts it again. Nothing to do." });
          return { outcome: "check_stuck", delivered: null, detail: { note: "Cut off by the hand-over; the server now in charge restarts it." } };
        }
        // BOS-2089: a runner that has only just come back is still catching up (its repo lock, the work the restart
        // queued), so a try that fails then is spent waiting, not used up: the card comes only once the runner has
        // been back RUNNER_SETTLE_MS and the merge still fails. SETTLE_FREE_TRIES caps it for a runner that keeps reconnecting.
        const [rn] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
        if (rn && deps.runners.isSettling(rn.id) && settleTries < SETTLE_FREE_TRIES) settleTries++;
        else goneTries++;
        if (goneTries > INFRA_RETRY_ATTEMPTS) {
          await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `The runner kept going away under the merge (${message}); the merge card is with the CEO first.` });
          await checkStuck(t, "the merge", "was cut off because the runner restarted or went away", message);
          return { outcome: "check_stuck", delivered: null, detail: r.detail };
        }
        const pause = INFRA_RETRY_BASE_MS * 2 ** Math.min(goneTries + settleTries - 1, 2);
        const tryText = goneTries === 0 ? "the runner has only just come back, so this try isn't counted" : `try ${goneTries} of ${INFRA_RETRY_ATTEMPTS}`;
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `Runner restarted: the merge was cut off (${message}); running it again (${tryText}, in ${Math.max(1, Math.round(pause / 1000))}s). Nothing to do.` });
        phases.set(ticketId, "waiting_to_retry");
        const beat = setInterval(() => void beatNow(ticketId).catch(() => undefined), MERGE_ACTIVITY_MS);
        beat.unref?.();
        try {
          await new Promise((resolve) => setTimeout(resolve, pause));
        } finally {
          clearInterval(beat);
        }
        const [now] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
        if (now?.state !== "review" || (await leftLineSince(db, ticketId, begun))) return { outcome: "check_stuck", delivered: null, detail: { note: "The ticket left review while the merge waited, so it was not retried." } };
        if (deps.isLeader && !deps.isLeader()) return { outcome: "check_stuck", delivered: null, detail: { note: "Handed over while the merge waited; the server now in charge restarts it." } };
        attempt--;
        continue;
      }
      // BOS-4262: the probe's own hold ends with the landing that went through.
      if ((r.outcome === "merged" || r.outcome === "pull_request") && opts?.gateFaultProbe) await endHolds(db, ticketId, "Boss Man").catch(() => undefined);
      if ((r.outcome === "merged" || r.outcome === "pull_request") && lineRow) await clearUnmadeGateFaults(ctx, ticketId, lineRow, r.outcome).catch(() => undefined);
      if (r.outcome === "pull_request") void this.releaseHolds().catch(() => undefined);
      if (r.outcome === "merged") {
        // BOS-1515 (B2): main moved, so tickets waiting in this project's merge train try a merge on main again.
        if (lineRow) mainMoved(lineRow.projectId);
        void this.retryHeldBy(ticketId).catch(() => undefined);
        // Approved work held on this ticket goes on once it is live too (BOS-1173); the sweep catches a later go-live.
        void this.releaseHolds().catch(() => undefined);
      }
      if (r.outcome === "verify_failed") await failed("check_failed", r.detail);
      else if (r.outcome === "conflicts") await failed("conflict");
      else if (r.outcome === "uncommitted" || r.outcome === "migration_journal" || r.outcome === "branch_changed" || r.outcome === "empty") {
        const d = r.detail as { why?: unknown; pinned?: unknown } | undefined;
        const note = r.outcome === "branch_changed" && (d?.why === "approved_heads_differ" || d?.pinned === "") ? "approved_heads_differ" : r.outcome;
        await failed("landing_refused", r.detail, note);
      }
      // A stuck check is a gate fault; the quiet stops (left review, handed over) carry a `note` and are not failures.
      else if (r.outcome === "check_stuck" && !(r.detail as { note?: unknown } | undefined)?.note) await failed("gate_fault", r.detail);
      // A lock wait is retried by itself and is no failure until it gives up; a main that moved is one each time.
      else if (r.outcome === "lock_wait" && (r.detail as { status?: string } | undefined)?.status === "main_moved") await failed("main_moved");
      else if (r.outcome === "lock_wait" && attempt >= LOCK_RETRY_ATTEMPTS) await failed("lock_timeout");
      if (r.outcome !== "lock_wait") return r;
      // BOS-1752: a copy no longer in charge retries nothing; the server now in charge restarts this merge (DR-026).
      if (deps.isLeader && !deps.isLeader()) return { outcome: "check_stuck", delivered: null, detail: { note: "Handed over while the merge waited; the server now in charge restarts it." } };
      const { t } = await ticketWithRepo(ticketId);
      // A main_moved lock wait carries only { status } (no command or output): BOS-1604 crashed here with "reading 'slice'".
      const d = r.detail as { command?: string; output?: string; status?: string } | undefined;
      // BOS-3542: the merge gave up on GitHub CI and tries once more (ciStep's giveUp wrote the activity line, and it allows one
      // such retry), after the same pause as any wait. It is not a lock wait: no lock text, no lock-wait card.
      const ciGaveUp = d?.status === "ci_gave_up";
      if (attempt >= LOCK_RETRY_ATTEMPTS && !ciGaveUp) {
        const moved = d?.status === "main_moved";
        await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: moved ? `The merge gave up after ${attempt} tries: main kept moving before it could land; it's in your Decisions.` : `Merge check gave up waiting for the lock after ${attempt} tries; the merge card is with the CEO first.` });
        await checkStuck(t, d?.command ?? "the merge", moved ? "kept finding that main had moved before it could land" : "kept waiting for the shared lock, which other checks held", d?.output ?? "");
        return { outcome: "check_stuck", delivered: null, detail: r.detail };
      }
      const pause = ciGaveUp ? LOCK_RETRY_BASE_MS : LOCK_RETRY_BASE_MS * 2 ** (attempt - 1);
      if (!ciGaveUp) await record(db, { companyId: t.companyId, ticketId, kind: "merge_check_lock_wait", summary: `${LOCK_RETRY_TEXT} (try ${attempt} of ${LOCK_RETRY_ATTEMPTS}, next in ${Math.max(1, Math.round(pause / 60_000))} min). Nothing failed; no need to run it by hand.` });
      const beat = setInterval(() => void beatNow(ticketId).catch(() => undefined), MERGE_ACTIVITY_MS);
      beat.unref?.();
      try {
        await new Promise((resolve) => setTimeout(resolve, pause));
      } finally {
        clearInterval(beat);
      }
      // Approval can be withdrawn while we wait: don't merge something no longer in review.
      const [now] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
      if (now?.state !== "review" || (await leftLineSince(db, ticketId, begun))) return { outcome: "check_stuck", delivered: null, detail: { note: "The ticket left review while the merge check waited, so it was not retried." } };
      if (deps.isLeader && !deps.isLeader()) return { outcome: "check_stuck", delivered: null, detail: { note: "Handed over while the merge waited; the server now in charge restarts it." } };
    }
  } catch (caught) {
    const err = caught instanceof Error ? caught : new Error(String(caught));
    // Any failure counts, not only ReviewError: a database or git exception would otherwise leave an approved ticket with no record and no card.
    // The approval is already recorded, so nothing else would move the ticket: say so on it and ask the owner as well.
    const [t] = await db.select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
    if (!t) throw err;
    // A sign-off that arrived while the merge ran is the owner's next answer, not a failed merge: no card (BOS-471).
    if (isSignoffPending(err)) {
      const decisionId = err instanceof SignoffPendingError ? err.decisionId : undefined;
      await lineEvent(db, t, { event: "hold_started", hold: "sign_off", ...(decisionId ? { decisionId } : {}) });
      throw err;
    }
    // A reviewer's hold (BOS-808) is a wait too: no failure trail, no merge card.
    if (err instanceof ReviewHeldError) throw err;
    // Handed over mid-merge (a deploy swapped the server copies): the copy now in charge tries again by itself.
    if (deps.isLeader && !deps.isLeader()) {
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_failed", summary: `The merge was cut off when the server handed over (${err.message}); the server now in charge will try again.` });
      throw err;
    }
    if (gitTwice) {
      // BOS-1860: the retry after a push/fetch failure failed on the network too. One merge card, on the CEO's rung of the
      // alert ladder (the CEO retries gate faults first); it reaches the owner only if the CEO hasn't settled it in time.
      await failed("git_transport", undefined, err.message);
      const raised = await raiseMergeStuck(db, t, `it couldn't reach the git host twice, 30 s apart: ${err.message}`, { ceoFirst: { why: "a push or fetch to the git host failed twice; the CEO retries gate faults first" } });
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_failed", summary: `Approved, but the merge couldn't reach the git host twice (${err.message.slice(0, 300)}); a merge card is with the ${raised[0]?.ceoFirst ? "CEO" : "owner"}.` });
      await setGitNote(ticketId, GIT_RETRY_CARD_NOTE).catch(() => undefined);
      if (raised[0]?.ceoFirst) await tellCeo(t, "decision", `"${t.title}" was approved, but its merge couldn't reach the git host twice, 30 s apart (a network fault, not the agent's work). The merge card is yours first: check githubstatus.com or the runner's network, then answer "${CHECK_AGAIN}" on card ${raised[0]!.id} once the git host answers again.`).catch(() => undefined);
      throw err;
    }
    // BOS-4262: a gate fault no branch caused (refused push to the git host, runner disk/memory fault) stops the merge
    // queue once under one shared-fault card instead of raising a per-ticket merge-stuck card. Record the attempt_failed
    // row without feeding merge-failures so repeated probes never raise a second card on top of the shared-gate-fault card.
    const gateHeld = ctx.holdForGateFault ? await ctx.holdForGateFault(ticketId, err.message) : null;
    if (gateHeld) {
      if (lineRow) await recordFailedAttempt(db, {}, lineRow, "gate_fault", undefined, err.message);
      throw gateHeld;
    }
    await failed("gate_fault", undefined, err.message);
    await record(db, { companyId: t.companyId, ticketId, kind: "merge_failed", summary: `Approved, but the merge couldn't run: ${err.message}` });
    await mergeStuck(t, err.message);
    // Whoever approved still hears why, as before.
    throw err;
  } finally {
    // BOS-2479: the landing is over (merged and recorded, or not): its push no longer holds a runner swap.
    ctx.pushing.delete(ticketId);
    // BOS-1860: the retry is over, whichever way it ended: the note no longer says "retrying". A card's own flag stays.
    if (gitRetried.delete(ticketId)) await setGitNote(ticketId, null, [GIT_RETRY_NOTE]).catch(() => undefined);
  }
}

/**
 * BOS-4262: a push ends only a gate fault of its own kind (merge-rounds.ts, merge-ci-step.ts). A landing that went through
 * also ends a runner-machine fault, and one for a push this project doesn't make, which nothing else could ever prove.
 */
async function clearUnmadeGateFaults(ctx: ReviewCtx, ticketId: string, row: { companyId: string; projectId: string }, outcome: "merged" | "pull_request"): Promise<void> {
  const { db, ticketWithRepo, now } = ctx;
  const repo = await ticketWithRepo(ticketId);
  const publishes = outcome === "merged" && repo.gitHost === "github" && gatesMerges(repo.githubCi);
  await clearProjectGateFaults(db, row.companyId, row.projectId, {
    reason: "A merge went through, so the fault that paused the merge queue has cleared.",
    now: now?.() ?? new Date(),
    by: ticketId,
    only: (f) => f.push === null || (f.push === "ci" && !publishes) || (outcome === "pull_request" ? f.push === "main" : f.push === "pr"),
  });
}

/**
 * BOS-1860's one retry after a push/fetch failure to the git host, the wait before it: an attempt_failed row that raises no
 * alert, a line on the ticket, the "retrying" note and phase, and INFRA_RETRY_BASE_MS with the landing's heartbeat. land()
 * then runs the whole landing again; the merge train (BOS-3192, merge-rounds.ts gitOnce) repeats only the call that failed,
 * keeping its seat. The caller marks the retry used (ctx.gitRetried) and checks, after it, that the ticket is still in review.
 */
export async function gitRetryWait(ctx: Pick<ReviewCtx, "db" | "phases" | "beatNow" | "setGitNote">, t: { id: string; companyId: string }, message: string): Promise<void> {
  const { db, phases, beatNow, setGitNote } = ctx;
  await recordFailedAttempt(db, {}, t, "git_transport_retried", undefined, message);
  const pause = INFRA_RETRY_BASE_MS;
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "merge_check_lock_wait", summary: `Retrying after a push/fetch failure to the git host (${message.slice(0, 200)}); trying once more in ${Math.max(1, Math.round(pause / 1000))}s. The work is unchanged; nothing to do.` });
  await setGitNote(t.id, GIT_RETRY_NOTE).catch(() => undefined);
  phases.set(t.id, "retrying_git");
  const beat = setInterval(() => void beatNow(t.id).catch(() => undefined), MERGE_ACTIVITY_MS);
  beat.unref?.();
  try {
    await new Promise((resolve) => setTimeout(resolve, pause));
  } finally {
    clearInterval(beat);
  }
}

/**
 * A ticket just merged: start the merge again on every approved ticket the carried-work gate held for it
 * (BOS-733). Without this they sat in review until someone happened to approve again, since the sweep's one
 * retry was long spent. The hold names its tickets by title (kept apart from the sentence, BOS-819), so a
 * same-titled ticket may be retried for nothing; that is harmless, as the gate runs again in full and refuses
 * again if it must.
 */
/**
 * Ends every hold Boss Man releases by itself whose waits are merged and live, and starts those merges again
 * (BOS-1173). Called after a merge and by the sweep, which catches the deploy or runner rebuild that makes a fix live.
 */
export async function releaseHolds(this: ReviewSelf, ctx: ReviewCtx, ticketId?: string): Promise<string[]> {
  const { db, deps, landings, landingStale, now } = ctx;
  if (deps.isLeader && !deps.isLeader()) return [];
  // BOS-4254: merge cards open for a push GitHub refused as the second account being suspended close into the one pause card, and
  // their merges are held on it, before the holds are read. Only the sweep's and a merge's own pass (no ticket named) does this.
  if (!ticketId) await foldFromOpenCards(db);
  const started = await releaseReadyHolds(db, (id) => this.startLanding(id, "Boss Man (what this merge waited on is merged and live)"), ticketId);
  // BOS-4262: probe each standing shared-gate-fault card that is due with one held ticket, a different one each time, so
  // one ticket's own refusal can't keep the merge queue paused and it resumes with no owner step.
  if (!ticketId) {
    const probes = await dueGateFaultProbes(db, now?.() ?? new Date());
    for (const p of probes) {
      // One probe at a time per card: a slow one, whichever ticket it took, is still finding out.
      let probing = false;
      for (const id of p.ticketIds) if (landings.get(id)?.state === "running" && !(await landingStale(id))) probing = true;
      if (probing) continue;
      for (const id of p.ticketIds) {
        const ok = await this.startLanding(id, "Boss Man (checking whether merges work again)", null, { gateFaultProbe: p.cardId }).then(
          () => true,
          (err) => {
            console.debug(`gate-fault probe ${p.cardId} skipped ${id}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
          },
        );
        if (ok) {
          await noteGateFaultProbe(db, p.cardId, id);
          started.push(id);
          break;
        }
      }
    }
  }
  return started;
}

/** BOS-5053 review: a landed lookup's answer, which counts as clean only with affirmative evidence (`clean: true`). */
export type LandedLookup = Pick<WorkspaceDiff, "head" | "mergedInto"> & { files?: string[]; landedLookup: true; clean?: boolean };

/**
 * BOS-1647: the push to the default branch landed but the merge was never recorded (the runner or server was cut off
 * between the two, or the ticket left review before a retry). When the ticket's approved head is already inside the
 * default branch, records the merge with the commit that brought it in, exactly as a merge that finished would: no new
 * merge attempt, no push, no bounce. Null when the ticket isn't in that state (head not on main, not approved on this
 * head, uncommitted work, already done), so the caller carries on as before. `known` is a diff the caller just read, or
 * a landed lookup's answer (which must say `clean: true`); `timeoutMs` caps the full-diff fallback to the sweep's
 * remaining budget. A retryable runner failure (timeout or offline) is thrown, not read as "not landed".
 */
export async function recordLanded(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, causedByRunId?: string | null, known?: Pick<WorkspaceDiff, "head" | "files" | "mergedInto"> | LandedLookup | null, timeoutMs?: number): Promise<{ outcome: "merged"; delivered: string | null; detail?: unknown } | null> {
  const { db, ticketWithRepo, closeAfterMerge } = ctx;
  const { t, repoUrl, landing } = await ticketWithRepo(ticketId);
  if (t.systemState === "done" || !repoUrl || !t.branch || t.noCode || landing === "pull_request") return null;
  const rows = await latestRows(db, ticketId);
  if (!rows.length || evaluate(rows) !== "passed") return null;
  const changed =
    known === undefined
      ? await this.diff(ticketId, undefined, "base", undefined, timeoutMs).catch((err) => {
          if (err instanceof ReviewError && err.retryable) throw err;
          return null;
        })
      : known;
  const into = changed?.mergedInto;
  if (!changed || !into) return null;
  // A landed lookup can't produce a branch diff cheaply, so it must carry affirmative evidence that the copy is clean
  // (no uncommitted work, no saved patch, branch moved past its recorded start). A full diff proves it with no changes,
  // and a missing file list is not evidence of a clean diff.
  const lookup = known != null && "landedLookup" in known && known.landedLookup === true;
  if (lookup ? (known as LandedLookup).clean !== true : !Array.isArray(changed.files) || changed.files.length > 0) return null;
  // Only the head the reviews passed: a head that merely sits on main (a branch never worked on) is not this ticket's merge.
  const passed = await this.passedHead(t, rows);
  if (passed && passed !== changed.head) return null;
  // The record a finished merge writes: the commit, when it merged, what it touched. A fast-forward has no file list
  // here, so it counts as touching the runner (the safe side, as for any merge with an unknown file list).
  await record(db, { companyId: t.companyId, ticketId, kind: "merge_recorded", summary: `The branch head ${changed.head.slice(0, 8)} was already in the default branch (merged as ${into.commit.slice(0, 8)}) but the merge had not been recorded; recorded now, nothing was pushed.` });
  return closeAfterMerge(t, into.commit, causedByRunId, into.files);
}

export async function retryHeldBy(this: ReviewSelf, ctx: ReviewCtx, mergedId: string): Promise<string[]> {
  const { db, deps, approvedAndWaiting } = ctx;
  if (deps.isLeader && !deps.isLeader()) return [];
  const [m] = await db.select({ title: tickets.title, projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, mergedId));
  if (!m) return [];
  const held = await db
    .select({ id: tickets.id, companyId: tickets.companyId, note: tickets.pullRequestNote })
    .from(tickets)
    .where(and(eq(tickets.projectId, m.projectId), eq(tickets.systemState, "review"), ne(tickets.id, mergedId), sql`${tickets.pullRequestNote} like 'Waiting: its branch also carries %'`));
  const started: string[] = [];
  for (const h of held) {
    if (!carriedTitles(h.note).includes(m.title)) continue;
    // The owner's "merge that one first" card has done its job once every ticket it names has merged.
    await clearCarriedCards(db, h.id, { by: "system", note: `"${m.title}" has merged.`, at: new Date().toISOString() });
    if (!(await approvedAndWaiting(h.id))) continue;
    // startLanding refuses one already running and an open sign-off; either way there is nothing to start here.
    const ok = await this.startLanding(h.id, `Boss Man (the ticket it waited for, "${m.title}", has merged)`).then(() => true, () => false);
    if (!ok) continue;
    started.push(h.id);
    await record(db, { companyId: h.companyId, ticketId: h.id, kind: "merge_retried", summary: `"${m.title}" merged, so the merge this ticket was waiting for was started again. Nothing to do.`, detail: { by: "system" } });
  }
  return started;
}
