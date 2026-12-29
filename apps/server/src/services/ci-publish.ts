// Publishing a commit for the git host's CI and reading the result (BOS-1070, BOS-1630), shared by the merge gate
// (services/review.ts, at landing) and the pre-flight run for a branch that changes CI or image files (BOS-1664).
// Nothing here knows about tickets or the database: callers pass what to ask the runner and where to say what happens.
import type { MergeResult } from "@boss-man/shared";
import type { SlowJob } from "./ci-flake.js";
import type { GithubTokenName } from "./github-write-limiter.js";
import { actionsRefusalKind, GitHostError, saidOf, type CancelAnswer, type CiRun, type CiStatus, type GitHostConfig, type gitHostService, type RerunAnswer } from "./git-hosts.js";

/** BOS-1070: how the gate waits for CI. Tests pass shorter ones through deps.ciTiming. */
export const CI_TIMING = {
  /** How often the CI result is read. */
  pollMs: 30_000,
  /** No CI run at all this long after the push: the workflow doesn't run on bossman-ci/**, so the gate merges on its own check. */
  graceMs: 10 * 60_000,
  /** CI still running after this: a card, and the ticket stays in review. */
  ceilingMs: 90 * 60_000,
  /** First pause after a failed read of the CI result (5xx, timeout); it doubles, and the 4th failure stops with a card. */
  retryMs: 15_000,
};
/**
 * BOS-3542: the longest GitHub may keep a merge seat after Boss Man's own check of the same merge passed (the one constant;
 * tests give a short one in `timing.afterGatePassMs`). A run that is still going then is given up: the seat frees, the merge
 * is tried once more by itself, and a second time the CEO gets a card (ci-gave-up in merge-ci-step.ts). Before, only the
 * 90-minute ceiling above applied, and it restarts after GitHub's one retry or a time-out re-run (BOS-1733, BOS-3114), so a
 * stale "running" run held a seat, and the line behind it, for hours (4 Dec, BOS-3381).
 * BOS-3952: 30 minutes is now only the floor and the fallback. GitHub's own run took 30 to 49 minutes on 7 Dec, so the merge gate
 * sets `timing.afterGatePassMs` from GitHub's recent runs on main (ci-wait-budget.ts, 30 to 60 minutes) and only keeps this when
 * those runs can't be read.
 */
export const CI_AFTER_GATE_PASS_MS = 30 * 60_000;
export type CiTiming = typeof CI_TIMING & { afterGatePassMs?: number };
export const ciAfterGatePassMs = (timing: Partial<CiTiming>): number => timing.afterGatePassMs ?? CI_AFTER_GATE_PASS_MS;

/** BOS-1070: how a wait for the git host's CI ended. "stopped": the gate's own check failed first, so CI no longer mattered. */
export type CiOutcome =
  /**
   * `flaky` (BOS-1733): test files that failed once, passed at the gate and then passed GitHub's one retry. `slow`
   * (BOS-2082): the jobs that failed on a slow GitHub machine and passed the one retry.
   */
  | { kind: "passed"; reused?: boolean; flaky?: string[]; slow?: SlowJob[]; retryRunUrl?: string }
  | { kind: "none" }
  | { kind: "no_workflows" }
  | { kind: "stopped" }
  /**
   * BOS-1733: `retried`: GitHub's one retry was spent and it failed again. `why`: why no retry was given (one line).
   * `gateOutput`: the end of the gate's own re-run of the named tests, when that failed too.
   */
  | { kind: "failed"; status: CiStatus; retried?: boolean; why?: string; gateOutput?: string }
  /**
   * R40 (BOS-1685): it failed only in main's known GitHub-only red, which this branch doesn't touch. Not in ciStops on
   * purpose: the gate's own check must still finish and pass before the merge goes on. Set by the merge gate, never here.
   */
  | { kind: "known_red"; jobs: string[]; refs: string[] }
  | { kind: "refused"; message: string }
  | { kind: "error"; message: string }
  /**
   * BOS-4238: GitHub refused the second account's token as suspended, blocked or revoked (`said`: GitHub's own words), so the
   * Actions writes are paused and the owner's token is not used instead. Nothing failed: the merge waits, and nothing is pushed.
   */
  | { kind: "paused"; said: string }
  /** `capped` (BOS-3542): the wait passed CI_AFTER_GATE_PASS_MS after the gate's own check passed, not the per-run ceiling. */
  | { kind: "timeout"; waiting: string[]; capped?: true }
  /** BOS-3542: after the push GitHub answered "not found" for the merge copy (the repo was readable just before): its runs can't be read, so nothing will come. */
  | { kind: "not_found"; message: string }
  /** GitHub cancelled this commit's run because a newer run on the same branch replaced it: nothing failed, the attempt starts again. */
  | { kind: "superseded"; newerSha: string }
  /** GitHub cancelled the run with no newer run behind it, and one re-run didn't help (or wasn't allowed). Not a test failure. */
  | { kind: "cancelled"; runs: string[]; rerunTried: boolean; /** BOS-4255: why no re-run was asked of GitHub (the owner's token never makes it). */ skippedWhy?: string }
  /**
   * BOS-3114: a job ran out of its timeout-minutes on GitHub (GitHub calls it "cancelled"), and one re-run didn't help (or
   * wasn't allowed). `jobs` carry each job's name, page and limit. Not a test failure: the run was slower than its limit.
   */
  | { kind: "timed_out"; jobs: CiRun[]; rerunTried: boolean; /** BOS-4255: as for cancelled. */ skippedWhy?: string };
