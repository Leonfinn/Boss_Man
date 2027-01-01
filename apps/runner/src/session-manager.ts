// Runs agents over ACP for one company (Phase 2b). One adapter process per run, so a
// crash or hang in one run can't take another down. Lessons from spike S2 are built in:
// models are pinned at launch, Codex starts in workspace-write so approvals reach Boss Man,
// and cost is reported as deltas (R34).
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION as ACP_PROTOCOL_VERSION, client as acpClient, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import type { McpServer, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import { AGY_RUN_STOPPED, AGY_SIGNIN_NEEDED, agentProcessExitedError, CHATGPT_ERRORS, CHATGPT_NOT_REMOVED, CHATGPT_PLAN_BASE_URL, CHATGPT_PLAN_ENV_NAME, CHATGPT_PLAN_PROVIDER_ID, CHATGPT_PLAN_RATE_LIMIT_PREFIX, CHATGPT_PLAN_REFUSED_PREFIX, CHATGPT_PLAN_USAGE_LIMIT_PREFIX, CHATGPT_RENEWAL_WAIT, CHATGPT_SIGNIN_NEEDED, CHATGPT_TOKEN_EXPIRED_STOP, FENCE_DENIED_PATTERN, FENCE_UNAVAILABLE_ERROR, clipField, cutPermissionDetail, infiniteLaunchModel, isDaemonOnlySecret, isInfiniteModel, parseAcpUsageCost, recordsPlanCost, redact, runFenceLevelOf, RUN_SETUP_REPEAT_MS, TOOLS_RETRY_NOTICE, TOOLS_UNREACHABLE_NOTICE, traceKindOf, TRACE_CLIP, workspaceGoneError, type RunFence, type RunnerCommand, type RunnerEvent, type RunSetupStep, type TokenCheckStatus } from "@boss-man/shared";
import { probeModels } from "./models-probe.js";
import { CLAUDE_API_KEY_LOGINS, codexShellPolicy, CommandEnvError, leaveToolLoginsOut, modelLoginNames, openCodeShellEnv, toolLoginNames } from "./command-env.js";
import { ClaudeAuthTamperError, parseClaudeModelConfig, planClaudeAuth, prepareClaudeRelayLaunchEnv, startClaudeAuthRelay, type ClaudeAuthPlan, type ClaudeAuthSession, type ClaudeAuthSettings } from "./claude-auth.js";
import { gatedAgyCommand, gateSkips, writeAgyCommandFence } from "./agy-command-fence.js";
import { agyPermissionGuard } from "./agy-permission-guard.js";
import { CLAUDE_MD_EXCLUDES, opencodeAddOnRefusal, opencodeSkippedNotes, prepareOpencodeInstructions, readCodexProjectNotes, skippedNotesNote, unloadedSettingsNote } from "./project-config.js";
import { refreshSyntheticModels, syntheticModelsRead, type SyntheticModelConfig } from "./synthetic-models.js";
import { harnessDepthOf, newRunMark, RUN_MARK_ENV, stopRun, type RunRoot } from "./run-procs.js";
import { INSTRUCTION_MISMATCH, INSTRUCTION_SCAN_PENDING } from "@boss-man/shared";
import { checkoutMatches, heldClaudeOptions, heldOpencodeEnv } from "./hold-instructions.js";
import { prepareOpencodeConfigHome } from "./opencode-config-home.js";
import { applyProtectedLaunchEnv, CLAUDE_MANAGED_SETTINGS, clearNonFolders, mergeCodexConfig, realDirsUnder, resetProtectedFiles, type ConfigResetResult, type ReviewedFiles } from "./protected-files.js";
import { FencedCleanupError, runFencedCleanup, type PrepareHomeOp, type PrepareHomeResult } from "./fenced-cleanup.js";
import { setAsideNote } from "./set-aside.js";
import { NO_OPENCODE_TOKENS, opencodeDataHomeOf, opencodeRunUsage, opencodeTokenDelta, readOpencodeSessionTokens, type OpencodeTokens } from "./opencode-usage.js";
import { clearOpencodeStoreSettings } from "./opencode-store.js";
import { oomRefusalReader, withoutCoreDumps } from "./no-core.js";
import { adapterCommand, programLaunchFromEnv, programProcessNames, type ProgramLaunch } from "./program-launch.js";
import { checkRunPrograms, type ProcSource } from "./program-check.js";
import { checkBossManTools, mcpPreflight } from "./mcp-preflight.js";
import { addonList, checkAddons } from "./addons.js";
import { AGY_SERVER_ENV_NAME, hideAgyToken, newAgyServerToken } from "./agy-server-check.js";
import type { AgyMcpServer, Antigravity } from "./antigravity.js";
import { ChatgptSigninError, type ChatgptSignin } from "./chatgpt-signin.js";
import { MessageBlocks } from "./message-blocks.js";
import { addGitConfig, checkQueueEnv, checkQueueGrant, claudeProjectSlug, fencedCommand, fenceProfile, repoGrant, shortTmpName, webkitMediaGrant, type FenceLevel, type FenceRules } from "./fence.js";
import { gitAuthorEnv, isClone, RepoLockTimeout, type MergePhase, type Workspaces } from "./workspace.js";
import { PlainGitError } from "./git-config-guard.js";
import { storeEnv } from "./store.js";

type StartCommand = Extract<RunnerCommand, { type: "run.start" }>;
type ReleaseCommand = Extract<RunnerCommand, { type: "workspace.release" }>;

/** Redacts run-only tokens (agy's local server token, ChatGPT plan access token) before any stderr or error text is kept. */
const hideRunTokens = (text: string, env: NodeJS.ProcessEnv): string => {
  let out = hideAgyToken(text, env);
  const planTok = env[CHATGPT_PLAN_ENV_NAME];
  if (planTok) out = out.replaceAll(planTok, "[removed]");
  return out;
};

type CodexInfoError = { message?: string; codexErrorInfo?: unknown; additionalDetails?: string };

/** Reads an HTTP status code nested inside codex-acp's structured `codexErrorInfo` object (e.g. `{ httpConnectionFailed: { httpStatusCode: 429 } }`). */
function codexHttpStatusOf(info: unknown): number | null {
  if (!info || typeof info !== "object") return null;
  const first = Object.values(info as Record<string, unknown>)[0];
  if (!first || typeof first !== "object") return null;
  const code = (first as { httpStatusCode?: unknown }).httpStatusCode;
  return typeof code === "number" ? code : null;
}

/**
 * BOS-4886: classifies a real codex-acp refusal on a ChatGPT plan run from structured JSON-RPC error data,
 * `session_info_update` retry metadata, and adapter-emitted `agent_message_chunk` errors (which have no `messageId`,
 * unlike real model output). Handles both thrown errors (e.g. `Internal error` with `usageLimitExceeded` data or
 * `Authentication required`) and silent `end_turn` refusals (e.g. 429 `rate_limit_exceeded` and 403 `forbidden`).
 * Never matches bare "quota" or "limit reached" (so e.g. "disk quota exceeded" is not misread as the plan's usage limit),
 * and never reads real model prose chunks (which carry `messageId`).
 */
function classifyChatgptPlanFailure(input: {
  err?: unknown;
  adapterErrorText: string;
  infoError: CodexInfoError | null;
  hide: (text: string) => string;
}): { kind: "usage_limit" | "rate_limit" | "auth" | "refused" | "other"; detail: string; message: string } | null {
  const errCode = (input.err as { code?: unknown } | undefined)?.code;
  const errMsg = input.err !== undefined ? input.hide(String((input.err as Error)?.message ?? input.err)) : "";
  const errData = (input.err as { data?: unknown } | undefined)?.data;
  const dataObj = errData && typeof errData === "object" ? (errData as Record<string, unknown>) : null;
  const codexErrorInfo = dataObj?.codexErrorInfo ?? input.infoError?.codexErrorInfo ?? null;
  const dataMsg = typeof dataObj?.message === "string" ? input.hide(dataObj.message).trim() : "";
  const dataAdditional = typeof dataObj?.additionalDetails === "string" ? input.hide(dataObj.additionalDetails).trim() : "";
  const adapterText = input.adapterErrorText ? input.hide(input.adapterErrorText).trim() : "";
  const infoMsg = input.infoError?.message ? input.hide(input.infoError.message).trim() : "";

  const bestDetail =
    [adapterText, dataMsg, dataAdditional, infoMsg, errMsg && errMsg !== "Internal error" ? errMsg : "", errMsg]
      .find((s) => s.length > 0) ?? "";
  const combined = [adapterText, dataMsg, dataAdditional, infoMsg, errMsg].filter(Boolean).join(" ");
  if (!combined) return null;

  const status = codexHttpStatusOf(codexErrorInfo);
  if (
    codexErrorInfo === "usageLimitExceeded" ||
    /\busage[_ ]limit|insufficient[_ ]quota|quota exceeded\.?\s+check your plan|you['’]ve hit your (?:usage|weekly|5-hour|five-hour) limit/i.test(combined)
  ) {
    return {
      kind: "usage_limit",
      detail: bestDetail,
      message: `${CHATGPT_PLAN_USAGE_LIMIT_PREFIX}, so work on it is paused until the limit resets (Boss Man never switches to a paid key by itself). ${bestDetail}`.slice(0, 600),
    };
  }
  if (
    codexErrorInfo === "unauthorized" ||
    status === 401 ||
    (errCode === -32000 && /authentication required/i.test(errMsg)) ||
    /\b401\b|unauthori[sz]ed|invalid[_ ]token|token[_ ]expired|authentication required/i.test(combined)
  ) {
    return { kind: "auth", detail: bestDetail, message: bestDetail };
  }
  if (
    codexErrorInfo === "rateLimitExceeded" ||
    status === 429 ||
    /\b429\b|too many requests|rate[_ ]limit|too many concurrent/i.test(combined)
  ) {
    return {
      kind: "rate_limit",
      detail: bestDetail,
      message: `${CHATGPT_PLAN_RATE_LIMIT_PREFIX} (Boss Man never switches to a paid key by itself). ${bestDetail}`.slice(0, 600),
    };
  }
  if (status === 403 || /\b403\b|\bforbidden\b|access denied/i.test(combined)) {
    return {
      kind: "refused",
      detail: bestDetail,
      message: `${CHATGPT_PLAN_REFUSED_PREFIX} (Boss Man never switches to a paid key by itself). ${bestDetail}`.slice(0, 600),
    };
  }
  if (
    input.err === undefined &&
    adapterText &&
    /exceeded retry limit|unexpected status [45]\d\d|server overloaded|internal server error|bad gateway|service unavailable|gateway timeout|stream disconnected/i.test(adapterText)
  ) {
    return { kind: "other", detail: bestDetail, message: bestDetail.slice(0, 600) };
  }
  return null;
}

/**
 * A merge request's step. A step named without what it needs is "invalid" and refused: before BOS-1070 a "finish" with
 * no commit fell through to a plain merge, which pushes to the target unchecked.
 */
export function mergePhaseOf(c: Extract<RunnerCommand, { type: "workspace.merge" }>): MergePhase | null | "invalid" {
  switch (c.phase) {
    case undefined:
      return null;
    case "prepare":
      return { phase: "prepare", ...(c.base ? { base: c.base } : {}), ...(c.carryFrom ? { carryFrom: c.carryFrom } : {}) };
    case "unpublish":
      return { phase: "unpublish" };
    case "publish":
      return c.commit ? { phase: "publish", commit: c.commit, ...(c.mainWorkflows ? { mainWorkflows: true } : {}) } : "invalid";
    case "finish":
      return c.commit && c.tree ? { phase: "finish", commit: c.commit, tree: c.tree, ...(c.expectBase ? { expectBase: c.expectBase } : {}), ...(c.carry ? { carry: true } : {}) } : "invalid";
  }
}

/** How long one preflight attempt may take before it counts as failed, and how many attempts a run makes. */
const MCP_PREFLIGHT_TIMEOUT_MS = 10_000;
const MCP_PREFLIGHT_ATTEMPTS = 3;
const MCP_PREFLIGHT_DELAY_MS = 2_000;

export type SessionManagerOptions = {
  emit: (event: RunnerEvent) => void;
  /**
   * BOS-4404: tells the server which setup step a run is on before it starts (run.setup, not journalled). Called at each
   * step and every RUN_SETUP_REPEAT_MS while one lasts; without it nothing is reported and the server judges from launch.
   */
  setup?: (runId: string, step: RunSetupStep) => void;
  /** BOS-4404: test tuning for the setup deadlines and the repeat (production: SETUP_DEADLINES_MS and RUN_SETUP_REPEAT_MS). */
  setupTiming?: { deadlinesMs?: Partial<Record<RunSetupStep, number>>; repeatMs?: number };
  /** The company's granted secrets for this run, fetched from the server (which logs the access). */
  resolveEnv: (runId: string) => Promise<Record<string, string>>;
  /** How long and how often a failed secrets fetch is tried again (BOS-2526); default 3 min, 1 s doubling to 10 s. Tests shorten it. */
  secretsRetry?: { budgetMs?: number; delayMs?: number; maxDelayMs?: number };
  /** Boss Man's MCP endpoint as agents reach it. */
  mcpUrl: string;
  /** Wait up to this long for the MCP endpoint to answer before a turn starts, retrying once more after telling the owner (0 or unset: no preflight). */
  mcpPreflightMs?: number;
  /** Test tuning for that preflight. */
  mcpPreflightTuning?: { attemptTimeoutMs?: number; delayMs?: number };
  /** Test tuning for the preflight an mcpRequired run does when mcpPreflightMs is unset (BOS-664): shorter budget, attempt timeout and delay than the production 30 s / 10 s / 2 s. */
  mcpRequiredPreflight?: { budgetMs?: number; attemptTimeoutMs?: number; delayMs?: number };
  /**
   * Confirms the Boss Man tools are reachable before an mcpRequired run starts (BOS-552). The default
   * asks the live server for its tool list; tests override it to drive the success and failure paths.
   */
  checkBossManTools?: (url: string, token: string) => Promise<{ ok: boolean; tools?: string[]; reason?: string }>;
  /** Environment every agent inherits (PATH, HOME, proxy settings); secrets are added per run. */
  baseEnv?: NodeJS.ProcessEnv;
  /** How long a permission request waits for a verdict before it is refused. */
  permissionTimeoutMs?: number;
  /** Test tuning for a message sent atNextStep (BOS-3731): how long it waits for open tool calls (default 2 minutes) and how often it looks (default 1 s). */
  atNextStep?: { waitMs?: number; pollMs?: number };
  /** Override adapter executables, e.g. in tests. */
  adapterBins?: Partial<Record<string, string>>;
  /** BOS-4449 + BOS-4417: extra ACP tool servers attached by the in-process canary (never exposed over the wire). */
  extraMcpServers?: McpServer[];
  /**
   * BOS-4449: how agent programs start on a hardened image (the private execute-only Node, OpenCode's fixed path). Unset: read
   * from the image (BOSSMAN_HARDENED_PROGRAMS=1); null: start them as before (a dev checkout, a test with fake adapters).
   */
  programLaunch?: ProgramLaunch | null;
  /**
   * BOS-4449: the start-up check that the adapter and the program refuse a /proc environ read. Unset: on when programLaunch is;
   * true or an object: on (a test may pass its own /proc and a shorter wait); false: off.
   */
  programCheck?: boolean | { proc?: ProcSource; waitMs?: number };
  /** Google's agy tool on this runner (BOS-3379): installs it, signs in, reads usage, and sets up Google runs. */
  antigravity?: Antigravity;
  /** The owner's ChatGPT sign-in on this runner (BOS-4885): signs in, keeps it renewed, and gives it up before unfenced work. */
  chatgpt?: ChatgptSignin;
  /** Tests only (BOS-4886): stand-in OpenAI Responses API base URL for ChatGPT plan Codex runs. Production uses CHATGPT_PLAN_BASE_URL. */
  chatgptPlanBaseUrl?: string;
  /** Tests only (BOS-4886): how far ahead of the 1-hour access token's expiry to stop cleanly for renewal (default 2 minutes). */
  chatgptPlanExpiryLeadMs?: number;
  /** Where active runs are recorded, so a restart can report them as interrupted (R42). */
  stateFile?: string;
  /** Git copies per ticket (R38). Without it, runs use the cwd they're given. */
  workspaces?: Workspaces;
  /** BOS-1436: streams a check job's bundle to the server (PUT /api/check-bundles/<jobId>, runner token). */
  uploadCheckBundle?: (jobId: string, file: string, meta: { bytes: number; sha256: string }) => Promise<void>;
  /** How long a run keeps retrying when only the repo lock timed out (default 30 minutes). */
  lockRetryMs?: number;
  /** The pause between those retries (default 5-10 seconds, random so queued runs don't move in step). */
  lockRetryDelayMs?: number;
  /** The company's granted secrets outside a run, e.g. a GIT_TOKEN for pushing a merge. */
  resolveCompanyEnv?: (purpose: "merge" | "check" | "deploy_tag") => Promise<Record<string, string>>;
  /** Where each run's skills are written for the agent to load (R71). */
  skillsRoot?: string;
  /** Answers request commands such as workspace.diff. */
  reply?: (requestId: string, result: { ok: true; data: unknown } | { ok: false; error: string }) => void;
  /** Runs the setup-token check (R58), given only the token. */
  checkClaude?: (credentials: Record<string, string>) => Promise<{ ok: boolean; message: string; status?: TokenCheckStatus }>;
  /**
   * The agent fence (DR-004, BOS-321), for runs started with fence: this runner's level from its
   * self-test, where each agent's own home goes, and the shared pnpm store. Without it, or on an
   * unavailable level, such runs are refused (BOS-373), except board-tools-only ones, which start unfenced. Each run's temp folder goes under runTmpRoot
   * (default: run-tmp beside agentsRoot), outside every agent's home, so it is granted to that run alone (BOS-555).
   */
  fence?: { level: FenceLevel; /** What the start-up test found the kernel cannot do (BOS-4407); reported per run on a partial level. */ missing?: string[]; agentsRoot: string; runTmpRoot?: string; pnpmStore?: string };
  /** The folder check-all.sh's queue and results share across sessions and the merge check (checkQueueEnv). */
  coordDir?: string;
  /** Runs and stops server-queued check jobs (BOS-316). */
  checkJobs?: import("./check-jobs.js").CheckJobs;
  /** BOS-2182: holds a new run while the workspace volume is almost full. */
  diskGuard?: import("./disk-guard.js").DiskGuard;
  /** BOS-4417: clean Protected dotfiles inside $HOME on unfenced runs too (set true in main.ts; fenced runs always clean the agent's home). */
  protectHome?: boolean;
  /**
   * BOS-4417: for the image canary and tests only, never set by the runner: what counts as reviewed in a run's folder that is no
   * ticket's copy. Without it the run-start reset removes the project settings they plant, and they'd prove nothing about them.
   */
  reviewed?: ReviewedFiles;
  /** BOS-4036: reads a run's sampled peak memory and the container's cgroup oom_kill counter (backed by RunMemGuard). */
  memory?: {
    peekPeak: (runId: string) => import("./run-mem-guard.js").RunMemPeak | null;
    takePeak: (runId: string, root?: number | RunRoot) => import("./run-mem-guard.js").RunMemPeak | null;
    oomKillCount: () => number | null;
    checkOomKill: () => number | null;
    /** True when the harness an ACP adapter runs (Claude Code, Codex) has gone and oom_kill rose since it was last seen alive. */
    harnessKilled: (runId: string, root: RunRoot) => boolean;
  };
  log?: (msg: string) => void;
};

type ToolCallContent = { type: string; content?: { type: string; text?: string } };
const isEmpty = (v: unknown) => v == null || (typeof v === "object" && Object.keys(v as object).length === 0);
/** The text parts of a tool call's content. */
/** ExitPlanMode's input carries the plan as `plan` once the CLI has filled it in. */
function planOf(rawInput: unknown): string {
  const plan = rawInput && typeof rawInput === "object" ? (rawInput as { plan?: unknown }).plan : undefined;
  return typeof plan === "string" ? plan : "";
}

const textOf = (content: ToolCallContent[] | null | undefined) =>
  (content ?? [])
    .flatMap((c) => (c.type === "content" && c.content?.type === "text" && c.content.text ? [c.content.text] : []))
    .join("\n\n");

/**
 * One short line for a tool call's input, for the Thinking trace (BOS-1368). A command or prompt
 * comes through as its words; anything else (a path, an object) as JSON. Clipped so a whole file
 * pasted into a tool can't be carried in a run event.
 */
export function shortValue(v: unknown, max: number): string | undefined {
  if (v == null || isEmpty(v)) return undefined;
  let s: string;
  if (typeof v === "string") s = v;
  else {
    // The argument shapes the MCP tools use: a `command`, `prompt`, `path` or `title` reads best.
    const o = v as Record<string, unknown>;
    const pick = ["command", "cmd", "prompt", "query", "path", "file_path", "title", "pattern"].map((k) => o[k]).find((x) => typeof x === "string" && x.trim());
    s = typeof pick === "string" ? pick : JSON.stringify(v);
  }
  const t = s.replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

/** Order-independent JSON so the same raw input hashes the same whatever key order the harness sent (BOS-4739). */
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x)).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** Key for the tool-input digest, held only in the runner process: the watch compares digests within one run (BOS-4739). */
const INPUT_DIGEST_KEY = randomBytes(32);

/** Fields that are not part of the call itself are left out before hashing (BOS-4739). */
function digestView(rawInput: unknown): unknown {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  const o = { ...(rawInput as Record<string, unknown>) };
  // A command's free-text description is the model's wording, not the call.
  if (typeof o.command === "string" || typeof o.cmd === "string") delete o.description;
  // Codex web searches carry a per-call item id beside the query.
  if (o.type === "webSearch" || o.type === "web_search") delete o.id;
  return o;
}

/**
 * A keyed digest of the whole raw tool input, so the run repeat watch can tell eight edits of one file with
 * different content from eight identical calls (BOS-4739). The input is not redacted first, because redaction
 * would collapse everything after a secret-shaped prefix; the key stays in the runner, so the digest cannot be
 * used to guess a secret and is only compared within one run.
 */
export function inputDigest(rawInput: unknown): string | undefined {
  if (rawInput == null || isEmpty(rawInput)) return undefined;
  return createHmac("sha256", INPUT_DIGEST_KEY).update(canonicalJson(digestView(rawInput))).digest("hex");
}

/**
 * The Thinking trace fields for one tool call (BOS-1368), redacted and clipped ready to emit. Redaction
 * happens here, before the event leaves the runner, because the server stores every run.update whole in
 * runner_events: a `cat .env` must not put a key in the database (security review). Exported so a test
 * can check a fake token never survives.
 */
export function traceToolFields(rawInput: unknown, rawText: string, title: string | null): { title: string | null; inputSummary?: string; inputHash?: string; resultSummary?: { text: string; cut: boolean } } {
  const input = shortValue(rawInput, TRACE_CLIP.input);
  const inputHash = inputDigest(rawInput);
  const result = clipField(redact(rawText), TRACE_CLIP.output);
  return {
    title: title ? redact(title) || null : null,
    ...(input ? { inputSummary: redact(input) } : {}),
    ...(inputHash ? { inputHash } : {}),
    ...(result.text ? { resultSummary: result } : {}),
  };
}

/** How many characters of one reasoning streak are coalesced into a run.update before flushing (BOS-4755). */
export const REASONING_FLUSH_CHARS = 500;
/** BOS-4755: while a streak is past its cap, keep the run's last-event clock fresh with an empty marker at most this often. */
export const REASONING_MARKER_MS = 60_000;

const SECRET_ASSIGNMENT = /^[ \t]*[A-Za-z0-9_.-]*(?:password|passwd|secret|token|key|api[_-]?key|apikey|auth[_-]?token)[A-Za-z0-9_.-]*\s*[:=]/i;
const SECRET_LINE_REST = /\b(?:cookie\s*[:=]|bm_session=)/i;
const COOKIE_START = /\bcookie\s*[:=]/i;
const SECRET_QUOTED_NAME = /"(?:password|passwd|secret|token|api[_-]?key|apikey|authorization|cookie)"/gi;
const FAILED_QUERY = "failed query:";

type ReasoningBoundary = { cut: number; openStart: number | null };

/**
 * BOS-4755: where the current raw reasoning can safely be split for redaction. Anything that may still
 * grow into a secret (a trailing token, the word after Bearer/Basic, an open PEM block, a sensitive line
 * whose value could be on the next line, a quoted key waiting for its closing quote, or a failed query)
 * is held back so redaction always sees the whole secret, never a half of it. `openStart` names a held
 * construct that redaction cannot match when it is unfinished (an open PEM, an unclosed quoted value or
 * a failed query), so reset and the cap can emit a [redacted] marker instead of the raw text.
 */
function reasoningBoundary(raw: string): ReasoningBoundary {
  let cut = raw.length;
  let openStart: number | null = null;
  const protectedRanges: Array<[number, number]> = [];
  const hold = (at: number, open = false) => {
    const pos = Math.max(0, at);
    cut = Math.min(cut, pos);
    if (open && (openStart === null || pos < openStart)) openStart = pos;
  };

  const endRe = /-----END [A-Z ]*PRIVATE KEY-----/;
  for (const m of raw.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g)) {
    const beginAt = m.index!;
    const endMatch = endRe.exec(raw.slice(beginAt + m[0].length));
    if (!endMatch) hold(beginAt, true);
    else protectedRanges.push([beginAt, beginAt + m[0].length + endMatch.index + endMatch[0].length]);
  }
  const partialBegin = /-----BEGIN(?: [A-Z ]*)?-{0,4}$/.exec(raw);
  if (partialBegin?.index != null) hold(partialBegin.index, true);

  for (const m of raw.matchAll(SECRET_QUOTED_NAME)) {
    const nameStart = m.index!;
    let p = nameStart + m[0].length;
    while (p < raw.length && /\s/.test(raw[p]!)) p++;
    if (p >= raw.length) {
      hold(nameStart, true);
      continue;
    }
    if (raw[p] !== ":") continue;
    p++;
    while (p < raw.length && /\s/.test(raw[p]!)) p++;
    if (p >= raw.length) {
      hold(nameStart, true);
      continue;
    }
    if (raw[p] !== '"') continue;
    const close = raw.indexOf('"', p + 1);
    if (close < 0) hold(nameStart, true);
    else protectedRanges.push([nameStart, close + 1]);
  }

  const failed = /failed query:/i.exec(raw);
  if (failed?.index != null) hold(failed.index, true);
  for (let len = Math.min(FAILED_QUERY.length, raw.length); len >= 1; len--) {
    if (FAILED_QUERY.startsWith(raw.slice(raw.length - len).toLowerCase())) {
      hold(raw.length - len);
      break;
    }
  }

  const lines: Array<{ start: number; end: number; text: string; nl: boolean }> = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\n") {
      lines.push({ start, end: i, text: raw.slice(start, i), nl: true });
      start = i + 1;
    }
  }
  lines.push({ start, end: raw.length, text: raw.slice(start), nl: false });

  const pendingSecretLine = (text: string) => {
    const assign = SECRET_ASSIGNMENT.exec(text);
    if (assign && text.slice(assign[0].length).trim() === "") return true;
    const cookie = COOKIE_START.exec(text);
    return !!cookie && text.slice(cookie.index + cookie[0].length).trim() === "";
  };
  for (let i = 0; i < lines.length; i++) {
    if (!pendingSecretLine(lines[i]!.text)) continue;
    const next = lines.slice(i + 1).find((l) => l.text.trim() !== "");
    if (!next || !next.nl) hold(lines[i]!.start);
  }

  const lineStart = raw.lastIndexOf("\n") + 1;
  const tail = raw.slice(lineStart);
  if (SECRET_ASSIGNMENT.test(tail)) hold(lineStart);
  if (SECRET_LINE_REST.test(tail)) hold(lineStart);

  for (const m of raw.matchAll(/(^|[^A-Za-z0-9_])(bearer|basic)\b/gi)) {
    const at = m.index! + m[1]!.length;
    const rest = raw.slice(m.index! + m[0].length);
    if (/^\s*(?:[A-Za-z0-9._~+/-]+=*)?\s*$/.test(rest)) hold(at);
  }
  const token = raw.match(/(\S+)[ \t]*$/);
  if (token?.index != null) hold(token.index);

  for (const [from, to] of protectedRanges) {
    if (cut <= from || cut >= to) continue;
    if (openStart !== null && openStart >= from && openStart <= to) hold(from, true);
    else cut = to;
  }
  return { cut, openStart };
}

