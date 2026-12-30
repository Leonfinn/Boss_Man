// The review service's merge status and upkeep (BOS-1904, move 4 of the BOS-1886 split): where a merge stands, the
// host's checks on a branch, the merges a runner swap waits on, merges found on main without a record, branch clashes,
// pull request upkeep, the bossman-ci branch sweep and the merge settings' setters. Each is a review service method moved
// out whole: it takes the service as `this` (so calls to other methods go through the assembled object, where tests spy
// on them) and the shared context as `ctx`. review.ts keeps one delegate line per method.
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { branchCommitFor, imagesJobLines as imagesJobLines_ } from "./images-job.js";
import { PREFLIGHT_KIND, PREFLIGHT_STARTED_KIND } from "./ci-preflight.js";
import { isGateMergeOf, MAIN_LOG_MAX, mergeMessageTicket, wakeCeoIfLiveUnplaced } from "./missed-merges.js";
import { mergeFacts, recordedMergeKeys, recordTicketMerge } from "./ticket-merges.js";
import { instructionReviewsService, runnerReader } from "./instruction-reviews.js";
import { ciBranchFor, gatesMerges, GITHUB_CI_LABELS, githubCiMode, MERGE_MISSED_AFTER_MS, parseRepoUrl, renderTemplate, runsBeforeReview, ticketRef, type GitHostKind, type LaterCommits, type MainLogResult, type MergeLineConflictsResult, type WorkspaceBranchState } from "@boss-man/shared";
import { agents, checkJobs, checkResults, companies, decisions, projects, runners, settings, ticketDependencies, ticketMerges, tickets } from "../db/schema.js";
import { actionsRefusalKind, CI_BRANCH_PREFIX, GitHostError, type CommitChecks, type WorkflowRun } from "./git-hosts.js";
import { activeCiPause, pauseCiToken } from "./ci-token-pause.js";
import { ciBudgetWaitWords } from "./github-write-limiter.js";
import { clearMergeCards } from "./decisions.js";
import { mergeContext } from "./decision-context.js";
import { record } from "./activity.js";
import { inMergeLine, mergeLineApproved, remergePending } from "./merge-line-conflicts.js";
import { clearPauseDates, pendingPreflight } from "./review-holds.js";
import { serverIsGoLive } from "./go-live-wait.js";
import { MERGE_CARRY_KEY, MERGE_RETARGET_KEY, MERGE_TURN_KEY, MERGE_TURN_MAX_MIN, ReviewError, type GitTemplates, type LandingView, type MainClash } from "./review-common.js";
import type { ReviewCtx } from "./review-ctx.js";
import type { ReviewSelf } from "./review.js";
import { justPassedLandings, LANDING_END_MS, landingsThatCount, PASS_TO_PUSH_MS } from "./update-waits.js";
import { landingTurns } from "./landing-turn.js";
import { checkPriority, isBackgroundLaneTitle } from "./check-gate.js";
import { agedTier, trainView } from "./merge-train.js";
import { ticketBlockerFinished } from "./ticket-links.js";
import { checkEndWords, endedMergeAt, runningCheckJobs, turnWaitWords, type MergeCheckEnd, type TurnWait } from "./merge-queue.js";
import { RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS } from "./runners.js";
import { sendBackDetail } from "./boss-man-moves.js";

/** BOS-2479: when the landing's push call began (merge-rounds.ts whilePushing); undefined when it isn't pushing. */
function pushStartMs(ctx: Pick<ReviewCtx, "landings" | "pushing">, id: string): number | undefined {
  return ctx.landings.get(id)?.state === "running" ? ctx.pushing.get(id) : undefined;
}

type CountedLanding = { id: string; /** "pushing": its push is going. "passed": its merge check has just passed. */ kind: "pushing" | "passed"; /** When that began, and when it stops holding the swap at the latest (ms). */ since: number; endsAt: number };

/**
 * The running landings a runner swap waits on, and the one place that decides it: the drain (landingMergesByCompany), the
 * banner and CEO wake (landingMergeIds) and the go-ahead time and server_status (landingWaitFacts) all read this list.
 *  - BOS-2479: a merge whose push to main is going (landingsThatCount). Never the "merging" phase, which is set long before
 *    the push and so also covers waits the swap's own hold stalls (history in landingsThatCount).
 *  - BOS-4360: a merge whose check passed in the last PASS_TO_PUSH_MS, read from check_jobs (the row the check's end writes),
 *    so a swap that looks between the pass and the gate's next read of it still sees the merge.
 * A landing whose ticket stopped beating is dropped (BOS-2058): DR-014, a restart fails an in-flight merge at once and the
 * gate retries it.
 */
export async function countedLandings(ctx: Pick<ReviewCtx, "db" | "landings" | "pushing" | "landingStale">, now = Date.now()): Promise<CountedLanding[]> {
  const running = [...ctx.landings.entries()].filter(([, l]) => l.state === "running").map(([id]) => id);
  if (!running.length) return [];
  const pushing = new Set(landingsThatCount(running, { pushingSince: (id) => pushStartMs(ctx, id), now }));
  // A push past its own cap no longer counts, so its pass (older still) can't bring it back.
  const waiting = running.filter((id) => pushStartMs(ctx, id) === undefined);
  const rows = waiting.length
    ? await ctx.db
        .select({ ticketId: checkJobs.ticketId, endedAt: checkJobs.endedAt })
        .from(checkJobs)
        .where(and(inArray(checkJobs.ticketId, waiting), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "passed"), gte(checkJobs.endedAt, new Date(now - PASS_TO_PUSH_MS))))
    : [];
  const passedAt = new Map<string, number>(); // not state: local to this call
  for (const r of rows) if (r.endedAt) passedAt.set(r.ticketId, Math.max(passedAt.get(r.ticketId) ?? 0, r.endedAt.getTime()));
  const passed = new Set(justPassedLandings(waiting, { passedAt: (id) => passedAt.get(id), now }));
  const out: CountedLanding[] = [];
  for (const id of running) {
    const kind = pushing.has(id) ? "pushing" : passed.has(id) ? "passed" : null;
    if (!kind || (await ctx.landingStale(id))) continue;
    // The push may have ended during the reads above; its start then falls back to now.
    const since = kind === "pushing" ? (pushStartMs(ctx, id) ?? now) : passedAt.get(id)!;
    out.push({ id, kind, since, endsAt: since + (kind === "pushing" ? LANDING_END_MS : PASS_TO_PUSH_MS) });
  }
  return out;
}

/** BOS-1951: the tickets whose merge a runner swap waits on (countedLandings), so the banner can name them. */
export async function landingMergeIds(this: ReviewSelf, ctx: Pick<ReviewCtx, "db" | "landings" | "pushing" | "landingStale">): Promise<string[]> {
  return (await countedLandings(ctx)).map((l) => l.id);
}

/**
 * BOS-2058: the landings the swap waits on (countedLandings) with when the oldest began, for the one list of waits
 * (update-waits.ts). BOS-2479: named by ticket reference (BOS-2408), not by id, so server_status reads like the banner.
 */
export async function landingWaitFacts(this: ReviewSelf, ctx: ReviewCtx): Promise<{ since: string | null; ids: string[]; names: string[]; endsAt: string | null }> {
  const counted = await countedLandings(ctx);
  const ids = counted.map((l) => l.id);
  const named = ids.length ? await ctx.namedTickets(ids) : [];
  const names = ids.map((id) => named.find((n) => n.ticketId === id)?.ref ?? id.slice(0, 8));
  // endsAt: when the last of them stops holding the swap at the latest, for the banner's go-ahead time.
  return {
    since: counted.length ? new Date(Math.min(...counted.map((l) => l.since))).toISOString() : null,
    ids,
    names,
    endsAt: counted.length ? new Date(Math.max(...counted.map((l) => l.endsAt))).toISOString() : null,
  };
}

/** BOS-2479: when each counted push began, for the Merges tab's "Running now" and the banner's go-ahead time. */
export function pushingSince(ctx: Pick<ReviewCtx, "landings" | "pushing">, ticketId: string): string | null {
  const ms = pushStartMs(ctx, ticketId);
  return ms === undefined ? null : new Date(ms).toISOString();
}

/**
 * The landing the page should show. A running marker whose ticket has gone quiet for longer
 * than a merge can take is a leftover: it is marked stale so the owner can try again.
 */
