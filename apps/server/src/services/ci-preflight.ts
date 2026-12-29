// BOS-1664 (R30 part 1): GitHub's own CI jobs on a branch that changes CI or image files, before review.
// request_check starts it: the branch merged with main goes to bossman-ci/<ticket> (the gate's push, ci-publish.ts), GitHub's
// run is read, and the result is kept (check_results kind "ci_preflight"), told on the ticket and sent in a wake. The move to
// review is refused until the run for the branch's current head passed, or the author marked the job not applicable with a reason.
import { and, desc, eq, inArray } from "drizzle-orm";
import type { MergeResult, WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { checkJobs, checkResults, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { serverIsGoLive } from "./go-live-wait.js";
import { CI_TIMING, CiPublishError, needsEarlyGithubRun, publishAndWait, timedOutJobs, touchesGithubOnlyJobs, touchesWorkflows, type CiOutcome, type CiPauseGate, type CiTarget, type CiTiming } from "./ci-publish.js";
import { SAFE_TEST_PATH, repoRelative } from "./ci-flake.js";
import type { CiRun, GitHostConfig, gitHostService } from "./git-hosts.js";
import { GithubWaitCancelled } from "./github-rate-limit.js";
import { ciBudgetWaitWords, type GithubWriteWait } from "./github-write-limiter.js";

/**
 * BOS-4255: the target of the pre-review GitHub run. Its Actions writes (re-running a cancelled or timed-out run) use the second
 * account's token (GIT_CI_TOKEN) alone, obey the same pause as the merge's (BOS-4238), and never use GIT_TOKEN, the owner's own
 * token: with no second token, a paused one or a refusal the re-run is skipped and the ticket says so (`ownerTokenNeverWrites`).
 * Built here, in one place, so a new caller can't forget the second token. `pause` is ciPauseGate(db, companyId) (passed in, as
 * ci-token-pause.ts reaches this file through review-holds.ts). GIT_TOKEN still reads runs and logs.
 */
export const preflightTarget = (cfg: GitHostConfig, tokens: { token: string; ciToken?: string }, pause: CiPauseGate): CiTarget => ({
  cfg,
  token: tokens.token,
  ...(tokens.ciToken ? { actionsToken: tokens.ciToken } : {}),
  pause,
  ownerTokenNeverWrites: true,
});

/** BOS-4255: what the ticket reads when GitHub CI before review is skipped for a pause. Nothing failed and nothing is asked of the author. */
const skippedText = (said: string) =>
  `GitHub CI before review is skipped: GitHub CI is paused because GitHub refused the second account's token (${said}). No test failed, and the owner's own token is not used in its place. The merge waits for GitHub CI after the reviews; nothing to do.`;

/** BOS-4255: GitHub CI is paused (GitHub refused the second account's token), so no pre-review run starts; null when it is not. */
const pausedNow = async (ctx: { target: CiTarget }) =>
  ctx.target.actionsToken && ctx.target.actionsToken !== ctx.target.token ? ((await ctx.target.pause?.active().catch(() => null)) ?? null) : null;

export const PREFLIGHT_KIND = "ci_preflight";
export const PREFLIGHT_NA_KIND = "ci_preflight_na";
/** A run was started for this sha (detail: the agent to wake); with no PREFLIGHT_KIND row after it, a restart lost the run. */
export const PREFLIGHT_STARTED_KIND = "ci_preflight_started";
export const PREFLIGHT_ACTIVITY = "ci_preflight";
/** BOS-2284: GitHub's run for this sha waits for the local quick check on it to pass (detail: the agent to wake). */
export const PREFLIGHT_WAITING_KIND = "ci_preflight_waiting";
/** BOS-2284: the quick check on this sha did not pass, so GitHub's run was never started (kept so the skip is recorded once). */
export const PREFLIGHT_SKIPPED_KIND = "ci_preflight_skipped";

/** BOS-4423: one run's handle on its own push: abort() cancels it while it still waits for budget; `cancelled` says it was. */
type PushControl = { ac: AbortController; why?: string; settled?: boolean; cancelled?: boolean };

/** BOS-4423: what a pre-flight push is given so the hourly GitHub write limiter can cancel it and report its wait. */
export type PreflightPush = { signal?: AbortSignal; onWait?: (wait: GithubWriteWait | null) => void };

/**
 * BOS-4231: GitHub's run could not start for a reason no branch caused (the git host refused the push or was unreachable, or a
 * merge-check fix is open). Detail: "<agent>|<wf mark or empty>|<push or fix>|<words>". Not a result: the ticket stays held
 * as "Being checked" with its quick-check pass, and the run is started again by itself (retryDeferred).
 */
export const PREFLIGHT_DEFERRED_KIND = "ci_preflight_deferred";
/** BOS-4231: a lasting refusal was escalated to the CEO (once per refusal episode). Detail: the host's words. */
export const PREFLIGHT_ESCALATED_KIND = "ci_preflight_escalated";
/** BOS-4231: a run got through after an escalation, ending that refusal episode. */
const PREFLIGHT_RECOVERED_KIND = "ci_preflight_recovered";
/** How long after a refused push the run is tried again. A merge-check fix needs no wait: it is looked at on every sweep. */
export const DEFER_RETRY_MS = 30 * 60_000;
/** BOS-4231: a refusal still holding this long wakes the CEO once, with the git host's own words. */
export const DEFER_ESCALATE_MS = 2 * 60 * 60_000;
/**
 * BOS-4231: what a git host says when it refuses the account or can't be reached (a suspended account, 401/403, a dead host).
 * Matched only on the git push's own failure (see hostRefusedPush): a secrets-scan block or a runner-local error is never a host
 * refusal. Bare status numbers and "permission denied" are not matched: a path like auth.ts:403 or a local EACCES must not look
 * like a refused push.
 */
const HOST_REFUSED = /suspend|unauthori[sz]ed|forbidden|authentication failed|access denied|bad credentials|could not read from remote|could not resolve host|unable to access|failed to connect to|operation timed out|network is unreachable|temporary failure in name resolution|empty reply from server|ssh: connect to host|couldn't connect to server|connection (?:refused|reset|timed out)|econn(?:refused|reset)|enotfound|service unavailable|bad gateway|(?:returned error|http error|http status|status code):? (?:401|403|502|503|504)\b|http (?:401|403|502|503|504)\b/i;
/**
 * BOS-4231: a refusal the git host sends about the branch's own content (a too-large file, a secret-scanning block, a
 * repository rule). It can name a path like docs/suspend-demo.mp4 or auth.ts:403, so it is checked before HOST_REFUSED:
 * such a refusal goes back to the author, not held as the host's fault. A large-file warning is included because git may
 * report an oversized push only as "the remote end hung up unexpectedly" or "early EOF".
 */
const BRANCH_REFUSED = /pre-receive hook declined|push declined due to repository rule violations|\bGH0\d{2}\b|exceeds GitHub's file size limit|File .+? is \d+(?:\.\d+)? (?:KB|MB|GB)\b/i;
/** The runner's error for a git push that git itself refused: "Couldn't push the merge commit to <branch> for the git host's CI: <stderr>". */
const RUNNER_PUSH_FAILURE = /^Couldn't push (?:the merge commit to \S+ for the git host's CI|the renumbered branch|[^:]+): /;
/** The runner's error for a fetch from the git host: "git fetch failed (exit 128): <stderr>". */
const RUNNER_FETCH_FAILURE = /^git fetch failed \(exit \d+\): /;
/** The runner stopped a fetch that timed out: the host could not be reached. */
const RUNNER_FETCH_TIMEOUT = /^git fetch timed out after \d+ s and was stopped$/i;
/** Node's own exec error shape for a git fetch or push (untimed path): "Command failed: git fetch ...". */
const NODE_GIT_FAILURE = /^Command failed: git (?:fetch|push)\b/i;
/** An error the runner raised itself (a secrets-scan block, a conflicts answer, a local failure): never a host refusal. */
const NOT_A_PUSH_ERROR = /^(?:Not pushed to GitHub|The runner answered|GitHub's CI run could not be started|The commit to publish)/i;
/** A git client's own stderr line, without the runner's wrapper: remote:/fatal:/ssh:/HTTP 401/returned error/connection errors. */
const GIT_STDERR_LINE = /^(?:remote:|fatal:|error:|ssh:|warning:|The requested URL|Could not resolve host|Connection (?:refused|reset|timed out)|HTTP (?:401|403|502|503|504)\b)/i;
/**
 * BOS-4621: the host's own words for a refused push or fetch, as the ticket page shows them. The runner wraps git's stderr
 * ("Couldn't push the merge commit to bossman-ci/<ticket> for the git host's CI: <stderr>"); strip that wrapper, keep the
 * "remote:" line if git had one, else what follows "unable to access '<url>':", and only then cap the length, so the
 * wrapper cannot push the actual reason out.
 */
export function hostRefusalWords(message: string): string {
  let text = message;
  for (let i = 0; i < 3; i++) {
    const stripped = text.replace(RUNNER_PUSH_FAILURE, "").replace(RUNNER_FETCH_FAILURE, "").replace(/^Command failed: git (?:fetch|push)[^\n]*\n?/i, "").trim();
    if (stripped === text) break;
    text = stripped;
  }
  const remote = [...text.matchAll(/\bremote:\s*([^\n]*)/gi)].map((m) => m[1]!.trim()).filter(Boolean);
  const joined = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" ");
  const afterAccess = /unable to access '[^']*':\s*([\s\S]+)$/i.exec(joined)?.[1];
  const words = remote.length ? remote.join(" ") : (afterAccess ?? joined.replace(/^(?:fatal|error):\s*/i, ""));
  return words.replace(/\s+/g, " ").replace(/[\s.]+$/, "").trim().slice(0, 200).trimEnd();
}
export const hostRefusedPush = (message: string) => {
  if (NOT_A_PUSH_ERROR.test(message)) return false;
  if (BRANCH_REFUSED.test(message)) return false;
  if (RUNNER_FETCH_TIMEOUT.test(message)) return true;
  if (!RUNNER_PUSH_FAILURE.test(message) && !RUNNER_FETCH_FAILURE.test(message) && !NODE_GIT_FAILURE.test(message) && !GIT_STDERR_LINE.test(message)) return false;
  return HOST_REFUSED.test(message);
};