/**
 * BOS-4755: coalesces the adapter's agent_thought_chunk deltas into a few run.update events instead of one per
 * chunk, capped at TRACE_CLIP.reasoning chars per reasoning streak (the amount the live Thinking trace can show).
 * Redaction runs only on whole tokens/lines so a secret split across a chunk or flush boundary cannot leak its
 * tail. A timer flushes a short partial thought so the live trace stays responsive; past the cap an empty
 * reasoning marker is sent at most once a minute so the run still counts as alive; reset() flushes and starts a
 * new streak. Exported so tests can check the cap and redaction without an agent.
 */
export class ReasoningBuffer {
  private raw = "";
  private seen = 0;
  private sent = 0;
  private lastMarkerAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    private readonly send: (text: string) => void,
    private readonly opts: { flushChars?: number; maxChars?: number; flushMs?: number; markerMs?: number; now?: () => number } = {},
  ) {}
  private get maxChars() {
    return this.opts.maxChars ?? TRACE_CLIP.reasoning;
  }
  private get flushAt() {
    return this.opts.flushChars ?? REASONING_FLUSH_CHARS;
  }
  private now() {
    return (this.opts.now ?? Date.now)();
  }
  private sendPiece(text: string) {
    let rest = text;
    while (rest && this.sent < this.maxChars) {
      const room = this.maxChars - this.sent;
      const take = rest.slice(0, Math.min(room, this.flushAt));
      rest = rest.slice(take.length);
      this.sent += take.length;
      if (take.trim()) this.send(take);
    }
  }
  private maybeMarker() {
    const at = this.now();
    if (at - this.lastMarkerAt < (this.opts.markerMs ?? REASONING_MARKER_MS)) return;
    this.lastMarkerAt = at;
    this.send("");
  }
  private emitStable(force: boolean) {
    const { cut } = reasoningBoundary(this.raw);
    if (cut <= 0) return;
    if (!force && cut < this.flushAt) return;
    const segment = this.raw.slice(0, cut);
    this.raw = this.raw.slice(cut);
    if (this.sent >= this.maxChars) return;
    this.sendPiece(redact(segment));
  }
  private finalize() {
    if (!this.raw) return;
    const { openStart } = reasoningBoundary(this.raw);
    const text = openStart !== null ? `${redact(this.raw.slice(0, openStart))}[redacted]` : redact(this.raw);
    this.raw = "";
    if (this.sent < this.maxChars) this.sendPiece(text);
  }
  add(chunk: string) {
    if (!chunk) return;
    const room = this.maxChars - this.seen;
    if (room <= 0) {
      this.maybeMarker();
      return;
    }
    const take = chunk.slice(0, room);
    const overflow = take.length < chunk.length;
    this.seen += take.length;
    this.raw += take;
    this.emitStable(false);
    if (overflow || this.seen >= this.maxChars) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.finalize();
      this.maybeMarker();
      return;
    }
    if (this.sent >= this.maxChars) {
      this.raw = "";
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.maybeMarker();
      return;
    }
    if (this.raw && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.emitStable(true);
      }, this.opts.flushMs ?? 750);
      this.timer.unref?.();
    }
  }
  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.emitStable(true);
  }
  reset() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.finalize();
    this.raw = "";
    this.seen = 0;
    this.sent = 0;
    this.lastMarkerAt = -Infinity;
  }
}

/** The permission option kinds ACP defines; the runner answers with these only. */
const KNOWN_PERMISSION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
/** Where `setAsideUnknownPermissionKinds` keeps every kind the agent offered. */
const OFFERED_KINDS_META = "bossman/offeredKinds";

/**
 * BOS-895: the ACP SDK refuses a permission request whose options use a kind it doesn't know with an
 * "Invalid params" error, before the runner's handler runs, so a harness that renamed its kinds would
 * get every request refused and Boss Man would never hear of it. This drops the unknown options from
 * the request (an option the runner can't classify must never be picked as an allow) and keeps the
 * full list of offered kinds in its `_meta`, so the request reaches the handler, which answers with a
 * known option or a cancel and logs why. Everything else passes through untouched, SDK checks included.
 */
export function setAsideUnknownPermissionKinds<M>(stream: { readable: ReadableStream<M>; writable: WritableStream<M> }) {
  const readable = stream.readable.pipeThrough(
    new TransformStream<M, M>({
      transform(message, out) {
        const m = message as { method?: unknown; params?: { options?: unknown; _meta?: unknown } };
        const options = m.method === "session/request_permission" && Array.isArray(m.params?.options) ? (m.params.options as Array<{ kind?: unknown }>) : null;
        if (!options?.some((o) => !KNOWN_PERMISSION_KINDS.has(o?.kind as string))) return out.enqueue(message);
        const meta = m.params!._meta && typeof m.params!._meta === "object" ? m.params!._meta : {};
        const offered = options.map((o) => String(o?.kind));
        out.enqueue({ ...m, params: { ...m.params, options: options.filter((o) => KNOWN_PERMISSION_KINDS.has(o?.kind as string)), _meta: { ...meta, [OFFERED_KINDS_META]: offered } } } as M);
      },
    }),
  );
  return { readable, writable: stream.writable };
}

/**
 * A run-end reason the owner reads on the Runs page (BOS-3771): a plain sentence first, then the raw reason after
 * "Details:" when there is one. Keep the raw text: the server classes run errors from it (a 5xx, "fetch failed" or a
 * closed connection is resumed by itself, run-error-retry.ts), so it must still be in the message.
 */
export const withDetails = (plain: string, raw?: string | null) => (raw?.trim() ? `${plain} Details: ${raw.trim()}` : plain);

/** The name the owner knows an agent's program by. */
const agentProgram = (kind: string) => (kind === "claude" ? "Claude Code" : kind === "opencode" ? "OpenCode" : kind === "codex" ? "Codex" : kind === "antigravity" ? "Antigravity (Google)" : kind);

/** Update steps for a runner that lacks or has an old copy of a program. */
const UPDATE_RUNNER = "Update the runner: Settings → Server and runner → Updates → Build and update runners.";

/**
 * The agent's program couldn't be started: name it. Only a missing program ("not found") or one not allowed to run is
 * fixed by updating the runner; any other start failure (EAGAIN, EMFILE, ENOMEM on a busy runner) passes, so the run
 * can just be tried again, and rebuilding the runners would interrupt other work for nothing.
 */
export const couldNotStartAgent = (kind: string, why: string) =>
  withDetails(
    `The agent's program (${agentProgram(kind)}) couldn't be started on this runner, so the run didn't start. ${
      why === "not found" || why === "not allowed to run" ? UPDATE_RUNNER : "The runner may have been busy or short of memory just then: run it again."
    }`,
    `${kind === "claude" ? "claude-code-acp" : kind}: ${why}.`,
  );

/** An agent-settings fault whose message is already a plain sentence that says what to fix (opencodeEnv). */
export class PlainSettingsError extends Error {}

/** Why a run's launch settings couldn't be built, as the run's reason: a plain sentence first, any raw error after Details. */
export function agentSettingsError(err: unknown): string {
  if (err instanceof PlainSettingsError) return err.message;
  return withDetails("This run didn't start because the agent's settings couldn't be read.", String((err as Error)?.message ?? err));
}

/**
 * A session's error as the run's reason. Only the bare connection loss is reworded: any other error (a provider's refusal,
 * a usage limit) is read by the server as it is. The raw words stay under Details, where the server's retry still finds
 * "connection closed".
 */
export const sessionError = (kind: string, message: string) =>
  /^ACP connection closed$/.test(message) ? withDetails(`${agentProgram(kind)}, the program the agent runs in, stopped unexpectedly before the run finished.`, message) : message;

/** Why a run couldn't load the company's keys (R2 of the plain-words sweep): the server's answer, in plain words. */
export function secretsLoadError(err: unknown): string {
  const raw = String(err);
  const refused = /HTTP 4\d\d/.test(raw);
  return withDetails(
    refused
      ? "This run didn't start because Boss Man's server refused to give the runner the company's keys."
      : "This run didn't start because Boss Man's server didn't answer when the runner asked for the company's keys. Nothing is wrong with the ticket.",
    raw,
  );
}

/** A skill writeSkills refused (a file outside its own folder): its message is already in plain words. */
export class RefusedSkillError extends Error {}

/**
 * Why a run's skills couldn't be set up, as the run's reason. A refused skill says so itself; any other fault (a full
 * disk, a read-only or blocked folder) gets a plain sentence, and its raw reason goes under Details with the folder
 * paths left out: they are the runner's own host paths, which mean nothing on the Runs page.
 */
export function skillsSetupError(err: unknown): string {
  if (err instanceof RefusedSkillError) return `This run didn't start because the agent's skills couldn't be set up. ${err.message}`;
  const raw = String((err as Error)?.message ?? err).replace(/\s*'[^']*'/g, "").replace(/,\s*$/, "");
  return withDetails("This run didn't start because the runner couldn't write the agent's skills to its disk. Restart the runner and run again; if it happens again, the runner's disk may be full.", raw);
}

/**
 * Writes skills as <dir>/.claude/skills/<name>/<files> and returns dir. Paths are checked
 * to stay inside each skill's folder.
 */
export function writeSkills(dir: string, list: NonNullable<StartCommand["skills"]>) {
  rmSync(dir, { recursive: true, force: true });
  const root = path.join(dir, ".claude", "skills");
  for (const skill of list) {
    const base = path.join(root, skill.name);
    for (const f of skill.files) {
      const target = path.resolve(base, f.path);
      if (!target.startsWith(base + path.sep)) throw new RefusedSkillError(`The skill "${skill.name}" has a file outside its own folder, so it was refused. Details: ${f.path}`);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(f.content, "base64"));
    }
  }
  return dir;
}

const CLAUDE_ALIASES = new Set(["default", "opus", "sonnet", "haiku", "fable"]);

/** The choices in an ACP session's model option, groups flattened (R60). */
export function modelChoices(configOptions: unknown[] | null | undefined, category = "model") {
  const opt = (configOptions ?? []).find((o) => (o as { category?: string }).category === category) as { options?: unknown[] } | undefined;
  const out: Array<{ value: string; name: string; description: string | null }> = [];
  for (const o of opt?.options ?? []) {
    const group = o as { options?: unknown[] };
    for (const c of Array.isArray(group.options) ? group.options : [o]) {
      const { value, name, description } = c as { value?: unknown; name?: unknown; description?: unknown };
      if (typeof value === "string" && value) out.push({ value, name: typeof name === "string" ? name : value, description: typeof description === "string" ? description : null });
    }
  }
  // OpenRouter alone offers a few hundred; a lower cap dropped whole providers (e.g. Ollama) off the end.
  return out.slice(0, 1000);
}
/** The config option to set for a thinking level, when the session's "thought_level" option offers it for the current model. */
export function thinkingOption(configOptions: unknown[] | null | undefined, level: string) {
  const id = ((configOptions ?? []).find((o) => (o as { category?: string }).category === "thought_level") as { id?: string } | undefined)?.id;
  return id && modelChoices(configOptions, "thought_level").some((c) => c.value === level) ? { configId: id, value: level } : null;
}
const currentModel = (configOptions: unknown[] | null | undefined) =>
  ((configOptions ?? []).find((o) => (o as { category?: string }).category === "model") as { currentValue?: string } | undefined)?.currentValue;
/**
 * OpenCode's settings for a run or a model probe. OpenCode allows edits and shell commands unless
 * told to ask (spike); "ask" sends them to Boss Man. The inline config wins over a repo's opencode.json.
 * Provider settings (e.g. a local Ollama endpoint) arrive as a granted OPENCODE_CONFIG_CONTENT and are kept.
 */
/**
 * OpenCode's provider entry for Synthetic's Infinite mode (BOS-279). A stock OpenCode doesn't know the
 * model (`ProviderModelNotFoundError`), so the runner adds the provider itself: Infinite mode is its own
 * OpenAI-compatible endpoint, `https://api.synthetic.new/openai/v1`, and the API insists the provider be
 * named `hf` and the model id start with `infinite:`. It streams by default, which Infinite mode requires.
 * A provider the owner already set up under this name is kept as it is.
 */
export const INFINITE_PROVIDER = "hf";
export function infiniteProviderConfig(existing: Record<string, unknown> | undefined) {
  const providers = (existing ?? {}) as Record<string, { models?: Record<string, unknown> } | undefined>;
  if (providers[INFINITE_PROVIDER] && typeof providers[INFINITE_PROVIDER] === "object") return existing!;
  return {
    ...providers,
    [INFINITE_PROVIDER]: {
      npm: "@ai-sdk/openai-compatible",
      name: "Synthetic (Infinite mode)",
      options: { baseURL: "https://api.synthetic.new/openai/v1", apiKey: "{env:SYNTHETIC_API_KEY}" },
      models: { "infinite:small:vision": { name: "Infinite small (free, slow)" } },
    },
  };
}

/**
 * BOS-4306: Synthetic's current models added to OpenCode's own `synthetic` provider, so one models.dev hasn't
 * listed yet still runs and shows in the picker. Models the owner set up under that provider are kept as they are.
 */
export function syntheticProviderConfig(existing: Record<string, unknown> | undefined, models: SyntheticModelConfig) {
  if (!Object.keys(models).length) return existing;
  const providers = (existing ?? {}) as Record<string, { models?: Record<string, unknown> } | undefined>;
  const own = providers.synthetic && typeof providers.synthetic === "object" ? providers.synthetic : {};
  return { ...providers, synthetic: { ...own, models: { ...models, ...own.models } } };
}

/** Synthetic's list for a run or probe that holds a Synthetic key (read earlier by refreshSyntheticModels); none otherwise. */
export const syntheticModelsFor = (credentials: Record<string, string | undefined>): SyntheticModelConfig => (credentials.SYNTHETIC_API_KEY ? syntheticModelsRead() : {});

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What OpenCode asks Boss Man about: changing files, running commands, fetching from the web and leaving the working copy. */
export const OPENCODE_LOCKED_PERMISSIONS = ["edit", "bash", "webfetch", "external_directory"] as const;

/**
 * BOS-4417: a granted OpenCode permission set with those four fixed to the verdict. Everything else keeps OpenCode's own answer
 * (to-dos, sub-agents, skills and tool servers go ahead; reading an .env file asks), so ordinary work raises no card.
 * OpenCode goes by the last rule that matches, in the order the keys first appeared across all its config files, so a file with
 * "*" after "bash" would win over "bash" here; "bash*" is a key those files don't have, so it comes last.
 */
export function lockOpencodePermission(existing: unknown, verdict: "ask" | "deny" | null): Record<string, unknown> {
  const kept: Record<string, unknown> = typeof existing === "string" ? { "*": existing } : isPlainObject(existing) ? { ...existing } : {};
  const locked = [...OPENCODE_LOCKED_PERMISSIONS, ...OPENCODE_LOCKED_PERMISSIONS.map((k) => `${k}*`)];
  for (const key of locked) delete kept[key];
  return verdict === null ? kept : { ...kept, ...Object.fromEntries(locked.map((key) => [key, verdict])) };
}

/**
 * The same four on every agent by name, since an agent's own permissions beat the top-level ones. OpenCode adds `mode.<name>` to
 * the agent of that name last, so its two primary agents are locked there and only there: a lock on the agent as well would hold
 * the earlier place, and a mode's "*" would then come after it.
 */
function lockOpencodeAgents(existing: Record<string, unknown>, verdict: "ask" | "deny") {
  const agents = isPlainObject(existing.agent) ? existing.agent : {};
  const modes = isPlainObject(existing.mode) ? existing.mode : {};
  const inMode = new Set(["build", "plan", ...Object.keys(modes)]);
  const locked = (all: Record<string, unknown>, names: string[], verdictFor: (name: string) => "ask" | "deny" | null) =>
    Object.fromEntries(
      [...new Set(names)].map((name) => {
        const own = isPlainObject(all[name]) ? all[name] : {};
        return [name, { ...own, permission: lockOpencodePermission(own.permission, verdictFor(name)) }];
      }),
    );
  return {
    agent: locked(agents, [...Object.keys(agents), "general", "explore"], (name) => (inMode.has(name) ? null : verdict)),
    mode: locked(modes, [...inMode], () => verdict),
  };
}

export function opencodeEnv(granted: string | undefined, verdict: "ask" | "deny", infinite = false, skillsFolder?: string, syntheticModels: SyntheticModelConfig = {}): NodeJS.ProcessEnv {
  let existing: Record<string, unknown> = {};
  try {
    existing = granted ? (JSON.parse(granted) as Record<string, unknown>) : {};
  } catch {
    // JSON.parse quotes the input in its message; this is a secret, so say only which one.
    throw new PlainSettingsError("The OpenCode settings text isn't valid, so OpenCode couldn't start. Fix the OPENCODE_CONFIG_CONTENT entry in Settings → Secrets (it must be JSON) and run again.");
  }
  // OpenCode's own hosted "opencode" provider needs no key and would send work to opencode.ai, so it's off.
  const disabled = [...new Set([...((existing.disabled_providers as string[] | undefined) ?? []), "opencode"])];
  let provider = existing.provider as Record<string, unknown> | undefined;
  if (infinite) provider = infiniteProviderConfig(provider);
  provider = syntheticProviderConfig(provider, syntheticModels);
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...existing,
      ...(provider ? { provider } : {}),
      // The run's skills folder (BOS-2264): OpenCode reads skills from `skills.paths`. Its own reading of ~/.claude stays off (below),
      // so this folder is the only place the run's skills come from. Paths the owner already granted are kept.
      ...(skillsFolder ? { skills: { ...(existing.skills as object | undefined), paths: [...(((existing.skills as { paths?: string[] } | undefined)?.paths) ?? []), skillsFolder] } } : {}),
      autoupdate: false,
      share: "disabled",
      // BOS-4969 (BOS-4957): OpenCode's turn snapshots re-read and diff every file changed in the turn after each step,
      // costing several GB when hundreds of files change (e.g. a merge of main). Boss Man reads changes from git and uses
      // neither OpenCode's undo nor its turn summary. Placed after `...existing` so Boss Man's `snapshot: false` always
      // wins (even over `snapshot: true` in the owner's OPENCODE_CONFIG_CONTENT), while keeping the rest of the owner's text.
      snapshot: false,
      permission: lockOpencodePermission(existing.permission, verdict),
      ...lockOpencodeAgents(existing, verdict),
      disabled_providers: disabled,
      // A refused tool call must not end the run (BOS-864/870): the model sees the refusal and goes on.
      experimental: { ...(existing.experimental as object | undefined), continue_loop_on_deny: true },
    }),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", // don't read ~/.claude as OpenCode config
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", // the project folder adds no settings, tool servers or approvals (BOS-4629)
  };
}

/** The end of an agent's stderr, for an exit message: blank lines and Bun's version banner dropped, so the error itself (e.g. EACCES) shows. */
export const stderrTail = (stderr: string) => {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^Bun v\d/.test(l));
  // BOS-4515: Drizzle prints `Failed query: ...\nparams: ...`; a long `params:` (e.g. OpenCode's project.sandboxes list)
  // would otherwise push `Failed query:` out of the 600-character tail and leave only a list of workspace paths.
  const hasFailedQuery = lines.some((l) => l.startsWith("Failed query:"));
  const kept = hasFailedQuery ? lines.map((l) => (l.startsWith("params:") && l.length > 200 ? `${l.slice(0, 200)}…` : l)) : lines;
  return kept.join(" ").slice(-600);
};

// The add-ons' settings from the image (docs/12) go through too: without them an agent's agent-browser
// can't find Chromium or start it without its sandbox, and Playwright can't find WebKit.
export const BASE_ENV_KEYS = ["PATH", "HOME", "LANG", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "CLAUDE_CODE_EXECUTABLE", "BOSSMAN_CLAUDE_PACK", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "AGENT_BROWSER_EXECUTABLE_PATH", "AGENT_BROWSER_ARGS", "PLAYWRIGHT_BROWSERS_PATH", "NODE_PATH"];

/**
 * Claude Code keeps a project's auto-memory under its config folder, keyed by the git repo's
 * root. A ticket's own clone (BOS-323) is its own root, so a project's tickets would each have one;
 * each clone's memory folder is linked to the project's shared one.
 * A real folder already there is left alone.
 */
export function linkSharedMemory(configDir: string, cwd: string, bare: string) {
  const shared = path.join(configDir, "projects", claudeProjectSlug(bare), "memory");
  const link = path.join(configDir, "projects", claudeProjectSlug(cwd), "memory");
  mkdirSync(shared, { recursive: true });
  mkdirSync(path.dirname(link), { recursive: true });
  if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(shared, link);
}

/**
 * The MCP servers as Claude Code's own config file (BOS-553). Handed over in session/new they would end up in the
 * command line of Claude Code (`--mcp-config {...Bearer bm_run_...}`), which every agent on the runner can read
 * from /proc. The adapter is told to pass this file's path instead.
 */
export function claudeMcpConfig(servers: McpServer[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers) {
    if ("type" in s && (s.type === "http" || s.type === "sse")) mcpServers[s.name] = { type: s.type, url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) };
  }
  return JSON.stringify({ mcpServers });
}

/**
 * A Google run's tool servers for agy's own config file (BOS-3379): Boss Man's, then the company's HTTP ones whose
 * secret this run was granted, by the same rules as session/new (the git login never goes, a missing secret drops it).
 * agy's config has an HTTP form only, so an SSE server is left out and said so.
 */