export async function landing(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<LandingView> {
  const { landings, phases, landingStale } = ctx;
  const status = landings.get(ticketId);
  if (!status) return null;
  if (status.state === "finished") return status;
  return { ...status, stale: await landingStale(ticketId), phase: phases.get(ticketId) ?? "checking" };
}

/** BOS-2605: the one wording of the GitHub CI wait: the Merges tab's tag line, mergeState, server_status's holder and seats. */
export function ciPhaseWords(sinceMs: number, checkEnd?: MergeCheckEnd, rides?: string): string {
  const passed = checkEnd === undefined ? "" : ` (${checkEndWords(checkEnd)})`;
  // BOS-4239: a merge-train member that pushed nothing itself waits on the run of the member behind it.
  const on = rides ? ` on ${rides}'s run, which includes this change,` : "";
  return `waiting for GitHub CI${on} since ${new Date(sinceMs).toISOString().slice(11, 16)} UTC${passed}`;
}

/** BOS-2605: does the ticket's merge check hold a check slot now? Without the server queue (or on an error) it doesn't. */
async function holdsCheckSlot(ctx: Pick<ReviewCtx, "db">, ticketId: string): Promise<boolean> {
  try {
    const [t] = await ctx.db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
    if (!t) return false;
    return (await runningCheckJobs(ctx.db, t.companyId)).some((j) => j.kind === "merge" && j.ticketId === ticketId);
  } catch {
    return false;
  }
}

/**
 * One plain line on where a ticket's merge stands, for every list of sign-off and merge cards (DR-014), built on the
 * server so agents copy it: queued / checking / merging / waiting to retry / looks stuck / finished (with why).
 * Null when no merge has run since the server started.
 */
export async function mergeState(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<string | null> {
  const l = await this.landing(ticketId);
  if (!l) return null;
  const at = (iso: string) => new Date(iso).toISOString().slice(11, 16) + " UTC";
  if (l.state === "finished") return `merge finished: ${l.text}`;
  if (l.stale) return `merge looks stuck since ${at(l.startedAt)}; nothing is running now`;
  // BOS-2119 (R43): waiting for another ticket's landing turn: the Merges tab's words, not a bare "merging".
  // BOS-2605 (F1): holderPhase's order, CI wait first. A landing whose check still holds a slot is "checking": GitHub runs
  // beside it, and the wait only counts once the check is over (the Merges tab's rule).
  // BOS-4241: waiting for the hourly GitHub write budget before pushing the CI copy.
  const budget = ctx.ciBudgetWaits?.get(ticketId);
  if (budget) return `merge ${ciBudgetWaitWords(budget.nextSlotAt)}`;
  const ci = ctx.ciWaits.get(ticketId);
  if (ci && !(await holdsCheckSlot(ctx, ticketId))) return `merge ${ciPhaseWords(ci.since, (await endedMergeAt(ctx.db, [ticketId])).get(ticketId), ci.rides)}`;
  const turn = ctx.turnWaits.get(ticketId);
  if (turn) return `merge ${await turnWaitWords(ctx.db, turn)} (since ${at(new Date(turn.since).toISOString())})`;
  const word = { queued: "queued for a check slot", checking: "checking", merging: "merging", waiting_to_retry: "waiting to try again after the runner restarted", retrying_git: "retrying after a push/fetch failure to the git host" }[l.phase ?? "checking"];
  return `merge ${word} (since ${at(l.startedAt)})`;
}

/** The host's checks on the ticket's branch head as data, for the ticket page (BOS-1418). Null whenever there's nothing to show, including any host error. */
export async function branchChecks(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<(CommitChecks & { sha: string; copy?: string }) | null> {
  try {
    return await this.branchChecksOrThrow(ticketId, companyId, true);
  } catch {
    return null;
  }
}

/** BOS-3549: the ticket's own branch is never pushed and there is no merge copy on the host either (bossman-ci/<ticket>). */
export class NoCiCopy extends Error {
  constructor(readonly copy: string) {
    super(`No CI copy ${copy} on the host`);
  }
}

/**
 * With `ciCopy` set (BOS-3549), a ticket branch the host doesn't have (404: Boss Man never pushes it) is not an error: the
 * checks come from the copy the merge and the pre-review check push to bossman-ci/<ticket>, returned with `copy` set to its
 * name; with no such copy either, `NoCiCopy` is thrown. The board leaves it off and keeps its "unavailable" tag.
 */
export async function branchChecksOrThrow(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string, ciCopy = false): Promise<(CommitChecks & { sha: string; copy?: string }) | null> {
  const { deps, ticketWithRepo } = ctx;
  const { t, repoUrl, gitHost, gitApiBase, githubCi } = await ticketWithRepo(ticketId, companyId);
  if (!t.branch || t.mergeCommit || t.systemState === "done" || !deps.gitHosts) return null;
  // BOS-4625: on a project that never sends a copy to GitHub (no merge run, no run before review) and with no pull request
  // open, neither a bossman-ci branch nor the ticket branch is there to read. A pull request does push the ticket branch.
  if (gitHost === "github" && !runsBeforeReview(githubCi) && !t.pullRequestNumber) return null;
  const a = repoUrl ? parseRepoUrl(repoUrl) : null;
  const token = await deps.gitToken?.(t.companyId);
  if (!a || (gitHost !== "github" && gitHost !== "gitea") || !gitApiBase || !token) return null;
  const cfg = { kind: gitHost as GitHostKind, apiBase: gitApiBase, owner: a.owner, repo: a.repo, companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN" };
  let sha: string;
  let copy: string | undefined;
  try {
    // BOS-4372: a display lookup (board, ticket page, `tickets read`): a branch the host answered "not found" for is not asked again for a while.
    sha = await deps.gitHosts.branchHead(cfg, token, t.branch, { rememberMissing: true });
  } catch (err) {
    if (!ciCopy || !(err instanceof GitHostError) || err.status !== 404) throw err;
    copy = ciBranchFor(t.id);
    try {
      sha = await deps.gitHosts.branchHead(cfg, token, copy, { rememberMissing: true });
    } catch (err2) {
      if (err2 instanceof GitHostError && err2.status === 404) throw new NoCiCopy(copy);
      throw err2;
    }
  }
  return { ...(await deps.gitHosts.checks(cfg, token, sha)), sha, ...(copy ? { copy } : {}) };
}

/**
 * One line for `tickets read` (DR-024 #2): the host's checks on the head of the ticket's branch.
 * Null when there's nothing to say (no branch, already merged, no known host or token). A host
 * that refuses the token is said plainly, never shown as "no checks".
 */
export async function branchChecksLine(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<string | null> {
  let gates = true;
  let preReview = false;
  try {
    // BOS-4243: a project set to "before a release only" or "off" never sends a copy to GitHub, so the "no CI copy yet" line
    // below would promise one. Say what is true instead; the ticket itself carries the "GitHub CI was not used" line at its merge.
    const own = await ctx.ticketWithRepo(ticketId, companyId);
    gates = own.gitHost !== "github" || gatesMerges(own.githubCi);
    // BOS-4370: the run before review happens only in the company serverIsGoLive() names, so only promise it there.
    preReview = !gates && runsBeforeReview(own.githubCi) && (await serverIsGoLive(ctx.db, own.t.companyId));
    if (!gates && !preReview && !own.t.mergeCommit && own.t.systemState !== "done") {
      return `GitHub CI is not used for this project (set to "${GITHUB_CI_LABELS[githubCiMode(own.githubCi)].label}"): Boss Man pushes no merge copy, so there is no CI run on this ticket.`;
    }
    const r = await this.branchChecksOrThrow(ticketId, companyId, true);
    if (!r) return null;
    const c = r;
    const sha = r.sha;
    const at = sha.slice(0, 8);
    const names = c.failing.join(", ");
    // BOS-3549: the ticket's branch is never pushed; the merge (and the pre-review check) read CI on the copy, so say that.
    const what = r.copy ? `CI on the merge copy ${r.copy} ${at}` : `CI on branch head ${at}`;
    if (c.state === "none") return `${what}: no checks reported (yet).`;
    if (c.state === "failed") return `${what}: FAILED${names ? ` (${names})` : ""}.`;
    if (c.state === "pending") return `${what}: still running.`;
    return `${what}: passed${c.total ? ` (${c.total} check${c.total === 1 ? "" : "s"})` : ""}.`;
  } catch (err) {
    if (err instanceof NoCiCopy) {
      if (!gates) return `CI on the merge copy ${err.copy}: none. This project's merges send no copy to GitHub${preReview ? "; one is pushed only before review of a change to CI or image files" : ""}. The ticket's own branch is never pushed, so there is no CI on it.`;
      const l = await this.landing(ticketId);
      const merging = l?.state === "running" && !l.stale;
      // BOS-4239: stacked ahead in the merge queue, it pushes no copy of its own while the one behind runs for it.
      const rides = merging ? ctx.ciWaits.get(ticketId)?.rides : undefined;
      if (rides) return `CI on the merge copy ${err.copy}: not pushed (the merge rides on ${rides}'s GitHub run, which includes this change; it pushes its own only if that run fails or ${rides} leaves the merge queue). The ticket's own branch is never pushed, so there is no CI on it.`;
      return merging
        ? `CI on the merge copy ${err.copy}: not pushed yet (the merge is running and has not reached GitHub). The ticket's own branch is never pushed, so there is no CI on it.`
        : `CI on the merge copy ${err.copy}: no CI copy yet (Boss Man pushes one when a merge or a pre-review check starts). The ticket's own branch is never pushed, so there is no CI on it.`;
    }
    if (err instanceof GitHostError) {
      return `CI on branch head: not available (${err.message}).`;
    }
    return null;
  }
}

/**
 * BOS-3681: does the ticket's branch have commits past its recorded merge that aren't merged yet? Ask the runner's
 * shared repo, not the git host: Boss Man's server-check merge path pushes only main, so the ticket branch is usually
 * not on the host at all (a 404 there means nothing). The runner's branchState against the fetched default branch says
 * whether the branch head is already inside that branch (`inDefaultBranch`, including a squash or rebase merge whose
 * merge would change nothing) and otherwise which commits it has that the default branch doesn't; a reopened ticket with
 * new unmerged commits (BOS-3415's shape) has commits and is not inside it, so it reads true. Null whenever it can't be
 * told (no merge, no branch, no repo or runner, a runner without the "branch-state" feature, a failed fetch, a timeout,
 * an error), never false. Read-only: it never reopens, syncs or diffs a ticket copy, so a finished ticket's released copy
 * stays released and its saved patch file is left alone.
 */
export type BranchLaterCheck =
  | { kind: "answer"; later: LaterCommits }
  | { kind: "cant-tell" }
  | { kind: "nothing-to-ask" };

/**
 * BOS-3681: the same question as branchHasLaterCommits, with the reason it couldn't be answered kept apart. "cant-tell"
 * is a passing reason (runner not connected, timeout, error, failed fetch or an unreadable answer): a go-live wait must
 * be kept and tried again. "nothing-to-ask" is when there is nothing to ask about (no recorded merge, branch or repo,
 * or a runner without "branch-state"): the caller releases as it did before this check existed.
 */
export async function branchLaterCheck(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<BranchLaterCheck> {
  const { db, deps, ticketWithRepo } = ctx;
  let row: Awaited<ReturnType<typeof ticketWithRepo>>;
  try {
    row = await ticketWithRepo(ticketId, companyId);
  } catch {
    return { kind: "cant-tell" };
  }
  const { t, repoUrl, defaultBranch } = row;
  if (!t.mergeCommit || !t.branch || !repoUrl) return { kind: "nothing-to-ask" };
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner || !deps.runners.isConnected(runner.id)) return { kind: "cant-tell" };
  if (!deps.runners.can(runner.id, "branch-state")) return { kind: "nothing-to-ask" };
  try {
    const d = await deps.runners.request<WorkspaceBranchState>(runner.id, (requestId) => ({ type: "workspace.branchState", requestId, projectId: t.projectId, ticketId, baseRef: defaultBranch }), 60_000);
    if (!d || typeof d.head !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(d.head)) return { kind: "cant-tell" };
    const head = d.head.toLowerCase();
    // The base branch couldn't be fetched/measured, so whether the head is inside it can't be told.
    if (d.staleBase) return { kind: "cant-tell" };
    // Head is already inside the default branch (the merge or a later commit brought it in): no later unmerged work.
    if (d.inDefaultBranch) return { kind: "answer", later: { later: false, head } };
    // Head is not inside the default branch: commits the default branch doesn't have mean later unmerged work.
    if (Array.isArray(d.commits) && d.commits.length > 0) return { kind: "answer", later: { later: true, head } };
    return { kind: "cant-tell" };
  } catch {
    return { kind: "cant-tell" };
  }
}

export async function branchHasLaterCommits(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<LaterCommits | null> {
  const check = await branchLaterCheck.call(this, ctx, ticketId, companyId);
  return check.kind === "answer" ? check.later : null;
}

/**
 * BOS-2907: lines for `tickets read` on GitHub's images job for the ticket (images-job.ts): each architecture's result and
 * how far install-images.test.sh's real install got. Null when there is nothing to show or anything fails unexpectedly;
 * the same conditions as the CI line (a branch, not merged, not done, a GitHub project with a token).
 */
export async function imagesJobLines(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<string[] | null> {
  try {
    const { deps, ticketWithRepo, db } = ctx;
    const { t, repoUrl, gitHost, gitApiBase, githubCi } = await ticketWithRepo(ticketId, companyId);
    if (!t.branch || t.mergeCommit || t.systemState === "done" || !deps.gitHosts || gitHost !== "github" || !gitApiBase) return null;
    // BOS-4625: no bossman-ci/<ticket> run exists when the project does not use GitHub CI.
    if (!runsBeforeReview(githubCi)) return null;
    const a = repoUrl ? parseRepoUrl(repoUrl) : null;
    const token = await deps.gitToken?.(t.companyId);
    if (!a || !token) return null;
    const cfg = { kind: "github" as const, apiBase: gitApiBase, owner: a.owner, repo: a.repo, companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN" };
    const kinds = { started: PREFLIGHT_STARTED_KIND, result: PREFLIGHT_KIND };
    const commit = async (run: WorkflowRun) => {
      const rows = await db.select({ kind: checkResults.kind, sha: checkResults.sha, at: checkResults.at }).from(checkResults).where(and(eq(checkResults.ticketId, t.id), inArray(checkResults.kind, [kinds.started, kinds.result]))).orderBy(desc(checkResults.at)).limit(40);
      return branchCommitFor(run.createdAt, rows, kinds);
    };
    return await imagesJobLines_(deps.gitHosts, cfg, token, t.id, commit);
  } catch {
    return null;
  }
}

/**
 * BOS-3116: how many of this server's merges are waiting on the git host's CI right now (BOS-1070). They use no check
 * slot and no machine, so they are not "merge checks running": the owner's update line and server_status count them here,
 * beside that figure, so a line waiting on GitHub does not look idle.
 *
 * Counting every entry would overstate: a merge can wait on GitHub while its own check still holds a slot (mergeState's
 * rule, BOS-2605), and a finished or stuck landing's wait is history, so on its own the raw entry is only the count for a
 * read that can't do better. With `refined` set, the wait is read from where the Merges tab reads it, `mergeState`, and
 * only "merge waiting for GitHub CI" counts; one ticket's read failing is not a reason to hide the others, so the whole
 * count falls back to the raw entries only if every read fails.
 *
 * The owner's line and server_status use the plain read on purpose (BOS-3116): `mergeState` builds the whole merge status of
 * each ticket (ticket, project, check rows), which is far too heavy to run whenever a status or update card is read, and it
 * took a pre-review check past its time limit. The "Running now" figure on the Changes tab reads the server status, so a
 * plain read keeps that page as fast as before.
 */
export async function ciWaitCount(this: ReviewSelf, ctx: ReviewCtx, refined = false): Promise<number> {
  const ticketIds = [...ctx.ciWaits.keys()];
  if (!ticketIds.length || !refined) return ticketIds.length;
  const states = await Promise.all(ticketIds.map((id) => mergeState.call(this, ctx, id).catch(() => null)));
  const waiting = states.filter((s) => s !== null && /^merge waiting for GitHub CI/.test(s)).length;
  return states.every((s) => s === null) ? ticketIds.length : waiting;
}

/** Every merge this process has running, with its phase, for the merge queue screen (BOS-587). */
export function runningMerges(this: ReviewSelf, ctx: ReviewCtx): Array<{ ticketId: string; startedAt: string; startedBy: string; phase?: "queued" | "checking" | "merging" | "waiting_to_retry" | "retrying_git"; ci?: { since: string; waiting: string[]; rides?: string }; ciBudget?: { since: string; nextSlotAt: string }; turn?: TurnWait; pushingSince?: string }> {
  const { landings, phases, ciWaits, ciBudgetWaits, turnWaits } = ctx;
  return [...landings.entries()].flatMap(([ticketId, l]) => {
    if (l.state !== "running") return [];
    const ci = ciWaits.get(ticketId);
    const budget = ciBudgetWaits?.get(ticketId);
    const turn = turnWaits.get(ticketId);
    // BOS-2479: a push to main under way, the one merge state a runner swap waits for; the Merges tab shows it in Running now.
    const push = pushingSince(ctx, ticketId);
    return [{ ticketId, startedAt: l.startedAt, startedBy: l.startedBy, phase: phases.get(ticketId) ?? ("checking" as const), ...(ci ? { ci: { since: new Date(ci.since).toISOString(), waiting: ci.waiting, ...(ci.rides ? { rides: ci.rides } : {}) } } : {}), ...(budget ? { ciBudget: { since: new Date(budget.since).toISOString(), nextSlotAt: new Date(budget.nextSlotAt).toISOString() } } : {}), ...(turn ? { turn } : {}), ...(push ? { pushingSince: push } : {}) }];
  });
}

/**
 * BOS-2361: what the turn holder's merge is doing now, in words: waiting for GitHub CI since HH:MM (UTC), running its check,
 * building the merge copy or pushing ("merging" covers both: one phase marks the start of a landing and its push), waiting
 * for another ticket's turn, or "no merge running" when it has none on this server (it will start again, DR-026).
 */
export function holderPhase(ctx: Pick<ReviewCtx, "landings" | "phases" | "ciWaits" | "turnWaits"> & Partial<Pick<ReviewCtx, "ciBudgetWaits">>, ticketId: string, checkEnd?: MergeCheckEnd): string {
  const budget = ctx.ciBudgetWaits?.get(ticketId);
  if (budget) return ciBudgetWaitWords(budget.nextSlotAt);
  const ci = ctx.ciWaits.get(ticketId);
  if (ci) return ciPhaseWords(ci.since, checkEnd, ci.rides);
  if (ctx.turnWaits.has(ticketId)) return "waiting for another ticket's landing turn";
  if (ctx.landings.get(ticketId)?.state !== "running") return "no merge running";
  const phase = ctx.phases.get(ticketId) ?? "checking";
  const words: Record<string, string> = {
    queued: "waiting for a check slot",
    checking: "merge check",
    merging: "building the merge copy or pushing",
    waiting_to_retry: "trying again after the runner restarted",
    retrying_git: "retrying a push or fetch to the git host",
  };
  return words[phase] ?? phase;
}

/**
 * BOS-2605 (F3): a merge train seat's phase for server_status mergeTrain: holderPhase's words (the same function), when the
 * GitHub wait began and the GitHub jobs still running. The train runs no landing turn, so landingTurns is empty then.
 */
export async function seatPhase(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<{ phase: string; ciSince: string | null; ciRunning: string[] }> {
  const ci = ctx.ciWaits.get(ticketId);
  const passed = ci ? (await endedMergeAt(ctx.db, [ticketId])).get(ticketId) : undefined;
  return { phase: holderPhase(ctx, ticketId, passed), ciSince: ci ? new Date(ci.since).toISOString() : null, ciRunning: ci?.waiting ?? [] };
}

/**
 * BOS-2119: server_status landingTurns. Per project of the company with a landing turn held or a line for it: the holder,
 * since when, its cap and when the cap ends, and the line in order. Each ticket waiting for the turn carries the same words
 * the Merges tab and its ticket's merge line show (turnWaitWords). Read only; empty on a server whose merges aren't running here.
 */
export async function landingTurnStatus(this: ReviewSelf, ctx: ReviewCtx, companyId: string) {
  const { db, turnWaits } = ctx;
  const snap = landingTurns.snapshot();
  if (!snap.length) return [];
  const mine = new Set((await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, snap.map((s) => s.projectId))))).map((p) => p.id));
  const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
  const out = [];
  for (const s of snap) {
    if (!mine.has(s.projectId)) continue;
    const ids = [...(s.holder ? [s.holder.ticketId] : []), ...s.line, ...[...turnWaits].filter(([, w]) => w.holderId === s.holder?.ticketId).map(([id]) => id)];
    const named = new Map((await db.select({ id: tickets.id, number: tickets.number, title: tickets.title }).from(tickets).where(inArray(tickets.id, [...new Set(ids)]))).map((r) => [r.id, r]));
    const who = (id: string) => ({ ticketId: id, ref: ticketRef(co?.prefix ?? null, named.get(id)?.number), title: named.get(id)?.title ?? null });
    const waiting = async (id: string) => {
      const w = turnWaits.get(id);
      return w ? { ...who(id), since: new Date(w.since).toISOString(), then: w.then, label: await turnWaitWords(db, w) } : null;
    };
    out.push({
      projectId: s.projectId,
      holder: s.holder ? { ...who(s.holder.ticketId), phase: holderPhase(ctx, s.holder.ticketId), since: new Date(s.holder.since).toISOString(), capMin: Math.round(s.holder.capMs / 60_000), capEndsAt: new Date(s.holder.since + s.holder.capMs).toISOString() } : null,
      line: await Promise.all(s.line.map(async (id) => (await waiting(id)) ?? { ...who(id), label: null })),
      // Merges whose check passed and whose push waits for this holder (not in the line: they earned no turn).
      pushWaiting: (await Promise.all([...turnWaits].filter(([id, w]) => w.then === "push" && w.holderId === s.holder?.ticketId && !s.line.includes(id)).map(([id]) => waiting(id)))).filter((x) => x !== null),
    });
  }
  return out;
}

/**
 * BOS-1645: the merges a runner swap waits on (countedLandings), per company: cutting the runner off between push and record
 * leaves main with a merge its ticket doesn't know about, and between pass and push costs the merge its checked place.
 */
export async function landingMergesByCompany(this: ReviewSelf, ctx: ReviewCtx): Promise<Map<string, number>> {
  const { db } = ctx;
  const ids = (await countedLandings(ctx)).map((l) => l.id);
  const out = new Map<string, number>(); // not state: local to this call
  if (!ids.length) return out;
  const rows = await db.select({ companyId: tickets.companyId }).from(tickets).where(inArray(tickets.id, ids));
  for (const r of rows) out.set(r.companyId, (out.get(r.companyId) ?? 0) + 1);
  return out;
}

/**
 * BOS-2654: true when a reopened ticket (in review or in progress) that already has a merge recorded has a newer gate
 * merge on main than that one, i.e. the gate's answer to its second merge was lost. `merges` is newest first. "Newer": the
 * recorded merge is further down main's log, or, when it is older than the log read, the newest one is later than mergedAt.
 * Never for a done ticket (closed by hand or already recorded: nothing to close) or one with no merge recorded.
 */
export function newerMerge(t: { mergeCommit: string | null; mergedAt: Date | null; systemState: string; merges: ReadonlyArray<{ sha: string; at: string }> }): boolean {
  if (!t.mergeCommit || (t.systemState !== "review" && t.systemState !== "in_progress")) return false;
  const newest = t.merges[0];
  const recorded = t.mergeCommit.toLowerCase();
  if (!newest || newest.sha.toLowerCase() === recorded) return false;
  if (t.merges.some((c) => c.sha.toLowerCase() === recorded)) return true;
  const at = Date.parse(newest.at);
  return !t.mergedAt || (!Number.isNaN(at) && at > t.mergedAt.getTime());
}

/**
 * BOS-1645 (R27): records the merges on main the gate never recorded (its answer was lost, e.g. to a runner swap between
 * push and record). For each project with a repo whose runner answers workspace.mainLog, it reads main's newest first-parent
 * commits, and every `Merge "..." (<ticket id>)` naming one of the project's tickets that has no mergeCommit is recorded as
 * the gate would have (recordMissedMerge). A ticket's other gate merges on main that aren't kept yet (an earlier merge of a
 * ticket merged twice) are added to its merges only (BOS-2653), so merge order can place them. Then, per company read, a live commit that still can't be placed wakes the CEO
 * once. `projectId` limits it to one project (after a landing). Runs on the leader only, one pass at a time; never throws.
 */
export async function recordMissedMerges(this: ReviewSelf, ctx: ReviewCtx, projectId?: string): Promise<{ recorded: string[] }> {
  const { db, deps, state: reviewState } = ctx;
  const recorded: string[] = [];
  if (deps.isLeader && !deps.isLeader()) return { recorded };
  if (reviewState.missedSweep) return reviewState.missedSweep.then(() => ({ recorded }));
  const pass = (async () => {
    const rows = await db
      .select({ id: projects.id, companyId: projects.companyId, repoUrl: projects.repoUrl, target: projects.defaultBranch })
      .from(projects)
      .where(projectId ? eq(projects.id, projectId) : isNotNull(projects.repoUrl));
    const read = new Map<string, Array<{ sha: string; subject: string; message: string }>>();
    // Track projects that workspace.mainLog just fetched (and their newest commit), so the instruction-file scan below
    // avoids a second upstream fetch and short-circuits idle projects whose main has not moved.
    const fetchedHead = new Map<string, string>();
    for (const p of rows) {
      if (!p.repoUrl) continue;
      try {
        const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, p.companyId));
        if (!runner || !deps.runners.isConnected(runner.id) || !deps.runners.can(runner.id, "main-log")) continue;
        const ask = (filesFor?: string[]) =>
          deps.runners.request<MainLogResult>(runner.id, (requestId) => ({ type: "workspace.mainLog", requestId, projectId: p.id, target: p.target, max: MAIN_LOG_MAX, ...(filesFor?.length ? { filesFor } : {}) }), RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS);
        const log = (await ask())?.commits ?? [];
        if (log[0]?.sha) fetchedHead.set(p.id, log[0].sha);
        read.set(p.companyId, [...(read.get(p.companyId) ?? []), ...log]);
        // Every gate merge of each ticket, newest first (BOS-2653: a ticket merged twice keeps both, not just its newest).
        const named = new Map<string, Array<(typeof log)[number]>>();
        for (const c of log) {
          const id = typeof c.message === "string" ? mergeMessageTicket(c.message) : null;
          if (id) named.set(id, [...(named.get(id) ?? []), c]);
        }
        if (!named.size) continue;
        // Only a commit whose whole message is exactly this ticket's gate merge message counts (Jane, BOS-1645): a
        // ticket title is agent-written, so a message merely naming an id must never close another ticket.
        const found = (
          await db
            .select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt, systemState: tickets.systemState })
            .from(tickets)
            .where(and(inArray(tickets.id, [...named.keys()]), eq(tickets.projectId, p.id)))
        ).map((t) => ({ ...t, merges: named.get(t.id)!.filter((c) => isGateMergeOf(c.message, t)) }));
        const kept = await recordedMergeKeys(db, found.map((t) => t.id));
        // A ticket with no merge recorded is closed by its newest merge (recordMissedMerge), and so is a reopened one (in
        // review or in progress) whose newest gate merge is newer than the one recorded (BOS-2654: the gate's answer to its
        // second merge was lost). Any other merge of it not yet kept is only added to its merges, so merge order can place it.
        const missing = found.filter((t) => t.merges.length && (!t.mergeCommit || newerMerge(t)));
        // The ticket's latest merge already places through tickets.mergeCommit (companyMerges), so it is never "extra".
        const latest = (t: (typeof found)[number]) => (t.mergeCommit && !newerMerge(t) ? t.mergeCommit.toLowerCase() : t.merges[0]?.sha.toLowerCase());
        const extra = found.flatMap((t) => t.merges.filter((c) => c.sha.toLowerCase() !== latest(t) && !kept.has(`${t.id}:${c.sha.toLowerCase()}`)).map((c) => ({ t, c })));
        if (!missing.length && !extra.length) continue;
        // A second read for the changed files of just these, so touchesRunner is known (BOS-1021) rather than assumed.
        const shas = [...missing.map((m) => m.merges[0]!.sha), ...extra.map((e) => e.c.sha)].slice(0, 20);
        const files = new Map(((await ask(shas).catch(() => null))?.commits ?? []).filter((c) => c.files).map((c) => [c.sha, c.files!]));
        for (const m of missing) {
          const c = m.merges[0]!;
          const replaces = m.mergeCommit ?? undefined;
          if (await this.recordMissedMerge(m.id, c.sha, { at: c.at, files: files.get(c.sha), replaces }).catch(() => false)) recorded.push(m.id);
        }
        for (const { t, c } of extra) {
          const at = c.at && !Number.isNaN(Date.parse(c.at)) ? new Date(c.at) : new Date();
          await recordTicketMerge(db, { companyId: t.companyId, ticketId: t.id, commit: c.sha, at, files: files.get(c.sha) }).catch(() => false);
        }
      } catch {
        // A runner away or too slow: the next pass tries again.
      }
    }
    // BOS-3670: after the merges above are recorded, so a commit Boss Man merged is known as its own, read main's agent
    // instruction files. A change in a commit Boss Man did not merge opens a review; there is no timer of its own, this rides
    // the look at main that already happens (every 3 minutes, and after every landing).
    const instructions = instructionReviewsService(db, {
      read: runnerReader(db, deps.runners),
      createTicket: (projectId, input) => deps.work.createTicket(projectId, input),
      closeReview: (ticketId, note, outcome) => deps.work.updateTicket(ticketId, { state: "done", outcome, stateNote: note }),
    });
    // Only the gate's own record excuses a change (instruction-reviews.ts bossMerged), so a project whose gate push is going
    // now (pushed, not yet recorded: markPushing keeps it until land() ends) waits for the next pass, which runs right after
    // that landing (afterLandingSweep); otherwise the gate's own merge would be read as an outside change.
    const pushingIds = [...ctx.pushing.keys()].filter((id) => ctx.landings.get(id)?.state === "running");
    const pushingProjects = new Set(pushingIds.length ? (await db.select({ projectId: tickets.projectId }).from(tickets).where(inArray(tickets.id, pushingIds)).catch(() => [])).map((r) => r.projectId) : []);
    for (const p of rows) {
      if (p.repoUrl && !pushingProjects.has(p.id)) {
        const mainHead = fetchedHead.get(p.id);
        await instructions.scan(p.id, "main", mainHead ? { alreadyFetched: true, mainHead } : {}).catch(() => undefined);
      }
    }
    for (const [companyId, onMain] of read) await wakeCeoIfLiveUnplaced(db, companyId, onMain, reviewState.wake).catch(() => false);
  })();
  reviewState.missedSweep = pass;
  try {
    await pass;
  } finally {
    reviewState.missedSweep = null;
  }
  return { recorded };
}

/**
 * Records one merge found on main without a record (BOS-1645): mergeCommit and mergedAt (the commit's own time, so merge
 * order stays right), the ticket moved on as after a merge (done, or back to its assignee for after-merge checks), and the
 * assignee told. The claim (`mergeCommit is null`) makes it once only, whatever runs beside it; a ticket whose own merge is
 * running here is left to that merge. A ticket already done (closed by hand) only gets the merge facts.
 * `replaces` (BOS-2654): a reopened ticket's recorded merge that this newer one supersedes; the claim is then
 * `mergeCommit = replaces`, and the earlier merge is kept among the ticket's merges with its own facts.
 */
export async function recordMissedMerge(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, commit: string, opts: { at?: string; files?: string[]; replaces?: string } = {}): Promise<boolean> {
  const { db, landings, closeAfterMerge, tellAgent } = ctx;
  if (landings.get(ticketId)?.state === "running") return false;
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t || (t.mergeCommit ?? undefined) !== opts.replaces) return false;
  if (opts.replaces && opts.replaces.toLowerCase() === commit.toLowerCase()) return false;
  const at = opts.at && !Number.isNaN(Date.parse(opts.at)) ? new Date(opts.at) : new Date();
  const files = opts.files;
  const runnerFacts = mergeFacts(files);
  const [claimed] = await db
    .update(tickets)
    .set({ mergeCommit: commit, mergedAt: at, ...runnerFacts })
    .where(and(eq(tickets.id, ticketId), opts.replaces ? eq(tickets.mergeCommit, opts.replaces) : isNull(tickets.mergeCommit)))
    .returning({ id: tickets.id });
  if (!claimed) return false;
  if (opts.replaces)
    await db
      .insert(ticketMerges)
      .values({ companyId: t.companyId, ticketId, commit: opts.replaces.toLowerCase(), mergedAt: t.mergedAt ?? t.stateChangedAt, touchesRunner: t.touchesRunner, touchesRunnerUpdate: t.touchesRunnerUpdate, deploysNothing: t.deploysNothing })
      .onConflictDoNothing({ target: [ticketMerges.ticketId, ticketMerges.commit] });
  // BOS-2653: kept among the ticket's merges here too, as a ticket already done never reaches finishMerged below.
  await recordTicketMerge(db, { companyId: t.companyId, ticketId, commit, at, files });
  const short = commit.slice(0, 12);
  await record(db, { companyId: t.companyId, ticketId, kind: "merge_recorded_late", summary: `Merged as ${short} at ${at.toISOString()}, but Boss Man never got the answer (the runner was cut off between push and record). Found on main and recorded now.` });
  if (t.systemState === "done") return true;
  await clearMergeCards(db, ticketId, { by: "system", note: `The merge is on main as ${short}; recorded late.`, at: new Date().toISOString() }).catch(() => undefined);
  const r = await closeAfterMerge(t, commit, null, files, at);
  // closeAfterMerge already told the assignee when after-merge checks are due now; otherwise say what happened.
  const told = !!(r.detail as { afterMerge?: unknown }).afterMerge && !(r.detail as { goLiveWait?: unknown }).goLiveWait;
  if (!told && t.assigneeAgentId)
    await tellAgent(
      t,
      `Your merge is on main as ${short}, but Boss Man never recorded it (the runner was cut off between the push and the record), so the ticket kept showing "not merged". It is recorded now${(r.detail as { goLiveWait?: unknown }).goLiveWait ? "; the after-merge checks start when it is live" : " and the ticket is done"}. Nothing to redo: don't merge or push it again.`,
      "merge recorded late",
    ).catch(() => null);
  return true;
}

/** True while a merge for this ticket has said it is alive within the merge window (a check or lock wait under way). */
export function landingActive(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): boolean {
  const { landingBeat } = ctx;
  return Date.now() - (landingBeat.get(ticketId) ?? 0) <= MERGE_MISSED_AFTER_MS;
}

/**
 * The files this ticket's branch would clash with on the default branch, with the renumber reason if any. Null when it merges cleanly
 * or when that can't be told (no repo, no connected runner, an older runner, or a failed check): null
 * means "carry on as if it merges", so a check that can't answer never holds a reviewer back (BOS-426).
 * A real clash whose file list is unknown has empty `files`, which callers must read as a clash.
 * A clean merge must never come back as an object (BOS-1074: it is truthy, so every idle review woke
 * its author with "no longer merges").
 */
export async function branchClash(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<MainClash | null> {
  const { ticketWithRepo, clashOnMain } = ctx;
  try {
    const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId);
    if (!repoUrl || !t.branch) return null;
    return await clashOnMain(t, defaultBranch);
  } catch {
    return null;
  }
}

/**
 * Which approved branches in the merge queue really conflict with this ticket's (BOS-1411), and whether each one is
 * ahead of this ticket or waiting behind it (BOS-4662). A read-only merge-tree on the runner; [] when there is nothing
 * to tell (the only approved work is this ticket, the runner is away or too old, or nothing clashes). A warning only: it
 * never holds a card or changes a merge, so every answer that isn't a real conflict reads as "no warning". Refs are
 * resolved for the note.
 */
export async function mergeLineClashes(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<Array<{ ticketId: string; ref: string | null; title: string; files: string[]; order: "ahead" | "behind" }>> {
  const { db, deps, ticketWithRepo } = ctx;
  try {
    const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId);
    if (!repoUrl || !t.branch) return [];
    const others = await mergeLineApproved(db, t.projectId, t.id);
    if (!others.length) return [];
    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
    if (!runner || !deps.runners.isConnected(runner.id) || !deps.runners.can(runner.id, "merge-conflicts")) return [];
    const r = await deps.runners.request<MergeLineConflictsResult>(
      runner.id,
      (requestId) => ({ type: "workspace.mergeLine", requestId, projectId: t.projectId, ticketId: t.id, target: defaultBranch, branches: others.map((o) => ({ ticketId: o.id, branch: o.branch })) }),
      RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS,
    );
    const byId = new Map(others.map((o) => [o.id, o]));
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const rows = await db.select({ id: tickets.id, title: tickets.title, number: tickets.number }).from(tickets).where(inArray(tickets.id, (r?.conflicts ?? []).map((x) => x.ticketId)));
    const info = new Map(rows.map((x) => [x.id, { title: x.title, ref: ticketRef(c?.prefix, x.number) }]));
    // BOS-4662: which lands first. A same-files hold and a waits-on link are both dependency rows; a ticket already merging
    // cannot be overtaken; one still waiting on the owner's sign-off is behind one signed now; then the merge queue's own
    // order: priority (urgent or a fix for the merge check first, background lane last), with background-lane ageing and a
    // "move to front" counted, then the ticket's queue place (its earliest merge job, else its approval time). A ticket
    // waiting on this one, directly or through another ticket, is behind, not ahead.
    const blockerFacts = new Map<string, { state: string | null; mergeCommit: string | null; mergedAt: Date | null }>();
    const blockerFinished = async (blockerId: string, until: string): Promise<boolean> => {
      let b = blockerFacts.get(blockerId);
      if (!b) {
        const [row] = await db.select({ state: tickets.systemState, mergeCommit: tickets.mergeCommit, mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.id, blockerId));
        b = row ?? { state: null, mergeCommit: null, mergedAt: null };
        blockerFacts.set(blockerId, b);
      }
      if (!b.state) return true;
      if (!ticketBlockerFinished({ ticketState: b.state, mergeCommit: b.mergeCommit, until })) return false;
      return !(b.state !== "done" && until === "merged" && !!b.mergeCommit && (await remergePending(db, blockerId, b.mergedAt)));
    };
    const reach = async (direction: "blockers" | "blocked"): Promise<Set<string>> => {
      const seen = new Set<string>([t.id]);
      let frontier = [t.id];
      while (frontier.length) {
        const links =
          direction === "blockers"
            ? await db
                .select({ next: ticketDependencies.blockerTicketId, blocker: ticketDependencies.blockerTicketId, until: ticketDependencies.until })
                .from(ticketDependencies)
                .where(inArray(ticketDependencies.blockedTicketId, frontier))
            : await db
                .select({ next: ticketDependencies.blockedTicketId, blocker: ticketDependencies.blockerTicketId, until: ticketDependencies.until })
                .from(ticketDependencies)
                .where(inArray(ticketDependencies.blockerTicketId, frontier));
        const next: string[] = [];
        for (const l of links) {
          if (!l.next || !l.blocker || seen.has(l.next)) continue;
          if (await blockerFinished(l.blocker, l.until)) continue;
          seen.add(l.next);
          next.push(l.next);
        }
        frontier = next;
      }
      seen.delete(t.id);
      return seen;
    };
    const mineWaits = await reach("blockers");
    const waitsOnMine = await reach("blocked");
    const allIds = [t.id, ...others.map((o) => o.id)];
    const runningMerge = new Set(
      (
        await db
          .select({ ticketId: checkJobs.ticketId })
          .from(checkJobs)
          .where(and(eq(checkJobs.companyId, t.companyId), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "running"), inArray(checkJobs.ticketId, allIds)))
      ).map((x) => x.ticketId),
    );
    const seats = trainView(t.projectId)?.seated ?? [];
    const seatPos = new Map(seats.map((id, i) => [id, i] as const));
    const merging = (id: string) => runningMerge.has(id) || seatPos.has(id) || landingTurns.holds(t.projectId, id);
    const signoffOpen = new Set(
      (
        await db
          .select({ ticketId: sql<string | null>`${decisions.context}->>'ticketId'` })
          .from(decisions)
          .where(and(eq(decisions.companyId, t.companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, inArray(sql`(${decisions.context} ->> 'ticketId')`, allIds)))
      )
        .map((x) => x.ticketId)
        .filter((x): x is string => !!x),
    );
    const assignees = [...new Set([t.assigneeAgentId, ...others.map((o) => o.assigneeAgentId)].filter((x): x is string => !!x))];
    const agentTitles = new Map(
      (assignees.length ? await db.select({ id: agents.id, title: agents.title }).from(agents).where(inArray(agents.id, assignees)) : []).map((a) => [a.id, a.title] as const),
    );
    const tierOf = (x: { urgent: boolean | null; fixesMergeCheck: boolean | null; assigneeAgentId: string | null }) =>
      checkPriority({ urgent: x.urgent, fixesMergeCheck: x.fixesMergeCheck, background: isBackgroundLaneTitle(x.assigneeAgentId ? agentTitles.get(x.assigneeAgentId) : null) });
    const mineAt = (await inMergeLine(db, t.id)).approvedAt;
    // BOS-4662: the queue's own ranking, as merge-rounds.ts joins it: a "move to front" is tier 0, a background-lane ticket
    // past the lane age ranks as ordinary (agedTier), and the place is its earliest merge job (queue.place), else approval.
    const nowMs = Date.now();
    const laneAgeMs = (await ctx.queue.laneAge()) * 60_000;
    const rankOf = async (id: string, x: { urgent: boolean | null; fixesMergeCheck: boolean | null; assigneeAgentId: string | null }, approvedAt: Date | null) => {
      const pl = await ctx.queue.place(id);
      const place = pl.at?.getTime() ?? approvedAt?.getTime() ?? nowMs;
      return { tier: agedTier(pl.front ? 0 : tierOf(x), nowMs - place, laneAgeMs), place };
    };
    const mineRank = await rankOf(t.id, t, mineAt);
    const ranks = new Map<string, { tier: number; place: number }>();
    for (const o of others) ranks.set(o.id, await rankOf(o.id, o, o.at));
    const orderOf = (o: (typeof others)[number]): "ahead" | "behind" => {
      if (waitsOnMine.has(o.id) && !mineWaits.has(o.id)) return "behind";
      if (mineWaits.has(o.id) && !waitsOnMine.has(o.id)) return "ahead";
      const otherMerging = merging(o.id);
      const mineMerging = merging(t.id);
      if (otherMerging || mineMerging) {
        if (otherMerging && !mineMerging) return "ahead";
        if (mineMerging && !otherMerging) return "behind";
        const otherSeat = seatPos.get(o.id);
        const mineSeat = seatPos.get(t.id);
        if (otherSeat !== undefined && mineSeat !== undefined && otherSeat !== mineSeat) return otherSeat < mineSeat ? "ahead" : "behind";
        return mineAt && o.at.getTime() > mineAt.getTime() ? "behind" : "ahead";
      }
      if (signoffOpen.has(o.id)) return "behind";
      const otherRank = ranks.get(o.id)!;
      if (otherRank.tier !== mineRank.tier) return otherRank.tier < mineRank.tier ? "ahead" : "behind";
      if (otherRank.place !== mineRank.place) return otherRank.place < mineRank.place ? "ahead" : "behind";
      return mineAt && o.at.getTime() > mineAt.getTime() ? "behind" : "ahead";
    };
    return (r?.conflicts ?? [])
      .filter((x) => x.clashes && byId.has(x.ticketId))
      .map((x) => ({ ticketId: x.ticketId, ref: info.get(x.ticketId)?.ref ?? null, title: info.get(x.ticketId)?.title ?? byId.get(x.ticketId)!.branch, files: x.files.slice(0, 20), order: orderOf(byId.get(x.ticketId)!) }));
  } catch {
    return [];
  }
}

/**
 * Tells someone when a waiting pull request's checks change (R86): a failure goes to the
 * assignee, who is sent back to fix it; a pass goes to the CEO, who can see why it hasn't
 * merged. Each head commit and result is told once.
 */
export async function notifyChecks(this: ReviewSelf, ctx: ReviewCtx, ticketId: string) {
  const { db, deps, state: reviewState, ticketWithRepo, prTarget, tellAgent } = ctx;
  const { t, repoUrl, gitHost, gitApiBase } = await ticketWithRepo(ticketId);
  if (!t.pullRequestHead || !t.pullRequestNumber || t.systemState !== "review") return;
  const { cfg, token } = await prTarget(t.companyId, repoUrl, gitHost, gitApiBase, t.projectId);
  const c = await deps.gitHosts!.checks(cfg, token, t.pullRequestHead);
  const key = `${t.pullRequestHead}:${c.state}`;
  if ((c.state !== "failed" && c.state !== "passed") || key === t.pullRequestCi) return;
  await db.update(tickets).set({ pullRequestCi: key }).where(eq(tickets.id, ticketId));
  await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: t.pullRequestHead, kind: "ci", passed: c.state === "passed", detail: c.state === "failed" ? c.failing.join(", ") || null : null });
  if (c.state === "failed" && t.assigneeAgentId) {
    await deps.work.updateTicket(ticketId, { state: "in_progress", overLimit: true, internal: true, moveReason: "Boss Man sent this back: pull request checks failed", moveDetail: sendBackDetail("pull request checks failed") });
    await tellAgent({ ...t, systemState: "in_progress" }, `The checks on your pull request ${t.pullRequestUrl ?? ""} failed: ${c.failing.join(", ") || "see the host"}. Fix them, push, then move the ticket back to review.`, "ci failed");
  }
  if (c.state === "passed") {
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo")));
    if (ceo) await reviewState.wake?.(ceo.id, { ticketId, reason: "ci passed", note: `The checks passed on the pull request for "${t.title}", but it hasn't merged: ${t.pullRequestNote ?? "the host hasn't said why"}. Move it forward.` });
  }
}