/** Outcomes that end a merge attempt without merging: the other side (the gate's own check) need not finish. */
export const ciStops = (o: CiOutcome) =>
  o.kind === "failed" || o.kind === "refused" || o.kind === "error" || o.kind === "paused" || o.kind === "timeout" || o.kind === "not_found" || o.kind === "superseded" || o.kind === "cancelled" || o.kind === "timed_out";
/** BOS-3114: the cut-off jobs in words, e.g. "check (its 50-minute limit), web-browser (its 45-minute limit)". */
export const timedOutJobs = (jobs: CiRun[]) =>
  [...new Map(jobs.map((j) => [`${j.name}:${j.limitMinutes ?? ""}`, j])).values()].map((j) => `${j.name} (${j.limitMinutes ? `its ${j.limitMinutes}-minute limit` : "its time limit"})`).join(", ") || "a job";
/**
 * Shared by the gate's own check and the CI wait running beside it: `stopped` is set by whichever ends the attempt first.
 * BOS-2301: `undecided` is set by the CI wait from its first sight of a failure until the wait ends (the gate's re-run of
 * the failed tests and GitHub's one retry included), so the gate's own side doesn't rebuild the merge on a newer main and
 * push a fresh copy meanwhile: on 21 Nov that swallowed two of BOS-2196's failures and gave three red runs for one fault.
 * `why` (set with `stopped` by the side that stopped) says in a few words why, for the ticket.
 */
export type CiStop = {
  stopped: boolean;
  /** BOS-4325: the project's GitHub CI setting was changed away from "Every merge" while waiting (no cancel/delete calls to GitHub). */
  disabled?: boolean;
  undecided?: boolean;
  why?: string;
  /** BOS-3542: when the gate's own check of this merge passed (ms); the wait then has CI_AFTER_GATE_PASS_MS left. */
  ownPassedAt?: number;
  /** BOS-4241: aborts synchronously when `stopped` is set true, so queued budget waits release at once without pushing a dropped commit. */
  signal?: AbortSignal;
};

/** BOS-4241: creates a CiStop whose `signal` aborts as soon as `stopped` is set to true. */
export function createCiStop(): CiStop {
  const ac = new AbortController();
  let stopped = false;
  return {
    get stopped() {
      return stopped;
    },
    set stopped(v: boolean) {
      stopped = v;
      if (v && !ac.signal.aborted) ac.abort();
    },
    signal: ac.signal,
  };
}

/** The runner answered the publish with something other than "published". */
export class CiPublishError extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Sleeps up to `ms`, waking early if `stop.stopped` flips (fixed step count so fake-Date tests never spin). */
async function sleepUntilStop(ms: number, stop: CiStop) {
  for (let left = ms; left > 0 && !stop.stopped; left -= 1_000) await sleep(Math.min(1_000, left));
}

/**
 * `token` is the company's GIT_TOKEN, used for every read. `actionsToken` (BOS-2345) is the second account's GIT_CI_TOKEN
 * when the company granted one: GitHub Actions writes (re-run, cancel) try it first, so the owner's own GIT_TOKEN needs no
 * Actions write permission once the second account is set up.
 */
export type CiTarget = {
  cfg: GitHostConfig;
  token: string;
  actionsToken?: string;
  companyId?: string;
  projectId?: string;
  /** BOS-4238: where a refusal of the second account's token is remembered (ci-token-pause.ts); without it a refusal still never reaches GIT_TOKEN. */
  pause?: CiPauseGate;
  /**
   * BOS-4255: GIT_TOKEN, the owner's own token, makes no Actions write (re-run, cancel) on this target, whatever happens: no second
   * account's token, a paused one, or any refusal of it ends in a skipped write, never a call with `token`. Set by the pre-review run
   * (ci-preflight.ts preflightTarget); the merge gate and the main-CI watcher leave it off and keep their fall back (BOS-2345).
   */
  ownerTokenNeverWrites?: boolean;
};
/** BOS-4254: whether a second account is set up here: its token re-runs, cancels and (in the runner) pushes. */
export const usesSecondAccount = (target: CiTarget): boolean => !!target.actionsToken && target.actionsToken !== target.token;

