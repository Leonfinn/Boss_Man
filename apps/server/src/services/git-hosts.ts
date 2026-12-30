// Pull requests on the project's git host (R59): Gitea or GitHub, through their REST APIs.
// Gitea's fields were checked against the v28.0.0 swagger (templates/swagger in the source):
// CreatePullRequestOption {title, head, base, body}; MergePullRequestOption {do, merge_title_field,
// merge_message_field, head_commit_id}; merge answers 200, or 405 (not allowed yet: approvals,
// status checks, permissions) and 409 (conflicts, head out of date) with a message.
import { strFromU8, unzipSync } from "fflate";
import { apiBaseFor, parseRepoUrl, redactForModel, type GitCheckReason, type GitHostKind, type TokenCheckStatus } from "@boss-man/shared";
import { GithubWriteCancelled, type GithubWriteKind, type GithubWriteLimiter, type GithubWriteMeta } from "./github-write-limiter.js";
import { classifyGithubHttpResult, RATE_LIMIT_TEXT, type GithubCallEvent, type GithubCallKind } from "./github-calls.js";
import { parseGithubRateLimitUntil, type GithubRateLimitGate } from "./github-rate-limit.js";

export type GitHostConfig = {
  kind: GitHostKind;
  apiBase: string;
  /** The host's web address (BOS-5087: where the git smart-HTTP push probe goes); derived from apiBase when absent. */
  webBase?: string;
  owner: string;
  repo: string;
  /** BOS-4245: optional metadata for hourly GitHub call counting (never holds a token value). */
  companyId?: string;
  projectId?: string | null;
  /** Secret name of the token used for this call (e.g. "GIT_TOKEN" or "GIT_CI_TOKEN"). */
  tokenName?: string;
};
/** BOS-4228: one published release as the watcher needs it: its tag, the commit it was made from and its files (name, last upload). */
export type PublishedRelease = { tag: string; name: string; url: string; commit: string; publishedAt: string | null; prerelease: boolean; assets: { name: string; updatedAt: string | null }[] };
export type PullRequest = { number: number; url: string; merged: boolean; closed: boolean; mergeCommit: string | null };
/** What a commit's checks say (R86). GitHub's older commit statuses (not Actions check runs) aren't read. */
export type CommitChecks = { state: "passed" | "failed" | "pending" | "none"; failing: string[]; total?: number; /** A page for the run: the first failing one, else the first reported (BOS-1418). */ url?: string };
/**
 * A failed CI job on the host, with its page (BOS-1070). On GitHub `id` is the Actions job id, which is also its check run's
 * id (so its annotations can be asked for). `step`: the step that failed. `unstarted`: the job failed without running a
 * step or getting a runner, which is how GitHub's jobs data shows a job it refused to start (BOS-1630).
 */
export type CiRun = {
  id: number;
  name: string;
  url: string;
  step?: string;
  unstarted?: boolean;
  /** BOS-1733: the workflow run the job is in, for a re-run of its failed jobs. */
  runId?: number;
  /** BOS-3247: the workflow's name, for the stuck-work ledger's shared-check-failure key (workflow, job, step; the main-CI watcher keys the same way). */
  workflow?: string;
  /** BOS-2082: the workflow the run belongs to, and how long the failed step ran, for the slow-machine row. */
  workflowId?: number;
  stepSeconds?: number;
  /** BOS-3114: a job GitHub cut off at its timeout-minutes: the limit in minutes, from GitHub's own annotation. */
  limitMinutes?: number;
};
/**
 * What the merge gate reads before it merges (BOS-1070). `waiting`: jobs not finished yet. `billing`: a job didn't start
 * because of the account's spending limit or payments, which isn't the agent's to fix.
 */
export type CiStatus = {
  state: "passed" | "failed" | "pending" | "none" | "cancelled" | "timed_out";
  failed: CiRun[];
  waiting: string[];
  billing: boolean;
  cancelled?: CiRun[];
  /** BOS-3114: jobs GitHub cut off at their timeout-minutes (it reports them "cancelled"), each with its limit. */
  timedOut?: CiRun[];
};
/**
 * BOS-3114: GitHub's own annotation on a job cut off at its timeout-minutes, e.g. "The job running on runner GitHub Actions 2
 * has exceeded the maximum execution time of 35 minutes." The job's conclusion is "cancelled", the same as a run a newer
 * push replaced or someone stopped, so this line is what tells them apart.
 */
const JOB_TIME_LIMIT = /has exceeded the maximum execution time of (\d+) minutes?/i;
/** The limit in minutes when a job's annotations say it was cut off at its timeout-minutes, else null. */
export function jobTimeLimit(annotations: unknown[]): number | null {
  for (const a of annotations) {
    const m = JOB_TIME_LIMIT.exec(String((a as Record<string, unknown> | null)?.message ?? ""));
    if (m) return Number(m[1]);
  }
  return null;
}
const FAILED_CONCLUSIONS = ["failure", "timed_out", "cancelled", "startup_failure", "action_required", "stale"];
const BILLING_TEXT = /spending limit|billing|account payments|payment (?:has )?failed/i;
/**
 * GitHub's own refusal to start a job: "The job was not started because recent account payments have failed or your
 * spending limit needs to be increased" (or "...your account is locked due to a billing issue"). Both parts must match, so
 * a failing test that merely mentions billing is still the agent's to fix, not an owner card.
 */
const billingRefusal = (text: string) => /\bjob was not started\b/i.test(text) && BILLING_TEXT.test(text);
/** BOS-2082: at most this many green runs' jobs are read for a step's usual time. */
const BASELINE_READS = 12;
/** BOS-2082: a test failure that ran out of time (vitest "Test timed out in 15000ms", Playwright "Timeout 30000ms exceeded"). */
const TIMEOUT_MESSAGE = /timed? ?out|timeout/i;
/** A summary annotation this long may have had its last entry cut by its writer's cap (ci.yml's web-browser job: 1500). */
const SUMMARY_CUT_AT = 1400;
/**
 * BOS-2082: whether one failure annotation's message says only timeouts. A job may write one summary annotation for all its
 * failures, entries joined by " | " (ci.yml's web-browser job: `file: test: first line`, at most 12, cut at 1500 characters,
 * with no file, so it names no test file): each entry must be a timeout on its own. Only a last entry of a message long
 * enough to have been cut may lack the word.
 */
export function allTimeouts(message: string): boolean {
  const parts = message.split(" | ").filter((p) => p.trim());
  if (!parts.length) return false;
  const cut = parts.length > 1 && message.length >= SUMMARY_CUT_AT;
  return parts.every((p, i) => TIMEOUT_MESSAGE.test(p) || (cut && i === parts.length - 1));
}
/**
 * BOS-2082: whether a job's own summary annotation (no file, or ".github": ci.yml's "web tests failed" and
 * annotate-vitest-failures.mjs's "runner tests failed", entries `file.test.ts: test: first line` joined by " | ") only repeats
 * failures that the job's file annotations already name. Each entry must start with a test file's base name that one of
 * `named` ends with; a note that names no file ("no JSON report was written"), or an entry cut before its name ends, is not
 * covered, so the job stays unnamed and the gate re-runs nothing. Without this every job that writes a summary was "unnamed"
 * (BOS-2119's flake, 21 Nov), whatever its file annotations said.
 */
export function summaryCovered(message: string, named: string[]): boolean {
  const entries = message.split(" | ").filter((p) => p.trim());
  if (!entries.length) return false;
  const bases = new Set(named.map((p) => p.split("/").pop()!));
  return entries.every((e) => {
    const m = /^([A-Za-z0-9_@.-]+\.(?:test|spec)\.[a-z]+): /.exec(e.trim());
    return !!m && bases.has(m[1]!);
  });
}
/** BOS-2082: GitHub's answer to a re-run of failed jobs; `why` is said on the ticket when it refused. */
export type RerunAnswer = { ok: true } | { ok: false; status?: number; why: string; /** BOS-4238: GitHub's own words (redacted, cut), kept so a refused account can be told from a missing permission. */ said?: string; /** BOS-4238: no call was made: the second account's token is paused after GitHub refused it as suspended, blocked or revoked. */ paused?: true; /** BOS-4255: no call was made: this target never writes with the owner's token and has no second account's token. */ skipped?: true; /** BOS-4319: GitHub answered with a rate-limit refusal; never fall back to the other token. */ rateLimited?: true; retryAt?: Date; /** BOS-4598: the caller stopped waiting for the write budget, so GitHub was never asked. */ notSent?: true };
const RERUN_NOT_SENT: RerunAnswer = { ok: false, notSent: true, why: "nothing was sent: Boss Man stopped waiting for its turn to write to GitHub" };
/**
 * BOS-4598: the database's JSON refuses a NUL or half an emoji, which lost the whole row. Cleaned before redaction, so a NUL
 * inside a token can't carry it past the redactor.
 */
export const storableText = (s: string): string => s.replace(/[\0\p{Cs}]/gu, "");
/** GitHub's message in one line, redacted and cut (a refusal is quoted on cards and tickets). */
export const saidOf = (message: string): string => storableText(redactForModel(storableText(message)).replace(/\s+/g, " ").slice(0, 200));
/**
 * BOS-4238: what a refusal of an Actions write by the second account's token means. "stopped": the account or its token is
 * gone (401, or 403 saying suspended, revoked, bad credentials, or a blocked, disabled, flagged or locked account/user/token),
 * so the owner's own token must never be tried in its place. "rate_limited" (BOS-4319): GitHub answered with a rate-limit
 * refusal (429, or 403 with rate-limit headers/text), so the call must never be sent again with the other account's token.
 * "other": a missing permission or collaborator seat, which is what the fall back to GIT_TOKEN (BOS-2345) was written for.
 * Wording GitHub gives for a suspension is not yet confirmed from a real refusal of ours, so a 403 with other words stays
 * "other" (the old fall back); a 401 is always "stopped". Reported by others in public (secondhand, 16 Dec 2026, not opened by
 * us): REST 403 "Sorry. Your account was suspended", git push "Your account is suspended", and the same REST words appeared
 * wrongly in GitHub's Actions incident of 26 May 2026. BOS-4265: when the fall back runs, GitHub's status and words are written
 * to the activity log (kind ci_token_fallback), so a 404 or a new wording shows up there.
 */