/**
 * DR-009 #5 (BOS-575): a merged ticket closed with an after-merge check at fail, so the live work doesn't
 * do what it should. Boss Man opens the follow-up itself, so it is never a bare title nobody owns (BOS-542):
 * what failed and what was reported, the merged ticket's project, risk and feature, its assignee (the CEO
 * when it has none), the failed checks as its criteria, and a link each way. The CEO is told. Returns the
 * new ticket, or null when nothing failed. BOS-2682: the feature is NOT inherited: a delivered feature is
 * baselined, and a fix to live work is filed with no feature so the feature can close.
 */
export async function followUpFailedChecks(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, failed: string[], reported: string, byAgentId: string | null) {
  const { db, deps, tellCeo } = ctx;
  if (!failed.length) return null;
  const [row] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId));
  if (!row) return null;
  const { t, prefix } = row;
  const ref = ticketRef(prefix, t.number) ?? `"${t.title}"`;
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo")));
  const assigneeAgentId = t.assigneeAgentId ?? ceo?.id ?? null;
  // This path never makes an unowned ticket: with nobody to give it to, the caller says so instead.
  if (!assigneeAgentId) return null;
  const many = failed.length > 1;
  const title = (many ? `Follow-up to ${ref}: ${failed.length} after-merge checks failed on the live work` : `Follow-up to ${ref}: ${failed[0]}`).slice(0, 200);
  const body = [
    `**Why:** ${ref} ("${t.title}") merged${t.mergeCommit ? ` as ${t.mergeCommit.slice(0, 12)}` : ""}, and ${many ? "these checks" : "this check"} failed once the work was live:`,
    ...failed.map((c) => `- ${c}`),
    "",
    `**What was reported:** ${reported.replace(/\s+/g, " ").trim().slice(0, 1500) || "(nothing)"}`,
    "",
    `**Do:** find why ${many ? "they fail" : "it fails"} on the live work, fix it on this ticket's branch, and show ${many ? "them" : "it"} passing once merged. The merged ticket, with its description and conversation: [${ref}](#/tickets/${t.id}).`,
    "",
    "Opened by Boss Man when the merged ticket closed with this check at fail.",
  ].join("\n");
  const made = await deps.work.createTicket(t.projectId, {
    createdBySystem: true,
    title,
    body,
    risk: t.risk ?? "medium",
    state: "ready",
    overLimit: true,
    assigneeAgentId,
    featureId: null,
    milestoneId: t.milestoneId,
    urgent: t.urgent,
    acceptanceCriteria: failed.map((text) => ({ text, after: "merge" as const })),
    createdByAgentId: byAgentId,
  });
  // The number is set by a database trigger; read it back rather than trust the insert's row.
  const [numbered] = await db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, made.id));
  const newRef = ticketRef(prefix, numbered?.number) ?? `"${made.title}"`;
  const link = `Follow-up: ${newRef} (#/tickets/${made.id}), for ${many ? "the failed after-merge checks" : "the failed after-merge check"}.`;
  const [now] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, t.id));
  await db
    .update(tickets)
    .set({ stateNote: `${(now?.note ?? "").trim()}${now?.note?.trim() ? " " : ""}${link}`.slice(0, 4000) })
    .where(eq(tickets.id, t.id));
  await record(db, { companyId: t.companyId, ticketId: t.id, agentId: byAgentId, kind: "follow_up", summary: link, detail: { followUpTicketId: made.id, failed } });
  const [who] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, assigneeAgentId));
  await tellCeo(made, "follow-up created", `${ref} ("${t.title}") closed with ${many ? "after-merge checks" : "an after-merge check"} at fail, so Boss Man opened ${newRef} "${made.title}" for ${who?.name ?? "nobody"}, risk ${made.risk ?? "medium"}, with the failed ${many ? "checks" : "check"} as its criteria. Re-assign or re-rate it if that's wrong; otherwise nothing to do.`).catch(() => undefined);
  return { id: made.id, ref: newRef, title: made.title, assignee: who?.name ?? null };
}