/** BOS-4238: GitHub's answer to the second account's token, as a refusal: its status (when it gave one) and own words. */
export type ActionsRefusal = { status?: number; said: string; /** BOS-4319: rate-limit refusal; never fall back to the other token. */ rateLimited?: boolean; /** BOS-4598: no call was made, so this is not GitHub's answer: nothing to record and no other token to try. */ notSent?: boolean };
/** BOS-4238: the second account's token is paused until `until`, after GitHub refused it with `said`. */
export type CiPauseState = { said: string; until: Date; status?: number };
/** BOS-4238: the stored pause, as ci-publish.ts sees it (the database stays out of this file). */
export type CiPauseGate = { active(): Promise<CiPauseState | null>; mark(refusal: ActionsRefusal): Promise<void>; /** The second account's token worked: an earlier pause is over (its card and holds close). */ recovered?(): Promise<void>;
  /**
   * BOS-4265: the second account's token was refused for a reason that is not read as "stopped", and the owner's GIT_TOKEN is
   * about to be used instead. Records GitHub's status and words (`null`: none were kept) so a wrongly read suspension is found
   * and fixed from what GitHub really said. `what` names the call ("re-run", "cancel"). Never changes what happens next.
   */
  fellBack?(refusal: ActionsRefusal | null, what: string): Promise<void>;
};
/** BOS-4238: how a paused answer starts, wherever it is said (ticket notes, the flake retry's refusal, the main-CI note). */
export const CI_PAUSED = "GitHub CI is paused";
export const pausedWhy = (said: string) => `${CI_PAUSED}: GitHub refused the second account's token (${said}), so Boss Man made no call with it and none with the owner's token`;

/**
 * BOS-4254: the start of the runner's error when its push of the merge copy fails (apps/runner workspace.ts), followed by git's own
 * words. Only text that starts like this is read as a push refusal, so Boss Man's own "Not pushed to GitHub: the secrets scan found
 * something..." (which can quote branch content) never matches.
 */
const PUSH_FAILED = /^Couldn't push the merge commit to \S+ for the git host's CI:\s*([\s\S]*)$/;
/** GitHub answering about what was pushed (a large file, secret scanning, workflow scope), never about the login. */
const PUSH_CONTENT_REFUSED = /\[remote rejected\]|refusing to allow|\bGH0\d\d\b|exceeds GitHub's file size limit/i;
// Branch content (file, repo and branch names) is quoted in git's words, so the account or token must be the subject of its line.
const ACCOUNT_REFUSED = /^remote:\s*(?:error:\s*)?(?:sorry[.,]\s*)?(?:(?:your|this|the)\s+)?(?:(?:github|user|personal access|access)\s+)?(?:account|user|token)\s+(?:(?:is|was|has)\s+)?(?:been\s+)?(?:temporarily\s+|permanently\s+)?(?:suspended|blocked|disabled|revoked|flagged|locked)\b/i;
const LOGIN_REFUSED = /^(?:fatal:\s*Authentication failed|remote:\s*(?:Invalid username or (?:password|token)|Bad credentials))/i;
// Git's own status line only: GitHub's warnings quote file names, which can hold the same words.
const GIT_STATUS = /^(?:(?:fatal:|error:\s*RPC failed;).*\s)?The requested URL returned error:\s*(\d{3})\b/i;
/**
 * BOS-4254: GitHub's refusal of the account behind a failed push, read line by line from the runner's error text, or null when the
 * text is not a failed push, is about the pushed content, or says nothing about a refused login. An account line reads as the
 * status on git's own line, or 403 when our records cut the text before it (12 Dec); a refused login reads as 401. A
 * plain "Permission to ... denied" 403 is neither.
 */
export function pushRefusalOf(message: string): ActionsRefusal | null {
  const m = PUSH_FAILED.exec(message.trimStart());
  if (!m || PUSH_CONTENT_REFUSED.test(m[1]!)) return null;
  const lines = m[1]!.split(/[\r\n]+/).map((l) => l.trim());
  const about = lines.findIndex((l) => ACCOUNT_REFUSED.test(l));
  const statuses = lines.map((l) => GIT_STATUS.exec(l)?.[1]);
  if (about >= 0) return { status: Number(statuses.find(Boolean) ?? 403), said: saidOf(lines.slice(about).join("\n")) };
  const login = lines.findIndex((l, i) => LOGIN_REFUSED.test(l) || statuses[i] === "401");
  return login >= 0 ? { status: 401, said: saidOf(lines.slice(login).join("\n")) } : null;
}
/** BOS-4254: the refusal behind a failed push when GitHub turned the second account away as suspended, blocked or revoked ("stopped"); null for any other failure. */
export const stoppedPushRefusal = (target: CiTarget, err: unknown): ActionsRefusal | null => {
  if (!usesSecondAccount(target) || !(err instanceof Error)) return null;
  const refusal = pushRefusalOf(err.message);
  return refusal && actionsRefusalKind(refusal.status, refusal.said) === "stopped" ? refusal : null;
};