export function antigravityServers(mcpUrl: string, cmd: StartCommand, secrets: Record<string, string>, warn: (m: string) => void): AgyMcpServer[] {
  const out: AgyMcpServer[] = [{ name: "bossman", url: mcpUrl, headers: [{ name: "Authorization", value: `Bearer ${cmd.mcpToken}` }] }];
  for (const m of cmd.mcpServers ?? []) {
    if (m.secretEnv && isDaemonOnlySecret(m.secretEnv)) continue;
    const token = m.secretEnv ? secrets[m.secretEnv] : undefined;
    if (m.secretEnv && !token) continue;
    if (m.transport !== "http") {
      warn(`Tool server ${m.name} skipped: Antigravity takes HTTP tool servers only.`);
      continue;
    }
    out.push({ name: m.name, url: m.url, headers: token ? [{ name: m.headerName, value: m.headerValue.replaceAll("{secret}", () => token) }] : [] });
  }
  return out;
}

/** A run's granted secrets without the git credential, for the agent's own environment. */
export function withoutGitCredentials(secrets: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(secrets).filter(([k]) => !isDaemonOnlySecret(k)));
}

const require = createRequire(import.meta.url);
const CODEX_HOOK = new URL("./codex-untrusted-hook.mjs", import.meta.url).href;
/** OpenCode is its own ACP agent: `opencode acp`, from the opencode-ai npm package (the Dockerfile puts it on PATH). */
export const adapterArgs = (agentKind: string): string[] => (agentKind === "opencode" ? ["acp"] : []);
/**
 * The ACP adapter to run for an agent kind. Claude's adapter lives in the ready Claude pack, not in the
 * runner's node_modules (DR-050): the pack's bin comes in as `claudeAdapter` (from main.ts). Without a
 * ready pack, a Claude run says Claude isn't installed here rather than failing on a missing module.
 */
export function defaultBin(agentKind: string, claudeAdapter?: string): string {
  if (agentKind === "opencode") return "opencode";
  if (agentKind === "claude") {
    if (claudeAdapter) return claudeAdapter;
    throw new Error(
      "Claude Code, the program this agent runs on, isn't installed yet, so the run didn't start. Open the Dashboard. If a red bar there says your agents can't start, do what it says. If there is no red bar, Boss Man may still be installing Claude Code: wait 15 minutes, then try again. Details: no ready Claude pack yet.",
    );
  }
  const pkg = agentKind === "codex" ? "@agentclientprotocol/codex-acp" : null;
  if (!pkg) throw new Error(withDetails(`This runner can't start "${agentKind}" agents, so the run didn't start. Choose another harness (the program the agent runs in) for this agent.`, "no ACP adapter is registered for that kind"));
  const manifest = require(`${pkg}/package.json`) as { bin: Record<string, string> | string };
  const rel = typeof manifest.bin === "string" ? manifest.bin : Object.values(manifest.bin)[0]!;
  return path.join(path.dirname(require.resolve(`${pkg}/package.json`)), rel);
}

/** Where fenced runs' temp folders go: one per run, outside every agent's home (BOS-555). */
function runTmpRoot(fence: { agentsRoot: string; runTmpRoot?: string }): string {
  return fence.runTmpRoot ?? path.join(path.dirname(fence.agentsRoot), "run-tmp");
}

/** "lapsed": nobody answered a plan in time, or its turn ended first. That is not a refusal, and the card stays open. */
type Verdict = "allow" | "deny" | "lapsed";

const PLAN_WAIT_ENDED = "The plan is still waiting for an answer on its card, so the agent stops waiting here. It is woken when the plan is answered.";
const PLAN_STILL_WAITING = "Boss Man: your plan is still waiting for an answer on its card, so don't send the same plan again. Deal with what follows without building anything, then end your run: you'll be woken when the plan is answered. Present a new plan only if what follows changes it.";
const PLAN_NOW_APPROVED = "Your plan was approved: start building it now.";

type RunState = {
  child: ChildProcess;
  /** BOS-4084: the mark in this run's environment, which every program it starts inherits (run-procs.ts). */
  mark: string;
  agentId: string;
  agentKind: string;
  fenced: boolean;
  sessionId: string | null;
  /** BOS-4102: the session this run was asked to reopen, known before `sessionId` is (see liveSessionIds). */
  resumeSessionId: string | null;
  cancel: () => void;
  /** BOS-4032: ends the run with this error (set once the run's finish exists); the memory guard uses it. */
  end?: (error: string) => void;
  /** BOS-4404: ends the run as cancelled and kills its agent; what a stop does before the session is open. */
  abort?: () => void;
  pendingPermissions: Map<string, (verdict: Verdict) => void>;
  /** BOS-4818: the pending requests that are plan approvals. */
  planWaits: Set<string>;
  /** Plan requests this run stopped waiting for, whose cards are still unanswered. */
  lapsedPlans: Set<string>;
  /** Messages kept from steering during a plan wait, so a cancel of that turn can't lose them. */
  planHeld: string[];
  /** The running turn stopped waiting for a plan. */
  planCut?: boolean;
  /** A lapsed plan was approved while the run was still going, so the next turn leaves plan mode. */
  leavePlan?: boolean;
  /** A stop was asked for, so the run ends as cancelled whatever its plan did. */
  stopped?: boolean;
  /** Owner or CEO messages waiting to be sent as the next prompt (R37). */
  queued: string[];
  /**
   * Hands a message to the turn that is running, without a cancel (ACP `_session/steering`, BOS-1016).
   * Set only when the agent advertises steering and its session is open. "queue" means it wasn't injected.
   */
  steer?: (text: string) => Promise<"injected" | "queue">;
  /** BOS-3731: the tool calls the agent has started and not finished (by call id); a message sent atNextStep waits for this to be empty. */
  openCalls: Set<string>;
  /** BOS-3731: the poll that sends session/cancel for a queued atNextStep message; set while one waits, so the cancel goes out once. */
  nextStepPoll?: ReturnType<typeof setInterval>;
  /** BOS-4305: the ticket workspace this run works in (absent for a run with none), so a copy that vanished is noticed. */
  workspace?: Pick<NonNullable<Extract<RunnerCommand, { type: "run.start" }>["workspace"]>, "projectId" | "ticketId" | "review">;
  /** BOS-4305: the run's working folder (the ticket's checkout, or the reviewer's copy), looked for before a message, after a turn and on a failed tool call. */
  cwd?: string;
  /** BOS-4755: this run's emit wrapper, so steered messages flush pending reasoning before themselves. */
  emit?: (event: RunnerEvent) => void;
};

/**
 * BOS-4404: how long each agent step before run.started may take. Past it the run ends with a named error and the agent's
 * process group is killed, so a start that hangs is bounded on the runner, not left holding memory after the server gave up.
 * Session open (which may replay an old conversation, or wait on a slow tool server's handshake) gets the longest.
 */
export const SETUP_DEADLINES_MS: Partial<Record<RunSetupStep, number>> = { "agent start": 5 * 60_000, "tools check": 5 * 60_000, "session open": 10 * 60_000, options: 5 * 60_000 };
const SETUP_WORDS: Record<RunSetupStep, string> = { secrets: "load its secrets", workspace: "get its workspace", "agent start": "answer its first call", "tools check": "reach the Boss Man tools", "session open": "open its session", options: "take its model and options" };

/** BOS-4404: a setup step that ran past its deadline. */
export class SetupDeadline extends Error {}

/** BOS-3731: how long an atNextStep message waits for the agent's open tool calls to end before the turn is cancelled anyway. */
export const AT_NEXT_STEP_WAIT_MS = 120_000;

/** BOS-4870: the one extra prompt an owner chat run gets after a normal end_turn with no message text. */
export const SILENT_OWNER_CHAT_PROMPT = "You ended without writing your reply to the owner. Write it now: what you found and what you changed.";

/**
 * Stops an adapter and everything it started: SIGTERM, then SIGKILL after the grace to what is left. With the run's mark
 * (BOS-4084) that includes the commands that left the adapter's process group (a shell command in a session of its own);
 * without one, only the group and its descendants.
 */
export function killGroup(child: ChildProcess, graceMs = 5000, mark: string | null = null) {
  if (!child.pid) return;
  stopRun({ pid: child.pid, mark }, graceMs);
}

export class SessionManager {
  private readonly runs = new Map<string, RunState>();
  /** The last cumulative cost the agent reported per session id (BOS-1865): a resumed run counts from here. Capped, oldest dropped. */
  private readonly sessionCosts = new Map<string, number>();
  private rememberSessionCost(sessionId: string, costMicros: number) {
    this.sessionCosts.delete(sessionId);
    this.sessionCosts.set(sessionId, costMicros);
    if (this.sessionCosts.size > 500) this.sessionCosts.delete(this.sessionCosts.keys().next().value as string);
  }
  /** The last OpenCode token total counted per session id (BOS-4505): a resumed run counts from here. Capped, oldest dropped. */
  private readonly sessionTokens = new Map<string, OpencodeTokens>();
  private rememberSessionTokens(sessionId: string, tokens: OpencodeTokens) {
    this.sessionTokens.delete(sessionId);
    this.sessionTokens.set(sessionId, tokens);
    if (this.sessionTokens.size > 500) this.sessionTokens.delete(this.sessionTokens.keys().next().value as string);
  }
  /** Short names of the temp folders live fenced runs use (BOS-1087), so two runs never share one and the sweep spares them. */
  private readonly liveTmpNames = new Set<string>();
  /** The model list last reported per agent kind, so it's sent only when it changes. */
  private readonly reportedModels = new Map<string, string>();
  /** BOS-4305: the ticket whose copy each run uses (by run id), from its start command until its agent has exited: deleting a copy under a run breaks it for good (a fenced run can't be given a rebuilt one). */
  private readonly copyUsers = new Map<string, { ticketId: string; agentStarted: boolean }>();
  /** BOS-4305: releases that arrived while a run was still using the ticket's copy, sent out as they came (keepScratch too) once the last such run has left it. */
  private readonly pendingReleases = new Map<string, ReleaseCommand>();

  constructor(private readonly opts: SessionManagerOptions) {}

  /** BOS-4305: whether a run is starting on, working in or still stopping in ticket `ticketId`'s copy (the author's or the reviewer's: a release deletes both). */
  private copyInUse(ticketId: string): boolean {
    return [...this.copyUsers.values()].some((u) => u.ticketId === ticketId);
  }

  /** BOS-4305: this run no longer uses its ticket's copy. If it was the last one there, a release held back for it goes out now. */
  private leaveCopy(runId: string) {
    const ticketId = this.copyUsers.get(runId)?.ticketId;
    if (!ticketId) return;
    this.copyUsers.delete(runId);
    const held = this.pendingReleases.get(ticketId);
    if (!held || this.copyInUse(ticketId)) return;
    this.pendingReleases.delete(ticketId);
    this.releaseWorkspaceNow(held);
  }

  private releaseWorkspaceNow({ projectId, ticketId, keepScratch }: ReleaseCommand) {
    void this.opts.workspaces
      ?.release({ projectId, ticketId }, { keepScratch })
      .catch((err) => this.opts.emit({ type: "runner.log", level: "warn", message: `Couldn't release the workspace for ticket ${ticketId}: ${String((err as Error)?.message ?? err)}` }));
  }

  /**
   * BOS-4305 test seam: the tickets whose copy a release has already been asked to free but is still kept because a run
   * works them. Empty once the last such run has ended and the release has gone out.
   */
  releasesHeldBack(): string[] {
    return [...this.pendingReleases.keys()];
  }