/** Checks every ticket waiting on a pull request: merged on the host, or mergeable now. */
export async function syncPullRequests(this: ReviewSelf, ctx: ReviewCtx) {
  const { db } = ctx;
  const waiting = await db.select({ id: tickets.id }).from(tickets).where(and(isNotNull(tickets.pullRequestNumber), eq(tickets.systemState, "review")));
  let merged = 0;
  for (const w of waiting) {
    const r = await this.mergePullRequest(w.id).catch(() => null);
    if (r?.outcome === "merged") merged++;
    else if (r) await this.notifyChecks(w.id).catch(() => undefined);
  }
  return { checked: waiting.length, merged };
}

/**
 * BOS-4242: the branch's ticket id, or null when the name is not a ticket's branch (bossman-ci/<uuid>). Only such a branch
 * can outlive its ticket, so only such a branch is kept by the sweep for an open ticket.
 */
const ciBranchTicket = (branch: string): string | null => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(branch.slice(CI_BRANCH_PREFIX.length)) ? branch.slice(CI_BRANCH_PREFIX.length) : null);

/** BOS-4308: maximum bossman-ci/* branch deletes attempted per 30-minute pass (at most 10/hour across all passes). */
export const CI_BRANCH_MAX_DELETES_PER_PASS = 5;
/** BOS-4308: live bossman-ci/* branch ceiling per repository (keep under 25 live, 0 un-deleted leftovers older than 24 h once caught up). */
export const CI_BRANCH_CEILING = 25;
/** BOS-4308: age threshold after which an un-deleted bossman-ci/* branch whose ticket is merged, closed or gone alerts the CEO once caught up (open tickets are never flagged). */
export const CI_BRANCH_STALE_MS = 24 * 3_600_000;
/** BOS-4308: consecutive branch-delete failures allowed before stopping the repo's pass and alerting the CEO (> 5, i.e. 6+). */
export const CI_BRANCH_MAX_CONSECUTIVE_FAILURES = 5;