/**
 * BOS-2345: runs an Actions write with the second account's token when there is one, and once more with GIT_TOKEN when
 * that was refused (a second account not yet a collaborator, or its token lacking Actions write). `got` is the last answer;
 * `first` is the second account's refused one when the fall back ran, so the caller can say which token was refused.
 *
 * BOS-4238: the fall back is only for a refusal about permission. When `refusal` reads the answer as GitHub saying the account
 * is suspended or blocked or the token revoked (a 401, or a 403 that says so: actionsRefusalKind), GIT_TOKEN, the owner's own
 * token, is never tried: the refusal is marked as a pause and the answer is `paused`, with `first` kept for what it did.
 * While a pause is active no call is made at all, with either token. A refusal this cannot read (no status) keeps the
 * old fall back. With no second account's token, GIT_TOKEN is the only token and nothing here applies.
 */
export type ActionsResult<R> =
  | { got: R; first?: R; rateLimitedCi?: true; paused?: undefined; skipped?: undefined; /** BOS-4255: `got` is the second account's own answer: the owner's token was not tried. */ secondOnly?: true }
  | { paused: { said: string }; first?: R; got?: undefined; rateLimitedCi?: undefined; skipped?: undefined; secondOnly?: undefined }
  /** BOS-4255: `ownerTokenNeverWrites` and no second account's token to write with: no call was made, `why` says so. */
  | { skipped: { why: string }; paused?: undefined; got?: undefined; first?: undefined; rateLimitedCi?: undefined; secondOnly?: undefined };
/** BOS-4255: the words for a write that was not made because the owner's token never makes it. */
export const OWNER_TOKEN_SKIP = "no re-run was asked of GitHub: it needs the second account's token (GIT_CI_TOKEN), and Boss Man does not use the owner's own token for it";
export async function withActionsToken<R>(
  target: CiTarget,
  call: (token: string, tokenName: GithubTokenName) => Promise<R>,
  ok: (r: R) => boolean,
  refusal: (r: R) => ActionsRefusal | null,
  what = "make an Actions write",
): Promise<ActionsResult<R>> {
  const ci = target.actionsToken && target.actionsToken !== target.token ? target.actionsToken : null;
  if (!ci) return target.ownerTokenNeverWrites ? { skipped: { why: OWNER_TOKEN_SKIP } } : { got: await call(target.token, "GIT_TOKEN") };
  const held = await target.pause?.active().catch(() => null);
  if (held) return { paused: { said: held.said } };
  const first = await call(ci, "GIT_CI_TOKEN");
  if (ok(first)) {
    await target.pause?.recovered?.().catch(() => undefined);
    return { got: first };
  }
  const why = refusal(first);
  if (why?.notSent) return { got: first };
  const kind = why ? actionsRefusalKind(why.status, why.said, { rateLimited: why.rateLimited }) : "other";
  if (kind === "stopped") {
    // A pause that can't be stored still stops here: the owner's token is not the answer to a refused account.
    await target.pause?.mark(why!).catch(() => undefined);
    return { paused: { said: why!.said }, first };
  }
  if (kind === "rate_limited") {
    // BOS-4319: a call refused for a rate limit is never sent again with the other account's token (GIT_TOKEN),
    // and is not a suspended-account pause (BOS-4238).
    return { got: first, rateLimitedCi: true };
  }
  // BOS-4255: a refusal about permission (or one this can't read) ends here on a target that never writes with the owner's token.
  if (target.ownerTokenNeverWrites) return { got: first, secondOnly: true };
  // BOS-4265: the owner's token is about to be used after a failure that was not read as a suspension: put GitHub's words on
  // record first. A recording problem is swallowed; it never stops the call.
  try {
    await target.pause?.fellBack?.(why, what);
  } catch {
    // Not recorded: the call goes on.
  }
  return { got: await call(target.token, "GIT_TOKEN"), first };
}

/** BOS-4238: the refusal inside a RerunAnswer. */
const rerunRefusalOf = (r: RerunAnswer): ActionsRefusal | null =>
  r.ok ? null : r.notSent ? { said: r.why, notSent: true } : r.status !== undefined || r.rateLimited ? { status: r.status, said: r.said ?? r.why, ...(r.rateLimited ? { rateLimited: true } : {}) } : null;

/**
 * BOS-4238: the refusal inside a CancelAnswer. One with words but no status (the runs could not be read) keeps them for the
 * fall back record (BOS-4265); with no status it is never read as a suspension.
 */
export const cancelRefusalOf = (r: CancelAnswer): ActionsRefusal | null =>
  r.status !== undefined || r.rateLimited || r.refused ? { status: r.status, said: r.said ?? r.refused ?? "", ...(r.rateLimited ? { rateLimited: true } : {}) } : null;

/**
 * BOS-2345: rerun-failed-jobs with the Actions token. A refusal names each token tried, by its secret's name (never its
 * value), with GitHub's own status and message, the second account's first. BOS-4238: a paused answer (`paused: true`) says so.
 */
export async function rerunFailedJobsWith(hosts: Required<Pick<Hosts, "rerunFailedJobs">>, target: CiTarget, runId: number, signal?: AbortSignal): Promise<RerunAnswer> {
  const r = await withActionsToken(target, (token, tokenName) => hosts.rerunFailedJobs({ ...target.cfg, tokenName }, token, runId, { tokenName, companyId: target.companyId, projectId: target.projectId, ...(signal ? { signal } : {}) }), (a) => a.ok, rerunRefusalOf, "re-run failed jobs");
  return answerOf(r);
}

