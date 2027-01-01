// Git workspaces (R38): one copy per ticket, on its own branch, from a pinned base.
//
// Layout under the workspaces volume:
//   repos/<projectId>.git     a bare clone per project, shared by its tickets
//   tickets/<ticketId>        the ticket's copy, on branch bossman/<ticket>
//   reviews/<ticketId>        a reviewer's own detached copy of that work
//   patches/<ticketId>.patch  uncommitted work saved when a copy is released
//   scratch/<ticketId>        a ticket's kept proofs and check logs (BOSSMAN_SCRATCH), unlike /tmp
//
// A copy is the ticket's own clone that borrows the shared repo's objects read-only (a .git
// folder, BOS-323). A clone keeps its branches, config and hooks to itself, so one ticket can't
// plant code the runner later runs for another, or delete another ticket's branch. Its branch is
// fetched back into the shared repo (syncBranch), where merges, pushes and other tickets read it.
// The older kind, a git worktree of the shared repo (a .git file), is gone (BOS-344): every runner
// was checked to hold none before its code was removed. A folder whose .git is a file is refused
// with a message naming it, never converted or deleted here. The short-lived checkouts of a
// commit (a check job, the merge gate's check, the secrets scan before a push) are detached
// clones too. An image older than BOS-323 deletes clones (and their uncommitted work) at
// housekeeping, so never roll a runner back past it.
//
// Lessons from cline/kanban: creation is serialised per repo, an existing copy is never
// recreated because the base moved, uncommitted work survives clean-up as a patch, and only
// the clone itself is provisioned, so ignored local files like .env never leak in.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { createStepWatch, stepLimitMs } from "./check-clock.js";
import { composeReviewDiff, createStageTracker, CHECK_BUNDLE_MAX_HAVES, CHECK_TOOLS, ciBranchFor, DEPLOY_REF, type CheckBundleInfo, prepareFullLog, FULL_LOG_MAX, FULL_LOG_HEAD, deployTagNameProblem, detectChecks, type ResolveResult, type TagResult, type CarriedResult, type DetectResult, type DiskReport, type MergeResult, type MergeLineConflict, type MergeLineConflictsResult, type MergeCarried, type MainLogResult, type MigrationsResult, type AdoptMergeResult, type PushResult, type Uncommitted, type VerifyResult, type WorkspaceBranchState, type WorkspaceDiff, CHECK_QUEUED_MARKER, CHECK_STARTED_MARKER, RELEASED_SCRATCH_KEEP_MS, SCRATCH_KEEP_MS, VERIFY_QUEUE_MAX_MS, VERIFY_TIMEOUT_MS } from "@boss-man/shared";
import { addGitConfig, checkQueueEnv, checkQueueGrant, fencedCommand, fenceProfile, repoGrant, shortTmpName, webkitMediaGrant, type FenceLevel } from "./fence.js";
import { runFencedCleanup, type MendCopyResult } from "./fenced-cleanup.js";
import type { SecretScanResult, TrialMergeAhead, TrialMergeItem, TrialMergeResult } from "@boss-man/shared";
import { realClashFiles, TRIAL_MERGE_BUDGET_MS, TRIAL_MERGE_FETCH_FRESH_MS, TRIAL_MERGE_FILES_MAX, TRIAL_MERGE_PATH_MAX, type WorkspaceLanded } from "@boss-man/shared";
import { damagedCopy, GitConfigGuard, PlainGitError } from "./git-config-guard.js";
import { clearUnsafeGitConfig, copyNeedsNoMend, isConfigPath, openCopy, openFolder, removeEntrySafe, type ConfigResetResult, type ReviewedEntry, type ReviewedFiles } from "./protected-files.js";
import { asLeft, onDisk, readSetAside, same, writeSetAside, type SetAside } from "./set-aside.js";
import { withoutCoreDumps } from "./no-core.js";
import { CpuLanes, withCpuLane } from "./cpu-lanes.js";
import { checkMigrations, journalAt, journalProblems, rebaseMigrations } from "./migrations.js";
import { carryVerdict, nameList } from "./merge-carry.js";
import { removeFolder } from "./remove-folder.js";
import { trackCheckGroup, untrackCheckGroup } from "./cpu-sampler.js";
import { checkSignoffCovers, type SignoffCover } from "./signoff-covers.js";
import { storeEnv } from "./store.js";

const run = promisify(execFile);

/** BOS-4472: the file the runner leaves in a kept scratch that belongs to a run with no checkout (see openNoCheckoutScratch). */
export const NO_CHECKOUT_SCRATCH_MARK = ".no-checkout";

/** BOS-4619: what a copy whose index sits at an older commit is: holding a staged undo, fallen behind (BOS-1231), or unclear. */
type BehindKind = "undo" | "stale" | "ambiguous";

const VERIFY_KILL_GRACE_MS = 2000;
/** A review copy's install (BOS-693): seconds from a warm store; a cold one on a slow link can take a few minutes. */
export const REVIEW_INSTALL_TIMEOUT_MS = 5 * 60_000;
/**
 * The run-start refresh's upstream fetch (BOS-853) holds the project's repo lock, so every other run start and merge
 * for the project waits behind it. A hung connection (a stalled TCP link, dropped packets, a slow host) is cut off
 * here, git's helpers and all, and the run starts with the copy it has.
 */
export const RUN_START_FETCH_TIMEOUT_MS = 60_000;
/**
 * Every other fetch from upstream (BOS-893): making a ticket's copy, a reviewer's copy, a review's base and the merge
 * gate's migration check. A stalled connection would otherwise leave that step hanging until the run is killed, with
 * nothing saying it was git. The fetch runs in its own process group, so its transport helper goes with it too.
 */
export const FETCH_TIMEOUT_MS = 60_000;
/** A trial merge's fetch (BOS-4470): short, because the server's sweep step waits for the answer and can do without a newer main. */
export const TRIAL_FETCH_TIMEOUT_MS = 10_000;
/** BOS-5053: a landed-check fetch is short too, so it fits inside the sweep step's 20 s limit if the remote stalls. */
export const LANDED_FETCH_TIMEOUT_MS = 5_000;
/** BOS-5053: reuse a repo fetch this recent across the several tickets one sweep pass checks. */
export const LANDED_FETCH_FRESH_MS = 10_000;

/** Runs a command in its own process group, killed whole at the timeout; output kept to the last 4 KB. Never rejects on exit. */
function runGroup(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const onData = (d: Buffer) => {
      output = (output + String(d)).slice(-4096);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // group already gone
      }
    };
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      hard = setTimeout(() => kill("SIGKILL"), VERIFY_KILL_GRACE_MS);
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(hard);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hard);
      resolve({ code, timedOut, output: output.trim() });
    });
  });
}

/** A split merge's step (BOS-316; `base` / `expectBase` are the merge train's, BOS-1366), and the git host's CI publish around it (BOS-1070). */
export type MergeStep = { phase: "prepare"; base?: string; /** BOS-1820: the merge prepared earlier; answer whether its pass would carry. */ carryFrom?: { commit: string; tree: string } } |{ phase: "finish"; commit: string; tree: string; expectBase?: string; carry?: boolean };
export type MergePhase = MergeStep | { phase: "publish"; commit: string; /** BOS-2300: push the workflows of main (the commit's first parent), not the branch's. */ mainWorkflows?: boolean } | { phase: "unpublish" };
export type WorkspaceSpec = { projectId: string; ticketId: string; repoUrl: string; baseRef: string; review?: boolean };
export type WorkspaceInfo = { path: string; branch: string; baseCommit: string; created: boolean; restoredPatch: boolean };

/**
 * Git credentials from the run's granted secrets, passed through the environment only.
 * Nothing is written to a URL or to git config on disk. GIT_TOKEN is sent as HTTP Basic
 * auth (GitHub, GitLab and Gitea accept a token this way); GIT_USERNAME defaults to
 * x-access-token. For the daemon's own git only: an agent's session never gets it (BOS-322).
 */