  /**
   * After a restart: every run the last process left unfinished is reported as interrupted,
   * so the server can start a recovery run (R42). Call once, before handling commands.
   */
  recoverInterrupted() {
    // A crash can leave a run's token file (BOS-553) or copied project notes (BOS-4716) behind. Only folders older
    // than 10 minutes go: they are deleted once no longer needed, and another process sharing this tmp folder
    // (parallel test files) may own a younger one that is still being read.
    try {
      for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith("bossman-mcp-") && !name.startsWith("bossman-notes-")) continue;
        const dir = path.join(tmpdir(), name);
        try {
          if (Date.now() - lstatSync(dir).mtimeMs < 600_000) continue;
        } catch {
          continue;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      /* best effort */
    }
    this.sweepRunTmp();
    const file = this.opts.stateFile;
    if (!file || !existsSync(file)) return [];
    let leftover: string[] = [];
    let kinds: Record<string, string> = {};
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { runs?: string[]; kinds?: Record<string, string> };
      leftover = saved.runs ?? [];
      kinds = saved.kinds ?? {};
    } catch {
      this.opts.log?.("couldn't read the active-runs file; starting clean");
    }
    for (const runId of leftover) {
      // BOS-4618: an OpenCode run cut off by a restart may have lost the turn it was in, so its tokens were not read
      // from the store; mark it not store-counted unless it is known not to be OpenCode.
      const storeCounted = kinds[runId] === "opencode" ? false : undefined;
      this.opts.emit({
        type: "run.ended",
        runId,
        stopReason: null,
        error: "The runner restarted while this run was going.",
        interrupted: true,
        ...(storeCounted !== undefined ? { storeCounted } : {}),
      });
    }
    this.saveState();
    return leftover;
  }

  /**
   * Fenced runs' temp folders a crash left behind (BOS-555): each one under the run-tmp root, and the per-run folders
   * the older layout made in each agent's home (`<home>/tmp/<runId>`). The same 10-minute guard as the token folders
   * above. rmSync removes a link an agent planted, never what it points at.
   */
  private sweepRunTmp() {
    const fence = this.opts.fence;
    if (!fence) return;
    const isRun = (name: string) => /^[0-9a-f-]{36}$/i.test(name);
    // The run-tmp root also holds the short names (BOS-1087); never a live run's.
    const isRunTmp = (name: string) => isRun(name) || (/^[0-9a-f]{8,32}$/i.test(name) && !this.liveTmpNames.has(name));
    const dropOld = (parent: string, match: (name: string) => boolean) => {
      let names: string[] = [];
      try {
        names = readdirSync(parent);
      } catch {
        return;
      }
      for (const name of names.filter(match)) {
        const dir = path.join(parent, name);
        try {
          if (Date.now() - lstatSync(dir).mtimeMs < 600_000) continue;
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    };
    dropOld(runTmpRoot(fence), isRunTmp);
    let agents: string[] = [];
    try {
      agents = readdirSync(fence.agentsRoot).filter(isRun);
    } catch {
      /* no agents yet */
    }
    for (const agent of agents) {
      const old = path.join(fence.agentsRoot, agent, "tmp");
      try {
        if (lstatSync(old, { throwIfNoEntry: false })?.isDirectory()) dropOld(old, isRun);
      } catch {
        /* best effort */
      }
    }
  }

  private saveState() {
    const file = this.opts.stateFile;
    if (!file) return;
    // BOS-4618: keep each live run's agent kind beside its id, so a restart can mark a cut-off OpenCode run not store-counted.
    // The `kinds` map is left out when empty, so an older reader that only knows `runs` is unaffected.
    const kinds: Record<string, string> = {};
    for (const [runId, state] of this.runs) kinds[runId] = state.agentKind;
    // Write-then-rename so a crash mid-write can't leave a torn file.
    writeFileSync(`${file}.tmp`, JSON.stringify({ runs: [...this.runs.keys()], ...(Object.keys(kinds).length ? { kinds } : {}) }));
    renameSync(`${file}.tmp`, file);
  }

  /** Permission requests still waiting for a verdict, for the server to answer again after a reconnect. */
  pendingPermissions(): Array<{ runId: string; requestId: string }> {
    return [...this.runs.entries()].flatMap(([runId, state]) => [...state.pendingPermissions.keys()].map((requestId) => ({ runId, requestId })));
  }

  /** Ids of the runs this runner is running now, told to the server in hello (BOS-583). */
  liveRunIds(): string[] {
    return [...this.runs.keys()];
  }

  get activeRuns() {
    return this.runs.size;
  }

  private opencodeHeld: { promise: Promise<void>; waiting: boolean } | null = null;
  /** Hold for the runner's shared (unfenced) OpenCode database, so maintaining it doesn't block fenced agents (BOS-4515). */
  private opencodeSharedHold: { promise: Promise<void>; waiting: boolean } | null = null;
  /** Per-agent holds for fenced OpenCode databases (keyed by agentId), so maintaining one agent's DB never blocks another (BOS-4515). */
  private readonly opencodeAgentHolds = new Map<string, { promise: Promise<void>; waiting: boolean }>();

  /**
   * Runs fn while no OpenCode run is live, holding new OpenCode runs and model probes until it
   * settles (the OpenCode database's one-off VACUUM, BOS-616). Resolves null, without running fn,
   * when an OpenCode run is live or another hold is on. With maxHoldMs the hold is let go at that
   * point even if fn hasn't settled (BOS-622: a backstop; the prune kills its VACUUM before then).
   */
  async whileOpencodeIdle<T>(fn: () => Promise<T>, maxHoldMs?: number): Promise<T | null> {
    if (this.opencodeHeld || this.opencodeSharedHold || this.opencodeAgentHolds.size > 0 || [...this.runs.values()].some((r) => r.agentKind === "opencode")) return null;
    let release = () => {};
    const hold = { promise: new Promise<void>((r) => (release = r)), waiting: false };
    this.opencodeHeld = hold;
    const letGo = () => {
      if (this.opencodeHeld === hold) this.opencodeHeld = null;
      release();
    };
    const backstop = maxHoldMs === undefined ? null : setTimeout(letGo, maxHoldMs);
    try {
      return await fn();
    } finally {
      if (backstop) clearTimeout(backstop);
      letGo();
    }
  }

  /**
   * Runs fn while no live OpenCode run is using one specific database (`agentId` for a fenced agent's
   * home, or `null` for the runner's shared unfenced home), holding only new OpenCode runs for that
   * database until fn settles (BOS-4515). Resolves null without running fn when that database is live
   * or already held. `shouldYield()` turns true as soon as a new run for that database arrives and waits,
   * so the prune can stop after its current single delete or small vacuum slice and let the run start cleanly.
   */
  async whileOpencodeDatabaseIdle<T>(
    agentId: string | null,
    fn: (ctx: { shouldYield: () => boolean }) => Promise<T>,
    maxHoldMs?: number,
    /**
     * BOS-4519: a bounded window for a database whose agent never goes idle by itself. The hold goes on at once (new runs
     * for that database wait), the live run is given up to `waitMs` to end, then fn runs and shouldYield turns true after
     * `workMs` (not when a run waits, since runs are already waiting by design). Resolves null, with the hold let go, when
     * the live run did not end in time.
     */
    bounded?: { waitMs: number; workMs: number; pollMs?: number },
  ): Promise<T | null> {
    if (this.opencodeHeld) return null;
    const live = () =>
      agentId !== null
        ? [...this.runs.values()].some((r) => r.agentKind === "opencode" && r.fenced && r.agentId === agentId)
        : [...this.runs.values()].some((r) => r.agentKind === "opencode" && !r.fenced);
    if (agentId !== null ? this.opencodeAgentHolds.has(agentId) : this.opencodeSharedHold) return null;
    if (!bounded && live()) return null;
    let release = () => {};
    const hold = { promise: new Promise<void>((r) => (release = r)), waiting: false };
    if (agentId !== null) this.opencodeAgentHolds.set(agentId, hold);
    else this.opencodeSharedHold = hold;
    const letGo = () => {
      if (agentId !== null) {
        if (this.opencodeAgentHolds.get(agentId) === hold) this.opencodeAgentHolds.delete(agentId);
      } else if (this.opencodeSharedHold === hold) {
        this.opencodeSharedHold = null;
      }
      release();
    };
    const backstop = maxHoldMs === undefined ? null : setTimeout(letGo, maxHoldMs);
    try {
      if (bounded) {
        const deadline = Date.now() + bounded.waitMs;
        while (live()) {
          if (Date.now() >= deadline) return null;
          await new Promise((r) => setTimeout(r, bounded.pollMs ?? 1000));
        }
        const workEnds = Date.now() + bounded.workMs;
        return await fn({ shouldYield: () => Date.now() >= workEnds });
      }
      return await fn({ shouldYield: () => hold.waiting });
    } finally {
      if (backstop) clearTimeout(backstop);
      letGo();
    }
  }

  /**
   * The agents that have a run live now, or one still in setup after run.start (the agent history clean-up skips their homes,
   * BOS-3475: a starting run is about to reopen its session, so its transcript must not go). A run is in `startingAgents` from
   * run.start until start() settles, and in `runs` from before start() settles until it ends, so there is no gap.
   */
  liveAgentIds(): string[] {
    return [...new Set([...[...this.runs.values()].map((r) => r.agentId), ...[...this.startingAgents.values()].map((s) => s.agentId)])];
  }

  /**
   * BOS-4102: the session ids in use now, or that a run was asked to reopen (counted from run.start until the run ends). The
   * shared Claude history clean-up never removes these: a run that waited weeks reopens a transcript older than the keep-for.
   */
  liveSessionIds(): string[] {
    const ids = [...[...this.runs.values()].flatMap((r) => [r.sessionId, r.resumeSessionId]), ...[...this.startingAgents.values()].map((s) => s.resumeSessionId)];
    return [...new Set(ids.filter((id): id is string => !!id))];
  }

  /** The agent session ids live runs are using (the OpenCode prune leaves these alone). */
  activeSessionIds(): string[] {
    return [...this.runs.values()].flatMap((r) => (r.sessionId ? [r.sessionId] : []));
  }

  /** Process group ids of active runs, one per adapter. */
  processGroups(): number[] {
    return [...this.runs.values()].flatMap((r) => (r.child.pid ? [r.child.pid] : []));
  }

  /** Process group id -> run id of the active runs (BOS-3509: the CPU sampler adds up each group). */
  runGroups(): Map<number, string> {
    return new Map([...this.runs.entries()].flatMap(([runId, r]) => (r.child.pid ? [[r.child.pid, runId] as [number, string]] : [])));
  }

  /**
   * BOS-4084: each active run's started program (its group id) and mark, so the memory guard and CPU sampler count every process
   * of the run (run-procs.ts), including commands in a session of their own. Keyed by the same group id as runGroups().
   */
  runRoots(): RunRoot[] {
    return [...this.runs.values()].flatMap((r) => (r.child.pid ? [{ pid: r.child.pid, mark: r.mark, harnessDepth: harnessDepthOf(r.agentKind, this.programLaunch !== null) }] : []));
  }

  /**
   * BOS-4032: ends a run whose programs went over the per-agent memory ceiling (run-mem-guard.ts). All the run's processes are
   * killed at once (no 5 s grace: it may be growing by gigabytes a second), then the run ends with the plain reason. False if
   * it is gone. BOS-4084: "all" includes the commands in a session of their own, found by the run's mark.
   */
  stopForMemory(runId: string, error: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    killGroup(run.child, 0, run.mark);
    run.end?.(error);
    return true;
  }

  /** Ends every run and everything it started, e.g. when the runner shuts down. */
  shutdown() {
    for (const run of this.runs.values()) killGroup(run.child, 2000, run.mark);
  }

  /** Tickets whose /tmp leftovers were already looked for, so a busy ticket's every run doesn't scan /tmp again. */
  private readonly rescued = new Set<string>();

  /** Moves this ticket's /tmp leftovers into its kept scratch (BOS-592); once per ticket per runner process. */
  private rescueTmp(ticketId: string, dirs: string[]) {
    if (this.rescued.has(ticketId) || !this.opts.workspaces) return;
    this.rescued.add(ticketId);
    const moved = dirs.flatMap((d) => (d ? this.opts.workspaces!.rescueTmp(ticketId, d) : []));
    if (moved.length) this.opts.emit({ type: "runner.log", level: "info", message: `Moved ${moved.length} leftover file(s) of ticket ${ticketId} from /tmp into its kept scratch.` });
  }

  /** Whether this runner can fence an agent at all. */
  private canFence(): boolean {
    return (this.opts.fence?.level ?? "unavailable") !== "unavailable";
  }
  /** Whether this run will really work inside the fence: it was asked for, and this runner can do it. */
  private willFence(cmd: StartCommand): boolean {
    return !!cmd.fence && this.canFence();
  }

  /** BOS-4885: every run started outside the fence, whatever tools it was given; ended ones are dropped when it is read. */
  private readonly unfencedRuns = new Set<string>();
  /** An agent is working outside the fence right now, where it could read anything the runner keeps. */
  unfencedRunLive(): boolean {
    for (const id of this.unfencedRuns) if (!this.starting.has(id) && !this.runs.has(id)) this.unfencedRuns.delete(id);
    return this.unfencedRuns.size > 0;
  }

  private starting = new Set<string>();
  /** BOS-3475: run id -> agent (and the session it will reopen) of each run between run.start and the end of its setup (see liveAgentIds, liveSessionIds). */
  private startingAgents = new Map<string, { agentId: string; resumeSessionId: string | null }>();
  private cancelledEarly = new Set<string>();
  /** BOS-4404: the setup step each starting run is on, and its repeat timer, until run.started or its end. */
  private setupSteps = new Map<string, { step: RunSetupStep; timer: ReturnType<typeof setInterval> }>();

  /** BOS-4404: tells the server the run is on this setup step now, and again every RUN_SETUP_REPEAT_MS while it lasts. */
  private setupReport(runId: string, step: RunSetupStep) {
    const send = this.opts.setup;
    if (!send) return;
    const had = this.setupSteps.get(runId);
    if (had) had.step = step;
    else {
      const timer = setInterval(() => {
        const s = this.setupSteps.get(runId);
        if (s) send(runId, s.step);
      }, this.opts.setupTiming?.repeatMs ?? RUN_SETUP_REPEAT_MS);
      timer.unref?.();
      this.setupSteps.set(runId, { step, timer });
    }
    send(runId, step);
  }

  /** BOS-4404: the run started or ended: no more setup reports. */
  private setupDone(runId: string) {
    const s = this.setupSteps.get(runId);
    if (!s) return;
    clearInterval(s.timer);
    this.setupSteps.delete(runId);
  }

  /**
   * BOS-4404: one agent step before run.started, bounded by its deadline. Past it the promise rejects with a named
   * SetupDeadline, which the start's catch turns into the run's error (and finish kills the agent's process group).
   */
  private setupStep<T>(runId: string, step: RunSetupStep, work: () => Promise<T>): Promise<T> {
    this.setupReport(runId, step);
    const ms = this.opts.setupTiming?.deadlinesMs?.[step] ?? SETUP_DEADLINES_MS[step];
    if (!ms) return work();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SetupDeadline(`Couldn't start: the agent didn't ${SETUP_WORDS[step]} within ${Math.round(ms / 60_000) || 1} min (step: ${step}).`)), ms);
    });
    return Promise.race([work(), late]).finally(() => clearTimeout(timer));
  }
  /** BOS-4032: the host refused an agent's oom_score_adj once already (logged then, not on every run). */
  private oomScoreRefused = false;
  /** BOS-4449: a Google run with no fence failed the start-up check once already (agy is a readable download): said once. */
  private agyCheckWarned = false;

  /** BOS-4449: the hardened launch (see opts.programLaunch). */
  private get programLaunch(): ProgramLaunch | null {
    return this.opts.programLaunch === undefined ? programLaunchFromEnv() : this.opts.programLaunch;
  }

  /**
   * BOS-4449: the start-up check (program-check.ts). `program`: false checks the adapter alone (as soon as it answers), true
   * also the program it started. A failure ends the run with the plain message and returns false. Google's agy is a readable
   * file the runner downloads, under a readable start gate, so this check can't pass for it. With a fence, its commands run in
   * an inner one that refuses /proc reads of both (BOS-4549, checked by agy's own canary), so it isn't asked. With no fence
   * they can be read, as BOS-4549 says: logged once, and the run goes on.
   */
  private async checkPrograms(cmd: StartCommand, child: ChildProcess, env: NodeJS.ProcessEnv, program: boolean, finish: (stopReason: string | null, error: string | null) => void): Promise<boolean> {
    const setting = this.opts.programCheck;
    if (setting === false || (setting === undefined && !this.programLaunch)) return true;
    if (!child.pid || !this.runs.has(cmd.runId)) return true;
    if (cmd.agentKind === "antigravity" && this.runs.get(cmd.runId)!.fenced) return true;
    const tuning = typeof setting === "object" ? setting : {};
    const r = await checkRunPrograms({
      adapterPid: child.pid,
      program: agentProgram(cmd.agentKind),
      // The program is found by its process name, so a fork, a tool server or a slow git is never taken for it (round 1).
      programNames: program ? programProcessNames(cmd.agentKind, env) : [],
      secretNames: modelLoginNames(cmd.agentKind),
      ...(tuning.proc ? { proc: tuning.proc } : {}),
      ...(tuning.waitMs !== undefined ? { waitMs: tuning.waitMs } : {}),
    });
    // Stopped, or ended, while the check waited (Rod, round 2): the run is over, and nothing after the check may run.
    if (!this.runs.has(cmd.runId)) return false;
    if (r.ok) {
      // Not the program: a project's local tool server, a hook or a helper holding a login name. Logged, names only; taking the
      // login out of those processes is not this check's job (program-check.ts), so the run goes on.
      if (r.readableWithLogin.length) this.opts.log?.(`run ${cmd.runId}: processes the agent program started can be read by its commands and hold a login name (${r.readableWithLogin.join("; ").slice(0, 300)})`);
      return true;
    }
    if (cmd.agentKind === "antigravity") {
      if (!this.agyCheckWarned) {
        this.agyCheckWarned = true;
        this.opts.log?.(`with the fence off, an agent's own commands can read the logins of a Google run's agy program (${r.reason}); its runs go on`);
      }
      return true;
    }
    this.opts.log?.(`run ${cmd.runId} stopped by the start-up check: ${r.reason}`);
    finish(null, r.message);
    return false;
  }

  handle(command: RunnerCommand) {
    switch (command.type) {
      case "run.start":
        this.starting.add(command.runId);
        if (command.workspace) {
          this.copyUsers.set(command.runId, { ticketId: command.workspace.ticketId, agentStarted: false });
          // BOS-4305: a new run takes the ticket up, so a release still held for the older ones no longer applies. If the
          // ticket is done, the server asks again when this run ends; if it is only merged, the hourly clean-up does.
          this.pendingReleases.delete(command.workspace.ticketId);
        }
        this.startingAgents.set(command.runId, { agentId: command.agentId, resumeSessionId: command.resumeSessionId ?? null });
        void this.start(command).finally(() => {
          this.starting.delete(command.runId);
          this.startingAgents.delete(command.runId);
          this.setupDone(command.runId);
          // BOS-4305: a run that ended during its setup has no agent whose exit would free the copy.
          if (!this.copyUsers.get(command.runId)?.agentStarted) this.leaveCopy(command.runId);
        });
        return;
      case "check.run":
        this.opts.checkJobs?.run(command);
        return;
      case "check.cancel":
        this.opts.checkJobs?.cancel(command.jobId);
        return;
      case "check.ack":
        this.opts.checkJobs?.acknowledge(command.jobId);
        return;
      case "check.bundle": {
        // BOS-1436: pack a job's code for a check worker and upload it; the reply carries only sizes, hashes and refs.
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        const upload = this.opts.uploadCheckBundle;
        if (!ws || !upload) {
          reply(command.requestId, { ok: false, error: "This runner can't pack code for check workers." });
          return;
        }
        const started = Date.now();
        ws.makeCheckBundle(command, (file, meta) => upload(command.jobId, file, meta)).then(
          (data) => {
            this.opts.emit({ type: "runner.log", level: "info", message: `check job ${command.jobId}: ${data.empty ? "the worker already had the code" : `sent ${command.full || !command.haves.length ? "a full" : "a thin"} bundle of ${data.bytes} bytes`} (${Math.round((Date.now() - started) / 1000)} s)` });
            reply(command.requestId, { ok: true, data });
          },
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
        );
        return;
      }
      case "run.cancel": {
        const run = this.runs.get(command.runId);
        if (!run) {
          // Still being set up: stopped before its agent starts. Unknown (lost in a restart, say):
          // say it ended, or the server waits on it forever.
          if (this.starting.has(command.runId)) this.cancelledEarly.add(command.runId);
          else this.opts.emit({ type: "run.ended", runId: command.runId, stopReason: "cancelled", error: null });
          return;
        }
        // A stop means stop: queued messages don't start another turn.
        run.queued.length = 0;
        run.planHeld.length = 0;
        run.stopped = true;
        // BOS-4404: no session yet (the agent is still starting, checking tools or opening it): end the run here.
        if (!run.sessionId && run.abort) run.abort();
        else run.cancel();
        return;
      }
      case "permission.decide":
        // A verdict for a request that is no longer waiting (the run was cancelled or ended, or the runner restarted) reaches nothing: say so, so a card that was answered but never ran can be traced.
        const asked = this.runs.get(command.runId);
        const settle = asked?.pendingPermissions.get(command.requestId);
        if (settle) settle(command.verdict);
        else if (asked?.lapsedPlans.delete(command.requestId)) {
          // Answered while this run is still going: no wake follows, so it is told here. A refusal's feedback arrives as its own message.
          if (command.verdict === "allow") {
            asked.leavePlan = true;
            asked.queued.push(PLAN_NOW_APPROVED);
          }
        } else this.opts.emit({ type: "runner.log", level: "warn", message: `A "${command.verdict}" verdict for permission request ${command.requestId} of run ${command.runId} arrived, but nothing is waiting for it.` });
        return;
      case "workspace.release":
        // BOS-4305: never delete a working folder a live run is using; keep the release for when that run ends.
        if (this.copyInUse(command.ticketId)) {
          this.pendingReleases.set(command.ticketId, command);
          return;
        }
        this.pendingReleases.delete(command.ticketId);
        this.releaseWorkspaceNow(command);
        return;
      case "workspace.file": {
        const reply = this.opts.reply ?? (() => {});
        if (!this.opts.workspaces) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        this.opts.workspaces.readFile({ projectId: command.projectId, ticketId: command.ticketId }, command.path).then(
          (data) => reply(command.requestId, { ok: true, data }),
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err) }),
        );
        return;
      }
      case "workspace.image": {
        const reply = this.opts.reply ?? (() => {});
        try {
          if (!this.opts.workspaces) throw new Error("This runner has no workspace directory configured.");
          reply(command.requestId, { ok: true, data: this.opts.workspaces.readImage(command.ticketId, command.path) });
        } catch (err) {
          reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err) });
        }
        return;
      }
      case "workspace.diff": {
        const reply = this.opts.reply ?? (() => {});
        if (!this.opts.workspaces) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        const spec = { projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl };
        const ws = this.opts.workspaces;
        // A base diff with a default branch needs origin fetched: the merge secrets give that fetch its credential.
        // BOS-4656: a later page of a review diff carries the base and head page 1 used, so the runner diffs that exact pair.
        const pin = command.pinnedBase && command.pinnedHead ? { baseCommit: command.pinnedBase, head: command.pinnedHead } : undefined;
        const work = command.range === "last_turn"
          ? ws.lastTurnDiff(spec)
          : command.baseRef
            ? (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({})).then((secrets) => ws.diff(spec, undefined, command.baseRef, secrets, command.path, pin))
            : ws.diff(spec, undefined, undefined, {}, command.path, pin);
        work.then(
          (data) => reply(command.requestId, { ok: true, data }),
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err) }),
        );
        return;
      }
      case "workspace.head": {
        // BOS-3150: one rev-parse, no fetch or diff, for sweeps that only need the branch head.
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        ws.head({ projectId: command.projectId, ticketId: command.ticketId }).then(
          (head) => reply(command.requestId, { ok: true, data: { head } }),
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
        );
        return;
      }
      case "workspace.branchState": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.branchState({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.baseRef, secrets))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.carried": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.carried({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, command.branches, secrets))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.mergeLine": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.mergeLineConflicts({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, command.branches, secrets))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.trialMerge": {
        // BOS-4470: the read-only trial merge the same-files hold asks before it holds anything.
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.trialMerge(command.projectId, command.target, command.items, command.fetch, secrets, command.repoUrl))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.mainLog": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.mainLog(command.projectId, command.target, command.max, command.filesFor ?? [], secrets, command.repoUrl))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.instructionFiles": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.instructionFiles(command.projectId, command.target, command.max, command.withContent ?? false, secrets, { repoUrl: command.repoUrl, fetch: command.fetch }))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.secretScan": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.secretScan(command.projectId, command.target, secrets, command.repoUrl))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.clash": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.clash({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, secrets))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.covers": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({}))
          .then((secrets) => ws.signoffCovers({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, command.signed, secrets, command.head))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "workspace.verify":
      case "workspace.merge":
      case "workspace.push":
      case "workspace.migrations":
      case "workspace.adoptMerge":
      case "workspace.detect": {
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        const work =
          command.type === "workspace.verify"
            ? ws.verify({ projectId: command.projectId, ticketId: command.ticketId }, command.command, { commit: command.commit, scanList: command.scanList, timeoutMs: command.timeoutMs })
            : (this.opts.resolveCompanyEnv?.("merge") ?? Promise.resolve({})).then((secrets): Promise<unknown> =>
                command.type === "workspace.detect"
                  ? ws.detect({ projectId: command.projectId, repoUrl: command.repoUrl, baseRef: command.baseRef }, secrets)
                  : command.type === "workspace.push"
                    ? ws.pushForReview({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, secrets, command.pin)
                    : command.type === "workspace.adoptMerge"
                      ? ws.adoptMerge({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, secrets)
                      : command.type === "workspace.migrations"
                        ? ws.migrations({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, command.others, secrets)
                        : mergePhaseOf(command) === "invalid"
                          ? Promise.reject(new Error(`The "${command.phase}" merge step needs its commit${command.phase === "finish" ? " and tree" : ""}; nothing was merged.`))
                          : ws.merge({ projectId: command.projectId, ticketId: command.ticketId, repoUrl: command.repoUrl }, command.target, command.message, secrets, mergePhaseOf(command) as MergePhase | null, command.pin, command.expectTree, command.scanList),
              );
        work.then(
          (data) => reply(command.requestId, { ok: true, data }),
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
        );
        return;
      }
      case "workspace.resolve":
      case "workspace.tag": {
        // DR-033: a deploy's commit, and the deploy tag moved after it succeeds. The token is the daemon's own
        // (fetched as a merge's is, logged as deploy_tag for a tag move) and never reaches an agent's session.
        const reply = this.opts.reply ?? (() => {});
        const ws = this.opts.workspaces;
        if (!ws) {
          reply(command.requestId, { ok: false, error: "This runner has no workspace directory configured." });
          return;
        }
        (this.opts.resolveCompanyEnv?.(command.type === "workspace.tag" ? "deploy_tag" : "merge") ?? Promise.resolve({}))
          .then((secrets): Promise<unknown> =>
            command.type === "workspace.tag"
              ? ws.tag({ projectId: command.projectId, repoUrl: command.repoUrl, name: command.name, commit: command.commit, baseRef: command.baseRef }, secrets)
              : ws.resolve({ projectId: command.projectId, repoUrl: command.repoUrl, ref: command.ref, baseRef: command.baseRef }, secrets),
          )
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "credential.check": {
        // Only the setup-token goes to the check, so an API key granted alongside it can't stand in for it (R58).
        const reply = this.opts.reply ?? (() => {});
        const check = this.opts.checkClaude;
        if (!check) {
          reply(command.requestId, { ok: false, error: `This runner is too old to test the token. ${UPDATE_RUNNER}` });
          return;
        }
        (this.opts.resolveCompanyEnv?.("check") ?? Promise.resolve({} as Record<string, string>))
          .then((env) => check(env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } : {}))
          .then(
            (data) => reply(command.requestId, { ok: true, data }),
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "addons.check": {
        const reply = this.opts.reply ?? (() => {});
        checkAddons(addonList(this.opts.baseEnv ?? process.env)).then((data) => reply(command.requestId, { ok: true, data }));
        return;
      }
      case "models.probe": {
        const reply = this.opts.reply ?? (() => {});
        (this.opts.resolveCompanyEnv?.("check") ?? Promise.resolve({} as Record<string, string>))
          .then(async (env) => {
            // BOS-616, BOS-4519: the probe opens an OpenCode database too (the shared one), so it waits for that hold as well.
            for (let h = this.opencodeHeld ?? this.opencodeSharedHold; command.agentKind === "opencode" && h; h = this.opencodeHeld ?? this.opencodeSharedHold) await h.promise;
            return env;
          })
          .then((env) => probeModels(command.agentKind, env, { baseEnv: this.opts.baseEnv, adapterBin: this.opts.adapterBins?.[command.agentKind] }))
          .then(
            (models) => {
              if (models.length) {
                this.reportedModels.set(command.agentKind, JSON.stringify(models));
                this.opts.emit({ type: "runner.models", agentKind: command.agentKind, models });
              }
              reply(command.requestId, { ok: true, data: { models } });
            },
            (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 1000) }),
          );
        return;
      }
      case "antigravity.signin.start":
      case "antigravity.signin.code":
      case "antigravity.signout":
      case "antigravity.usage": {
        // BOS-3379. The one-time code goes straight to agy's prompt; no error or log below ever carries it.
        const reply = this.opts.reply ?? (() => {});
        const agy = this.opts.antigravity;
        if (!agy) {
          reply(command.requestId, { ok: false, error: "This runner can't run Google's agy tool (it is older than BOS-3379)." });
          return;
        }
        const work: Promise<unknown> =
          command.type === "antigravity.signin.start"
            ? agy.startSignIn().then((r) => (agy.startTimer(), r))
            : command.type === "antigravity.signin.code"
              ? agy.submitCode(command.code)
              : command.type === "antigravity.signout"
                ? agy.signOut()
                : agy.read();
        work.then(
          (data) => reply(command.requestId, { ok: true, data }),
          (err) => reply(command.requestId, { ok: false, error: String((err as Error)?.message ?? err).slice(0, 500) }),
        );
        return;
      }
      case "chatgpt.signin.start":
      case "chatgpt.signin.finish":
      case "chatgpt.signout":
      case "chatgpt.check": {
        // BOS-4885. The pasted address holds a one-time code: only ChatgptSignin's own fixed sentences are ever sent back.
        const reply = this.opts.reply ?? (() => {});
        const chatgpt = this.opts.chatgpt;
        if (!chatgpt) {
          reply(command.requestId, { ok: false, error: "This runner can't sign in with ChatGPT." });
          return;
        }
        const work: Promise<unknown> =
          command.type === "chatgpt.signin.start"
            ? chatgpt.start({ freshAccount: command.freshAccount })
            : command.type === "chatgpt.signin.finish"
              ? chatgpt.finish(command.address)
              : command.type === "chatgpt.signout"
                ? chatgpt.signOut()
                : chatgpt.check();
        work.then(
          (data) => reply(command.requestId, { ok: true, data }),
          (err) => reply(command.requestId, { ok: false, error: err instanceof ChatgptSigninError ? err.message : "The runner couldn't do that because of a fault of its own. Try again." }),
        );
        return;
      }
      case "run.message": {
        const run = this.runs.get(command.runId);
        if (!run) {
          this.opts.emit({ type: "runner.log", level: "warn", message: `A message for run ${command.runId} arrived after it ended.` });
          return;
        }
        // BOS-4305: before anything goes to the agent, notice a working copy that went missing: a run that goes on can only
        // have every read and write refused, so it ends now with a clear reason and a fresh run starts from the branch.
        if (this.workspaceGone(command.runId, run)) return;
        if (command.steer && run.steer && !command.interrupt) {
          if (run.planWaits.size) run.planHeld.push(command.text);
          else if (run.planCut) run.queued.push(command.text);
          else this.steerInto(command.runId, run, command.text);
          return;
        }
        run.queued.push(command.text);
        if (command.interrupt) run.cancel();
        else if (command.atNextStep && !run.steer) this.cancelAtNextStep(command.runId, run);
        return;
      }
    }
  }

  private steerInto(runId: string, run: RunState, text: string) {
    // Not awaited, so handle stays synchronous. Queue only when the steer didn't inject, so the
    // message is never delivered twice; a run that ended meanwhile gets nothing.
    const runEmit = run.emit ?? this.opts.emit;
    void run.steer!(text).then((outcome) => {
      if (outcome === "injected") {
        runEmit({ type: "run.update", runId, update: { kind: "message_delivered", text: text.slice(0, 4000), fullLength: text.length, steered: true } });
      } else if (this.runs.get(runId) === run) {
        run.queued.push(text);
      } else {
        this.opts.emit({ type: "runner.log", level: "warn", message: `A message for run ${runId} arrived after it ended.` });
      }
    });
  }

  /**
   * BOS-4305: ends the run (and says so) when its ticket's working folder is no longer there: every tool call would fail from
   * then on, and a fenced run can't be given a rebuilt folder. Returns whether the run was ended.
   */
  private workspaceGone(runId: string, run: RunState): boolean {
    const spec = run.workspace;
    const workspaces = this.opts.workspaces;
    if (!spec || !workspaces) return false;
    const dir = run.cwd ?? (spec.review ? workspaces.reviewDir(spec.ticketId) : workspaces.ticketDir(spec.ticketId));
    if (!this.runs.has(runId)) return true;
    if (existsSync(dir)) return false;
    this.opts.log?.(`run ${runId}: ticket ${spec.ticketId}'s working folder is gone (${dir}); ending the run.`);
    if (run.end) run.end(workspaceGoneError(spec.ticketId));
    else if (run.abort) run.abort();
    else run.cancel();
    return true;
  }

  /**
   * BOS-3731: a message queued for an agent that can't be steered (OpenCode) is read only when its turn ends, and for
   * OpenCode one turn is the whole job. So once no tool call is open (or after 2 minutes, with no permission card
   * waiting on an answer) the turn is cancelled once; the queued text then runs as the next turn of the same session,
   * so the agent still commits, writes its state note and ends. A second message while one waits rides the same cancel.
   */
  private cancelAtNextStep(runId: string, run: RunState) {
    if (run.nextStepPoll) return;
    const deadline = Date.now() + (this.opts.atNextStep?.waitMs ?? AT_NEXT_STEP_WAIT_MS);
    const stop = () => {
      if (run.nextStepPoll) clearInterval(run.nextStepPoll);
      run.nextStepPoll = undefined;
    };
    const look = () => {
      // The run ended, or the turn ended on its own and the loop took the text: nothing left to cancel.
      if (this.runs.get(runId) !== run || !run.queued.length) return stop();
      if (run.openCalls.size > 0 && Date.now() < deadline) return;
      // An open permission card is the owner's or the CEO's to answer; cancelling would drop it.
      if (run.pendingPermissions.size > 0) return;
      stop();
      this.opts.log?.(`run ${runId}: cancelling the turn so a message waiting for the agent's next step is delivered (${run.openCalls.size} tool call(s) still open)`);
      run.cancel();
    };
    run.nextStepPoll = setInterval(look, this.opts.atNextStep?.pollMs ?? 1000);
    run.nextStepPoll.unref?.();
    look();
  }

  private launchEnv(cmd: StartCommand, secrets: Record<string, string>, precomputedClaudeAuthPlan?: ClaudeAuthPlan | null): NodeJS.ProcessEnv {
    const base = this.opts.baseEnv ?? process.env;
    const env: NodeJS.ProcessEnv = {};
    for (const k of BASE_ENV_KEYS) if (base[k] !== undefined) env[k] = base[k];
    // The daemon's own temp folder goes on even when the base env is a trimmed one: in a fenced check job /tmp
    // is refused, and Claude Code's own /tmp/claude-<uid> then ends the session with "Internal error" (BOS-1067).
    // Only a caller that hands in its own trimmed base env gets this (the daemon passes none, so a normal runner
    // changes nothing). The check job's code may be older than the branch, so only TMPDIR can be counted on.
    if (this.opts.baseEnv !== undefined && process.env.TMPDIR !== undefined) {
      env.TMPDIR ??= process.env.TMPDIR;
      env.CLAUDE_CODE_TMPDIR ??= process.env.CLAUDE_CODE_TMPDIR ?? process.env.TMPDIR;
    }
    // The git credential stays with the daemon, which pushes and fetches itself (BOS-322): the session gets
    // every other granted secret, and a push from inside it fails fast instead of prompting.
    Object.assign(env, withoutGitCredentials(secrets), { GIT_TERMINAL_PROMPT: "0", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    // BOS-4417: strip shell/config hijack vars and neutralize mid-run git hook/fsmonitor/credential-helper/global-config writes.
    applyProtectedLaunchEnv(env);
    // BOS-4439: a tool server's login is never in the program's start-up environment, which every command inherits and which a
    // command can read from /proc. The program gets it as a header from the runner's own copy of the secret (session set-up).
    const toolLogins = leaveToolLoginsOut(env, cmd.agentKind, cmd.mcpServers);
    for (const name of toolLogins.kept) {
      // BOS-4627: paid Claude API-key logins are stripped below (never kept in Claude's start-up env), so don't log the old line for them.
      if (cmd.agentKind === "claude" && (CLAUDE_API_KEY_LOGINS as readonly string[]).includes(name)) continue;
      this.opts.log?.(`run ${cmd.runId}: tool-server login ${name} is also this agent's own model login, so it stays in the program's environment`);
    }
    if (cmd.agentKind === "claude") {
      // BOS-4627: withhold all four paid Claude API-key logins from Claude's start-up environment so they never reach
      // commands, hooks, snapshots, tool servers or git. Subscription runs (CLAUDE_CODE_OAUTH_TOKEN) bypass the relay.
      const claudePlan = precomputedClaudeAuthPlan !== undefined ? precomputedClaudeAuthPlan : planClaudeAuth(secrets);
      prepareClaudeRelayLaunchEnv(env, claudePlan);
      if (cmd.model && !CLAUDE_ALIASES.has(cmd.model)) {
        // ACP refuses unlisted models; pinning the alias at launch works (spike S2).
        env.ANTHROPIC_DEFAULT_OPUS_MODEL = cmd.model;
        // BOS-4668: Claude Code falls back to 32,000 max output tokens for models absent from its
        // built-in list (e.g. claude-opus-5-6 on 2.1.316). Set 128000 unless a granted value is
        // already set; Claude Code clamps lower-cap helpers (claude-haiku-4-5 -> 64000) and keeps
        // the same autocompact threshold.
        if (!env.CLAUDE_CODE_MAX_OUTPUT_TOKENS?.trim()) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = "128000";
      }
    }
    if (cmd.agentKind === "codex") {
      // Codex's default mode sends approvals to its own reviewer instead of Boss Man (spike S2).
      // BOS-4417, BOS-4629: mergeCodexConfig also pins approvals, sandbox, login shells, hooks and a skill's own tool servers.
      env.INITIAL_AGENT_MODE = "workspace-write";
      const existing = base.CODEX_CONFIG ? (JSON.parse(base.CODEX_CONFIG) as Record<string, unknown>) : {};
      const existingProviders =
        typeof existing.model_providers === "object" && existing.model_providers !== null && !Array.isArray(existing.model_providers)
          ? (existing.model_providers as Record<string, unknown>)
          : {};
      if (cmd.planAuth === "chatgpt") {
        // BOS-4886: a run paid from the ChatGPT plan uses ONLY the runner's 1-hour access token, never a granted API key.
        delete env.OPENAI_API_KEY;
        delete env.CODEX_API_KEY;
      } else {
        // An API-key run never sees the ChatGPT plan token even if something set it in the base environment.
        delete env[CHATGPT_PLAN_ENV_NAME];
      }
      // BOS-4439: Codex keeps its own model login in the commands it runs unless its shell environment policy says otherwise.
      env.CODEX_CONFIG = JSON.stringify({
        ...mergeCodexConfig(existing, cmd.model),
        ...(cmd.planAuth === "chatgpt"
          ? {
              model_provider: CHATGPT_PLAN_PROVIDER_ID,
              model_providers: {
                ...existingProviders,
                [CHATGPT_PLAN_PROVIDER_ID]: {
                  name: "ChatGPT plan",
                  base_url: this.opts.chatgptPlanBaseUrl ?? CHATGPT_PLAN_BASE_URL,
                  env_key: CHATGPT_PLAN_ENV_NAME,
                  wire_api: "responses",
                  requires_openai_auth: false,
                  supports_websockets: false,
                },
              },
            }
          : {}),
        shell_environment_policy: codexShellPolicy(existing.shell_environment_policy),
      });
      // BOS-4629: the adapter otherwise drops an attached server when a config file already uses its name.
      env.DISABLE_MCP_CONFIG_FILTERING = "true";
    }
    // shortcut: owner chat (boardToolsOnly) denies edit/bash/web but leaves OpenCode's read-only tools on, upgrade if they must go too.
    if (cmd.agentKind === "opencode") {
      Object.assign(env, opencodeEnv(secrets.OPENCODE_CONFIG_CONTENT ?? base.OPENCODE_CONFIG_CONTENT, cmd.boardToolsOnly ? "deny" : "ask", isInfiniteModel(cmd.model), undefined, syntheticModelsFor(secrets)));
      // BOS-4439: OpenCode starts its commands through $SHELL, so the wrapper takes the model login names out of them.
      Object.assign(env, openCodeShellEnv(base.SHELL));
    }
    // BOS-3379: Google's agy never updates itself; a new version is a reviewed change to agy-pin.ts.
    // BOS-4616: and its local server answers only a caller with this run's own token. Both after the secrets, so none overrides them.
    if (cmd.agentKind === "antigravity") Object.assign(env, { AGY_CLI_DISABLE_AUTO_UPDATE: "true", [AGY_SERVER_ENV_NAME]: newAgyServerToken() });
    if (this.opts.coordDir) Object.assign(env, checkQueueEnv(this.opts.coordDir, base.BOSSMAN_CHECK_SLOT));
    // Kept scratch (BOS-592): proofs and check logs that /tmp loses on every restart. Made here so a command
    // that only wants to write into it never has to, and reported as a warning when it can't be made.
    // Its own session marker, so a check script can tell a run from a shell a person is using (BOS-592).
    // Every harness the runner starts (Claude, Codex, OpenCode) gets the marker; scripts/check-all.sh and
    // scripts/vitest-guard.mjs refuse a hand-run full check or whole-suite run when they see it. CLAUDECODE only
    // covers Claude Code. Set last so a granted secret can't override it.
    env.BOSSMAN_AGENT_SESSION = "1";
    // Commits say who made them (BOS-255). A user.name an earlier run set in the copy's config would otherwise
    // be used; env beats config. Set last so a secret can't override it.
    if (cmd.agentName) Object.assign(env, gitAuthorEnv(cmd.agentName));
    if (cmd.workspace && typeof this.opts.workspaces?.scratchDir === "function") {
      const dir = this.opts.workspaces.scratchDir(cmd.workspace.ticketId);
      try {
        mkdirSync(dir, { recursive: true });
        env.BOSSMAN_SCRATCH = dir;
        // The sweep ages a scratch folder by its own mtime, so a run starting on it keeps it.
        const now = new Date();
        utimesSync(dir, now, now);
      } catch (err) {
        this.opts.log?.(`couldn't make or refresh the kept scratch for ticket ${cmd.workspace.ticketId}: ${String((err as Error)?.message ?? err)}`);
      }
    } else if (!cmd.workspace && cmd.scratchId && typeof this.opts.workspaces?.openNoCheckoutScratch === "function") {
      // BOS-4472: a run with no checkout (a no-repo ticket, or no ticket) had no BOSSMAN_SCRATCH at all, and the fence refuses /tmp.
      try {
        env.BOSSMAN_SCRATCH = this.opts.workspaces.openNoCheckoutScratch(cmd.scratchId);
      } catch (err) {
        this.opts.log?.(`couldn't make the kept scratch ${cmd.scratchId}: ${String((err as Error)?.message ?? err)}`);
      }
    }
    // Which ticket this run is for, so a check script that can't write the scratch itself (a fenced run) leaves its log
    // in /tmp under a name the runner moves into the scratch at its next start (BOS-592).
    if (cmd.workspace) env.BOSSMAN_TICKET = cmd.workspace.ticketId;
    return env;
  }

  /**
   * BOS-4044: makes OpenCode's config folder (`<xdgConfigHome>/opencode`) not writable before OpenCode starts, so it skips
   * the plugin install it would run inside the agent program (3 to 8+ GB on a new agent's first start, BOS-4037). Fails the
   * run's start when it can't: starting unprepared is the outage. A runner running as root can't close it (root ignores the
   * mode), which the log says.
   */
  private closeOpencodeConfigHome(xdgConfigHome: string) {
    let r: ReturnType<typeof prepareOpencodeConfigHome>;
    try {
      r = prepareOpencodeConfigHome(xdgConfigHome);
    } catch (err) {
      throw new Error(`OpenCode's config folder couldn't be closed against its first-start install: ${String((err as Error)?.message ?? err)}`);
    }
    if (r.removed.length) this.opts.log?.(`removed planted OpenCode config before a run started: ${r.removed.join(", ")}`);
    if (!r.closed) this.opts.log?.("OpenCode's config folder could not be made read-only (the runner runs as root): its first start may install its plugin and use 3 GB or more.");
  }

  /**
   * Sets a fenced run up (BOS-321): the agent's own home (HOME, harness state, caches) under
   * agentsRoot, a temp folder for this run, the project's shared Claude memory linked in, and
   * the command that starts the adapter inside the fence. Changes env in place.
   */
  private fenceRun(cmd: StartCommand, env: NodeJS.ProcessEnv, bin: string, args: string[], skillsDir: string | null, extra?: { readWrite: string[]; readOnly: string[] }) {
    const fence = this.opts.fence!;
    const base = this.opts.baseEnv ?? process.env;
    if (!/^[0-9a-f-]{36}$/i.test(cmd.agentId) || !/^[0-9a-f-]{36}$/i.test(cmd.runId)) throw new Error("the agent or run id isn't a UUID");
    const home = path.join(fence.agentsRoot, cmd.agentId);
    // The run's temp folder (it holds the run's mcp.json while the session opens) sits outside the agent's home:
    // the home is granted to every run of that agent, so two runs of one agent at once could read each other's (BOS-555 G1).
    const tmpRoot = runTmpRoot(fence);
    // A short name, not the 36-character run id: a Unix socket under TMPDIR must fit in 107 bytes (BOS-1087).
    const tmpName = shortTmpName(cmd.runId, this.liveTmpNames);
    this.liveTmpNames.add(tmpName);
    const tmp = path.join(tmpRoot, tmpName);
    const dirs = { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"), XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"), XDG_DATA_HOME: path.join(home, ".local", "share"), XDG_STATE_HOME: path.join(home, ".local", "state") };
    // Only `home` itself is created here under runner-owned `agentsRoot`; everything inside `home` (opening, clearing non-folders,
    // creating subdirectories, closing OpenCode's config folder, linking Claude memory) runs inside the Landlock clean-up child.
    mkdirSync(home, { recursive: true });
    // No agent is granted the root, but its parts are still made only through real folders, as the home's are.
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    // A leftover with this run's id (a crash mid-start) goes first; rmSync removes a link, never what it points at.
    rmSync(tmp, { recursive: true, force: true });
    if (!realDirsUnder(tmpRoot, tmpName)) throw new Error(`the run's temp folder ${tmp} isn't a folder.`);
    chmodSync(tmp, 0o700);
    Object.assign(env, { HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp }, dirs);
    // The shared repo's root is read-only to the agent, where auto-gc and pack-refs would write.
    addGitConfig(env, "gc.auto", "0");

    const readWrite: string[] = [];
    if (fence.pnpmStore) {
      // pnpm keeps the store's location in HOME's config; without this it starts a new store in the worktree.
      mkdirSync(fence.pnpmStore, { recursive: true });
      Object.assign(env, storeEnv(fence.pnpmStore));
      readWrite.push(fence.pnpmStore);
    }
    // The ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592): the agent writes its proofs and logs there, and
    // nothing else on the workspaces root is granted, so it reaches no other ticket's folder.
    if (env.BOSSMAN_SCRATCH) readWrite.push(env.BOSSMAN_SCRATCH);
    // WebKit's media temp folder (BOS-3846): without it a Safari-engine check can't play a video that buffers to disk.
    readWrite.push(...webkitMediaGrant());
    const readOnlyExtra: string[] = [];
    if (this.opts.coordDir) {
      const grant = checkQueueGrant(this.opts.coordDir);
      readWrite.push(grant.readWrite);
      readOnlyExtra.push(grant.readOnly);
    }
    let repo: ReturnType<typeof repoGrant> | undefined;
    let memoryLink: { target: string; link: string } | undefined;
    if (cmd.workspace && this.opts.workspaces) {
      repo = repoGrant(this.opts.workspaces.repoDir(cmd.workspace.projectId));
      // Claude Code keeps a project's auto-memory under its config folder, keyed by the git root: the
      // ticket's clone itself. Agents share the project's, so the
      // agent's own folder links that key to the shared one, granted alone.
      const shared = base.CLAUDE_CONFIG_DIR;
      if (shared && cmd.agentKind === "claude") {
        const memory = path.join(shared, "projects", claudeProjectSlug(repo.bare), "memory");
        const link = path.join(dirs.CLAUDE_CONFIG_DIR, "projects", claudeProjectSlug(cmd.cwd), "memory");
        mkdirSync(memory, { recursive: true });
        memoryLink = { target: memory, link };
        readWrite.push(memory);
      }
    }
    const real = (p: string | undefined) => {
      try {
        return p ? realpathSync(p) : null;
      } catch {
        return null;
      }
    };
    const onPath = (b: string) => (b.includes("/") ? b : (env.PATH ?? "").split(":").map((d) => path.join(d, b)).find((p) => existsSync(p)));
    const readOnly = [
      skillsDir,
      real(onPath(bin)) && path.dirname(real(onPath(bin))!),
      // BOS-4627: Claude's one-shot apiKeyHelper runs through the runner's Node executable inside the fence.
      real(process.execPath) && path.dirname(real(process.execPath)!),
      real(base.CLAUDE_CODE_EXECUTABLE) && path.dirname(real(base.CLAUDE_CODE_EXECUTABLE)!),
      // BOS-4449: Codex's native program, which its adapter starts directly on a hardened runner (under /usr in the image).
      real(env.CODEX_PATH) && path.dirname(real(env.CODEX_PATH)!),
      // The Claude pack (DR-050): the adapter and Claude Code live here, mounted read-only into the
      // container. Granted read-only, so an agent can't change the binary it runs (BOS-972).
      real(base.BOSSMAN_CLAUDE_PACK),
      base.NPM_CONFIG_PREFIX,
      base.PLAYWRIGHT_BROWSERS_PATH,
      ...(base.NODE_PATH ?? "").split(":"),
      ...readOnlyExtra,
      // BOS-3379: a Google run reads the pinned agy binary's folder, nothing more of the antigravity root.
      ...(extra?.readOnly ?? []),
    ].filter((p): p is string => !!p);
    // BOS-3379: a Google run is granted its own agy folder (with its private copy of the sign-in), never the shared one.
    if (extra) readWrite.push(...extra.readWrite);
    const rules = fenceProfile({ cwd: cmd.cwd, home, tmp, repo, readOnly, readWrite });
    const homePrep: Pick<PrepareHomeOp, "home" | "dirs" | "closeOpencodeConfig" | "memoryLink"> = {
      home,
      dirs: Object.values(dirs),
      // BOS-4044: OpenCode's first start on a config folder with no plugin install balloons to 3 to 8+ GB; closed inside the fence.
      ...(cmd.agentKind === "opencode" ? { closeOpencodeConfig: dirs.XDG_CONFIG_HOME } : {}),
      ...(memoryLink ? { memoryLink } : {}),
    };
    return { command: fencedCommand(rules, bin, args), tmp, rules, homePrep };
  }

  private async start(cmd: StartCommand) {
    const rawEmit = this.opts.emit;
    const runId = cmd.runId;
    const reasoning = new ReasoningBuffer((text) => rawEmit({ type: "run.update", runId, update: { kind: "reasoning", text, at: new Date().toISOString() } }));
    const emit = (event: RunnerEvent) => {
      if (event.type === "run.update" && (event.update as { kind?: string } | null)?.kind === "reasoning") {
        reasoning.add(String((event.update as { text?: unknown }).text ?? ""));
        return;
      }
      // A non-reasoning run.update (a tool call, reply, checkpoint or message) or the run's own boundary flushes the
      // pending reasoning first and starts a new streak, so the Thinking trace keeps its step order (BOS-4755).
      if (event.type === "run.update" || event.type === "run.ended" || event.type === "run.started" || event.type === "run.workspace" || event.type === "run.permission_request") reasoning.reset();
      rawEmit(event);
    };
    let lastCostMicros = 0;
    let costBaselineNeeded = false;
    let lastContextUsed = -Infinity;
    let lastQuota = "";
    const message = new MessageBlocks();

    // Infinite mode's model is `hf/infinite:...` on the provider the runner adds; the server stores the same model as
    // `synthetic/infinite:...`. Rewritten here, before the session opens and run.started is emitted, so the launch
    // model and the reported one agree (BOS-279).
    if (cmd.agentKind === "opencode" && isInfiniteModel(cmd.model)) cmd = { ...cmd, model: infiniteLaunchModel(cmd.model!) };

    // The OpenCode adapter reports a list-price *guess* for the providers Boss Man has no first-party price for
    // (Synthetic DeepSeek, and an Ollama Cloud model the price table has no row for): a 0-token Kimi run recorded $0.32,
    // about 3% of the spend page that nobody spent (BOS-3208). Such a figure is not sent, so no cost event is written
    // and plan use for that run is tokens-only. Ollama Cloud's model is now priced from ollama.com/pricing (BOS-3377), so
    // its figure is kept: when the server doesn't send the provider, "ollama/<name>" in the model says it is Ollama's.
    // A Claude model, or a Codex plan run on a gpt-* model, keeps its figure.
    const recordsCost = recordsPlanCost(null, cmd.model);

    // Fail closed (BOS-373, DR-047): a run asked to be fenced never starts unfenced on its own. Unfenced, it runs as the
    // runner's own user and can read the runner's key and the git login of a daemon fetch. Only the owner's choice (fence
    // Off, so no fence is asked for) runs agents unfenced. A run limited to Boss Man's own tools (owner chat) may start
    // unfenced on a runner that can't fence, so the owner can still talk to the CEO there.
    if (cmd.fence && !cmd.boardToolsOnly && !this.canFence()) {
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: FENCE_UNAVAILABLE_ERROR });
      return;
    }
    // BOS-4885: an agent outside the fence could read the owner's ChatGPT login, so it goes first, and no new one is saved
    // while this run lives. When it can't be removed, the run doesn't start. A run limited to Boss Man's own tools counts too:
    // Codex, OpenCode and Google agents keep a way to read files, and Claude Code still runs the hooks a project's settings name.
    if (!this.willFence(cmd)) {
      this.unfencedRuns.add(runId);
      try {
        await this.opts.chatgpt?.removeForUnfenced();
      } catch {
        emit({ type: "run.ended", runId, stopReason: null, error: CHATGPT_NOT_REMOVED });
        return;
      }
    }

    // BOS-4886: a ChatGPT plan run requires the runner's kept sign-in and never falls back to a paid API key.
    if (cmd.planAuth === "chatgpt") {
      if (cmd.agentKind !== "codex") {
        emit({ type: "run.ended", runId, stopReason: null, error: `${CHATGPT_SIGNIN_NEEDED} Only Codex runs can use your ChatGPT plan.` });
        return;
      }
      if (!this.opts.chatgpt) {
        emit({ type: "run.ended", runId, stopReason: null, error: `${CHATGPT_SIGNIN_NEEDED} ${CHATGPT_ERRORS.signed_out}` });
        return;
      }
    }

    // BOS-2182: no new run while the disk is almost full; it starts by itself once space is back. Runs already going are left alone.
    if (this.opts.diskGuard) {
      const room = await this.opts.diskGuard.waitForRoom({
        cancelled: () => this.cancelledEarly.has(cmd.runId),
        onHold: (reason) => {
          emit({ type: "run.update", runId: cmd.runId, update: { kind: "agent_message", text: reason } });
          emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId} is held: ${reason}` });
        },
      });
      if (!room) {
        this.cancelledEarly.delete(cmd.runId);
        emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
        return;
      }
    }

    let env: NodeJS.ProcessEnv;
    let secrets: Record<string, string>;
    this.setupReport(cmd.runId, "secrets");
    try {
      // BOS-2526: right after a server restart the server's address answers nothing for a minute or two, and a run
      // dispatched in that gap used to end at once on "fetch failed". A network failure or a 5xx is tried again with a
      // growing pause until the budget is up or the run is cancelled; a 4xx (refused, not a gap) fails at once.
      const giveUpAt = Date.now() + (this.opts.secretsRetry?.budgetMs ?? 3 * 60_000);
      for (let attempt = 1; ; attempt++) {
        try {
          secrets = await this.opts.resolveEnv(cmd.runId);
          break;
        } catch (err) {
          if (/HTTP 4\d\d/.test(String(err)) || Date.now() >= giveUpAt) throw err;
          if (this.cancelledEarly.has(cmd.runId)) {
            this.cancelledEarly.delete(cmd.runId);
            emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
            return;
          }
          if (attempt === 1) emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId} can't reach the server for its secrets (${String(err)}); trying again until it answers.` });
          const base = this.opts.secretsRetry?.delayMs ?? 1_000;
          await new Promise((r) => setTimeout(r, Math.min(base * 2 ** (attempt - 1), this.opts.secretsRetry?.maxDelayMs ?? 10_000)));
        }
      }
    } catch (err) {
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: secretsLoadError(err) });
      return;
    }
    let claudeAuthPlan: ClaudeAuthPlan | null = null;
    try {
      // BOS-4306: Synthetic's own list (no key needed to read it), so a model models.dev hasn't listed yet still runs.
      if (cmd.agentKind === "opencode" && secrets.SYNTHETIC_API_KEY) await refreshSyntheticModels();
      if (cmd.agentKind === "claude") claudeAuthPlan = planClaudeAuth(secrets);
      env = this.launchEnv(cmd, secrets, claudeAuthPlan);
    } catch (err) {
      // BOS-4439: a tool-server list the strip can't read ends the run here, in its own words; it never starts with the login passed on.
      // Otherwise the keys arrived and what failed is the agent's own settings: the OpenCode settings text says what to fix, and any
      // other fault (a bad CODEX_CONFIG in the runner's environment) gets a plain sentence before its raw message.
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: err instanceof CommandEnvError ? `This run was not started: ${err.message}.` : agentSettingsError(err) });
      return;
    }

    let reviewed = this.opts.reviewed;
    // An unfenced run's home is the runner's to clean. Local tests that inherit the host's HOME without protectHome keep it as it is.
    const ownHome = this.opts.protectHome ?? Boolean(this.opts.baseEnv?.HOME && this.opts.baseEnv.HOME !== process.env.HOME);
    if (cmd.workspace) {
      if (!this.opts.workspaces) {
        emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: "This runner has no workspace directory configured." });
        return;
      }
      const spec = cmd.workspace;
      this.setupReport(cmd.runId, "workspace");
      try {
        const workspaces = this.opts.workspaces;
        // Many runs start together after a restart and the repo lock is shared with merge checks, so a
        // wait that only timed out on the lock is tried again (BOS-331) until the run is cancelled or
        // the limit is up; any other failure ends the run at once.
        const giveUpAt = Date.now() + (this.opts.lockRetryMs ?? 30 * 60_000);
        const withLockRetry = async <T>(prepare: () => Promise<T>): Promise<T> => {
          for (let attempt = 1; ; attempt++) {
            try {
              return await prepare();
            } catch (err) {
              if (!(err instanceof RepoLockTimeout) || Date.now() >= giveUpAt || this.cancelledEarly.has(cmd.runId)) throw err;
              if (attempt === 1) emit({ type: "runner.log", level: "info", message: `Run ${cmd.runId} is waiting for the repo lock before it can start; trying again until it frees.` });
              await new Promise((r) => setTimeout(r, this.opts.lockRetryDelayMs ?? 5_000 + Math.random() * 5_000));
            }
          }
        };
        if (spec.review) {
          cmd = { ...cmd, cwd: (await withLockRetry(() => workspaces.ensureReview(spec, secrets))).path };
          // BOS-693: the reviewer can run the ticket's tests in place, from the shared store. Outside the repo lock,
          // and a failed install never stops the review: the reviewer can still read the work, or install by hand.
          const deps = await workspaces.installReviewDeps(spec);
          if (!deps.installed && deps.detail !== "not a pnpm project") emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: couldn't install the review copy's packages (${deps.detail}).` });
        } else {
          const ws = await withLockRetry(() => workspaces.ensure(spec, secrets));
          cmd = { ...cmd, cwd: ws.path };
          emit({ type: "run.workspace", runId: cmd.runId, ticketId: spec.ticketId, branch: ws.branch, baseCommit: ws.baseCommit, created: ws.created, restoredPatch: ws.restoredPatch });
        }
        // BOS-853: the agent's `git fetch` reads origin from the shared repo's origin view, with no login; its pushes go nowhere.
        for (const [key, value] of workspaces.copyGitConfig(spec.projectId)) addGitConfig(env, key, value);
        // BOS-4417: without the reviewed versions the run still starts; the reset below then keeps none of the copy's harness config.
        const { cwd } = cmd;
        reviewed = await workspaces.reviewedFiles(spec, cwd).catch((err: unknown) => {
          emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: couldn't read the project's reviewed config files: ${String((err as Error)?.message ?? err).slice(0, 300)}` });
          return undefined;
        });
      } catch (err) {
        // A reason the workspace already words for the owner (a damaged or old copy) goes first; any other comes under Details.
        const message = String((err as Error)?.message ?? err).slice(0, 500);
        emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: err instanceof PlainGitError ? `This run didn't start. ${message}` : withDetails("This run didn't start because the runner couldn't prepare the ticket's working copy.", message) });
        return;
      }
      // A fenced run links it in the agent's own home instead (fenceRun).
      if (cmd.agentKind === "claude" && isClone(cmd.cwd) && !this.willFence(cmd)) {
        const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(env.HOME ?? "", ".claude");
        try {
          // BOS-4417: not through a link an earlier run left in the folder's place (the reset below comes after this write).
          const cleared: string[] = [];
          if (ownHome && env.HOME) for (const dir of [configDir, path.join(configDir, "projects")]) clearNonFolders(env.HOME, dir, cleared);
          if (cleared.length) emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: removed what stood where Claude Code's folders go: ${cleared.join(", ")}` });
          linkSharedMemory(configDir, cmd.cwd, this.opts.workspaces.repoDir(spec.projectId));
        } catch (err) {
          emit({ type: "runner.log", level: "warn", message: `Couldn't link ticket ${spec.ticketId}'s copy to the project's shared Claude memory: ${String((err as Error)?.message ?? err).slice(0, 300)}` });
        }
      }
    }

    // Skills (R71) go in a folder of their own, passed to Claude as an extra directory, so its
    // .claude/skills are loaded without touching the repo's worktree or the shared home.
    let skillsDir: string | null = null;
    // BOS-3670: a held OpenCode run needs the folder even with no skills: it also carries the runner's own small plugin.
    const prepareHold = cmd.agentKind === "opencode" && (cmd.holdProjectInstructions || cmd.workspace);
    if ((cmd.skills?.length && (cmd.agentKind === "claude" || cmd.agentKind === "opencode")) || prepareHold) {
      try {
        skillsDir = writeSkills(path.join(this.opts.skillsRoot ?? path.join(tmpdir(), "bossman-skills"), cmd.runId), cmd.skills ?? []);

        if (prepareHold) mkdirSync(skillsDir, { recursive: true });
        // OpenCode takes the folder through its config, the same files Claude gets (BOS-2264).
        if (cmd.agentKind === "opencode" && cmd.skills?.length) Object.assign(env, opencodeEnv(env.OPENCODE_CONFIG_CONTENT, cmd.boardToolsOnly ? "deny" : "ask", isInfiniteModel(cmd.model), path.join(skillsDir, ".claude", "skills"), syntheticModelsFor(env)));
      } catch (err) {
        emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: skillsSetupError(err) });
        return;
      }
    }
    const dropSkills = () => skillsDir && rmSync(skillsDir, { recursive: true, force: true });
    if (this.cancelledEarly.delete(cmd.runId)) {
      dropSkills();
      emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
      return;
    }

    let bin: string;
    // BOS-3379: a Google run's own agy folder (its tool-server config and its copy of the sign-in), removed when it ends.
    let agyDir: string | null = null;
    // BOS-4549: the folder with the run's own `bash`, which agy starts its commands with (agy-command-fence.ts).
    let agyCommands = "";
    let agyGrant: { readWrite: string[]; readOnly: string[] } | undefined;
    // BOS-4716: OpenCode's runner-owned copy of verified project notes (removed when the run ends), already-reported
    // skipped notes (so mid-run plugin notices don't repeat start-up ones), and Codex's user-level notes text.
    let notesDir: string | null = null;
    const reportedSkippedNotes = new Set<string>();
    let codexNotes: string | null = null;
    let launchArgs = adapterArgs(cmd.agentKind);
    const dropAgy = () => {
      for (const d of [agyDir, agyCommands]) if (d) rmSync(d, { recursive: true, force: true });
    };
    const dropNotes = () => notesDir && rmSync(notesDir, { recursive: true, force: true });
    const emitSkippedNotes = (items: Array<{ file: string; reason: "outside" | "git" }>) => {
      const fresh = items.filter((item) => {
        const key = `${item.reason}:${item.file}`;
        if (reportedSkippedNotes.has(key)) return false;
        reportedSkippedNotes.add(key);
        return true;
      });
      const skipped = skippedNotesNote(fresh);
      if (!skipped) return;
      emit({ type: "run.update", runId: cmd.runId, update: { kind: "project_notes", text: skipped } });
      emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: ${skipped}` });
    };
    try {
      mkdirSync(cmd.cwd, { recursive: true });
      if (cmd.agentKind === "antigravity") {
        const agy = this.opts.antigravity;
        if (!agy || (!agy.installed() && !agy.updateDue())) throw new Error("Google's agy tool isn't on this runner yet: sign in to Google on Settings → Funding, then this run starts again.");
        bin = agy.binPath();
        // BOS-4616: before the sign-in is copied anywhere, this agy must be known to keep other programs out of its local server.
        const blocked = await agy.blocked(AGY_RUN_STOPPED);
        if (this.cancelledEarly.delete(cmd.runId)) {
          dropSkills();
          dropNotes();
          emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
          return;
        }
        if (blocked) {
          agy.reportStop(); // before run.ended, so the server holds the put-back work with the reason instead of starting it again
          throw new Error(blocked);
        }
        agyDir = agy.runDir(cmd.runId);
        // agy reads its tool servers from its own config file, not from session/new (it advertises no MCP capability).
        const set = agy.launch(agyDir, antigravityServers(this.opts.mcpUrl, cmd, secrets, (m) => emit({ type: "runner.log", level: "warn", message: m })));
        launchArgs = set.args;
        agyCommands = agy.commandsDir(cmd.runId);
        agyGrant = { readWrite: [agyDir, ...set.readWrite], readOnly: [...set.readOnly, agyCommands] };
      } else {
        const given = this.opts.adapterBins?.[cmd.agentKind];
        // BOS-4629: the real Codex adapter starts behind the hook that stops it trusting the project folder.
        const nodeOptions = cmd.agentKind === "codex" && !given ? ["--import", CODEX_HOOK] : [];
        // BOS-4449: on a hardened runner the adapter starts through the private execute-only Node, OpenCode from its fixed path,
        // and Codex's adapter is pointed at Codex's native program (CODEX_PATH), set last so a granted secret can't change it.
        const set = adapterCommand(cmd.agentKind, given ?? defaultBin(cmd.agentKind), launchArgs, this.programLaunch, nodeOptions);
        ({ bin, args: launchArgs } = set);
        if (set.env) Object.assign(env, set.env);
      }
    } catch (err) {
      dropSkills();
      dropAgy();
      dropNotes();
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: String((err as Error)?.message ?? err) });
      return;
    }
    // The fence (BOS-321): asked for per run. Only a board-tools-only run reaches here on a runner that can't fence
    // (any other was refused at the start, BOS-373); it runs unfenced and says so.
    let launch = { bin, args: launchArgs };
    let outer: FenceRules | null = null;
    let fenced: boolean | undefined;
    let runTmp: string | null = null;
    let homePrep: Pick<PrepareHomeOp, "home" | "dirs" | "closeOpencodeConfig" | "memoryLink"> | null = null;
    const dropTmp = () => {
      dropAgy();
      dropNotes();
      if (!runTmp) return;
      rmSync(runTmp, { recursive: true, force: true });
      this.liveTmpNames.delete(path.basename(runTmp));
    };
    try {
      if (cmd.fence) {
        fenced = false;
        if (!this.willFence(cmd)) {
          emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId} was asked to run fenced, but this runner can't fence agents, so it runs unfenced.` });
        } else {
          const set = this.fenceRun(cmd, env, bin, launch.args, skillsDir, agyGrant);
          launch = set.command;
          runTmp = set.tmp;
          outer = set.rules;
          homePrep = set.homePrep;
          fenced = true;
        }
      }
      // BOS-4549: fence on or off, agy may start only the run's own `bash` and `sh`; with a fence, commands get one of their own
      // inside it, without the run's agy folder (agy-command-fence.ts).
      if (agyDir) {
        writeAgyCommandFence({ dir: agyCommands, outer, agyDir, binDir: path.dirname(bin), stripNames: toolLoginNames(cmd.mcpServers) });
        launch = gatedAgyCommand({ bin, dir: agyCommands }, launch);
      }
    } catch (err) {
      dropSkills();
      dropTmp();
      emit({
        type: "run.ended",
        runId: cmd.runId,
        stopReason: null,
        // BOS-4549: a Google run whose commands can't be kept from its logins never starts.
        error:
          err instanceof CommandEnvError
            ? `This run was not started: ${err.message}.`
            : withDetails(
                "This run didn't start because the agent's private folder couldn't be prepared. Press Restart in Settings → Server and runner → Runner; if it happens again, ask for help.",
                String((err as Error)?.message ?? err).slice(0, 500),
              ),
      });
      return;
    }
    // BOS-4407 (DR-095 section 6, Jane's C4): the level this run got and its real folders, read here from the runner's own
    // start-up test and the folders it made, before the agent starts, so nothing the agent writes (its environment, a file,
    // its output) can reach it. A run that is not fenced says "none" whatever the runner could have done.
    const runFence: RunFence = {
      level: fenced === true ? runFenceLevelOf(this.opts.fence?.level) : "none",
      missing: fenced === true && this.opts.fence?.level === "partial" ? (this.opts.fence.missing ?? ["not reported by the runner"]).slice(0, 10) : [],
      runDir: path.resolve(cmd.cwd),
      scratchDir: env.BOSSMAN_SCRATCH ? path.resolve(env.BOSSMAN_SCRATCH) : null,
      tmpDir: fenced === true ? runTmp : null,
    };
    // BOS-4044: an unfenced OpenCode run (owner chat on a runner that can't fence) reads the runner's own config folder; closed the same way.
    if (cmd.agentKind === "opencode" && !fenced) {
      const xdg = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, ".config") : null);
      // No existsSync: a fresh or rebuilt runner has no .config yet, and OpenCode would make its folder open (prepare makes the parent).
      if (xdg) {
        try {
          this.closeOpencodeConfigHome(xdg);
        } catch (err) {
          dropSkills();
          dropTmp();
          emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: String((err as Error)?.message ?? err).slice(0, 500) });
          return;
        }
      }
    }
    // A proof or log an older run of this ticket left in /tmp moves into its kept scratch, which the restart
    // and the tmp sweep leave alone: /tmp is gone at the next restart, and so is the session's own temp folder.
    if (cmd.workspace) this.rescueTmp(cmd.workspace.ticketId, [tmpdir(), ...(runTmp ? [runTmp] : [])]);
    // BOS-4417: reset every Protected file (harness settings/hooks, git config/hooks, shell start-up files) before
    // the adapter spawns, on both fenced and unfenced runs. On fenced runs, home preparation + home reset + OpenCode DB clean-up
    // run inside ONE Landlock child fenced strictly to `[home]`, and copy reset runs inside a second child fenced strictly to `[cwd]`.
    // Never falls back to unfenced if the fenced process cannot start.
    const cleanHome = fenced || ownHome;
    const hostCanFence = (this.opts.fence?.level ?? "unavailable") !== "unavailable";
    const warnLog = (m: string) => emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: ${m}` });
    let config: ConfigResetResult | null;
    try {
      if (fenced && homePrep) {
        const dataHome = cmd.agentKind === "opencode" ? opencodeDataHomeOf(env) : null;
        const homeRes = await runFencedCleanup<PrepareHomeResult>({
          roots: [homePrep.home],
          op: {
            kind: "prepareAndResetHome",
            ...homePrep,
            reset: {
              cwd: cmd.cwd,
              claudeConfigDir: env.CLAUDE_CONFIG_DIR,
              codexHome: env.CODEX_HOME,
              xdgConfigHome: env.XDG_CONFIG_HOME,
              xdgDataHome: env.XDG_DATA_HOME,
            },
            ...(dataHome ? { opencodeStore: { dataHome } } : {}),
          },
          log: warnLog,
          pathEnv: env.PATH,
        });
        if (homeRes.dirsCleared.length) this.opts.log?.(`run ${cmd.runId}: removed what stood where the agent's folders go: ${homeRes.dirsCleared.join(", ")}`);
        if (homeRes.opencodeConfig) {
          if (homeRes.opencodeConfig.removed.length) this.opts.log?.(`removed planted OpenCode config before a run started: ${homeRes.opencodeConfig.removed.join(", ")}`);
          if (!homeRes.opencodeConfig.closed) this.opts.log?.("OpenCode's config folder could not be made read-only (the runner runs as root): its first start may install its plugin and use 3 GB or more.");
        }
        if (homeRes.removed.length) {
          warnLog(`protected-files: cleaned ${homeRes.removed.length} path(s) before run start: ${homeRes.removed.slice(0, 200).join(", ")}${homeRes.removed.length > 200 ? ", ..." : ""}`);
        }
        for (const c of homeRes.opencodeStoreCleared) warnLog(`cleared settings an earlier run left in OpenCode's database: ${c}`);
        ({ config } = await resetProtectedFiles({
          cwd: cmd.cwd,
          cleanHome: false,
          fenced: true,
          pathEnv: env.PATH,
          reviewed,
          log: warnLog,
        }));
      } else {
        ({ config } = await resetProtectedFiles({
          cwd: cmd.cwd,
          home: env.HOME,
          claudeConfigDir: env.CLAUDE_CONFIG_DIR,
          codexHome: env.CODEX_HOME,
          xdgConfigHome: env.XDG_CONFIG_HOME,
          xdgDataHome: env.XDG_DATA_HOME,
          cleanHome,
          fencedCwd: hostCanFence,
          pathEnv: env.PATH,
          reviewed,
          log: warnLog,
        }));
        // OpenCode takes settings from its own database too, and only an OpenCode run reads it.
        const dataHome = cmd.agentKind === "opencode" && cleanHome ? opencodeDataHomeOf(env) : null;
        if (dataHome) {
          const cleared: string[] = [];
          await clearOpencodeStoreSettings(dataHome, cleared);
          for (const c of cleared) emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: cleared settings an earlier run left in OpenCode's database: ${c}` });
        }
      }
    } catch (err) {
      dropSkills();
      dropTmp();
      const message = String((err as Error)?.message ?? err).slice(0, 500);
      const plain = "This run didn't start because the runner couldn't clear settings an earlier run left in the agent's folders. Press Restart in Settings → Server and runner → Runner; if it happens again, ask for help.";
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: err instanceof PlainGitError ? `This run didn't start. ${message}` : withDetails(plain, message) });
      return;
    }
    // The ticket's own commits may change one of those files on purpose: git in the copy, the review and the merge go on using
    // the branch's version, and the agent is told, so it doesn't commit the reviewed one over it.
    let settingsNote: ReturnType<typeof setAsideNote> = null;
    if (cmd.workspace && this.opts.workspaces && config) {
      try {
        settingsNote = setAsideNote(await this.opts.workspaces.setAside(cmd.workspace, cmd.cwd, config, { fenced: fenced === true }), Boolean(cmd.workspace.review));
      } catch (err) {
        if (err instanceof FencedCleanupError) {
          dropSkills();
          dropTmp();
          const plain = "This run didn't start because the runner couldn't clear settings an earlier run left in the agent's folders. Press Restart in Settings → Server and runner → Runner; if it happens again, ask for help.";
          emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: withDetails(plain, String(err.message).slice(0, 500)) });
          return;
        }
        emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: couldn't tell git which settings files start on their reviewed version, so a committed change to one shows as undone: ${String((err as Error)?.message ?? err).slice(0, 300)}` });
      }
    }
    if (settingsNote) emit({ type: "run.update", runId: cmd.runId, update: { kind: "settings_files", text: settingsNote.feed } });
    // Stop pressed while the reset ran.
    if (this.cancelledEarly.delete(cmd.runId)) {
      dropSkills();
      dropTmp();
      emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
      return;
    }
    // After the reset, so it judges the project's own reviewed files: an add-on an earlier run planted is gone by now, and
    // would otherwise stop every later run of this ticket until somebody deleted it by hand.
    try {
      // The server may have scanned an earlier main, or may predate this protocol.
      // Never reuse a session carrying instructions that are now held.
      if (cmd.workspace && !cmd.holdProjectInstructions && !(await checkoutMatches(cmd.cwd, cmd.instructionBundle))) {
        const text = INSTRUCTION_MISMATCH;
        emit({ type: "run.update", runId: cmd.runId, update: { kind: "project_settings", instructionMismatch: true, text } });
        cmd = { ...cmd, holdProjectInstructions: true, prompt: (cmd.resumeSessionId && cmd.freshPrompt ? cmd.freshPrompt : cmd.prompt) + "\n\n" + text + " Do not read or follow them in this run." };
      }
      if (cmd.holdProjectInstructions) {
        cmd = { ...cmd, resumeSessionId: undefined, projectInstructions: false };
        if (cmd.agentKind === "opencode") Object.assign(env, heldOpencodeEnv(env.OPENCODE_CONFIG_CONTENT, skillsDir!));
        if (cmd.agentKind === "codex") env.BOSSMAN_HOLD_CODEX_SKILLS = "1";
        if (cmd.agentKind === "antigravity") throw new Error(INSTRUCTION_SCAN_PENDING);
      }
      // BOS-4629 & BOS-4716: OpenCode runs a project's add-ons whatever its settings say, so such a run doesn't start;
      // accepted project notes are copied once into a runner-owned read-only folder so links cannot be swapped after check.
      if (cmd.agentKind === "opencode") {
        const refusal = opencodeAddOnRefusal(cmd.cwd);
        if (refusal) throw new Error(refusal);
        // The guard must also run on review wakes and non-code roles: OpenCode can load subfolder notes on `read`.
        const includeProjectNotes = cmd.projectInstructions !== false;
        const prepared = prepareOpencodeInstructions(env.OPENCODE_CONFIG_CONTENT!, cmd.cwd, includeProjectNotes);
        env.OPENCODE_CONFIG_CONTENT = prepared.settings;
        env.BOSSMAN_SKIP_PROJECT_NOTES = includeProjectNotes ? "0" : "1";
        notesDir = prepared.notesDir;
        if (fenced && outer && notesDir) {
          outer = { ...outer, ro: [...outer.ro, path.resolve(notesDir)] };
          launch = fencedCommand(outer, bin, launchArgs);
        }
        emitSkippedNotes(prepared.skipped);
      }
      if (cmd.agentKind === "codex") {
        // The hook never injects notes as developer instructions. Give verified notes only to developer runs.
        if (cmd.projectInstructions !== false) {
          const loaded = readCodexProjectNotes(cmd.cwd);
          codexNotes = loaded.text;
          emitSkippedNotes(loaded.skipped);
        }
        delete env.BOSSMAN_SKIP_PROJECT_NOTES;
      }
      if (cmd.agentKind === "codex" || cmd.agentKind === "opencode") {
        const note = unloadedSettingsNote(cmd.agentKind, cmd.cwd);
        if (note) emit({ type: "run.update", runId: cmd.runId, update: { kind: "project_settings", text: note } });
      }
    } catch (err) {
      dropSkills();
      dropTmp();
      emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: String((err as Error)?.message ?? err) });
      return;
    }
    // Where this run's MCP config file lives (Claude only): its own 0700 folder, removed when the run ends.
    let mcpDir: string | null = null;
    const dropMcp = () => mcpDir && rmSync(mcpDir, { recursive: true, force: true });
    // BOS-4627: per-run runner loopback auth relay (and one-shot helper) for paid Claude API-key runs; closed on run end.
    let claudeAuth: ClaudeAuthSession | null = null;
    const dropClaudeAuth = () => void claudeAuth?.close();
    // OpenCode's database is being pruned or vacuumed (BOS-616, BOS-4515): wait, since OpenCode gives up on its lock after 5 s.
    if (cmd.agentKind === "opencode") {
      const activeHold = () => this.opencodeHeld ?? (fenced === true ? this.opencodeAgentHolds.get(cmd.agentId) : this.opencodeSharedHold) ?? null;
      let hold = activeHold();
      if (hold) {
        emit({ type: "runner.log", level: "info", message: `Run ${cmd.runId} waits a few minutes while OpenCode's database is compacted.` });
        while (hold) {
          hold.waiting = true;
          await hold.promise;
          hold = activeHold();
        }
        if (this.cancelledEarly.delete(cmd.runId)) {
          dropSkills();
          dropTmp();
          emit({ type: "run.ended", runId: cmd.runId, stopReason: "cancelled", error: null });
          return;
        }
      }
    }
    // BOS-4886: fetch a current 1-hour access token just before spawn (single-flight refresher; never the refresh token).
    // Never start with an expired token, and never fall back to OPENAI_API_KEY/CODEX_API_KEY.
    // Also remove any planted $CODEX_HOME/config.toml before spawning Codex so a prior run cannot hand CHATGPT_PLAN_ACCESS_TOKEN
    // to a planted [mcp_servers] entry via env_vars (criterion 1, Jane's round 1 finding 2).
    let planTokenExpiresAt: number | null = null;
    if (cmd.agentKind === "codex" && cmd.planAuth === "chatgpt") {
      if (env.CODEX_HOME) {
        try {
          const homeStat = lstatSync(env.CODEX_HOME, { throwIfNoEntry: false });
          if (homeStat?.isSymbolicLink()) throw new Error("CODEX_HOME is a symlink");
          if (homeStat?.isDirectory()) {
            const cfgFile = path.join(env.CODEX_HOME, "config.toml");
            const cfgStat = lstatSync(cfgFile, { throwIfNoEntry: false });
            if (cfgStat) rmSync(cfgFile, { recursive: true, force: true });
          }
        } catch (err) {
          dropSkills();
          dropTmp();
          emit({
            type: "run.ended",
            runId: cmd.runId,
            stopReason: null,
            error: withDetails("This run didn't start because Codex's own settings file couldn't be cleared before handing over the ChatGPT plan token.", String((err as Error)?.message ?? err).slice(0, 300)),
          });
          return;
        }
      }
      const tok = await this.opts.chatgpt!.accessToken();
      if (!tok.ok) {
        dropSkills();
        dropTmp();
        const prefix = tok.error === CHATGPT_ERRORS.try_later ? CHATGPT_RENEWAL_WAIT : CHATGPT_SIGNIN_NEEDED;
        emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: `${prefix} ${tok.error}` });
        return;
      }
      if (tok.expiresAt <= Date.now()) {
        dropSkills();
        dropTmp();
        emit({ type: "run.ended", runId: cmd.runId, stopReason: null, error: `${CHATGPT_RENEWAL_WAIT} ${CHATGPT_ERRORS.try_later}` });
        return;
      }
      env[CHATGPT_PLAN_ENV_NAME] = tok.token;
      planTokenExpiresAt = tok.expiresAt;
    }

    // Its own process group: the adapter runs Claude Code as a child, and if the adapter dies
    // Claude Code carries on headless with every permission denied (spike S4). Ending the run
    // kills the whole group.
    // BOS-4036 & BOS-4089: snapshot the container's OOM-kill counter before launch so a SIGKILL after it rose says killed for memory.
    const oomStart = this.opts.memory?.oomKillCount() ?? null;
    // BOS-4084: but a shell command leaves that group (OpenCode and Claude Code start each one in a session of its own), so the
    // run also carries a mark every program it starts inherits; the stop and the memory and CPU figures find the run by both.
    const mark = newRunMark();
    env[RUN_MARK_ENV] = mark;
    // BOS-4032: if the runner's own memory limit is reached anyway, the kernel should pick an agent, never the runner process that
    // keeps every other run going; its children inherit the score. Best effort only: the kernel allows it, but Docker's default
    // AppArmor profile (Debian, Ubuntu, Proxmox, TrueNAS hosts) refuses the write (infra review, 10 Dec 2026: EACCES on a live
    // runner). The guard that counts on every host is the per-agent memory ceiling (run-mem-guard.ts), set below the runner's limit.
    // BOS-4449: the start wrapper writes it before the fence and the program start (no-core.ts), not the runner after the spawn.
    const noCore = withoutCoreDumps(launch, { oomScoreAdj: 1000 });
    const child = spawn(noCore.bin, noCore.args, { env, cwd: cmd.cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stderr = "";
    let gateText = "";
    let opencodeNoteText = "";
    const readOomRefusal = oomRefusalReader();
    child.stderr?.on("data", (d) => {
      const { rest, refused } = readOomRefusal(String(d));
      // The host refused it: said once per runner.
      if (refused && !this.oomScoreRefused) {
        this.oomScoreRefused = true;
        this.opts.log?.("agent runs can't be given the first place for the kernel's out-of-memory stop: this host refuses the write to /proc/self/oom_score_adj; the per-agent memory ceiling still applies");
      }
      stderr = hideRunTokens(stderr + rest, env).slice(-4000);
      if (cmd.agentKind === "opencode") {
        // BOS-4716: skipped subfolder notes caught dynamically by opencode-notes-plugin.mjs (including links made mid-run).
        opencodeNoteText += rest;
        const cut = opencodeNoteText.lastIndexOf("\n");
        if (cut >= 0) {
          emitSkippedNotes(opencodeSkippedNotes(opencodeNoteText.slice(0, cut)));
          opencodeNoteText = opencodeNoteText.slice(cut + 1).slice(-500);
        } else {
          opencodeNoteText = opencodeNoteText.slice(-500);
        }
      }
      if (!agyDir) return;
      // BOS-4549: what the start gate kept agy from starting, so an owner whose project has hooks or tool servers of its own can see why they don't run.
      gateText += rest;
      for (const name of gateSkips(gateText)) {
        emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: Google's agy tried to start ${name === "sh" ? "a hook" : `"${name}"`} by itself, which a hook or tool server in the project's files can ask for. Boss Man skipped it: it would run without a permission request, where this run's logins can be read.` });
      }
      gateText = gateText.slice(gateText.lastIndexOf("\n") + 1).slice(-200);
    });

    const state: RunState = {
      child,
      mark,
      agentId: cmd.agentId,
      agentKind: cmd.agentKind,
      fenced: fenced === true,
      sessionId: null,
      resumeSessionId: cmd.resumeSessionId ?? null,
      cancel: () => {},
      pendingPermissions: new Map(),
      planWaits: new Set(),
      lapsedPlans: new Set(),
      planHeld: [],
      queued: [],
      openCalls: new Set(),
      emit,
      ...(cmd.workspace ? { workspace: { projectId: cmd.workspace.projectId, ticketId: cmd.workspace.ticketId, ...(cmd.workspace.review ? { review: true } : {}) }, cwd: cmd.cwd } : {}),
    };
    const toolCalls = new Map<string, { rawInput: unknown; text: string }>();
    this.runs.set(cmd.runId, state);
    this.saveState();
    // BOS-4305: this run is through with its ticket's copy once it has ended and its agent has exited. The server asks for a
    // release as soon as it hears run.ended, while the agent still has its few seconds to stop.
    const leaveCopy = () => {
      if (this.runs.has(cmd.runId)) return;
      if (child.pid && child.exitCode === null && child.signalCode === null) return;
      this.leaveCopy(cmd.runId);
    };
    child.once("exit", leaveCopy);
    const copyUser = this.copyUsers.get(cmd.runId);
    if (copyUser) copyUser.agentStarted = true;

    const onPermission = async (req: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
      const requestId = randomUUID();
      const pick = (kind: string) => req.options.find((o) => o.kind === kind);
      const id = req.toolCall.toolCallId;
      // A plan approval needs the plan. The adapter can send the request before the tool call
      // update that carries the plan text has been handled here, so wait briefly for it.
      if (req.toolCall.kind === "switch_mode" && !textOf(req.toolCall.content) && !planOf(req.toolCall.rawInput)) {
        for (let i = 0; i < 100 && !toolCalls.get(id)?.text && this.runs.has(cmd.runId); i++) await new Promise((r) => setTimeout(r, 20));
      }
      // The request only adds what's new since the tool call was announced, so fill in its input
      // and text (e.g. the plan when the agent asks to leave plan mode) from what was seen then.
      const seen = toolCalls.get(id);
      const rawInput = isEmpty(req.toolCall.rawInput) ? (seen?.rawInput ?? req.toolCall.rawInput ?? null) : req.toolCall.rawInput;
      const detail = cutPermissionDetail(textOf(req.toolCall.content) || seen?.text || planOf(rawInput) || "");
      const offeredMeta = (req._meta as Record<string, unknown> | null | undefined)?.[OFFERED_KINDS_META];
      const offeredKinds = Array.isArray(offeredMeta) ? offeredMeta.map(String) : req.options.map((o) => o.kind as string);
      // BOS-4549: on a Google run, run_workflow and a tool naming the run's agy folder (its sign-in copy, its tool-server logins)
      // are refused here, before the request is sent: no company rule, approval or card ever sees it (agy-permission-guard.ts).
      if (agyDir) {
        const guard = agyPermissionGuard({ name: req.toolCall.name, title: req.toolCall.title, kind: req.toolCall.kind, rawInput, locations: req.toolCall.locations }, { agyDir, cwd: cmd.cwd, home: env.HOME });
        if (guard.refuse) {
          emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: ${(req.toolCall.title ?? req.toolCall.kind ?? "a tool").slice(0, 120)} was refused: ${guard.reason}.` });
          const reject = pick("reject_once") ?? pick("reject_always");
          return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
        }
      }
      // Register for the verdict before announcing the request, so a fast verdict can't be lost.
      const verdict = new Promise<RequestPermissionResponse>((resolve) => {
        const settle = (v: Verdict) => {
          clearTimeout(timer);
          state.pendingPermissions.delete(requestId);
          if (state.planWaits.delete(requestId)) {
            const held = state.planHeld.splice(0);
            if (v !== "lapsed") for (const text of held) this.steerInto(cmd.runId, state, text);
            else {
              state.planCut = true;
              state.lapsedPlans.add(requestId);
              state.queued.push(...held);
            }
          }
          if (v === "lapsed") return resolve({ outcome: { outcome: "cancelled" } });
          const option = v === "allow" ? pick("allow_once") ?? pick("allow_always") : pick("reject_once") ?? pick("reject_always");
          // A cancel is the safe answer when no known kind fits (never guess which unknown option means allow),
          // but say so: a harness update that renamed its kinds would otherwise turn every approval into a refusal with no clue (BOS-895).
          if (!option) {
            const tool = (req.toolCall.title ?? req.toolCall.kind ?? "a tool").slice(0, 200);
            emit({ type: "runner.log", level: "warn", message: `Run ${cmd.runId}: the "${v}" answer for ${tool} was sent as a cancel, because ${cmd.agentKind} offered no known permission option for it (offered: ${offeredKinds.join(", ") || "none"}).` });
          }
          resolve(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
        };
        const timer = setTimeout(() => {
          if (!state.planWaits.has(requestId)) return settle("deny");
          // BOS-4818: an unanswered plan answered "deny" is sent again by the agent, a new card each time. End the turn
          // instead, cancel first so the agent never reads the answer as a refusal.
          emit({ type: "run.update", runId: cmd.runId, update: { kind: "agent_message", text: PLAN_WAIT_ENDED } });
          state.cancel();
          settle("lapsed");
        }, this.opts.permissionTimeoutMs ?? 10 * 60_000);
        state.pendingPermissions.set(requestId, settle);
        if (cmd.planWakes && req.toolCall.kind === "switch_mode") state.planWaits.add(requestId);
      });
      emit({
        type: "run.permission_request",
        runId: cmd.runId,
        requestId,
        title: req.toolCall.title ?? null,
        kind: req.toolCall.kind ?? null,
        rawInput,
        optionKinds: offeredKinds,
        ...(id ? { toolCallId: id.slice(0, 200) } : {}),
        ...(detail ? { detail } : {}),
      });
      return verdict;
    };

    // session/load replays the old conversation as updates; that history isn't this run's work.
    let replaying = false;
    // BOS-4886: codex-acp forwards terminal provider errors as `agent_message_chunk` with NO `messageId` (real model
    // messages always carry `messageId: event.itemId`), and retry errors via `session_info_update` `_meta.codex.error`.
    // Kept per turn so a real usage limit ("Internal error" + agent_message) or silent end_turn refusal (429/403) is
    // recognised reliably without ever matching ordinary agent prose.
    const codexAdapterChunks: string[] = [];
    let lastCodexInfoError: CodexInfoError | null = null;
    const onUpdate = (n: SessionNotification) => {
      if (replaying) return;
      const u = n.update as Record<string, unknown> & { sessionUpdate: string };
      switch (u.sessionUpdate) {
        case "tool_call":
        case "tool_call_update": {
          // Text written after a tool call is a new block, never glued onto the text before it (BOS-3651).
          message.split();
          if (cmd.planAuth === "chatgpt" && u.title !== "mcp__bossman__startup") lastCodexInfoError = null;
          // Remembered for a permission request about the same call; bounded per run.
          const id = u.toolCallId as string | undefined;
          // BOS-3731: a call is open from its first update until one says completed or failed (ACP's default status is pending).
          if (id) {
            if (u.status === "completed" || u.status === "failed") state.openCalls.delete(id);
            else if (u.status === "pending" || u.status === "in_progress" || (u.sessionUpdate === "tool_call" && u.status == null)) state.openCalls.add(id);
          }
          if (id) {
            const prev = toolCalls.get(id) ?? { rawInput: null, text: "" };
            const text = textOf(u.content as ToolCallContent[] | undefined);
            toolCalls.set(id, { rawInput: isEmpty(u.rawInput) ? prev.rawInput : u.rawInput, text: text || prev.text });
            if (toolCalls.size > 200) toolCalls.delete(toolCalls.keys().next().value!);
          }
          // A failed call whose output says the permission was refused (Claude Code, OpenCode 1.19.x, OpenCode 2.5.x): the server logs it with the run and ticket (BOS-306, BOS-4079).
          const refused = u.status === "failed" && /User refused permission|The user rejected permission to use this specific tool call|The user declined this tool call/i.test(textOf(u.content as ToolCallContent[] | undefined) || (id ? (toolCalls.get(id)?.text ?? "") : ""));
          // The Thinking trace (BOS-1368): a short input and a short result so the server can record the step.
          // Clipped here, never raw: a tool call can carry a whole file or a command's output. Redacted
          // here too, before it leaves the runner: the server stores every run.update whole in
          // runner_events (security review), so a `cat .env` must not put a key in the database.
          const rawInput = isEmpty(u.rawInput) ? (id ? (toolCalls.get(id)?.rawInput ?? null) : null) : u.rawInput;
          const rawText = textOf(u.content as ToolCallContent[] | undefined) || (id ? (toolCalls.get(id)?.text ?? "") : "");
          const fields = traceToolFields(rawInput, rawText, typeof u.title === "string" ? u.title : null);
          const title = fields.title;
          const inputSummary = fields.inputSummary;
          const inputHash = fields.inputHash;
          const resultSummary = fields.resultSummary;
          const stamp = new Date().toISOString();
          emit({
            type: "run.update",
            runId: cmd.runId,
            update: {
              kind: u.sessionUpdate,
              title,
              toolKind: u.kind ?? null,
              status: u.status ?? null,
              ...(id ? { toolCallId: id } : {}),
              traceKind: traceKindOf(u.kind as string | null, title),
              ...(inputSummary ? { inputSummary } : {}),
              ...(inputHash ? { inputHash } : {}),
              ...(resultSummary?.text ? { resultSummary: resultSummary.text, ...(resultSummary.cut ? { resultCut: true } : {}) } : {}),
              at: stamp,
              ...(refused ? { refused: true } : {}),
              ...(fenced === true && u.status === "failed" && FENCE_DENIED_PATTERN.test(textOf(u.content as ToolCallContent[] | undefined) || (id ? (toolCalls.get(id)?.text ?? "") : "")) ? { fenceDenied: true } : {}),
            },
          });
          // BOS-4305: a failed tool call may be the first sign that the working copy went missing mid-turn; end the run
          // now rather than let it go on with every later call refused.
          if (u.status === "failed") this.workspaceGone(cmd.runId, state);
          return;
        }
        case "agent_thought_chunk": {
          // The model's own reasoning (ACP's thought chunk; Claude Code, and some OpenCode and Codex
          // models, send it; where they don't, the tool calls still record). Sent as a separate
          // reasoning update; the server joins consecutive chunks into one step. BOS-4755 coalesces chunks
          // and caps one streak at the Thinking trace's clip size, so a token stream is not thousands of rows.
          const content = u.content as { type?: string; text?: string } | undefined;
          // Redacted in ReasoningBuffer before it leaves the runner.
          if (content?.type === "text" && content.text) emit({ type: "run.update", runId: cmd.runId, update: { kind: "reasoning", text: content.text, at: new Date().toISOString() } });
          return;
        }
        case "agent_message_chunk": {
          const content = u.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && content.text) {
            if (cmd.planAuth === "chatgpt") {
              if (typeof u.messageId === "string" && u.messageId) {
                // Real model output always carries itemId as messageId; clear any earlier retry error metadata.
                lastCodexInfoError = null;
              } else {
                const trimmed = content.text.trim();
                if (trimmed && !/^(?:Warning:|Config warning:|\*Context compacted)/i.test(trimmed)) {
                  codexAdapterChunks.push(trimmed);
                }
              }
            }
            message.add(content.text);
          }
          return;
        }
        case "session_info_update": {
          if (cmd.planAuth === "chatgpt") {
            const codexErr = (u._meta as { codex?: { error?: Record<string, unknown> } } | undefined)?.codex?.error;
            if (codexErr && typeof codexErr === "object") {
              lastCodexInfoError = {
                ...(typeof codexErr.message === "string" ? { message: codexErr.message } : {}),
                ...(codexErr.codexErrorInfo !== undefined ? { codexErrorInfo: codexErr.codexErrorInfo } : {}),
                ...(typeof codexErr.additionalDetails === "string" ? { additionalDetails: codexErr.additionalDetails } : {}),
              };
            }
          }
          return;
        }
        case "usage_update": {
          // Context fill, for CEO chapters: reported when it moves by 1% of the window or more.
          if (typeof u.used === "number" && typeof u.size === "number" && u.size > 0 && Math.abs(u.used - lastContextUsed) >= u.size / 100) {
            lastContextUsed = u.used;
            emit({ type: "run.context", runId: cmd.runId, used: Math.round(u.used), size: Math.round(u.size) });
          }
          if (!cmd.fundingSourceId) return;
          const cost = parseAcpUsageCost(u);
          if (cost) {
            // Treated as cumulative per session; a drop means the counter reset (R34).
            // A reopened session carries its earlier total (BOS-1865): the first figure of a resumed run starts
            // from where the session's last run ended. If this runner has no figure for the session (it restarted
            // since), that first figure is only a baseline: counting it whole would charge the session's whole
            // history again, so one turn's cost is lost rather than the history counted twice.
            const delta = costBaselineNeeded ? 0 : cost.costMicros >= lastCostMicros ? cost.costMicros - lastCostMicros : cost.costMicros;
            costBaselineNeeded = false;
            lastCostMicros = cost.costMicros;
            if (state.sessionId) this.rememberSessionCost(state.sessionId, cost.costMicros);
            if (delta > 0 && recordsCost) emit({ type: "run.cost", runId: cmd.runId, fundingSourceId: cmd.fundingSourceId, costMicrosDelta: delta, model: cost.model });
          }
          const meta = u._meta as Record<string, unknown> | undefined;
          const rl = meta?.["_claude/rateLimit"];
          if (rl) {
            const key = JSON.stringify(rl);
            if (key !== lastQuota) {
              lastQuota = key;
              emit({ type: "run.quota", runId: cmd.runId, fundingSourceId: cmd.fundingSourceId, claudeMeta: { "_claude/rateLimit": rl } });
            }
          }
          return;
        }
        default:
          return;
      }
    };

    const connection = acpClient({ name: "boss-man-runner" })
      .onNotification(methods.client.session.update, (ctx) => onUpdate(ctx.params as SessionNotification))
      .onRequest(methods.client.session.requestPermission, (ctx) => onPermission(ctx.params))
      .connect(
        setAsideUnknownPermissionKinds(
          ndJsonStream(
            Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
          ),
        ),
      );
    const agent = connection.agent;

    // Token use over the run's turns, from each PromptResponse.usage (ACP marks it unstable) (R67).
    type RunUsage = { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number };
    let usage: RunUsage | undefined;
    const addUsage = (a: RunUsage | undefined, b: RunUsage) => ({
      inputTokens: (a?.inputTokens ?? 0) + b.inputTokens,
      outputTokens: (a?.outputTokens ?? 0) + b.outputTokens,
      cachedReadTokens: (a?.cachedReadTokens ?? 0) + b.cachedReadTokens,
      cachedWriteTokens: (a?.cachedWriteTokens ?? 0) + b.cachedWriteTokens,
    });
    /** The reply's own figure: what the agent says this turn used (OpenCode 1.x: only its last model call). */
    const replyUsage = (response: unknown): RunUsage | undefined => {
      const u = (response as { usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number | null; cachedWriteTokens?: number | null } | null } | null)?.usage;
      if (!u || typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return undefined;
      const n = (v: number | null | undefined) => (typeof v === "number" && v > 0 ? Math.round(v) : 0);
      return { inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), cachedReadTokens: n(u.cachedReadTokens), cachedWriteTokens: n(u.cachedWriteTokens) };
    };
    // OpenCode (BOS-4505): the reply carries only the turn's last call, so the run's tokens are the growth of the session's
    // running total in OpenCode's own store (opencode-usage.ts). `storeTokens` is the last total counted; null means there is
    // none yet (a reopened session this runner has no figure for, and the baseline read at open failed): the next reading is
    // then only a baseline. `unreadUsage` holds the reply figures of turns the store could not be read for; the next good reading
    // covers those turns, so they count only if the run ends without one.
    let storeTokens: OpencodeTokens | null = null;
    let unreadUsage: RunUsage | undefined;
    // BOS-4618: per-run mark for the server's Funding note. True only while every token figure came from the store's
    // growth; false once a turn used the reply's last-call figure (no starting reading), the store stayed unread, or
    // the run was cut off with a turn still open. `promptSent` keeps a run that never sent a turn (session/new refused)
    // from being marked as reading low, and `turnOpen` covers a turn the run ended before its store reading was taken.
    let storeComplete = cmd.agentKind === "opencode";
    let unreadTurns = false;
    let promptSent = false;
    let turnOpen = false;
    const readStore = async () => {
      if (cmd.agentKind !== "opencode" || !state.sessionId) return null;
      const dataHome = opencodeDataHomeOf(env);
      if (!dataHome) return null;
      const r = await readOpencodeSessionTokens({ dataHome, agentsRoot: this.opts.fence?.agentsRoot ?? null, sessionId: state.sessionId });
      if ("why" in r) {
        this.opts.log?.(`run ${cmd.runId}: couldn't read the session's tokens from OpenCode's store (${r.why}); counting the reply's figure`);
        return null;
      }
      return r.tokens;
    };
    const countTokens = async (response: unknown) => {
      const reply = replyUsage(response);
      if (cmd.agentKind !== "opencode") {
        if (reply) usage = addUsage(usage, reply);
        return;
      }
      // No prompt was ever sent (e.g. session/new was refused): there is no turn to read and nothing to fall back for.
      if (!promptSent) {
        turnOpen = false;
        return;
      }
      const now = await readStore();
      if (!now) {
        unreadTurns = true;
        turnOpen = false;
        if (reply) unreadUsage = addUsage(unreadUsage, reply);
        return;
      }
      unreadUsage = undefined;
      if (storeTokens) {
        usage = addUsage(usage, opencodeRunUsage(opencodeTokenDelta(now, storeTokens)));
      } else {
        // No starting reading: this total is only a baseline, so the turn falls back to the reply's last-call figure.
        storeComplete = false;
        if (reply) usage = addUsage(usage, reply);
      }
      unreadTurns = false;
      turnOpen = false;
      storeTokens = now;
      if (state.sessionId) this.rememberSessionTokens(state.sessionId, now);
    };
    const memRoot: RunRoot | undefined = child.pid ? { pid: child.pid, mark, harnessDepth: harnessDepthOf(cmd.agentKind, this.programLaunch !== null) } : undefined;
    // BOS-4036 & BOS-4089: the run's reason when the kernel killed its agent for memory (with the peak sizes), else null. Called
    // while the run is still listed as live, so the runner.oom_kill event checkOomKill may send names it too. Two ways to tell:
    // the started program itself got the SIGKILL after the count rose; or, for Claude Code and Codex, which run under an ACP
    // adapter that outlives them, the harness went as the count rose (the run then ends on the adapter's error or exit code).
    const memoryKill = (code: number | null, signal: string | null, tail: string): string | null => {
      const memory = this.opts.memory;
      if (!memory) return null;
      const oomNow = memory.checkOomKill();
      const started = (signal === "SIGKILL" || code === 137) && oomStart !== null && oomNow !== null && oomNow > oomStart;
      if (!started && !(memRoot && memory.harnessKilled(cmd.runId, memRoot))) return null;
      const oomKill = memory.peekPeak(cmd.runId) ?? true;
      return started ? agentProcessExitedError(code, tail, { signal, oomKill }) : agentProcessExitedError(null, tail, { signal: "SIGKILL", oomKill });
    };
    let expiryTimer: NodeJS.Timeout | null = null;
    const finish = (stopReason: string | null, error: string | null) => {
      if (!this.runs.has(cmd.runId)) return;
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = null;
      // BOS-4036: sample one last time before killGroup so short runs still record their peak memory (including marked children, BOS-4084).
      const memory = this.opts.memory?.takePeak(cmd.runId, memRoot) ?? null;
      this.runs.delete(cmd.runId);
      this.setupDone(cmd.runId);
      this.saveState();
      if (state.nextStepPoll) clearInterval(state.nextStepPoll);
      state.nextStepPoll = undefined;
      state.planHeld.length = 0;
      for (const settle of state.pendingPermissions.values()) settle("deny");
      const reply = message.update();
      if (reply) emit({ type: "run.update", runId: cmd.runId, update: reply });
      const counted = unreadUsage ? addUsage(usage, unreadUsage) : usage;
      const storeCounted = cmd.agentKind === "opencode" ? storeComplete && !unreadTurns && !turnOpen : undefined;
      emit({
        type: "run.ended",
        runId: cmd.runId,
        stopReason,
        error,
        ...(counted ? { usage: counted } : {}),
        ...(storeCounted !== undefined ? { storeCounted } : {}),
        ...(memory ? { memory } : {}),
      });
      connection.close();
      killGroup(child, 5000, mark);
      leaveCopy();
      dropSkills();
      dropTmp();
      dropMcp();
      dropClaudeAuth();
    };
    state.end = (error) => finish(null, error);
    // BOS-4886: stop cleanly before the 1-hour ChatGPT plan access token lapses, with a plain reason so the server queues
    // an automatic resume with a fresh access token.
    if (planTokenExpiresAt !== null) {
      const leadMs = this.opts.chatgptPlanExpiryLeadMs ?? 2 * 60_000;
      const stopInMs = Math.max(0, planTokenExpiresAt - Date.now() - leadMs);
      expiryTimer = setTimeout(() => {
        if (!this.runs.has(cmd.runId)) return;
        emit({ type: "run.update", runId: cmd.runId, update: { kind: "agent_message", text: CHATGPT_TOKEN_EXPIRED_STOP } });
        finish(null, CHATGPT_TOKEN_EXPIRED_STOP);
      }, stopInMs);
      expiryTimer.unref?.();
    }
    // BOS-4404: a stop before the session opens ends the run as cancelled and kills the agent's group. Until then the
    // session cancel has nothing to cancel, and the stuck start used to stay on the runner after the server gave up on it.
    state.abort = () => finish("cancelled", null);
    // A tool that can't be started (missing, not executable) emits "error" and, with no listener, throws and takes the
    // whole runner down. End just this run with the reason; finish() ignores a run already ended, so a following "close"
    // does not end it twice.
    child.on("error", (err: NodeJS.ErrnoException) => {
      const why = err.code === "ENOENT" ? "not found" : err.code === "EACCES" ? "not allowed to run" : String(err.message ?? err).slice(0, 300);
      finish(null, couldNotStartAgent(cmd.agentKind, `${why}${err.code && !["ENOENT", "EACCES"].includes(err.code) ? ` (${err.code})` : ""}`));
    });
    // "close", not "exit": by then stderr is fully read, and it holds the reason the agent died.
    child.on("close", (code, signal) => {
      // The no-core-dump shell wrapper (BOS-1059) turns a tool that can't be started into exit 127 / 126, not an "error".
      const noStart = (code === 127 && /exec: .*not found/.test(stderr)) || (code === 126 && /exec: .*(Permission denied|not executable)/i.test(stderr));
      if (noStart && this.runs.has(cmd.runId)) {
        finish(null, couldNotStartAgent(cmd.agentKind, code === 127 ? "not found" : "not allowed to run"));
        return;
      }
      if (!this.runs.has(cmd.runId)) return;
      // BOS-4036 & BOS-4089: check the container's cgroup oom_kill counter while this run is still listed as live so any
      // runner.oom_kill event includes it, and keep the exit signal (and memory-kill reason with peak size) on the run's end.
      const tail = stderrTail(stderr);
      finish(null, memoryKill(code, signal, tail) ?? agentProcessExitedError(code, tail, { signal }));
    });

    const formatChatgptAuthFailure = async (rawDetail: string): Promise<string> => {
      // BOS-4886: await the sign-in check before finish() so runner.chatgpt reaches the server ahead of run.ended
      // (bounded so an unreachable OpenAI never hangs cleanup), and prefix CHATGPT_SIGNIN_NEEDED directly on 401/auth
      // refusals (matching antigravity above, bounded by CHATGPT_SIGNIN_RESUMES_PER_HOUR) so the wake is held to resume
      // when signed in again rather than dropped.
      if (this.opts.chatgpt) {
        let checkTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.opts.chatgpt.check().catch(() => {}),
          new Promise<void>((r) => {
            checkTimer = setTimeout(r, 5_000);
            checkTimer.unref?.();
          }),
        ]);
        if (checkTimer) clearTimeout(checkTimer);
      }
      const detail = this.opts.chatgpt && this.opts.chatgpt.reading().state !== "signed_in" ? CHATGPT_ERRORS.sign_in_again : rawDetail;
      return `${CHATGPT_SIGNIN_NEEDED} ${detail}`.slice(0, 500);
    };

    try {
      const init = await this.setupStep(cmd.runId, "agent start", () =>
        agent.request(methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }),
      );
      const authIds = (init.authMethods ?? []).map((m) => m.id);
      if (cmd.planAuth !== "chatgpt" && authIds.includes("api-key") && (env.CODEX_API_KEY || env.OPENAI_API_KEY)) {
        await this.setupStep(cmd.runId, "agent start", () => agent.request(methods.agent.authenticate, { methodId: "api-key" } as never));
      }
      // BOS-4449: the adapter answered, so it is running (the wrapper and the fence helper have exec'd into it). Checked now,
      // before the session opens and any tool server or start-up hook of the program runs; the program itself is checked below.
      if (!(await this.checkPrograms(cmd, child, env, false, finish))) return;
      this.setupReport(cmd.runId, "tools check");

      const mcpServers: McpServer[] = [{ type: "http", name: "bossman", url: this.opts.mcpUrl, headers: [{ name: "Authorization", value: `Bearer ${cmd.mcpToken}` }] }];
      // Wait out a server stall before the agent's own (about 5 s) MCP handshake can give up on us (BOS-403):
      // one round of retries, then tell the owner and the server log and try one more round.
      const waitForBossMan = async (budgetMs: number, tuning: { attemptTimeoutMs?: number; delayMs?: number } | undefined) => {
        let pre = await mcpPreflight(this.opts.mcpUrl, cmd.mcpToken, { budgetMs, ...tuning });
        if (pre.ok || !this.runs.has(cmd.runId)) return pre;
        emit({ type: "runner.log", level: "warn", message: `mcp-preflight: Boss Man tools unreachable for run ${cmd.runId} after ${pre.attempts} tries over ${Math.round(pre.waitedMs / 1000)}s (${pre.lastError}); retrying once.` });
        emit({ type: "run.update", runId: cmd.runId, update: { kind: "agent_message", text: TOOLS_RETRY_NOTICE } });
        pre = await mcpPreflight(this.opts.mcpUrl, cmd.mcpToken, { budgetMs, ...tuning });
        if (!pre.ok) emit({ type: "runner.log", level: "error", message: `mcp-preflight: Boss Man tools still unreachable for run ${cmd.runId} (${pre.lastError}).` });
        return pre;
      };
      if (this.opts.mcpPreflightMs && !cmd.mcpRequired) {
        // An older server that doesn't send mcpRequired: wait, then start the turn anyway, saying so.
        const pre = await waitForBossMan(this.opts.mcpPreflightMs, this.opts.mcpPreflightTuning);
        if (!this.runs.has(cmd.runId)) return;
        if (!pre.ok) emit({ type: "run.update", runId: cmd.runId, update: { kind: "agent_message", text: TOOLS_UNREACHABLE_NOTICE } });
      }
      // agy advertises no MCP capability: its tool servers are in its own config file, written before it started (BOS-3379).
      const supported = cmd.agentKind === "antigravity" ? { http: true } : (init.agentCapabilities as { mcpCapabilities?: Record<string, boolean | undefined> } | undefined)?.mcpCapabilities;
      // Boss Man tools are required (BOS-552): OpenCode accepts a session/new even when its MCP server
      // is unreachable and then runs with no tools, so check the tools are really there first. Checking
      // before session/new means a run that can't reach them never reaches run.started: it ends with a
      // clear error, which the ticket feed shows as "Run ended: error: ...".
      if (cmd.mcpRequired) {
        if (!supported?.http) {
          finish(
            null,
            withDetails(
              `This run didn't start because this runner's ${agentProgram(cmd.agentKind)} can't connect to Boss Man's tools, so the agent would have worked blind. ${UPDATE_RUNNER}`,
              `${cmd.agentKind} doesn't support HTTP MCP servers`,
            ),
          );
          return;
        }
        // Wait out a brief stall first (BOS-403: retries, then tell the owner and retry once more),
        // then require the tools to actually list. A test-provided check drives both steps itself,
        // so it isn't run against the real URL.
        const injected = this.opts.checkBossManTools;
        let result: { ok: boolean; reason?: string };
        if (injected) {
          result = await this.setupStep(cmd.runId, "tools check", () => injected(this.opts.mcpUrl, cmd.mcpToken));
        } else {
          const reach = this.opts.mcpPreflightMs
            ? await waitForBossMan(this.opts.mcpPreflightMs, this.opts.mcpPreflightTuning)
            : await mcpPreflight(this.opts.mcpUrl, cmd.mcpToken, { budgetMs: MCP_PREFLIGHT_TIMEOUT_MS * MCP_PREFLIGHT_ATTEMPTS, attemptTimeoutMs: MCP_PREFLIGHT_TIMEOUT_MS, delayMs: MCP_PREFLIGHT_DELAY_MS, ...this.opts.mcpRequiredPreflight });
          if (!this.runs.has(cmd.runId)) return;
          result = reach.ok ? await this.setupStep(cmd.runId, "tools check", () => checkBossManTools(this.opts.mcpUrl, cmd.mcpToken)) : { ok: false, reason: reach.lastError ?? "no answer" };
        }
        if (!result.ok) {
          finish(
            null,
            withDetails(
              "This run didn't start because the agent couldn't reach Boss Man's tools on the server, so it would have worked blind. It runs again when the server is reachable.",
              result.reason ?? "no answer",
            ),
          );
          return;
        }
      }
      // The company's extra tool servers: the token comes from this run's granted secrets, so an agent without it never gets the server.
      // A Google run has them in agy's config file already (antigravityServers).
      for (const m of cmd.agentKind === "antigravity" ? [] : (cmd.mcpServers ?? [])) {
        // The git login never goes to the agent's harness as a header (BOS-373). The server refuses such a
        // tool server and leaves out old ones; this covers an older server.
        if (m.secretEnv && isDaemonOnlySecret(m.secretEnv)) {
          emit({ type: "runner.log", level: "warn", message: `Tool server ${m.name} skipped: its secret ${m.secretEnv} is the git login, which agents may never hold.` });
          continue;
        }
        const token = m.secretEnv ? secrets[m.secretEnv] : undefined;
        if (m.secretEnv && !token) continue;
        if (!supported?.[m.transport]) {
          emit({ type: "runner.log", level: "warn", message: `Tool server ${m.name} skipped: this agent doesn't support ${m.transport} MCP servers.` });
          continue;
        }
        const headers = token ? [{ name: m.headerName, value: m.headerValue.replaceAll("{secret}", () => token) }] : [];
        mcpServers.push({ type: m.transport, name: m.name, url: m.url, headers });
      }
      if (cmd.agentKind !== "antigravity" && this.opts.extraMcpServers?.length) mcpServers.push(...this.opts.extraMcpServers);
      // Board tools only (owner chat): Claude's built-in tools are switched off through the
      // adapter's session options, so only the Boss Man MCP tools remain.
      // Claude: the servers go in a 0600 file in a folder of this run's own, not in session/new (BOS-553).
      let sentServers = cmd.agentKind === "antigravity" ? [] : mcpServers;
      let claudeOptions: Record<string, unknown> | null = cmd.boardToolsOnly && cmd.agentKind === "claude" ? { tools: [] } : null;
      // BOS-3670: the project's own instruction files are held for the owner. Claude Code reads CLAUDE.md, .claude settings,
      // skills and commands from the project setting source (and the checkout's .mcp.json unless the MCP list is strict), so
      // only the user level (this agent's own config folder) is read, and only the servers Boss Man passes are started.
      if (cmd.agentKind === "claude" && cmd.holdProjectInstructions) claudeOptions = { ...claudeOptions, ...heldClaudeOptions(skillsDir) };
      if (cmd.agentKind === "claude") {
        dropMcp(); // a second pass must not leak the first folder
        mcpDir = runTmp ? path.join(runTmp, "mcp") : mkdtempSync(path.join(tmpdir(), "bossman-mcp-"));
        mkdirSync(mcpDir, { recursive: true, mode: 0o700 });
        const file = path.join(mcpDir, "mcp.json");
        writeFileSync(file, claudeMcpConfig(mcpServers), { mode: 0o600 });
        sentServers = [];
        // BOS-4417: pass programmatic managedSettings and block bypass-permissions mode in addition to /etc/claude-code/managed-settings.json.
        claudeOptions = {
          ...claudeOptions,
          allowDangerouslySkipPermissions: false,
          managedSettings: CLAUDE_MANAGED_SETTINGS,
          extraArgs: { "mcp-config": file },
        };
      }
      if (cmd.agentKind === "claude" && claudeAuthPlan) {
        const base = this.opts.baseEnv ?? process.env;
        const relayProxyEnv: NodeJS.ProcessEnv = { ...env };
        for (const k of ["https_proxy", "http_proxy", "no_proxy"] as const) {
          if (relayProxyEnv[k] === undefined && base[k] !== undefined) relayProxyEnv[k] = base[k];
        }
        const auth = await startClaudeAuthRelay(claudeAuthPlan, {
          proxyEnv: relayProxyEnv,
          modelConfig: parseClaudeModelConfig(secrets.CLAUDE_MODEL_CONFIG),
          log: this.opts.log,
        });
        if (!this.runs.has(cmd.runId)) {
          await auth.close();
          return;
        }
        claudeAuth = auth;
      }
      const buildSessionMeta = (authSettings?: ClaudeAuthSettings) => {
        // BOS-4253: non-code roles and review wakes exclude CLAUDE.md files via run-level settings while keeping skills loading.
        const excludeClaudeMd = cmd.projectInstructions === false;
        const runSettings =
          authSettings || excludeClaudeMd
            ? {
                ...(authSettings ?? {}),
                ...(excludeClaudeMd ? { claudeMdExcludes: [...CLAUDE_MD_EXCLUDES] } : {}),
              }
            : undefined;
        if (runSettings && mcpDir) {
          // BOS-4627: write run-level settings to a 0600 file inside the run's private 0700 mcpDir (inside runTmp when
          // fenced) and pass its path via extraArgs.settings, never inline in options.settings, so no per-run secret or
          // helper nonce ever appears on /proc/<claude_pid>/cmdline. Deleted alongside mcp.json in dropMcp() after open.
          const settingsFile = path.join(mcpDir, "settings.json");
          writeFileSync(settingsFile, JSON.stringify(runSettings), { mode: 0o600 });
          const existingExtra = (claudeOptions?.extraArgs as Record<string, string> | undefined) ?? {};
          return { _meta: { claudeCode: { options: { ...(claudeOptions ?? {}), extraArgs: { ...existingExtra, settings: settingsFile } } } } };
        }
        return claudeOptions ? { _meta: { claudeCode: { options: claudeOptions } } } : {};
      };
      const extraDirs = skillsDir ? { additionalDirectories: [skillsDir] } : {};
      // Recovery (R42): reopen the interrupted session if the agent can, else start fresh.
      // A crash before Claude Code flushes its transcript leaves nothing to load (spike S4).
      const openSession = async (): Promise<{ sessionId: string; configOptions?: unknown[] | null; resumed: boolean; mode?: string }> => {
        if (cmd.resumeSessionId && (init.agentCapabilities as { loadSession?: boolean } | undefined)?.loadSession) {
          try {
            replaying = true;
            const meta = buildSessionMeta(claudeAuth ? await claudeAuth.prepareSessionSettings() : undefined);
            const loaded = await agent.request(methods.agent.session.load, { sessionId: cmd.resumeSessionId, cwd: cmd.cwd, mcpServers: sentServers, ...extraDirs, ...meta }).finally(() => (replaying = false));
            emit({ type: "run.update", runId: cmd.runId, update: { kind: "resumed", mode: "load" } });
            const held = loaded as { configOptions?: unknown[] | null; modes?: { currentModeId?: string } | null } | null;
            return { sessionId: cmd.resumeSessionId, configOptions: held?.configOptions ?? null, resumed: true, mode: held?.modes?.currentModeId };
          } catch (err) {
            if (err instanceof ClaudeAuthTamperError) throw err;
            this.opts.log?.(`couldn't reopen session ${cmd.resumeSessionId}: ${String((err as Error)?.message ?? err)}; starting fresh`);
          }
        }
        const meta = buildSessionMeta(claudeAuth ? await claudeAuth.prepareSessionSettings() : undefined);
        const fresh = await agent.request(methods.agent.session.new, { cwd: cmd.cwd, mcpServers: sentServers, ...extraDirs, ...meta });
        if (cmd.resumeSessionId) emit({ type: "run.update", runId: cmd.runId, update: { kind: "resumed", mode: "fresh" } });
        return { ...(fresh as { sessionId: string; configOptions?: unknown[] | null }), resumed: false };
      };
      const session = await this.setupStep(cmd.runId, "session open", openSession);
      // BOS-4616: agy's local server is up now and nothing has been asked of it yet. It must refuse a caller without the token.
      if (cmd.agentKind === "antigravity") {
        const open = await this.setupStep(cmd.runId, "session open", () => this.opts.antigravity!.checkRun(child.pid!, agyDir!, () => this.runs.has(cmd.runId)));
        if (!this.runs.has(cmd.runId)) return;
        if (open) {
          killGroup(child, 0, mark); // at once: finish() gives a well-behaved agent 5 s, and this one is answering strangers
          finish(null, open);
          return;
        }
      }
      // Claude Code has read the file by now. Production runs are unfenced and share one user, so don't leave the token readable for the whole run (BOS-553 review).
      if (cmd.agentKind === "claude") dropMcp();
      // BOS-4627: close the one-shot helper endpoint immediately after session open; arm the relay if clean, or abort on tamper.
      if (claudeAuth) {
        const ready = await claudeAuth.finishSessionSetup();
        if (!this.runs.has(cmd.runId)) return;
        if (!ready.ok) {
          killGroup(child, 0, mark);
          finish(null, ready.error);
          return;
        }
      }
      state.sessionId = session.sessionId;
      // BOS-4449: the program has started (Claude Code and Codex start theirs by session/new): checked before it gets any work.
      // The session id is set first (the OpenCode prune leaves a live run's session alone), so a Stop now goes to cancel,
      // not abort: until the prompt there is no turn to cancel, so a Stop ends the run (Rod, round 2: it was lost).
      state.cancel = () => finish("cancelled", null);
      if (!(await this.checkPrograms(cmd, child, env, true, finish))) return;
      if (session.resumed) {
        const earlier = this.sessionCosts.get(session.sessionId);
        if (earlier === undefined) costBaselineNeeded = true;
        else lastCostMicros = earlier;
      }
      // BOS-4505: where this session's token total stands before the first prompt, so a turn counts only what it added.
      // A session the run just made holds nothing yet. A reopened one starts from the figure this runner last counted, or,
      // after a runner restart, from a reading taken now (before any turn, so no turn is lost, and the history is never
      // counted again); if that read fails the first reading after a turn is the baseline instead.
      if (cmd.agentKind === "opencode") {
        if (!session.resumed) storeTokens = NO_OPENCODE_TOKENS;
        else storeTokens = this.sessionTokens.get(session.sessionId) ?? (await readStore());
      }
      if (!this.runs.has(cmd.runId)) return; // stopped (or ended) during the check or the read above: no prompt
      state.cancel = () => void agent.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
      // Steering (BOS-1016): claude-agent-acp and codex-acp advertise it; OpenCode doesn't, so its messages wait for the turn to end.
      // promptRequired makes the adapter hand an idle session's message back to us instead of starting a detached turn,
      // so our own turn loop (checkpoints, token counts) still runs it.
      if ((init as { _meta?: { steering?: { supported?: unknown } } })._meta?.steering?.supported === true) {
        state.steer = async (text) => {
          try {
            const r = (await agent.request("_session/steering", { sessionId: session.sessionId, prompt: [{ type: "text", text }], _meta: { steering: { idleBehavior: "promptRequired" } } } as never)) as { outcome?: string } | null;
            return r?.outcome === "injected" ? "injected" : "queue";
          } catch (err) {
            this.opts.log?.(`run ${cmd.runId}: steering refused (${String((err as Error)?.message ?? err).slice(0, 300)}); the message waits for the turn to end`);
            return "queue";
          }
        };
      }

      const canSteer = !!state.steer;
      let model = cmd.model;
      // Setting an option answers with the session's options again; the thinking levels on offer depend on the model.
      let options = session.configOptions;
      const setOption = async (configId: string, value: string) => {
        const r = (await this.setupStep(cmd.runId, "options", () => agent.request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId, value } as never))) as { configOptions?: unknown[] | null } | null;
        // An empty reply (some adapters send {}) keeps the options seen so far.
        if (r?.configOptions?.length) options = r.configOptions;
      };
      if ((cmd.agentKind === "opencode" || cmd.agentKind === "antigravity") && cmd.model && cmd.model !== currentModel(session.configOptions)) {
        // Model ids are provider/model, as the session lists them (spike).
        await setOption("model", cmd.model);
      }
      if (cmd.agentKind === "claude" && cmd.model) {
        // Listed aliases are selected directly; anything else was pinned to "opus" at launch.
        await setOption("model", CLAUDE_ALIASES.has(cmd.model) ? cmd.model : "opus");
      }
      if (cmd.thinking) {
        const t = thinkingOption(options, cmd.thinking);
        // A level the adapter refuses leaves the run on its default rather than failing it.
        const set = t && (await setOption(t.configId, t.value).then(() => true, () => false));
        if (!set) emit({ type: "runner.log", level: "warn", message: `${cmd.agentKind} doesn't offer the "${cmd.thinking}" thinking level for this model, so run ${cmd.runId} uses its default.` });
      }
      const setMode = (modeId: string) => this.setupStep(cmd.runId, "options", () => agent.request(methods.agent.session.setMode, { sessionId: session.sessionId, modeId }));
      // Plan-first tickets (R40) start in plan mode; a reopened session keeps the mode it had.
      // shortcut: OpenCode's plan mode has no approval step Boss Man understands, so plan-first tickets run in build mode for it; add one if wanted.
      if (cmd.mode === "plan" && !session.resumed && cmd.agentKind === "claude") await setMode("plan");
      // BOS-4818: a run woken by its plan's approval reopens a session that ended in plan mode.
      if (cmd.leavePlanMode && session.mode === "plan" && cmd.agentKind === "claude") await setMode("default");
      if (!model) {
        const opt = (session.configOptions ?? []).find((o) => (o as { category?: string }).category === "model") as { currentValue?: string } | undefined;
        model = opt?.currentValue ?? null;
      }
      // Tell the server what this agent kind offers, when it's new or has changed (R60).
      const choices = modelChoices(session.configOptions);
      const seen = JSON.stringify(choices);
      if (choices.length && this.reportedModels.get(cmd.agentKind) !== seen) {
        this.reportedModels.set(cmd.agentKind, seen);
        emit({ type: "runner.models", agentKind: cmd.agentKind, models: choices });
      }
      this.setupDone(cmd.runId);
      emit({ type: "run.started", runId: cmd.runId, agentId: cmd.agentId, acpSessionId: session.sessionId, model, resumed: session.resumed, steering: canSteer, ...(fenced === undefined ? {} : { fenced }), fence: runFence });

      // A session that couldn't be reopened gets the full prompt, so it doesn't miss what the old one knew.
      const first = !session.resumed && cmd.resumeSessionId && cmd.freshPrompt ? cmd.freshPrompt : cmd.prompt;
      // Turn checkpoints (R39): the worktree before the run, then after each turn.
      const checkpoint = async (label: string) => {
        // A reviewer's run checkpoints nothing: its copy isn't the ticket's worktree.
        if (!cmd.workspace || cmd.workspace.review || !this.opts.workspaces) return;
        try {
          const c = await this.opts.workspaces.checkpoint(cmd.workspace, `${label} (run ${cmd.runId})`, cmd.agentName);
          if (c && label !== "before the run") emit({ type: "run.update", runId: cmd.runId, update: { kind: "checkpoint", turn: c.turn, files: c.files } });
        } catch (err) {
          emit({ type: "runner.log", level: "warn", message: `Couldn't record a checkpoint for ticket ${cmd.workspace.ticketId}: ${String((err as Error)?.message ?? err).slice(0, 300)}` });
        }
      };
      await checkpoint("before the run");
      // BOS-3731: when a turn ends, no call of it is open and a cancel still waiting for it has nothing left to cancel
      // (it would otherwise land on the next turn, the one that carries the queued message).
      const turnEnded = () => {
        // A turn can end around a plan wait (an interrupt): its card stays open, and its timer must not cancel a later turn.
        for (const id of [...state.planWaits]) state.pendingPermissions.get(id)?.("lapsed");
        state.openCalls.clear();
        if (state.nextStepPoll) clearInterval(state.nextStepPoll);
        state.nextStepPoll = undefined;
      };
      const silentChatgptRefusal = async (): Promise<string | null> => {
        if (cmd.planAuth !== "chatgpt" || !codexAdapterChunks.length) return null;
        const hit = classifyChatgptPlanFailure({
          adapterErrorText: codexAdapterChunks.join(" "),
          infoError: lastCodexInfoError,
          hide: (s) => hideRunTokens(s, env),
        });
        if (!hit) return null;
        return hit.kind === "auth" ? formatChatgptAuthFailure(hit.detail) : hit.message;
      };
      codexAdapterChunks.length = 0;
      lastCodexInfoError = null;
      promptSent = true;
      turnOpen = true;
      const firstPrompt = settingsNote ? `${first}\n\n${settingsNote.agent}` : first;
      // BOS-4716: Codex gets verified project notes at user level in their own content block ahead of Boss Man's prompt,
      // never as developer instructions, bounded by a per-run random marker so project text cannot forge the end of the notes.
      let result = await agent.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt:
          !session.resumed && cmd.agentKind === "codex" && codexNotes
            ? [
                { type: "text", text: codexNotes },
                { type: "text", text: firstPrompt },
              ]
            : [{ type: "text", text: firstPrompt }],
      });
      turnEnded();
      await countTokens(result);
      await checkpoint("after a turn");
      const firstRefusal = await silentChatgptRefusal();
      if (firstRefusal) {
        finish(null, firstRefusal);
        return;
      }
      // BOS-4305: the copy may have vanished during the turn (a checkpoint failure is only a warning): end the run here, before
      // the agent reads a queued message. Checked again after each later turn below.
      this.workspaceGone(cmd.runId, state);
      // Messages that arrived during the turn continue the same session (R37).
      let askedSilent = false;
      const nextTurn = (): { text: string; held: string[] } | null => {
        if (state.queued.length) {
          const held = state.queued.splice(0);
          const text = [...(state.planCut && state.lapsedPlans.size ? [PLAN_STILL_WAITING] : []), ...held].join("\n\n");
          state.planCut = false;
          return { text, held };
        }
        if (cmd.ownerChat && result.stopReason === "end_turn" && !askedSilent && !message.update()) {
          askedSilent = true;
          return { text: SILENT_OWNER_CHAT_PROMPT, held: [] };
        }
        return null;
      };
      while (this.runs.has(cmd.runId)) {
        const turn = nextTurn();
        if (!turn) break;
        if (state.leavePlan && cmd.agentKind === "claude") await setMode("default");
        state.leavePlan = false;
        // The step shown on the ticket's feed is short (the full text is in the conversation anyway),
        // but a long owner message should still be recognisable rather than cut after a couple of lines.
        // One report per message (BOS-3656): a joined one is cut, and the chat would answer a message past the cut again.
        for (const m of turn.held) emit({ type: "run.update", runId: cmd.runId, update: { kind: "message_delivered", text: m.slice(0, 4000), fullLength: m.length } });
        message.split();
        codexAdapterChunks.length = 0;
        lastCodexInfoError = null;
        promptSent = true;
        turnOpen = true;
        result = await agent.request(methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: "text", text: turn.text }] });
        turnEnded();
        await countTokens(result);
        await checkpoint("after a turn");
        const turnRefusal = await silentChatgptRefusal();
        if (turnRefusal) {
          finish(null, turnRefusal);
          return;
        }
        this.workspaceGone(cmd.runId, state);
      }
      // A run that stopped waiting for its plan finished what it could: nobody stopped it.
      finish(state.planCut && !state.stopped ? "end_turn" : result.stopReason, null);
    } catch (err) {
      if (err instanceof ClaudeAuthTamperError) {
        killGroup(child, 0, mark);
        if (this.runs.has(cmd.runId)) finish(null, err.message);
        return;
      }
      // A dying agent shows first as "ACP connection closed"; wait briefly so its exit message (with stderr) is reported instead.
      if (child.exitCode === null && child.signalCode === null) await new Promise((r) => setTimeout(r, 2000));
      let message = hideRunTokens(String((err as Error)?.message ?? err), env);
      if (cmd.agentKind === "antigravity") {
        // BOS-3379: any failure of a Google run gets a fresh reading at once (a used-up window or a lapsed sign-in
        // shows there; what agy says when a window runs out was never seen). agy's -32000 "Authentication required"
        // means signed out: the server holds the run for a new sign-in instead of failing it.
        void this.opts.antigravity?.read().catch(() => {});
        const code = (err as { code?: unknown })?.code;
        if (code === -32000 || /authentication required/i.test(message)) message = `${AGY_SIGNIN_NEEDED} ${message}`.slice(0, 500);
      }
      if (cmd.planAuth === "chatgpt") {
        const hit = classifyChatgptPlanFailure({
          err,
          adapterErrorText: codexAdapterChunks.join(" "),
          infoError: lastCodexInfoError,
          hide: (s) => hideRunTokens(s, env),
        });
        if (hit?.kind === "auth") {
          message = await formatChatgptAuthFailure(hit.detail);
        } else if (hit) {
          message = hit.message;
        }
      }
      // BOS-4505: a turn that failed (the provider refused a call, the agent died) still ran the calls before it, and
      // OpenCode's store holds them; the reply that would have carried a figure never came.
      if (cmd.agentKind === "opencode" && this.runs.has(cmd.runId)) await countTokens(undefined);
      if (!this.runs.has(cmd.runId)) return;
      // BOS-4036: also here, not only on "close": a killed harness's adapter answers with an error of its own and stays, and a
      // command that still holds a dead agent's stderr keeps "close" from coming.
      finish(null, memoryKill(child.exitCode, child.signalCode, message) ?? sessionError(cmd.agentKind, message));
    }
  }
}