/** BOS-4238: re-runs a whole run with the Actions token; a host that only has the boolean `rerunRun` reports no status, so its refusals keep the old fall back. */
export async function rerunRunWith(hosts: Pick<Hosts, "rerunRun" | "rerunRunAnswer">, target: CiTarget, runId: number, signal?: AbortSignal): Promise<RerunAnswer> {
  const ask = async (token: string, tokenName: GithubTokenName): Promise<RerunAnswer> => {
    const cfg = { ...target.cfg, tokenName };
    const meta = { tokenName, companyId: target.companyId, projectId: target.projectId, ...(signal ? { signal } : {}) };
    if (hosts.rerunRunAnswer) return hosts.rerunRunAnswer(cfg, token, runId, meta);
    return (await hosts.rerunRun(cfg, token, runId, meta)) ? { ok: true } : { ok: false, why: "GitHub refused the re-run" };
  };
  return answerOf(await withActionsToken(target, ask, (a) => a.ok, rerunRefusalOf, "re-run"));
}

function answerOf(r: ActionsResult<RerunAnswer>): RerunAnswer {
  if (r.skipped) return { ok: false, skipped: true, why: r.skipped.why };
  if (r.secondOnly) return r.got.ok ? r.got : { ...r.got, why: `with the second account's GIT_CI_TOKEN: ${r.got.why}; the owner's own token was not tried` };
  if (r.paused) return { ok: false, paused: true, ...(r.first && !r.first.ok && r.first.status ? { status: r.first.status } : {}), said: r.paused.said, why: pausedWhy(r.paused.said) };
  const { got, first } = r;
  if (got.ok || (got.notSent && !first)) return got;
  if (r.rateLimitedCi) return { ...got, why: `with the second account's GIT_CI_TOKEN: ${got.why}` };
  const main = `with GIT_TOKEN: ${got.why}`;
  if (!first || first.ok) return { ...got, why: main };
  return { ...got, ...(first.status ? { status: first.status } : {}), why: `with the second account's GIT_CI_TOKEN: ${first.why}; then ${main}` };
}
type Hosts = Pick<ReturnType<typeof gitHostService>, "ciStatus" | "workflowRuns" | "rerunRun"> & Partial<Pick<ReturnType<typeof gitHostService>, "rerunFailedJobs" | "rerunRunAnswer">>;

/**
 * BOS-1733: what the gate decided about a GitHub failure. `retry`: the named tests passed at the gate, so GitHub may re-run its
 * failed jobs once; `files` are those tests. `slow` (BOS-2082): no gate re-run, the jobs ran on a slow GitHub machine and get
 * the one retry on a fresh one (`files` is then empty). Otherwise `why` says why not, and `gateOutput` carries the gate's
 * failing re-run.
 */
export type FlakeAnswer = { retry: true; files: string[]; slow?: SlowJob[] } | { retry: false; why: string; gateOutput?: string };

/**
 * One read of CI on a commit; a temporary failure (5xx, timeout) is asked again 3 times with a growing pause.
 * A refusal (401/403/404) is never retried: the token lacks Actions: Read-only or can't see the repo.
 */
export async function readCi(hosts: Hosts, target: CiTarget, sha: string, stop: CiStop, timing: Pick<CiTiming, "retryMs">, afterPush = false): Promise<CiStatus | CiOutcome> {
  for (let fails = 0; ; fails++) {
    try {
      return await hosts.ciStatus(target.cfg, target.token, sha);
    } catch (err) {
      // BOS-4319: a rate-limited 403/429 is NOT a missing-permission refusal. Wait at the repo rate-limit gate on the next call.
      if (err instanceof GitHostError && err.rateLimited) {
        if (stop.stopped) return { kind: "stopped" };
        if (fails >= 3) return { kind: "error", message: err.message };
        if (fails > 0 && (!err.retryAt || Date.now() >= err.retryAt.getTime())) {
          await sleep(timing.retryMs * 2 ** (fails - 1));
          if (stop.stopped) return { kind: "stopped" };
        }
        continue;
      }
      // BOS-3542: before the push a 404 means the token can't see the repo. After it, the probe has shown the repo is readable,
      // so a 404 is GitHub not finding the pushed copy: no result will ever come, and the wait must not run to its ceiling.
      if (afterPush && err instanceof GitHostError && err.status === 404) return { kind: "not_found", message: err.message };
      if (err instanceof GitHostError && [401, 403, 404].includes(err.status)) return { kind: "refused", message: err.message };
      if (fails >= 3) return { kind: "error", message: (err as Error).message };
      await sleepUntilStop(timing.retryMs * 2 ** fails, stop);
      if (stop.stopped) return { kind: "stopped" };
    }
  }
}