const STOPPED_WORDS = /suspend|revoked|bad credentials|\b(?:account|user|token)\b[^.]{0,60}\b(?:blocked|disabled|flagged|locked)\b|\b(?:blocked|disabled|flagged|locked)\b[^.]{0,40}\b(?:account|user|token)\b/i;
export function actionsRefusalKind(status: number | undefined, message: string, opts?: { rateLimited?: boolean }): "stopped" | "rate_limited" | "other" {
  if (opts?.rateLimited || status === 429 || (status === 403 && RATE_LIMIT_TEXT.test(message))) return "rate_limited";
  if (status === 401) return "stopped";
  return status === 403 && STOPPED_WORDS.test(message) ? "stopped" : "other";
}
/** The refusal in plain words, with GitHub's own status and message (redacted, cut) so the cause is on record. */
export function rerunRefusal(status: number, message: string, rateLimited = false): string {
  const said = redactForModel(message).replace(/\s+/g, " ").slice(0, 200);
  if (rateLimited || status === 429 || (status === 403 && RATE_LIMIT_TEXT.test(message)))
    return `GitHub rate-limited the re-run (HTTP ${status}: ${said})`;
  if (status === 401 || status === 403 || /not accessible by|must have admin|permission/i.test(message))
    return `the git token can't re-run GitHub jobs (it needs Actions: Read and write); GitHub answered ${status}: ${said}`;
  return `GitHub refused to re-run the failed jobs (${status ? `HTTP ${status}` : "no answer"}: ${said})`;
}
/** BOS-4242: what deleting one CI branch did; a refusal keeps GitHub's status and own words (redacted) so BOS-4238 can pause a suspended token. */
export type DeleteCiBranchResult = { ok: true } | { ok: false; refusal?: { status?: number; said: string; rateLimited?: boolean } };
/** BOS-2301: what cancelling a commit's unfinished runs did. `still` null: the runs couldn't be read, so it isn't known. */
export type CancelAnswer = { cancelled: number; still: number | null; refused?: string; /** BOS-4238: GitHub's status and own words for the refusal, so a refused account can be told from a missing permission. */ status?: number; said?: string; /** BOS-4319: GitHub answered with a rate-limit refusal; never fall back to the other token. */ rateLimited?: true; retryAt?: Date };
/** BOS-2301: a refused cancel in plain words, with GitHub's own status and message (redacted, cut). */
export function cancelRefusal(status: number, message: string, rateLimited = false): string {
  const said = redactForModel(message).replace(/\s+/g, " ").slice(0, 200);
  if (rateLimited || status === 429 || (status === 403 && RATE_LIMIT_TEXT.test(message)))
    return `GitHub rate-limited the cancel (HTTP ${status}: ${said})`;
  if (status === 401 || status === 403 || /not accessible by|must have admin|permission/i.test(message))
    return `the git token can't cancel GitHub runs (it needs Actions: Read and write); GitHub answered ${status}: ${said}`;
  return `GitHub refused to cancel the run (${status ? `HTTP ${status}` : "no answer"}: ${said})`;
}
/** Seconds between two GitHub timestamps, or null when either is missing or they make no sense. */
export function stepSeconds(start: unknown, end: unknown): number | null {
  if (typeof start !== "string" || typeof end !== "string") return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
}
/** One GitHub Actions run on a branch (BOS-1072): enough to name the run and tell whether it failed. */
export type WorkflowRun = {
  id: number;
  /** GitHub Actions run number (#5, #12, …), when returned by the API (BOS-4159). */
  runNumber?: number;
  attempt: number;
  name: string;
  /** GitHub Actions display_title, when returned by the API (may carry a version on manual Release runs). */
  displayTitle?: string;
  event: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  headMessage: string;
  /** The head commit's ISO timestamp, when GitHub includes it (BOS-4342). */
  headTimestamp?: string;
  /** The workflow's file, e.g. .github/workflows/ci.yml (BOS-1688: a commit that changed it is a suspect). */
  path?: string;
  url: string;
  createdAt: string;
  updatedAt: string;
};
/** `seconds` (BOS-2082): how long the step ran, from GitHub's started_at and completed_at; null while unknown. */
export type WorkflowStep = { number: number; name: string; status: string; conclusion: string | null; seconds?: number | null; startedAt?: string | null; completedAt?: string | null };
/** `runner`: the runner that took the job, null while none has (BOS-1630). */
export type WorkflowJob = { id: number; name: string; status: string; conclusion: string | null; url: string; runner?: string | null; steps: WorkflowStep[] };
/** The error annotations a failed check run published, grouped under the check's (the job's) name. */
export type CommitAnnotations = { name: string; lines: string[] };
export type MergeAttempt = { merged: true; commit: string | null } | { merged: false; note: string };
/** A pull request and the commits that made it: the host lists them in order, oldest first. */
export type PullRequestCommits = { pull: PullRequest; commits: string[] };
/** A compare between two commits (BOS-1688): its commits, oldest first, and every file the range changed (old names of renames too). */
export type CompareDetail = {
  commits: Array<{ sha: string; message: string; parents: string[] }>;
  files: string[];
  /** GitHub's compare relation ("ahead" | "behind" | "identical" | "diverged"), when returned (BOS-4342). */
  status?: string;
};

/** BOS-1749: every branch the merge gate pushes for CI starts with this (protocol.ts ciBranchFor); the only branches ever deleted. */
export const CI_BRANCH_PREFIX = "bossman-ci/";
export class GitHostError extends Error {
  readonly rateLimited: boolean;
  readonly retryAt?: Date;
  constructor(
    readonly status: number,
    message: string,
    opts?: { rateLimited?: boolean; retryAt?: Date },
  ) {
    super(message);
    this.rateLimited = !!opts?.rateLimited;
    this.retryAt = opts?.retryAt;
  }
}

export const MAX_LINES = 15;
export const MAX_LINE = 300;
const TAIL_LINES = 10;