async function hasOpenCiSweepAlert(db: ReviewCtx["db"], companyId: string, repo: string): Promise<boolean> {
  const [row] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`,
        sql`${decisions.context}->'ciBranchSweep'->>'repo' = ${repo}`,
      ),
    )
    .limit(1);
  return !!row;
}

/** BOS-4308: how long an answered sweep card keeps the sweep quiet about the same reasons for the same repo. */
export const CI_BRANCH_ALERT_QUIET_MS = 24 * 3_600_000;
type CiSweepReason = "over_ceiling" | "failures" | "stale";
const CI_SWEEP_REASONS: readonly CiSweepReason[] = ["over_ceiling", "failures", "stale"];

/**
 * BOS-4308: the reasons the CEO already answered for this repo in the last 24 hours, read from the answered cards' rows (never
 * from memory, so a restart does not bring the card back). A card withdrawn by hand counts as answered; one the sweep withdrew
 * itself (back within limits) does not. A card from before reasons were recorded quietens every reason.
 */
async function answeredCiSweepReasons(db: ReviewCtx["db"], companyId: string, repo: string, now: Date): Promise<Set<CiSweepReason>> {
  const rows = await db
    .select({ context: decisions.context })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`,
        sql`${decisions.context}->'ciBranchSweep'->>'repo' = ${repo}`,
        sql`(${decisions.status} = 'answered' or (${decisions.status} = 'withdrawn' and coalesce(${decisions.context}->'withdrawn'->>'by', '') <> 'system'))`,
        sql`${decisions.answeredAt} >= ${new Date(now.getTime() - CI_BRANCH_ALERT_QUIET_MS).toISOString()}`,
      ),
    );
  // not state: a local built fresh from the database rows on each call.
  const out = new Set<CiSweepReason>();
  for (const r of rows) {
    const reasons = (r.context as { ciBranchSweep?: { reasons?: unknown } } | null)?.ciBranchSweep?.reasons;
    const list = Array.isArray(reasons) ? reasons.filter((x): x is CiSweepReason => CI_SWEEP_REASONS.includes(x as CiSweepReason)) : CI_SWEEP_REASONS;
    for (const x of list) out.add(x);
  }
  return out;
}