/** What the service needs from the project's host and runner; null: GitHub CI can't be used here, so nothing is asked or refused. */
export type PreflightContext = {
  target: CiTarget;
  /** workspace.merge phase "prepare": the branch merged with main, kept, not pushed. */
  prepare: () => Promise<MergeResult>;
  /**
   * workspace.merge phase "publish": push that commit to bossman-ci/<ticket>.
   * BOS-4423: `push.signal` cancels the push while it still waits for GitHub write budget (it then pushes nothing and spends no
   * slot, and rejects), and `push.onWait` is told when the hourly GitHub write limiter holds it and when the slot opens (null).
   */
  publish: (commit: string, needsMainWorkflows?: boolean, push?: PreflightPush) => Promise<MergeResult>;
  /**
   * BOS-2300: the runner pushes the commit with main's workflow files (feature "ci-publish-main-workflows"), so a branch that
   * edits workflows can have its early run too. Absent: such a branch gets none before review.
   */
  mainWorkflows?: boolean;
  /**
   * Phase "unpublish", best effort. BOS-4242: no longer called at a run's end (the branch stays for the throttled sweep);
   * kept so a caller that still wants the branch gone at once, and the context's own rate-limit handling, can use it.
   */
  unpublish: () => Promise<unknown>;
};

export type PreflightDeps = {
  hosts: Pick<ReturnType<typeof gitHostService>, "ciStatus" | "failures" | "workflowRuns" | "rerunRun" | "fileText">;
  context: (ticket: { id: string; companyId: string; projectId: string }) => Promise<PreflightContext | null>;
  wake?: (agentId: string, w: { ticketId: string; reason: string; note: string; priority?: number }) => PromiseLike<unknown> | unknown;
  timing?: CiTiming;
  log?: (line: string) => void;
  /** BOS-2880: settles a ticket held as "Being checked" once a run has ended (check-hold's settle); without it the agent is woken as before. */
  settleHold?: (ticketId: string) => PromiseLike<"released" | "bounced" | "waiting" | "none"> | "released" | "bounced" | "waiting" | "none";
  /**
   * BOS-3118: starts the merge of a ticket approved while this run went (review-holds pendingPreflight held it, since the
   * merge's own push to the same bossman-ci branch would cancel this run). Without it the release sweep does it a little later.
   */
  releaseHolds?: (ticketId: string) => PromiseLike<unknown> | unknown;
  /**
   * BOS-4231: the open merge-check fixes ("BOS-n") this ticket waits on. While there are any, GitHub's run is not started (it
   * pushes through the account the broken gate uses) and the ticket stays held; the run starts by itself once they are live.
   * Without it nothing is held back.
   */
  fixes?: (ticketId: string) => Promise<string[]>;
  /**
   * BOS-4231: tells the ticket's company CEO once that a refused push has held a ticket past DEFER_ESCALATE_MS. Returns false
   * (or throws) when nobody could be told, so the next sweep tries again; without it nothing is escalated.
   */
  wakeCeo?: (t: { id: string; companyId: string; title: string }, note: string) => PromiseLike<boolean> | boolean;
};

/**
 * BOS-3262: GitHub's CI before review only for the company whose merges this server deploys. Which files need it
 * (touchesGithubOnlyJobs) is a list of Boss Man's own folders and images; another company's repo has its own CI, which
 * its merge gate already waits for. Another company gets no context, so its project can't run the early jobs.
 * BOS-3461: stays on the oldest company (Boss Man's own repo), not the company the owner chose to get server alerts.
 */
export function homeCompanyOnly<T>(db: Db, context: (t: { id: string; companyId: string; projectId: string }) => Promise<T | null>) {
  return async (t: { id: string; companyId: string; projectId: string }): Promise<T | null> => ((await serverIsGoLive(db, t.companyId)) ? context(t) : null);
}

/** BOS-2880: where GitHub's CI before review stands for a commit, as the "Being checked" hold reads it. */
export type PreflightHoldState = { state: "none" | "passed" | "waiting" } | { state: "failed"; detail: string } | { state: "deferred"; detail: string };

/** BOS-4231: a current deferral, for the screens that describe a held ticket ("waits on BOS-n" or the git host refused/unreachable). */
export type PreflightDeferred = { why: "push" | "fix"; fixes: string[]; /** BOS-4621: the host's own words for a refused push, when kept. */ hostWords?: string };

/** A deferred row's detail ("<agent>|<mark>|<why>|<since ms>|<words>"; the words may hold "|"). Older rows lack the since. */
const parseDeferred = (detail: string) => {
  const [agentId = "", mark = "", why = "", fourth = "", ...rest] = detail.split("|");
  const timed = /^\d+$/.test(fourth);
  return {
    agentId,
    needsMain: mark === WORKFLOW_MARK,
    why: why === "fix" ? ("fix" as const) : ("push" as const),
    since: timed ? Number(fourth) : null,
    words: (timed ? rest : [fourth, ...rest]).join("|"),
  };
};

/**
 * BOS-4231: the current CI deferral of each ticket, for the Board, the ticket page and the watchdog. A deferral is current
 * when no newer start, result, wait or not-applicable row exists (a retry is then running or the hold ended), and no newer
 * pre-review check job or GitHub CI row exists for a different commit (a newer commit is then what is being checked).
 */