export type PublishDeps = {
  hosts: Hosts;
  target: CiTarget;
  timing: CiTiming;
  /** Asks the runner to push `commit` to the ticket's bossman-ci branch (workspace.merge, phase "publish"). */
  publish: (commit: string) => Promise<MergeResult>;
  /** Says in the ticket's activity that the push happened. */
  announce: (branch: string) => Promise<void>;
  /** Says in the ticket's activity that GitHub was asked to re-run a cancelled run; `timedOut` (BOS-3114): jobs that ran out of time. */
  announceRerun?: (commit: string, timedOut?: CiRun[]) => Promise<void>;
  /** Told when the wait starts (`waiting` empty), each poll, and `null` when it ends. */
  onWait?: (state: { since: number; waiting: string[] } | null) => void;
  /** Called every poll, to keep the caller's own activity beat alive. */
  touch?: () => PromiseLike<unknown>;
  /** Trees CI already passed; the same tree on new parents keeps its pass (P11a). */
  passedTrees?: Set<string>;
  /**
   * BOS-1733: asked once per wait when CI fails. The merge gate (server check queue) passes it; the pre-flight doesn't, so a
   * failure there ends the wait as before. Called while the gate's own check may still run; `stop` says when it failed.
   */
  flakeRetry?: (s: CiStatus, stop: CiStop) => Promise<FlakeAnswer>;
  /** Says in the ticket's activity that GitHub was asked to re-run the failed jobs, or refused. */
  announceFlakeRetry?: (answer: { files: string[]; slow?: SlowJob[] }, accepted: boolean, refused?: string) => Promise<void>;
};

/** BOS-1733: the token couldn't re-run the failed jobs. */
export const RERUN_REFUSED = "the git token can't re-run GitHub jobs (it needs Actions: Read and write)";

/**
 * BOS-3114: re-runs the runs whose jobs ran out of time: their failed and cancelled jobs only where GitHub allows it (less
 * GitHub time than the whole run), else the whole run. True when GitHub accepted every one.
 */
async function rerunTimedOut(deps: PublishDeps, jobs: CiRun[], stop: CiStop): Promise<boolean | { paused: string } | { skipped: string }> {
  const runIds = [...new Set(jobs.map((j) => j.runId).filter((id): id is number => !!id))];
  if (!runIds.length) return false;
  for (const id of runIds) {
    if (stop.stopped) return false;
    // BOS-4238: a paused second-account token ends it at once: neither the whole-run re-run nor GIT_TOKEN is tried.
    const failedOnly = deps.hosts.rerunFailedJobs ? await rerunFailedJobsWith({ rerunFailedJobs: deps.hosts.rerunFailedJobs }, deps.target, id, stop.signal) : null;
    if (stop.stopped) return false;
    if (failedOnly && !failedOnly.ok && failedOnly.paused) return { paused: failedOnly.said ?? failedOnly.why };
    if (failedOnly?.ok) continue;
    // BOS-4255: no second account's token on a target that never writes with the owner's: nothing is asked, the whole run neither.
    if (failedOnly && !failedOnly.ok && failedOnly.skipped) return { skipped: failedOnly.why };
    const whole = await rerunRunWith(deps.hosts, deps.target, id, stop.signal);
    if (stop.stopped) return false;
    if (!whole.ok && whole.paused) return { paused: whole.said ?? whole.why };
    if (!whole.ok && whole.skipped) return { skipped: whole.why };
    if (!whole.ok) return false;
  }
  return true;
}