const cleanLogLines = (log: string): string[] =>
  log
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "").replace(/\u001b\[[0-9;]*m/g, "").replace(/^##\[(error|warning|group|endgroup)\]/, "$1: ").trim())
    .filter(Boolean);
const shorten = (l: string) => redactForModel(l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l);

/** The lines of a log that most likely say what went wrong: error-looking ones, timestamps and colour codes removed, secrets redacted. */
export function errorLines(log: string, max = MAX_LINES): string[] {
  const clean = cleanLogLines(log);
  const hits = clean.filter((l) => /(^error\b|\berror[: ]|\bfail(ed|ure|ing)?\b|✗|✕|×|assert|exception|\bFAIL\b|exit code|cannot find|not found|expected)/i.test(l));
  // The last ones are nearest the failure.
  return (hits.length ? hits : clean).slice(-max).map(shorten);
}

/** The error lines plus the last few lines of the log (redacted), for a ticket message. Tail lines already among the error lines are dropped. */
export function logExcerpt(log: string): { errors: string[]; tail: string[] } {
  const errors = errorLines(log);
  const tail = cleanLogLines(log).slice(-TAIL_LINES).map(shorten).filter((l) => !errors.includes(l));
  return { errors, tail };
}

const ISO_LINE_RE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s?(.*)$/;
const POST_JOB_RE = /^(?:Post job cleanup\.|Cleaning up orphan processes|##\[group\]Post\b)/i;
const EXIT_CODE_RE = /^##\[error\]Process completed with exit code\b/i;

/** Strip a leading echoed-script `##[group]Run ... ##[endgroup]` block when runtime output follows it (BOS-4159). */
function stripEchoedScript(lines: string[]): string[] {
  const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmpty < 0) return lines;
  const head = lines[firstNonEmpty]!.replace(ISO_LINE_RE, "$2").trim();
  if (!/^##\[group\]Run\b/.test(head)) return lines;
  const endIdx = lines.findIndex((l, i) => i > firstNonEmpty && l.replace(ISO_LINE_RE, "$2").trim() === "##[endgroup]");
  if (endIdx < 0) return lines;
  const after = lines.slice(endIdx + 1);
  return after.some((l) => l.replace(ISO_LINE_RE, "$2").trim().length > 0) ? after : lines;
}

/**
 * Isolate the failing step's own lines from a GitHub Actions job log (BOS-4159) so earlier passing steps' echoed
 * scripts and post-job cleanup lines (`Post Checkout`, `Cleaning up orphan processes`) are never quoted as the error.
 * Uses the step's `startedAt`..`completedAt` window when timestamps exist, else `##[group]` / exit-code boundaries.
 */
export function stepLogSlice(
  log: string,
  step?: { name?: string; startedAt?: string | null; completedAt?: string | null },
): { text: string; isolated: boolean } {
  const raw = log.split(/\r?\n/);
  const bodyOf = (l: string) => l.replace(ISO_LINE_RE, "$2").trim();

  // 1. Timestamp window from the step's started_at / completed_at (GitHub step timestamps are whole seconds, while
  //    log lines have sub-second precision, so completedAt + 999ms covers the final second).
  if (step?.startedAt) {
    const startMs = Date.parse(step.startedAt);
    const endMs = step.completedAt ? Date.parse(step.completedAt) + 999 : Infinity;
    if (Number.isFinite(startMs)) {
      const picked: string[] = [];
      let inWindow = false;
      for (const line of raw) {
        const m = ISO_LINE_RE.exec(line);
        if (m) {
          const ts = Date.parse(m[1]!);
          inWindow = Number.isFinite(ts) && ts >= startMs && ts <= endMs;
        }
        if (inWindow) {
          if (picked.length && POST_JOB_RE.test(bodyOf(line))) break;
          picked.push(line);
        }
      }
      if (picked.some((l) => bodyOf(l).length > 0)) {
        return { text: stripEchoedScript(picked).join("\n"), isolated: true };
      }
    }
  }

  // 2. Boundary fallback: locate the failing step by its `##[error]Process completed with exit code` line (walking
  //    back to the step's `##[group]` header) or by a `##[group]` matching the step's name.
  let exitIdx = -1;
  for (let i = raw.length - 1; i >= 0; i--) {
    if (EXIT_CODE_RE.test(bodyOf(raw[i]!))) {
      exitIdx = i;
      break;
    }
  }
  if (exitIdx >= 0) {
    let startIdx = 0;
    for (let i = exitIdx - 1; i >= 0; i--) {
      const b = bodyOf(raw[i]!);
      if (/^##\[group\]/.test(b)) {
        startIdx = i;
        break;
      }
    }
    const picked = raw.slice(startIdx, exitIdx + 1);
    return { text: stripEchoedScript(picked).join("\n"), isolated: true };
  }

  if (step?.name) {
    const needle = step.name.trim().toLowerCase();
    const gIdx = needle
      ? raw.findIndex((l) => {
          const b = bodyOf(l);
          return b.startsWith("##[group]") && b.slice("##[group]".length).trim().toLowerCase().includes(needle);
        })
      : -1;
    if (gIdx >= 0) {
      let endIdx = raw.length;
      let sawEndgroup = false;
      for (let i = gIdx + 1; i < raw.length; i++) {
        const b = bodyOf(raw[i]!);
        if (POST_JOB_RE.test(b)) {
          endIdx = i;
          break;
        }
        if (b === "##[endgroup]") sawEndgroup = true;
        else if (sawEndgroup && /^##\[group\]/.test(b)) {
          endIdx = i;
          break;
        }
      }
      const picked = raw.slice(gIdx, endIdx);
      return { text: stripEchoedScript(picked).join("\n"), isolated: true };
    }
  }

  return { text: log, isolated: false };
}

/**
 * The one reader of a failed job's log, shared by the main-CI watcher and the merge gate's CI send-back (BOS-1667).
 * `lines` is never empty: the error lines, then the end of the log (secrets redacted), or one line saying why the
 * log can't be had. When `step` is given and the step's own lines can be isolated from the job log (BOS-4159), only
 * that step's own error lines are returned — never the tail of the whole job log. `readable` is true only when real
 * log lines came back. `read` fetches the raw log.
 */
export async function readFailureLog(
  cfg: GitHostConfig,
  jobId: number,
  read: () => Promise<string>,
  step?: { name?: string; startedAt?: string | null; completedAt?: string | null },
): Promise<{ lines: string[]; readable: boolean }> {
  if (cfg.kind !== "github") return { lines: ["(The job log isn't available from this git host; Boss Man can only read job logs on GitHub.)"], readable: false };
  if (!jobId) return { lines: ["(No job ran, so there is no job log.)"], readable: false };
  try {
    const raw = await read();
    if (step) {
      const sliced = stepLogSlice(raw, step);
      if (sliced.isolated) {
        const lines = errorLines(sliced.text);
        if (lines.length) return { lines, readable: true };
      }
    }
    const { errors, tail } = logExcerpt(raw);
    if (!errors.length && !tail.length) return { lines: ["(The job log was empty.)"], readable: false };
    return { lines: [...errors, ...(tail.length ? ["… end of the log:", ...tail] : [])], readable: true };
  } catch (e) {
    const status = e instanceof GitHostError ? e.status : 0;
    const why =
      e instanceof GitHostError && e.rateLimited ? "GitHub rate-limited the request"
      : status === 401 || status === 403 ? "the git token isn't allowed to read job logs"
      : status === 404 || status === 410 ? "GitHub no longer has it (logs expire, or the job was deleted)"
      : status === 413 ? "it is too large to read"
      : `GitHub's answer couldn't be read (${(e instanceof Error ? e.message : String(e)).slice(0, 150)})`;
    return { lines: [`(The job log couldn't be read: ${why}. Open the job link above.)`], readable: false };
  }
}

const TIMEOUT_MS = 15_000;
/** BOS-1072: the most of a CI job log read (kept from the end), and the biggest download taken. */
export const MAX_LOG_CHARS = 4_000_000;
const MAX_LOG_DOWNLOAD = 32_000_000;

/** The most workflows read one by one by quietWorkflowRuns (BOS-2664): bounds the request count. */
const MAX_WORKFLOWS = 30;

/**
 * BOS-4148: release.yml also holds the Release rehearsal (a run that releases nothing), and names such a run "Release rehearsal"
 * with its run-name (GitHub's display_title). The main-CI watcher keys everything by the workflow name, so a green rehearsal
 * must not read as "Release is green again" over a red real press, nor the other way round: a rehearsal is its own workflow here.
 */
export const REHEARSAL_RUN_NAME = "Release rehearsal";

const toWorkflowRun = (r: Record<string, unknown>): WorkflowRun => {
  const head = (r.head_commit ?? {}) as Record<string, unknown>;
  const rehearsal = typeof r.display_title === "string" && r.display_title.startsWith(REHEARSAL_RUN_NAME);
  const runNumber = Number(r.run_number ?? 0);
  return {
    id: Number(r.id),
    ...(runNumber > 0 ? { runNumber } : {}),
    attempt: Number(r.run_attempt ?? 1),
    name: rehearsal ? REHEARSAL_RUN_NAME : String(r.name ?? r.workflow_name ?? "CI"),
    ...(typeof r.display_title === "string" && r.display_title ? { displayTitle: r.display_title } : {}),
    event: String(r.event ?? ""),
    status: String(r.status ?? ""),
    conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
    headSha: String(r.head_sha ?? ""),
    headMessage: typeof head.message === "string" ? head.message : "",
    ...(typeof head.timestamp === "string" && head.timestamp ? { headTimestamp: head.timestamp } : {}),
    ...(typeof r.path === "string" && r.path ? { path: r.path.split("@")[0]! } : {}),
    url: String(r.html_url ?? ""),
    createdAt: String(r.created_at ?? ""),
    updatedAt: String(r.updated_at ?? r.created_at ?? ""),
  };
};

/** BOS-4154: one commit comment, as the failure reports are read. `author` is the login that wrote it. */
export type CommitComment = { id: number; sha: string; author: string; body: string; url: string; createdAt: string };
const toCommitComment = (r: Record<string, unknown>): CommitComment => ({
  id: Number(r.id),
  sha: String(r.commit_id ?? ""),
  author: String((r.user as Record<string, unknown> | null)?.login ?? ""),
  body: typeof r.body === "string" ? r.body : "",
  url: String(r.html_url ?? ""),
  createdAt: String(r.created_at ?? ""),
});

/** BOS-4372: how long a display poll keeps the host's "no such branch" before asking again. A merge copy (bossman-ci/) is pushed by Boss Man itself, so its answer is kept for less. */
export const MISSING_BRANCH_MS = 30 * 60_000;
export const MISSING_CI_BRANCH_MS = 2 * 60_000;
const MISSING_BRANCHES_MAX = 500;

export function gitHostService(opts: { fetch?: typeof fetch; onCall?: (event: GithubCallEvent) => Promise<void> | void; writeLimiter?: GithubWriteLimiter; rateLimit?: GithubRateLimitGate; now?: () => Date } = {}) {
  const http = opts.fetch ?? fetch;
  const writeLimiter = opts.writeLimiter;
  const now = opts.now ?? (() => new Date());
  // shortcut: branches the host answered "not found" for, with when to ask again; safe to lose on restart (the next poll asks once more), at most MISSING_BRANCHES_MAX entries.
  const missingBranches = new Map<string, number>();

  const repoOf = (cfg: GitHostConfig) => `${cfg.owner}/${cfg.repo}`;

  /** BOS-4241 / BOS-4318: every GitHub write call (re-run, cancel, CI branch delete) runs through the hourly limiter, and branch deletes also share the per-repository 4/min push cap. */
  function limitedWrite<T>(cfg: GitHostConfig, kind: GithubWriteKind, meta: GithubWriteMeta | undefined, fn: () => Promise<T>): Promise<T> {
    if (cfg.kind !== "github" || !writeLimiter) return fn();
    const cfgToken = cfg.tokenName === "GIT_CI_TOKEN" ? "GIT_CI_TOKEN" : "GIT_TOKEN";
    return writeLimiter.run(
      {
        kind,
        token: meta?.tokenName ?? cfgToken,
        companyId: meta?.companyId ?? cfg.companyId,
        projectId: meta?.projectId ?? (cfg.projectId ?? undefined),
        repo: repoOf(cfg),
        cap: meta?.cap,
        onWait: meta?.onWait,
        signal: meta?.signal,
      },
      fn,
    );
  }

  const authHeaders = (cfg: GitHostConfig, token: string): Record<string, string> =>
    cfg.kind === "github"
      ? { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }
      : { authorization: `token ${token}`, accept: "application/json" };

  /** BOS-4319: wait if this GitHub repository is currently rate-limited (with any token); never drops the call. */
  async function waitRateLimit(cfg: GitHostConfig) {
    if (!opts.rateLimit || cfg.kind !== "github") return;
    await opts.rateLimit.wait(repoOf(cfg));
  }

  /** BOS-4245 & BOS-4319: records one GitHub HTTP call by token secret name, kind and result, and enforces repo rate-limit waits. */
  async function recordCall(
    cfg: GitHostConfig,
    token: string | null,
    kind: GithubCallKind,
    res: Response,
    extra: { message?: string; okStatuses?: readonly number[]; optionalProbe?: boolean } = {},
  ): Promise<{ rateLimited: boolean; retryAt?: Date }> {
    if (cfg.kind !== "github") return { rateLimited: false };
    const tokenName = token === null ? "anonymous" : (cfg.tokenName ?? "GIT_TOKEN");
    const result = classifyGithubHttpResult(res.status, {
      headers: res.headers,
      message: extra.message,
      okStatuses: extra.okStatuses,
      optionalProbe: extra.optionalProbe,
    });
    if (opts.onCall && cfg.companyId) {
      try {
        await opts.onCall({ companyId: cfg.companyId, projectId: cfg.projectId ?? null, tokenName, kind, result });
      } catch {
        // Counting must never break a GitHub operation.
      }
    }
    if (result === "rate_limited") {
      const retryAt = parseGithubRateLimitUntil(res.headers, now());
      if (opts.rateLimit) {
        try {
          await opts.rateLimit.record({
            repo: repoOf(cfg),
            companyId: cfg.companyId ?? null,
            projectId: cfg.projectId ?? null,
            tokenName,
            until: retryAt,
            status: res.status,
            said: extra.message,
          });
        } catch {
          // Recording must never mask the refusal.
        }
      }
      return { rateLimited: true, retryAt };
    }
    return { rateLimited: false };
  }

  /** A GET with no token (BOS-1733): a public GitHub repo's annotations and runs need none. */
  const anonymousGet = (cfg: GitHostConfig, path: string) => call(cfg, null, "GET", path, undefined, { optionalProbe: true });

  const rlErr = (res: { rateLimited?: boolean; retryAt?: Date }) => (res.rateLimited ? { rateLimited: true, retryAt: res.retryAt } : undefined);

  async function call(
    cfg: GitHostConfig,
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
    meta?: { kind?: GithubCallKind; okStatuses?: readonly number[]; optionalProbe?: boolean },
  ) {
    await waitRateLimit(cfg);
    const headers: Record<string, string> = token === null ? { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } : authHeaders(cfg, token);
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await http(`${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const kind: GithubCallKind = meta?.kind ?? (method === "GET" ? "read" : method === "DELETE" ? "branch_delete" : "push");
    const rl = await recordCall(cfg, token, kind, res, { message: messageOf(json, res.status), okStatuses: meta?.okStatuses, optionalProbe: meta?.optionalProbe });
    return { status: res.status, ok: res.ok, json: json as Record<string, unknown> | Array<Record<string, unknown>> | null, rateLimited: rl.rateLimited, retryAt: rl.retryAt };
  }

  const messageOf = (json: unknown, status: number) => {
    const m = json && typeof json === "object" && "message" in json ? String((json as { message: unknown }).message) : "";
    return m || `HTTP ${status}`;
  };

  const gitWebBase = (cfg: GitHostConfig): string => {
    if (cfg.webBase) return cfg.webBase.replace(/\/+$/, "");
    if (cfg.kind === "github") return "https://github.com";
    return cfg.apiBase.replace(/\/api\/v1\/?$/, "").replace(/\/+$/, "");
  };

  /**
   * BOS-5087: whether this token may push to the repo. A repo's `permissions.push` describes the person, not
   * the token (Soo's second reading), so ask for the first refs of a git push over smart HTTP: it changes nothing.
   * 200 is a yes; 401/403 means the token can read but not save; anything else means the push check couldn't run.
   */
  async function probePush(
    cfg: GitHostConfig,
    token: string,
  ): Promise<{ state: "ok" } | { state: "no_push" } | { state: "rate_limited"; retryAt?: string } | { state: "host_fault"; detail: string } | { state: "unreachable"; detail: string }> {
    const url = `${gitWebBase(cfg)}/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}.git/info/refs?service=git-receive-pack`;
    const basic = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const attempts = cfg.kind === "github" ? [basic("x-access-token", token), basic(token, "")] : [basic(token, "")];
    const scrub = (text: string) => (token.length >= 4 ? text.split(token).join("[removed]") : text);
    const rateLimited = (r: Response) => r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0");
    let last: Response | null = null;
    for (const authorization of attempts) {
      let res: Response;
      try {
        res = await http(url, { method: "GET", headers: { authorization, accept: "*/*", "user-agent": "git/2.0" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (err) {
        return { state: "unreachable", detail: scrub((err as Error).message) };
      }
      await res.text().catch(() => "");
      last = res;
      if (res.status === 200) return { state: "ok" };
      if (rateLimited(res) || (res.status !== 401 && res.status !== 403)) break;
    }
    if (!last) return { state: "host_fault", detail: "no answer" };
    if (rateLimited(last)) {
      const retryAt = parseGithubRateLimitUntil(last.headers, now());
      return { state: "rate_limited", ...(retryAt ? { retryAt: retryAt.toISOString() } : {}) };
    }
    if (last.status === 401 || last.status === 403) return { state: "no_push" };
    return { state: "host_fault", detail: `HTTP ${last.status}` };
  }

  const toPull = (p: Record<string, unknown>): PullRequest => ({
    number: Number(p.number),
    url: String(p.html_url ?? ""),
    merged: p.merged === true || (typeof p.merged_at === "string" && !!p.merged_at),
    closed: p.state === "closed",
    mergeCommit: typeof p.merge_commit_sha === "string" && p.merge_commit_sha ? p.merge_commit_sha : null,
  });

  return {
    /** The host behind a repo address: GitHub by name, Gitea by asking /api/v1/version. */
    async detect(repoUrl: string): Promise<{ gitHost: GitHostKind; gitApiBase: string } | null> {
      const a = parseRepoUrl(repoUrl);
      if (!a) return null;
      if (a.kind === "github") return { gitHost: "github", gitApiBase: apiBaseFor("github", a.origin) };
      try {
        const res = await http(`${apiBaseFor("gitea", a.origin)}/version`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
        const v = res.ok ? ((await res.json()) as { version?: unknown }) : null;
        if (typeof v?.version === "string") return { gitHost: "gitea", gitApiBase: apiBaseFor("gitea", a.origin) };
      } catch {
        // Not reachable from here, or not Gitea: the owner can set it by hand.
      }
      return null;
    },

    /** The open pull request from head into base, opened if there isn't one. */
    async open(cfg: GitHostConfig, token: string, pr: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
      if (cfg.kind === "gitea") {
        const found = await call(cfg, token, "GET", `/pulls/${encodeURIComponent(pr.base)}/${pr.head.split("/").map(encodeURIComponent).join("/")}`);
        if (found.ok && found.json && !Array.isArray(found.json) && found.json.state === "open") return toPull(found.json);
      } else {
        const found = await call(cfg, token, "GET", `/pulls?state=open&head=${encodeURIComponent(`${cfg.owner}:${pr.head}`)}&base=${encodeURIComponent(pr.base)}`);
        if (found.ok && Array.isArray(found.json) && found.json[0]) return toPull(found.json[0]);
      }
      const made = await call(cfg, token, "POST", "/pulls", { title: pr.title, head: pr.head, base: pr.base, body: pr.body });
      if (!made.ok || !made.json || Array.isArray(made.json)) throw new GitHostError(made.status, `The host didn't open the pull request: ${messageOf(made.json, made.status)}`, rlErr(made));
      return toPull(made.json);
    },

    /** Merges it if the host allows; otherwise says why not (approvals, checks, conflicts). */
    async merge(cfg: GitHostConfig, token: string, number: number, m: { headSha: string | null; title: string; message: string }): Promise<MergeAttempt> {
      const sendMerge = () =>
        cfg.kind === "gitea"
          ? call(cfg, token, "POST", `/pulls/${number}/merge`, { do: "merge", merge_title_field: m.title, merge_message_field: m.message, ...(m.headSha ? { head_commit_id: m.headSha } : {}) })
          : call(cfg, token, "PUT", `/pulls/${number}/merge`, { merge_method: "merge", commit_title: m.title, commit_message: m.message, ...(m.headSha ? { sha: m.headSha } : {}) });
      const res =
        cfg.kind === "github" && writeLimiter
          ? await writeLimiter.runPush({ repo: repoOf(cfg), token: cfg.tokenName === "GIT_CI_TOKEN" ? "GIT_CI_TOKEN" : "GIT_TOKEN", kind: "push" }, sendMerge)
          : await sendMerge();
      if (res.ok) {
        const sha = res.json && !Array.isArray(res.json) && typeof res.json.sha === "string" ? res.json.sha : null;
        // Gitea answers 200 with no body; the merge commit is on the pull request.
        return { merged: true, commit: sha ?? (await this.get(cfg, token, number).then((p) => p.mergeCommit, () => null)) };
      }
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.rateLimited) throw new GitHostError(res.status, `The host refused: ${messageOf(res.json, res.status)}`, rlErr(res));
      return { merged: false, note: messageOf(res.json, res.status) };
    },

    /**
     * Whether a token can reach the repo and push to it (R58, R56): one read of the repo, whose
     * answer carries the token's permissions on both hosts. Gitea needs the write:repository scope.
     */
    async checkAccess(cfg: GitHostConfig, token: string): Promise<{ ok: boolean; canPush: boolean; canReadChecks?: boolean; defaultBranch?: string; message: string; status: TokenCheckStatus; reason?: GitCheckReason; detail?: string; host: "github" | "gitea"; repo: string; retryAt?: string; actionsRefused?: boolean }> {
      const host = cfg.kind === "github" ? "GitHub" : "Gitea";
      const repo = `${cfg.owner}/${cfg.repo}`;
      const scrub = (text: string) => (token.length >= 4 ? text.split(token).join("[removed]") : text);
      const readOnlyMessage =
        cfg.kind === "github"
          ? `This token can read ${repo} but not save to it, so agents couldn't deliver work. Open the token on GitHub and set Contents, Pull requests and Workflows to Read and write, then test it again.`
          : `This token can read ${repo} but not save to it, so agents couldn't deliver work. Make a new token with the steps under "How do I get a token?" above, using a Gitea account that can save to this repo.`;
      const res = await call(cfg, token, "GET", "");
      if (res.rateLimited) return { ok: false, canPush: false, status: "not_tested", reason: "rate_limited", host: cfg.kind, repo, ...(res.retryAt ? { retryAt: res.retryAt.toISOString() } : {}), message: `${host} is limiting how often Boss Man can ask it things. Wait an hour, then test it again.` };
      if (res.status === 401) return { ok: false, canPush: false, status: "refused", reason: "unauthorized", host: cfg.kind, repo, message: `${host} didn't accept this token. It may have expired, or part of it may be missing. Make a new one with the steps under "How do I get a token?" above.` };
      if (res.status === 403) return { ok: false, canPush: false, status: "refused", reason: "forbidden", host: cfg.kind, repo, detail: scrub(`HTTP ${res.status}: ${messageOf(res.json, res.status)}`), message: `${host} wouldn't let this token open ${repo}. If the repo belongs to an organisation, ask its admin whether it has to approve your token. Then test it again.` };
      if (res.status === 404) return { ok: false, canPush: false, status: "refused", reason: "not_found", host: cfg.kind, repo, message: `${host} couldn't find ${repo} with this token. Check the repo address in step 2. If it is right, the token has no access to that repo: give it access on ${host}, then test it again.` };
      if (!res.ok || !res.json || Array.isArray(res.json)) return { ok: false, canPush: false, status: "not_tested", reason: "host_fault", host: cfg.kind, repo, detail: scrub(`HTTP ${res.status}`), message: `Not tested yet. ${host} had a problem of its own. Wait a few minutes, then test it again.` };
      const perms = (res.json.permissions ?? {}) as { push?: boolean; admin?: boolean };
      const personCanPush = perms.push === true || perms.admin === true;
      // The repo's own default branch, so the setup wizard can fill it in (BOS-2823).
      const defaultBranch = typeof res.json.default_branch === "string" && res.json.default_branch ? res.json.default_branch : undefined;
      if (!personCanPush) return { ok: true, canPush: false, defaultBranch, status: "read_only", reason: "read_only", host: cfg.kind, repo, message: readOnlyMessage };
      // BOS-5087: permissions.push describes the person, so confirm the token itself may push.
      const push = await probePush(cfg, token);
      if (push.state === "no_push") return { ok: true, canPush: false, defaultBranch, status: "read_only", reason: "read_only", host: cfg.kind, repo, message: readOnlyMessage };
      if (push.state === "rate_limited") return { ok: false, canPush: false, status: "not_tested", reason: "rate_limited", host: cfg.kind, repo, ...(push.retryAt ? { retryAt: push.retryAt } : {}), message: `${host} is limiting how often Boss Man can ask it things. Wait an hour, then test it again.` };
      if (push.state === "unreachable") return { ok: false, canPush: false, status: "not_tested", reason: "unreachable", host: cfg.kind, repo, detail: push.detail, message: `Not tested yet. Boss Man couldn't reach ${host}. Check the repo address and your internet connection, then test it again.` };
      if (push.state === "host_fault") return { ok: false, canPush: false, status: "not_tested", reason: "host_fault", host: cfg.kind, repo, detail: push.detail, message: `Not tested yet. ${host} had a problem of its own. Wait a few minutes, then test it again.` };
      const canPush = true;
      const works = `The token works: Boss Man can read ${repo} and save to it.`;
      if (cfg.kind !== "github") return { ok: true, canPush, defaultBranch, status: "passed", host: cfg.kind, repo, message: works };
      // GitHub: can the merge gate read CI results (BOS-1070)? It reads them through Actions (BOS-1630), so a fine-grained
      // token needs Actions: Read-only (Metadata comes with every token). `canReadChecks` keeps its name for the web page.
      const probe = await call(cfg, token, "GET", "/actions/runs?per_page=1").catch(() => null);
      const canReadChecks = !!probe?.ok;
      // BOS-5087: only GitHub's own refusal to show Actions gets the Actions line; a fault or rate limit proves nothing about the token.
      const actionsRefused = !!probe && !probe.ok && !probe.rateLimited && (probe.status === 401 || probe.status === 403);
      const message = actionsRefused
        ? `${works} It can't see the tests GitHub runs on your repo (GitHub Actions). If you use them, open the token on GitHub and set Actions to Read and write, then test it again. If you don't, there is nothing to do.`
        : works;
      return { ok: true, canPush, canReadChecks, defaultBranch, status: "passed", host: cfg.kind, repo, ...(actionsRefused ? { reason: "actions_refused" as const, actionsRefused: true } : {}), message };
    },

    /**
     * Whether CI on a commit is finished and green, for the merge gate (BOS-1070). Read through the Actions API (BOS-1630),
     * which a fine-grained token with Actions: Read-only can use; the Checks API needs a permission the owner's token type
     * doesn't offer. A workflow run stays in progress until its last job ends, so "pending" also covers jobs not begun yet.
     * Only the newest run of each workflow and event counts, as a re-push or re-run replaces the older one. A failed run's
     * jobs are read for the names and pages of the failing ones. Elsewhere (Gitea) it is the commit statuses, as checks() reads them.
     */
    async ciStatus(cfg: GitHostConfig, token: string, sha: string): Promise<CiStatus> {
      if (cfg.kind !== "github") {
        const c = await this.checks(cfg, token, sha);
        return { state: c.state, failed: c.failing.map((name) => ({ id: 0, name, url: "" })), waiting: [], billing: false };
      }
      const res = await call(cfg, token, "GET", `/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`, undefined, { okStatuses: [404] });
      const all = (res.json && !Array.isArray(res.json) ? res.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
      if (!res.ok || !Array.isArray(all)) throw new GitHostError(res.status, `Couldn't read the Actions runs on ${sha.slice(0, 8)}: ${messageOf(res.json, res.status)}`, rlErr(res));
      const newest = new Map<string, Record<string, unknown>>();
      for (const r of all) {
        if (r.head_sha !== undefined && r.head_sha !== sha) continue;
        const key = `${String(r.workflow_id ?? r.name)}:${String(r.event ?? "")}`;
        const had = newest.get(key);
        if (!had || String(r.created_at ?? "") > String(had.created_at ?? "")) newest.set(key, r);
      }
      const runs = [...newest.values()];
      const nameOf = (r: Record<string, unknown>) => String(r.name ?? r.display_title ?? "CI");
      const waiting = runs.filter((r) => r.status !== "completed").map(nameOf);
      const failed: CiRun[] = [];
      const cancelled: CiRun[] = [];
      const timedOut: CiRun[] = [];
      for (const r of runs.filter((x) => x.status === "completed" && FAILED_CONCLUSIONS.includes(String(x.conclusion)))) {
        const jobs = await this.runJobs(cfg, token, Number(r.id));
        const bad = jobs.filter((j) => FAILED_CONCLUSIONS.includes(String(j.conclusion)));
        // A run GitHub cancelled (a newer run replaced it, or someone stopped it) tested nothing: it's no failure unless a
        // job in it really failed. The gate decides what a cancelled run means (it knows the branch's other runs).
        if (r.conclusion === "cancelled" && !bad.some((j) => j.conclusion !== "cancelled")) {
          // BOS-3114: unless a job in it ran out of its timeout-minutes, which GitHub also calls "cancelled". Only a job that
          // started (it has a runner) can have run out of time, so a run cancelled while queued costs no extra read.
          const cut: CiRun[] = [];
          for (const j of bad.filter((x) => x.runner)) {
            const limit = jobTimeLimit(await this.jobAnnotations(cfg, token, j.id));
            if (limit !== null) cut.push({ id: j.id, name: j.name, url: j.url, runId: Number(r.id), limitMinutes: limit });
          }
          if (cut.length) timedOut.push(...cut);
          else cancelled.push({ id: Number(r.id), name: nameOf(r), url: String(r.html_url ?? "") });
          continue;
        }
        // A run that failed before any job (a broken workflow file) is named by the run itself.
        if (!bad.length) failed.push({ id: 0, name: nameOf(r), url: String(r.html_url ?? ""), runId: Number(r.id), workflow: nameOf(r) });
        for (const j of bad) {
          const step = j.steps.find((s) => FAILED_CONCLUSIONS.includes(String(s.conclusion)));
          const workflowId = Number(r.workflow_id);
          failed.push({
            id: j.id,
            name: j.name,
            url: j.url,
            runId: Number(r.id),
            workflow: nameOf(r),
            ...(step ? { step: step.name } : {}),
            ...(typeof step?.seconds === "number" ? { stepSeconds: step.seconds } : {}),
            ...(Number.isFinite(workflowId) && workflowId > 0 ? { workflowId } : {}),
            ...(j.conclusion === "failure" && !j.steps.length && !j.runner ? { unstarted: true } : {}),
          });
        }
      }
      // A time-out outranks a plain cancel: a run of another workflow cancelled beside it doesn't hide that a job ran out of time.
      const state = failed.length ? "failed" : !runs.length ? "none" : waiting.length ? "pending" : timedOut.length ? "timed_out" : cancelled.length ? "cancelled" : "passed";
      return { state, failed, waiting, billing: false, ...(cancelled.length ? { cancelled } : {}), ...(timedOut.length ? { timedOut } : {}) };
    },

    /**
     * BOS-3114: one job's annotations (a job's check run has the job's id). A fine-grained token has no Checks permission
     * (BOS-1630), so a refused read is asked once more without a token, which a public repo answers. [] when unreadable.
     */
    async jobAnnotations(cfg: GitHostConfig, token: string, jobId: number): Promise<unknown[]> {
      if (cfg.kind !== "github" || !jobId) return [];
      let res = await call(cfg, token, "GET", `/check-runs/${jobId}/annotations?per_page=50`, undefined, { optionalProbe: true }).catch(() => null);
      if (!res?.rateLimited && (res?.status === 401 || res?.status === 403)) res = await anonymousGet(cfg, `/check-runs/${jobId}/annotations?per_page=50`).catch(() => null);
      return res?.ok && Array.isArray(res.json) ? res.json : [];
    },

    /** Ask GitHub to run a workflow run again (needs Actions: Write). False when it refuses, which the caller reports plainly. */
    async rerunRun(cfg: GitHostConfig, token: string, runId: number, meta?: GithubWriteMeta): Promise<boolean> {
      if (cfg.kind !== "github") return false;
      const res = await limitedWrite(cfg, "rerun", meta, () => call(cfg, token, "POST", `/actions/runs/${runId}/rerun`, undefined, { kind: "rerun" })).catch(() => null);
      return !!res?.ok;
    },

    /** BOS-4238: the same re-run, with GitHub's status and own words kept (a refused account is not a missing permission). */
    async rerunRunAnswer(cfg: GitHostConfig, token: string, runId: number, meta?: GithubWriteMeta): Promise<RerunAnswer> {
      if (cfg.kind !== "github") return { ok: false, why: "only GitHub can re-run a run" };
      const res = await limitedWrite(cfg, "rerun", meta, () => call(cfg, token, "POST", `/actions/runs/${runId}/rerun`, undefined, { kind: "rerun" })).catch((e: unknown) => ({ status: 0, ok: false, json: { message: String((e as Error)?.message ?? e) }, rateLimited: false, retryAt: undefined, notSent: e instanceof GithubWriteCancelled }));
      if (res.ok) return { ok: true };
      if ("notSent" in res && res.notSent) return RERUN_NOT_SENT;
      const said = saidOf(messageOf(res.json, res.status));
      return {
        ok: false,
        status: res.status,
        said,
        why: rerunRefusal(res.status, messageOf(res.json, res.status), res.rateLimited),
        ...(res.rateLimited ? { rateLimited: true as const, ...(res.retryAt ? { retryAt: res.retryAt } : {}) } : {}),
      };
    },

    /**
     * BOS-2301: cancels every Actions run on a commit that hasn't finished, for a merge copy the gate stopped waiting for
     * (needs Actions: Read and write). `still`: runs left going, with `refused` saying why in GitHub's own words (status and
     * message) when a cancel was refused. A failed read of the runs counts as unknown (`still` null). GitHub only.
     */
    async cancelRuns(cfg: GitHostConfig, token: string, sha: string, meta?: GithubWriteMeta): Promise<CancelAnswer> {
      if (cfg.kind !== "github") return { cancelled: 0, still: null, refused: "only GitHub's runs can be cancelled" };
      const res = await call(cfg, token, "GET", `/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`, undefined, { okStatuses: [404] }).catch(() => null);
      const all = (res?.json && !Array.isArray(res.json) ? res.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
      if (!res?.ok || !Array.isArray(all)) {
        return {
          cancelled: 0,
          still: null,
          refused: `couldn't read the runs on ${sha.slice(0, 8)} (${res ? `HTTP ${res.status}` : "no answer"})`,
          ...(res ? { status: res.status, said: saidOf(messageOf(res.json, res.status)), ...(res.rateLimited ? { rateLimited: true as const, ...(res.retryAt ? { retryAt: res.retryAt } : {}) } : {}) } : {}),
        };
      }
      const open = all.filter((r) => (r.head_sha === undefined || r.head_sha === sha) && r.status !== "completed" && Number(r.id) > 0);
      let cancelled = 0;
      let still = 0;
      let refused: string | undefined;
      let refusal: { status: number; said: string; rateLimited?: true; retryAt?: Date } | undefined;
      for (let i = 0; i < open.length; i++) {
        const r = open[i]!;
        const c = await limitedWrite(cfg, "cancel", meta, () => call(cfg, token, "POST", `/actions/runs/${Number(r.id)}/cancel`, undefined, { kind: "cancel", okStatuses: [409] })).catch((e: unknown) => ({ status: 0, ok: false, json: { message: String((e as Error)?.message ?? e) }, rateLimited: false, retryAt: undefined }));
        if (c.ok) cancelled++;
        // 409: GitHub can't cancel it because it has just finished, so nothing of it is left going.
        else if (c.status !== 409) {
          if (c.rateLimited) {
            still += open.length - i;
            refused ??= cancelRefusal(c.status, messageOf(c.json, c.status), true);
            refusal ??= { status: c.status, said: saidOf(messageOf(c.json, c.status)), rateLimited: true, ...(c.retryAt ? { retryAt: c.retryAt } : {}) };
            break;
          }
          still++;
          refused ??= cancelRefusal(c.status, messageOf(c.json, c.status));
          refusal ??= { status: c.status, said: saidOf(messageOf(c.json, c.status)) };
        }
      }
      return refused ? { cancelled, still, refused, ...(refusal ?? {}) } : { cancelled, still };
    },

    /**
     * BOS-1749: the merge gate's CI branches (bossman-ci/*) on the host: names and commit shas only. GitHub only: other hosts
     * get an empty list. Reads at most 5 pages of 100 refs, deduplicating across pages because GitHub's matching-refs endpoint
     * ignores per_page/page and returns all matching refs in one payload (which would otherwise repeat 5x once >=100 refs exist).
     * BOS-4242: commit dates are a separate read, asked only for branches that need the 6-hour age rule, so open tickets'
     * branches cost no extra GitHub call.
     */
    async ciBranchRefs(cfg: GitHostConfig, token: string): Promise<Array<{ branch: string; sha: string }>> {
      if (cfg.kind !== "github") return [];
      const refs: Array<{ branch: string; sha: string }> = [];
      const seen = new Set<string>(); // not state: local to this call
      for (let page = 1; page <= 5; page++) {
        const res = await call(cfg, token, "GET", `/git/matching-refs/heads/${CI_BRANCH_PREFIX}?per_page=100&page=${page}`);
        if (!res.ok || !Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't list ${CI_BRANCH_PREFIX} branches: ${messageOf(res.json, res.status)}`, rlErr(res));
        let added = 0;
        for (const r of res.json) {
          const name = typeof r.ref === "string" ? r.ref.replace(/^refs\/heads\//, "") : "";
          const sha = (r.object as { sha?: unknown } | undefined)?.sha;
          if (name.startsWith(CI_BRANCH_PREFIX) && typeof sha === "string" && !seen.has(name)) {
            seen.add(name);
            refs.push({ branch: name, sha });
            added++;
          }
        }
        if (added === 0 || res.json.length < 100) break;
      }
      return refs;
    },

    /** BOS-1749/BOS-4242: the commit time of one CI branch's commit; unreadable counts as old (0), so it is still cleared. A rate-limit refusal throws so a sweep doesn't treat the branch as old and go on to delete it. */
    async ciBranchCommittedAt(cfg: GitHostConfig, token: string, sha: string): Promise<number> {
      if (cfg.kind !== "github") return 0;
      const c = await call(cfg, token, "GET", `/git/commits/${encodeURIComponent(sha)}`, undefined, { okStatuses: [404] });
      if (c.rateLimited) throw new GitHostError(c.status, `Couldn't read the commit time of a ${CI_BRANCH_PREFIX} branch: ${messageOf(c.json, c.status)}`, rlErr(c));
      const when = c.ok && c.json && !Array.isArray(c.json) ? Date.parse(String((c.json.committer as { date?: unknown } | undefined)?.date ?? "")) : NaN;
      return Number.isFinite(when) ? when : 0;
    },

    /** BOS-1749/BOS-4242/BOS-4308: deletes one CI branch. Refuses any name outside bossman-ci/ so no other branch can ever be touched. Already gone counts as deleted. A refusal carries its status and own words so a suspended token can pause (BOS-4238) and the sweep can log it instead of swallowing errors. */
    async deleteCiBranch(cfg: GitHostConfig, token: string, branch: string, meta?: GithubWriteMeta): Promise<DeleteCiBranchResult> {
      if (cfg.kind !== "github" || !branch.startsWith(CI_BRANCH_PREFIX) || branch.includes("..") || branch.length <= CI_BRANCH_PREFIX.length) return { ok: false };
      try {
        const res = await limitedWrite(cfg, "branch_delete", meta, () => call(cfg, token, "DELETE", `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, undefined, { kind: "branch_delete", okStatuses: [404, 422] }));
        if (res.ok || res.status === 404 || res.status === 422) return { ok: true };
        return { ok: false, refusal: { status: res.status, said: saidOf(messageOf(res.json, res.status)), ...(res.rateLimited ? { rateLimited: true } : {}) } };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, refusal: { said: saidOf(msg) } };
      }
    },

    /**
     * What failed in failed CI jobs (BOS-1070): vitest's GitHub reporter writes an annotation per failing test, with its name,
     * so the agent is told what failed. Up to `per` lines per job; the generic "Process completed with exit code" goes.
     * Annotations sit behind the Checks permission, so they are optional (BOS-1630): a refused read gives the failed step
     * instead, and a job GitHub never started is taken as its billing refusal, the one reason that leaves no step and no runner.
     */
    async failures(cfg: GitHostConfig, token: string, runs: CiRun[], per = 10): Promise<Array<{ run: CiRun; lines: string[]; billing: boolean; paths: string[] | null; timeoutsOnly?: boolean }>> {
      if (cfg.kind !== "github") return [];
      const out: Array<{ run: CiRun; lines: string[]; billing: boolean; paths: string[] | null; timeoutsOnly?: boolean }> = [];
      for (const run of runs.slice(0, 5)) {
        let res = run.id ? await call(cfg, token, "GET", `/check-runs/${run.id}/annotations?per_page=50`, undefined, { optionalProbe: true }).catch(() => null) : null;
        // BOS-1733: a fine-grained token has no Checks permission (BOS-1630), but a public repo's annotations need no token at
        // all, so a refused read is asked once more without it. A private repo answers that with 404, as before.
        if (run.id && !res?.rateLimited && (res?.status === 401 || res?.status === 403)) res = await anonymousGet(cfg, `/check-runs/${run.id}/annotations?per_page=50`).catch(() => null);
        if (!res?.ok || !Array.isArray(res.json)) {
          out.push({ run, lines: run.step ? [`failed at step "${run.step}"`] : [], billing: !!run.unstarted, paths: null });
          continue;
        }
        const rows = res.json;
        const failing = rows.filter((a) => a.annotation_level === "failure");
        // The files the failures point at (BOS-1733), without GitHub's own job-level line (".github", "Process completed").
        const fileOf = (a: Record<string, unknown>) => (typeof a.path === "string" && a.path && a.path !== ".github" ? a.path : "");
        const own = failing.filter((a) => !/^Process completed with exit code/i.test(String(a.message ?? "")));
        const onFiles = own.map(fileOf).filter(Boolean);
        // BOS-2082: the job's own summary note is left out of the naming when its file notes already name every entry in it.
        const paths = own.filter((a) => fileOf(a) || !summaryCovered(String(a.message ?? ""), onFiles)).map(fileOf);
        // Only GitHub's account-level note counts (no file, or ".github"): a test's annotation always names its file.
        const billing = failing.some((a) => (!a.path || a.path === ".github") && billingRefusal(`${String(a.title ?? "")} ${String(a.message ?? "")}`)) || (!failing.length && !!run.unstarted);
        const lines = failing
          .filter((a) => !/^Process completed with exit code/i.test(String(a.message ?? "")))
          .map((a) => {
            const where = typeof a.path === "string" && a.path && a.path !== ".github" ? `${a.path}${a.start_line ? `:${a.start_line}` : ""}: ` : "";
            const title = typeof a.title === "string" && a.title ? `${a.title}: ` : "";
            return `${where}${title}${String(a.message ?? "").split("\n")[0]}`.slice(0, 300);
          })
          .slice(0, per);
        // BOS-2082: every test failure ran out of time (judged on the message, not the test's title, which may say "timeout").
        const tests = failing.filter((a) => !/^Process completed with exit code/i.test(String(a.message ?? "")));
        const timeoutsOnly = tests.length > 0 && tests.every((a) => allTimeouts(String(a.message ?? "")));
        out.push({ run, lines, billing, paths, timeoutsOnly });
      }
      return out;
    },

    /**
     * BOS-1733: ask GitHub to run only the failed jobs of a workflow run again (needs Actions: Read and write). Not ok when it
     * refuses or off GitHub; the gate then sends the ticket back as before and says why. BOS-2082: `why` carries GitHub's own
     * answer (status and message), so a refusal says whether it was the token's permission or something else: on 21 Nov the
     * gate only said "can't", and nobody could tell which.
     */
    async rerunFailedJobs(cfg: GitHostConfig, token: string, runId: number, meta?: GithubWriteMeta): Promise<RerunAnswer> {
      if (cfg.kind !== "github") return { ok: false, why: "only GitHub can re-run failed jobs" };
      if (!runId) return { ok: false, why: "GitHub named no workflow run to re-run" };
      const res = await limitedWrite(cfg, "rerun", meta, () => call(cfg, token, "POST", `/actions/runs/${runId}/rerun-failed-jobs`, undefined, { kind: "rerun" })).catch((e: unknown) => ({ status: 0, ok: false, json: { message: String((e as Error)?.message ?? e) }, rateLimited: false, retryAt: undefined, notSent: e instanceof GithubWriteCancelled }));
      if (res.ok) return { ok: true };
      if ("notSent" in res && res.notSent) return RERUN_NOT_SENT;
      return {
        ok: false,
        status: res.status,
        said: saidOf(messageOf(res.json, res.status)),
        why: rerunRefusal(res.status, messageOf(res.json, res.status), res.rateLimited),
        ...(res.rateLimited ? { rateLimited: true as const, ...(res.retryAt ? { retryAt: res.retryAt } : {}) } : {}),
      };
    },

    /**
     * The checks on a commit: GitHub check runs, or Gitea's commit statuses. A GitHub token refused the Checks API (a
     * fine-grained token with Actions: Read-only only, BOS-1630) gets the commit's Actions runs instead, one row per workflow.
     */
    async checks(cfg: GitHostConfig, token: string, sha: string): Promise<CommitChecks> {
      const gh = cfg.kind === "github";
      const res = await call(cfg, token, "GET", gh ? `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100` : `/commits/${encodeURIComponent(sha)}/status`, undefined, gh ? { optionalProbe: true } : undefined);
      if (gh && !res.rateLimited && (res.status === 401 || res.status === 403)) {
        const a = await call(cfg, token, "GET", `/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`, undefined, { okStatuses: [404] });
        const runs = (a.json && !Array.isArray(a.json) ? a.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
        if (!a.ok || !Array.isArray(runs)) throw new GitHostError(a.status, `Couldn't read the Actions runs on ${sha.slice(0, 8)}: ${messageOf(a.json, a.status)}`, rlErr(a));
        const bad = runs.filter((r) => r.status === "completed" && FAILED_CONCLUSIONS.includes(String(r.conclusion)));
        const link = [...bad, ...runs].map((r) => r.html_url).find((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
        const pending = runs.some((r) => r.status !== "completed");
        return { state: bad.length ? "failed" : !runs.length ? "none" : pending ? "pending" : "passed", failing: bad.map((r) => String(r.name ?? "CI")), total: runs.length, ...(link ? { url: link } : {}) };
      }
      const body = res.json && !Array.isArray(res.json) ? res.json : null;
      const rows = ((gh ? body?.check_runs : body?.statuses) ?? null) as Array<Record<string, unknown>> | null;
      if (!res.ok || !Array.isArray(rows)) throw new GitHostError(res.status, `Couldn't read the checks on ${sha.slice(0, 8)}: ${messageOf(res.json, res.status)}`, rlErr(res));
      const failingRows = rows.filter((r) => (gh ? ["failure", "timed_out", "cancelled", "startup_failure"].includes(String(r.conclusion)) : ["failure", "error"].includes(String(r.status))));
      const failing = failingRows.map((r) => String(gh ? r.name : r.context));
      const waiting = rows.some((r) => (gh ? r.status !== "completed" : r.status === "pending"));
      const link = [...failingRows, ...rows].map((r) => (gh ? r.html_url : r.target_url)).find((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
      return { state: failing.length ? "failed" : !rows.length ? "none" : waiting ? "pending" : "passed", failing, total: rows.length, ...(link ? { url: link } : {}) };
    },

    /**
     * The most recent Actions runs on a branch (BOS-1072), newest first: pushes to main and the
     * nightly schedule alike. GitHub only: returns [] elsewhere, so a watcher can say plainly that
     * there is nothing to read.
     */
    async workflowRuns(cfg: GitHostConfig, token: string, branch: string, limit = 30, page = 1): Promise<WorkflowRun[]> {
      if (cfg.kind !== "github") return [];
      const res = await call(cfg, token, "GET", `/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${Math.max(1, Math.min(100, limit))}${page > 1 ? `&page=${page}` : ""}`);
      const body = res.json && !Array.isArray(res.json) ? res.json : null;
      const rows = body?.workflow_runs as Array<Record<string, unknown>> | undefined;
      if (!res.ok || !Array.isArray(rows)) throw new GitHostError(res.status, `Couldn't read the workflow runs on ${branch}: ${messageOf(res.json, res.status)}`, rlErr(res));
      return rows.map(toWorkflowRun);
    },

    /**
     * BOS-2664: each workflow's own newest runs on a branch, however long ago they ran. The branch-wide list holds
     * only the newest runs of every workflow together, so a rare workflow (a manual Release) falls out of it. One
     * request for the workflow list, then one per workflow (at most MAX_WORKFLOWS). Newest first within a workflow.
     */
    async quietWorkflowRuns(cfg: GitHostConfig, token: string, branch: string, perWorkflow = 5): Promise<WorkflowRun[]> {
      if (cfg.kind !== "github") return [];
      const list = await call(cfg, token, "GET", `/actions/workflows?per_page=100`);
      const workflows = (list.json && !Array.isArray(list.json) ? list.json.workflows : null) as Array<Record<string, unknown>> | null;
      if (!list.ok || !Array.isArray(workflows)) throw new GitHostError(list.status, `Couldn't read the workflows: ${messageOf(list.json, list.status)}`, rlErr(list));
      const out: WorkflowRun[] = [];
      for (const w of workflows.filter((x) => x.state === undefined || x.state === "active").slice(0, MAX_WORKFLOWS)) {
        const res = await call(cfg, token, "GET", `/actions/workflows/${Number(w.id)}/runs?branch=${encodeURIComponent(branch)}&per_page=${Math.max(1, Math.min(100, perWorkflow))}`);
        const rows = (res.json && !Array.isArray(res.json) ? res.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
        if (!res.ok || !Array.isArray(rows)) throw new GitHostError(res.status, `Couldn't read the runs of workflow ${String(w.name ?? w.id)}: ${messageOf(res.json, res.status)}`, rlErr(res));
        out.push(...rows.map(toWorkflowRun));
      }
      return out;
    },

    /**
     * BOS-4154: the commit comments of a repo with an id above `afterId`, oldest first, read from the newest end (GitHub lists
     * them oldest first, so the last page is found from the Link header; at most `maxPages` pages of 100 are read back). The
     * release and publish workflows leave their failure report as a comment (scripts/ci-failure-report.mjs), which outlives
     * a deleted run. GitHub only: [] elsewhere.
     */
    async recentCommitComments(cfg: GitHostConfig, token: string, afterId: number, maxPages = 3): Promise<CommitComment[]> {
      if (cfg.kind !== "github") return [];
      const base = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/comments?per_page=100`;
      const get = async (page: number) => {
        await waitRateLimit(cfg);
        const res = await http(`${base}&page=${page}`, { headers: authHeaders(cfg, token), signal: AbortSignal.timeout(TIMEOUT_MS) });
        const text = await res.text();
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        // optionalProbe: a token without "Contents: Read-only" is refused here every poll; that is not a refused-read alert (BOS-4372).
        const rl = await recordCall(cfg, token, "read", res, { message: messageOf(json, res.status), optionalProbe: true });
        if (!res.ok || !Array.isArray(json)) throw new GitHostError(res.status, `Couldn't read the commit comments: ${messageOf(json, res.status)}`, rlErr(rl));
        const last = /<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(res.headers.get("link") ?? "");
        return { rows: json as Array<Record<string, unknown>>, last: last ? Number(last[1]) : 1 };
      };
      const first = await get(1);
      // not state: locals of one call.
      let out: CommitComment[] = [];
      for (let page = first.last, n = 0; page >= 1 && n < maxPages; page--, n++) {
        const { rows } = page === 1 ? first : await get(page);
        out = [...rows.map(toCommitComment), ...out];
        if (rows.length && Number(rows[0]!.id) <= afterId) break;
      }
      return out.filter((c) => c.id > afterId);
    },

    /**
     * BOS-3211: the newest runs of one workflow, named by its file (e.g. release.yml, which GitHub accepts in place of the
     * workflow's id), on a branch, newest first. GitHub only: [] elsewhere.
     */
    async runsOfWorkflow(cfg: GitHostConfig, token: string, file: string, branch: string, limit = 10): Promise<WorkflowRun[]> {
      if (cfg.kind !== "github") return [];
      const res = await call(cfg, token, "GET", `/actions/workflows/${encodeURIComponent(file)}/runs?branch=${encodeURIComponent(branch)}&per_page=${Math.max(1, Math.min(100, limit))}`, undefined, { okStatuses: [404] });
      const rows = (res.json && !Array.isArray(res.json) ? res.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
      if (!res.ok || !Array.isArray(rows)) throw new GitHostError(res.status, `Couldn't read the runs of ${file}: ${messageOf(res.json, res.status)}`, rlErr(res));
      return rows.map(toWorkflowRun);
    },

    /** The jobs and their steps in one Actions run, so a failure can name the job and step. */
    async runJobs(cfg: GitHostConfig, token: string, runId: number): Promise<WorkflowJob[]> {
      if (cfg.kind !== "github") return [];
      const res = await call(cfg, token, "GET", `/actions/runs/${runId}/jobs?per_page=100`);
      const body = res.json && !Array.isArray(res.json) ? res.json : null;
      const rows = body?.jobs as Array<Record<string, unknown>> | undefined;
      if (!res.ok || !Array.isArray(rows)) throw new GitHostError(res.status, `Couldn't read the jobs of run ${runId}: ${messageOf(res.json, res.status)}`, rlErr(res));
      return rows.map((j) => ({
        id: Number(j.id),
        name: String(j.name ?? "job"),
        status: String(j.status ?? ""),
        conclusion: typeof j.conclusion === "string" ? j.conclusion : null,
        url: String(j.html_url ?? ""),
        runner: typeof j.runner_name === "string" && j.runner_name ? j.runner_name : null,
        steps: (Array.isArray(j.steps) ? (j.steps as Array<Record<string, unknown>>) : []).map((s) => ({
          number: Number(s.number ?? 0),
          name: String(s.name ?? "step"),
          status: String(s.status ?? ""),
          conclusion: typeof s.conclusion === "string" ? s.conclusion : null,
          seconds: stepSeconds(s.started_at, s.completed_at),
          startedAt: typeof s.started_at === "string" ? s.started_at : null,
          completedAt: typeof s.completed_at === "string" ? s.completed_at : null,
        })),
      }));
    },

    /**
     * BOS-2082: how long one job's step usually runs: its times in up to `want` recent green runs of the same workflow (the
     * merge gate's CI branches and main alike), newest first, skipping run `exceptRunId`. Reads at most BASELINE_READS runs'
     * jobs. GitHub only; [] elsewhere or when nothing can be read, which the slow-machine row reads as "no baseline".
     */
    async stepTimes(cfg: GitHostConfig, token: string, q: { workflowId: number; job: string; step: string; exceptRunId?: number; want: number }): Promise<number[]> {
      if (cfg.kind !== "github") return [];
      const res = await call(cfg, token, "GET", `/actions/workflows/${q.workflowId}/runs?status=success&per_page=20`);
      const rows = (res.json && !Array.isArray(res.json) ? res.json.workflow_runs : null) as Array<Record<string, unknown>> | null;
      if (!res.ok || !Array.isArray(rows)) return [];
      const out: number[] = [];
      for (const r of rows.filter((x) => Number(x.id) !== q.exceptRunId).slice(0, BASELINE_READS)) {
        if (out.length >= q.want) break;
        const jobs = await this.runJobs(cfg, token, Number(r.id)).catch(() => [] as WorkflowJob[]);
        const s = jobs.find((j) => j.name === q.job && j.conclusion === "success")?.steps.find((x) => x.name === q.step && x.conclusion === "success");
        if (typeof s?.seconds === "number") out.push(s.seconds);
      }
      return out;
    },

    /**
     * One job's log text (BOS-1072). GitHub answers with a zip of step logs; the chunks are joined
     * oldest first. A plain body is returned as it is, so a proxy or a test can answer either way.
     */
    async jobLog(cfg: GitHostConfig, token: string, jobId: number): Promise<string> {
      if (cfg.kind !== "github") return "";
      await waitRateLimit(cfg);
      const res = await http(`${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/jobs/${jobId}/logs`, {
        headers: authHeaders(cfg, token),
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
      });
      const rl = await recordCall(cfg, token, "read", res, { okStatuses: [404] });
      if (!res.ok) throw new GitHostError(res.status, `Couldn't read the log of job ${jobId}: HTTP ${res.status}`, rlErr(rl));
      // A log can be huge: refuse a big download outright and keep only the end of the text, where the error is.
      if (Number(res.headers.get("content-length") ?? 0) > MAX_LOG_DOWNLOAD) throw new GitHostError(413, `The log of job ${jobId} is too large to read`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_LOG_DOWNLOAD) throw new GitHostError(413, `The log of job ${jobId} is too large to read`);
      let text: string;
      if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
        // Skip any one step log that would unpack to more than the cap; the rest still say what failed.
        const files = unzipSync(bytes, { filter: (f) => f.originalSize <= MAX_LOG_CHARS });
        text = Object.keys(files)
          .sort()
          .map((name) => strFromU8(files[name]!))
          .join("\n");
      } else {
        text = new TextDecoder().decode(bytes);
      }
      return text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text;
    },

    /**
     * What a failed job's log says, as lines for a ticket message (BOS-1667): its error lines, then the end of the log,
     * secrets redacted. Never empty and never throws: when the log can't be had the one line says why.
     */
    async jobLogBlock(cfg: GitHostConfig, token: string, jobId: number): Promise<string[]> {
      return readFailureLog(cfg, jobId, () => this.jobLog(cfg, token, jobId)).then((r) => r.lines);
    },

    /**
     * The failure annotations on a commit's check runs (BOS-1072), grouped by the check's name (the
     * job's name in Actions). Used when the log is unreadable, so a ticket still carries error lines.
     */
    async commitAnnotations(cfg: GitHostConfig, token: string, sha: string): Promise<CommitAnnotations[]> {
      if (cfg.kind !== "github") return [];
      const res = await call(cfg, token, "GET", `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`, undefined, { optionalProbe: true });
      const body = res.json && !Array.isArray(res.json) ? res.json : null;
      const rows = body?.check_runs as Array<Record<string, unknown>> | undefined;
      if (!res.ok || !Array.isArray(rows)) return [];
      const out: CommitAnnotations[] = [];
      for (const row of rows) {
        if (!["failure", "timed_out", "cancelled", "startup_failure"].includes(String(row.conclusion))) continue;
        const id = Number(row.id);
        if (!id) continue;
        const a = await call(cfg, token, "GET", `/check-runs/${id}/annotations?per_page=100`, undefined, { optionalProbe: true });
        const list = Array.isArray(a.json) ? a.json : [];
        const lines = list.flatMap((n) => {
          if (!n || typeof n !== "object") return [];
          const x = n as Record<string, unknown>;
          const where = x.path ? `${String(x.path)}${x.start_line ? `:${String(x.start_line)}` : ""} ` : "";
          const title = x.title ? `${String(x.title)}: ` : "";
          const message = String(x.message ?? "").trim();
          const raw = typeof x.raw_details === "string" ? x.raw_details.trim().split(/\r?\n/).slice(0, 5) : [];
          return [`${where}${title}${message}`.trim(), ...raw].filter(Boolean);
        });
        if (lines.length) out.push({ name: String(row.name ?? "check"), lines });
      }
      return out;
    },

    /** The commit a branch points at: GitHub calls it commit.sha, Gitea commit.id. */
    async branchHead(cfg: GitHostConfig, token: string, branch: string, opts: { rememberMissing?: boolean } = {}): Promise<string> {
      // BOS-4372: a poll for display (the board, a ticket page, `tickets read`) asks about a branch Boss Man never pushed on
      // every pass. GitHub's answer ("no such branch", 404) is the same each time until someone pushes, so it is asked once
      // and the answer kept for MISSING_BRANCH_MS. Only a display poll passes rememberMissing: a merge decision always asks.
      // The company is in the key: a private repo answers 404 to a token without access, and one company's token must not speak for another's.
      const key = `${cfg.companyId ?? ""}|${cfg.apiBase}|${cfg.owner}/${cfg.repo}|${branch}`;
      if (opts.rememberMissing) {
        const until = missingBranches.get(key);
        if (until !== undefined && until > now().getTime()) throw new GitHostError(404, `Couldn't read branch ${branch}: Not Found (the host said so a moment ago, so it was not asked again yet)`);
        missingBranches.delete(key);
      }
      // A 404 is the host's answer to "is there such a branch", not a refusal of the token: it is not counted as refused.
      const res = await call(cfg, token, "GET", `/branches/${branch.split("/").map(encodeURIComponent).join("/")}`, undefined, { okStatuses: [404] });
      const c = res.json && !Array.isArray(res.json) ? (res.json.commit as Record<string, unknown> | undefined) : undefined;
      const sha = c?.sha ?? c?.id;
      if (!res.ok || typeof sha !== "string" || !sha) {
        if (opts.rememberMissing && res.status === 404) {
          missingBranches.set(key, now().getTime() + (branch.startsWith(CI_BRANCH_PREFIX) ? MISSING_CI_BRANCH_MS : MISSING_BRANCH_MS));
          // Bounded: past MISSING_BRANCHES_MAX the oldest answer goes (a Map keeps insertion order).
          if (missingBranches.size > MISSING_BRANCHES_MAX) missingBranches.delete(missingBranches.keys().next().value as string);
        }
        throw new GitHostError(res.status, `Couldn't read branch ${branch}: ${messageOf(res.json, res.status)}`, rlErr(res));
      }
      // The branch exists now (it was pushed since a 404 was kept): any call, display or merge, clears the kept answer.
      missingBranches.delete(key);
      return sha;
    },

    /**
     * A pull request with its commits, oldest first (BOS-130). With a headSha, the commits are
     * read only up to that one, so a branch pushed to since still answers for the reviewed work.
     */
    async getWithCommits(cfg: GitHostConfig, token: string, number: number, headSha: string | null): Promise<PullRequestCommits> {
      const pull = await this.get(cfg, token, number);
      // The host pages at 100: read up to ten pages, stopping as soon as the reviewed head is in.
      const commits: string[] = [];
      for (let page = 0; page < 10; page++) {
        const res = await call(cfg, token, "GET", `/pulls/${number}/commits?per_page=100&page=${page + 1}`);
        if (!res.ok || !Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't read the commits of pull request ${number}: ${messageOf(res.json, res.status)}`, rlErr(res));
        for (const c of res.json) {
          const sha = typeof c.sha === "string" ? c.sha.slice(0, 40) : null;
          if (sha) commits.push(sha);
          if (headSha && c.sha === headSha) return { pull, commits };
        }
        if (res.json.length < 100) break;
      }
      return { pull, commits };
    },

    /** The commits one commit adds over another (oldest first), from the host's compare (BOS-130). */
    async compare(cfg: GitHostConfig, token: string, from: string, to: string): Promise<string[]> {
      const res = await call(cfg, token, "GET", `/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}?per_page=250`);
      if (!res.ok || !res.json || Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't compare ${from.slice(0, 8)} with ${to.slice(0, 8)}: ${messageOf(res.json, res.status)}`, rlErr(res));
      // GitHub's compare: commits[].sha. Gitea's own compare endpoint isn't in its REST API, so
      // this only answers for GitHub; elsewhere it fails and the check is left to the runner.
      const rows = Array.isArray(res.json.commits) ? (res.json.commits as Array<Record<string, unknown>>) : [];
      return rows.map((c) => (typeof c.sha === "string" ? c.sha.slice(0, 40) : "")).filter(Boolean);
    },

    /**
     * GitHub's compare with what the main-CI watcher needs to rank suspects (BOS-1688): every commit
     * from..to with its parents and first message line, and the files the whole range changed. Needs
     * the token's Contents read; with Actions read only it throws and the caller says so.
     */
    async compareDetail(cfg: GitHostConfig, token: string, from: string, to: string): Promise<CompareDetail> {
      const res = await call(cfg, token, "GET", `/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}?per_page=250`);
      if (!res.ok || !res.json || Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't compare ${from.slice(0, 8)} with ${to.slice(0, 8)}: ${messageOf(res.json, res.status)}`, rlErr(res));
      const rows = Array.isArray(res.json.commits) ? (res.json.commits as Array<Record<string, unknown>>) : [];
      const files = Array.isArray(res.json.files) ? (res.json.files as Array<Record<string, unknown>>) : [];
      const status = typeof res.json.status === "string" && res.json.status ? res.json.status : undefined;
      return {
        commits: rows
          .filter((c) => typeof c.sha === "string" && c.sha)
          .map((c) => {
            const commit = (c.commit ?? {}) as Record<string, unknown>;
            const parents = Array.isArray(c.parents) ? (c.parents as Array<Record<string, unknown>>) : [];
            return {
              sha: String(c.sha),
              message: typeof commit.message === "string" ? commit.message.split("\n")[0]! : "",
              parents: parents.map((p) => String(p.sha ?? "")).filter(Boolean),
            };
          }),
        files: files.flatMap((f) => [f.filename, f.previous_filename]).filter((n): n is string => typeof n === "string" && !!n),
        ...(status ? { status } : {}),
      };
    },

    /**
     * Every file path in the tree at `sha` (R40, BOS-1685): the main-CI watcher resolves a package-relative file a
     * failure names (`test/a.test.ts`) to its repo path. Throws when it can't be read or GitHub cut the list short,
     * so the caller treats the red's scope as unknown rather than guessing from part of the tree.
     */
    async treePaths(cfg: GitHostConfig, token: string, sha: string): Promise<string[]> {
      const res = await call(cfg, token, "GET", `/git/trees/${encodeURIComponent(sha)}?recursive=1`);
      if (!res.ok || !res.json || Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't read the tree at ${sha.slice(0, 8)}: ${messageOf(res.json, res.status)}`, rlErr(res));
      if (res.json.truncated === true) throw new GitHostError(res.status, `GitHub cut the tree at ${sha.slice(0, 8)} short`);
      const rows = Array.isArray(res.json.tree) ? (res.json.tree as Array<Record<string, unknown>>) : [];
      return rows.filter((r) => r.type === "blob" && typeof r.path === "string").map((r) => String(r.path));
    },

    /** BOS-2438: the text of one file at a ref (a branch or sha), or null when it can't be read (missing, too big, refused). */
    async fileText(cfg: GitHostConfig, token: string, path: string, ref: string): Promise<string | null> {
      if (cfg.kind !== "github") return null;
      const res = await call(cfg, token, "GET", `/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, undefined, { okStatuses: [404] }).catch(() => null);
      if (!res?.ok || !res.json || Array.isArray(res.json) || res.json.encoding !== "base64" || typeof res.json.content !== "string") return null;
      return Buffer.from(res.json.content, "base64").toString("utf8");
    },

    /**
     * BOS-4228: the newest published releases of a GitHub repo, with their files. The list is public, so no token is
     * needed; one is used when given (a higher limit) and a refusal (401/403) is retried without it. Drafts are left out.
     * Throws GitHostError when the list can't be read; a host that is not GitHub has none.
     */
    async releases(cfg: GitHostConfig, token: string | null, limit = 20): Promise<PublishedRelease[]> {
      if (cfg.kind !== "github") return [];
      const path = `/releases?per_page=${Math.min(Math.max(limit, 1), 100)}`;
      let res = await call(cfg, token, "GET", path);
      if (token !== null && (res.status === 401 || res.status === 403)) res = await anonymousGet(cfg, path);
      if (!res.ok || !Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't read the releases: ${messageOf(res.json, res.status)}`, rlErr(res));
      return res.json.flatMap((r) => {
        const tag = typeof r.tag_name === "string" ? r.tag_name : "";
        if (!tag || r.draft === true) return [];
        const assets = Array.isArray(r.assets)
          ? (r.assets as Array<{ name?: unknown; updated_at?: unknown }>).flatMap((a) => (typeof a?.name === "string" ? [{ name: a.name, updatedAt: typeof a.updated_at === "string" ? a.updated_at : null }] : []))
          : [];
        return [{
          tag,
          name: typeof r.name === "string" ? r.name : "",
          url: typeof r.html_url === "string" ? r.html_url : "",
          commit: typeof r.target_commitish === "string" ? r.target_commitish : "",
          publishedAt: typeof r.published_at === "string" ? r.published_at : null,
          prerelease: r.prerelease === true,
          assets,
        }];
      });
    },

    async get(cfg: GitHostConfig, token: string, number: number): Promise<PullRequest> {
      const res = await call(cfg, token, "GET", `/pulls/${number}`);
      if (!res.ok || !res.json || Array.isArray(res.json)) throw new GitHostError(res.status, `Couldn't read pull request ${number}: ${messageOf(res.json, res.status)}`, rlErr(res));
      return toPull(res.json);
    },
  };
}