export function gitAuthEnv(secrets: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  if (secrets.GIT_TOKEN) {
    const basic = Buffer.from(`${secrets.GIT_USERNAME ?? "x-access-token"}:${secrets.GIT_TOKEN}`).toString("base64");
    Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` });
  }
  return env;
}

/**
 * BOS-2125: the login for the gate's bossman-ci/* pushes. GitHub emails a failed Actions run to whoever pushed, so with
 * only GIT_TOKEN every gate failure emails the token's owner. An optional GIT_CI_TOKEN (a second account's token, with
 * GIT_CI_USERNAME if the host needs one) is used for those two pushes alone; without it GIT_TOKEN is used as before.
 */
export function ciPushSecrets(secrets: Record<string, string | undefined>): Record<string, string | undefined> {
  if (!secrets.GIT_CI_TOKEN) return secrets;
  return { ...secrets, GIT_TOKEN: secrets.GIT_CI_TOKEN, GIT_USERNAME: secrets.GIT_CI_USERNAME };
}

export const branchFor = (ticketId: string) => `bossman/${ticketId}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where a session's push to the upstream address is sent instead (BOS-853): a path that is no repo, so the push fails
 * at once, with no network call and no login asked for. Boss Man merges a ticket's branch; copies never push.
 */
export const NO_PUSH_URL = "/bossman/copies-never-push--Boss-Man-merges-the-branch";

/** Whether an address carries a user or password (https://user:token@host/...), which must never reach a session. */
export function hasCredential(url: string): boolean {
  try {
    const u = new URL(url);
    return !!(u.username || u.password) && u.protocol !== "ssh:";
  } catch {
    return false;
  }
}

const gitFailureText = (err: unknown) => `${(err as { stderr?: string })?.stderr ?? ""}\n${(err as Error)?.message ?? ""}`;
const firstLine = (err: unknown) => String((err as { stderr?: string })?.stderr || (err as Error)?.message || err).trim().split("\n")[0]!.slice(0, 300);
const lastLine = (s: string) => (s.split("\n").filter(Boolean).pop() ?? "").slice(0, 300);

// Check bundles (BOS-1436).
const UUID_RE = UUID;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Job refs a check worker keeps per project as its bundle base; older ones go so the repo doesn't grow forever. */
const CHECK_BUNDLE_KEEP_JOBS = 10;
export type CheckBundleMade = CheckBundleInfo;
/** Size and sha256 of a file, read as a stream (a full bundle is a few hundred MB). */
async function fileDigest(file: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** A ticket's copy that is its own clone (a .git folder). */
export const isClone = (dir: string) => statSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory() ?? false;

/** An old-style copy: a git worktree of the shared repo, whose .git is a file (BOS-344: nothing here works on one any more). */
const isOldStyleCopy = (dir: string) => lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isFile() ?? false;
const oldStyleCopyMessage = (dir: string) =>
  `This ticket's working copy is from an older version of Boss Man, so the runner no longer works in it. Its work is safe; remove the ticket's folder from the runner's workspaces and the next run makes a new one. Details: ${dir} is an old-style worktree copy.`;

/** The project a clone belongs to, if its link to the shared repo still holds: its borrowed objects. */
function copyProject(dir: string): string | null {
  if (!isClone(dir)) return null;
  let target: string | undefined;
  try {
    target = readFileSync(path.join(dir, ".git", "objects", "info", "alternates"), "utf8").split("\n")[0]?.trim();
  } catch {
    return null;
  }
  if (!target || !existsSync(target)) return null;
  return target.match(/repos\/([^/]+)\.git\/objects$/)?.[1] ?? null;
}

/**
 * Bytes on disk under a path, without following symlinks, and without counting a hard-linked file more than once
 * (BOS-3938, BOS-4189). pnpm hard-links every installed package file from the shared store into each checkout, so
 * one file used by 170 checkouts is 170 names for one block run. Adding up every name reported ~1 GB per ticket
 * and 152 GB in all. The ids are bigint, so a large inode number is never rounded into another file's.
 *
 * Each file counts once however many of its names are under `target`, like `du`. Pass a `Set<string>` (or `{ seen }`)
 * to share one count across several calls: a shared file is counted in the first call that meets it and not again in
 * the others, so the calls add up to the real use. housekeeping() walks the pnpm stores first with one shared set, so
 * a ticket's figure then leaves out the package files the store holds (what freeing the copy would give back).
 */
export async function diskUsage(target: string, seenOrOpts?: Set<string> | { seen?: Set<string> }): Promise<number> {
  const opts = seenOrOpts instanceof Set ? { seen: seenOrOpts } : (seenOrOpts ?? {});
  let total = 0;
  const seen = opts.seen ?? new Set<string>();
  const walk = async (p: string): Promise<void> => {
    const st = await lstat(p, { bigint: true }).catch(() => null);
    if (!st) return;
    // Allocated blocks where the platform reports them, so sparse files aren't overcounted.
    const bytes = typeof st.blocks === "bigint" ? Number(st.blocks) * 512 : Number(st.size);
    if (st.isDirectory()) {
      total += bytes;
      const entries = await readdir(p).catch(() => [] as string[]);
      for (const n of entries) await walk(path.join(p, n));
      return;
    }
    if (st.nlink > 1n && st.ino > 0n) {
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    total += bytes;
  };
  await walk(target);
  return total;
}

/** A size in plain words for the agent and the log, e.g. "23.0 GiB", "640 MiB". */
export function formatDiskSize(bytes: number): string {
  const units: Array<[string, number]> = [["GiB", 1024 ** 3], ["MiB", 1024 ** 2], ["KiB", 1024]];
  for (const [unit, size] of units) if (bytes >= size) return `${(bytes / size).toFixed(unit === "GiB" ? 1 : 0)} ${unit}`;
  return `${Math.round(bytes)} B`;
}

// BOS-4051: every removal of a kept scratch says which folder, how big it was and why, so the runner's log shows it.
// Measuring awaits and a run may start meanwhile, so the reason is read again and the removal follows with no await between:
// `clear` (Workspaces.clear, BOS-4641) moves the folder out of its place, or deletes it on a host that can't fence, before it first awaits.
async function removeStaleScratch(ticketId: string, dir: string, staleReason: () => string | null, clear: (dir: string) => Promise<boolean>): Promise<"kept" | "removed" | "failed"> {
  if (!staleReason()) return "kept";
  const size = formatDiskSize(await diskUsage(dir));
  const why = staleReason();
  if (!why) return "kept";
  if (!(await clear(dir))) return "failed"; // clear has logged it, and the hourly clean-up tries again
  console.log(`[runner] removed kept scratch of ticket ${ticketId} (${size}): ${why}`);
  return "removed";
}

/** BOS-1413: a merge pinned to the reviewed head refuses any other branch commit. No pin (an older server) keeps the old behaviour. */
function pinMoved(branchSha: string, pin: string | undefined): { status: "branch_moved"; head: string; pinned: string } | null {
  return pin && branchSha !== pin ? { status: "branch_moved", head: branchSha, pinned: pin } : null;
}

/**
 * BOS-2089: the repo lock is a lease. Its holder touches a `lease` file inside the lock folder every
 * REPO_LOCK_BEAT_MS; a lock whose lease went untouched for REPO_LOCK_STALE_MS was left by a process that died
 * holding it (a runner or check worker restarted mid-operation) and is taken over. Before this, a dead holder's
 * lock blocked every repo operation for 10 minutes, longer than the merge's restart retries (20 Nov, 14:05-14:15).
 * A lock with no lease file is an older holder's: it keeps the old 10-minute rule, so a live one is never taken.
 */
export let REPO_LOCK_BEAT_MS = 5_000;
export let REPO_LOCK_STALE_MS = 45_000;
export const REPO_LOCK_LEGACY_STALE_MS = 10 * 60_000;
/** How long one operation waits for the lock before giving up with RepoLockTimeout. */
export let REPO_LOCK_WAIT_MS = 60_000;
/** Tests only: shorter beat, lease and wait. */
export const setRepoLockTiming = (t: { beatMs?: number; staleMs?: number; waitMs?: number }) => {
  if (t.beatMs !== undefined) REPO_LOCK_BEAT_MS = t.beatMs;
  if (t.staleMs !== undefined) REPO_LOCK_STALE_MS = t.staleMs;
  if (t.waitMs !== undefined) REPO_LOCK_WAIT_MS = t.waitMs;
};

/** How long ago the lock at lockDir was last known alive, and which rule judges it. Null when there is no lock. */
export function repoLockAge(lockDir: string, now = Date.now()): { ms: number; staleAfterMs: number } | null {
  const lease = statSync(path.join(lockDir, "lease"), { throwIfNoEntry: false });
  if (lease) return { ms: now - lease.mtimeMs, staleAfterMs: REPO_LOCK_STALE_MS };
  const dir = statSync(lockDir, { throwIfNoEntry: false });
  return dir ? { ms: now - dir.mtimeMs, staleAfterMs: REPO_LOCK_LEGACY_STALE_MS } : null;
}

/** The repo's lock stayed taken for the whole wait: nothing is wrong with the repo, so the caller can try again. */
export class RepoLockTimeout extends Error {
  constructor(projectId: string) {
    super(`Timed out waiting for the lock on ${projectId}.`);
    this.name = "RepoLockTimeout";
  }
}

/**
 * Settings for every git call the runner makes itself. A repo's own config can name programs (a hook
 * folder, a filesystem monitor, a credential helper, a signing program), so a shared repo could
 * otherwise run code inside the daemon. GIT_CONFIG_* sits above the repo's config file, so it wins.
 * The main defence is GitConfigGuard (BOS-332), which keeps the repo config to an allowlist; these
 * single-name overrides are the second layer, for the moment between its check and the git run.
 * No global config (an agent without the fence can write the daemon's ~/.gitconfig), no system one,
 * and no password prompt program (an empty GIT_ASKPASS beats core.askPass and SSH_ASKPASS).
 */
export const SAFE_GIT_ENV = {
  GIT_CONFIG_COUNT: "4",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
  // An empty value clears the list of helpers read so far, and the repo config is read before this.
  GIT_CONFIG_KEY_2: "credential.helper",
  GIT_CONFIG_VALUE_2: "",
  GIT_CONFIG_KEY_3: "commit.gpgSign",
  GIT_CONFIG_VALUE_3: "false",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh",
} as const;

/**
 * SAFE_GIT_ENV plus the caller's own env. GIT_CONFIG_* entries are numbered, so a caller's entries
 * (the auth header from gitAuthEnv) are renumbered after ours instead of overwriting them.
 */
export function safeGitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const own = Number(SAFE_GIT_ENV.GIT_CONFIG_COUNT);
  const n = Number(extra.GIT_CONFIG_COUNT) || 0;
  const env: Record<string, string> = { ...extra, ...SAFE_GIT_ENV };
  for (let i = 0; i < n; i++) {
    env[`GIT_CONFIG_KEY_${own + i}`] = extra[`GIT_CONFIG_KEY_${i}`] ?? "";
    env[`GIT_CONFIG_VALUE_${own + i}`] = extra[`GIT_CONFIG_VALUE_${i}`] ?? "";
  }
  env.GIT_CONFIG_COUNT = String(own + n);
  return env;
}

/**
 * The git author and committer for a name. An agent's session gets this in its environment (BOS-255):
 * environment variables beat any config file an agent's `git config user.name` could write to.
 */
export function gitAuthorEnv(by?: string) {
  const name = by?.trim().slice(0, 200) || "Boss Man";
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: "bossman@localhost", GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: "bossman@localhost" };
}

/** How one check is run: its output and stop hooks, and the environment and fence it runs in (no `wrap` where the runner can't fence). */
type CheckJobRun = { onOutput?: (tail: string) => void; onStart?: (kill: () => void) => void; fence: { env: Record<string, string>; wrap?: (bin: string, args: string[]) => { bin: string; args: string[] } } };

export class Workspaces {
  /** What new instances start with for fenceCloneGit; the test suites that run every operation fenced turn it on. */
  static fenceCloneGitByDefault = false;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    readonly root: string,
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
    /** check-all.sh's shared queue folder (checkQueueEnv), so the merge check takes turns with agents' checks. */
    private readonly coordDir?: string,
    /** The gate's own pnpm store (BOS-568), outside the fence's grant. No check installs from it since BOS-4700; only its disk use is counted. */
    private readonly pnpmStore?: string,
    /** Fence for every check: server-queued jobs (BOS-316, security F1), which run a commit nobody has reviewed yet, and pull-request landings (BOS-4700). */
    private readonly jobFence?: { level: FenceLevel; pnpmStore?: string },
  ) {}

  repoDir = (projectId: string) => path.join(this.root, "repos", `${projectId}.git`);
  ticketDir = (ticketId: string) => path.join(this.root, "tickets", ticketId);
  /** A ticket's kept scratch (BOSSMAN_SCRATCH): proofs and check logs that outlive the runner and /tmp. */
  scratchDir = (ticketId: string) => path.join(this.root, "scratch", ticketId);
  /**
   * BOS-4472: makes the kept scratch of a run that has no checkout (a ticket in a project with no repo, or a run with
   * no ticket, named by its agent's id) and marks it. A repo ticket's scratch goes a few hours after its checkout is
   * released; this one has no checkout to release, so the mark keeps it until the server releases its finished ticket,
   * or else to the week after its last write, which this also resets: a run starting in it keeps it alive. Returns the folder.
   */
  openNoCheckoutScratch(id: string): string {
    if (!UUID.test(id)) throw new Error("the scratch name isn't an id");
    const dir = this.scratchDir(id);
    mkdirSync(dir, { recursive: true });
    const mark = path.join(dir, NO_CHECKOUT_SCRATCH_MARK);
    if (!existsSync(mark)) writeFileSync(mark, "");
    const now = new Date();
    utimesSync(dir, now, now);
    return dir;
  }
  reviewDir = (ticketId: string) => path.join(this.root, "reviews", ticketId);
  patchFile = (ticketId: string) => path.join(this.root, "patches", `${ticketId}.patch`);

  /**
   * Who its commits say made them. The agent's current display name (sent with each run,
   * BOS-265), so a rename shows at once; Boss Man's own commits (checkpoints, a review copy, a
   * merge) are always Boss Man, since they aren't the agent's work.
   */
  private authorEnv(by?: string) {
    return gitAuthorEnv(by);
  }

  /** Keeps each config file the runner's git reads to the allowlist before the call (BOS-332). */
  private guardInstance?: GitConfigGuard;
  private get configGuard() {
    return (this.guardInstance ??= new GitConfigGuard(this.baseEnv));
  }

  /**
   * Whether the runner's own git in a ticket's clone runs inside the fence (BOS-323), set from the
   * runner's fence self-test at start-up. A clone's config, hooks and attributes are the agent's to
   * write, and a filter or fsmonitor named there runs whatever -c says, so the daemon's git there is
   * fenced to that clone. It doesn't follow the company's fence setting: a planted config is just as
   * dangerous when the agent itself ran unfenced. Off (no Landlock), it's SAFE_GIT_ENV only, as before.
   */
  fenceCloneGit = Workspaces.fenceCloneGitByDefault;
  /** BOS-3867: set on a check worker; each queued check job then runs in its own lane of CPUs (cpu-lanes.ts). */
  cpuLanes: CpuLanes | null = null;

  /** How long the run-start refresh's upstream fetch may take (BOS-853); see RUN_START_FETCH_TIMEOUT_MS. */
  runStartFetchTimeoutMs = RUN_START_FETCH_TIMEOUT_MS;

  /** How long every other upstream fetch may take (BOS-893); see FETCH_TIMEOUT_MS. */
  fetchTimeoutMs = FETCH_TIMEOUT_MS;

  /** How long one workspace.trialMerge call may keep starting items under the repo lock (BOS-4470); tests shorten it. */
  trialBudgetMs = TRIAL_MERGE_BUDGET_MS;

  /** When each shared repo last fetched, or a trial merge last tried to, by repo folder (BOS-4470): a trial merge skips a fresh one. In memory: a restart costs one more fetch. */
  private lastFetchAt = new Map<string, number>();
  /** When each shared repo last fetched successfully (BOS-5053): a landed check reuses any recent fetch, including a merge's or a run start's. */
  private lastFetchOkAt = new Map<string, number>();
  /** A landed check's recent failed fetch, cached briefly so a stalled remote isn't retried under the repo lock for every ticket (BOS-5053). */
  private landedFetchFailed = new Map<string, { at: number; reason: string }>();

  /** BOS-4840: last repo address confirmed in both .url and the bare repo's config, keyed by repo folder. */
  private syncedOriginUrl = new Map<string, { url: string; hash: string | null }>();

  /**
   * BOS-4885: takes the owner's saved ChatGPT login off this runner's disk (chatgpt-signin.ts). Called before a check or an
   * install runs the project's code outside the fence, where that code could read it; when it throws, the code doesn't run.
   */
  removeSavedLogin: (() => Promise<void>) | null = null;
  private outside = 0;
  /** Project code is running outside the fence right now. */
  unfencedWorkLive(): boolean {
    return this.outside > 0;
  }
  private async outsideFence<T>(work: () => Promise<T>): Promise<T> {
    this.outside++;
    try {
      await this.removeSavedLogin?.();
      return await work();
    } finally {
      this.outside--;
    }
  }

  /**
   * opts.repo is the shared repo a clone at opts.cwd borrows from: the one folder outside the clone
   * its fenced git may read. It's the caller's, never read from the clone, whose alternates file the
   * agent can rewrite to point at another project.
   */
  /**
   * The runner's own git (BOS-332: never discovered from a folder, always told where the repo is, and
   * the config it reads is kept to the allowlist first). Three kinds of call:
   * - `cwd` alone: a bare repo of ours (repos/<id>.git), named with GIT_DIR.
   * - `cwd` + `repo`: inside one of repo's copies, always a clone (a real .git folder): GIT_DIR and GIT_COMMON_DIR are
   *   both set to that folder, so a planted .git/commondir can't send git elsewhere, and its own config is checked.
   *   A folder whose .git is a file (an old worktree copy) or is missing is refused (BOS-344).
   * - neither: only `init`/`clone`, which make a repo; run from the repos folder, which is no repo at all.
   */
  private async git(args: string[], opts: { cwd?: string; env?: Record<string, string>; repo?: string; reads?: string[]; timeoutMs?: number; fence?: boolean } = {}) {
    const repo = opts.repo ?? opts.cwd;
    // A runner fault, not a damaged copy: no agent input reaches here, so nothing tells the owner to delete a folder.
    if (repo && !this.isRepoDir(repo)) throw new Error(`the runner's git only runs in one of its own repos, not ${repo}.`);
    const useFence = Boolean(opts.fence || this.fenceCloneGit);
    let place: Record<string, string>;
    if (opts.cwd && opts.repo) {
      const kind = lstatSync(path.join(opts.cwd, ".git"), { throwIfNoEntry: false });
      if (!kind?.isDirectory()) throw kind?.isFile() ? new PlainGitError(oldStyleCopyMessage(opts.cwd)) : damagedCopy(`${opts.cwd} has no .git folder, so it isn't a clone the runner can confirm.`);
      const gitDir = path.join(path.resolve(opts.cwd), ".git");
      // Git 2.39's ref store reads a commondir file even with GIT_COMMON_DIR set, so one planted in a clone (which never
      // has one) would move HEAD and the refs to the agent's repo. Refused, not removed.
      if (lstatSync(path.join(gitDir, "commondir"), { throwIfNoEntry: false })) throw damagedCopy(`${opts.cwd} isn't a clone the runner can confirm: its .git has a commondir that points elsewhere.`);
      await this.configGuard.check(path.join(gitDir, "config"), useFence ? opts.cwd : undefined);
      place = { GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: path.resolve(opts.cwd) };
    } else if (opts.cwd) {
      await this.configGuard.check(path.join(opts.cwd, "config"));
      place = { GIT_DIR: opts.cwd };
    } else {
      mkdirSync(this.reposRoot(), { recursive: true });
      place = {};
    }
    const extra: Record<string, string> = { ...opts.env, ...place };
    // Tests only (BOS-1761): BOSSMAN_GIT_NO_MAINTENANCE=1 in the process env turns git's detached auto-maintenance off, which can
    // delete empty object folders under a running merge-tree. Never set on the real runner, so production git is unchanged.
    if (this.baseEnv.BOSSMAN_GIT_NO_MAINTENANCE === "1") {
      let n = Number(extra.GIT_CONFIG_COUNT) || 0;
      for (const [k, v] of [["gc.auto", "0"], ["maintenance.auto", "false"]] as const) {
        extra[`GIT_CONFIG_KEY_${n}`] = k;
        extra[`GIT_CONFIG_VALUE_${n}`] = v;
        n++;
      }
      extra.GIT_CONFIG_COUNT = String(n);
    }
    // A clone is always fenced (when the runner can fence): its config, hooks and attributes are the agent's to write.
    if (useFence && opts.cwd && opts.repo) return this.fencedGit(args, opts.cwd, opts.repo, extra, opts.reads);
    const env = { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME, HTTPS_PROXY: this.baseEnv.HTTPS_PROXY, NO_PROXY: this.baseEnv.NO_PROXY, ...safeGitEnv(extra) };
    if (opts.timeoutMs !== undefined) {
      // Its own process group, so a timeout also ends git's transport helper (git-remote-https, ssh), not just git.
      const r = await runGroup("git", args, opts.cwd ?? this.reposRoot(), env as NodeJS.ProcessEnv, opts.timeoutMs);
      if (r.timedOut) throw new Error(`git ${args[0]} timed out after ${Math.round(opts.timeoutMs / 1000)} s and was stopped`);
      if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}): ${r.output.split("\n").filter(Boolean).pop() ?? ""}`);
      return r.output;
    }
    const { stdout } = await run("git", args, { cwd: opts.cwd ?? this.reposRoot(), env: env as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  }

  private reposRoot = () => path.join(this.root, "repos");
  private isRepoDir = (p: string) => path.dirname(path.resolve(p)) === path.resolve(this.reposRoot()) && p.endsWith(".git");

  /** Where a repo's fetches and pushes go: the address the runner recorded, outside the repo, so no config can move it (BOS-332). */
  private urlFile = (repo: string) => repo.replace(/\.git$/, ".url");

  /** SHA-256 of a regular git config file, or null if absent or not a regular file. */
  private configFingerprint(configPath: string): string | null {
    try {
      if (!lstatSync(configPath).isFile()) return null;
      return createHash("sha256").update(readFileSync(configPath)).digest("hex");
    } catch {
      return null;
    }
  }

  /**
   * BOS-4840: takes up the project's current upstream address in both repos/<projectId>.url and the shared
   * bare repo's own config (remote.origin.url). Callers hold the repo lock. Does nothing when no address
   * was sent (an older server) or the shared repo isn't cloned yet.
   */
  private async syncRepoUrl(repo: string, repoUrl?: string) {
    const url = repoUrl?.trim();
    if (!url || url.startsWith("-") || !existsSync(path.join(repo, "HEAD"))) return;
    const file = this.urlFile(repo);
    const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (prev !== url) {
      writeFileSync(file, url);
      // A new upstream invalidates the cached fetch times so the next fetch comes from it.
      if (prev !== null) this.lastFetchAt.delete(repo);
      this.lastFetchOkAt.delete(repo);
      this.landedFetchFailed.delete(repo);
    }
    const configPath = path.join(repo, "config");
    const hash = this.configFingerprint(configPath);
    const cached = this.syncedOriginUrl.get(repo);
    if (cached && cached.url === url && cached.hash !== null && cached.hash === hash) return;
    const urls = (await this.git(["config", "--get-all", "remote.origin.url"], { cwd: repo }).catch(() => "")).split("\n").filter(Boolean);
    if (urls.length !== 1 || urls[0] !== url) {
      await this.git(["config", "--replace-all", "--", "remote.origin.url", url], { cwd: repo });
    }
    this.syncedOriginUrl.set(repo, { url, hash: this.configFingerprint(configPath) });
  }

  /**
   * BOS-4840: keeps an existing copy's `origin` remote pointed at the project's recorded address,
   * so `git fetch origin` in the copy matches copyGitConfig's insteadOf rewrite and goes to the
   * origin view (never the old address) and pushes hit NO_PUSH_URL. Runs through the copy's fenced
   * git; skips any address that carries a credential.
   */
  private async syncCopyOrigin(repo: string, dir: string) {
    const url = (await this.remoteUrl(repo).catch(() => "")).trim();
    if (!url || url.startsWith("-") || hasCredential(url)) return;
    const urls = (await this.git(["config", "--get-all", "remote.origin.url"], { cwd: dir, repo }).catch(() => "")).split("\n").filter(Boolean);
    if (urls.length !== 1 || urls[0] !== url) {
      await this.git(["config", "--replace-all", "--", "remote.origin.url", url], { cwd: dir, repo });
    }
    const fetchSpecs = (await this.git(["config", "--get-all", "remote.origin.fetch"], { cwd: dir, repo }).catch(() => "")).split("\n").filter(Boolean);
    if (fetchSpecs.length === 0) {
      await this.git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { cwd: dir, repo });
    }
  }

  /**
   * The recorded address. A repo cloned before BOS-332 has none until its next ensure; until then the
   * config's remote.origin.url is used if it is a single value (the guard has already removed pushurl and
   * url.*.insteadOf, which aren't on its allowlist), and that is logged.
   */
  private async remoteUrl(repo: string): Promise<string> {
    const file = this.urlFile(repo);
    if (existsSync(file)) return readFileSync(file, "utf8");
    const urls = (await this.git(["config", "--get-all", "remote.origin.url"], { cwd: repo }).catch(() => "")).split("\n").filter(Boolean);
    if (urls.length !== 1)
      throw new PlainGitError(
        `The runner's copy of this project doesn't know where to fetch the code from, so it couldn't update it. Check the project's repository address under Projects, then run again. Details: no recorded address for ${repo}, and its config doesn't name exactly one.`,
      );
    console.warn(`[runner] ${repo} has no recorded address yet; using its config's remote.origin.url until the next ensure (BOS-332)`);
    return urls[0]!;
  }

  /**
   * Fetches origin's branches from the recorded address into refs/remotes/origin, as `git fetch origin` did.
   * Prunes branches deleted upstream (BOS-4458) so the origin view never keeps stale remote branches.
   * Always time-limited (BOS-893), so a stalled network can't hang the step: every caller says how long it may take.
   */
  private async fetchOrigin(repo: string, auth: Record<string, string>, timeoutMs: number, tags = false) {
    await this.git(["fetch", "--quiet", "--prune", await this.remoteUrl(repo), "+refs/heads/*:refs/remotes/origin/*", ...(tags ? ["+refs/tags/*:refs/tags/*"] : [])], { cwd: repo, env: auth, timeoutMs });
    const now = Date.now();
    this.lastFetchAt.set(repo, now);
    this.lastFetchOkAt.set(repo, now);
    this.landedFetchFailed.delete(repo);
    // Every fetch keeps the agents' view current; a failure there never fails the caller (a merge, a check).
    await this.writeOriginView(repo).catch((err: unknown) => console.warn(`[runner] couldn't update ${repo}'s origin view (BOS-853): ${firstLine(err)}`));
  }

  /**
   * The origin view (BOS-853): a small bare repo inside the shared repo whose branches are origin's branches as the
   * shared repo last fetched them (its refs/remotes/origin/*) and whose tags are its tags. It borrows the shared repo's
   * objects. An agent's `git fetch` in a copy is sent here (copyGitConfig), so it works with no git login and gets
   * exactly what `git fetch origin` would, with the copy's usual refspec. It sits under the shared repo's root, which
   * fenced sessions can read but not write, so a push into it fails there too. The daemon writes its few files itself
   * and never runs git in it, so nothing an agent could plant in it is ever run by the runner.
   */
  originViewDir = (repo: string) => path.join(repo, "bossman-origin");

  private async writeOriginView(repo: string) {
    const view = this.originViewDir(repo);
    const listing = await this.git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/origin/", "refs/tags/"], { cwd: repo });
    const lines: string[] = [];
    const heads = new Set<string>();
    for (const line of listing.split("\n").filter(Boolean)) {
      const [sha, ref] = line.split(" ") as [string, string];
      if (ref === "refs/remotes/origin/HEAD") continue;
      if (ref.startsWith("refs/remotes/origin/")) {
        const name = ref.slice("refs/remotes/origin/".length);
        heads.add(name);
        lines.push(`${sha} refs/heads/${name}`);
      } else lines.push(`${sha} ${ref}`);
    }
    const format = await this.git(["rev-parse", "--show-object-format"], { cwd: repo }).catch(() => "sha1");
    const head = heads.has("main") ? "main" : heads.has("master") ? "master" : ([...heads].sort()[0] ?? "main");
    // Built aside and swapped in, so a fetch reading it never sees a half-made one. Whatever was in the old folder
    // (an unfenced agent's push, a planted hook) is dropped, not merged with.
    const tmp = `${view}.new`;
    const old = `${view}.old`;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    mkdirSync(path.join(tmp, "objects", "info"), { recursive: true });
    mkdirSync(path.join(tmp, "refs", "heads"), { recursive: true });
    mkdirSync(path.join(tmp, "refs", "tags"), { recursive: true });
    writeFileSync(path.join(tmp, "objects", "info", "alternates"), `${path.join(repo, "objects")}\n`);
    writeFileSync(
      path.join(tmp, "config"),
      format === "sha1" ? "[core]\n\trepositoryformatversion = 0\n\tbare = true\n" : `[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = ${format}\n`,
    );
    writeFileSync(path.join(tmp, "HEAD"), `ref: refs/heads/${head}\n`);
    // No traits in the header: git sorts and peels the refs itself as it reads them.
    writeFileSync(path.join(tmp, "packed-refs"), `# pack-refs with: \n${lines.map((l) => `${l}\n`).join("")}`);
    if (lstatSync(view, { throwIfNoEntry: false })) renameSync(view, old);
    renameSync(tmp, view);
    rmSync(old, { recursive: true, force: true });
  }

  /**
   * Git config for a session working in one of the project's copies (BOS-853), as GIT_CONFIG_* pairs: the upstream
   * address is read from the origin view instead, so `git fetch` needs no login, and a push to it goes nowhere. Only
   * the session's own git reads these, never the runner's, and the copy's and shared repo's config files are untouched,
   * so this covers ticket copies, review copies and copies made before the change alike. Nothing when the
   * project has no recorded address yet, or the address carries a credential (which must never reach a session).
   */
  copyGitConfig(projectId: string): Array<[string, string]> {
    const repo = this.repoDir(projectId);
    const file = this.urlFile(repo);
    if (!existsSync(file) || !existsSync(path.join(this.originViewDir(repo), "HEAD"))) return [];
    const url = readFileSync(file, "utf8").trim();
    if (!url || hasCredential(url)) return [];
    return [
      [`url.${this.originViewDir(repo)}.insteadOf`, url],
      [`url.${NO_PUSH_URL}.pushInsteadOf`, url],
    ];
  }

  /**
   * At the start of a run in an existing copy (BOS-853): the shared repo is fetched from upstream (best effort: a
   * failure is logged once and the copy keeps what it has), then the clone gets origin's branches and the tags from it.
   * The copy's own branch, HEAD, files and
   * shared/* refs are never touched. Callers hold the repo lock, so the upstream fetch is cut off at
   * runStartFetchTimeoutMs: a hung one would otherwise hold up every run start and merge in the project.
   */
  private async refreshCopy(projectId: string, repo: string, dir: string, auth: Record<string, string>) {
    try {
      await this.fetchOrigin(repo, auth, this.runStartFetchTimeoutMs, true);
    } catch (err) {
      console.warn(`[runner] couldn't refresh project ${projectId} from upstream at run start; the copy keeps the origin/main it has (BOS-853): ${firstLine(err)}`);
      // The view may not exist yet (a copy made before BOS-853): it's made from what the shared repo has.
      await this.writeOriginView(repo).catch(() => undefined);
    }
    const r = await this.git(["fetch", "--quiet", "--prune", "--no-tags", "--no-write-fetch-head", repo, "+refs/remotes/origin/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"], { cwd: dir, repo }).then(
      () => null,
      (err: unknown) => err,
    );
    if (r) console.warn(`[runner] couldn't bring origin's branches into ticket copy ${dir} at run start (BOS-853): ${firstLine(r)}`);
    await this.syncCopyOrigin(repo, dir).catch((err: unknown) =>
      console.warn(`[runner] couldn't update origin address in copy ${dir} at run start (BOS-4840): ${firstLine(err)}`),
    );
  }

  /**
   * Pushes to the recorded address. A push by URL doesn't move refs/remotes/origin/<branch> as a push to
   * `origin` did, so a pushed ref is recorded there by hand, as before.
   */
  private async pushOrigin(repo: string, commit: string, branch: string, auth: Record<string, string>) {
    const pushed = await this.gitCode(["push", "--quiet", await this.remoteUrl(repo), `${commit}:refs/heads/${branch}`], { cwd: repo, env: auth });
    if (pushed.code === 0) await this.git(["update-ref", `refs/remotes/origin/${branch}`, commit], { cwd: repo });
    return pushed;
  }

  /**
   * Git in a clone, fenced: read-write on the clone, a temp folder for this call (its HOME) and the
   * caller's index folder; read-only on the system, the shared repo and any file the caller names. No global or system config,
   * nothing from the daemon's env but PATH, so a program the clone's config names can reach nothing else.
   */
  private async fencedGit(args: string[], dir: string, repo: string | undefined, extra: Record<string, string> = {}, reads: string[] = []) {
    if (!repo) throw new Error(`git in the clone ${dir} was called without its shared repo, so it can't be fenced.`);
    const tmp = this.scratch("git");
    try {
      const readWrite = [tmp, ...(extra.GIT_INDEX_FILE ? [path.dirname(extra.GIT_INDEX_FILE)] : [])];
      const cmd = fencedCommand(fenceProfile({ cwd: dir, home: tmp, tmp, readOnly: [repo, ...reads], readWrite }), "git", args);
      const env = { PATH: this.baseEnv.PATH, HOME: tmp, TMPDIR: tmp, GIT_CONFIG_GLOBAL: "/dev/null", ...safeGitEnv(extra) };
      try {
        const { stdout } = await run(cmd.bin, cmd.args, { cwd: dir, env: env as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 * 1024 });
        return stdout.trim();
      } catch (err) {
        // BOS-1470: node's own message is "Command failed: <the whole fence command line>", which hides why. Lead with the command's
        // stderr (the fence helper's or git's last lines) and the exit code, and keep the command line out of the way.
        const e = err as { stderr?: string; stdout?: string; code?: number | string; killed?: boolean; signal?: string };
        // The first line is usually the reason (git's "Unable to create '...index.lock'"), the rest advice: keep it and the tail (BOS-1476).
        const lines = String(e.stderr ?? "").trim().split("\n").filter(Boolean);
        const why = (lines.length > 4 ? [lines[0], ...lines.slice(-3)] : lines).join(" | ").slice(0, 300);
        const how = e.killed ? `was stopped (${e.signal ?? "signal"})` : `exit ${e.code ?? "?"}`;
        // Keep code/stdout/stderr on the new error: gitCode() reads the exit code (e.g. rev-parse --verify exits 1 for "no such ref").
        throw Object.assign(new Error(`fenced git ${args[0] ?? ""} failed (${how})${why ? `: ${why}` : " with no output"}`, { cause: err }), {
          code: e.code,
          stdout: e.stdout,
          stderr: e.stderr,
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** A new folder of the runner's own under tmp/, for one operation (housekeeping sweeps any left behind). */
  private scratch(name: string) {
    mkdirSync(path.join(this.root, "tmp"), { recursive: true });
    return mkdtempSync(path.join(this.root, "tmp", `${name}-`));
  }

  /**
   * Removes a checkout, or another folder an agent or a branch's own code could write in, held by the fence to that folder
   * (BOS-4641, remove-folder.ts; in the runner's own process on a host that can't fence). Any new removal of such a folder goes
   * through here; plain rmSync is for the runner's own files. True when it is gone. A failure is logged and the hourly clean-up
   * tries again; with `must`, a folder still standing in its place throws instead, for a caller that can't go on with it there.
   */
  private async clear(target: string, must = false): Promise<boolean> {
    const error = await removeFolder(target, { fenced: this.fenceCloneGit, asideRoot: path.join(this.root, "tmp") });
    if (error === null) return true;
    if (must && lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Couldn't remove ${target}: ${error.slice(0, 300)}`);
    console.warn(`[runner] couldn't remove everything in ${target}, so the hourly clean-up will try again: ${error.slice(0, 300)}`);
    return false;
  }

  /**
   * Serialises work on one repo: in-process with a promise chain, and across processes with
   * a lock directory in the repo's folder. The lock is a lease its holder keeps touching (BOS-2089, repoLockAge):
   * one left by a dead process is taken over once its lease is REPO_LOCK_STALE_MS old.
   */
  private async withRepoLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const lockDir = path.join(this.root, "repos", `${projectId}.lock`);
      const lease = path.join(lockDir, "lease");
      mkdirSync(path.dirname(lockDir), { recursive: true });
      const deadline = Date.now() + REPO_LOCK_WAIT_MS;
      for (;;) {
        try {
          mkdirSync(lockDir);
          break;
        } catch {
          const age = repoLockAge(lockDir);
          if (age && age.ms > age.staleAfterMs) rmSync(lockDir, { recursive: true, force: true });
          else if (Date.now() > deadline) throw new RepoLockTimeout(projectId);
          else await new Promise((r) => setTimeout(r, 100));
        }
      }
      // The lease: written at once, then touched while fn runs, so a holder that dies stops renewing it.
      const touch = () => {
        try {
          const now = new Date();
          writeFileSync(lease, "");
          utimesSync(lease, now, now);
        } catch {
          // The folder went (taken over after a long stall): fn carries on, as it did before leases.
        }
      };
      touch();
      const beat = setInterval(touch, REPO_LOCK_BEAT_MS);
      beat.unref?.();
      try {
        return await fn();
      } finally {
        clearInterval(beat);
        rmSync(lockDir, { recursive: true, force: true });
      }
    });
    this.locks.set(projectId, next);
    return next as Promise<T>;
  }

  /**
   * An empty clone of the shared repo at tmp, with nothing checked out: it borrows the shared
   * repo's objects (no copy of history) and gets origin's branches and tags as they were last
   * fetched, so origin/<default> is current without a network call.
   */
  private async initClone(repo: string, tmp: string, checkJob = false) {
    // Clones borrow objects the shared repo might otherwise prune once nothing there points at them.
    await this.git(["config", "gc.pruneExpire", "never"], { cwd: repo });
    // The recorded address, not the config's (BOS-332): an agent may have pointed origin elsewhere. A check job never
    // fetches or pushes, and a check worker's repo (made from a bundle) has no address at all, so for a job the
    // shared repo's own path stands in (a local path: it reaches no network).
    const url = checkJob ? await this.remoteUrl(repo).catch(() => repo) : await this.remoteUrl(repo);
    await this.clear(tmp, true);
    mkdirSync(path.dirname(tmp), { recursive: true });
    await this.git(["init", "--quiet", tmp]);
    writeFileSync(path.join(tmp, ".git", "objects", "info", "alternates"), `${path.join(repo, "objects")}\n`);
    await this.addRemotes(repo, tmp, url);
    await this.git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", repo, "+refs/remotes/origin/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"], { cwd: tmp, repo });
  }

  private async addRemotes(repo: string, dir: string, url: string) {
    await this.git(["remote", "add", "origin", url], { cwd: dir, repo });
    // Other tickets' branches, read-only: `git fetch shared` then e.g. `git merge shared/bossman/<ticket>`.
    await this.git(["remote", "add", "shared", repo], { cwd: dir, repo });
    await this.git(["config", "remote.shared.fetch", "+refs/heads/bossman/*:refs/remotes/shared/bossman/*"], { cwd: dir, repo });
  }

  /**
   * BOS-4417: puts right a copy whose git config or index an agent (or a crash) broke, so one broken file can't stop every later
   * run of the ticket. A copy without a .git folder is refused by the git calls that follow. Callers hold the repo lock.
   */
  private async mendCopy(repo: string, dir: string) {
    const gitDir = path.join(dir, ".git");
    if (this.fenceCloneGit) {
      // BOS-5025: a healthy copy needs no cleanup child (two per review prep at ~340 ms each on the CI runner). Read-only check
      // first, then the guard; anything unusual falls through to the fenced child as before.
      if (copyNeedsNoMend(dir)) {
        const guardOk = await this.configGuard.check(path.join(gitDir, "config"), dir).then(
          () => true,
          () => false,
        );
        if (guardOk) {
          const index = lstatSync(path.join(gitDir, "index"), { throwIfNoEntry: false });
          if (!index) return;
          if (index.isFile()) {
            await this.ensureIndexReadable(repo, dir);
            return;
          }
        }
      }
      const mended = await runFencedCleanup<MendCopyResult>({
        roots: [dir],
        op: { kind: "mendCopy", dir, pathEnv: this.baseEnv.PATH },
        log: (m) => console.warn(`[runner] ${m}`),
        pathEnv: this.baseEnv.PATH,
      });
      if (mended.needsNewConfig) {
        console.warn(`[runner] ticket copy ${dir} had no git config the runner could read, so it was given a new one (BOS-4417)`);
        for (const [key, value] of [["core.repositoryformatversion", "0"], ["core.filemode", "true"], ["core.bare", "false"], ["core.logallrefupdates", "true"]] as const) {
          await this.git(["config", key, value], { cwd: dir, repo });
        }
        await this.addRemotes(repo, dir, await this.remoteUrl(repo));
      }
      if (mended.indexRemoved) {
        console.warn(`[runner] ticket copy ${dir} had a git index the runner could not read, so it was made again from its last commit (BOS-4417)`);
        await this.git(["read-tree", "HEAD"], { cwd: dir, repo });
      } else if (mended.indexIsFile) {
        await this.ensureIndexReadable(repo, dir);
      }
      return;
    }
    if (!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return;
    openCopy(dir);
    await this.mendConfig(repo, dir, gitDir);
    await this.mendIndex(repo, dir, gitDir);
  }

  /** Replaces a copy's index with one made from its last commit when git can't read it (BOS-4417). */
  private async ensureIndexReadable(repo: string, dir: string) {
    const err = await this.git(["ls-files", "--", ":(top,literal).git"], { cwd: dir, repo }).then(
      () => "",
      (e: unknown) => String((e as Error)?.message ?? e) + String((e as { stderr?: string })?.stderr ?? ""),
    );
    if (!/index file|bad signature|bad index/i.test(err)) return;
    await runFencedCleanup({ roots: [dir], op: { kind: "removeIndex", dir }, pathEnv: this.baseEnv.PATH });
    console.warn(`[runner] ticket copy ${dir} had a git index the runner could not read, so it was made again from its last commit (BOS-4417)`);
    await this.git(["read-tree", "HEAD"], { cwd: dir, repo });
  }

  /** The copy's index entries as [tag, path]: `H` is an ordinary one, `S` one git doesn't look for on disk (skip-worktree). */
  private async indexTags(repo: string, dir: string, readOnly = false, fence = false): Promise<Array<[string, string]>> {
    const args = readOnly ? ["--no-optional-locks", "ls-files", "-v", "-z"] : ["ls-files", "-v", "-z"];
    const out = await this.git(args, { cwd: dir, repo, fence, ...(readOnly ? { env: { GIT_OPTIONAL_LOCKS: "0" } } : {}) });
    return out.split("\0").filter(Boolean).map((e) => [e[0]!, e.slice(2)]);
  }

  /** Runs git for many paths, each taken literally from the top of the copy, a few hundred at a time. */
  private async forPaths(paths: string[], run: (specs: string[]) => Promise<unknown>) {
    for (let i = 0; i < paths.length; i += 300) await run(paths.slice(i, i + 300));
  }

  private async setSkipped(repo: string, dir: string, paths: string[], skip: boolean, fence = false) {
    await this.forPaths(paths, (some) => this.gitWaitingForLocks(["update-index", skip ? "--skip-worktree" : "--no-skip-worktree", "--", ...some], dir, repo, fence));
  }

  /**
   * BOS-4417, after the run-start reset: makes the copy's git agree with what the reset did, so a change of the ticket's own
   * commits is neither hidden nor lost (set-aside.ts says why). Read against the copy's HEAD, for each file the reset looks after:
   * - HEAD's version was never reviewed: it is set aside. What is on disk is written down and git is told not to look at it, so
   *   neither `git status` nor `git commit -a` takes the reviewed version for a change.
   * - HEAD's version was reviewed: it is put on disk, where the reset had put another reviewed one or an earlier run set it aside.
   * - HEAD has no such file: one the reset put back goes again, since the branch has deleted it.
   * What the reset took out is taken out of the index too, so a planted file that was also staged is not committed next.
   * In the middle of a merge only the first of these is done: the index then holds the merge.
   */
  async setAside(spec: Pick<WorkspaceSpec, "projectId">, dir: string, config: ConfigResetResult, opts?: { fenced?: boolean }): Promise<SetAside> {
    const repo = this.repoDir(spec.projectId);
    const useFence = Boolean(opts?.fenced || this.fenceCloneGit);
    const before = readSetAside(dir);
    const stillLeft = asLeft(dir);
    const head = new Map<string, ReviewedEntry>();
    for (const line of (await this.git(["ls-tree", "-r", "-z", "--full-tree", "HEAD"], { cwd: dir, repo, fence: useFence })).split("\0")) {
      const m = /^(1[02]0\d{3}) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (m && (before.has(m[3]!) || config.covers(m[3]!))) head.set(m[3]!, { mode: m[1]!, oid: m[2]! });
    }
    const tags = new Map((await this.indexTags(repo, dir, false, useFence)).map(([tag, p]) => [p, tag]));
    const aside = new Map<string, ReviewedEntry | null>();
    const putBack: string[] = [];
    for (const [rel, entry] of head) {
      const disk = onDisk(dir, rel, entry.oid);
      if (!config.isReviewed(rel, entry)) {
        if (!same(disk, entry)) aside.set(rel, disk ?? null);
      } else if (config.touched.has(rel) || (tags.get(rel) === "S" && stillLeft(rel))) putBack.push(rel);
    }
    const takenOut = [...config.touched].filter((p) => !aside.has(p)).sort();
    const merging = lstatSync(path.join(dir, ".git", "MERGE_HEAD"), { throwIfNoEntry: false }) !== undefined;

    // Written before git is told, so a runner that dies in between leaves no file git ignores and nobody knows of.
    if (useFence) {
      if (aside.size > 0 || lstatSync(path.join(dir, ".git", "bossman-set-aside.json"), { throwIfNoEntry: false }) !== undefined) {
        await runFencedCleanup({ roots: [dir], op: { kind: "writeSetAside", dir, list: Object.fromEntries(aside) }, pathEnv: this.baseEnv.PATH });
      }
    } else {
      writeSetAside(dir, aside);
    }
    await this.setSkipped(repo, dir, [...head.keys()].filter((p) => tags.get(p) === "S" && !aside.has(p)), false, useFence);
    if (!merging) {
      const literal = (paths: string[]) => paths.map((p) => `:(top,literal)${p}`);
      await this.forPaths(literal([...config.touched]), (some) => this.gitWaitingForLocks(["reset", "--quiet", "HEAD", "--", ...some], dir, repo, useFence));
      await this.forPaths(literal(putBack), (some) => this.gitWaitingForLocks(["checkout", "--quiet", "HEAD", "--", ...some], dir, repo, useFence));
      const toRemove = [...new Set([...config.touched, ...[...before.keys()].filter(stillLeft)])].filter((rel) => !head.has(rel));
      if (toRemove.length) {
        if (useFence) {
          await runFencedCleanup({ roots: [dir], op: { kind: "removeNonDirs", dir, rels: toRemove }, pathEnv: this.baseEnv.PATH });
        } else {
          for (const rel of toRemove) {
            const at = path.join(dir, rel);
            if ((onDisk(dir, rel, "")?.mode ?? "040000") !== "040000") removeEntrySafe(at, []);
          }
        }
      }
    }
    // Entries that clash in a merge (M) can't be flagged and are the agent's to settle; git shows them whatever is on disk.
    const flagged = new Map((await this.indexTags(repo, dir, false, useFence)).map(([tag, p]) => [p, tag]));
    await this.setSkipped(repo, dir, [...aside.keys()].filter((p) => /^h$/i.test(flagged.get(p) ?? "")), true, useFence);
    return { setAside: [...aside.keys()].sort(), takenOut };
  }

  /** Makes a copy an ordinary one again, with nothing set aside, before the runner checks another commit out over it. */
  private async clearSetAside(repo: string, dir: string) {
    await this.setSkipped(repo, dir, (await this.indexTags(repo, dir)).filter(([tag]) => tag === "S").map(([, p]) => p), false);
    if (this.fenceCloneGit) {
      if (lstatSync(path.join(dir, ".git", "bossman-set-aside.json"), { throwIfNoEntry: false }) !== undefined) {
        await runFencedCleanup({ roots: [dir], op: { kind: "writeSetAside", dir, list: {} }, pathEnv: this.baseEnv.PATH });
      }
    } else {
      writeSetAside(dir, new Map());
    }
  }

  /**
   * In an index that `git add -A` just filled from the disk, gives the files a run's start set aside their version in `commit`
   * again. For a review (`review`) every harness config file is shown as committed: only what is committed merges, so a change on
   * disk to a file that can hold permissions must be neither taken for part of the work nor able to hide a committed one.
   */
  private async showCommitted(repo: string, dir: string, commit: string, opts: { env?: Record<string, string>; review: boolean }) {
    const left = asLeft(dir);
    const changed = (await this.git(["diff", "--cached", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", commit], { cwd: dir, env: opts.env, repo })).split("\0").filter(Boolean);
    const back = changed.filter((p) => left(p) || (opts.review && isConfigPath(p))).map((p) => `:(top,literal)${p}`);
    await this.forPaths(back, (some) => this.git(["reset", "--quiet", commit, "--", ...some], { cwd: dir, env: opts.env, repo }));
  }

  /**
   * A git index that is a link or a pipe (git would wait on it for ever), or that git can't read, is made again from the copy's
   * last commit. The files themselves are not touched; what was staged is a plain change again.
   */
  private async mendIndex(repo: string, dir: string, gitDir: string) {
    const index = path.join(gitDir, "index");
    const st = lstatSync(index, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isFile()) {
      // Reads the index and nothing else. Any other failure of git's is left to the calls that follow.
      const err = await this.git(["ls-files", "--", ":(top,literal).git"], { cwd: dir, repo }).then(
        () => "",
        (e: unknown) => String((e as Error)?.message ?? e) + String((e as { stderr?: string })?.stderr ?? ""),
      );
      if (!/index file|bad signature|bad index/i.test(err)) return;
    }
    rmSync(index, { recursive: true, force: true });
    console.warn(`[runner] ticket copy ${dir} had a git index the runner could not read, so it was made again from its last commit (BOS-4417)`);
    await this.git(["read-tree", "HEAD"], { cwd: dir, repo });
  }

  /**
   * A git config that is a link, a pipe, missing or can't be read as git config is replaced by one with the settings a new copy
   * starts with. A config that only holds settings the runner doesn't allow is left to the config guard, and one whose lock an
   * agent's git holds right now is left for the next call.
   */
  private async mendConfig(repo: string, dir: string, gitDir: string) {
    const config = path.join(gitDir, "config");
    const removed: string[] = [];
    if (clearUnsafeGitConfig(gitDir, removed)) {
      const err = await this.configGuard.check(config).then(
        () => null,
        (e: unknown) => e ?? new Error("unknown"),
      );
      if (!err || existsSync(`${config}.lock`)) return;
      rmSync(config, { force: true });
    }
    console.warn(`[runner] ticket copy ${dir} had no git config the runner could read, so it was given a new one (BOS-4417)`);
    for (const [key, value] of [["core.repositoryformatversion", "0"], ["core.filemode", "true"], ["core.bare", "false"], ["core.logallrefupdates", "true"]] as const) {
      await this.git(["config", key, value], { cwd: dir, repo });
    }
    await this.addRemotes(repo, dir, await this.remoteUrl(repo));
  }

  /**
   * BOS-4417: the project's files as people reviewed them, for the run-start reset of harness config: the commit of the default
   * branch this copy's work starts from (its version is the one put back), then the default branch now. Both are commits of the
   * default branch itself, read from the shared repo, which a fenced agent can't write; the copy is only asked how many of
   * them it hasn't got yet, so whatever it answers, no version that was only ever on somebody's branch counts as reviewed.
   */
  async reviewedFiles(spec: Pick<WorkspaceSpec, "projectId" | "baseRef">, dir: string): Promise<ReviewedFiles> {
    const repo = this.repoDir(spec.projectId);
    const named = /^(?:[0-9a-f]{7,40}$|bossman\/)/.test(spec.baseRef)
      ? null
      : await this.gitCode(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${spec.baseRef}^{commit}`], { cwd: repo });
    const tip = named?.code === 0 && named.stdout ? named.stdout : (await this.originMain(repo)).mainCommit;
    const commits = [tip];
    try {
      const behind = Number(await this.git(["rev-list", "--first-parent", "--count", tip, "^HEAD"], { cwd: dir, repo }));
      const start = behind > 0 ? await this.git(["rev-parse", "--verify", "--quiet", `${tip}~${behind}^{commit}`], { cwd: repo }) : tip;
      if (start && start !== tip) commits.unshift(start);
    } catch (err) {
      console.warn(`[runner] couldn't tell where ticket copy ${dir} started from, so its config files are compared with the default branch as it is now (BOS-4417): ${firstLine(err)}`);
    }
    return {
      list: (paths) =>
        Promise.all(
          commits.map(async (commit) => {
            const files = new Map<string, ReviewedEntry>();
            for (const line of (await this.git(["ls-tree", "-r", "-z", "--full-tree", commit, ...paths], { cwd: repo })).split("\0")) {
              const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
              if (m) files.set(m[3]!, { mode: m[1]!, oid: m[2]! });
            }
            return files;
          }),
        ),
      read: async (oid) => {
        await this.configGuard.check(path.join(repo, "config"));
        const env = { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME, ...safeGitEnv({ GIT_DIR: repo }) } as NodeJS.ProcessEnv;
        return (await run("git", ["cat-file", "blob", oid], { cwd: repo, env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;
      },
    };
  }

  /** Points a clone's HEAD at commit: on branch, or detached when branch is null. Nothing is checked out. */
  private async setHead(repo: string, dir: string, commit: string, branch: string | null) {
    if (!branch) return void (await this.git(["update-ref", "--no-deref", "HEAD", commit], { cwd: dir, repo }));
    await this.git(["update-ref", `refs/heads/${branch}`, commit], { cwd: dir, repo });
    await this.git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: dir, repo });
  }

  /** Where a copy is built before it's moved into place, so a half-made copy is never taken for one. */
  private buildDir = (dir: string) => path.join(path.dirname(dir), `.${path.basename(dir)}.new`);

  /** A new copy of the shared repo at commit, as a clone: on branch, or detached when branch is null. */
  private async makeClone(repo: string, dir: string, commit: string, branch: string | null, checkJob = false) {
    const tmp = this.buildDir(dir);
    await this.initClone(repo, tmp, checkJob);
    await this.setHead(repo, tmp, commit, branch);
    await this.git(["reset", "--hard", "--quiet"], { cwd: tmp, repo });
    renameSync(tmp, dir);
  }

  /**
   * Whether there is a copy in this folder. A closed copy (`chmod 000`) is opened first (BOS-4417), inside the Landlock
   * fence on fenced runners, so a copy left closed is never mistaken for a half-made one.
   */
  private async hasCopy(dir: string): Promise<boolean> {
    const dirSt = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirSt?.isDirectory()) return false;
    const dirClosed = (dirSt.mode & 0o700) !== 0o700;
    const gitSt = dirClosed ? null : lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
    const gitClosed = gitSt?.isDirectory() && (gitSt.mode & 0o700) !== 0o700;
    if (dirClosed || gitClosed) {
      if (this.fenceCloneGit) {
        await runFencedCleanup({ roots: [dir], op: { kind: "openCopy", dir }, pathEnv: this.baseEnv.PATH });
      } else {
        openFolder(dir);
        openFolder(path.join(dir, ".git"));
      }
    }
    return lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false }) !== undefined;
  }

  /**
   * A new copy for a ticket: a clone at commit, on branch (or detached). A half-made folder (no .git) in
   * the way is cleared first (BOS-634).
   */
  private async addCopy(repo: string, dir: string, commit: string, branch: string | null) {
    if (existsSync(dir) && !(await this.hasCopy(dir))) {
      if (this.fenceCloneGit) await this.clear(dir, true);
      else removeEntrySafe(dir, []);
    }
    return this.makeClone(repo, dir, commit, branch);
  }

  /**
   * Brings a clone's work into the shared repo: its branch, its turn checkpoints and its review
   * snapshot, and only this ticket's, whatever else the clone holds. Merges, pushes, other tickets
   * and the run view read them there. Callers hold the repo lock.
   */
  private async syncBranch(repo: string, dir: string, ticketId: string) {
    const branch = `refs/heads/${branchFor(ticketId)}`;
    const checkpoints = `${this.checkpointPrefix(ticketId)}*`;
    const review = this.reviewRef(ticketId);
    const has = async (ref: string) => (await this.gitCode(["rev-parse", "--verify", "--quiet", ref], { cwd: dir, repo })).code === 0;
    const specs = [`+${branch}:${branch}`, `+${checkpoints}:${checkpoints}`, ...((await has(review)) ? [`+${review}:${review}`] : [])];
    // The clone's side of the fetch (upload-pack) reads the clone's config, so it's fenced too: it
    // may read the clone and the shared repo and write only its own temp folder. The shared repo's
    // side checks every object it takes.
    // The upload-pack reads the clone's config without going through git(), so it's checked here (BOS-332).
    if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) await this.configGuard.check(path.join(dir, ".git", "config"), this.fenceCloneGit ? dir : undefined);
    const tmp = this.fenceCloneGit ? this.scratch("upload-pack") : null;
    try {
      const uploadPack = tmp
        ? ["--upload-pack", shellQuote(fencedCommand(fenceProfile({ cwd: tmp, home: tmp, tmp, readOnly: [dir, repo] }), "env", [`HOME=${tmp}`, `TMPDIR=${tmp}`, "GIT_CONFIG_GLOBAL=/dev/null", "git", "upload-pack"]))]
        : [];
      const r = await this.gitCode(["-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", ...uploadPack, dir, ...specs], { cwd: repo });
      if (r.code !== 0) throw new Error(`Couldn't bring ticket ${ticketId}'s branch over from its copy: ${r.stderr.slice(0, 500)}`);
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** In a clone, the review snapshot's ref, so it can be fetched into the shared repo. */
  private reviewRef = (ticketId: string) => `refs/bossman/review-copy/${ticketId}`;

  /** The ticket's copy, created on first use and reused (never recreated) after that. */
  async ensure(spec: WorkspaceSpec, secrets: Record<string, string | undefined> = {}): Promise<WorkspaceInfo> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      const dir = this.ticketDir(spec.ticketId);
      const branch = branchFor(spec.ticketId);
      const baseKey = `bossman.ticket-${spec.ticketId}.base`;

      await this.cloneIfMissing(spec, auth);

      if (await this.hasCopy(dir)) {
        // An old-style worktree copy is refused with its reason (BOS-344), not turned into a clone or reused.
        if (isOldStyleCopy(dir)) throw new PlainGitError(oldStyleCopyMessage(dir));
        await this.mendCopy(repo, dir);
        await this.refreshCopy(spec.projectId, repo, dir, auth);
        const baseCommit = await this.git(["config", "--get", baseKey], { cwd: repo }).catch(() => "");
        return { path: dir, branch, baseCommit, created: false, restoredPatch: false };
      }

      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      // Branch reflogs are how the real start point of a branch moved onto another ticket's work is found later (BOS-687).
      await this.git(["config", "core.logAllRefUpdates", "true"], { cwd: repo });
      const branchExists = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo }).then(
        () => true,
        () => false,
      );
      let baseCommit: string;
      if (branchExists) {
        // Released earlier: carry on from the branch and keep the original base.
        baseCommit = (await this.git(["config", "--get", baseKey], { cwd: repo }).catch(() => "")) || (await this.git(["rev-parse", branch], { cwd: repo }));
        await this.addCopy(repo, dir, await this.git(["rev-parse", `refs/heads/${branch}`], { cwd: repo }), branch);
      } else {
        baseCommit = await this.git(["rev-parse", "--verify", `${spec.baseRef.match(/^[0-9a-f]{7,40}$/) ? spec.baseRef : `refs/remotes/origin/${spec.baseRef}`}^{commit}`], { cwd: repo });
        // The shared repo has the branch from the start.
        await this.git(["update-ref", `refs/heads/${branch}`, baseCommit], { cwd: repo });
        await this.addCopy(repo, dir, baseCommit, branch);
        await this.git(["config", baseKey, baseCommit], { cwd: repo });
      }

      let restoredPatch = false;
      const patch = this.patchFile(spec.ticketId);
      if (existsSync(patch)) {
        await this.git(["apply", "--whitespace=nowarn", patch], { cwd: dir, repo, reads: [patch] });
        rmSync(patch);
        restoredPatch = true;
      }
      return { path: dir, branch, baseCommit, created: true, restoredPatch };
    });
  }

  /**
   * A ticket's copy for its diff. One released or cleaned up since (the branch is
   * kept) is put back from the branch, with any work saved at release; with no branch either,
   * there is nothing to check.
   */
  private async reopen(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }): Promise<string> {
    const dir = this.ticketDir(spec.ticketId);
    if (await this.hasCopy(dir)) return dir;
    return this.withRepoLock(spec.projectId, async () => {
      if (await this.hasCopy(dir)) return dir;
      const repo = this.repoDir(spec.projectId);
      const branch = branchFor(spec.ticketId);
      const has = existsSync(repo) && (await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo }).then(() => true, () => false));
      if (!has) throw new Error("That ticket has no workspace or branch on this runner.");
      await this.syncRepoUrl(repo, spec.repoUrl);
      await this.addCopy(repo, dir, await this.git(["rev-parse", `refs/heads/${branch}`], { cwd: repo }), branch);
      const patch = this.patchFile(spec.ticketId);
      if (existsSync(patch)) {
        await this.git(["apply", "--whitespace=nowarn", patch], { cwd: dir, repo, reads: [patch] });
        rmSync(patch);
      }
      return dir;
    });
  }

  /**
   * BOS-3150: the ticket's branch head, the same commit `diff` reports as `head`, read without a fetch, the repo lock or a diff:
   * the copy's HEAD, or the branch ref when the copy is gone (reopen would rebuild the copy at that ref). Read-only: it never
   * rebuilds a copy or syncs a branch.
   */
  async head(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">): Promise<string> {
    const dir = this.ticketDir(spec.ticketId);
    const repo = this.repoDir(spec.projectId);
    if (await this.hasCopy(dir)) return this.git(["rev-parse", "HEAD"], { cwd: dir, repo });
    const none = "That ticket has no workspace or branch on this runner.";
    if (!existsSync(path.join(repo, "HEAD"))) throw new Error(none);
    return this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branchFor(spec.ticketId)}^{commit}`], { cwd: repo }).catch(() => {
      throw new Error(none);
    });
  }

  /**
   * BOS-3681: the ticket's branch head against the freshly fetched default branch. Read without reopening, syncing
   * or diffing the ticket's copy, so a released copy stays released and its saved patch file is left alone. A fetch
   * or comparison that fails comes back as `staleBase`, never as "no later commits". A squash or rebase merge counts
   * as merged when merging the head into the default branch would change nothing.
   */
  async branchState(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, baseRef: string, secrets: Record<string, string | undefined> = {}): Promise<WorkspaceBranchState> {
    const repo = this.repoDir(spec.projectId);
    const head = await this.head(spec);
    const dir = this.ticketDir(spec.ticketId);
    // A clone copy carries commits of its own that the shared repo may not have yet: compare from inside it.
    const opts = existsSync(path.join(dir, ".git")) ? { cwd: dir, repo } : { cwd: repo };
    let step = "fetching origin";
    try {
      const tip = await this.withRepoLock(spec.projectId, async () => {
        await this.syncRepoUrl(repo, spec.repoUrl);
        await this.fetchOrigin(repo, gitAuthEnv(secrets), this.fetchTimeoutMs);
        step = `reading origin/${baseRef}`;
        return this.git(["rev-parse", "--verify", `refs/remotes/origin/${baseRef}^{commit}`], { cwd: repo });
      });
      step = `comparing head with origin/${baseRef}`;
      if ((await this.gitCode(["merge-base", "--is-ancestor", head, tip], opts)).code === 0) return { head, inDefaultBranch: true, commits: [] };
      // BOS-3681: a hand squash or rebase merge leaves the branch head outside the default branch even though its work
      // is already in it. Merging the head into the default branch would change nothing when the merge's tree is the
      // default branch's own tree. A clash stays "later" (an accepted limit).
      step = `checking whether merging ${head} into origin/${baseRef} changes anything`;
      const tried = await this.gitCode(["merge-tree", "--write-tree", "--no-messages", tip, head], opts);
      if (tried.code === 0) {
        const mergedTree = (tried.stdout.split("\n")[0] ?? "").trim();
        const baseTree = await this.git(["rev-parse", `${tip}^{tree}`], opts);
        if (mergedTree && mergedTree === baseTree) return { head, inDefaultBranch: true, commits: [] };
      } else if (tried.code !== 1) {
        return { head, inDefaultBranch: false, commits: [], staleBase: `${step}: git merge-tree failed (exit ${tried.code}): ${firstLine(tried.stderr)}`.slice(0, 300) };
      }
      const log = await this.git(["log", "--format=%H%x09%s", `${tip}..${head}`], opts);
      const commits = log ? log.split("\n").map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) })) : [];
      return { head, inDefaultBranch: false, commits };
    } catch (err) {
      return { head, inDefaultBranch: false, commits: [], staleBase: `${step}: ${firstLine(err)}`.slice(0, 300) };
    }
  }

  /**
   * BOS-5053: whether the ticket's branch head is already in the fetched default branch, and if so the commit that
   * brought it in and the files of a merge commit. Read-only: no reopen, syncBranch, status, add or diff, so it never
   * rebuilds a released copy or waits on a full diff; a recent successful fetch of the repo (from any operation) is
   * reused, and a failed fetch is cached briefly so a stalled remote isn't retried for every ticket. The fetch runs
   * under the repo lock with a short timeout; the comparison and landedOn run outside it. A failure comes back as
   * staleBase, never as "not landed". `staleScope` separates project-wide fetch/base failures from ticket-local head or
   * comparison failures, so one old ticket with no branch on this runner cannot skip the rest of the project.
   * On a positive ancestry answer only, it also requires the branch to have moved past its recorded start and the
   * ticket's work to be clean (no uncommitted edits in a live copy, no saved patch from a released copy): `clean: true`
   * is affirmative evidence that recording the merge cannot close a ticket with work outstanding. The head is read after
   * the fetch and re-read after the clean checks, so a commit or release during the check defers instead of closing at a
   * stale head.
   */
  async landed(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, baseRef: string, secrets: Record<string, string | undefined> = {}): Promise<WorkspaceLanded> {
    const repo = this.repoDir(spec.projectId);
    const stale = (scope: "project" | "ticket", step: string, err: unknown): WorkspaceLanded => ({
      head: "",
      inDefaultBranch: false,
      staleBase: `${step}: ${firstLine(err)}`.slice(0, 300),
      staleScope: scope,
    });
    const dir = this.ticketDir(spec.ticketId);
    // A missing branch or workspace is ticket-local; fail before fetching so it is never reported as the project's fetch fault.
    const stepHead = "reading the branch head";
    try {
      await this.head(spec);
    } catch (err) {
      return stale("ticket", stepHead, err);
    }
    const opts = existsSync(path.join(dir, ".git")) ? { cwd: dir, repo } : { cwd: repo };
    const stepFetch = "fetching origin";
    const stepSync = "taking up the repo address";
    const url = spec.repoUrl?.trim();
    // BOS-4840: take up a changed project repo address before using cached fetch times or fetching. Only take
    // the repo lock when the address or the shared repo's config actually needs syncing, so a fresh cached
    // fetch still avoids waiting behind a merge that holds the lock.
    if (url && !url.startsWith("-") && existsSync(path.join(repo, "HEAD"))) {
      const file = this.urlFile(repo);
      const recorded = existsSync(file) ? readFileSync(file, "utf8") : null;
      const cached = this.syncedOriginUrl.get(repo);
      const hash = this.configFingerprint(path.join(repo, "config"));
      const inStep = recorded === url && cached !== undefined && cached.url === url && cached.hash !== null && cached.hash === hash;
      if (!inStep) {
        try {
          await this.withRepoLock(spec.projectId, () => this.syncRepoUrl(repo, url));
        } catch (err) {
          return stale("project", stepSync, err);
        }
      }
    }
    const now = Date.now();
    const failed = this.landedFetchFailed.get(repo);
    if (failed && now - failed.at <= LANDED_FETCH_FRESH_MS) return stale("project", stepFetch, failed.reason);
    let tip: string;
    if (now - (this.lastFetchOkAt.get(repo) ?? 0) <= LANDED_FETCH_FRESH_MS) {
      try {
        tip = await this.git(["rev-parse", "--verify", `refs/remotes/origin/${baseRef}^{commit}`], { cwd: repo });
      } catch (err) {
        return stale("project", stepFetch, err);
      }
    } else {
      try {
        tip = await this.withRepoLock(spec.projectId, async () => {
          await this.syncRepoUrl(repo, spec.repoUrl);
          // Re-check under the lock: a merge or run start may have just fetched this repo while we waited.
          const at = Date.now();
          const cachedFail = this.landedFetchFailed.get(repo);
          if (cachedFail && at - cachedFail.at <= LANDED_FETCH_FRESH_MS) throw new Error(cachedFail.reason);
          const cachedOk = this.lastFetchOkAt.get(repo);
          if (!(cachedOk !== undefined && at - cachedOk <= LANDED_FETCH_FRESH_MS)) {
            const attemptAt = Date.now();
            try {
              await this.fetchOrigin(repo, gitAuthEnv(secrets), Math.min(this.fetchTimeoutMs, LANDED_FETCH_TIMEOUT_MS));
            } catch (err) {
              this.landedFetchFailed.set(repo, { at: attemptAt, reason: firstLine(err) });
              throw err;
            }
          }
          return this.git(["rev-parse", "--verify", `refs/remotes/origin/${baseRef}^{commit}`], { cwd: repo });
        });
      } catch (err) {
        return stale("project", stepFetch, err);
      }
    }
    // BOS-5053 review: read the branch head after the fetch, so a commit made while the fetch ran is not missed.
    let head: string;
    try {
      head = await this.head(spec);
    } catch (err) {
      return stale("ticket", stepHead, err);
    }
    const stepCompare = `comparing head with origin/${baseRef}`;
    try {
      const ancestor = await this.gitCode(["merge-base", "--is-ancestor", head, tip], opts);
      if (ancestor.code === 1) return { head, inDefaultBranch: false };
      if (ancestor.code !== 0) {
        return {
          head,
          inDefaultBranch: false,
          staleBase: `${stepCompare}: git merge-base failed (exit ${ancestor.code}): ${firstLine(ancestor.stderr)}`.slice(0, 300),
          staleScope: "ticket",
        };
      }
      const mergedInto = await this.landedOn(repo, dir, head, tip);
      if (!mergedInto) return { head, inDefaultBranch: true };
      // BOS-5053 review: check the ticket's work only on a positive answer, so the common negative path stays cheap.
      const stepStart = "reading the ticket's recorded start";
      let recorded: string;
      try {
        recorded = await this.git(["config", "--get", `bossman.ticket-${spec.ticketId}.base`], { cwd: repo });
      } catch (err) {
        return { head, inDefaultBranch: false, staleBase: `${stepStart}: ${firstLine(err)}`.slice(0, 300), staleScope: "ticket" };
      }
      if (!recorded) {
        return { head, inDefaultBranch: false, staleBase: `${stepStart}: no recorded start commit for this ticket`, staleScope: "ticket" };
      }
      if (head === recorded) {
        return { head, inDefaultBranch: true, mergedInto, clean: false, outstanding: `the branch is still at its recorded starting commit ${recorded.slice(0, 12)}` };
      }
      if (existsSync(this.patchFile(spec.ticketId))) {
        return { head, inDefaultBranch: true, mergedInto, clean: false, outstanding: "the released copy has a saved patch of uncommitted work" };
      }
      if (await this.hasCopy(dir)) {
        let dirty: Uncommitted | null;
        try {
          dirty = await this.uncommittedReadOnly(repo, dir);
        } catch (err) {
          return { head, inDefaultBranch: false, staleBase: `checking the ticket's copy: ${firstLine(err)}`.slice(0, 300), staleScope: "ticket" };
        }
        if (dirty) {
          const all = [...new Set([...dirty.files, ...(dirty.foreign ?? [])])];
          const shown = all.slice(0, 5).join(", ");
          return {
            head,
            inDefaultBranch: true,
            mergedInto,
            clean: false,
            outstanding: `the copy has work not on its branch: ${shown || "unlisted files"}${all.length > 5 ? ` and ${all.length - 5} more` : ""}`,
          };
        }
      }
      // BOS-5053 review: the clean checks ran against `head`; if a commit or release landed during them, defer so the
      // ticket is never closed at a head that moved (or with a patch just saved) while it was being checked.
      const stepAfter = "rechecking the branch head";
      let after: string;
      try {
        after = await this.head(spec);
      } catch (err) {
        return { head, inDefaultBranch: false, staleBase: `${stepAfter}: ${firstLine(err)}`.slice(0, 300), staleScope: "ticket" };
      }
      if (after !== head) {
        return {
          head: after,
          inDefaultBranch: false,
          staleBase: `${stepAfter}: the branch moved from ${head.slice(0, 12)} to ${after.slice(0, 12)} while its landed check ran`,
          staleScope: "ticket",
        };
      }
      if (existsSync(this.patchFile(spec.ticketId))) {
        return { head, inDefaultBranch: true, mergedInto, clean: false, outstanding: "the released copy has a saved patch of uncommitted work" };
      }
      return { head, inDefaultBranch: true, mergedInto, clean: true };
    } catch (err) {
      return { head, inDefaultBranch: false, staleBase: `${stepCompare}: ${firstLine(err)}`.slice(0, 300), staleScope: "ticket" };
    }
  }

  private async cloneIfMissing(spec: Pick<WorkspaceSpec, "projectId" | "repoUrl">, auth: Record<string, string>) {
    const repo = this.repoDir(spec.projectId);
    if (existsSync(path.join(repo, "HEAD"))) return this.syncRepoUrl(repo, spec.repoUrl);
    mkdirSync(path.dirname(repo), { recursive: true });
    await this.git(["clone", "--bare", "--quiet", spec.repoUrl, repo], { env: auth });
    // Remote branches go under refs/remotes, so fetching never touches the bossman/* branches.
    await this.git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { cwd: repo });
    await this.syncRepoUrl(repo, spec.repoUrl);
  }

  /**
   * A reviewer's own copy of a ticket's latest work: the developer's copy as it is now,
   * uncommitted and untracked files included, or the ticket's branch when the copy isn't
   * here. Detached and in its own folder, so whatever the reviewer does there never reaches the
   * ticket. Each review run resets it to the latest work; ignored files (installed packages) stay.
   */
  async ensureReview(spec: WorkspaceSpec, secrets: Record<string, string | undefined> = {}): Promise<{ path: string; commit: string }> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      await this.cloneIfMissing(spec, auth);
      const repo = this.repoDir(spec.projectId);
      const dev = this.ticketDir(spec.ticketId);
      const dir = this.reviewDir(spec.ticketId);
      let commit: string;
      if (await this.hasCopy(dev)) {
        await this.mendCopy(repo, dev);
        commit = await this.snapshot(repo, dev);
        // The snapshot is only in the clone's own objects: the shared repo, which the review copy reads, needs it too.
        await this.git(["update-ref", this.reviewRef(spec.ticketId), commit], { cwd: dev, repo });
        await this.syncBranch(repo, dev, spec.ticketId);
      } else {
        await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
        const branch = branchFor(spec.ticketId);
        commit = await this.git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { cwd: repo }).catch(() =>
          this.git(["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`], { cwd: repo }).catch(() => {
            throw new Error("That ticket has no work on this runner to review.");
          }),
        );
      }
      // BOS-1476, BOS-344: an old-style review copy (a worktree, .git a file) is replaced by a clone. A review copy is
      // disposable (installed packages are reinstalled), and nothing here works on a worktree any more.
      if (isOldStyleCopy(dir)) await this.clear(dir, true);
      let ready = false;
      if (await this.hasCopy(dir)) {
        await this.mendCopy(repo, dir);
        // Git leaves a file it was told not to look at as it is on disk, even for `checkout --force`.
        await this.clearSetAside(repo, dir);
        try {
          await this.gitWaitingForLocks(["checkout", "--quiet", "--force", "--detach", commit], dir, repo);
          await this.gitWaitingForLocks(["clean", "-fdq"], dir, repo);
          ready = true;
        } catch (err) {
          // BOS-4417: a folder an earlier review left closed can't be cleaned, and would stop every later review of this ticket.
          if (!/Permission denied|failed to remove|File name too long/.test(gitFailureText(err)) || /\.lock'/.test(gitFailureText(err))) throw err;
          if (this.fenceCloneGit) await this.clear(dir, true);
          else removeEntrySafe(dir, []);
        }
      }
      if (!ready) {
        mkdirSync(path.dirname(dir), { recursive: true });
        await this.addCopy(repo, dir, commit, null);
      }
      // A reviewer compares against origin/main too (BOS-853).
      await this.refreshCopy(spec.projectId, repo, dir, auth);
      return { path: dir, commit };
    });
  }

  /** How long a review copy's prep waits for a git lock that someone else holds before it gives up (BOS-1476). */
  reviewLockWaitMs = 30_000;
  /** A lock file this old belongs to a git that died: no git operation holds its lock for a minute. */
  reviewStaleLockMs = 60_000;

  /**
   * git in a review copy, waiting out a lock file (BOS-1476). The repo lock only keeps the runner's own jobs apart; a
   * reviewer's agent already running in the same copy (or the author's, before the copy exists) runs its own git, which
   * holds index.lock for a moment. The runner's checkout then exits 128 ("Unable to create index.lock: File exists") and
   * the review never started. So it waits and tries again until the deadline; a lock file older than a minute is a crashed
   * git's and is removed. Any other failure is thrown at once, and the fence is the same on every try.
   */
  private async gitWaitingForLocks(args: string[], dir: string, repo: string, fence = false) {
    const deadline = Date.now() + this.reviewLockWaitMs;
    const useFence = Boolean(fence || this.fenceCloneGit);
    let removedStale = false;
    for (;;) {
      try {
        return await this.git(args, { cwd: dir, repo, fence: useFence });
      } catch (err) {
        const text = gitFailureText(err);
        const lock = /Unable to create '([^']+\.lock)'/.exec(text)?.[1];
        if (!lock) throw err;
        const gitDir = path.join(path.resolve(dir), ".git") + path.sep;
        const mtime = path.resolve(lock).startsWith(gitDir) ? statSync(lock, { throwIfNoEntry: false })?.mtimeMs : undefined;
        if (!removedStale && mtime !== undefined && Date.now() - mtime > this.reviewStaleLockMs) {
          removedStale = true;
          if (useFence) await runFencedCleanup({ roots: [dir], op: { kind: "removeFile", path: lock }, pathEnv: this.baseEnv.PATH });
          else rmSync(lock, { force: true });
        } else if (Date.now() >= deadline) throw err;
        else await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  /** One install at a time per review copy: a ticket's code and security reviewers share the folder. */
  private readonly reviewInstalls = new Map<string, Promise<unknown>>();

  /**
   * Installs a review copy's packages (BOS-693), so its reviewer can run the ticket's tests in place instead of building a
   * /tmp clone. Only for a pnpm project, and only from the shared store (BOS-568): with no shared store it does nothing
   * rather than start a store of its own. The install follows the branch's lockfile and runs its packages' scripts, which
   * nobody has reviewed yet, so it runs as a server-queued check job does: fenced where the runner can fence, with a HOME
   * of its own under check-jobs-home that goes afterwards (and that the start-up sweep takes if the runner dies mid-install).
   * Never throws: the review starts either way, and what happened is in `detail`.
   */
  async installReviewDeps(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, timeoutMs = REVIEW_INSTALL_TIMEOUT_MS): Promise<{ installed: boolean; detail: string }> {
    const dir = this.reviewDir(spec.ticketId);
    const prev = this.reviewInstalls.get(spec.ticketId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async (): Promise<{ installed: boolean; detail: string }> => {
      if (!existsSync(path.join(dir, "pnpm-lock.yaml"))) return { installed: false, detail: "not a pnpm project" };
      if (!this.jobFence?.pnpmStore) return { installed: false, detail: "this runner has no shared pnpm store" };
      const pnpm = (this.baseEnv.PATH ?? "").split(":").map((d) => d && path.join(d, "pnpm")).find((p) => p && existsSync(p));
      if (!pnpm) return { installed: false, detail: "pnpm isn't on this runner's PATH" };
      const id = randomUUID();
      const home = path.join(this.root, "check-jobs-home", id);
      this.activeJobs.add(id);
      try {
        const fence = this.jobFenceFor(this.repoDir(spec.projectId), dir, home);
        // CI: no prompts (and pnpm purges a node_modules made from another store without asking).
        const args = ["install", "--frozen-lockfile", "--prefer-offline", "--config.confirmModulesPurge=false"];
        const launch = fence.wrap ? fence.wrap(pnpm, args) : { bin: pnpm, args };
        const env = { PATH: this.baseEnv.PATH, CI: "1", ...fence.env } as NodeJS.ProcessEnv;
        const install = () => runGroup(launch.bin, launch.args, dir, env, timeoutMs);
        const r = await (fence.wrap ? install() : this.outsideFence(install));
        if (r.code === 0) return { installed: true, detail: "installed" };
        return { installed: false, detail: `${r.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : `exit ${r.code}`}: ${r.output.slice(-500)}` };
      } catch (err) {
        return { installed: false, detail: String((err as Error)?.message ?? err).slice(0, 500) };
      } finally {
        await this.clear(home);
        await this.clear(this.jobTmpDir(id));
        this.activeJobs.delete(id);
      }
    });
    this.reviewInstalls.set(spec.ticketId, next);
    try {
      return await next;
    } finally {
      if (this.reviewInstalls.get(spec.ticketId) === next) this.reviewInstalls.delete(spec.ticketId);
    }
  }

  /**
   * `git add -A` into a scratch index while the author may be writing files. A file that shrinks while git reads it fails
   * with "short read while indexing" (exit 128); that passes once the write finishes, so try again until the deadline.
   * Any other failure is thrown at once.
   */
  private async addAllRetrying(dir: string, repo: string, env: Record<string, string>) {
    const deadline = Date.now() + this.reviewLockWaitMs;
    const opened = new Set<string>();
    for (;;) {
      try {
        return await this.git(["add", "-A"], { cwd: dir, env, repo });
      } catch (err) {
        const text = gitFailureText(err);
        // BOS-4417: a file left closed (`chmod 000`) would fail every later review of the ticket. Opened once each, then as before.
        const closed = path.join(dir, /open\("(.+)"\): Permission denied/.exec(text)?.[1] ?? "");
        const st = lstatSync(closed, { throwIfNoEntry: false });
        if (st?.isFile() && !opened.has(closed)) {
          opened.add(closed);
          chmodSync(closed, (st.mode & 0o777) | 0o600);
          continue;
        }
        if (!/short read while indexing|unable to index file|failed to insert into database/.test(text) || Date.now() >= deadline) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  /** The worktree as it is now, as a commit no ref points at; its branch, index and files are untouched. */
  private async snapshot(repo: string, dir: string): Promise<string> {
    // Each index in a folder of its own: a fenced git may write its index's folder, and no other.
    const scratch = this.scratch(`${path.basename(dir)}.review`);
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    try {
      await this.git(["read-tree", "HEAD"], { cwd: dir, env, repo });
      await this.addAllRetrying(dir, repo, env);
      await this.showCommitted(repo, dir, "HEAD", { env, review: true });
      const tree = await this.git(["write-tree"], { cwd: dir, env, repo });
      const who = this.authorEnv();
      return await this.git(["commit-tree", tree, "-p", "HEAD", "-m", "Boss Man review copy"], { cwd: dir, env: who, repo });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Paths in `git status --porcelain -z` output (git() trims, so the first entry may have lost its leading space). */
  private static statusPaths(out: string): string[] {
    return out
      .split("\0")
      .filter(Boolean)
      .map((e) => (e[2] === " " ? e.slice(3) : e.slice(2)));
  }

  /**
   * `git status` without taking the copy's index lock, so a read can't block an author's `git add`. Untracked folders are
   * listed file by file (`-uall`), so the message names the files the author has to commit or remove.
   * BOS-4417: git says nothing of a file it was told not to look at (skip-worktree, assume-unchanged), which is how a run's
   * start sets one aside. So with any of those the copy is also compared through a scratch index that has none, and only a
   * file still as the runner left it is no change.
   */
  private async statusReadOnly(repo: string, dir: string): Promise<string[]> {
    const statusOf = async (extra?: Record<string, string>) =>
      Workspaces.statusPaths(
        await this.git(["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "-uall"], { cwd: dir, repo, env: { GIT_OPTIONAL_LOCKS: "0", ...extra } }),
      );
    const found = new Set(await statusOf());
    if ((await this.indexTags(repo, dir, true)).some(([tag]) => tag === "S" || /[a-z]/.test(tag))) {
      const scratch = this.scratch(`${path.basename(dir)}.status`);
      const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
      try {
        await this.git(["read-tree", "HEAD"], { cwd: dir, env, repo });
        for (const f of await statusOf(env)) found.add(f);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    const left = asLeft(dir);
    return [...found].filter((f) => !left(f));
  }

  /** Whether the working copy of `file` still has exactly the content it has in `commit`. */
  private async sameAsCommit(repo: string, dir: string, commit: string, file: string): Promise<boolean> {
    return (await this.gitCode(["diff", "--quiet", "--no-ext-diff", "--no-textconv", commit, "--", `:(literal)${file}`], { cwd: dir, repo })).code === 0;
  }

  /**
   * Splits the copy's status files when its index is still an older commit `behind`. An undo of the copy's own commits
   * (`kind === "undo"`) is all the author's: they may commit it or restore the copy. Otherwise a moved-on file whose
   * working content still equals `behind` differs only because the branch moved, so it is `foreign` (BOS-1231); a
   * moved-on file the author has edited is theirs. When the reflogs can't tell an undo from a stale copy (`ambiguous`),
   * such a file is named as both: the move to review refuses it, and it is never offered to commit as if the copy had
   * simply fallen behind.
   */
  private async classifyBehind(repo: string, dir: string, files: string[], behind: string, kind: BehindKind): Promise<Uncommitted> {
    if (kind === "undo") return { status: "uncommitted", files };
    const movedOn = new Set((await this.git(["diff", "--name-only", "--no-renames", "-z", behind, "HEAD"], { cwd: dir, repo })).split("\0").filter(Boolean));
    const author: string[] = [];
    const foreign: string[] = [];
    for (const f of files) {
      if (!movedOn.has(f) || !(await this.sameAsCommit(repo, dir, behind, f))) author.push(f);
      else if (kind === "ambiguous") {
        author.push(f);
        foreign.push(f);
      } else foreign.push(f);
    }
    return { status: "uncommitted", files: author, ...(foreign.length ? { foreign } : {}) };
  }

  /**
   * BOS-4619: whether a copy whose index is at `behind` holds a staged undo of commits made in this folder, or fell
   * behind its branch (BOS-1231), read from the copy's own reflogs. Git records every commit made here with a
   * "commit: ..." entry. Only an outside move leaves a copy behind, and that is an update-ref with no message (how
   * the branch is moved here from outside); merge, pull, reset, checkout and clone update the index too, so they
   * never do. If every commit in behind..HEAD was made here it is an undo. It is a stale copy only when none was made
   * here, this copy's reflog once stood at `behind` (a re-made copy starts at its tip), and the newest reflog entry
   * for the tip is the empty-message outside move. Anything else (missing, amended or rebased history included) is
   * ambiguous and refused rather than guessed.
   */
  private async behindKind(repo: string, dir: string, behind: string): Promise<BehindKind> {
    const range = await this.gitCode(["rev-list", "--first-parent", `${behind}..HEAD`], { cwd: dir, repo });
    if (range.code !== 0) return "ambiguous";
    const commits = range.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!commits.length) return "ambiguous";
    const refs = new Set<string>(["HEAD"]);
    const branch = await this.gitCode(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir, repo });
    if (branch.code === 0 && branch.stdout.trim()) refs.add(branch.stdout.trim());
    const entries = new Map<string, string[]>();
    for (const ref of refs) {
      const log = await this.gitCode(["reflog", "show", "--format=%H%x09%gs", ref], { cwd: dir, repo });
      if (log.code !== 0) continue;
      for (const line of log.stdout.split("\n")) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        const sha = (tab >= 0 ? line.slice(0, tab) : line).trim();
        const gs = (tab >= 0 ? line.slice(tab + 1) : "").trim();
        if (!/^[0-9a-f]{40}$/.test(sha)) continue;
        entries.set(sha, [...(entries.get(sha) ?? []), gs]);
      }
    }
    const madeHere = (sha: string) => (entries.get(sha) ?? []).some((gs) => /^commit(?: \((?:merge|cherry-pick)\))?: /.test(gs));
    // Only an empty-message update-ref is an outside move: merge, pull, reset, checkout and clone are run in this
    // folder and move its index too, so they never leave it behind. Amend and rebase entries stay unclear.
    if (commits.every(madeHere)) return "undo";
    const newestTipEntry = (entries.get(commits[0]!) ?? [])[0];
    if (!commits.some(madeHere) && entries.has(behind) && newestTipEntry === "") return "stale";
    return "ambiguous";
  }

  /**
   * What in the ticket's copy isn't on its branch, or null when nothing is (BOS-1231). Callers hold the repo lock.
   *
   * A copy can fall behind its own branch. An agent that checks the branch out in another ticket's folder and commits
   * there moves the branch, while this folder's index and files stay at the old commit (BOS-1128 and BOS-1130, 11 Nov).
   * `git status` here then shows everything since as uncommitted: the target's newer files, and the agent's own commits
   * undone. The merge told the author to commit all of it, which is other tickets' code.
   *
   * The sign is the copy's index: it is still exactly an older commit on the branch's first-parent line. BOS-4619 adds
   * the reflogs: if the commits since then were made in this folder it is a staged undo, never moved up (the switch
   * would silently drop it), and its files are the author's to commit or restore. Only a copy whose newer commits were
   * made elsewhere is moved from that commit to the branch head with git's own two-tree switch (`read-tree -m -u`,
   * what `git checkout` does): files the author changed and the branch didn't are kept, and it refuses rather than
   * overwrite one that clashes. Whatever is still uncommitted after that is the author's own. If the switch refuses,
   * the files that differ only because the branch moved on are `foreign`: never offered to the author, who would be
   * committing other tickets' code. When the reflogs can't tell an undo from a stale copy, nothing is moved and the
   * moved-on files are listed as both.
   *
   * The ticket's own commits made elsewhere count as moved-on too: their content is on the branch already.
   */
  private async uncommitted(repo: string, dir: string): Promise<Uncommitted | null> {
    const files = await this.statusReadOnly(repo, dir);
    if (!files.length) return null;
    const behind = await this.staleAt(repo, dir);
    if (!behind) return { status: "uncommitted", files };
    const kind = await this.behindKind(repo, dir, behind);
    // A staged undo (or a shape the reflog can't settle) must never be moved up: the switch would silently drop the
    // undo. Classify it read-only and leave the author to sort it out.
    if (kind !== "stale") return this.classifyBehind(repo, dir, files, behind, kind);
    const moved = await this.gitCode(["read-tree", "-m", "-u", behind, "HEAD"], { cwd: dir, repo });
    if (moved.code === 0) {
      // read-tree writes no reflog entry, so record the repair: without it the copy still looks stale and a later
      // staged undo of the newer commits would be dropped instead of refused.
      await this.git(["update-ref", "-m", "bossman: copy moved up to its branch", "HEAD", "HEAD"], { cwd: dir, repo });
      console.warn(`[runner] ticket copy ${dir} was behind its own branch (at ${behind.slice(0, 8)}); moved it to the branch head (BOS-1231)`);
      const left = await this.statusReadOnly(repo, dir);
      return left.length ? { status: "uncommitted", files: left } : null;
    }
    return this.classifyBehind(repo, dir, files, behind, "stale");
  }

  /**
   * BOS-4619: the same classification as uncommitted(), without moving the copy or touching its index, for diff().
   * A diff runs at any time, including while the author works, so it is strictly read-only: status takes no index lock,
   * write-tree runs on a copy of the index, and no read-tree -u ever runs here.
   */
  private async uncommittedReadOnly(repo: string, dir: string): Promise<Uncommitted | null> {
    const files = await this.statusReadOnly(repo, dir);
    if (!files.length) return null;
    const behind = await this.staleAt(repo, dir);
    if (!behind) return { status: "uncommitted", files };
    return this.classifyBehind(repo, dir, files, behind, await this.behindKind(repo, dir, behind));
  }

  /** The older commit on the branch's first-parent line whose tree the copy's index still is, or null (BOS-1231). */
  private async staleAt(repo: string, dir: string): Promise<string | null> {
    // write-tree runs on a copy of the index, never the live one: it only adds tree objects, but must not take
    // index.lock while an author's `git add` or commit runs. It fails with unmerged entries, never a stale copy.
    const live = path.join(dir, ".git", "index");
    if (!existsSync(live)) return null;
    const scratch = this.scratch(`${path.basename(dir)}.index`);
    let index: { code: number; stdout: string };
    try {
      const copy = path.join(scratch, "index");
      copyFileSync(live, copy);
      const r = await this.gitCode(["write-tree"], { cwd: dir, repo, env: { GIT_INDEX_FILE: copy, GIT_OPTIONAL_LOCKS: "0" } });
      index = { code: r.code, stdout: r.stdout };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    if (index.code !== 0 || !index.stdout) return null;
    const line = await this.git(["log", "--first-parent", "--max-count=2000", "--format=%H %T", "HEAD"], { cwd: dir, repo });
    const [head, ...older] = line.split("\n").map((l) => l.split(" "));
    if (!head || head[1] === index.stdout) return null;
    return older.find(([, t]) => t === index.stdout)?.[0] ?? null;
  }

  /**
   * Frees the ticket's copy. Uncommitted work, tracked or not, is saved as a patch first and put
   * back the next time the ticket's workspace is made. The branch and its commits stay.
   * `keepScratch` (BOS-3938): a merged ticket still being watched. Its scratch folder is not dropped 6 hours after the
   * release, as a finished ticket's is: a marker keeps it until a week without a write, like a ticket's that is still open.
   */
  async release(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, opts: { keepScratch?: boolean } = {}): Promise<{ savedPatch: boolean }> {
    try {
      const marker = this.scratchKeepMarker(spec.ticketId);
      if (opts.keepScratch) {
        mkdirSync(path.dirname(marker), { recursive: true });
        writeFileSync(marker, `${new Date().toISOString()}\n`);
      } else {
        rmSync(marker, { force: true });
        this.dropNoCheckoutMark(spec.ticketId);
      }
      const result = await this.releaseCopy(spec, opts);
      this.releaseFailures.delete(spec.ticketId);
      return result;
    } catch (err) {
      // Kept for the next disk report, so a release that keeps failing shows up there and not only as a warn line (BOS-3062).
      this.releaseFailures.set(spec.ticketId, String((err as Error)?.message ?? err).slice(0, 300));
      throw err;
    }
  }

  /** Releases that failed and haven't worked since (BOS-3062). */
  private readonly releaseFailures = new Map<string, string>();

  /** BOS-3938: its presence keeps a released ticket's scratch past the 6-hour rule (a merged ticket still being watched). */
  private scratchKeepMarker = (ticketId: string) => path.join(this.root, "scratch-keep", ticketId);

  /** BOS-5007: a finished ticket's no-checkout folder falls under the quiet-hours rule again; its age is kept. */
  private dropNoCheckoutMark(ticketId: string) {
    const dir = this.scratchDir(ticketId);
    const mark = path.join(dir, NO_CHECKOUT_SCRATCH_MARK);
    if (!existsSync(mark)) return;
    const { atime, mtime } = statSync(dir);
    rmSync(mark, { force: true });
    utimesSync(dir, atime, mtime);
  }

  private async releaseCopy(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, opts: { keepScratch?: boolean } = {}): Promise<{ savedPatch: boolean }> {
    // A project with no code has no repo, copy or review copy to release (BOS-5007).
    if (![this.repoDir(spec.projectId), this.ticketDir(spec.ticketId), this.reviewDir(spec.ticketId)].some((d) => existsSync(d))) return { savedPatch: false };
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      const dir = this.ticketDir(spec.ticketId);
      // The reviewer's copy goes with the ticket; nothing in it is kept.
      const review = this.reviewDir(spec.ticketId);
      if (await this.hasCopy(review)) await this.clear(review, true);
      await this.gitCode(["update-ref", "-d", this.reviewRef(spec.ticketId)], { cwd: repo });
      if (!(await this.hasCopy(dir))) return { savedPatch: false };
      // An old-style copy is refused and reported (the next disk report names it), never deleted here (BOS-344).
      if (isOldStyleCopy(dir)) throw new PlainGitError(oldStyleCopyMessage(dir));
      // The branch is all that's kept of a clone, so it must reach the shared repo before the clone goes.
      await this.syncBranch(repo, dir, spec.ticketId);
      await this.git(["add", "-A"], { cwd: dir, repo });
      await this.showCommitted(repo, dir, "HEAD", { review: false });
      const diff = await this.git(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"], { cwd: dir, repo });
      let savedPatch = false;
      if (diff) {
        mkdirSync(path.dirname(this.patchFile(spec.ticketId)), { recursive: true });
        writeFileSync(this.patchFile(spec.ticketId), `${diff}\n`);
        savedPatch = true;
      }
      await this.clear(dir, true);
      // The ticket is done with its copy: its kept scratch goes with it (BOS-592), like the copy's own files.
      // The server confirms that by itself (a ticket done, or a week past), so a stray release can't remove it first.
      const scratch = this.scratchDir(spec.ticketId);
      if (!opts.keepScratch) {
        const staleReason = () => {
          const age = Date.now() - (statSync(scratch, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
          return age > RELEASED_SCRATCH_KEEP_MS ? "its work is released and the folder has been quiet" : null;
        };
        await removeStaleScratch(spec.ticketId, scratch, staleReason, (d) => this.clear(d));
      }
      // Turn checkpoints only matter while the ticket is being worked on.
      for (const c of await this.checkpoints(spec.projectId, spec.ticketId)) await this.git(["update-ref", "-d", c.ref], { cwd: repo });
      return { savedPatch };
    });
  }

  /**
   * The ticket's changes against its base: committed, uncommitted and untracked, honouring
   * .gitignore. A throwaway index is used, so the agent's own index is untouched.
   */
/**
   * One file of a ticket's work, for agents reading what another ticket produced (R77): from
   * its worktree when it has one here (uncommitted work included), else from its branch.
   */
  async readFile(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, file: string, maxBytes = 256 * 1024): Promise<{ text: string; truncated: boolean; from: "worktree" | "branch" }> {
    const rel = path.posix.normalize(file.replace(/\\/g, "/")).replace(/^\/+/, "");
    if (!rel || rel === "." || rel.startsWith("..") || rel.startsWith("-") || rel.includes("\0")) throw new Error("That isn't a path inside the repository.");
    const dir = this.ticketDir(spec.ticketId);
    let data: Buffer;
    let from: "worktree" | "branch";
    const inTree = path.resolve(dir, rel);
    // A symlink in the worktree mustn't lead outside it.
    // A file that can hold permissions is given as its branch has it, as in the review's diff (BOS-4417).
    const committed = isConfigPath(rel) || asLeft(dir)(rel);
    if (!committed && (await this.hasCopy(dir)) && inTree.startsWith(dir + path.sep) && existsSync(inTree) && realpathSync(inTree).startsWith(realpathSync(dir) + path.sep)) {
      data = readFileSync(inTree);
      from = "worktree";
    } else {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(repo)) throw new Error("This runner has no copy of that project's repo.");
      // Raw blob bytes: --no-textconv, so a diff driver named in the config can't run; the config is checked first too.
      await this.configGuard.check(path.join(repo, "config"));
      const { stdout } = await run("git", ["show", "--no-textconv", `${branchFor(spec.ticketId)}:${rel}`], { cwd: repo, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME, GIT_DIR: repo, ...SAFE_GIT_ENV } as NodeJS.ProcessEnv }).catch(() => {
        throw new Error(`There's no ${rel} on that ticket's branch.`);
      });
      data = stdout as unknown as Buffer;
      from = "branch";
    }
    if (data.includes(0)) throw new Error(`${rel} is a binary file.`);
    const truncated = data.length > maxBytes;
    return { text: data.subarray(0, maxBytes).toString("utf8"), truncated, from };
  }

  /**
   * An image the agent saved while working a ticket (a screenshot), for attaching to it: from the ticket's
   * worktree, its review copy, or the plain working folder of a ticket without a repo. A relative path is
   * taken from the first of those that has it; an absolute one must be inside one of them.
   */
  readImage(ticketId: string, file: string, maxBytes = 5 * 1024 * 1024): { base64: string; size: number } {
    if (!file || file.includes("\0")) throw new Error("Give the image's path.");
    // The kept scratch (BOSSMAN_SCRATCH) counts too: a screenshot a proof left there is still the ticket's own image.
    const dirs = [this.ticketDir(ticketId), this.reviewDir(ticketId), path.join(this.root, ticketId), this.scratchDir(ticketId)].filter((d) => existsSync(d)).map((d) => realpathSync(d));
    const candidates = path.isAbsolute(file) ? [path.resolve(file)] : dirs.map((d) => path.resolve(d, file));
    for (const c of candidates) {
      if (!existsSync(c)) continue;
      // A symlink mustn't lead out of the ticket's folders.
      const real = realpathSync(c);
      if (!dirs.some((d) => real.startsWith(d + path.sep))) continue;
      const size = statSync(real).size;
      if (size > maxBytes) throw new Error(`${file} is ${Math.ceil(size / 1024)} KB; images are limited to ${maxBytes / 1024 / 1024} MB.`);
      return { base64: readFileSync(real).toString("base64"), size };
    }
    throw new Error(`There's no ${file} in this ticket's working folder. Save the image there (a path relative to where you work) and try again.`);
  }

  /**
   * The base a review should be measured from (BOS-694): the merge-base of the ticket's head and a
   * freshly fetched origin/<baseRef>, the same split `git diff origin/<baseRef>...HEAD` uses, so a
   * branch that has merged main since it started shows only its own changes. Without a baseRef, or
   * when origin can't be reached, the recorded base stands: a stale diff's better than none.
   */
  private async reviewBase(repo: string, dir: string, head: string, recorded: string, baseRef: string | undefined, secrets: Record<string, string | undefined>): Promise<{ base: string; tip?: string; staleBase?: string }> {
    if (!baseRef) return { base: recorded };
    // BOS-2984: a fallback is said, not hidden. On 29 Nov one fell back silently and the recorded start (hours behind
    // the branch's real base) gave a test-only branch 120 of main's files, so 15+ tickets got a false same-files note.
    let step = "fetching origin";
    try {
      await this.fetchOrigin(repo, gitAuthEnv(secrets), this.fetchTimeoutMs);
      step = `reading origin/${baseRef}`;
      const tip = await this.git(["rev-parse", "--verify", `refs/remotes/origin/${baseRef}^{commit}`], { cwd: repo });
      // Where the branch split from main's current tip, however far main has moved since. Run in the
      // ticket's folder: a clone's own commits live in the clone, not the shared repo, which has only
      // tip (the clone sees it through its alternates).
      step = `finding the merge-base with origin/${baseRef}`;
      const base = await this.git(["merge-base", head, tip], { cwd: dir, repo });
      if (base) return { base, tip };
      return this.staleBase(recorded, `no merge-base with origin/${baseRef}`);
    } catch (err) {
      return this.staleBase(recorded, `${step} failed: ${firstLine(err)}`);
    }
  }

  private staleBase(recorded: string, why: string): { base: string; staleBase: string } {
    const staleBase = why.replace(/\s+/g, " ").trim().slice(0, 300);
    console.warn(`[runner] diff measured from the ticket's recorded start, not the default branch (BOS-2984): ${staleBase}`);
    return { base: recorded, staleBase };
  }

  async diff(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, maxBytes = 512 * 1024, baseRef?: string, secrets: Record<string, string | undefined> = {}, file?: string, pin?: { baseCommit: string; head: string }): Promise<WorkspaceDiff> {
    const repo = this.repoDir(spec.projectId);
    const dir = await this.reopen(spec);
    const recorded = await this.git(["config", "--get", `bossman.ticket-${spec.ticketId}.base`], { cwd: repo });
    const head = await this.git(["rev-parse", "HEAD"], { cwd: dir, repo });
    // BOS-4656: a later page of one review diff must stay on the base and head page 1 read. A moved branch is refused
    // here rather than served from another diff, so the reviewer starts again from page 1.
    if (pin && head !== pin.head) {
      throw new Error(`The branch moved since the first page of this diff (page 1 read ${pin.head.slice(0, 12)}, it is now ${head.slice(0, 12)}). Call review action diff again with no offset and no path to start again from the first page.`);
    }
    // Fetches under the repo lock, like every other git call that touches the shared refs.
    const { base: baseCommit, tip, staleBase, unsynced, dirty } = await this.withRepoLock(spec.projectId, async () => {
      await this.syncRepoUrl(repo, spec.repoUrl);
      // BOS-1544: a clone's commits reach the shared repo only by syncBranch, which otherwise runs at turn checkpoints, and
      // only on the ticket's own branch name. A check job opens its work area from the shared repo, so head must be there
      // now, not after the turn. When it isn't (the sync failed, or the copy's HEAD is on another branch or detached, as an
      // agent's `git switch` can leave it), the reason goes back with the diff instead of a check that dies with
      // "invalid reference".
      let unsynced: string | undefined;
      if (isClone(dir)) {
        const own = branchFor(spec.ticketId);
        let failed: string | undefined;
        await this.syncBranch(repo, dir, spec.ticketId).catch((err: unknown) => {
          // git's reason can be on any line of its stderr, so all of it, on one line.
          failed = String((err as Error)?.message ?? err).replace(/\s+/g, " ").trim().slice(0, 600);
        });
        if ((await this.gitCode(["cat-file", "-e", `${head}^{commit}`], { cwd: repo })).code !== 0) {
          const on = (await this.gitCode(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: dir, repo })).stdout;
          const why =
            on && on !== own
              ? `the copy is on branch ${on}, not the ticket's branch ${own}, and only ${own} is brought over (to fix: git branch -f ${own} HEAD && git switch ${own})`
              : !on
                ? `the copy's HEAD is detached, not on the ticket's branch ${own}, and only ${own} is brought over (to fix: git branch -f ${own} HEAD && git switch ${own})`
                : (failed ?? "the ticket's branch moved while it was being copied over; ask again");
          unsynced = `commit ${head.slice(0, 12)} isn't in the runner's shared repo: ${why}`;
        }
      }
      // BOS-4619: the merge's rule, read-only: diff() must never move the author's copy or touch its index/files.
      const dirty = await this.uncommittedReadOnly(repo, dir);
      // BOS-4656: a pinned page diffs exactly the base page 1 used: no fetch and no merge-base, which could drift
      // when main moves or a fetch fails. If that base commit is gone, refuse rather than serve another diff.
      if (pin) {
        if ((await this.gitCode(["cat-file", "-e", `${pin.baseCommit}^{commit}`], { cwd: dir, repo })).code !== 0) {
          throw new Error(`The base commit of this diff (${pin.baseCommit.slice(0, 12)}) can no longer be read, so this page cannot come from the same diff. Call review action diff again with no offset and no path to start again from the first page.`);
        }
        return { base: pin.baseCommit, unsynced, dirty };
      }
      return { ...(await this.reviewBase(repo, dir, head, recorded, baseRef, secrets)), unsynced, dirty };
    });
    // The tree is read from the same commit as head, before the slow steps: a commit landing
    // mid-diff must not leave head A tagged with B's tree (the check queue reuses passes by tree).
    const tree = await this.git(["rev-parse", `${head}^{tree}`], { cwd: dir, repo });
    // A fresh base can be far ahead of the recorded one; main's own commits aren't the ticket's work, so with a fetched
    // tip they are left out of its commit list.
    const log = await this.git(["log", "--format=%H%x09%s", `${baseCommit}..${head}`, ...(tip ? ["--not", tip] : [])], { cwd: dir, repo });
    const commits = log ? log.split("\n").map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) })) : [];
    const scratch = this.scratch(`${spec.ticketId}.diff`);
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    try {
      await this.git(["read-tree", head], { cwd: dir, env, repo });
      await this.addAllRetrying(dir, repo, env);
      await this.showCommitted(repo, dir, head, { env, review: true });
      // No external diff program or textconv driver: the diff is git's own (BOS-332).
      // No rename detection either (BOS-1100): git would fold a move into one `old => new` line, and the
      // owner-approval check matches exact paths, so a branch could move scripts/check-all.sh away (or move
      // and edit it in one commit) and merge without the owner's sign-off. With renames off, a move is a
      // delete of the old path plus an add of the new one, so both sides are named. Same rule as `--no-ext-diff`.
      const numstat = await this.git(["-c", "core.quotepath=false", "diff", "--cached", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", baseCommit], { cwd: dir, env, repo });
      const files = numstat
        ? numstat.split("\n").map((l) => {
            const [a, r, ...p] = l.split("\t");
            return { path: p.join("\t"), added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r) };
          })
        : [];
      // BOS-4661: --no-renames here too, so the patch agrees with the file list above (a rename is a delete plus
      // an add, each with its own section). core.quotepath=false keeps non-ASCII paths unquoted.
      const full = await this.git(["-c", "core.quotepath=false", "diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", ...(file ? [baseCommit, "--", file] : [baseCommit])], { cwd: dir, env, repo });
      // BOS-4661: a single changed file asked for by path uses the whole diff limit for its generated cap,
      // so a large lockfile or snapshot can still be read in full from the review tool.
      const composed = composeReviewDiff(full, maxBytes, file ? maxBytes : undefined);
      const { truncated, cutFiles } = composed;
      const mergedInto = tip && head !== recorded ? await this.landedOn(repo, dir, head, tip) : null;
      return {
        baseCommit,
        head,
        tree,
        commits,
        files,
        diff: composed.diff,
        truncated,
        ...(cutFiles.length ? { cutFiles } : {}),
        uncommitted: dirty ? { files: dirty.files, ...(dirty.foreign?.length ? { foreign: dirty.foreign } : {}) } : { files: [] },
        ...(unsynced ? { unsynced } : {}),
        ...(mergedInto ? { mergedInto } : {}),
        ...(staleBase ? { staleBase } : {}),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * BOS-1647: the commit on `tip` that brought `head` in, or null when head isn't inside tip. A merge commit's own
   * files come with it; a fast-forward (head is on tip's first-parent line) is head itself. Never throws: a git failure
   * reads as "not merged", which leaves the ticket to the normal merge path.
   */
  private async landedOn(repo: string, dir: string, head: string, tip: string): Promise<{ commit: string; files?: string[] } | null> {
    try {
      const opts = existsSync(path.join(dir, ".git")) ? { cwd: dir, repo } : { cwd: repo };
      if ((await this.gitCode(["merge-base", "--is-ancestor", head, tip], opts)).code !== 0) return null;
      if (head === tip) return { commit: head };
      const line = (await this.git(["rev-list", "--first-parent", "--ancestry-path", `${head}..${tip}`], opts)).split("\n").filter(Boolean);
      const first = line[line.length - 1];
      if (!first) return { commit: head };
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", first], opts)).split(" ").slice(1);
      // The first commit of the target's own line that holds head: a merge of the branch when head isn't its first parent.
      if (parents[0] === head || parents.length < 2) return { commit: head };
      const names = await this.git(["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", parents[0]!, first], opts);
      return { commit: first, files: names ? names.split("\n") : [] };
    } catch {
      return null;
    }
  }

  /** Private refs holding each ticket's turn checkpoints, oldest first. */
  checkpointPrefix = (ticketId: string) => `refs/bossman/checkpoints/${ticketId}/`;

  private async checkpoints(projectId: string, ticketId: string): Promise<Array<{ ref: string; n: number; commit: string; at: string; subject: string }>> {
    const out = await this.git(["for-each-ref", "--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)", this.checkpointPrefix(ticketId)], { cwd: this.repoDir(projectId) });
    return out
      ? out
          .split("\n")
          .map((l) => {
            const [ref, commit, at, ...subject] = l.split("\t") as [string, string, string, ...string[]];
            return { ref, n: Number(ref.slice(ref.lastIndexOf("/") + 1)), commit, at, subject: subject.join("\t") };
          })
          .sort((a, b) => a.n - b.n)
      : [];
  }

  /**
   * Records the worktree as it is now, tracked, uncommitted and untracked work alike (R39),
   * as a commit under the ticket's private checkpoint refs. A throwaway index and commit-tree
   * are used, so the agent's branch, index and working files are untouched. Nothing is
   * recorded when nothing changed since the last checkpoint.
   */
  async checkpoint(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, label: string, by?: string): Promise<{ turn: number; commit: string; files: number } | null> {
    const dir = this.ticketDir(spec.ticketId);
    if (!(await this.hasCopy(dir))) return null;
    // Before and after every turn, recorded or not (a commit can leave the files unchanged), so the
    // shared repo is never more than a turn behind a clone's branch. BOS-1544: even when recording fails (a file git
    // can't read, a lock), the branch is still synced, so one bad checkpoint can't leave the branch behind for good.
    const sync = () => (isClone(dir) ? this.withRepoLock(spec.projectId, () => this.syncBranch(this.repoDir(spec.projectId), dir, spec.ticketId)) : Promise.resolve());
    let made: Awaited<ReturnType<typeof this.recordCheckpoint>>;
    try {
      made = await this.recordCheckpoint(spec, dir, label, by);
    } catch (err) {
      await sync().catch(() => undefined);
      throw err;
    }
    await sync();
    return made;
  }

  private async recordCheckpoint(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, dir: string, label: string, by?: string) {
    const repo = this.repoDir(spec.projectId);
    const scratch = this.scratch(`${spec.ticketId}.checkpoint`);
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    try {
      await this.git(["read-tree", "HEAD"], { cwd: dir, env, repo });
      await this.addAllRetrying(dir, repo, env);
      await this.showCommitted(repo, dir, "HEAD", { env, review: false });
      const tree = await this.git(["write-tree"], { cwd: dir, env, repo });
      const list = await this.checkpoints(spec.projectId, spec.ticketId);
      const last = list[list.length - 1];
      const parent = last?.commit ?? (await this.git(["rev-parse", "HEAD"], { cwd: dir, repo }));
      if ((await this.git(["rev-parse", `${parent}^{tree}`], { cwd: dir, repo })) === tree) return null;
      const commit = await this.git(["commit-tree", tree, "-p", parent, "-m", `Boss Man checkpoint: ${label}`], { cwd: dir, env: this.authorEnv(by), repo });
      const turn = (last?.n ?? 0) + 1;
      await this.git(["update-ref", `${this.checkpointPrefix(spec.ticketId)}${String(turn).padStart(6, "0")}`, commit], { cwd: dir, repo });
      const files = await this.git(["diff", "--name-only", "--no-ext-diff", "--no-textconv", parent, commit], { cwd: dir, repo });
      return { turn, commit, files: files ? files.split("\n").length : 0 };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * What the agent's last turn that changed anything did: that turn's checkpoint against the
   * one before it (or the branch head it started from). Checkpoints taken before a run, which
   * catch changes made outside a turn, are never shown as a turn.
   */
  async lastTurnDiff(spec: Pick<WorkspaceSpec, "projectId" | "ticketId">, maxBytes = 512 * 1024): Promise<WorkspaceDiff> {
    const list = await this.checkpoints(spec.projectId, spec.ticketId);
    const to = list.filter((c) => c.subject.includes("after a turn")).pop();
    if (!to) throw new Error("No turn has changed anything yet.");
    const from = { commit: await this.git(["rev-parse", `${to.commit}^`], { cwd: this.repoDir(spec.projectId) }) };
    const cwd = this.repoDir(spec.projectId);
    const numstat = await this.git(["-c", "core.quotepath=false", "diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", from.commit, to.commit], { cwd });
    const files = numstat
      ? numstat.split("\n").map((l) => {
          const [a, r, ...p] = l.split("\t");
          return { path: p.join("\t"), added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r) };
        })
      : [];
    const full = await this.git(["-c", "core.quotepath=false", "diff", "--no-renames", "--no-ext-diff", "--no-textconv", from.commit, to.commit], { cwd });
    const composed = composeReviewDiff(full, maxBytes);
    return {
      baseCommit: from.commit,
      head: to.commit,
      commits: [],
      files,
      diff: composed.diff,
      truncated: composed.truncated,
      ...(composed.cutFiles.length ? { cutFiles: composed.cutFiles } : {}),
      turn: { number: to.n, at: to.at },
    };
  }

  /** Runs git and returns its exit code instead of throwing on a non-zero exit. */
  private async gitCode(args: string[], opts: { cwd?: string; env?: Record<string, string>; repo?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      return { code: 0, stdout: (await this.git(args, opts)) ?? "", stderr: "" };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string };
      if (typeof e.code !== "number") throw err;
      return { code: e.code, stdout: String(e.stdout ?? "").trim(), stderr: String(e.stderr ?? "").trim() };
    }
  }

  /**
   * Says whether the ticket's new migration numbers are free (BOS-219), against the default branch
   * and the other open branches. Read-only on the bare clone: nothing is checked out or run, and a
   * branch it can't read gives "couldn't say" rather than stopping the ticket.
   */
  async migrations(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, others: string[], secrets: Record<string, string | undefined> = {}): Promise<MigrationsResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(repo)) return { needed: null, reason: "This runner has no copy of the repository yet, so there was nothing to compare." };
      await this.syncRepoUrl(repo, spec.repoUrl);
      const dir = this.ticketDir(spec.ticketId);
      if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      // Fetch from the recorded address (BOS-332), never `origin` from config, which an agent can repoint to take the token.
      // A failed fetch isn't fatal: the check then reads the refs it already has, as before.
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs).catch(() => undefined);
      return checkMigrations((args) => this.gitCode(args, { cwd: repo }), repo, { branch: branchFor(spec.ticketId), target, others });
    });
  }

  /**
   * BOS-3327: a held branch whose only clash with the target is a database-update number is renumbered before review,
   * with the gate's own step (BOS-690). The target is merged into the branch and its new migration renumbered onto the
   * branch, then the result is committed onto the branch and pushed there (a fast-forward: the branch head is a parent),
   * so its journal is right before the author hands it in. A clash beyond update numbers is refused and nothing moves.
   */
  async adoptMerge(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, secrets: Record<string, string | undefined> = {}): Promise<AdoptMergeResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(path.join(repo, "HEAD"))) return { status: "refused", reason: "this runner has no copy of that project's repo." };
      await this.syncRepoUrl(repo, spec.repoUrl);
      const dir = this.ticketDir(spec.ticketId);
      if (await this.hasCopy(dir)) {
        const dirty = await this.uncommitted(repo, dir);
        if (dirty) return { status: "refused", reason: "the ticket's copy has uncommitted changes.", ...("files" in dirty ? { files: dirty.files } : {}) };
        if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      }
      const name = branchFor(spec.ticketId);
      const branch = `refs/heads/${name}`;
      // A held branch may already be on origin from an earlier release; take origin's copy when it is ahead of the shared repo's,
      // so a second release finds nothing left to do rather than rebuilding an already adopted merge.
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs).catch(() => undefined);
      const originRef = `refs/remotes/origin/${name}`;
      const revParse = async (ref: string) => {
        const r = await this.gitCode(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo });
        return r.code === 0 ? r.stdout.trim() : null;
      };
      const [originSha, localSha] = await Promise.all([revParse(originRef), revParse(branch)]);
      if (originSha && localSha && originSha !== localSha && (await this.gitCode(["merge-base", "--is-ancestor", localSha, originSha], { cwd: repo })).code === 0) {
        await this.git(["update-ref", branch, originSha], { cwd: repo });
      }
      // tryMerge already merges the target in and renumbers a clashing migration with the gate's step (BOS-690), or refuses it.
      const tried = await this.tryMerge(repo, branch, target, auth);
      if (tried.status === "already_merged") return { status: "none" };
      if (tried.status === "conflicts") return { status: "refused", reason: "a clash beyond the update numbers.", files: tried.files };
      if (tried.status !== "clean") return { status: "refused", reason: "the merge could not be built." };
      // No renumber: nothing to adopt, leave the branch as it is.
      if (!tried.renamed?.length) return { status: "none" };
      // The author's own copy must still be at the head the merge was built from, or we would push a branch the author
      // isn't on and then fail to move it (Rod/Dougal, BOS-3327). Fail closed before anything is committed or pushed.
      const clone = isClone(dir);
      if (clone && !(await this.copyAtHead(repo, dir, tried.branchSha))) return { status: "refused", reason: "the ticket's copy moved on while the merge was built.", files: [] };
      // Merge the target into the branch and commit: the branch head is the second parent, so the push is a fast-forward.
      const commit = await this.git(["commit-tree", tried.tree, "-p", tried.targetSha, "-p", tried.branchSha, "-m", "Merge main and renumber the database update\n\nBoss Man did this when the same-file hold lifted: main took this branch's update number, so the update was renumbered with the same SQL (BOS-3327)."], { cwd: repo, env: this.authorEnv() });
      const pushed = await this.pushOrigin(repo, commit, name, auth);
      if (pushed.code !== 0) throw new Error(`Couldn't push the renumbered branch: ${pushed.stderr.slice(0, 500)}`);
      // The shared repo's own copy of the branch moves too, so a check, a diff or a second release reads the renumbered head.
      await this.git(["update-ref", branch, commit], { cwd: repo });
      // And the author's own copy, or the next sync would force-fetch its old head back over this one.
      if (clone) await this.fastForwardCopy(repo, dir, tried.branchSha, commit);
      return { status: "adopted", commit, renamed: tried.renamed };
    });
  }

  /** Whether the ticket's clone is still parked on `sha` (its branch head), so a fast-forward of it is safe (BOS-3327). */
  private async copyAtHead(repo: string, dir: string, sha: string): Promise<boolean> {
    const head = await this.gitCode(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: dir, repo });
    return head.code === 0 && head.stdout === sha;
  }

  /**
   * BOS-3327: brings an adopted merge commit into the author's clone, which shares the shared repo's objects (so the commit
   * is already here). The caller has checked the clone is still at the old head the merge was built from, and the commit
   * descends from it, so this fast-forward loses nothing. Callers hold the repo lock.
   */
  private async fastForwardCopy(repo: string, dir: string, from: string, to: string) {
    if (!(await this.copyAtHead(repo, dir, from))) return;
    const r = await this.gitCode(["reset", "--hard", "--quiet", to], { cwd: dir, repo });
    if (r.code !== 0) throw new Error(`Couldn't move the ticket's copy to the renumbered head: ${r.stderr.slice(0, 300)}`);
  }

  /**
   * Runs the check (e.g. "pnpm test") of a merge that lands through a pull request (R47), on the branch commit about to be
   * merged: `commit` (the approved head), else the ticket's branch head. It runs as a queued check job does, in a fresh clone
   * and fenced where the runner can fence, never in the ticket's own copy: the agent writes that one, and code planted in a
   * git-ignored folder there (node_modules) would run in the check without showing in any diff (BOS-4700). Output is kept to
   * the last 8 KB. It runs without the company's secrets: a check shouldn't need them.
   */
  async verify(
    spec: Pick<WorkspaceSpec, "projectId" | "ticketId">,
    command: string,
    opts: { commit?: string; scanList?: string; timeoutMs?: number; queueMaxMs?: number } = {},
  ): Promise<VerifyResult> {
    const commit = await this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      const dir = this.ticketDir(spec.ticketId);
      if (existsSync(path.join(dir, ".git")) && isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      if (opts.commit) return opts.commit;
      const none = "That ticket has no workspace or branch on this runner.";
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error(none);
      return this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branchFor(spec.ticketId)}^{commit}`], { cwd: repo }).catch(() => {
        throw new Error(none);
      });
    });
    const { ok, exitCode, timedOut, output, ms } = await this.runCommitCheck({ projectId: spec.projectId, jobId: randomUUID(), commit }, command, opts.timeoutMs ?? VERIFY_TIMEOUT_MS, { scanList: opts.scanList, queueMaxMs: opts.queueMaxMs });
    return { ok, exitCode, timedOut, output, ms, fenced: !!this.jobFence && this.jobFence.level !== "unavailable", commit };
  }

  /**
   * The check line's secrets and private-details scan (BOS-979), run by the runner's OWN installed copy of the scanner
   * (BOSSMAN_SCAN_SCRIPT, set by the runner image; root-owned like check-slot.sh) before any of the branch's code runs.
   * The branch's scripts can't remove or weaken it, and the owner's list (scanList) goes to the scanner on its stdin
   * (BOS-1043): never a file, never in the check command's environment or its tree.
   * A runner without the scanner installed skips it (nothing to run). Returns the scanner's output when it blocks the change.
   */
  private async scanBeforeCheck(dir: string, projectId: string, scanList?: string): Promise<string | null> {
    const script = this.baseEnv.BOSSMAN_SCAN_SCRIPT;
    if (!script || !path.isAbsolute(script) || !existsSync(script)) return null;
    // The base is read from the shared repo's own refs (the branch can't move them), as a commit id.
    let base = "";
    for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
      base = await this.git(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: this.repoDir(projectId) }).catch(() => "");
      if (base) break;
    }
    if (!base) return "scan: couldn't find the base branch (origin/main) to compare with, so the change was not scanned";
    // BOS-1043: the list goes to the scanner on its stdin, never into a file: the runner and the agent sessions share /tmp
    // and a user, so a 0600 file there could still be read by an agent that polled for it.
    const env: NodeJS.ProcessEnv = { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME };
    const args = [script, base, ...(scanList ? ["--list-stdin"] : [])];
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
        resolve({ code, out: `${stdout}${stderr}`.trim() });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(scanList ? (scanList.endsWith("\n") ? scanList : `${scanList}\n`) : undefined);
    });
    if (r.code === 0) return null;
    return r.out || "scan: the secrets and private-details scan failed to run, so the change was not scanned";
  }

  private async runCheck(
    dir: string,
    command: string,
    timeoutMs: number,
    queueMaxMs: number,
    job: CheckJobRun,
    scan: { projectId: string; list?: string },
  ): Promise<VerifyResult> {
    const started = Date.now();
    const blocked = await this.scanBeforeCheck(dir, scan.projectId, scan.list);
    if (blocked) return { ok: false, exitCode: 1, timedOut: false, output: `${blocked}\ncheck stopped: the secrets and private-details scan found something, so the branch's own checks did not run.`, ms: Date.now() - started };
    const check = () => this.spawnCheck(dir, command, timeoutMs, queueMaxMs, job);
    return job.fence.wrap ? check() : this.outsideFence(check);
  }

  /**
   * Runs a server-queued check job (DR-003, BOS-316): a detached clone of exactly this commit, a process group the runner
   * owns, no lock files (the server holds the slots). Nothing here depends on an agent session. `cancel` is for the server only.
   * The check of a pull-request landing (verify, BOS-4700) runs here too, so no check runs in a copy an agent can write.
   */
  async runCommitCheck(
    spec: { projectId: string; jobId: string; commit: string },
    command: string,
    timeoutMs: number,
    hooks: { onOutput?: (tail: string) => void; onStart?: (cancel: () => void) => void; scanList?: string; limitsEnv?: Record<string, string>; queueMaxMs?: number } = {},
  ): Promise<VerifyResult> {
    if (!/^[0-9a-f-]{36}$/i.test(spec.jobId)) throw new Error("the job id isn't a UUID");
    const repo = this.repoDir(spec.projectId);
    const dir = path.join(this.root, "check-jobs", spec.jobId);
    const home = path.join(this.root, "check-jobs-home", spec.jobId);
    this.activeJobs.add(spec.jobId);
    try {
      await this.clear(dir, true);
      await this.withRepoLock(spec.projectId, async () => {
        mkdirSync(path.dirname(dir), { recursive: true });
        // BOS-1544: git's own "invalid reference" reads like a bad commit id; this says where it's missing and why.
        if ((await this.gitCode(["cat-file", "-e", `${spec.commit}^{commit}`], { cwd: repo })).code !== 0) {
          throw new Error(
            `The check couldn't start because the runner doesn't have this version of the code. The code is not at fault, so the check can simply be asked for again. Details: commit ${spec.commit.slice(0, 12)} isn't in this runner's shared repo (the ticket's copy wasn't synced there, or on a check worker the bundle didn't carry it).`,
          );
        }
        // A detached clone of exactly this commit (BOS-344), borrowing the shared repo's objects: the job writes only its own .git.
        await this.makeClone(repo, dir, spec.commit, null, true);
      });
      try {
        // BOS-1435: the machine's per-check caps (BOSSMAN_CHECK_THREADS / _MEMORY_MB), already bounded by checkLimitsEnv. The
        // job's environment is a whitelist built from the fence env, so they go there.
        const fence = this.jobFenceFor(repo, dir, home);
        Object.assign(fence.env, hooks.limitsEnv ?? {});
        return await this.runCheck(dir, command, timeoutMs, hooks.queueMaxMs ?? VERIFY_QUEUE_MAX_MS, { onOutput: hooks.onOutput, onStart: hooks.onStart, fence }, { projectId: spec.projectId, list: hooks.scanList });
      } finally {
        await this.clear(dir);
      }
    } finally {
      // The job's HOME/TMPDIR (whatever the tests left in it, and per-HOME caches) goes with the job.
      await this.clear(home);
      await this.clear(this.jobTmpDir(spec.jobId));
      this.activeJobs.delete(spec.jobId);
    }
  }

  /**
   * DR-060 part 2 (BOS-1436): the company runner packs a check job's commit for a check worker, which has no GitHub login.
   * The bundle carries the job's commit (under refs/bossman/bundle/<jobId>) and the runner's own origin/<main>, which
   * check-quick diffs against and the secrets scan reads. `haves` are commits the worker says it holds: those it really
   * has here become the `--not` base, so after the first (full) bundle the next ones are thin. When the worker already
   * has both tips git refuses an empty bundle, and the answer is `empty` with nothing uploaded. The temporary ref and
   * the file go in every case; `upload` streams the file to the server before this returns.
   */
  async makeCheckBundle(
    spec: { projectId: string; jobId: string; commit: string; haves: string[]; full: boolean },
    upload: (file: string, meta: { bytes: number; sha256: string }) => Promise<void>,
  ): Promise<CheckBundleMade> {
    if (!UUID_RE.test(spec.jobId)) throw new Error("the job id isn't a UUID");
    if (!SHA_RE.test(spec.commit)) throw new Error("the job's commit isn't a commit id");
    const repo = this.repoDir(spec.projectId);
    if (!existsSync(path.join(repo, "HEAD"))) throw new Error("this runner has no copy of the project's repo");
    await this.git(["rev-parse", "--verify", "--quiet", `${spec.commit}^{commit}`], { cwd: repo }).catch(() => {
      throw new Error(`commit ${spec.commit.slice(0, 12)} isn't in the runner's repo`);
    });
    const { mainRef, mainCommit } = await this.originMain(repo);
    const haves: string[] = [];
    if (!spec.full) {
      for (const h of [...new Set(spec.haves)].slice(0, CHECK_BUNDLE_MAX_HAVES)) {
        if (!SHA_RE.test(h)) continue;
        if ((await this.gitCode(["cat-file", "-e", `${h}^{commit}`], { cwd: repo })).code === 0) haves.push(h);
      }
    }
    const ref = `refs/bossman/bundle/${spec.jobId}`;
    const dir = this.scratch("bundle");
    const file = path.join(dir, `${spec.jobId}.bundle`);
    try {
      await this.git(["update-ref", ref, spec.commit], { cwd: repo });
      const r = await this.gitCode(["bundle", "create", "--quiet", file, ref, mainRef, ...(haves.length ? ["--not", ...haves] : [])], { cwd: repo });
      if (r.code !== 0) {
        // The worker already has every object: nothing to send. It checks for both tips itself before it runs.
        if (haves.length && /empty bundle/i.test(r.stderr)) return { bytes: 0, sha256: "", mainRef, mainCommit, empty: true };
        throw new Error(`git bundle create failed (exit ${r.code}): ${r.stderr.split("\n").filter(Boolean).pop() ?? ""}`);
      }
      const meta = await fileDigest(file);
      await upload(file, meta);
      return { ...meta, mainRef, mainCommit, empty: false };
    } finally {
      await this.gitCode(["update-ref", "-d", ref], { cwd: repo }).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The shared repo's origin/<default branch>: where origin/HEAD points, else main, else master. */
  private async originMain(repo: string): Promise<{ mainRef: string; mainCommit: string }> {
    const head = (await this.gitCode(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: repo })).stdout;
    for (const ref of [head, "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
      if (!ref || !/^refs\/remotes\/origin\/[A-Za-z0-9._/-]+$/.test(ref) || ref === "refs/remotes/origin/HEAD") continue;
      const c = await this.gitCode(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo });
      if (c.code === 0 && c.stdout) return { mainRef: ref, mainCommit: c.stdout };
    }
    throw new Error("the runner's repo has no origin/main (or origin/master) to send with the job");
  }

  /** A fresh folder for a downloaded bundle (BOS-1436); the caller removes it. */
  checkBundleScratch = () => this.scratch("bundle-in");

  /**
   * DR-060 part 2 (BOS-1436), on a check worker: takes a job's bundle into the project's bare repo (one per project,
   * made on the first job), so runCommitCheck then finds the commit as on the company runner. The bundle must hold
   * exactly the job's commit and the main the runner named; objects are fsck'd on the way in. `file` null means the
   * runner sent nothing because this repo already has both tips. `missing` says a thin bundle's base isn't here, so
   * the caller can ask for a full one.
   */
  async takeCheckBundle(
    spec: { projectId: string; jobId: string; commit: string; mainRef: string; mainCommit: string },
    file: string | null,
  ): Promise<{ ok: true } | { ok: false; missing: boolean; reason: string }> {
    if (!UUID_RE.test(spec.jobId) || !UUID_RE.test(spec.projectId)) return { ok: false, missing: false, reason: "the job or project id isn't a UUID" };
    if (!SHA_RE.test(spec.commit) || !SHA_RE.test(spec.mainCommit)) return { ok: false, missing: false, reason: "the job's commit isn't a commit id" };
    if (!/^refs\/remotes\/origin\/[A-Za-z0-9._/-]+$/.test(spec.mainRef) || spec.mainRef.includes("..")) return { ok: false, missing: false, reason: "the main ref isn't an origin branch" };
    const repo = this.repoDir(spec.projectId);
    const jobRef = `refs/bossman/jobs/${spec.jobId}`;
    return this.withRepoLock(spec.projectId, async () => {
      if (!existsSync(path.join(repo, "HEAD"))) {
        mkdirSync(path.dirname(repo), { recursive: true });
        await this.git(["init", "--bare", "--quiet", repo]);
      }
      if (file) {
        // No --quiet: git 2.39 then drops the "lacks these prerequisite commits" line this reads.
        const verify = await this.gitCode(["bundle", "verify", file], { cwd: repo });
        if (verify.code !== 0) {
          const missing = /lacks these prerequisite/i.test(verify.stderr);
          return { ok: false, missing, reason: missing ? "the bundle needs commits this worker doesn't have" : `the bundle didn't verify: ${lastLine(verify.stderr)}` };
        }
        const heads = new Map(
          (await this.git(["bundle", "list-heads", file], { cwd: repo }))
            .split("\n")
            .map((l) => l.trim().split(/\s+/))
            .filter((p) => p.length === 2)
            .map(([sha, name]) => [name, sha] as const),
        );
        // git leaves a tip out of a thin bundle when it is one of the `--not` commits (main unchanged since the last job,
        // or the same commit checked again), so a head may be absent; one that is there must be the one named.
        const tips = [
          { name: `refs/bossman/bundle/${spec.jobId}`, to: jobRef, commit: spec.commit },
          { name: spec.mainRef, to: spec.mainRef, commit: spec.mainCommit },
        ];
        if (tips.some((t) => heads.has(t.name) && heads.get(t.name) !== t.commit) || !tips.some((t) => heads.has(t.name))) {
          return { ok: false, missing: false, reason: "the bundle doesn't hold the job's commit and main" };
        }
        const specs = tips.filter((t) => heads.has(t.name)).map((t) => `+${t.name}:${t.to}`);
        const fetched = await this.gitCode(["-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", file, ...specs], { cwd: repo });
        if (fetched.code !== 0) return { ok: false, missing: /prerequisite|missing/i.test(fetched.stderr), reason: `fetching the bundle failed: ${lastLine(fetched.stderr)}` };
      }
      // Tips not in the bundle (or no bundle at all: the worker had both) must already be here.
      for (const c of [spec.commit, spec.mainCommit]) {
        if ((await this.gitCode(["cat-file", "-e", `${c}^{commit}`], { cwd: repo })).code !== 0) return { ok: false, missing: true, reason: "the runner sent no bundle, but this worker lacks the commit" };
      }
      await this.git(["update-ref", jobRef, spec.commit], { cwd: repo });
      await this.git(["update-ref", spec.mainRef, spec.mainCommit], { cwd: repo });
      if ((await this.git(["rev-parse", "--verify", "--quiet", `${jobRef}^{commit}`], { cwd: repo })) !== spec.commit) return { ok: false, missing: false, reason: "the job's commit didn't arrive" };
      // check-quick and the secrets scan look for origin/main or origin/HEAD.
      await this.git(["symbolic-ref", "refs/remotes/origin/HEAD", spec.mainRef], { cwd: repo });
      await this.pruneJobRefs(repo, spec.jobId);
      return { ok: true };
    });
  }

  /** Keeps the newest CHECK_BUNDLE_KEEP_JOBS job refs (and the current job's), so the repo's haves stay recent and it doesn't grow forever. */
  private async pruneJobRefs(repo: string, keep: string) {
    const refs = (await this.git(["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/bossman/jobs/"], { cwd: repo })).split("\n").filter(Boolean);
    const old = refs.filter((r) => !r.endsWith(`/${keep}`)).slice(CHECK_BUNDLE_KEEP_JOBS - 1);
    for (const r of old) await this.gitCode(["update-ref", "-d", r], { cwd: repo });
    if (old.length) await this.gitCode(["gc", "--auto", "--quiet"], { cwd: repo });
  }

  /**
   * What a check worker tells the server it holds, per project (BOS-1436): the tips of its recent job refs and its
   * origin branches, newest first, at most CHECK_BUNDLE_MAX_HAVES. The runner uses them as the next bundle's base.
   */
  async checkBundleHaves(): Promise<Array<{ projectId: string; haves: string[] }>> {
    const root = this.reposRoot();
    if (!existsSync(root)) return [];
    const out: Array<{ projectId: string; haves: string[] }> = [];
    for (const name of readdirSync(root)) {
      const projectId = name.replace(/\.git$/, "");
      if (!name.endsWith(".git") || !UUID_RE.test(projectId) || !existsSync(path.join(root, name, "HEAD"))) continue;
      const list = await this.gitCode(["for-each-ref", "--sort=-committerdate", "--format=%(objectname)", "refs/remotes/origin/", "refs/bossman/jobs/"], { cwd: this.repoDir(projectId) });
      const haves = [...new Set(list.stdout.split("\n").filter((s) => SHA_RE.test(s)))].slice(0, CHECK_BUNDLE_MAX_HAVES);
      if (haves.length) out.push({ projectId, haves });
    }
    return out;
  }

  /** Job ids whose folders belong to a check running in this process: the start-up sweep leaves them alone. */
  private readonly activeJobs = new Set<string>();

  /**
   * A job's TMPDIR (BOS-1087): short, so a Unix socket made under it (headless Chromium's, a test's) fits in 107 bytes.
   * It sits beside check-jobs-home, not inside the job's home, and goes with the job; the start-up sweep takes leftovers.
   */
  private jobTmpDir = (jobId: string) => path.join(this.root, "jt", shortTmpName(jobId));

  /**
   * The environment, and fence where the runner can fence, for one job, like an agent session's: the job's folder, its own home
   * and temp folder, the pnpm store, and the shared repo, read-only. The runner's token, data folder and
   * other tickets' copies are outside the fence. On a runner that can't fence, the job still gets its own HOME/TMPDIR and the
   * pnpm store on the workspaces volume (BOS-655), so its install doesn't fill the root disk under the runner's HOME; only the
   * file fence is missing (the same fallback sessions have).
   */
  /** NODE_PATH and PLAYWRIGHT_BROWSERS_PATH from the runner's own env, for a check that runs the real-browser web tests. */
  private browserToolEnv(): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.baseEnv.NODE_PATH) out.NODE_PATH = this.baseEnv.NODE_PATH;
    if (this.baseEnv.PLAYWRIGHT_BROWSERS_PATH) out.PLAYWRIGHT_BROWSERS_PATH = this.baseEnv.PLAYWRIGHT_BROWSERS_PATH;
    return out;
  }

  /** The folders behind browserToolEnv that exist, to grant read-only inside a fence. */
  private browserToolDirs(): string[] {
    return [...(this.baseEnv.NODE_PATH ?? "").split(":"), this.baseEnv.PLAYWRIGHT_BROWSERS_PATH ?? ""].filter((d) => d && path.isAbsolute(d) && existsSync(d));
  }

  private jobFenceFor(repo: string, dir: string, home: string): { env: Record<string, string>; wrap?: (bin: string, args: string[]) => { bin: string; args: string[] } } {
    const tmp = this.jobTmpDir(path.basename(home));
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    // BOS-1095: the temp folder used to sit inside home, so making it made home too. Now it sits apart (BOS-1087), so make home itself.
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = { HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config"), BOSSMAN_CHECK_STORE: "off", GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null", GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false", GIT_CONFIG_KEY_2: "gc.auto", GIT_CONFIG_VALUE_2: "0" };
    const readWrite: string[] = [];
    if (this.jobFence?.pnpmStore) {
      mkdirSync(this.jobFence.pnpmStore, { recursive: true });
      Object.assign(env, storeEnv(this.jobFence.pnpmStore, this.baseEnv));
      readWrite.push(this.jobFence.pnpmStore);
    }
    // BOS-1095: the web tests find Playwright through NODE_PATH (a global npm tool) and its browsers through
    // PLAYWRIGHT_BROWSERS_PATH. The job used to get neither, so those tests skipped ("Cannot find module 'playwright'").
    Object.assign(env, this.browserToolEnv());
    if (!this.jobFence || this.jobFence.level === "unavailable") return { env };
    const pathDirs = (this.baseEnv.PATH ?? "").split(":").filter((d) => d && existsSync(d));
    const readOnly = [...pathDirs, ...this.browserToolDirs()];
    // BOS-1039: a PATH entry is often a folder of links (npm's bin/ holds opencode -> ../lib/node_modules/opencode-ai/bin/...).
    // Landlock checks the real file, so a grant on the link's folder alone leaves the binary unreadable and a check that runs
    // a fenced agent fails with "permission denied". Grant the real folder of each agent binary found on PATH, read-only.
    for (const name of ["opencode", "claude", "codex"]) {
      for (const d of pathDirs) {
        try {
          const real = realpathSync(path.join(d, name));
          if (statSync(real).isFile()) {
            readOnly.push(path.dirname(real));
            break;
          }
        } catch {
          // not in this folder
        }
      }
    }
    // BOS-805: the job waits in the shared check line, so it may write the queue folder and read the gate folder (slot count).
    if (this.coordDir) {
      const grant = checkQueueGrant(this.coordDir);
      readWrite.push(grant.readWrite);
      readOnly.push(grant.readOnly);
    }
    // WebKit's media temp folder (BOS-3846): a web test that plays video in WebKit needs it.
    readWrite.push(...webkitMediaGrant());
    const rules = fenceProfile({ cwd: dir, home, tmp, repo: repoGrant(repo), readOnly, readWrite });
    return { env, wrap: (bin, args) => fencedCommand(rules, bin, args) };
  }

  /**
   * One check command in a check job's folder: its own process group, output kept to the last 8 KB, in the job's fence (BOS-316).
   */
  private spawnCheck(dir: string, command: string, timeoutMs: number, queueMaxMs: number, job: CheckJobRun): Promise<VerifyResult> {
    const started = Date.now();
    return new Promise<VerifyResult>((resolve) => {
      // BOSSMAN_MERGE_CHECK: scripts/check-all.sh lets the merge check take the shared lock ahead of agents' hand-run checks.
      // A server-queued job (DR-003) takes no lock at all: the server holds the slots (BOSSMAN_CHECK_NO_LOCK).
      // job.fence.env names the shared pnpm store (BOS-568), on a runner that can't fence too: without it pnpm starts a new
      // one in HOME for every install, on the root disk. Never this.pnpmStore (the gate's).
      // BOS-805: a job also takes a runner slot from the same coord dir (the server's slot orders jobs, the runner's slots are the
      // machine's real limit, shared with hand-run checks and the vitest guard). Only the lock, the slot count (proof) and the
      // runner's slot script are passed on: the job keeps its own result store ("off" in its fence env).
      const queueEnv = this.coordDir ? checkQueueEnv(this.coordDir, this.baseEnv.BOSSMAN_CHECK_SLOT) : null;
      const jobTakesSlot = !!queueEnv?.BOSSMAN_CHECK_SLOT && existsSync(path.join(dir, "scripts", "check-all.sh"));
      const jobQueueEnv = jobTakesSlot && queueEnv ? { CHECK_ALL_LOCK: queueEnv.CHECK_ALL_LOCK, CHECK_ALL_PAIR_PROOF: queueEnv.CHECK_ALL_PAIR_PROOF, BOSSMAN_CHECK_SLOT: queueEnv.BOSSMAN_CHECK_SLOT } : { BOSSMAN_CHECK_NO_LOCK: "1" };
      let env = { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME, CI: "1", BOSSMAN_MERGE_CHECK: "1", ...this.browserToolEnv(), ...jobQueueEnv, ...job.fence.env } as NodeJS.ProcessEnv;
      // BOS-614: a tree that takes part in the check line (it has scripts/check-all.sh) waits for its slot through the runner's
      // own check-slot.sh, not through the branch's copy of the queue rules: a branch based on older main brought older rules,
      // and old and new waiters jammed with both slots free. Inside, the branch's script gets a private lock and goes straight on.
      // The slot is then held for the whole command (light steps too); that costs a minute, a jammed line cost hours.
      // A job does the same (BOS-805) unless it has no slot script or coord dir: then it runs with BOSSMAN_CHECK_NO_LOCK as before.
      const inner = jobTakesSlot ? 'bash "$BOSSMAN_CHECK_SLOT" sh -c "$0"' : 'sh -c "$0"';
      // Own process group, so a timeout can take down pnpm, tsc, vitest and their workers, not just the shell.
      // The check starts with default HUP/INT/TERM handling: a server started with those ignored would pass that on, and a shell can't undo it
      // (so check-all's own signal trap and its tests never fire). env --default-signal needs GNU coreutils; without it the command runs as before.
      // Inside the fence this wrapper runs as the fenced command, so both paths get it.
      const sigScript = `if env --default-signal=HUP,INT,TERM true 2>/dev/null; then exec env --default-signal=HUP,INT,TERM ${inner}; fi; exec ${inner}`;
      let launch = job.fence.wrap ? job.fence.wrap("sh", ["-c", sigScript, command]) : { bin: "sh", args: ["-c", sigScript, command] };
      // BOS-3867: a server-queued job runs in its own lane of CPUs (check workers), so it and every process it starts can
      // use no more than that lane, and BOSSMAN_CHECK_THREADS (what vitest, tsc and the web build size themselves to) is the lane's width.
      const lane = this.cpuLanes ? this.cpuLanes.acquire(path.basename(dir), Number(env.BOSSMAN_CHECK_THREADS) || undefined) : null;
      if (lane) {
        env = { ...env, BOSSMAN_CHECK_THREADS: String(lane.threads) };
        launch = withCpuLane(launch, lane.cpus);
      }
      const noCore = withoutCoreDumps(launch);
      const child = spawn(noCore.bin, noCore.args, {
        cwd: dir,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
      trackCheckGroup(child.pid, path.basename(dir)); // BOS-3509: the CPU sampler adds up this check's process group
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          // group already gone
        }
      };
      job.onStart?.(() => {
        timedOut = true;
        killGroup("SIGTERM");
        hardKill = setTimeout(() => finish(null), VERIFY_KILL_GRACE_MS);
      });
      let tail = "";
      // While check-all.sh waits in its queue the clock is the (long) queue limit; it restarts at the full timeout once the checks really begin.
      // The queue limit is a no-progress limit (BOS-370): it restarts whenever the printed place changes.
      let queued = false;
      let slotTaken = false;
      let slotTakenAt = started;
      let lastPlace = "";
      // BOS-1228: a queued job also keeps the start and the end of the whole log (middle cut once it is too big), for check_log.
      let logHead = "";
      let logRest = "";
      let logCut = 0;
      const keepLog = (chunk: string) => {
        const toHead = Math.max(0, FULL_LOG_HEAD - logHead.length);
        logHead += chunk.slice(0, toHead);
        logRest += chunk.slice(toHead);
        const room = FULL_LOG_MAX - FULL_LOG_HEAD - 200;
        if (logRest.length > room * 1.2) {
          logCut += logRest.length - room;
          logRest = logRest.slice(-room);
        }
      };
      const stageTracker = createStageTracker(started);
      const stepWatch = createStepWatch();
      const onData = (chunk: string) => {
        const stepFinished = stepWatch.feed(chunk);
        keepLog(chunk);
        stageTracker.feed(chunk, Date.now());
        tail = (tail + chunk).slice(-8192);
        job.onOutput?.(tail);
        if (!slotTaken && tail.includes(CHECK_STARTED_MARKER)) {
          slotTaken = true;
          slotTakenAt = Date.now();
          arm(timeoutMs);
        } else if ((slotTaken || !queued) && stepFinished) {
          // BOS-2877 / BOS-4461: a finished step restarts the clock (up to the hard cap), so a slow host is not mistaken for a stuck check.
          const left = stepLimitMs({ now: Date.now(), slotTakenAt, limitMs: timeoutMs });
          arm(Math.max(left, 1));
        } else if (!slotTaken && tail.includes(CHECK_QUEUED_MARKER)) {
          const place = [...chunk.matchAll(/waiting for a free check slot \(place (\d+) of/g)].pop()?.[1] ?? "";
          if (!queued || (place && place !== lastPlace)) arm(queueMaxMs);
          queued = true;
          if (place) lastPlace = place;
        }
      };
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      let timedOut = false;
      let finished = false;
      let hardKill: NodeJS.Timeout | undefined;
      const finish = (exitCode: number | null) => {
        if (finished) return;
        finished = true;
        lane?.release();
        untrackCheckGroup(child.pid);
        clearTimeout(timer);
        clearTimeout(hardKill);
        killGroup("SIGKILL"); // strays left behind by a check that has already exited
        // Only a log that is going to be kept is cut and redacted (a pass is not stored); a stop by the server adds its own line after.
        const fullLog = !(exitCode === 0 && !timedOut) ? prepareFullLog(logHead + (logCut ? `\n[... ${logCut} characters cut from the middle of the log ...]\n` : "") + logRest).log : undefined;
        const tracked = stageTracker.result();
        resolve({ ok: !timedOut && exitCode === 0, exitCode: timedOut ? null : exitCode, timedOut, output: tail, ms: Date.now() - started, ...(fullLog !== undefined ? { fullLog } : {}), stages: tracked.stages, ranFull: tracked.full, ...(tracked.squeeze.length ? { squeeze: tracked.squeeze } : {}) });
      };
      let timer: NodeJS.Timeout;
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          killGroup("SIGTERM");
          hardKill = setTimeout(() => finish(null), VERIFY_KILL_GRACE_MS);
        }, ms);
      };
      arm(timeoutMs);
      child.on("error", (err) => {
        tail += String(err.message);
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }

  /**
   * Merges the ticket's branch into a named target without any working tree (R46). The merge is
   * tried with merge-tree (exit codes, never output text); a clean result becomes a merge
   * commit pushed to the target. Nothing is cleaned or reset, so files outside the ticket's
   * worktree can't be touched. If the target moved meanwhile, the push is rejected and the
   * merge is tried once more.
   */
  async merge(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, message: string, secrets: Record<string, string | undefined> = {}, phase: MergePhase | null = null, pin?: string, expectTree?: string, scanList?: string): Promise<MergeResult> {
    if (phase?.phase === "publish" || phase?.phase === "unpublish") return this.ciPublish(spec, secrets, phase, scanList);
    if (phase) return this.mergePhase(spec, target, message, secrets, phase, pin);
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      await this.syncRepoUrl(repo, spec.repoUrl);
      const dir = this.ticketDir(spec.ticketId);
      const branch = `refs/heads/${branchFor(spec.ticketId)}`;
      if (await this.hasCopy(dir)) {
        const dirty = await this.uncommitted(repo, dir);
        if (dirty) return dirty;
        if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const tried = await this.tryMerge(repo, branch, target, auth);
        if (tried.status !== "clean") return tried;
        const moved = pinMoved(tried.branchSha, pin);
        if (moved) return moved;
        const { tree, targetSha, branchSha } = tried;
        // The git host's CI passed this tree (BOS-1070): anything else would land untested by it.
        if (expectTree && tree !== expectTree) return { status: "main_moved" };
        // Drizzle silently skips a migration whose "when" isn't later than the newest applied one (BOS-360): read both journals, nothing is checked out.
        const gitIn = (args: string[]) => this.gitCode(args, { cwd: repo });
        const problems = journalProblems(await journalAt(gitIn, targetSha), await journalAt(gitIn, tree), Date.now(), target);
        if (problems.length) return { status: "migration_journal" as const, problems };
        const who = this.authorEnv();
        const commit = await this.git(["commit-tree", tree, "-p", targetSha, "-p", branchSha, "-m", message], { cwd: repo, env: who });
        const pushed = await this.pushOrigin(repo, commit, target, auth);
        if (pushed.code === 0) return { status: "merged", commit, ...(tried.renamed ? { renamed: tried.renamed } : {}) };
        if (attempt === 1) throw new Error(`Couldn't push the merge to ${target}: ${pushed.stderr.slice(0, 500)}`);
      }
      throw new Error("unreachable");
    });
  }

  /**
   * Server-queued merge checks (DR-003, BOS-316) split the merge in two. "prepare" builds the merge commit and keeps it under a
   * ref so the queued check can open exactly that commit; nothing is pushed. "finish" pushes the checked commit only if the merge
   * of the branch and the target's current tip still has the checked tree; otherwise main_moved, and the server prepares again.
   */
  private async mergePhase(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, message: string, secrets: Record<string, string | undefined>, phase: MergeStep, pin?: string): Promise<MergeResult> {
    const auth = gitAuthEnv(secrets);
    // Merge train (BOS-1366): prepare stacks on a given base; finish refuses unless main's tip is exactly the expected base.
    const base = phase.phase === "prepare" ? phase.base : phase.expectBase;
    const repo = this.repoDir(spec.projectId);
    const branch = `refs/heads/${branchFor(spec.ticketId)}`;
    const keep = `refs/bossman/merge/${spec.ticketId}`;
    return this.withRepoLock(spec.projectId, async (): Promise<MergeResult> => {
      await this.syncRepoUrl(repo, spec.repoUrl);
      const ticketDir = this.ticketDir(spec.ticketId);
      if (await this.hasCopy(ticketDir)) {
        const dirty = await this.uncommitted(repo, ticketDir);
        if (dirty) return dirty;
        // Both phases sync: finish then sees a commit made since prepare as a changed tree (main_moved).
        if (isClone(ticketDir)) await this.syncBranch(repo, ticketDir, spec.ticketId);
      }
      // finish with expectBase: tryMerge's own fetch tells whether main is still at that base; anything else is main_moved
      // and nothing is pushed. With the tip equal to the base, the checked commit's parents match, so it is pushed itself.
      const tried = await this.tryMerge(repo, branch, target, auth, base ? { base, exact: phase.phase === "finish" } : undefined);
      if (tried.status !== "clean") return tried;
      // BOS-1413: both phases refuse a branch that is not at the head the reviews covered, before anything is kept or pushed.
      const moved = pinMoved(tried.branchSha, pin);
      if (moved) return moved;
      const gitIn = (args: string[]) => this.gitCode(args, { cwd: repo });
      const problems = journalProblems(await journalAt(gitIn, tried.targetSha), await journalAt(gitIn, tried.tree), Date.now(), target);
      if (problems.length) return { status: "migration_journal" as const, problems };
      if (phase.phase === "prepare") {
        // BOS-1820: the gate asks, for a merge whose check still waits, whether a pass of the earlier merge could be carried onto
        // this one by finish's rule. Read-only. A diff that fails counts as "can't carry" (the gate rebuilds, the safe side).
        const from = phase.carryFrom;
        const carry = from && from.tree !== tried.tree
          ? await this.carryAcross(repo, from, tried).then(
              (c) => (c.ok ? { ok: true as const } : { ok: false as const, why: c.why, ...(c.files ? { files: c.files.slice(0, 30) } : {}) }),
              (err: Error) => ({ ok: false as const, why: `the carry check failed: ${err.message.slice(0, 200)}` }),
            )
          : undefined;
        const commit = await this.git(["commit-tree", tried.tree, "-p", tried.targetSha, "-p", tried.branchSha, "-m", message], { cwd: repo, env: this.authorEnv() });
        // With carryFrom the gate moves to the new merge only when the carry is refused; otherwise the earlier merge stays the
        // one queued and published for CI, so the keep ref (which "publish" insists on) stays on it.
        if (!from || carry?.ok === false) await this.git(["update-ref", keep, commit], { cwd: repo });
        return { status: "prepared", commit, tree: tried.tree, targetSha: tried.targetSha, branchSha: tried.branchSha, ...(tried.renamed ? { renamed: tried.renamed } : {}), ...(carry ? { carry } : {}) };
      }
      // The target moved to something whose merge differs from what was checked: check again, unless the passed merge may be
      // carried across the move (BOS-1762).
      if (tried.tree !== phase.tree) {
        if (!phase.carry) return { status: "main_moved" };
        const carry = await this.carryAcross(repo, phase, tried);
        if (!carry.ok) return { status: "main_moved", notCarried: { why: carry.why, ...(carry.files ? { files: carry.files.slice(0, 30) } : {}) } };
        const toPush = await this.git(["commit-tree", tried.tree, "-p", tried.targetSha, "-p", tried.branchSha, "-m", message], { cwd: repo, env: this.authorEnv() });
        const pushed = await this.pushOrigin(repo, toPush, target, auth);
        if (pushed.code !== 0) {
          // A push by URL doesn't move origin's tracking ref, so fetch to tell a race from a push refused for good.
          await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
          const again = await this.git(["rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`], { cwd: repo });
          if (again === tried.targetSha) throw new Error(`Couldn't push the merge to ${target}: ${pushed.stderr.slice(0, 500)}`);
          // Lost a race with another landing: the same tested merge may be tried on the newer tip without preparing again.
          return { status: "main_moved", carryEligible: true };
        }
        await this.git(["update-ref", "-d", keep], { cwd: repo }).catch(() => undefined);
        return { status: "merged", commit: toPush, checked: { sha: phase.commit, tree: phase.tree, ms: 0 }, carried: carry.carried };
      }
      // Same tree. The checked commit itself if its parents are still current; otherwise a new commit with the same tree.
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", phase.commit], { cwd: repo })).split(" ").slice(1);
      const same = parents[0] === tried.targetSha && parents[1] === tried.branchSha;
      const toPush = same ? phase.commit : await this.git(["commit-tree", tried.tree, "-p", tried.targetSha, "-p", tried.branchSha, "-m", message], { cwd: repo, env: this.authorEnv() });
      const pushed = await this.pushOrigin(repo, toPush, target, auth);
      if (pushed.code !== 0) {
        // Rejected: the target moved again (try once more) or the push is refused for good (the next prepare would say so).
        const again = await this.git(["rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`], { cwd: repo });
        if (again === tried.targetSha) throw new Error(`Couldn't push the merge to ${target}: ${pushed.stderr.slice(0, 500)}`);
        return { status: "main_moved" };
      }
      await this.git(["update-ref", "-d", keep], { cwd: repo }).catch(() => undefined);
      return { status: "merged", commit: toPush, checked: { sha: phase.commit, tree: tried.tree, ms: 0 }, ...(tried.renamed ? { renamed: tried.renamed } : {}) };
    });
  }

  /**
   * BOS-1762: whether the passed merge `phase.commit` (built on the tested base, its first parent) may land as the new merge
   * `tried` on main's newer tip without being tested again. The branch must be the one tested, nothing renumbered, main only
   * moved forward, and merge-carry.ts's rule must hold for the three file lists. Read-only.
   */
  private async carryAcross(repo: string, phase: { commit: string; tree: string }, tried: { tree: string; targetSha: string; branchSha: string; renamed?: unknown[] }): Promise<{ ok: true; carried: MergeCarried } | { ok: false; why: string; files?: string[] }> {
    const [testedBase, testedBranch] = (await this.git(["rev-list", "--parents", "-n", "1", phase.commit], { cwd: repo })).split(" ").slice(1);
    if (!testedBase || testedBranch !== tried.branchSha) return { ok: false, why: "the branch is not the one that was tested" };
    if (tried.renamed?.length) return { ok: false, why: "the merge renumbers a migration" };
    const forward = await this.gitCode(["merge-base", "--is-ancestor", testedBase, tried.targetSha], { cwd: repo });
    if (forward.code !== 0) return { ok: false, why: "main did not move forward from the tested base" };
    // A diff git couldn't make must never read as "no files": that would carry anything.
    const names = async (a: string, b: string) => {
      const r = await this.gitCode(["diff", "--no-renames", "--name-only", "-z", a, b], { cwd: repo });
      if (r.code !== 0) throw new Error(`git diff failed (exit ${r.code}): ${r.stderr.slice(0, 300)}`);
      return nameList(r.stdout);
    };
    const mine = await names(testedBase, phase.commit);
    const theirs = await names(testedBase, tried.targetSha);
    const drift = await names(phase.tree, tried.tree);
    const v = carryVerdict({ mine, theirs, drift });
    if (!v.ok) return v;
    const commits = Number(await this.git(["rev-list", "--count", `${testedBase}..${tried.targetSha}`], { cwd: repo }));
    return { ok: true, carried: { from: testedBase, to: tried.targetSha, commits, files: theirs.length } };
  }

  /**
   * The merge gate's CI publish (BOS-1070). "publish" force-pushes a commit "prepare" built (kept under refs/bossman/merge/<id>)
   * to origin's bossman-ci/<id>, so the git host's CI runs on exactly what would land; a commit with no .github/workflows has
   * no CI to run, so nothing is pushed and the server is told. "unpublish" deletes that branch once the merge is done.
   * Neither records a refs/remotes/origin ref (unlike pushOrigin): the branch is the host's, not a ticket's.
   */
  private async ciPublish(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, secrets: Record<string, string | undefined>, phase: { phase: "publish"; commit: string; mainWorkflows?: boolean } | { phase: "unpublish" }, scanList?: string): Promise<MergeResult> {
    const auth = gitAuthEnv(ciPushSecrets(secrets));
    const repo = this.repoDir(spec.projectId);
    const branch = ciBranchFor(spec.ticketId);
    return this.withRepoLock(spec.projectId, async (): Promise<MergeResult> => {
      await this.syncRepoUrl(repo, spec.repoUrl);
      const url = await this.remoteUrl(repo);
      if (phase.phase === "unpublish") {
        const r = await this.gitCode(["push", "--quiet", url, `:refs/heads/${branch}`], { cwd: repo, env: auth });
        // Never published, or already deleted: nothing to do.
        if (r.code !== 0 && !/remote ref does not exist|unable to delete/i.test(r.stderr)) throw new Error(`Couldn't delete ${branch} on origin: ${r.stderr.slice(0, 500)}`);
        // A fetch since publishing copied it into the agents' view; it goes from there too.
        await this.git(["update-ref", "-d", `refs/remotes/origin/${branch}`], { cwd: repo }).catch(() => undefined);
        return { status: "unpublished", branch };
      }
      // Only the commit this ticket's prepare built: never an arbitrary sha from the request.
      const kept = await this.git(["rev-parse", "--verify", "--quiet", `refs/bossman/merge/${spec.ticketId}^{commit}`], { cwd: repo }).catch(() => "");
      if (kept !== phase.commit) throw new Error(`The commit to publish (${phase.commit.slice(0, 12)}) isn't the one this ticket's merge prepared; prepare it again.`);
      // BOS-2300: the early (before-review) run of a branch that edits workflows. GitHub runs the workflow files of the pushed
      // commit with its token, so the files pushed are main's (the merge commit's first parent), never the branch's. The code
      // is the branch's; the workflow edit itself is first run by the gate after the reviews.
      let commit = phase.commit;
      if (phase.mainWorkflows) commit = await this.withMainWorkflows(repo, phase.commit);
      const workflows = await this.gitCode(["ls-tree", "--name-only", commit, ".github/workflows/"], { cwd: repo });
      const hasWorkflows = workflows.code === 0 && /\.ya?ml$/m.test(workflows.stdout);
      if (!hasWorkflows) return { status: "published", branch, commit, hasWorkflows: false };
      // BOS-1664: the push makes the commit public (and readable by sha after the branch is deleted), so the secrets scan
      // (BOS-979, the runner's own installed copy) must pass on exactly this commit first. A runner without it skips the scan.
      const scanDir = path.join(this.scratch("ci-scan"), "tree");
      try {
        await this.makeClone(repo, scanDir, commit, null);
        const blocked = await this.scanBeforeCheck(scanDir, spec.projectId, scanList);
        if (blocked) throw new Error(`Not pushed to GitHub: the secrets scan found something in the branch.\n${blocked.slice(0, 800)}`);
      } finally {
        await this.clear(path.dirname(scanDir));
      }
      const r = await this.gitCode(["push", "--quiet", "--force", url, `${commit}:refs/heads/${branch}`], { cwd: repo, env: auth });
      if (r.code !== 0) throw new Error(`Couldn't push the merge commit to ${branch} for the git host's CI: ${r.stderr.slice(0, 500)}`);
      // BOS-4242: a fetch since the last push copied a tracking ref of a branch that may since have been deleted (the
      // throttled sweep) or moved; it is dropped so a clone made from this repo (initClone copies every refs/remotes/origin)
      // shows the branch at the commit just pushed, or not at all, rather than a stale commit that would read as missing.
      await this.git(["update-ref", "-d", `refs/remotes/origin/${branch}`], { cwd: repo }).catch(() => undefined);
      return { status: "published", branch, commit, hasWorkflows: true };
    });
  }

  /**
   * BOS-2300: `commit` (a merge commit "prepare" built, first parent main's tip) with `.github/workflows` taken from its first
   * parent, as a new commit on the same parents. Built in a temporary index, so no ref, worktree or the kept merge changes.
   * Main with no workflows folder gives a tree with none. Callers hold the repo lock.
   */
  private async withMainWorkflows(repo: string, commit: string): Promise<string> {
    const scratch = this.scratch("ci-main-workflows");
    // The repo is bare: read-tree --prefix wants a work tree, so an empty one is named (nothing is checked out into it).
    const env = { GIT_INDEX_FILE: path.join(scratch, "index"), GIT_WORK_TREE: scratch };
    try {
      await this.git(["read-tree", commit], { cwd: repo, env });
      await this.git(["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ".github/workflows"], { cwd: repo, env });
      const mainHas = await this.gitCode(["rev-parse", "--verify", "--quiet", `${commit}^1:.github/workflows`], { cwd: repo });
      if (mainHas.code === 0) await this.git(["read-tree", "--prefix=.github/workflows/", `${commit}^1:.github/workflows`], { cwd: repo, env });
      const tree = await this.git(["write-tree"], { cwd: repo, env });
      const parents = (await this.git(["rev-list", "--parents", "-n", "1", commit], { cwd: repo })).split(" ").slice(1);
      return await this.git(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "GitHub CI before review (workflows from main)"], { cwd: repo, env: this.authorEnv() });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Fetches, then tries the ticket's branch on top of origin's target with merge-tree. `on` (merge train, BOS-1366): try it on
   * `on.base` instead, a commit that must be the target's tip or built on it (a train member ahead's prepared merge); with
   * `on.exact` the target's tip must be that very commit. Otherwise main_moved: the train restacks on the real main.
   */
  private async tryMerge(repo: string, branch: string, target: string, auth: Record<string, string>, on?: { base: string; exact: boolean }) {
    await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
    const tip = await this.git(["rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`], { cwd: repo });
    let targetSha = tip;
    if (on && on.base !== tip) {
      if (on.exact) return { status: "main_moved" as const };
      // The base must be here (a member ahead re-prepared and its old commit may be gone) and descend from main's tip.
      const known = await this.gitCode(["rev-parse", "--verify", "--quiet", `${on.base}^{commit}`], { cwd: repo });
      if (known.code !== 0) return { status: "main_moved" as const };
      const onMain = await this.gitCode(["merge-base", "--is-ancestor", tip, on.base], { cwd: repo });
      if (onMain.code !== 0) return { status: "main_moved" as const };
      targetSha = on.base;
    }
    const branchSha = await this.git(["rev-parse", "--verify", `${branch}^{commit}`], { cwd: repo });
    const ancestor = await this.gitCode(["merge-base", "--is-ancestor", branchSha, targetSha], { cwd: repo });
    if (ancestor.code === 0) return { status: "already_merged" as const, commit: targetSha };
    const tried = await this.gitCode(["merge-tree", "--write-tree", "--name-only", "--messages", targetSha, branchSha], { cwd: repo });
    // When the only trouble is migration bookkeeping, the gate renumbers the branch's migration itself (BOS-690, DR-037).
    // Anything it can't do safely comes back "refused" and the merge result is what it was before.
    let refusedWhy: string | undefined;
    const rebuild = async () => {
      const mb = await this.gitCode(["merge-base", targetSha, branchSha], { cwd: repo });
      if (mb.code !== 0 || !mb.stdout) return null;
      const r = await rebaseMigrations((args, env) => this.gitCode(args, { cwd: repo, env }), { base: mb.stdout, branch: branchSha, main: targetSha });
      if (r.status === "refused") refusedWhy = r.reason;
      return r.status === "rebuilt" ? r : null;
    };
    if (tried.code === 1) {
      const lines = tried.stdout.split("\n");
      const files = lines.slice(1, lines.indexOf("") === -1 ? undefined : lines.indexOf("")).filter(Boolean);
      const rebuilt = await rebuild();
      if (rebuilt) return { status: "clean" as const, tree: rebuilt.tree, targetSha, branchSha, renamed: rebuilt.renamed };
      return { status: "conflicts" as const, files, ...(refusedWhy ? { why: refusedWhy } : {}) };
    }
    if (tried.code !== 0) throw new Error(`git merge-tree failed (exit ${tried.code}): ${tried.stderr.slice(0, 500)}`);
    const tree = tried.stdout.split("\n")[0]!;
    // A clean merge can still leave the journal wrong (an old "when"); the rebuild lifts it.
    const gitIn = (args: string[]) => this.gitCode(args, { cwd: repo });
    if (journalProblems(await journalAt(gitIn, targetSha), await journalAt(gitIn, tree), Date.now(), target).length) {
      const rebuilt = await rebuild();
      if (rebuilt) return { status: "clean" as const, tree: rebuilt.tree, targetSha, branchSha, renamed: rebuilt.renamed };
    }
    return { status: "clean" as const, tree, targetSha, branchSha, renamed: undefined };
  }

  /**
   * Whether the ticket's branch still merges into the target (BOS-426): the same merge-tree try as a
   * merge, but nothing is built or pushed. A clone's branch is synced first (BOS-832), so it reads the
   * ticket's real head, not a stale one. A branch that is gone here, or a failed git call, throws:
   * the caller must not read "couldn't tell" as "clean". `why`: the renumber step's reason, when it looked and refused (BOS-4982).
   */
  async clash(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, secrets: Record<string, string | undefined> = {}): Promise<{ clashes: boolean; files: string[]; why?: string }> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error("This runner has no copy of that project's repo.");
      await this.syncRepoUrl(repo, spec.repoUrl);
      // A clone's branch reaches the shared repo only when it's synced (BOS-343). Merge and push sync
      // first; so must this check, or it merges a stale branch (BOS-832: false clashes, and real ones missed).
      const dir = this.ticketDir(spec.ticketId);
      if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      const tried = await this.tryMerge(repo, `refs/heads/${branchFor(spec.ticketId)}`, target, auth);
      return tried.status === "conflicts" ? { clashes: true, files: tried.files, ...(tried.why ? { why: tried.why } : {}) } : { clashes: false, files: [] };
    });
  }

  /**
   * The target's newest `max` first-parent commits after a fetch, newest first (BOS-1645): the server compares them with the
   * merges it recorded, so a merge whose answer was lost (a runner swap between push and record) is still recorded.
   * Read-only. `filesFor`: commits to list changed files for, against their first parent (what a merge brought in).
   */
  async mainLog(projectId: string, target: string, max: number, filesFor: string[] = [], secrets: Record<string, string | undefined> = {}, repoUrl?: string): Promise<MainLogResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(projectId, async () => {
      const repo = this.repoDir(projectId);
      if (!existsSync(path.join(repo, "HEAD"))) return { commits: [] };
      await this.syncRepoUrl(repo, repoUrl);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      const ref = `refs/remotes/origin/${target}`;
      if ((await this.gitCode(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo })).code !== 0) return { commits: [] };
      // NUL-separated records of unit-separated fields: a message can hold any other character. The full message (%B), not
      // just %s: %s is only the first paragraph, so a title holding a blank line could make it name another ticket (Jane, BOS-1645).
      const out = await this.git(["log", "--first-parent", `--max-count=${Math.max(1, Math.min(200, Math.floor(max)))}`, "--format=%H%x1f%cI%x1f%B%x00", ref], { cwd: repo });
      const wanted = new Set(filesFor.map((s) => s.toLowerCase()));
      const commits: MainLogResult["commits"] = [];
      for (const rec of out.split("\0")) {
        // The message is the last field, so a unit separator inside it stays part of it.
        const [sha, at, ...body] = rec.replace(/^\n/, "").split("\x1f");
        if (!sha || !/^[0-9a-f]{40}$/.test(sha) || !at) continue;
        const message = body.join("\x1f").trim();
        // The subject as git's %s gives it (the first paragraph, its lines joined by spaces), for display only.
        const subject = (message.split(/\n[ \t]*\n/)[0] ?? "").split("\n").map((l) => l.trim()).join(" ");
        const c: MainLogResult["commits"][number] = { sha, at, subject, message };
        if (wanted.has(sha)) {
          // A root commit has no first parent: then nothing to compare it with, and no files are claimed.
          const d = await this.gitCode(["diff", "--name-only", `${sha}^1`, sha], { cwd: repo });
          if (d.code === 0) c.files = d.stdout.split("\n").filter(Boolean);
        }
        commits.push(c);
      }
      return { commits };
    });
  }

  /**
   * The whole-tree secrets pass (BOS-1932): fetches, reads the target's commit, then runs the runner's OWN installed scanner
   * (BOSSMAN_SCAN_SCRIPT, root-owned, from the image, as for the merge-line scan) with `--tree <sha> --json` in the shared
   * repo. It reads git objects only: nothing is checked out and no branch code runs. The repo lock is held for the fetch
   * only, so merges don't wait the scan's ~20 s; the commit's objects can't change under it. The answer never holds a
   * matched value (the scanner prints none).
   */
  async secretScan(projectId: string, target: string, secrets: Record<string, string | undefined> = {}, repoUrl?: string): Promise<SecretScanResult> {
    const none = (reason: string): SecretScanResult => ({ scanned: null, reason, files: 0, skipped: [], findings: [] });
    const script = this.baseEnv.BOSSMAN_SCAN_SCRIPT;
    if (!script || !path.isAbsolute(script) || !existsSync(script)) return none("This runner has no secrets scanner installed (an older runner image).");
    const auth = gitAuthEnv(secrets);
    const repo = this.repoDir(projectId);
    const sha = await this.withRepoLock(projectId, async () => {
      if (!existsSync(path.join(repo, "HEAD"))) return null;
      await this.syncRepoUrl(repo, repoUrl);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      return (await this.gitCode(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${target}^{commit}`], { cwd: repo })).stdout.trim() || null;
    });
    if (!sha) return none(existsSync(path.join(repo, "HEAD")) ? `The repo has no branch "${target}".` : "This runner has no copy of that project's repo yet.");
    const env: NodeJS.ProcessEnv = { PATH: this.baseEnv.PATH, HOME: this.baseEnv.HOME };
    const out = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [script, "--tree", sha, "--json"], { cwd: repo, env, timeout: 10 * 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`the secrets scanner failed: ${String(stderr || (err as Error).message).trim().slice(0, 500)}`));
        else resolve(stdout);
      });
    });
    const r = JSON.parse(out.trim().split("\n").pop() ?? "{}") as { commit?: string; files?: number; skipped?: SecretScanResult["skipped"]; findings?: SecretScanResult["findings"] };
    if (r.commit !== sha || !Array.isArray(r.findings)) throw new Error("the secrets scanner gave an answer this runner can't read");
    return { scanned: sha, files: Number(r.files) || 0, skipped: r.skipped ?? [], findings: r.findings };
  }

  /**
   * Which approved branches in the merge line really conflict with the ticket's branch (BOS-1411): a read-only
   * merge-tree of the ticket's branch on top of the target with each of `branches`, the tickets ahead in the line.
   * The same three calls `tryMerge` makes, but nothing is written, built or pushed, and a branch that can't be read
   * here is left out rather than reported as clean: the caller shows this to the owner and mustn't invent a clash.
   */
  async mergeLineConflicts(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, branches: Array<{ ticketId: string; branch: string }>, secrets: Record<string, string | undefined> = {}): Promise<MergeLineConflictsResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error("This runner has no copy of that project's repo.");
      await this.syncRepoUrl(repo, spec.repoUrl);
      // A clone's branch reaches the shared repo only when it's synced (BOS-343), as for a clash check (BOS-832).
      const dir = this.ticketDir(spec.ticketId);
      if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      const sha = async (ref: string) => {
        const r = await this.gitCode(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo });
        return r.code === 0 ? r.stdout.trim() : null;
      };
      const targetSha = await sha(`refs/remotes/origin/${target}`);
      const mine = await sha(`refs/heads/${branchFor(spec.ticketId)}`);
      // Nothing of the ticket's to merge, or no target to merge onto: no conflicts to tell anyone about.
      if (!targetSha || !mine) return { conflicts: [] };
      const conflicts: MergeLineConflict[] = [];
      let ahead = false;
      for (const b of branches) {
        if (b.ticketId === spec.ticketId || b.branch === branchFor(spec.ticketId)) continue;
        ahead = true;
        const theirs = await sha(`refs/heads/${b.branch}`);
        if (!theirs) continue;
        // A branch already inside this one merges cleanly by definition; merging it again would say nothing.
        if ((await this.gitCode(["merge-base", "--is-ancestor", theirs, mine], { cwd: repo })).code === 0) continue;
        const tried = await this.gitCode(["merge-tree", "--write-tree", "--name-only", "--messages", mine, theirs], { cwd: repo });
        if (tried.code === 0) continue;
        if (tried.code !== 1) throw new Error(`git merge-tree failed (exit ${tried.code}): ${tried.stderr.slice(0, 500)}`);
        const out = tried.stdout.split("\n");
        const end = out.indexOf("");
        const files = out.slice(1, end === -1 ? undefined : end).filter(Boolean);
        conflicts.push({ ticketId: b.ticketId, branch: b.branch, ahead, clashes: true, files });
      }
      return { conflicts };
    });
  }

  /**
   * The trial merge (BOS-4470, BOS-4433 section 5): for each held ticket B, the files it clashes in with main alone, and
   * for each approved ticket A ahead of it, whether B really clashes with main once A is merged onto it (what the merge
   * queue will build: A first, then B). If A can't merge onto main by itself, the pair A and B is tried instead.
   * A real clash leaves out B's own clashes with main and migration bookkeeping (realClashFiles).
   *
   * Read-only, as mergeLineConflicts: merge-tree and commit-tree write only unreferenced objects, no ref moves, nothing
   * is pushed, and no branch code runs (merge-tree runs no hooks, and merge drivers come from the runner's own config).
   * Only exit codes and conflicted file names are read. One repo lock per call; after `trialBudgetMs` no new item starts
   * (at least one always does, so every call makes progress) and the answer says `done: false`. A fetch happens only when
   * the caller asks (a pass's first batch) and the repo's last fetch is older than TRIAL_MERGE_FETCH_FRESH_MS; one that
   * fails doesn't fail the trial.
   */
  async trialMerge(projectId: string, target: string, items: Array<{ ticketId: string; ahead: Array<{ ticketId: string; branch: string }> }>, fetch: boolean, secrets: Record<string, string | undefined> = {}, repoUrl?: string): Promise<TrialMergeResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(projectId, async () => {
      const repo = this.repoDir(projectId);
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error("This runner has no copy of that project's repo.");
      await this.syncRepoUrl(repo, repoUrl);
      let fetched = false;
      if (fetch && Date.now() - (this.lastFetchAt.get(repo) ?? 0) > TRIAL_MERGE_FETCH_FRESH_MS) {
        // The attempt counts, not only a success: with the remote not answering, the next batch must not wait for it again
        // while it holds the repo lock. The trial then uses the refs already here; the merge queue tests on main as it is.
        this.lastFetchAt.set(repo, Date.now());
        try {
          await this.fetchOrigin(repo, auth, Math.min(this.fetchTimeoutMs, TRIAL_FETCH_TIMEOUT_MS));
          fetched = true;
        } catch (err) {
          console.warn(`[runner] trial merge: couldn't fetch main, using the copy already here: ${firstLine(err)}`);
        }
      }
      const started = Date.now();
      const g =(args: string[]) => this.gitCode(args, { cwd: repo });
      const sha = async (ref: string) => {
        const r = await g(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        return r.code === 0 ? r.stdout.trim() : null;
      };
      const isAncestor = async (a: string, b: string) => (await g(["merge-base", "--is-ancestor", a, b])).code === 0;
      // merge-tree's answer: 0 clean (first line the tree), 1 conflicts (the files follow the tree line), anything else unreadable.
      const tryMerge = async (ours: string, theirs: string): Promise<{ code: 0; tree: string } | { code: 1; files: string[] } | null> => {
        const r = await g(["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs]);
        const lines = r.stdout.split("\n");
        if (r.code === 0) return { code: 0, tree: (lines[0] ?? "").trim() };
        if (r.code === 1) return { code: 1, files: [...new Set(lines.slice(1).filter(Boolean))].slice(0, TRIAL_MERGE_FILES_MAX * 5) };
        return null;
      };
      const who = { GIT_AUTHOR_NAME: "Boss Man", GIT_AUTHOR_EMAIL: "bossman@localhost", GIT_COMMITTER_NAME: "Boss Man", GIT_COMMITTER_EMAIL: "bossman@localhost" };
      const main = await sha(`refs/remotes/origin/${target}`);
      // Main with A merged onto it, by A's commit: shared across this call's items. null: A clashes with main by itself.
      const withAhead = new Map<string, string | null | "unreadable">();
      const mainPlus = async (a: string): Promise<string | null | "unreadable"> => {
        const known = withAhead.get(a);
        if (known !== undefined) return known;
        let out: string | null | "unreadable" = "unreadable";
        const t = await tryMerge(main!, a);
        if (t?.code === 1) out = null;
        else if (t?.code === 0 && /^[0-9a-f]{40,64}$/.test(t.tree)) {
          const c = await this.gitCode(["commit-tree", t.tree, "-p", main!, "-p", a, "-m", "trial merge (BOS-4470), never referenced"], { cwd: repo, env: who });
          if (c.code === 0) out = c.stdout.trim();
        }
        withAhead.set(a, out);
        return out;
      };
      const done: TrialMergeItem[] = [];
      for (const item of items) {
        if (done.length > 0 && Date.now() - started > this.trialBudgetMs) return { items: done, done: false, fetched };
        const answer: TrialMergeItem = { ticketId: item.ticketId, head: null, mainClash: [], ahead: [] };
        try {
          // A clone's branch reaches the shared repo only when it's synced (BOS-343), as for mergeLineConflicts.
          const dir = this.ticketDir(item.ticketId);
          if (isClone(dir)) await this.syncBranch(repo, dir, item.ticketId);
          const mine = await sha(`refs/heads/${branchFor(item.ticketId)}`);
          const onMain = main && mine ? await tryMerge(main, mine) : null;
          if (!main || !mine || !onMain) {
            done.push(answer);
            continue;
          }
          answer.head = mine;
          answer.mainClash = onMain.code === 1 ? onMain.files.slice(0, TRIAL_MERGE_FILES_MAX).map((f) => f.slice(0, TRIAL_MERGE_PATH_MAX)) : [];
          const mainClashAll = onMain.code === 1 ? onMain.files : [];
          for (const a of item.ahead) {
            if (a.ticketId === item.ticketId || a.branch === branchFor(item.ticketId)) continue;
            const result = (r: TrialMergeAhead["result"], files: string[] = []) => answer.ahead.push({ ticketId: a.ticketId, result: r, files });
            const theirs = await sha(`refs/heads/${a.branch}`);
            if (!theirs) {
              result("unreadable");
              continue;
            }
            // Already on main, or already inside B: merging it says nothing new.
            if ((await isAncestor(theirs, main)) || (await isAncestor(theirs, mine))) {
              result("clean");
              continue;
            }
            const base = await mainPlus(theirs);
            if (base === "unreadable") {
              result("unreadable");
              continue;
            }
            const tried = await tryMerge(base ?? theirs, mine);
            if (!tried) result("unreadable");
            else if (tried.code === 0) result("clean");
            else {
              const files = realClashFiles(tried.files, mainClashAll);
              result(files.length ? "clash" : "clean", files);
            }
          }
        } catch (err) {
          console.warn(`[runner] trial merge of ${item.ticketId} couldn't be read: ${firstLine(err)}`);
          answer.head = null;
          answer.ahead = [];
        }
        done.push(answer);
      }
      return { items: done, done: true, fetched };
    });
  }

  /**
   * Whether the owner's sign-off on `signed` still covers the ticket's branch head (BOS-734, DR-038): only
   * clean automatic merges of the target came in since. Fails closed: any git doubt says "does not cover".
   */
  async signoffCovers(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, signed: string, secrets: Record<string, string | undefined> = {}, expectHead?: string): Promise<SignoffCover> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error("This runner has no copy of that project's repo.");
      await this.syncRepoUrl(repo, spec.repoUrl);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      const head = await this.git(["rev-parse", "--verify", `refs/heads/${branchFor(spec.ticketId)}^{commit}`], { cwd: repo });
      // The caller checked this head; if the branch ref says otherwise, the answer would be about different code (BOS-734).
      if (expectHead && !head.startsWith(expectHead) && !expectHead.startsWith(head)) {
        return { covers: false, reason: "the branch moved while this was being checked", newCommits: 0, handMerges: 0 };
      }
      return checkSignoffCovers((args) => this.gitCode(args, { cwd: repo }), signed, head, `refs/remotes/origin/${target}`);
    });
  }

  /**
   * Where a ticket's branch really started (BOS-687). The recorded base is where the runner created
   * the branch, normally a main commit. A branch the agent then moved onto another ticket's work
   * before committing anything of its own (`git reset --hard <sha>`, `git switch -C`) started
   * there: the branch's reflog shows the move ahead of its first commit. That point is used for this
   * check only, never written back: the recorded base also drives the review diff and the agent can
   * shape the reflog. It counts only when the ticket being checked holds that commit.
   * A merge or fast-forward is not a start: that shape stays reported (BOS-369). Without a reflog
   * (a branch older than reflogs here) the recorded base stands.
   */
  private async realBase(repo: string, b: { ticketId: string; branch: string }, holders: string[]): Promise<string> {
    const key = `bossman.ticket-${b.ticketId}.base`;
    const recorded = await this.git(["config", "--get", key], { cwd: repo }).catch(() => "");
    if (!recorded) return "";
    // A clone's branch moves in the clone (BOS-323); the shared repo's reflog for it only shows the syncs, so the move is
    // read where it happened, through the clone's fenced git. A released clone has no reflog left: the recorded base stands.
    const copy = this.ticketDir(b.ticketId);
    const log = await this.gitCode(["reflog", "show", "--format=%H %gs", `refs/heads/${b.branch}`], isClone(copy) ? { cwd: copy, repo } : { cwd: repo });
    if (log.code !== 0) return recorded;
    let start = "";
    // The reflog lists newest first; walk from the oldest entry up to the branch's first commit.
    for (const line of log.stdout.split("\n").filter(Boolean).reverse()) {
      const [sha, ...msg] = line.split(" ");
      const text = msg.join(" ");
      // A fast-forward merge before the branch's first commit moves it just as a reset does (BOS-733: BOS-726
      // was made from main, then `git merge` fast-forwarded it onto BOS-725's tip). It has no commit of its own
      // yet, so everything it moved onto came from elsewhere; the guards below still apply. git writes this
      // reflog text untranslated.
      if (/^merge [^:]+: Fast-forward$/.test(text) && sha) {
        start = sha;
        continue;
      }
      if (/^commit|^merge|^rebase|^cherry-pick/.test(text)) break;
      if (/^reset: moving to|^branch: Reset to|^checkout: moving/.test(text) && sha) start = sha;
    }
    if (!start || start === recorded) return recorded;
    // Only when the new start sits on top of the recorded base (it descends from it), and only when
    // the ticket being checked really holds it: then the commits it shields are ones that ticket has.
    // The reflog is the agent's to shape, so a start the checked ticket doesn't hold is ignored.
    const above = (await this.gitCode(["merge-base", "--is-ancestor", recorded, start], { cwd: repo })).code === 0;
    if (!above) return recorded;
    // A deeper stack (C on B on A, checking A) has C start at B's tip, which B holds: another open
    // ticket's branch counts too, never the branch being judged.
    for (const holder of holders) {
      if ((await this.gitCode(["merge-base", "--is-ancestor", start, `refs/heads/${holder}`], { cwd: repo })).code === 0) return start;
    }
    return recorded;
  }

  /**
   * Which other tickets' unmerged commits this ticket's branch carries (BOS-130): for another
   * ticket's branch B, its commits not yet on origin/target, and which of those this branch has.
   * A commit on this branch that only reached it by merging B means B was carried in; missing
   * branches are skipped, so a released branch on origin isn't known here and can't be checked.
   */
  async carried(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, branches: Array<{ ticketId: string; branch: string }>, secrets: Record<string, string | undefined> = {}): Promise<CarriedResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      if (!existsSync(path.join(repo, "HEAD"))) throw new Error("This runner has no copy of that project's repo.");
      await this.syncRepoUrl(repo, spec.repoUrl);
      const dir = this.ticketDir(spec.ticketId);
      if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      // A failed rev-list mustn't look like "no commits": a safety gate that can't answer has to
      // say so, not report the branch clean (BOS-130).
      const refs = async (ref: string, firstParent = false) => {
        const r = await this.gitCode(["rev-list", ...(firstParent ? ["--first-parent"] : []), ref, "--not", `refs/remotes/origin/${target}`], { cwd: repo });
        if (r.code !== 0) throw new Error(`git rev-list ${ref} failed (exit ${r.code}): ${r.stderr.slice(0, 500)}`);
        return r.stdout.split("\n").filter(Boolean);
      };
      const mineRef = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branchFor(spec.ticketId)}^{commit}`], { cwd: repo }).then(
        () => true,
        () => false,
      );
      // A ticket whose branch is gone here has nothing to compare: there is nothing of it to merge.
      if (!mineRef) return { carried: [] };
      const mine = new Set(await refs(branchFor(spec.ticketId)));
      const found: CarriedResult["carried"] = [];
      for (const b of branches) {
        if (b.ticketId === spec.ticketId || b.branch === branchFor(spec.ticketId)) continue;
        const exists = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${b.branch}^{commit}`], { cwd: repo }).then(
          () => true,
          () => false,
        );
        if (!exists) continue;
        // B is carried when this branch holds a commit on B's own first-parent line (B's work).
        // Commits B has only by merging this ticket in are on this ticket's side, not B's line (BOS-365).
        const bLine = await refs(b.branch, true);
        if (bLine.some((sha) => mine.has(sha))) {
          // Whether this branch holds all of B (B's tip is an ancestor of ours): then merging this one lands B too, which the
          // server may allow when B is approved (BOS-372). From the graph alone a fast-forward can't be told from a hole; B's
          // reflog can, when the fast-forward was B's first move (realBase, BOS-733).
          const contained = (await this.gitCode(["merge-base", "--is-ancestor", `refs/heads/${b.branch}`, `refs/heads/${branchFor(spec.ticketId)}`], { cwd: repo })).code === 0;
          // B stacked on this ticket (BOS-629): B was created from a commit this branch holds. The graph alone can't say who
          // wrote a shared commit, but the base the runner recorded when it created B's branch can: a shared commit that is
          // at or below that base was already there when B started, so it isn't B's work. Any shared commit above B's base
          // (B's own, or one B has only because this ticket took it) is still reported (BOS-369), and so is a branch with no
          // recorded base, since the gate has to fail safe.
          if (!contained) {
            const base = await this.realBase(repo, b, [branchFor(spec.ticketId), ...branches.map((o) => o.branch).filter((n) => n !== b.branch)]);
            if (base) {
              let allBelowBase = true;
              for (const sha of bLine.filter((s) => mine.has(s))) {
                if ((await this.gitCode(["merge-base", "--is-ancestor", sha, base], { cwd: repo })).code !== 0) {
                  allBelowBase = false;
                  break;
                }
              }
              if (allBelowBase) continue;
            }
          }
          found.push({ ticketId: b.ticketId, branch: b.branch, contained });
        }
      }
      return { carried: found };
    });
  }

  /**
   * Pushes the ticket's branch to origin for a pull request into target (R59), after the same
   * checks as a merge: nothing uncommitted, no conflicts with target. The host merges it.
   */
  async pushForReview(spec: Pick<WorkspaceSpec, "projectId" | "ticketId"> & { repoUrl?: string }, target: string, secrets: Record<string, string | undefined> = {}, pin?: string): Promise<PushResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      await this.syncRepoUrl(repo, spec.repoUrl);
      const dir = this.ticketDir(spec.ticketId);
      const name = branchFor(spec.ticketId);
      if (await this.hasCopy(dir)) {
        const dirty = await this.uncommitted(repo, dir);
        if (dirty) return dirty;
        if (isClone(dir)) await this.syncBranch(repo, dir, spec.ticketId);
      }
      const tried = await this.tryMerge(repo, `refs/heads/${name}`, target, auth);
      if (tried.status === "main_moved") throw new Error("unreachable: no base was given");
      if (tried.status !== "clean") return tried;
      // BOS-1413: a branch that isn't at the head the reviews covered is not pushed to the pull request.
      const moved = pinMoved(tried.branchSha, pin);
      if (moved) return moved;
      const pushed = await this.pushOrigin(repo, tried.branchSha, name, auth);
      if (pushed.code !== 0) throw new Error(`Couldn't push ${name}: ${pushed.stderr.slice(0, 500)}`);
      return { status: "pushed", branch: name, commit: tried.branchSha };
    });
  }

  /**
   * Proposes merge checks from the repo's top-level files on its default branch (R57), read
   * from the bare clone, so nothing is checked out and nothing in the repo runs. Also says
   * which tools this runner has, since a check can only pass with its tools installed.
   */
  async detect(spec: { projectId: string; repoUrl: string; baseRef: string }, secrets: Record<string, string | undefined> = {}): Promise<DetectResult> {
    const auth = gitAuthEnv(secrets);
    const checks = await this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      await this.cloneIfMissing(spec, auth);
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      const ref = `refs/remotes/origin/${spec.baseRef}`;
      const files = (await this.git(["ls-tree", "--name-only", ref], { cwd: repo })).split("\n").filter(Boolean);
      const texts = new Map<string, string | null>();
      for (const name of ["package.json", "Makefile", "makefile"].filter((n) => files.includes(n))) {
        const r = await this.gitCode(["show", `${ref}:${name}`], { cwd: repo });
        texts.set(name, r.code === 0 ? r.stdout.slice(0, 256 * 1024) : null);
      }
      return detectChecks(files, (n) => texts.get(n) ?? null);
    });
    const tools: Record<string, boolean> = {};
    for (const t of CHECK_TOOLS) tools[t] = await run("sh", ["-c", `command -v ${t}`]).then(
      () => true,
      () => false,
    );
    return { checks, tools };
  }

  /**
   * What a deploy's ref is (DR-033): after a fetch, the commit it names (a remote branch first, then a tag or
   * sha), whether that commit is on origin's base branch, and the remote's branch names. Read-only. A ref
   * that isn't git-shaped, or names nothing, gives commit null rather than an error: deploys of image tags go on.
   */
  async resolve(spec: { projectId: string; repoUrl: string; ref: string; baseRef: string }, secrets: Record<string, string | undefined> = {}): Promise<ResolveResult> {
    const auth = gitAuthEnv(secrets);
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      await this.cloneIfMissing(spec, auth);
      // The recorded address with forced tags (BOS-373), never `origin` from config: an agent may have repointed it to take the login.
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs, true);
      const branches = await this.remoteBranches(repo);
      if (!DEPLOY_REF.test(spec.ref) || !DEPLOY_REF.test(spec.baseRef)) return { commit: null, onBase: false, branches, error: "That ref isn't a git branch, tag or commit." };
      const candidates = [`refs/remotes/origin/${spec.ref}`, `refs/tags/${spec.ref}`, spec.ref];
      let commit: string | null = null;
      for (const c of candidates) {
        const r = await this.gitCode(["rev-parse", "--verify", "--quiet", "--end-of-options", `${c}^{commit}`], { cwd: repo });
        if (r.code === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(r.stdout)) {
          commit = r.stdout;
          break;
        }
      }
      if (!commit) return { commit: null, onBase: false, branches, error: `${spec.ref} doesn't name a commit in the repository.` };
      return { commit, onBase: await this.onBase(repo, commit, spec.baseRef), branches };
    });
  }

  /** The remote's branch names, as fetched into refs/remotes/origin. */
  private async remoteBranches(repo: string): Promise<string[]> {
    const out = await this.git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"], { cwd: repo });
    return out
      .split("\n")
      .map((l) => l.replace(/^refs\/remotes\/origin\//, ""))
      .filter((b) => b && b !== "HEAD");
  }

  private async onBase(repo: string, commit: string, baseRef: string): Promise<boolean> {
    const r = await this.gitCode(["merge-base", "--is-ancestor", commit, `refs/remotes/origin/${baseRef}`], { cwd: repo });
    return r.code === 0;
  }

  /**
   * Moves a deploy target's tag on origin to the commit a deploy shipped (DR-033). The daemon trusts nothing it
   * is sent: under the repo lock it checks the name (check-ref-format, one component, not a branch on the
   * remote) and that the commit is on the base branch, reads the tag's current value from the remote, and pushes
   * `<commit>:refs/tags/<name>` with a lease on that value. The refspec is built here only; it always has a sha on
   * the left, so it can never delete, and always refs/tags/ on the right, so it can never move a branch.
   *
   * A lease failure means someone else moved the tag between the read and the push. The tag is read once more:
   * if it now points at this commit the result is "unchanged", otherwise "failed" and it stays where they put it.
   */
  async tag(spec: { projectId: string; repoUrl: string; name: string; commit: string; baseRef: string }, secrets: Record<string, string | undefined> = {}): Promise<TagResult> {
    const auth = gitAuthEnv(secrets);
    const refuse = (error: string): TagResult => ({ result: "refused", from: null, to: spec.commit, error });
    const nameProblem = deployTagNameProblem(spec.name);
    if (nameProblem) return refuse(nameProblem);
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(spec.commit)) return refuse("The commit isn't a full sha.");
    if (!DEPLOY_REF.test(spec.baseRef)) return refuse("The base branch name isn't valid.");
    const ref = `refs/tags/${spec.name}`;
    return this.withRepoLock(spec.projectId, async () => {
      const repo = this.repoDir(spec.projectId);
      await this.cloneIfMissing(spec, auth);
      const format = await this.gitCode(["check-ref-format", ref], { cwd: repo });
      if (format.code !== 0) return refuse(`git refuses ${spec.name} as a tag name.`);
      // Every call that carries the login goes to the recorded address (BOS-373), never `origin` from config. cloneIfMissing
      // has just recorded the server's repoUrl. The lease below names its expected value, so it works the same with a URL.
      await this.fetchOrigin(repo, auth, this.fetchTimeoutMs);
      const url = await this.remoteUrl(repo);
      const heads = await this.gitCode(["ls-remote", "--heads", url], { cwd: repo, env: auth });
      if (heads.code !== 0) return { result: "failed", from: null, to: spec.commit, error: `Couldn't list the remote's branches: ${heads.stderr.slice(0, 500)}` };
      const branchNames = heads.stdout.split("\n").map((l) => l.split("\t")[1]?.replace(/^refs\/heads\//, "")).filter(Boolean);
      if (branchNames.includes(spec.name)) return refuse(`${spec.name} is also a branch on the remote, so it can't be used as the deploy tag.`);
      if (!(await this.onBase(repo, spec.commit, spec.baseRef))) return refuse(`${spec.commit.slice(0, 7)} isn't on ${spec.baseRef}, so the tag stays where it is.`);
      const read = async (): Promise<string | null | Error> => {
        const r = await this.gitCode(["ls-remote", url, ref], { cwd: repo, env: auth });
        if (r.code !== 0) return new Error(r.stderr.slice(0, 500));
        const line = r.stdout.split("\n").find((l) => l.split("\t")[1] === ref);
        return line ? line.split("\t")[0]! : null;
      };
      const before = await read();
      if (before instanceof Error) return { result: "failed", from: null, to: spec.commit, error: `Couldn't read the tag from the remote: ${before.message}` };
      if (before === spec.commit) return { result: "unchanged", from: before, to: spec.commit };
      const pushed = await this.gitCode(["push", "--quiet", "--no-verify", `--force-with-lease=${ref}:${before ?? ""}`, url, `${spec.commit}:${ref}`], { cwd: repo, env: auth });
      if (pushed.code === 0) return { result: "moved", from: before, to: spec.commit };
      const after = await read();
      if (after === spec.commit) return { result: "unchanged", from: before, to: spec.commit };
      if (typeof after === "string" && after !== before) {
        return { result: "failed", from: before, to: spec.commit, error: `Someone else moved ${spec.name} to ${after.slice(0, 7)} while Boss Man was moving it, so it was left there.` };
      }
      return { result: "failed", from: before, to: spec.commit, error: pushed.stderr.slice(0, 1000) || `git push exited with code ${pushed.code}` };
    });
  }

  /**
   * Clean-up and disk accounting (R54), run at start-up and hourly. Ticket folders no longer
   * linked to a shared repo are removed (only once they're 10 minutes old, so a copy being
   * created isn't caught), and stray temp files go. Linked copies are left alone: the server
   * decides which tickets are finished and releases those, keeping their branches. An old-style
   * worktree copy (its .git a file, BOS-344) is left alone too, with a warning: it is never deleted here.
   * Each removal is held by the fence to its own folder (clear, BOS-4641); one that fails is logged and the pass goes on.
   */
  async housekeeping(now = Date.now()): Promise<DiskReport> {
    const removed: string[] = [];
    const reposDir = path.join(this.root, "repos");
    const ticketsDir = path.join(this.root, "tickets");
    const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

    // BOS-3938 / BOS-4189: one set for the whole report, starting with the shared pnpm stores so every hard-linked
    // package file is counted once inside `storeBytes` and never billed to any ticket's copy (not even the first
    // ticket visited). Any non-store file hard-linked between folders is still counted once in the first folder
    // that meets it, so the parts always add up to the real disk use.
    const seen = new Set<string>();
    let storeBytes = 0;
    for (const store of new Set([this.jobFence?.pnpmStore, this.pnpmStore].filter((s): s is string => !!s))) {
      if (existsSync(store)) storeBytes += await diskUsage(store, seen);
    }
    const tickets: DiskReport["tickets"] = [];
    for (const ticketId of list(ticketsDir)) {
      const dir = path.join(ticketsDir, ticketId);
      if (isOldStyleCopy(dir)) {
        console.warn(`[runner] ${oldStyleCopyMessage(dir)}`);
        continue;
      }
      const projectId = copyProject(dir);
      if (!projectId) {
        const age = now - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? now);
        if (age > 10 * 60_000 && (await this.clear(dir))) removed.push(ticketId);
        continue;
      }
      if (UUID.test(ticketId) && UUID.test(projectId)) tickets.push({ ticketId, projectId, bytes: await diskUsage(dir, seen) });
    }

    // Scratch (BOSSMAN_SCRATCH, BOS-592) lives on the kept disk and is never the clutter the tmp sweep
    // clears, so it goes only when its ticket's work (and review copy) are released and it has been quiet for a few
    // hours, or after a week without a write, whichever comes first. A run inside the last week is barely writing:
    // touching a folder at its top level keeps it alive.
    const scratch: DiskReport["scratch"] = [];
    const scratchRoot = path.join(this.root, "scratch");
    for (const ticketId of list(scratchRoot)) {
      // Only a per-ticket folder is ever touched: nothing here can reach another folder of the volume.
      if (!UUID.test(ticketId)) continue;
      const dir = path.join(scratchRoot, ticketId);
      const staleReason = () => {
        // BOS-3938: a merged ticket still being watched had its copy released but keeps its scratch (a week without a write ends it, as for any open ticket).
        const kept = existsSync(this.scratchKeepMarker(ticketId));
        // A no-checkout scratch (BOS-4472) has no checkout, so it is not "released" until a release drops its mark (BOS-5007).
        const released =
          !kept &&
          !existsSync(this.ticketDir(ticketId)) &&
          !existsSync(path.join(this.root, "reviews", ticketId)) &&
          !existsSync(path.join(dir, NO_CHECKOUT_SCRATCH_MARK));
        const age = now - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? now);
        if (released && age > RELEASED_SCRATCH_KEEP_MS) return "its work is released and the folder has been quiet";
        return age > SCRATCH_KEEP_MS ? "no write for a week" : null;
      };
      const outcome = await removeStaleScratch(ticketId, dir, staleReason, (d) => this.clear(d));
      if (outcome !== "kept") {
        rmSync(this.scratchKeepMarker(ticketId), { force: true });
        if (outcome === "removed") removed.push(ticketId);
        continue;
      }
      const noCheckout = existsSync(path.join(dir, NO_CHECKOUT_SCRATCH_MARK));
      scratch.push({ ticketId, bytes: await diskUsage(dir, seen), ...(noCheckout ? { noCheckout: true } : {}) });
    }

    // A keep marker whose scratch is gone has nothing left to keep.
    for (const ticketId of list(path.join(this.root, "scratch-keep"))) {
      if (!existsSync(path.join(scratchRoot, ticketId))) rmSync(this.scratchKeepMarker(ticketId), { force: true });
    }

    // A review copy git no longer knows about (its repo pruned it) is only clutter.
    for (const ticketId of list(path.join(this.root, "reviews"))) {
      const dir = path.join(this.root, "reviews", ticketId);
      if (!copyProject(dir) && now - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? now) > 10 * 60_000) {
        if (await this.clear(dir)) removed.push(ticketId);
      }
    }

    // Check-job folders no running job owns: a runner restart mid-job skips the job's own clean-up. Jobs that
    // start after this point are in activeJobs before they create anything, so the sweep never takes their folders.
    for (const sub of ["check-jobs", "check-jobs-home"]) {
      for (const jobId of list(path.join(this.root, sub))) {
        // A job's clone is built beside its folder as .<jobId>.new (makeClone): spared while its job is running.
        if (this.activeJobs.has(jobId.replace(/^\.(.+)\.new$/, "$1"))) continue;
        if (await this.clear(path.join(this.root, sub, jobId))) removed.push(`${sub}/${jobId}`);
      }
    }
    // Their short temp folders (BOS-1087), spared while a running job owns them. Asked again for each one: a job can start while the last one goes.
    for (const name of list(path.join(this.root, "jt"))) {
      if ([...this.activeJobs].some((id) => shortTmpName(id) === name)) continue;
      if (await this.clear(path.join(this.root, "jt", name))) removed.push(`jt/${name}`);
    }
    // Last, so a folder moved here above whose removal didn't finish is tried again once it is an hour old.
    const tmp = path.join(this.root, "tmp");
    for (const f of list(tmp)) {
      const p = path.join(tmp, f);
      if (now - (statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? now) > 3_600_000) await this.clear(p);
    }

    const repos = await Promise.all(list(reposDir).filter((n) => n.endsWith(".git")).map(async (n) => ({ projectId: n.slice(0, -4), bytes: await diskUsage(path.join(reposDir, n), seen) })));
    const patchesBytes = await diskUsage(path.join(this.root, "patches"), seen);
    const scratchBytes = scratch.reduce((a, s) => a + s.bytes, 0);
    const usedBytes = tickets.reduce((a, t) => a + t.bytes, 0) + repos.reduce((a, r) => a + r.bytes, 0) + patchesBytes + scratchBytes + storeBytes;
    const releaseFailures = [...this.releaseFailures].map(([ticketId, reason]) => ({ ticketId, reason }));
    // pnpm hard-links only within one disk: a store on another disk means every copy holds its own full set of packages (about 1 GB each).
    const storeDev = this.jobFence?.pnpmStore ? statSync(this.jobFence.pnpmStore, { throwIfNoEntry: false })?.dev : undefined;
    const ticketsDev = statSync(ticketsDir, { throwIfNoEntry: false })?.dev;
    const storeOnOtherDisk = storeDev !== undefined && ticketsDev !== undefined && storeDev !== ticketsDev;
    return { usedBytes, storeBytes, ...(storeOnOtherDisk ? { storeOnOtherDisk } : {}), tickets, repos, scratch, releaseFailures, removed };
  }

  /**
   * Moves leftovers from /tmp into a ticket's kept scratch (BOS-592), where the tmp sweep never reaches them:
   * a proof or log an older run wrote in /tmp survives this runner's restart. Only the top level of /tmp is
   * looked at: a folder that is one of the ticket's own folder names, or a loose file named for the ticket.
   * Returns what it moved. Best effort: a name already in scratch is never overwritten.
   */
  rescueTmp(ticketId: string, tmpDir = "/tmp"): string[] {
    if (!UUID.test(ticketId)) return [];
    const scratch = this.scratchDir(ticketId);
    const id = ticketId.toLowerCase();
    const moved: string[] = [];
    for (const name of existsSync(tmpDir) ? readdirSync(tmpDir) : []) {
      const from = path.join(tmpDir, name);
      const lower = name.toLowerCase();
      // A fenced run writes its check log where it can reach (/tmp) under a kept name, and it lands in scratch as the
      // check's own log: check-all.log for bossman-scratch-<ticket>.log, check-quick.log for the -quick one.
      const checkLog = lower === `bossman-scratch-${id}.log` ? "check-all.log" : lower === `bossman-scratch-${id}-quick.log` ? "check-quick.log" : null;
      const target = path.join(scratch, checkLog ?? name);
      // A kept check log is the one thing the kept folders may already have: never copy one back over it.
      if (name === "check-all.log" || name === "check-quick.log") continue;
      // The check scripts work through /tmp too (it may be another file system), as bossman-scratch-<ticket>.log.
      const mine = checkLog !== null || lower === id || lower.startsWith(`${id}.`) || lower.startsWith(`${id}-`) || lower.startsWith(`${id}_`);
      if (!mine || existsSync(target)) continue;
      // A symlink is never followed nor moved: it could point at another ticket's file, and a link in the scratch
      // would read as that file from the next run on.
      const st = lstatSync(from, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      try {
        mkdirSync(scratch, { recursive: true });
        renameSync(from, target);
        moved.push(name);
      } catch {
        // Another file system (/tmp on its own volume) or a file that moved meanwhile: /tmp goes, so a copy is
        // the only way to keep it.
        try {
          if (st.isDirectory()) cpSync(from, target, { recursive: true });
          else copyFileSync(from, target);
          moved.push(name);
        } catch {
          // Leave it for the sweep.
        }
      }
    }
    return moved;
  }

  /** For tests and the run view: the saved patch, if any. */
  savedPatch(ticketId: string): string | null {
    const f = this.patchFile(ticketId);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  }
}

/** One command line for sh, each word single-quoted (git runs --upload-pack through the shell). */
const shellQuote = (c: { bin: string; args: string[] }) => [c.bin, ...c.args].map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(" ");