/** Pushes the commit for CI and waits for the run to end. The merge gate and the pre-flight both call it. */
export async function publishAndWait(deps: PublishDeps, prep: { commit: string; tree: string; targetSha: string }, stop: CiStop): Promise<CiOutcome> {
  if (stop.stopped) return { kind: "stopped" };
  if (deps.passedTrees?.has(prep.tree)) return { kind: "passed", reused: true };
  // BOS-4238: the second account's token was refused as suspended, blocked or revoked and is paused: no push (the runner pushes
  // with that same token) and no call to GitHub. The merge waits, and says why.
  const second = usesSecondAccount(deps.target);
  const held = second ? await deps.target.pause?.active().catch(() => null) : null;
  if (held) return { kind: "paused", said: held.said };
  // Asked on the target's head before anything is pushed, so a token that can't read Actions runs costs no CI run.
  const probe = await readCi(deps.hosts, deps.target, prep.targetSha, stop, deps.timing);
  if ("kind" in probe) return probe;
  if (stop.stopped) return { kind: "stopped" };
  let pub: MergeResult;
  try {
    pub = await deps.publish(prep.commit);
  } catch (err) {
    if (stop.stopped) return { kind: "stopped" };
    // BOS-4254: GitHub refused the push itself as the second account being suspended, blocked or revoked: the same pause as a refused
    // re-run, so the owner hears at the first refused push. Anything else (a retryable transport fault, a non-fast-forward, a missing
    // permission, the secrets scan) is thrown unchanged. A pause that can't be stored still stops here (as in withActionsToken).
    const refusal = stoppedPushRefusal(deps.target, err);
    if (!refusal) throw err;
    await deps.target.pause?.mark(refusal).catch(() => undefined);
    return { kind: "paused", said: refusal.said };
  }
  if (stop.stopped) return { kind: "stopped" };
  if (pub.status !== "published") throw new CiPublishError(`The runner answered the CI publish with "${pub.status}"; nothing was merged.`);
  // BOS-4238: the runner pushed with the second account's token and GitHub took it, so an earlier pause that ran out (the account
  // reinstated after an appeal, with no new token) is over: its card closes and its row goes, so a later refusal is a new episode.
  if (second) await deps.target.pause?.recovered?.().catch(() => undefined);
  if (!pub.hasWorkflows) return { kind: "no_workflows" };
  // BOS-2300: the pre-review push may be a rebuilt commit (main's workflows); GitHub's run is on the commit pushed.
  const pushed = pub.commit || prep.commit;
  await deps.announce(pub.branch);
  const since = Date.now();
  deps.onWait?.({ since, waiting: [] });
  // A cancelled run is never a failure (nothing was tested). One re-run is tried when no newer run replaced it; the
  // run's state is read as still pending for a few polls after, as GitHub takes a moment to show it queued again.
  let rerunAt: number | null = null;
  // BOS-3114: when the run with a job cut off at its time limit was asked to run again.
  let timeoutAt: number | null = null;
  // BOS-1733: the one retry of failed jobs for a flaky test: when it was asked for, and the test files it was for.
  let flakeAt: number | null = null;
  let flaky: string[] | null = null;
  let slow: SlowJob[] | undefined;
  let retryRunUrl: string | undefined;
  try {
    for (;;) {
      if (stop.stopped) return { kind: "stopped" };
      const s = await readCi(deps.hosts, deps.target, pushed, stop, deps.timing, true);
      if ("kind" in s) return s;
      if (s.state === "passed") return flaky ? { kind: "passed", flaky, ...(slow ? { slow } : {}), ...(retryRunUrl ? { retryRunUrl } : {}) } : { kind: "passed" };
      // Right after the retry GitHub may still show the old failed attempt for a moment: read it as pending, as for rerunAt.
      const inGrace = flakeAt !== null && Date.now() - flakeAt < deps.timing.pollMs * 3;
      if (s.state === "failed" && !inGrace) {
        stop.undecided = true;
        if (flaky) return { kind: "failed", status: s, retried: true };
        if (!deps.flakeRetry || !deps.hosts.rerunFailedJobs) return { kind: "failed", status: s };
        const a = await deps.flakeRetry(s, stop);
        // The gate's own check failed while the named tests were re-run: its send-back is the one the agent gets.
        if (stop.stopped) return { kind: "stopped" };
        if (!a.retry) return { kind: "failed", status: s, why: a.why, ...(a.gateOutput ? { gateOutput: a.gateOutput } : {}) };
        const runIds = [...new Set(s.failed.map((r) => r.runId).filter((id): id is number => !!id))];
        // BOS-2082: GitHub's own answer is kept, so a refusal says whether it was the token's permission or something else.
        let refused: string | null = runIds.length ? null : "GitHub named no workflow run to re-run";
        for (const id of runIds) {
          if (stop.stopped) return { kind: "stopped" };
          const r = await rerunFailedJobsWith({ rerunFailedJobs: deps.hosts.rerunFailedJobs }, deps.target, id, stop.signal);
          if (stop.stopped) return { kind: "stopped" };
          // BOS-4238: the second account's token is paused: nothing more is asked of GitHub, and the merge is held, not sent back.
          if (!r.ok && r.paused) return { kind: "paused", said: r.said ?? r.why };
          if (!r.ok) refused ??= r.why;
        }
        if (stop.stopped) return { kind: "stopped" };
        const accepted = refused === null;
        await deps.announceFlakeRetry?.({ files: a.files, ...(a.slow ? { slow: a.slow } : {}) }, accepted, refused ?? undefined);
        if (!accepted) return { kind: "failed", status: s, why: refused ?? RERUN_REFUSED };
        flaky = a.files;
        slow = a.slow;
        flakeAt = Date.now();
        retryRunUrl = s.failed[0]?.url || undefined;
      }
      if (s.state === "cancelled" && !(rerunAt !== null && Date.now() - rerunAt < deps.timing.pollMs * 3)) {
        const mine = s.cancelled![0]!;
        const branchRuns = await deps.hosts.workflowRuns(deps.target.cfg, deps.target.token, pub.branch).catch(() => []);
        const own = branchRuns.find((r) => r.id === mine.id);
        // A run for another commit, started after this one: the branch was pushed again and that push replaced this run.
        const newer = branchRuns.find((r) => r.headSha !== pushed && (!own || r.createdAt > own.createdAt));
        if (newer) return { kind: "superseded", newerSha: newer.headSha };
        const runs = s.cancelled!.map((r) => r.name);
        if (rerunAt !== null) return { kind: "cancelled", runs, rerunTried: true };
        if (stop.stopped) return { kind: "stopped" };
        const again = await rerunRunWith(deps.hosts, deps.target, mine.id, stop.signal);
        if (stop.stopped) return { kind: "stopped" };
        if (!again.ok && again.paused) return { kind: "paused", said: again.said ?? again.why };
        if (!again.ok) return { kind: "cancelled", runs, rerunTried: false, ...(again.skipped ? { skippedWhy: again.why } : {}) };
        rerunAt = Date.now();
        await deps.announceRerun?.(pushed);
      }
      // BOS-3114: a job ran out of its timeout-minutes (no newer push did this: GitHub's annotation says so). One re-run on
      // a fresh machine, as for a slow one (BOS-2082); a second time-out ends the wait naming each job and its limit.
      if (s.state === "timed_out" && !(timeoutAt !== null && Date.now() - timeoutAt < deps.timing.pollMs * 3)) {
        const jobs = s.timedOut ?? [];
        if (timeoutAt !== null) return { kind: "timed_out", jobs, rerunTried: true };
        if (stop.stopped) return { kind: "stopped" };
        const again = await rerunTimedOut(deps, jobs, stop);
        if (stop.stopped) return { kind: "stopped" };
        if (typeof again === "object") return "paused" in again ? { kind: "paused", said: again.paused } : { kind: "timed_out", jobs, rerunTried: false, skippedWhy: again.skipped };
        if (!again) return { kind: "timed_out", jobs, rerunTried: false };
        timeoutAt = Date.now();
        await deps.announceRerun?.(pushed, jobs);
      }
      const waited = Date.now() - since;
      if (s.state === "none" && waited >= deps.timing.graceMs) return { kind: "none" };
      // After the flaky retry or a time-out's re-run the ceiling counts from that retry: the re-run jobs get the same time
      // the first run had (BOS-3114: before, a 50-minute cut-off plus its re-run passed the 90-minute ceiling).
      // BOS-3542: the gate's own check of this merge passed, and GitHub still has not finished: only this long more, whatever
      // was retried, so a stale "running" run can't hold the seat for the rest of the ceiling.
      // BOS-4241: when the push waited in the hourly budget queue until after the local check passed, count from the push (`since`), not the earlier `ownPassedAt`.
      if (stop.ownPassedAt !== undefined && Date.now() - Math.max(stop.ownPassedAt, since) >= ciAfterGatePassMs(deps.timing)) return { kind: "timeout", waiting: s.waiting, capped: true };
      // BOS-4011: a re-run of a cancelled run restarts the count too (BOS-3670: a re-run started 53 minutes in was bounced at
      // 90 minutes from the first push, with its own jobs 37 minutes in).
      if (Date.now() - Math.max(since, flakeAt ?? 0, timeoutAt ?? 0, rerunAt ?? 0) >= deps.timing.ceilingMs) return { kind: "timeout", waiting: s.waiting };
      deps.onWait?.({ since, waiting: s.waiting });
      await deps.touch?.();
      await sleepUntilStop(deps.timing.pollMs, stop);
    }
  } finally {
    stop.undecided = false;
    deps.onWait?.(null);
  }
}