export async function activeDeferredFor(db: Db, ticketIds: string[]): Promise<Map<string, PreflightDeferred>> {
  const out = new Map<string, PreflightDeferred>(); // not state: a local rebuilt from the database on every call
  if (!ticketIds.length) return out;
  const rows = await db
    .select({ ticketId: checkResults.ticketId, sha: checkResults.sha, detail: checkResults.detail, at: checkResults.at })
    .from(checkResults)
    .where(and(inArray(checkResults.ticketId, ticketIds), eq(checkResults.kind, PREFLIGHT_DEFERRED_KIND)))
    .orderBy(desc(checkResults.at));
  const newest = new Map<string, { sha: string | null; detail: string | null; at: Date }>(); // not state: a local of this call
  for (const r of rows) if (!newest.has(r.ticketId)) newest.set(r.ticketId, r);
  if (!newest.size) return out;
  const ids = [...newest.keys()];
  const others = await db
    .select({ ticketId: checkResults.ticketId, sha: checkResults.sha, at: checkResults.at })
    .from(checkResults)
    .where(and(inArray(checkResults.ticketId, ids), inArray(checkResults.kind, [PREFLIGHT_STARTED_KIND, PREFLIGHT_WAITING_KIND, PREFLIGHT_KIND, PREFLIGHT_NA_KIND])));
  const jobs = await db
    .select({ ticketId: checkJobs.ticketId, commit: checkJobs.commit, queuedAt: checkJobs.queuedAt, endedAt: checkJobs.endedAt })
    .from(checkJobs)
    .where(and(inArray(checkJobs.ticketId, ids), eq(checkJobs.kind, "pre_review")));
  for (const [ticketId, r] of newest) {
    if (!r.sha || !r.detail) continue;
    if (others.some((o) => o.ticketId === ticketId && o.sha && o.at > r.at)) continue;
    if (jobs.some((j) => j.ticketId === ticketId && j.commit !== r.sha && (j.queuedAt > r.at || (j.endedAt !== null && j.endedAt > r.at)))) continue;
    const d = parseDeferred(r.detail);
    const fixes = d.why === "fix" ? (/^Waits on (.*?)(?:, which fixes the merge check|$)/.exec(d.words)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : [];
    // BOS-4621: the host's own words are the parenthetical deferredPushWords keeps for a refused push. Rows written
    // before this fix still hold the runner's wrapper, so clean them here too.
    const pushWords = d.why === "push" ? (/could not be reached \(([\s\S]*?)\)\. That is the account or the host/.exec(d.words)?.[1] ?? /could not be reached \(([\s\S]*)\)\./.exec(d.words)?.[1] ?? "") : "";
    const hostWords = pushWords ? hostRefusalWords(pushWords) : "";
    out.set(ticketId, { why: d.why, fixes, ...(hostWords ? { hostWords } : {}) });
  }
  return out;
}

const short = (s: string) => s.slice(0, 8);

/**
 * BOS-3873: how a "replaced by a newer run" result row began before BOS-3873 stopped writing them. Such a row is not a result:
 * the newer run on the same branch (another server's relaunch after a takeover) reports instead. Readers skip these rows, so
 * one written during a takeover no longer bounces every move to review on that head.
 */
export const SUPERSEDED_DETAIL = "GitHub replaced this CI run with a newer one";
const isSupersededRow = (r: { kind: string; detail: string | null }) => r.kind === PREFLIGHT_KIND && !!r.detail?.startsWith(SUPERSEDED_DETAIL);

/**
 * BOS-2438: a test "reads the workflows" the way check-quick finds whole-repo tests: by what its text does. It reads repo files
 * (a read call) and names the workflow folder. Such a test sees main's workflow files in the early run (BOS-2300), not the
 * branch's edit, so its failure there says nothing about the branch.
 */
const READS_FILES = /readFileSync|readdirSync|readFile\(|readdir\(|statSync|existsSync|git ls-files/;
const NAMES_WORKFLOWS = /\.github\/workflows|["'`]\.github["'`]\s*,\s*["'`]workflows["'`]/;
export const readsWorkflows = (text: string) => READS_FILES.test(text) && NAMES_WORKFLOWS.test(text);

/** BOS-2300: kept in a run's row detail ("<agent>|wf", "<agent>|<tree>|wf"): the branch edits workflows, so only main's may be pushed. */
const WORKFLOW_MARK = "wf";

export function ciPreflightService(db: Db, deps: PreflightDeps) {
  // ticket → head being run and its promise; lost on restart, so a "started" row is kept and recover() restarts the run.
  const running = new Map<string, { head: string; projectId: string; done: Promise<void>; push: PushControl }>();
  // BOS-4423: ticket → when its queued push may go, shown on the ticket.
  // shortcut: lost on restart, harmless because recover() queues the push again and it reports the new slot.
  const budgetWaits = new Map<string, number>();
  const timing = deps.timing ?? CI_TIMING;
  /** BOS-4423: cancels a run's push while it still waits (for the rate-limit gate or the hourly write budget); a push already sent is left alone. */
  const abortQueuedPush = (push: PushControl, why: string) => {
    if (push.settled || push.ac.signal.aborted) return;
    push.why = why;
    push.ac.abort();
  };

  const latest = async (ticketId: string, kind: string, sha?: string) => {
    const rows = await db.select().from(checkResults).where(and(eq(checkResults.ticketId, ticketId), eq(checkResults.kind, kind))).orderBy(desc(checkResults.at)).limit(20);
    return rows.find((r) => (!sha || r.sha === sha) && !isSupersededRow(r));
  };

  async function words(ctx: PreflightContext, o: CiOutcome, merge: string): Promise<{ passed: boolean; text: string }> {
    switch (o.kind) {
      case "passed":
        return { passed: true, text: `GitHub's CI jobs passed on your branch merged with main (${merge}).` };
      case "no_workflows":
        return { passed: true, text: "The merged result has no GitHub workflows, so there are no GitHub-only jobs to run." };
      case "none":
        return { passed: true, text: "GitHub did not start CI for the pushed branch (the workflow may not run on bossman-ci/** branches), so there is nothing to wait for." };
      case "stopped":
        return { passed: false, text: "The run was stopped." };
      // Only the merge gate sets known_red (R40); the pre-flight never sees it, and a failure is never a pass here.
      case "known_red":
        return { passed: false, text: `GitHub's CI jobs failed on your branch merged with main (${merge}) in ${o.jobs.join(", ")}, which also fails on main.` };
      case "timeout":
        return { passed: false, text: `GitHub CI was still running after ${Math.round(timing.ceilingMs / 60_000)} minutes${o.waiting.length ? ` (${o.waiting.join(", ")})` : ""}. Ask again with request_check later, or tell the CEO.` };
      case "not_found":
        return { passed: false, text: `GitHub could not find the pushed branch to read its CI runs (${o.message}). Ask again with request_check; if it keeps happening, tell the CEO.` };
      case "paused":
        // BOS-4255: run() answers a paused run with a "skipped" mark, not a result; kept so the switch stays complete (BOS-4238).
        return { passed: false, text: skippedText(o.said) };
      case "refused":
        return { passed: false, text: `Boss Man can't read GitHub's CI runs for this project (${o.message}). That is the git token's access, not your code: tell the CEO, or mark the job not applicable with a reason if it truly doesn't apply.` };
      case "error":
        return { passed: false, text: `GitHub's CI result couldn't be read (${o.message}). Ask again later; if it keeps happening, tell the CEO.` };
      case "superseded":
        // Not reached from run() (BOS-3873 ends a superseded run there without a result); kept so the switch stays complete.
        return { passed: false, text: `${SUPERSEDED_DETAIL} on the same branch (${short(o.newerSha)}), so no test failed. Ask again with request_check.` };
      case "cancelled":
        return { passed: false, text: `GitHub cancelled the CI run${o.runs.length ? ` (${o.runs.join(", ")})` : ""}${o.rerunTried ? " again after one re-run" : ""}${o.skippedWhy ? `, and ${o.skippedWhy}` : ""}, so no test failed. Ask again with request_check; if it keeps happening, tell the CEO.` };
      case "timed_out":
        return { passed: false, text: `GitHub CI ran out of time: ${timedOutJobs(o.jobs)} was reached on GitHub's machine${o.rerunTried ? ", on the first run and again on its one re-run" : o.skippedWhy ? `, and ${o.skippedWhy}` : ", and Boss Man's token couldn't re-run it"}. No test failed. Ask again with request_check; if it keeps happening, tell the CEO (the job's timeout-minutes in the GitHub workflow file may be too short).` };
      case "failed": {
        const found = await deps.hosts.failures(ctx.target.cfg, ctx.target.token, o.status.failed).catch(() => []);
        const listed = found.length ? found : o.status.failed.map((run) => ({ run, lines: [] as string[] }));
        const body = listed.length
          ? listed.map((f) => `- ${f.run.name}${f.run.url ? ` (${f.run.url})` : ""}${f.lines.length ? `\n${f.lines.map((l) => `  - ${l}`).join("\n")}` : ""}`).join("\n")
          : "- the workflow failed before any job ran; open the commit's checks on GitHub";
        return { passed: false, text: `GitHub's CI jobs failed on your branch merged with main (${merge}):\n${body}\n\nFix them on your branch, commit, and ask again with request_check.` };
      }
    }
  }

  const asideNote = (tests: string[]) =>
    `Set aside, not counted against your branch: ${tests.join(", ")}. Your branch edits workflow files and these tests read them, but the early run pushes main's workflow files, not yours, so they could not test your edit.`;

  /**
   * BOS-2438: which of the failed jobs' tests read the workflow files (judged from the test's text on the pushed branch), and
   * whether anything else failed. `counted` is true unless every failed job names only such tests: an unreadable annotation,
   * a failure in a source file, or a test that doesn't read workflows all count against the branch.
   */
  async function setAside(ctx: PreflightContext, failed: CiRun[], ref: string): Promise<{ tests: string[]; counted: boolean }> {
    const found = await deps.hosts.failures(ctx.target.cfg, ctx.target.token, failed).catch(() => []);
    const tests = new Set<string>();
    let counted = found.length < failed.length || found.length === 0;
    for (const f of found) {
      const paths = (f.paths ?? []).map(repoRelative);
      if (!paths.length) counted = true;
      for (const p of paths) {
        const text = SAFE_TEST_PATH.test(p) ? await deps.hosts.fileText(ctx.target.cfg, ctx.target.token, p, ref).catch(() => null) : null;
        if (text !== null && readsWorkflows(text)) tests.add(p);
        else counted = true;
      }
    }
    return { tests: [...tests].sort(), counted };
  }

  const fixHoldText = (fixes: string[]) => `Waits on ${fixes.join(", ")}, which fixes the merge check: GitHub's CI before review is not started while it is open. Your quick-check pass stands, and the run starts by itself once that ticket is merged and live; nothing to do.`;
  const deferredPushWords = (message: string) => {
    const host = hostRefusalWords(message);
    return `GitHub refused Boss Man's git account or could not be reached${host ? ` (${host})` : ""}. That is the account or the host, not your code. Your quick-check pass stands.`;
  };
  const deferredPushText = (message: string) =>
    `${deferredPushWords(message)} Boss Man tries GitHub's CI again by itself every ${Math.round(DEFER_RETRY_MS / 60_000)} minutes; nothing to do.`;
  const deferredPushUnheldText = (message: string) =>
    `${deferredPushWords(message)} When you move the ticket to review, it waits there as "Being checked" and Boss Man tries GitHub's CI again by itself every ${Math.round(DEFER_RETRY_MS / 60_000)} minutes.`;

  const deferredWords = (detail: string | null) => parseDeferred(detail ?? "").words || "see the ticket";

  /** Masks numbers and hex ids so a changing time ("after 107 ms") or request id adds no ticket line (BOS-4231). */
  const maskWords = (s: string) =>
    s
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "#")
      .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/gi, "#")
      .replace(/\d+/g, "#");

  /**
   * BOS-4231: keeps "GitHub's run is held, not failed" for a commit: a row the hold reads as waiting, and one line on the ticket.
   * One row per refusal episode: a retry refused again refreshes its time, so a ticket held for days gets no row or line per
   * try. The first time of the episode (`since`) is carried across every push refusal on this head, whatever the host's words
   * (git's "failed to connect ... after 107 ms" changes on every try), until a result or not-applicable mark comes in between;
   * so a lasting refusal is escalated once at two hours. Only words that differ after masking numbers/ids add a ticket line.
   * Returns whether the ticket line's words were new.
   */
  async function defer(t: { id: string; companyId: string }, head: string, agentId: string, needsMain: boolean, why: "push" | "fix", text: string): Promise<boolean> {
    const prev = await latest(t.id, PREFLIGHT_DEFERRED_KIND, head);
    const prevD = prev?.detail ? parseDeferred(prev.detail) : null;
    const words = text.slice(0, 800);
    // A result or not-applicable mark recorded after the previous deferral ends that episode; a retry's "started" row does not.
    let ended = false;
    if (prev) {
      for (const k of [PREFLIGHT_KIND, PREFLIGHT_NA_KIND]) {
        const x = await latest(t.id, k, head);
        if (x && x.at > prev.at) ended = true;
      }
    }
    const sameKind = !!prev && !!prevD && prevD.agentId === agentId && prevD.needsMain === needsMain && prevD.why === why;
    // Push refusals share one episode whatever the words or agent/mark on the same head; a fix hold only while its text stands.
    const continues = !!prev && !!prevD && !ended && (why === "fix" ? sameKind : prevD.why === "push");
    const since = continues ? (prevD!.since ?? prev!.at.getTime()) : Date.now();
    const sameWords = sameKind && (why === "push" ? maskWords(prevD!.words) === maskWords(words) : prevD!.words === words);
    const detail = `${agentId}|${needsMain ? WORKFLOW_MARK : ""}|${why}|${since}|${words}`.slice(0, 1100);
    if (continues && prev) {
      await db.update(checkResults).set({ at: new Date(), detail }).where(eq(checkResults.id, prev.id));
      if (sameWords) return false;
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review for commit ${short(head)} is held, not failed: ${text.slice(0, 600)}` }).catch(() => undefined);
      return true;
    }
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: head, kind: PREFLIGHT_DEFERRED_KIND, passed: false, detail });
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review for commit ${short(head)} is held, not failed: ${text.slice(0, 600)}` }).catch(() => undefined);
    return true;
  }

  /** Returns "superseded" when a newer push replaced this run: nothing was kept, and the branch now belongs to that push. */
  async function run(t: { id: string; companyId: string; projectId: string }, agentId: string, head: string, ctx: PreflightContext, needsMain = false, pushCtl: PushControl = { ac: new AbortController() }): Promise<"superseded" | void> {
    let passed = false;
    let pushed = false;
    let deferred = false;
    let deferredMessage = "";
    let text: string;
    // BOS-4423: the push's wait for GitHub write budget is told on the ticket once per slot time, as the merge gate's is.
    let budgetAnnouncedAt: number | null = null;
    const push: PreflightPush = {
      signal: pushCtl.ac.signal,
      onWait: (w) => {
        // The limiter sends null when the slot opens and when a cancelled push leaves its queue.
        if (!w) return void budgetWaits.delete(t.id);
        budgetWaits.set(t.id, w.nextSlotAt);
        if (budgetAnnouncedAt === w.nextSlotAt) return;
        budgetAnnouncedAt = w.nextSlotAt;
        void record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review: ${ciBudgetWaitWords(w.nextSlotAt)}. Nothing to do: Boss Man pushes the branch by itself then, and the ticket's agent is woken with the result.` }).catch(() => undefined);
      },
    };
    // BOS-4255: the second account's token was refused as suspended while the run went (or the pause was already on): the run is
    // skipped, not failed, so the ticket goes on to review. Kept as a not-applicable row, which the hold reads as passed.
    let skipped: string | null = null;
    try {
      const prep = await ctx.prepare();
      if (prep.status === "conflicts") {
        text = `Your branch doesn't merge cleanly with main (${prep.files.join(", ") || "conflicts"}), so GitHub's CI can't be run on it.${prep.why ? ` The gate can't renumber the migration itself: ${prep.why}.` : ""} Merge origin/main into your branch, fix the clash, commit, and ask again.`;
      } else if (prep.status !== "prepared") {
        text = `GitHub's CI could not be run: the merge with main answered "${prep.status}". Commit everything, then ask again.`;
      } else {
        let pushedBranch = "";
        const outcome = await publishAndWait(
          {
            hosts: deps.hosts,
            target: ctx.target,
            timing,
            publish: async (commit) => {
              try {
                const res = await ctx.publish(commit, needsMain ? true : undefined, push);
                if (res.status === "published" && res.hasWorkflows === true) pushed = true;
                return res;
              } catch (err) {
                if (err instanceof GithubWaitCancelled) pushCtl.cancelled = true;
                throw err;
              } finally {
                pushCtl.settled = true; // the push is over (sent or refused): a later abort has nothing queued to cancel
              }
            },
            announce: async (branch) => {
              pushedBranch = branch;
              await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `Pushed your branch merged with main (${short(prep.commit)}) to ${branch} for GitHub's CI jobs. Nothing to do; you are woken with the result.` });
            },
          },
          prep,
          { stopped: false },
        );
        // BOS-3873: a newer push to the same bossman-ci branch replaced this run. Only another launch pushes there before review
        // (BOS-3118 holds the merge's push; one process chains its own runs), i.e. the server that took over and relaunched it
        // in recover(), and that run reports for this head. A result here was newer than that run's start, so the "Being
        // checked" hold read it as the answer and sent the ticket back on every move to review (6 Dec 18:44-19:12). Keep
        // nothing, wake no one, and leave the branch to the newer push.
        if (outcome.kind === "superseded") {
          await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub replaced the CI run for commit ${short(head)} with a newer one on the same branch (${short(outcome.newerSha)}). No test failed; the ticket waits for the newer run's result. Nothing to do.` }).catch(() => undefined);
          deps.log?.(`GitHub CI pre-check: run for ticket ${short(t.id)} (${short(head)}) replaced by a newer push (${short(outcome.newerSha)}); waiting on that run`);
          return "superseded";
        }
        if (outcome.kind === "paused") {
          skipped = skippedText(outcome.said);
          deps.log?.(`GitHub CI pre-check: run for ticket ${short(t.id)} (${short(head)}) skipped, the second account's token is paused`);
        }
        // BOS-4231: the host refused Boss Man's git account or could not be reached: no branch caused it, so it is no result.
        if (outcome.kind === "refused" || outcome.kind === "error") {
          deferred = true;
          deferredMessage = outcome.message;
          text = deferredPushText(outcome.message);
        } else if (skipped) {
          passed = true;
          text = skipped;
        } else {
          // BOS-2438: the early run held main's workflow files, so tests that read them can't judge the branch's workflow edit.
          const set = needsMain && outcome.kind === "failed" && pushedBranch ? await setAside(ctx, outcome.status.failed, pushedBranch) : null;
          if (set && !set.counted) {
            passed = true;
            text = `${asideNote(set.tests)} Nothing else failed, so GitHub's CI jobs count as passed on your branch merged with main (${short(prep.commit)}). The merge gate runs your own workflow files after the reviews, and those tests must pass there.`;
          } else {
            const w = await words(ctx, outcome, short(prep.commit));
            passed = w.passed;
            text = set?.tests.length ? `${asideNote(set.tests)} The other failures below still count.\n${w.text}` : w.text;
          }
        }
      }
    } catch (err) {
      // BOS-4423: the push was cancelled while it waited for GitHub write budget (a newer run replaced it, or its job was released).
      // Nothing was pushed and no slot spent. Like a superseded run, it keeps no result and wakes no one: the newer run reports.
      if (pushCtl.cancelled) {
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review: the push for commit ${short(head)} was cancelled while it waited its turn, because ${pushCtl.why ?? "it was no longer needed"}. Nothing was sent to GitHub, and there is nothing to do.` }).catch(() => undefined);
        deps.log?.(`GitHub CI pre-check: push for ticket ${short(t.id)} (${short(head)}) cancelled while waiting for GitHub budget (${pushCtl.why ?? "replaced"})`);
        return "superseded";
      }
      // BOS-4231: a refused push (a suspended account, 401/403) or an unreachable host is no failure of the branch. Only the git
      // push's own error counts (see hostRefusedPush): a secrets-scan block, a runner-local error or CiPublishError is still sent back.
      if (!(err instanceof CiPublishError) && hostRefusedPush((err as Error).message ?? "")) {
        deferred = true;
        deferredMessage = (err as Error).message;
        text = deferredPushText(deferredMessage);
      } else {
        text = err instanceof CiPublishError ? err.message : `GitHub's CI run could not be started: ${(err as Error).message}`;
      }
    }
    if (deferred) {
      const fresh = await defer(t, head, agentId, needsMain, "push", text);
      // A ticket held as "Being checked" stays held (check-hold reads the deferral as "waiting"). One not held (a mid-work
      // request_check) is told once, so it doesn't wait for a wake that would never come.
      const held = await Promise.resolve(deps.settleHold?.(t.id)).catch(() => "none" as const);
      if (held === "waiting" || !fresh) return;
      // A ticket not held yet (a mid-work request_check) is not swept by retryDeferred until it is in review: say when the run comes.
      const wakeText = deferredMessage ? deferredPushUnheldText(deferredMessage) : text;
      await Promise.resolve(deps.wake?.(agentId, { ticketId: t.id, reason: "check_result", note: `GitHub CI before review (commit ${short(head)}): not started.\n${wakeText}`, priority: 2 })).catch(() => undefined);
      return;
    }
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: head, kind: skipped ? PREFLIGHT_NA_KIND : PREFLIGHT_KIND, passed, detail: text.slice(0, skipped ? 500 : 1000) });
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review: ${skipped ? "skipped" : passed ? "passed" : "failed"} for commit ${short(head)}. ${text.slice(0, 600)}` }).catch(() => undefined);
    // BOS-4231: a run whose push got through ends an earlier escalation's refusal episode; say on the ticket once that GitHub is
    // working again. A merge conflict, a secrets-scan block or a runner error never reached GitHub, so it is not recovery.
    const escalated = await latest(t.id, PREFLIGHT_ESCALATED_KIND);
    const recovered = await latest(t.id, PREFLIGHT_RECOVERED_KIND);
    if (pushed && escalated && (!recovered || recovered.at < escalated.at)) {
      await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: head, kind: PREFLIGHT_RECOVERED_KIND, passed: true, detail: `GitHub CI before review worked again for commit ${short(head)}` });
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `GitHub CI before review worked again for commit ${short(head)}: the refusal the CEO was told about is over.` }).catch(() => undefined);
    }
    // BOS-2880: a ticket held as "Being checked" is settled by its hold (a pass opens the reviews with no agent run; a failure
    // sends it back to In progress and wakes the agent once, with this text). Only a ticket not held wakes its agent here.
    const settled = await Promise.resolve(deps.settleHold?.(t.id)).catch(() => "none" as const);
    if (settled === "released" || settled === "bounced") return;
    await Promise.resolve(deps.wake?.(agentId, { ticketId: t.id, reason: "check_result", note: `GitHub CI before review (commit ${short(head)}): ${skipped ? "skipped" : passed ? "passed" : "FAILED"}.\n${text}`, priority: 2 })).catch(() => undefined);
  }

  /**
   * Starts a run and records that it started (a row that survives a restart, see recover). A run for a newer head waits for
   * the older head's run on the same ticket, so two runs never share the one bossman-ci/<ticket> branch. BOS-4242: the branch
   * is kept after the run, pass or fail; the next run force-moves it, and only the throttled sweep (BOS-1749) deletes it once
   * the ticket has merged or gone. Before, it was removed at every run's end, so the next run re-created it.
   */
  function launch(t: { id: string; companyId: string; projectId: string }, agentId: string, head: string, ctx: PreflightContext, needsMain = false): boolean {
    // BOS-2300: a branch that edits workflows is pushed only by a runner that swaps in main's workflow files. Checked again at
    // every launch (a deferred or recovered run may meet a different runner than the one that accepted the request): fail closed.
    if (needsMain && !ctx.mainWorkflows) {
      deps.log?.(`GitHub CI pre-check: not started for ticket ${short(t.id)}: the branch edits workflow files and the runner can't push main's instead`);
      return false;
    }
    const prev = running.get(t.id);
    const before = prev?.done ?? Promise.resolve();
    // BOS-4423: a run for a newer head replaces the older one's push if that is still waiting for GitHub write budget: it is
    // dropped from the limiter's queue at once (no push, no slot spent) instead of pushing a commit nobody wants any more.
    if (prev && prev.head !== head) abortQueuedPush(prev.push, `a newer commit, ${short(head)}, replaced it`);
    const push: PushControl = { ac: new AbortController() };
    const done: Promise<void> = before
      .then(async () => {
        // Replaced before it began (it still waited for the older run): nothing to start, the newer run reports.
        if (push.ac.signal.aborted) {
          deps.log?.(`GitHub CI pre-check: run for ticket ${short(t.id)} (${short(head)}) dropped before it began (${push.why ?? "replaced"})`);
          return;
        }
        await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: head, kind: PREFLIGHT_STARTED_KIND, passed: false, detail: needsMain ? `${agentId}|${WORKFLOW_MARK}` : agentId });
        await run(t, agentId, head, ctx, needsMain, push);
      })
      .catch(() => undefined)
      .finally(async () => {
        if (running.get(t.id)?.done === done) running.delete(t.id);
        // BOS-3118: with the result recorded, a merge held for this run may push its own copy (a newer one if the branch is gone).
        await Promise.resolve(deps.releaseHolds?.(t.id)).catch(() => undefined);
      });
    running.set(t.id, { head, projectId: t.projectId, done, push });
    return true;
  }

  /**
   * BOS-4231: launch, unless a merge-check fix is open: GitHub's run would push through the account the broken gate uses, and
   * what it found would say nothing about the branch. Held then ("deferred", with its row and the fixes named), and started by
   * retryDeferred once they are live. "unavailable": the runner can't push main's workflows (as launch's false).
   */
  async function launchOrDefer(t: { id: string; companyId: string; projectId: string }, agentId: string, head: string, ctx: PreflightContext, needsMain: boolean): Promise<"started" | "deferred" | "unavailable"> {
    const fixes = await Promise.resolve(deps.fixes?.(t.id)).catch(() => undefined);
    if (fixes?.length) {
      // BOS-4423: the newer commit replaces an older one's queued push here too, though no run starts for it yet.
      const prev = running.get(t.id);
      if (prev && prev.head !== head) abortQueuedPush(prev.push, `a newer commit, ${short(head)}, replaced it`);
      await defer(t, head, agentId, needsMain, "fix", fixHoldText(fixes));
      return "deferred";
    }
    return launch(t, agentId, head, ctx, needsMain) ? "started" : "unavailable";
  }

  /**
   * BOS-2284: the ticket's quick-check jobs for one commit, newest first. The queue reuses a pass by tree (any ticket in the
   * project), so a job on the same tree stands in for the commit; `tree` adds that case. The waiting row keeps the tree as
   * "<agent>|<tree>" in its detail (older rows hold the agent only).
   */
  const quickJobs = async (t: { id: string; projectId: string }, sha: string, tree?: string | null) => {
    const own = db.select({ state: checkJobs.state, reason: checkJobs.reason }).from(checkJobs).where(and(eq(checkJobs.ticketId, t.id), eq(checkJobs.kind, "pre_review"), eq(checkJobs.commit, sha))).orderBy(desc(checkJobs.queuedAt));
    const rows = await own;
    if (!tree) return rows;
    const same = await db
      .select({ state: checkJobs.state, reason: checkJobs.reason, ticketId: checkJobs.ticketId })
      .from(checkJobs)
      .where(and(eq(checkJobs.projectId, t.projectId), eq(checkJobs.tree, tree), eq(checkJobs.kind, "pre_review")))
      .orderBy(desc(checkJobs.queuedAt));
    // A pass anywhere on the tree counts; a failure or live job counts only when it is this ticket's own.
    return [...rows, ...same.filter((j) => j.state === "passed" || j.ticketId === t.id)];
  };
  const parseWaiting = (detail: string) => {
    const [agentId = "", tree = "", mark = ""] = detail.split("|");
    return { agentId, tree: tree || null, needsMain: mark === WORKFLOW_MARK };
  };

  /**
   * BOS-2284: a run waiting for its commit's quick check. Passed: start it now. Failed, stuck or cancelled: don't start it, and say
   * so on the ticket (once). Still queued or running: keep waiting. Safe to call any number of times.
   */
  async function settleWaiting(ticketId: string): Promise<"started" | "skipped" | "waiting" | "none"> {
    const w = await latest(ticketId, PREFLIGHT_WAITING_KIND);
    if (!w?.sha || !w.detail) return "none";
    for (const k of [PREFLIGHT_STARTED_KIND, PREFLIGHT_KIND, PREFLIGHT_NA_KIND]) {
      const r = await latest(ticketId, k, w.sha);
      if (r && r.at >= w.at) return "none"; // already dealt with
    }
    // BOS-3141: a skip is not final. A quick check that timed out (or failed) on this commit skips GitHub's run, but a later
    // pass on the same commit or tree (quick or full, both pre_review jobs) starts it; without this the only way out was a new
    // commit, which resets the reviews. Still no pass: the skip stands and is not recorded again.
    const skipped = await latest(ticketId, PREFLIGHT_SKIPPED_KIND, w.sha);
    const wasSkipped = !!skipped && skipped.at >= w.at;
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t || (t.systemState !== "in_progress" && t.systemState !== "review")) return "none";
    const { agentId, tree, needsMain } = parseWaiting(w.detail);
    const jobs = await quickJobs(t, w.sha, tree);
    if (jobs.some((j) => j.state === "passed")) {
      if (running.get(ticketId)?.head === w.sha) return "none";
      const ctx = await deps.context(t).catch(() => null);
      if (!ctx) return "waiting"; // no runner yet: the recovery sweep tries again
      const how = await launchOrDefer(t, agentId, w.sha, ctx, needsMain);
      if (how !== "started") return "waiting"; // runner without main's workflows (the recovery sweep tries again), or held for a merge-check fix (retryDeferred starts it)
      await record(db, { companyId: t.companyId, ticketId, kind: PREFLIGHT_ACTIVITY, summary: `${wasSkipped ? "A later check" : "The quick check"} passed on ${short(w.sha)}, so GitHub's CI jobs were started for it.` }).catch(() => undefined);
      return "started";
    }
    if (wasSkipped) return "none";
    const last = jobs[0];
    if (!last || last.state === "queued" || last.state === "running") return "waiting";
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId, sha: w.sha, kind: PREFLIGHT_SKIPPED_KIND, passed: false, detail: `quick check ${last.state}` });
    await record(db, { companyId: t.companyId, ticketId, kind: PREFLIGHT_ACTIVITY, summary: `GitHub's CI jobs before review were NOT started for ${short(w.sha)}: the quick check on that commit ${last.state === "failed" ? "failed" : `did not pass (${last.state})`}. Fix it and commit, or if it only ran out of time, ask again with request_check: GitHub's run starts once a check passes on the commit.` }).catch(() => undefined);
    return "skipped";
  }

  /**
   * BOS-4231: a refused push still holding a ticket in review after DEFER_ESCALATE_MS wakes the company CEO once for this
   * refusal episode, with the git host's own words, and says on the ticket who was told. A run that gets through ends the
   * episode (run() notes it). Returns true when the CEO was told now.
   */
  async function escalateDeferred(t: { id: string; companyId: string; title: string }, r: { sha: string | null; at: Date }, d: ReturnType<typeof parseDeferred>, now: Date): Promise<boolean> {
    if (!deps.wakeCeo || !r.sha || d.why !== "push") return false;
    const since = d.since ?? r.at.getTime();
    if (now.getTime() - since < DEFER_ESCALATE_MS) return false;
    const done = await latest(t.id, PREFLIGHT_ESCALATED_KIND, r.sha);
    if (done && done.at.getTime() >= since) return false;
    const hours = Math.round(DEFER_ESCALATE_MS / 3_600_000);
    const note = `GitHub CI before review for "${t.title}" has been held for over ${hours} hours: ${d.words} The git account or host needs fixing (an account suspended, a token without permission, or a host unreachable); GitHub's own words are above. The ticket stays in review and Boss Man keeps trying GitHub's CI every ${Math.round(DEFER_RETRY_MS / 60_000)} minutes.`;
    const told = await Promise.resolve(deps.wakeCeo(t, note)).catch(() => false);
    if (told === false) return false;
    await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: r.sha, kind: PREFLIGHT_ESCALATED_KIND, passed: false, detail: d.words.slice(0, 1000), at: now });
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `The CEO was told after ${hours} hours held: ${d.words.slice(0, 200)} The ticket stays in review and the run is tried again by itself.` }).catch(() => undefined);
    return true;
  }

  return {
    /** BOS-4423: the words for a ticket whose push before review waits for GitHub write budget, else null. */
    budgetWait(ticketId: string): string | null {
      const nextSlotAt = budgetWaits.get(ticketId);
      return nextSlotAt === undefined ? null : ciBudgetWaitWords(nextSlotAt);
    },

    /** BOS-4308: true while this process has an active GitHub CI pre-review run for `ticketId`, so the branch sweep never deletes its branch. */
    isRunning(ticketId: string): boolean {
      return running.has(ticketId);
    },

    /**
     * BOS-2880: what the "Being checked" hold reads for the commit it holds. No row for the commit: nothing was asked ("none", the
     * hold waits on the quick check alone). A result, a not-applicable mark, a run in memory or a started/waiting row: as named.
     */
    async holdState(ticketId: string, head: string): Promise<PreflightHoldState> {
      if (await latest(ticketId, PREFLIGHT_NA_KIND, head)) return { state: "passed" };
      const r = await latest(ticketId, PREFLIGHT_KIND, head);
      const started = await latest(ticketId, PREFLIGHT_STARTED_KIND, head);
      // A result older than the newest start belongs to an earlier attempt on this commit: the new run is still going.
      if (r && (!started || r.at >= started.at)) return r.passed ? { state: "passed" } : { state: "failed", detail: r.detail ?? "see the ticket" };
      // BOS-4231: held for a reason no branch caused (a refused push, an open merge-check fix): the newest word on this commit.
      const dfr = await latest(ticketId, PREFLIGHT_DEFERRED_KIND, head);
      if (dfr && (!started || dfr.at >= started.at) && (!r || dfr.at > r.at)) return { state: "deferred", detail: deferredWords(dfr.detail) };
      if (running.get(ticketId)?.head === head || started) return { state: "waiting" };
      const w = await latest(ticketId, PREFLIGHT_WAITING_KIND, head);
      if (!w) return { state: "none" };
      const skipped = await latest(ticketId, PREFLIGHT_SKIPPED_KIND, head);
      if (skipped && skipped.at >= w.at) return { state: "failed", detail: "GitHub's CI jobs were not started because the quick check on this commit did not pass." };
      return { state: "waiting" };
    },

    /**
     * BOS-2880: whether the move to review of this branch has to wait for GitHub's CI before review (it changes CI or image
     * files, the project can run it, and it has neither passed nor been marked not applicable for this commit).
     */
    async needsHold(t: { id: string; companyId: string; projectId: string }, d: Pick<WorkspaceDiff, "head" | "files">): Promise<boolean> {
      const ctx = await deps.context(t);
      if (!ctx || !needsEarlyGithubRun(d.files.map((f) => f.path), !!ctx.mainWorkflows)) return false;
      if (await latest(t.id, PREFLIGHT_NA_KIND, d.head)) return false;
      if ((await latest(t.id, PREFLIGHT_KIND, d.head))?.passed) return false;
      // BOS-4255: a paused second account's token skips the run, so there is nothing to hold the ticket for.
      return !(await pausedNow(ctx));
    },

    /**
     * BOS-4243: the project's GitHub CI setting moved away from "every merge". A ticket of the project that waits for a run
     * that will now never be started (a "waiting" row for the quick check, or a "started" row with no result) is released the
     * way the author's own "not applicable" mark releases it: one row for that commit, with the reason, so the "Being checked"
     * hold and the move to review stop waiting. A run already going in this process is left to end on its own; its result
     * no longer holds anything. Returns the tickets released. Safe to call twice.
     */
    async releaseProject(projectId: string, reason: string): Promise<string[]> {
      const rows = await db
        .select({ ticketId: checkResults.ticketId, sha: checkResults.sha, kind: checkResults.kind, at: checkResults.at, companyId: checkResults.companyId, state: tickets.systemState })
        .from(checkResults)
        .innerJoin(tickets, eq(tickets.id, checkResults.ticketId))
        .where(and(eq(tickets.projectId, projectId), inArray(checkResults.kind, [PREFLIGHT_STARTED_KIND, PREFLIGHT_WAITING_KIND, PREFLIGHT_DEFERRED_KIND])))
        .orderBy(desc(checkResults.at))
        .limit(500);
      // BOS-4423: cancel every queued push of the project, whatever its head: the rows below look at the newest one per ticket.
      for (const live of running.values()) if (live.projectId === projectId) abortQueuedPush(live.push, "the project's GitHub CI setting was changed");
      const released: string[] = [];
      const seen = new Set<string>();
      for (const r of rows) {
        if (seen.has(r.ticketId) || !r.sha) continue;
        seen.add(r.ticketId); // only the newest start or wait per ticket matters
        if (r.state !== "in_progress" && r.state !== "review") continue;
        const done = await latest(r.ticketId, PREFLIGHT_KIND, r.sha);
        const na = await latest(r.ticketId, PREFLIGHT_NA_KIND, r.sha);
        if ((done && done.at >= r.at) || (na && na.at >= r.at)) continue; // already has its answer
        await db.insert(checkResults).values({ companyId: r.companyId, ticketId: r.ticketId, sha: r.sha, kind: PREFLIGHT_NA_KIND, passed: true, detail: reason.slice(0, 500) });
        await record(db, { companyId: r.companyId, ticketId: r.ticketId, kind: PREFLIGHT_ACTIVITY, summary: `GitHub's CI jobs before review will not run on ${short(r.sha)}: ${reason.slice(0, 300)} The ticket is no longer held for them.` }).catch(() => undefined);
        await Promise.resolve(deps.settleHold?.(r.ticketId)).catch(() => undefined);
        // BOS-3118: an approval that came while the run was going was held for it; with no run coming, that merge starts now.
        await Promise.resolve(deps.releaseHolds?.(r.ticketId)).catch(() => undefined);
        released.push(r.ticketId);
      }
      return released;
    },

    /** BOS-2284: a pre-review check job ended: start or drop the GitHub run that waited for it. */
    async onQuickEnded(job: { kind: string; ticketId: string }): Promise<void> {
      if (job.kind !== "pre_review") return;
      await settleWaiting(job.ticketId);
    },

    /**
     * BOS-4231: starts again the runs held for a reason no branch caused, for tickets still held as "Being checked" in review. A
     * run held for an open merge-check fix starts as soon as that fix is merged and live; one held for a refused push is tried
     * again DEFER_RETRY_MS after its last refusal. Safe to call any number of times (the sweep does, every minute or so): a run
     * already going, a result kept since, or a newer start is left alone.
     */
    async retryDeferred(now: Date = new Date()): Promise<{ started: number }> {
      const rows = await db.select().from(checkResults).where(eq(checkResults.kind, PREFLIGHT_DEFERRED_KIND)).orderBy(desc(checkResults.at)).limit(200);
      const seen = new Set<string>();
      let started = 0;
      for (const r of rows) {
        if (seen.has(r.ticketId) || !r.sha || !r.detail) continue;
        seen.add(r.ticketId); // only the newest deferral per ticket matters
        const d = parseDeferred(r.detail);
        // Something newer for this commit (a start, a result, a not-applicable mark) answers the deferral already.
        let answered = false;
        for (const k of [PREFLIGHT_STARTED_KIND, PREFLIGHT_KIND, PREFLIGHT_NA_KIND]) {
          const x = await latest(r.ticketId, k, r.sha);
          if (x && x.at > r.at) answered = true;
        }
        if (answered) continue;
        const [t] = await db.select().from(tickets).where(eq(tickets.id, r.ticketId));
        if (!t || t.systemState !== "review" || !t.checkHoldAt) continue;
        // BOS-4231: a refusal that lasts past the ceiling wakes the CEO once, with the host's own words (even before a retry is due).
        await escalateDeferred(t, r, d, now).catch((err) => deps.log?.(`GitHub CI pre-check escalation: ticket ${short(t.id)}: ${err instanceof Error ? err.message : String(err)}`));
        if (running.has(r.ticketId)) continue;
        if (d.why === "push" && now.getTime() - r.at.getTime() < DEFER_RETRY_MS) continue;
        // BOS-2284: retry only for the commit whose newest quick check passed; a newer commit still being checked is not run.
        // BOS-4231: endedAt breaks a queue-time tie (a check run again after main's fault keeps the failed one's queue time, BOS-3567).
        const [lastJob] = await db.select({ state: checkJobs.state, commit: checkJobs.commit }).from(checkJobs).where(and(eq(checkJobs.ticketId, r.ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt), desc(checkJobs.endedAt)).limit(1);
        if (!lastJob || lastJob.state !== "passed" || lastJob.commit !== r.sha) continue;
        const ctx = await deps.context(t).catch(() => null);
        if (!ctx) continue;
        const how = await launchOrDefer(t, d.agentId, r.sha, ctx, d.needsMain).catch((err) => (deps.log?.(`GitHub CI pre-check retry: ticket ${short(t.id)}: ${err instanceof Error ? err.message : String(err)}`), "unavailable" as const));
        if (how !== "started") continue;
        started++;
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `${d.why === "fix" ? "The merge-check fix is live" : "Trying GitHub's CI again"}, so GitHub's CI jobs were started for ${short(r.sha)}.` }).catch(() => undefined);
      }
      return { started };
    },

    /**
     * After a server restart: a run that started (row) but has no result (row) lost its in-memory run, and the author was told
     * to wait for a wake that would never come. Start those again. Safe to call twice: a run in memory is skipped.
     */
    async recover(): Promise<{ launched: number; skipped: number; skippedIds: string[] }> {
      const skippedIds: string[] = [];
      const started = await db.select().from(checkResults).where(eq(checkResults.kind, PREFLIGHT_STARTED_KIND)).orderBy(desc(checkResults.at)).limit(200);
      let n = 0;
      let skipped = 0;
      const seen = new Set<string>();
      for (const s of started) {
        if (seen.has(s.ticketId) || !s.sha || !s.detail) continue;
        seen.add(s.ticketId); // only the newest start per ticket matters
        if (running.has(s.ticketId)) continue;
        if (await latest(s.ticketId, PREFLIGHT_KIND, s.sha)) continue;
        // BOS-4231: a run held after this start is not lost; retryDeferred owns it. BOS-4423: so does a newer commit held since.
        const held = await latest(s.ticketId, PREFLIGHT_DEFERRED_KIND);
        if (held && held.at >= s.at) continue;
        // BOS-4243: released by a change of the project's GitHub CI setting (releaseProject): no run is coming back.
        // BOS-4423: a mark on any commit since this start counts, or a push cancelled by it would come back after a restart.
        const released = await latest(s.ticketId, PREFLIGHT_NA_KIND);
        if (released && released.at >= s.at) continue;
        const [t] = await db.select().from(tickets).where(eq(tickets.id, s.ticketId));
        if (!t || (t.systemState !== "in_progress" && t.systemState !== "review")) continue;
        const ctx = await deps.context(t).catch((err) => {
          deps.log?.(`GitHub CI pre-check recovery: could not set up ticket ${short(t.id)}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (!ctx) {
          skipped++;
          skippedIds.push(t.id); // no runner connected yet (or GitHub CI can't be used): a later try may find one
          continue;
        }
        const [startedBy = s.detail, mark = ""] = s.detail.split("|");
        const how = await launchOrDefer(t, startedBy, s.sha, ctx, mark === WORKFLOW_MARK);
        if (how === "unavailable") {
          skipped++;
          skippedIds.push(t.id);
          continue;
        }
        if (how === "started") n++;
      }
      // BOS-2284: runs that waited for a quick check whose end this process never saw (a restart in between).
      const waiting = await db.select({ ticketId: checkResults.ticketId }).from(checkResults).where(eq(checkResults.kind, PREFLIGHT_WAITING_KIND)).orderBy(desc(checkResults.at)).limit(200);
      for (const id of new Set(waiting.map((x) => x.ticketId))) {
        const r = await settleWaiting(id).catch(() => "none" as const);
        if (r === "started") n++;
      }
      deps.log?.(`GitHub CI pre-check recovery: ${n} relaunched, ${skipped} skipped (no runner connected yet)`);
      return { launched: n, skipped, skippedIds };
    },

    /**
     * recover() now, then again every `everyMs` while some ticket was skipped, until `forMs` has passed. A runner that
     * reconnects after the first try is found on a later one. Returns a function that stops it.
     */
    recoverRepeatedly(o: { firstMs: number; everyMs: number; forMs: number }): () => void {
      const startedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stopped = false;
      const tick = async () => {
        let again = false;
        let pending: string[] = [];
        try {
          const r = await this.recover();
          pending = r.skippedIds;
          again = r.skipped > 0;
        } catch (err) {
          deps.log?.(`GitHub CI pre-check recovery failed: ${err instanceof Error ? err.message : String(err)}`);
          again = true;
        }
        if (stopped || !again) return;
        if (Date.now() - startedAt + o.everyMs > o.forMs) {
          deps.log?.(`GitHub CI pre-check recovery: giving up after ${Math.round(o.forMs / 60000)} min; still skipped: ${pending.map(short).join(", ") || "none named (setup failed)"}`);
          return;
        }
        timer = setTimeout(() => void tick(), o.everyMs);
        timer.unref();
      };
      timer = setTimeout(() => void tick(), o.firstMs);
      timer.unref();
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    },

    /**
     * Called by request_check with the branch's diff. Returns a sentence to add to the answer, or null when the branch changes
     * nothing GitHub-only (or GitHub CI can't be used for this project). `notApplicable` is the author's reason for skipping it.
     */
    async start(t: { id: string; companyId: string; projectId: string }, agentId: string, d: Pick<WorkspaceDiff, "head" | "tree" | "files">, notApplicable?: string): Promise<string | null> {
      const paths = d.files.map((f) => f.path);
      if (!touchesGithubOnlyJobs(paths)) return null;
      const ctx = await deps.context(t);
      if (!ctx) return null;
      if (touchesWorkflows(paths) && !ctx.mainWorkflows) return "This branch edits GitHub workflow files. Those are not pushed to GitHub before review (GitHub would run an unreviewed workflow with its own token); they run once, at the merge gate, after the reviews. Nothing is held for them.";
      const reason = notApplicable?.trim();
      if (reason) {
        await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: d.head, kind: PREFLIGHT_NA_KIND, passed: true, detail: reason.slice(0, 500) });
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: PREFLIGHT_ACTIVITY, summary: `The author marked GitHub's CI jobs before review as not applicable: ${reason.slice(0, 300)}` }).catch(() => undefined);
        // BOS-4423: no run is wanted any more. A cancelled run settles nothing itself, so the hold is settled here.
        const live = running.get(t.id);
        if (live) {
          abortQueuedPush(live.push, "the ticket's agent marked GitHub's CI as not needed for this change");
          await Promise.resolve(deps.settleHold?.(t.id)).catch(() => undefined);
        }
        return "GitHub's CI jobs are marked not applicable with your reason; the ticket is no longer held for them.";
      }
      if (running.get(t.id)?.head === d.head) return "GitHub's CI jobs for this commit are already running; you will be woken with the result.";
      const done = await latest(t.id, PREFLIGHT_KIND, d.head);
      if (done?.passed) return `GitHub's CI jobs already passed on this commit, so none were started.`;
      // BOS-4255: GitHub refused the second account's token and nothing else is used in its place: nothing is started, held or sent back.
      const held = await pausedNow(ctx);
      if (held) {
        deps.log?.(`GitHub CI pre-check: not started for ticket ${short(t.id)}: the second account's token is paused`);
        return `${skippedText(held.said)} Move the ticket to review as usual.`;
      }
      // BOS-2284: GitHub's run starts only once the local quick check has passed on this exact commit.
      const tree = d.tree;
      if (!(await quickJobs(t, d.head, tree)).some((j) => j.state === "passed")) {
        const w = await latest(t.id, PREFLIGHT_WAITING_KIND, d.head);
        // BOS-3141: a commit whose run was skipped (its quick check timed out or failed) and is checked again waits afresh, so the
        // "Being checked" hold and the move to review read "waiting" for the new check instead of the old skip.
        const skipped = w ? await latest(t.id, PREFLIGHT_SKIPPED_KIND, d.head) : undefined;
        if (!w || (skipped && skipped.at >= w.at)) await db.insert(checkResults).values({ companyId: t.companyId, ticketId: t.id, sha: d.head, kind: PREFLIGHT_WAITING_KIND, passed: false, detail: touchesWorkflows(paths) ? `${agentId}|${tree ?? ""}|${WORKFLOW_MARK}` : tree ? `${agentId}|${tree}` : agentId });
        return "This branch changes CI or image files, so GitHub's own CI jobs run on it too, but only after your quick check passes on this exact commit (a red GitHub run on unfinished work only sends the owner a failure notice). If the quick check fails, GitHub's run is skipped and the ticket says so. If your code is finished, move the ticket to review now: it waits there as \"Being checked\" and the reviews open when both pass. You are woken only if one fails; do not poll. If GitHub's jobs truly don't apply, ask again with ciNotApplicable and a reason.";
      }
      const how = await launchOrDefer(t, agentId, d.head, ctx, touchesWorkflows(paths));
      if (how === "deferred") return `This branch changes CI or image files, so GitHub's own CI jobs run on it too, but they are held while a ticket that fixes the merge check is open. Your quick-check pass is kept. If your code is finished, move the ticket to review now: it waits there as "Being checked" and GitHub's run starts by itself once the hold clears. Do not poll.`;
      return `This branch changes CI or image files, so GitHub's own CI jobs run on it merged with main as well${touchesWorkflows(paths) ? " (with main's workflow files, not yours: your workflow edit is first run by the merge gate after the reviews)" : ""} (this can take a while). If your code is finished, move the ticket to review now: it waits there as "Being checked" and the reviews open when they pass. You are woken only if they fail; do not poll. If they truly don't apply, ask again with ciNotApplicable and a reason.`;
    },

    /** The move to review: a reason to refuse it (plain words), or null. `diff` reads the branch from the runner. */
    async reviewRefusal(ticketId: string, diff: (t: typeof tickets.$inferSelect) => Promise<Pick<WorkspaceDiff, "head" | "files">>): Promise<string | null> {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      if (!t) return null;
      // Cheap database checks first: a project that can't run GitHub jobs never costs a runner round trip.
      const ctx = await deps.context(t);
      if (!ctx) return null;
      let d: Pick<WorkspaceDiff, "head" | "files">;
      try {
        d = await diff(t);
      } catch {
        return null; // can't tell: carry on, the gate's own run at landing still stands
      }
      if (!needsEarlyGithubRun(d.files.map((f) => f.path), !!ctx.mainWorkflows)) return null;
      // The mark covers this commit only: a later commit re-arms the hold.
      if (await latest(t.id, PREFLIGHT_NA_KIND, d.head)) return null;
      const r = await latest(t.id, PREFLIGHT_KIND, d.head);
      if (r?.passed) return null;
      if (running.get(t.id)?.head !== d.head && (await pausedNow(ctx))) return null; // BOS-4255: skipped for a pause, never a reason to refuse
      if (running.get(t.id)?.head === d.head) return "GitHub's CI jobs are still running on this branch. Wait for the result (you are woken), then move it to review.";
      const dfr = await latest(t.id, PREFLIGHT_DEFERRED_KIND, d.head);
      if (dfr && (!r || dfr.at > r.at)) return `GitHub's CI jobs are held, not failed: ${deferredWords(dfr.detail)} Hand the ticket in from In progress (move it to review) and it waits as "Being checked" until they have run.`;
      const w = await latest(t.id, PREFLIGHT_WAITING_KIND, d.head);
      if (w && !r) {
        const skipped = await latest(t.id, PREFLIGHT_SKIPPED_KIND, d.head);
        return skipped && skipped.at >= w.at
          ? "GitHub's CI jobs were not started because the quick check on this commit did not pass. Fix it and commit, or if it only ran out of time, run request_check again: a pass on this commit starts them."
          : "GitHub's CI jobs start as soon as the quick check passes on this commit. Wait to be woken, then move it to review.";
      }
      return r
        ? `GitHub's CI jobs did not pass on this commit: ${r.detail ?? "see the ticket"}. Fix it, commit, and run request_check again.`
        : "This branch changes CI or image files, so GitHub's own CI jobs must pass before review. Commit, then run request_check (it starts them and wakes you with the result). If they truly don't apply, run request_check with ciNotApplicable and a reason.";
    },
  };
}
export type CiPreflight = ReturnType<typeof ciPreflightService>;