async function clearCiSweepAlert(db: ReviewCtx["db"], companyId: string, repo: string, note: string, at: Date): Promise<void> {
  await db
    .update(decisions)
    .set({
      status: "withdrawn",
      answeredAt: at,
      dedupeKey: null,
      context: mergeContext({ withdrawn: { by: "system", note, at: at.toISOString() } }),
    })
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "open"),
        sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`,
        sql`${decisions.context}->'ciBranchSweep'->>'repo' = ${repo}`,
      ),
    );
}

/**
 * BOS-1749: deletes bossman-ci/* branches on each GitHub project's repo whose commit is older than `maxAgeMs` and whose ticket
 * has no CI wait or pre-review run active here. Catches what the gate's own cleanup missed (a restart mid-check, a refused delete).
 * Only branches named bossman-ci/ are ever listed or deleted (git-hosts.ts). Repos and tokens come from the projects themselves.
 * BOS-4242: it is also the one place the gate's CI branches are deleted, in one throttled pass (never at each push or merge), so a
 * ticket's branch lives from its first push until it merges or its ticket is gone. A branch is kept while its ticket is open
 * and unmerged (backlog, ready, in progress, blocked, waiting, review), while a merge of that ticket is running, or while a
 * pre-review GitHub CI run is active; a merged ticket, including one still watching its after-merge checks, has its branch deleted
 * in a later pass. A ticket not in the table any more counts as gone, so its branch uses the 6-hour age rule.
 * BOS-4308: capped at CI_BRANCH_MAX_DELETES_PER_PASS (5) deletes per 30-minute pass (at most 10/hour), routed through BOS-4241's
 * hourly GitHub write limiter. Every delete refusal is logged with branch, token name, HTTP status and redacted message rather than
 * swallowed silently. Raises one CEO alert card (withdrawn once back within limits) if a pass sees > 25 live branches, > 5
 * consecutive delete failures, or an un-deleted branch > 24 h old whose ticket is merged, closed or gone (never for open tickets).
 */
export async function sweepCiBranches(
  this: ReviewSelf,
  ctx: ReviewCtx,
  maxAgeMs = 6 * 3_600_000,
  opts?: { maxDeletes?: number },
): Promise<{ repos: number; deleted: string[]; failed: number }> {
  const { db, deps, ciWaits, prTarget, landings, ciSweepFailures } = ctx;
  const out = { repos: 0, deleted: [] as string[], failed: 0 };
  if (!deps.gitHosts) return out;
  const maxDeletes = Math.max(0, Math.floor(opts?.maxDeletes ?? CI_BRANCH_MAX_DELETES_PER_PASS));
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ? deps.now() : new Date();
  const nowMs = now.getTime();
  const rows = await db.select({ id: projects.id, companyId: projects.companyId, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase }).from(projects).where(eq(projects.gitHost, "github"));
  const seen = new Set<string>(); // not state: local to this call
  let attempted = 0;
  for (const p of rows) {
    const target = await prTarget(p.companyId, p.repoUrl, p.gitHost, p.gitApiBase, p.id).catch(() => null);
    if (!target) continue;
    const key = `${target.cfg.apiBase}/${target.cfg.owner}/${target.cfg.repo}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.repos++;
    const repoName = `${target.cfg.owner}/${target.cfg.repo}`;
    try {
      // BOS-4242: while GitHub's rate-limit wait for this repo is active (BOS-4319), make no call and keep its branches for
      // a later pass instead of sleeping on the wait inside the delete pass.
      if (await deps.githubRateLimit?.active(repoName).catch(() => null)) continue;
      // BOS-4242/BOS-4238: ref and commit reads stay on GIT_TOKEN; deletes go out with the second account's GIT_CI_TOKEN
      // when the company granted one (never falling back to GIT_TOKEN), and make no call while that token is paused.
      const ciToken = await deps.gitCiToken?.(p.companyId).catch(() => undefined);
      const ciDelete = !!ciToken && ciToken !== target.token;
      if (ciDelete && (await activeCiPause(db, p.companyId).catch(() => null))) continue;
      const deleteTokenName = ciDelete ? "GIT_CI_TOKEN" : "GIT_TOKEN";
      const deleteCfg = ciDelete ? { ...target.cfg, tokenName: "GIT_CI_TOKEN" } : target.cfg;
      const deleteToken = ciDelete ? ciToken! : target.token;
      const refs = await deps.gitHosts.ciBranchRefs(target.cfg, target.token);
      let streak = ciSweepFailures.get(key) ?? 0;
      let lastRefusal: string | null = null;
      let deletedThisRepo = 0;
      let failedThisRepo = 0;
      let keptOpen = 0;
      let activeRuns = 0;
      let eligibleLeft = 0;
      let staleUndeleted = 0;
      let deletesStopped = attempted >= maxDeletes;
      for (const b of refs) {
        const suffix = b.branch.slice(CI_BRANCH_PREFIX.length);
        if (ciWaits.has(suffix)) {
          activeRuns++;
          continue;
        }
        const id = ciBranchTicket(b.branch);
        // BOS-4308: never delete a branch whose ticket has an active pre-review GitHub CI run (in memory or recorded in DB).
        if (id && (deps.preflightActive?.(id) || (await pendingPreflight(db, id, now)))) {
          activeRuns++;
          continue;
        }
        const info = id ? await ciBranchState(db, id, landings) : { state: "unknown" as const, lastActivityAt: null };
        // BOS-4242: a known open (or running) ticket keeps its branch; a known merged/done ticket loses it in this pass
        // whatever the commit age. BOS-1749's 6-hour rule applies only to a branch whose ticket is gone from the table or
        // whose name is not a ticket id, and only those branches cost the extra commit-date read.
        if (info.state === "keep") {
          keptOpen++;
          continue;
        }
        if (deletesStopped) {
          if (info.state === "delete") {
            eligibleLeft++;
            if (info.lastActivityAt && nowMs - info.lastActivityAt.getTime() >= CI_BRANCH_STALE_MS) staleUndeleted++;
          }
          continue;
        }
        let unknownAgeMs: number | null = null;
        if (info.state === "unknown") {
          unknownAgeMs = nowMs - (await deps.gitHosts.ciBranchCommittedAt(target.cfg, target.token, b.sha));
          if (unknownAgeMs < maxAgeMs) continue;
        }
        attempted++;
        if (attempted >= maxDeletes) deletesStopped = true;
        const res = await deps.gitHosts.deleteCiBranch(deleteCfg, deleteToken, b.branch, { tokenName: deleteTokenName, companyId: p.companyId, projectId: p.id });
        if (res.ok) {
          out.deleted.push(b.branch);
          deletedThisRepo++;
          streak = 0;
          ciSweepFailures.set(key, 0);
          continue;
        }
        out.failed++;
        failedThisRepo++;
        eligibleLeft++;
        if (
          (unknownAgeMs !== null && unknownAgeMs >= CI_BRANCH_STALE_MS) ||
          (info.lastActivityAt && nowMs - info.lastActivityAt.getTime() >= CI_BRANCH_STALE_MS)
        ) {
          staleUndeleted++;
        }
        streak++;
        ciSweepFailures.set(key, streak);
        const refusal = res.refusal;
        const statusText = refusal?.status ? `HTTP ${refusal.status}` : "no HTTP status";
        const saidText = refusal?.said ?? "no reason returned";
        lastRefusal = `${statusText}: ${saidText}`;
        // BOS-4308: log every delete refusal explicitly rather than swallowing errors silently.
        log(`CI branch sweep (${repoName}): refused deleting ${b.branch} with ${deleteTokenName} (${lastRefusal}; consecutive failures: ${streak})`);
        const kind = refusal ? actionsRefusalKind(refusal.status, refusal.said, { rateLimited: refusal.rateLimited }) : "other";
        // BOS-4242: a rate-limited refusal stops this pass so it stops asking GitHub for every remaining branch; the rest
        // wait for the next pass (30 minutes on).
        if (kind === "rate_limited") {
          deletesStopped = true;
          continue;
        }
        // BOS-4238: a refused second account (suspended, blocked or revoked) pauses it and stops further deletes for this
        // company; GIT_TOKEN is never used in its place.
        if (ciDelete && refusal && kind === "stopped") {
          await pauseCiToken(db, p.companyId, refusal).catch(() => undefined);
          deletesStopped = true;
          continue;
        }
        // BOS-4308: once consecutive delete failures pass 5, stop hitting GitHub in this pass and raise the CEO alert card below.
        if (streak > CI_BRANCH_MAX_CONSECUTIVE_FAILURES) deletesStopped = true;
      }
      // BOS-4308 (infra review): a pass with no failed delete that was not stopped early tried every eligible branch, so
      // nothing refused is left. The refused branches went another way (deleted by hand, or GitHub deleted them but the
      // answer was lost), so the streak ends here; otherwise only a later successful delete could end it and the card
      // would stay open, and come back after each answer.
      if (failedThisRepo === 0 && !deletesStopped && eligibleLeft === 0 && streak !== 0) {
        streak = 0;
        ciSweepFailures.set(key, 0);
      }
      const remaining = refs.length - deletedThisRepo;
      const overCeiling = refs.length > CI_BRANCH_CEILING;
      const tooManyFailures = streak > CI_BRANCH_MAX_CONSECUTIVE_FAILURES;
      const caughtUp = attempted < maxDeletes || failedThisRepo > 0;
      const staleOver24h = caughtUp ? staleUndeleted : 0;
      const hasStaleOver24h = staleOver24h > 0;
      if (overCeiling || tooManyFailures || hasStaleOver24h) {
        const reasonCodes: CiSweepReason[] = [...(overCeiling ? ["over_ceiling" as const] : []), ...(tooManyFailures ? ["failures" as const] : []), ...(hasStaleOver24h ? ["stale" as const] : [])];
        // BOS-4308 (infra review): after the CEO answers, stay quiet about the same reasons for 24 hours; a new reason raises
        // a card sooner. A failed read raises nothing this pass (the next pass reads again).
        const answered = deps.alert ? await answeredCiSweepReasons(db, p.companyId, repoName, now).catch(() => null) : null;
        const newReason = !!answered && reasonCodes.some((r) => !answered.has(r));
        if (deps.alert && newReason && !(await hasOpenCiSweepAlert(db, p.companyId, repoName).catch(() => false))) {
          const breakdown = [
            `${keptOpen} kept for open tickets`,
            ...(activeRuns > 0 ? [`${activeRuns} active CI`] : []),
            `${eligibleLeft} eligible for deletion`,
            ...(deletedThisRepo > 0 ? [`${deletedThisRepo} deleted this pass`] : []),
          ].join(", ");
          const reasons: string[] = [];
          if (overCeiling) reasons.push(`saw ${refs.length} live bossman-ci/* branches (ceiling: ${CI_BRANCH_CEILING}; ${breakdown})`);
          if (hasStaleOver24h) {
            reasons.push(`left ${staleOver24h} un-deleted bossman-ci/* ${staleOver24h === 1 ? "branch" : "branches"} older than 24 hours once caught up`);
          }
          if (tooManyFailures) reasons.push(`hit ${streak} consecutive branch-delete failures (limit: ${CI_BRANCH_MAX_CONSECUTIVE_FAILURES}${lastRefusal ? `; last refusal: ${lastRefusal}` : ""})`);
          await deps.alert({
            companyId: p.companyId,
            kind: "ci_branch_sweep",
            from: "ceo",
            why: `CI branch sweep on ${repoName} ${reasons.join(" and ")}`,
            dedupeKey: `ci-branch-sweep:${p.companyId}:${repoName}:${nowMs}`,
            context: {
              ciBranchSweep: {
                repo: repoName,
                reasons: reasonCodes,
                branches: refs.length,
                remaining,
                keptOpen,
                eligibleLeft,
                staleUndeleted,
                consecutiveFailures: streak,
                ceiling: CI_BRANCH_CEILING,
              },
            },
            question:
              `The leftover CI branch sweep on ${repoName} ${reasons.join(" and ")}. ` +
              `Boss Man caps deletes at ${CI_BRANCH_MAX_DELETES_PER_PASS} per 30-minute pass (at most ${CI_BRANCH_MAX_DELETES_PER_PASS * 2}/hour) through the hourly GitHub write limiter to keep live bossman-ci/* branches under ${CI_BRANCH_CEILING} (with no un-deleted branch whose ticket is merged, closed or gone older than 24 hours once caught up). ` +
              `Check server logs for the logged refusals, review merge_line_records (what: "github_calls"), and check ${deleteTokenName}'s access if deletes keep failing.`,
          });
        }
      } else if (remaining <= CI_BRANCH_CEILING && streak === 0) {
        await clearCiSweepAlert(
          db,
          p.companyId,
          repoName,
          `CI branch sweep on ${repoName} is back within limits (${remaining} live bossman-ci/* branches, 0 un-deleted leftovers older than 24 hours, 0 consecutive failures).`,
          now,
        ).catch(() => undefined);
      }
    } catch (err) {
      out.failed++;
      log(`CI branch sweep (${repoName}) failed: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * BOS-4242: a ticket's branch state for the sweep. `keep`: the ticket is open and unmerged, or its merge is running (or the
 * server started one and lost it); `delete`: the ticket exists and has merged or closed, including one still `watching` its
 * after-merge checks; `unknown`: there is no such ticket, so BOS-1749's 6-hour age rule decides.
 */
async function ciBranchState(db: ReviewCtx["db"], ticketId: string, landings: ReviewCtx["landings"]): Promise<{ state: "keep" | "delete" | "unknown"; lastActivityAt: Date | null }> {
  const [row] = await db.select({ state: tickets.systemState, mergeCommit: tickets.mergeCommit, lastActivityAt: tickets.lastActivityAt }).from(tickets).where(eq(tickets.id, ticketId));
  if (!row) return { state: "unknown", lastActivityAt: null };
  if (landings.get(ticketId)?.state === "running") return { state: "keep", lastActivityAt: row.lastActivityAt };
  return { state: row.mergeCommit === null && row.state !== "done" ? "keep" : "delete", lastActivityAt: row.lastActivityAt };
}

/** BOS-4242/BOS-4308: minimum interval between CI branch delete passes (30 minutes × max 5 deletes = at most 10 deletes/hour). */
export const CI_BRANCH_BATCH_MS = 30 * 60_000;

export type CiBranchPassResult = { deletes: number; failed: number };

/**
 * BOS-4242: the one delete pass for the gate's bossman-ci/* branches, at most once every CI_BRANCH_BATCH_MS. Three callers
 * share one throttle and one clock:
 * - `ask()` is the merge gate after a merge: it brings the pass forward, and if the window is closed (or a pass is running)
 *   it queues the pass for `pending()` instead of dropping it.
 * - `pending()` is the minute sweep: it runs only a queued pass, so idle minutes make no GitHub request.
 * - `idle()` is the BOS-1749 leftover sweep (first at 5 minutes, then every 30): it runs when the window is open and never queues.
 * `everyMs` and the clock are tests'.
 */
export function ciBranchBatcher(o: { everyMs?: number; now?: () => number } = {}) {
  const everyMs = o.everyMs ?? CI_BRANCH_BATCH_MS;
  const now = o.now ?? Date.now;
  // shortcut: in-process throttle; lost on restart, harmless because a fresh process runs one pass at once and the sweep is idempotent.
  let last = -Infinity;
  let busy: Promise<CiBranchPassResult> | null = null;
  let pending = false;
  const start = (sweep: () => Promise<{ deleted: string[]; failed: number }>): Promise<CiBranchPassResult> | null => {
    if (busy) return null;
    if (now() - last < everyMs) return null;
    last = now();
    pending = false;
    const p = sweep()
      .then((r) => ({ deletes: r.deleted.length, failed: r.failed }))
      .finally(() => {
        busy = null;
      });
    busy = p;
    return p;
  };
  return {
    /** A merge asks: run now if the window is open, else queue the pass for `pending()`; null when nothing ran now. */
    ask: (sweep: () => Promise<{ deleted: string[]; failed: number }>): Promise<CiBranchPassResult> | null => {
      const pass = start(sweep);
      if (!pass) pending = true;
      return pass;
    },
    /** The minute sweep: run a queued pass once the window opens; null when none is queued, one is running or still throttled. */
    pending: (sweep: () => Promise<{ deleted: string[]; failed: number }>): Promise<CiBranchPassResult> | null => (pending ? start(sweep) : null),
    /** The idle BOS-1749 sweep: run if the window is open, never queue. */
    idle: (sweep: () => Promise<{ deleted: string[]; failed: number }>): Promise<CiBranchPassResult> | null => start(sweep),
  };
}

export async function setMergeCarry(this: ReviewSelf, ctx: ReviewCtx, on: boolean) {
  const { db } = ctx;
  await db.insert(settings).values({ key: MERGE_CARRY_KEY, value: on }).onConflictDoUpdate({ target: settings.key, set: { value: on } });
  return on;
}

export async function setMergeRetarget(this: ReviewSelf, ctx: ReviewCtx, on: boolean) {
  const { db } = ctx;
  await db.insert(settings).values({ key: MERGE_RETARGET_KEY, value: on }).onConflictDoUpdate({ target: settings.key, set: { value: on } });
  return on;
}

export async function setMergeTurnMinutes(this: ReviewSelf, ctx: ReviewCtx, minutes: number) {
  const { db } = ctx;
  const value = Math.max(0, Math.min(Math.floor(minutes), MERGE_TURN_MAX_MIN));
  await db.insert(settings).values({ key: MERGE_TURN_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  return value;
}

export async function setTemplates(this: ReviewSelf, ctx: ReviewCtx, companyId: string, patch: Partial<GitTemplates>) {
  const { db, templates } = ctx;
  const next = { ...(await templates(companyId)), ...patch };
  await db.insert(settings).values({ key: `git_templates:${companyId}`, value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
  return next;
}

/** Asks the agent to commit, or to push and open a PR, using the company's templates. */
export async function gitAction(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, action: "commit" | "pr") {
  const { ticketWithRepo, templates, tellAgent } = ctx;
  const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId);
  if (!repoUrl) throw new ReviewError(422, "That ticket's project has no git repo.");
  const tpl = (await templates(t.companyId))[action];
  const text = renderTemplate(tpl, { branch: t.branch ?? `bossman/${t.id}`, base_ref: defaultBranch, ticket: t.title });
  return { delivered: await tellAgent(t, text, action === "pr" ? "open pr" : "commit"), message: text };
}