/** Whether the files a branch changed need GitHub's own jobs: workflows or image paths (the changes job's images_paths in ci.yml). */
// BOS-4270: "check-worker" names the real check-worker code paths, not any path whose name contains those words: a docs or
// site-guide file called check-workers.md used to match and start GitHub's image and CI jobs for a docs-only branch.
export const CI_IMAGES_PATHS = /(^|\/)Dockerfile|^docker-compose|^deploy\/|^scripts\/|^skills\/|^pnpm-lock\.yaml|^\.github\/workflows\/|^apps\/runner\/|^apps\/updater\/|^apps\/server\/src\/(services\/check-workers|routes\/check-worker-socket)\.|^apps\/web\/src\/pages\/settings\/[Cc]heck[Ww]orkers|^apps\/web\/src\/pages\/settings\/check-worker-compose|^deploy\/check-worker\/|^packages\/shared\/src\/protocol/;
export const touchesGithubOnlyJobs = (files: string[]) => files.some((f) => CI_IMAGES_PATHS.test(f));
/**
 * BOS-1664 (security, F1): GitHub runs the workflow files of whatever commit is pushed, with a token the workflow can widen, so
 * a branch that edits workflows is NOT pushed before review with its own workflows. BOS-2300: when the runner can push the
 * commit with main's workflows ("ci-publish-main-workflows", `mainWorkflows`), the early run happens on the branch's code under
 * main's workflow files, which are already trusted; the branch's own workflow edit still runs first at the gate, after the reviews.
 */
export const touchesWorkflows = (files: string[]) => files.some((f) => /^\.github\/workflows\//.test(f));
/** Whether the pre-review GitHub run (and the hold on the move to review) applies to these changed files. */
export const needsEarlyGithubRun = (files: string[], mainWorkflows = false) => touchesGithubOnlyJobs(files) && (mainWorkflows || !touchesWorkflows(files));
