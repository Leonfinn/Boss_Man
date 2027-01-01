// The runner ↔ server protocol (R31). The runner dials out over WebSocket with its
// bearer token; every event it sends carries a per-runner sequence number, is kept in
// the runner's journal until the server acknowledges it, and is replayed after a
// reconnect. The server stores events idempotently by (runner, seq).
import { z } from "zod";
import { CHATGPT_CALLBACK_MAX, ChatgptReading } from "./chatgpt-signin.js";
import { RUN_MESSAGE_MAX } from "./owner-message.js";
import { FOLDER_KEYS } from "./folder-ceilings.js";
import { formatMemoryBytes, MIB_BYTES } from "./memory-bytes.js";

export const PROTOCOL_VERSION = 1;

/** Both sides ping at this interval and drop a connection silent for 3 intervals. */
export const HEARTBEAT_MS = 15_000;

const Uuid = z.string().uuid();

/** The most of a permission request's detail (a plan) the runner sends. */
export const PERMISSION_DETAIL_MAX = 20_000;
const DETAIL_TAIL = 6_000;
const DETAIL_CUT_MARK = "\n\n[… the middle was cut to fit …]\n\n";

/** A long plan loses its middle, not its end: the walk-through the card checks for sits there (BOS-4617). */
export function cutPermissionDetail(text: string): string {
  if (text.length <= PERMISSION_DETAIL_MAX) return text;
  return text.slice(0, PERMISSION_DETAIL_MAX - DETAIL_TAIL - DETAIL_CUT_MARK.length) + DETAIL_CUT_MARK + text.slice(-DETAIL_TAIL);
}

/** One window of Google's Antigravity allowance on the wire (BOS-3379, BOS-4098); `resetsAt` is ISO or null. */
const AgyWindowWire = z.object({
  group: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/),
  window: z.enum(["five_hour", "weekly"]),
  remainingFraction: z.number().min(0).max(1),
  resetsAt: z.string().max(40).nullable(),
});
/** The one-time code the owner pastes from Google's sign-in page (BOS-3379). Relayed to agy's prompt; never stored. */
export const AGY_CODE_MAX = 2000;

export const GuardReport = z.object({
  /** on: a connect to the runner's own default gateway was refused at once with EHOSTUNREACH (the guard). absent: it connected, timed out, was refused or there was no gateway. */
  state: z.enum(["on", "absent"]),
  reason: z.string().max(200),
  errno: z.string().max(100).nullable(),
  ms: z.number().nonnegative(),
});
export type GuardReport = z.infer<typeof GuardReport>;

/**
 * What a runner can fence agents with (DR-004, BOS-321), from its start-up self-test. full: Landlock
 * ABI 6+; partial: ABI 2-5, files fenced but `missing` lists what isn't; unavailable: no usable
 * Landlock (errno says why: ENOSYS not built or blocked, EOPNOTSUPP switched off at boot).
 * probe: a fenced write outside its folder was refused and one inside worked (null if not tried).
 */
/** Stable 32-hex SHA-256 of Docker's persistent daemon ID (domain-separated in the launcher). */
export const HOST_ID_PATTERN = /^[0-9a-f]{32}$/;

/** What the runner is running on (DR-049 point 1, BOS-5083): an owner's choice to run without a safety feature is pinned to this host, so routine updates on the same machine keep it while a different host asks again. */
export const PlatformReport = z.object({
  kernel: z.string().max(100),
  dockerVersion: z.string().max(60),
  osType: z.string().max(40),
  hostId: z.string().regex(HOST_ID_PATTERN).optional(),
});
export type PlatformReport = z.infer<typeof PlatformReport>;

/** One comparable string for a platform; null while the runner hasn't reported one. */
export function platformFingerprint(p: PlatformReport | null | undefined): string | null {
  return p ? `${p.kernel}|docker ${p.dockerVersion}|${p.osType}` : null;
}

/** Stable machine key (hashed Docker daemon ID + OS type), or null when hostId is absent/invalid or osType is empty. */
export function hostKey(p: PlatformReport | null | undefined): string | null {
  if (!p?.hostId || !HOST_ID_PATTERN.test(p.hostId)) return null;
  const os = p.osType.trim();
  return os ? `${p.hostId}|${os}` : null;
}

/**
 * Whether a saved owner safety choice applies to the runner's current machine (BOS-5083).
 * Empty pins never match. When both sides carry a valid hostKey, that comparison is final
 * (never fall through to platformFingerprint). When hostKey is missing on either side, fall
 * back fail-closed to exact platformFingerprint equality.
 */
export function sameMachine(
  savedHostKey: string | null | undefined,
  savedFingerprint: string | null | undefined,
  currentPlatform: PlatformReport | null | undefined,
): boolean {
  const savedId = savedHostKey?.trim() || null;
  const savedFp = savedFingerprint?.trim() || null;
  const curId = hostKey(currentPlatform);
  const curFp = platformFingerprint(currentPlatform);
  if ((!savedId && !savedFp) || (!curId && !curFp)) return false;
  if (savedId && curId) return savedId === curId;
  return Boolean(savedFp && curFp && savedFp === curFp);
}

export const SandboxReport =z.object({
  /** The runner's own network-guard probe (DR-049 point 2); absent on a runner that predates it. */
  guard: GuardReport.optional(),
  /** Kernel, Docker version and OS type (DR-049 point 1); absent on a runner that predates it. */
  platform: PlatformReport.optional(),
  landlockAbi: z.number().int().nonnegative(),
  errno: z.string().max(200).nullable(),
  level: z.enum(["full", "partial", "unavailable"]),
  missing: z.array(z.string().max(100)).max(10),
  /** Unprivileged user namespaces (what bubblewrap needs); for information only: nothing uses them, and runs are kept apart by Landlock, not namespaces (BOS-555). */
  userns: z.boolean(),
  probe: z.boolean().nullable(),
});
export type SandboxReport = z.infer<typeof SandboxReport>;

/**
 * What fence one run actually got and the folders it really had (DR-095 section 6, BOS-4407). Sent by the runner process
 * on run.started; nothing the agent can write (its environment, a file, its output) reaches it. "none": the run is not
 * fenced (the owner chose Off, or a chat run on a host that cannot fence). "partial": files are fenced but `missing` lists
 * what the kernel cannot do (the run's runner's own words from its start-up test). The folders are the runner's real ones:
 * the run's working folder, the ticket's kept scratch (null on a run with no ticket) and the run's own temporary folder
 * (null when the run has none of its own).
 */
export const RunFence = z.object({
  level: z.enum(["full", "partial", "none"]),
  missing: z.array(z.string().max(100)).max(10),
  runDir: z.string().max(1000).nullable(),
  scratchDir: z.string().max(1000).nullable(),
  tmpDir: z.string().max(1000).nullable(),
});
export type RunFence = z.infer<typeof RunFence>;

const RUN_FENCE_RANK: Record<RunFence["level"], number> = { none: 0, partial: 1, full: 2 };

/** A runner's own start-up level as a run level: "unavailable" is "none". */
export function runFenceLevelOf(level: SandboxReport["level"] | null | undefined): RunFence["level"] {
  return level === "full" || level === "partial" ? level : "none";
}

/**
 * The level the server keeps for a run (Jane's C4, BOS-4407): what the runner reported for the run, never higher than what the
 * same runner measured in its own start-up test, and "none" when the runner sent no level (an older runner) or has no
 * test on record. Only a missing list can narrow: a run capped to the runner's level takes that level's own list.
 */
export function capRunFence(reported: RunFence | null | undefined, sandbox: Pick<SandboxReport, "level" | "missing"> | null | undefined): RunFence {
  const ceiling = runFenceLevelOf(sandbox?.level);
  if (!reported) return { level: "none", missing: [], runDir: null, scratchDir: null, tmpDir: null };
  if (RUN_FENCE_RANK[reported.level] <= RUN_FENCE_RANK[ceiling]) return reported;
  return { ...reported, level: ceiling, missing: ceiling === "partial" ? (sandbox?.missing ?? []).slice(0, 10) : [] };
}

export const RunnerEvent = z.discriminatedUnion("type", [
  /**
   * resumed: the run reopened the session it was asked to (resumeSessionId), rather than starting fresh.
   * fenced: the agent runs inside the fence (run.start's fence, on a runner that can fence).
   * fence (BOS-4407): the level this run got and its real folders; an older runner sends none, which the server keeps as "none".
   * steering (BOS-3731): the agent advertises ACP steering (`_meta.steering.supported`), so a message can go into its running turn.
   * False for OpenCode: its messages wait for the turn to end unless the server sends them with atNextStep.
   */
  z.object({ type: z.literal("run.started"), runId: Uuid, agentId: Uuid.nullable(), acpSessionId: z.string(), model: z.string().nullable(), resumed: z.boolean().optional(), fenced: z.boolean().optional(), fence: RunFence.optional(), steering: z.boolean().optional() }),
  /** How full the session's context is, in tokens (from ACP usage_update). */
  z.object({ type: z.literal("run.context"), runId: Uuid, used: z.number().int().nonnegative(), size: z.number().int().positive() }),
  z.object({ type: z.literal("run.update"), runId: Uuid, update: z.unknown() }),
  /** Where the run is working (R38): the ticket's branch and the commit it started from. */
  z.object({ type: z.literal("run.workspace"), runId: Uuid, ticketId: Uuid, branch: z.string(), baseCommit: z.string(), created: z.boolean(), restoredPatch: z.boolean() }),
  z.object({
    type: z.literal("run.permission_request"),
    runId: Uuid,
    requestId: z.string(),
    title: z.string().nullable(),
    kind: z.string().nullable(),
    rawInput: z.unknown(),
    optionKinds: z.array(z.string()),
    /** Text the agent attached to the request, e.g. the plan when it asks to leave plan mode (R40). */
    detail: z.string().max(PERMISSION_DETAIL_MAX).optional(),
    /** The agent's id for the tool call, so two requests for one call (OpenCode asks for a folder, then the command) can be told apart from a repeat. */
    toolCallId: z.string().max(200).optional(),
  }),
  z.object({
    type: z.literal("run.cost"),
    runId: Uuid,
    fundingSourceId: Uuid,
    /** The increase since the previous report for this ACP session (R34). */
    costMicrosDelta: z.number().int().nonnegative(),
    model: z.string().nullable(),
  }),
  z.object({ type: z.literal("run.quota"), runId: Uuid.optional(), fundingSourceId: Uuid, claudeMeta: z.unknown().optional(), codexRateLimits: z.unknown().optional() }),
  z.object({
    type: z.literal("run.ended"),
    runId: Uuid,
    stopReason: z.string().nullable(),
    error: z.string().nullable(),
    /** The runner restarted while this run was going (R42); the server starts a recovery run. */
    interrupted: z.boolean().optional(),
    /** Tokens over every turn of the run, when the agent reports them (R67). */
    usage: z
      .object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), cachedReadTokens: z.number().int().nonnegative(), cachedWriteTokens: z.number().int().nonnegative() })
      .optional(),
    /**
     * BOS-4618: on an OpenCode run, whether every token figure came from OpenCode's own session store (true: complete
     * except the one title call), or some came from the reply's last-call figure because the store read failed or a
     * reopened session had no starting reading, or the run was cut off before its last turn was counted (false).
     * Absent from older runners and other agents; the server then falls back to the runner's store-use history.
     */
    storeCounted: z.boolean().optional(),
    /** Peak anonymous resident memory over the run, in bytes (BOS-4036): the agent program itself and separately the programs it started. Absent from an older runner or hosts without /proc. */
    memory: z
      .object({
        agentPeakBytes: z.number().int().nonnegative(),
        childrenPeakBytes: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  z.object({ type: z.literal("runner.log"), level: z.enum(["info", "warn", "error"]), message: z.string() }),
  /**
   * BOS-3379: the runner's reading of Google's agy tool, every 10 minutes once agy is installed and after a sign-in or a
   * failed Google run. `signedIn` is agy's own answer ("unknown" when it couldn't be read); `windows` is what
   * `agy usage` says is LEFT per model group. Never carries the sign-in itself, a link or a code.
   */
  z.object({
    type: z.literal("runner.antigravity"),
    version: z.string().max(60).nullable(),
    signedIn: z.union([z.boolean(), z.literal("unknown")]),
    windows: z.array(AgyWindowWire).max(32),
    readAt: z.string().max(40),
    error: z.string().max(300).optional(),
    /** The owner pressed Sign out on this runner and hasn't signed in since: not signed in is expected, not a lapse. */
    ownerSignedOut: z.boolean().optional(),
    /**
     * BOS-4616: the runner is not starting agy at all, whatever its sign-in, and why, in the words the owner reads. `sure`: this
     * agy was seen to answer other programs, so only a new version helps; false: it may pass by itself (couldn't be checked, or a
     * new version is being installed). `signedIn` is then "unknown". Left out by a runner from before BOS-4616.
     */
    stopped: z.object({ reason: z.string().min(1).max(700), sure: z.boolean() }).optional(),
  }),
  /**
   * BOS-4885: the runner's ChatGPT sign-in, on every change, each renewal and each check. Strict, with no field that could
   * carry a token, a code or a link: the login itself never leaves the runner.
   */
  ChatgptReading,
  // The models an agent kind offers, from its ACP session's model option (R60).
  z.object({
    type: z.literal("runner.models"),
    agentKind: z.string().min(1).max(40),
    models: z.array(z.object({ value: z.string().min(1).max(200), name: z.string().max(200), description: z.string().max(500).nullable().optional() })).max(1000),
  }),
  // Disk use of the runner's workspaces after its clean-up pass (R54).
  z.object({
    type: z.literal("runner.disk"),
    usedBytes: z.number().nonnegative(),
    /** BOS-3938: the shared pnpm stores' real size, counted once and included in usedBytes. Each ticket's `bytes` is only what freeing it returns (its hard-linked packages are not in it); absent from an older runner, whose figures count a shared file once per ticket. */
    storeBytes: z.number().nonnegative().optional(),
    /** BOS-3938: true when the shared pnpm store is on another disk than the ticket copies, so pnpm copies packages instead of hard-linking and each copy really costs about 1 GB. */
    storeOnOtherDisk: z.boolean().optional(),
    tickets: z.array(z.object({ ticketId: Uuid, projectId: Uuid, bytes: z.number().nonnegative() })),
    repos: z.array(z.object({ projectId: z.string(), bytes: z.number().nonnegative() })),
    /** Each ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592); absent from an older runner. */
    // noCheckout (BOS-5007): the folder carries the no-checkout mark. Only a runner that sends it can release one with no repo.
    scratch: z.array(z.object({ ticketId: Uuid, bytes: z.number().nonnegative(), noCheckout: z.boolean().optional() })).optional(),
    /** Free and total bytes on the workspace volume (BOS-2182); absent from an older runner. */
    freeBytes: z.number().nonnegative().optional(),
    totalBytes: z.number().nonnegative().optional(),
    /** BOS-3455: the size of each folder the runner keeps on the host's disk, whole (not only ticket workspaces), and whether the
     * folder is a Docker volume (then `docker system df` already counts it) or a plain host folder (then nothing else does).
     * Measured every few hours, not every pass; absent from an older runner. */
    /** BOS-3603: `insideKey` names the folder in this list that holds this one on the runner's disk (OpenCode's history under the runner's
     * working data, when the agents' home is set there), so its bytes are already in that folder's figure. Absent: not inside another one,
     * or an older runner that does not say. */
    folders: z
      .array(
        z.object({
          key: z.enum(FOLDER_KEYS),
          bytes: z.number().nonnegative(),
          inDockerVolume: z.boolean(),
          insideKey: z.enum(FOLDER_KEYS).optional(),
          /** BOS-3475: the folder's biggest parts by name (at most 8, the rest added up as one), so the card says what the space is made of. */
          inside: z.array(z.object({ name: z.string().max(120), bytes: z.number().nonnegative() })).max(8).optional(),
        }),
      )
      .max(8)
      .optional(),
    /** True when the runner is holding new runs and checks for lack of space. */
    holding: z.boolean().optional(),
    /** Releases that failed since this runner started and haven't worked since, so a failing release can't hide in a log line (BOS-3062). */
    releaseFailures: z.array(z.object({ ticketId: z.string(), reason: z.string() })).optional(),
    /** BOS-4049, BOS-3475: per-database OpenCode session DB size, empty pages, incremental-vacuum state, session count, oldest session age and consecutive prune failures; absent from an older runner. */
    opencodeDatabases: z
      .array(
        z.object({
          /** Fenced agent folder name (typically the agent UUID), or null for the runner's own OpenCode DB. */
          agentId: z.string().max(120).nullable(),
          /** Real disk bytes used by the database and its WAL (allocated blocks), so figures match `df` and the total-limit clean-up (BOS-4776). */
          bytes: z.number().nonnegative(),
          /** BOS-3475: empty pages inside the file (freelist_count * page_size); absent from an older runner. */
          freeBytes: z.number().nonnegative().optional(),
          /** BOS-3475: true when auto_vacuum is incremental (mode 2); absent from an older runner. */
          incremental: z.boolean().optional(),
          sessions: z.number().int().nonnegative(),
          oldestSessionAgeMs: z.number().int().nonnegative().nullable(),
          consecutiveFailures: z.number().int().nonnegative().optional(),
          lastFailure: z.string().max(300).optional(),
        }),
      )
      .max(200)
      .optional(),
    /** BOS-4776: the runner's effective combined OpenCode database limit in bytes (0 = off); absent from an older runner. */
    opencodeTotalMaxBytes: z.number().nonnegative().optional(),
    /** BOS-4776: true when the runner's latest full clean-up pass finished with no deferred opencode work, so a total over the limit means trimming could not get it under; absent from an older runner. */
    opencodeTotalSettled: z.boolean().optional(),
    /** Ticket folders git no longer knew about (or scratch folders past their keep), removed in this pass. */
    removed: z.array(z.string()),
  }),
  // The OpenCode prune's one-off VACUUM ran past its cap and was killed, letting held OpenCode runs go (BOS-622).
  z.object({
    type: z.literal("runner.opencode_vacuum_cut"),
    heldSeconds: z.number().int().nonnegative().max(86_400),
    bytes: z.number().nonnegative(),
    agentHome: z.boolean(),
  }),
  // The runner's start-up self-test of the agent fence (BOS-321).
  z.object({ type: z.literal("runner.sandbox"), report: SandboxReport }),
  // BOS-4036: the runner container's cgroup oom_kill counter rose (a process in the container was killed for memory).
  z.object({
    type: z.literal("runner.oom_kill"),
    /** How many new memory kills were counted since the previous reading. */
    delta: z.number().int().positive(),
    /** The container's total oom_kill counter now (from /sys/fs/cgroup/memory.events). */
    total: z.number().int().positive(),
    /** The runner container's own memory limit in bytes, when set. */
    limitBytes: z.number().int().positive().nullable().optional(),
    /** Agent runs live on this runner at that moment, with their last live size and peak size in bytes. */
    runs: z
      .array(
        z.object({
          runId: Uuid,
          agentBytes: z.number().int().nonnegative(),
          childrenBytes: z.number().int().nonnegative(),
          agentPeakBytes: z.number().int().nonnegative(),
          childrenPeakBytes: z.number().int().nonnegative(),
        }),
      )
      .max(200),
  }),
]);
export type RunnerEvent = z.infer<typeof RunnerEvent>;
export type DiskReport = Omit<Extract<RunnerEvent, { type: "runner.disk" }>, "type">;
export type OpencodeDatabaseReport = NonNullable<DiskReport["opencodeDatabases"]>[number];
/** BOS-4049: per-database OpenCode session DB ceiling (10 GB). Prune trims oldest idle sessions above this and the server alerts the owner. */
export const OPENCODE_DB_MAX_BYTES = 10 * 1024 ** 3;
/** BOS-4776: the combined ceiling for all OpenCode session databases on one runner (the 10 GB per-database cap still applies too). */
export const OPENCODE_TOTAL_MAX_BYTES = 35 * 1024 ** 3;

export const JournalEntry = z.object({ seq: z.number().int().positive(), at: z.string(), event: RunnerEvent });
export type JournalEntry = z.infer<typeof JournalEntry>;

/** Thinking levels an agent can ask for; the adapter's thought_level option says which its model takes. */
export const THINKING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * Per-check caps for the machine that runs it (BOS-1435): the owner sets them per check worker in Settings, so nothing
 * host-specific lives in code. The runner turns them into BOSSMAN_CHECK_THREADS / BOSSMAN_CHECK_MEMORY_MB in the job's
 * environment. Bounded numbers only, never free-form environment variables.
 */
export const CheckLimits = z.object({ threads: z.number().int().min(1).max(256).optional(), memoryMb: z.number().int().min(256).max(1_048_576).optional() });
export type CheckLimits = z.infer<typeof CheckLimits>;

/** A full commit id (sha1 or sha256). */
export const CommitId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
/** The origin branch a check diffs against, as a full ref (refs/remotes/origin/main). */
export const OriginRef = z.string().max(200).regex(/^refs\/remotes\/origin\/[A-Za-z0-9._/-]+$/).refine((r) => !r.includes("..") && !r.endsWith("/HEAD"));
/** How many commits a check worker names as its bundle base (BOS-1436). */
export const CHECK_BUNDLE_MAX_HAVES = 20;
/**
 * A job's code as a git bundle (DR-060 part 2, BOS-1436): what the company runner uploaded to /api/check-bundles/<jobId>
 * for the worker to download with its own token. No URL or credential travels: the path follows from the job id.
 * `empty`: the worker already has both tips, so nothing was uploaded.
 */
export const CheckBundleInfo = z.object({ sha256: z.union([z.string().regex(/^[0-9a-f]{64}$/), z.literal("")]), bytes: z.number().int().nonnegative(), mainRef: OriginRef, mainCommit: CommitId, empty: z.boolean() });
export type CheckBundleInfo = z.infer<typeof CheckBundleInfo>;
/** What a check worker holds per project (BOS-1436), so the runner's next bundle for it is thin. */
export const WorkerRepos = z.array(z.object({ projectId: Uuid, haves: z.array(CommitId).max(CHECK_BUNDLE_MAX_HAVES) })).max(200);
export type WorkerRepos = z.infer<typeof WorkerRepos>;

/**
 * Run a queued check job (DR-003, BOS-316) in a process the runner owns, in its own detached clone of this exact commit.
 * It is not tied to any agent session. Answered with check.progress and check.done messages, not a reply.
 * `bundle` (BOS-1436) goes only to a check worker: the code is waiting on the server for it to download first.
 * `kind` (BOS-2977): the queue job's kind. Only "pre_review" loosens anything (check-quick may skip a broad related-test
 * list); absent, as from a server before it, the job runs as strictly as a merge check.
 */
export const CheckRunCommand = z.object({ type: z.literal("check.run"), jobId: Uuid, projectId: Uuid, ticketId: Uuid, commit: z.string().min(7).max(64), command: z.string().min(1), timeoutMs: z.number().int().positive().optional(), scanList: z.string().max(60_000).optional(), limits: CheckLimits.optional(), bundle: CheckBundleInfo.optional(), kind: z.enum(["merge", "pre_review"]).optional() });
/** Stop a check job. Only the server sends this; agents have no way to. */
export const CheckCancelCommand = z.object({ type: z.literal("check.cancel"), jobId: Uuid });
/** The server has recorded this job’s result; the runner can stop re-sending it. */
export const CheckAckCommand = z.object({ type: z.literal("check.ack"), jobId: Uuid });
/** A running check job printed something: the log tail so far (BOS-316). */
export const CheckProgressMessage = z.object({ type: z.literal("check.progress"), jobId: Uuid, tail: z.string().max(20_000) });
/** A check job ended (BOS-316). commit is the commit that was checked; the server ignores an answer for any other. */
export const CheckDoneMessage = z.object({ type: z.literal("check.done"), jobId: Uuid, commit: z.string().max(64), exitCode: z.number().int().nullable(), timedOut: z.boolean(), tail: z.string().max(20_000), fullLog: z.string().max(2_000_000).optional(), /** BOS-1923: each step's seconds and whether the full check ran, read from the output on the machine (a passing check sends no log). */ stages: z.array(z.object({ name: z.string().max(60), seconds: z.number().int().min(0), /** BOS-4296: the test files a test step ran, and true for a related-test step that was skipped as too broad. */ files: z.number().int().min(0).max(100_000).optional(), skipped: z.boolean().optional() })).max(60).optional(), ranFull: z.boolean().optional(), /** BOS-4026: each squeezed test file and its outcome (pass, failed, no_answer, error), read from SQUEEZE lines. */ squeeze: z.array(z.object({ file: z.string().max(200), result: z.enum(["pass", "failed", "no_answer", "error"]) })).max(20).optional() });

export const RunnerCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.start"),
    runId: Uuid,
    agentId: Uuid,
    agentKind: z.string(),
    /** The agent's display name now, for the git author of any commit the run makes (BOS-265); an older runner ignores it and uses "Boss Man". */
    agentName: z.string().min(1).max(200).optional(),
    model: z.string().nullable(),
    /** The agent's thinking level (THINKING_LEVELS); an older runner ignores it. */
    thinking: z.string().optional(),
    fundingSourceId: Uuid.nullable(),
    cwd: z.string(),
    prompt: z.string(),
    /** Per-session MCP bearer token for the Boss Man MCP server. */
    mcpToken: z.string(),
    /**
     * This run needs the Boss Man tools: a runner that can't reach them fails the run instead of
     * starting it blind (BOS-552). An older runner strips it and behaves as before.
     */
    mcpRequired: z.boolean().optional(),
    /** Recovery (R42): try to reopen this ACP session; start a fresh one if it can't be loaded. */
    resumeSessionId: z.string().optional(),
    /** The prompt to send instead if resumeSessionId can't be reopened, so a fresh session still gets its full context. */
    freshPrompt: z.string().optional(),
    /** No built-in tools (files, shell, web): only the Boss Man MCP tools. For the owner chat. */
    boardToolsOnly: z.boolean().optional(),
    /** BOS-4870: an owner chat run whose closing text is its reply, so a silent normal end gets one more prompt. Not set for the PA, which answers through pa_reply. */
    ownerChat: z.boolean().optional(),
    /**
     * BOS-4253 (trim 2 from BOS-3708): whether this run loads the repository's developer hand-in / project
     * instruction files (CLAUDE.md, AGENTS.md, CONTEXT.md). False for non-code roles and review wakes; omitted
     * or true loads them as before, so older servers and runners stay compatible.
     */
    projectInstructions: z.boolean().optional(),
    /** Start in plan mode (R40): the agent plans and asks for approval before changing anything. */
    mode: z.enum(["plan"]).optional(),
    /** BOS-4818: the ticket's plan is approved, so a reopened session still in plan mode leaves it. An older runner ignores this. */
    leavePlanMode: z.boolean().optional(),
    /** BOS-4818: a plan answer wakes this run's ticket, so an unanswered plan ends the turn; absent, it is denied. */
    planWakes: z.boolean().optional(),
    /** Git workspace (R38): the run works in the ticket's worktree instead of cwd. */
    workspace: z.object({ projectId: Uuid, ticketId: Uuid, repoUrl: z.string(), baseRef: z.string(), review: z.boolean().optional() }).optional(),
    /**
     * BOS-4472: the name of the kept scratch folder (BOSSMAN_SCRATCH) for a run that has no `workspace`: the ticket's id
     * for a ticket in a project with no repo, the agent's id for a run with no ticket (CEO batch). A run with a
     * workspace uses its ticket's id and ignores this; an older runner ignores it and sets no scratch, as before.
     */
    scratchId: Uuid.optional(),
    /** The company's extra MCP servers. Only the name of the secret travels, never its value; an older runner ignores this. */
    mcpServers: z
      .array(z.object({ name: z.string(), url: z.string(), transport: z.enum(["http", "sse"]), headerName: z.string(), headerValue: z.string(), secretEnv: z.string().nullable() }))
      .max(50)
      .optional(),
    /** The agent's skills (R71): Agent Skills folders, file contents in base64. Matches the server's per-skill file limit. */
    skills: z
      .array(z.object({ name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64), files: z.array(z.object({ path: z.string().min(1).max(500), content: z.string() })).max(1000) }))
      .max(100)
      .optional(),
    /**
     * Run the agent inside the fence (DR-004, BOS-321). A runner that can't fence refuses the run with
     * FENCE_UNAVAILABLE_ERROR (BOS-373), except a boardToolsOnly run, which starts unfenced and says so
     * (run.started's fenced); one without the "fence" feature ignores it.
     */
    fence: z.boolean().optional(),
    /**
     * BOS-4886: the run is paid from the owner's ChatGPT plan, so the runner supplies its 1-hour OAuth access token
     * from the runner's kept sign-in and points Codex at the ChatGPT plan provider (removing any API key from that run).
     * Sent only to runners advertising CHATGPT_PLAN_AUTH_FEATURE; older runners ignore it.
     */
    planAuth: z.enum(["chatgpt"]).optional(),
  }),
  /** The ticket is finished with its worktree: save any uncommitted work and free it (R38). */
  // keepScratch (BOS-3938): a merged ticket's copy is freed but its scratch stays for its watch; absent from an older server. An older runner ignores it and drops scratch quiet for 6 hours during the release itself, so the server sends it (and frees merged copies at all) only to a runner whose disk report carries storeBytes.
  z.object({ type: z.literal("workspace.release"), projectId: Uuid, ticketId: Uuid, keepScratch: z.boolean().optional() }),
  /**
   * Asks for the ticket's changes against its base (R39). Answered with a reply, not an event. With
   * `baseRef` (the project's default branch) the runner measures them from the merge-base of its
   * recorded base and a freshly fetched origin/<baseRef>, so a branch that has merged main since it
   * started shows only its own changes (BOS-694). Without it, or when origin can't be reached, the
   * recorded base stands.
   */
  // BOS-4656: a later page of a long review diff sends the base and head page 1 used. The runner then diffs exactly
  // that pair, without fetching or recomputing the merge-base, and refuses if the branch moved or the base is gone.
  z.object({ type: z.literal("workspace.diff"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), range: z.enum(["base", "last_turn"]).optional(), baseRef: z.string().min(1).max(200).optional(), pinnedBase: CommitId.optional(), pinnedHead: CommitId.optional(), /** BOS-4661: ask for one file's diff only (sent only to runners with the "diff-path" feature). */ path: z.string().min(1).max(500).optional() }),
  /** BOS-3150: the ticket's branch head only (the `head` workspace.diff reports), with no fetch, lock or diff; answered with { head }. Sent only to runners with the "branch-head" feature. */
  z.object({ type: z.literal("workspace.head"), requestId: z.string(), projectId: Uuid, ticketId: Uuid }),
  /**
   * BOS-3681: the ticket's branch head against the freshly fetched default branch: is it already inside that branch,
   * or which commits does it have that the default branch doesn't? Read without reopening, syncing or diffing a
   * ticket copy, so a released ticket stays released and keeps its saved patch. Sent only to runners with the
   * "branch-state" feature; answered with WorkspaceBranchState.
   */
  z.object({ type: z.literal("workspace.branchState"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), baseRef: z.string().min(1).max(200) }),
  /**
   * BOS-5053: whether the ticket's branch head is already in the fetched default branch, and when it is, the commit that
   * brought it in and (for a merge commit) the files it changed. Read-only: no reopen, sync, status, add or full diff, so
   * the landed-unrecorded sweep never waits on a ticket copy rebuild or diff. Sent only to runners with the "landed-check"
   * feature; answered with WorkspaceLanded.
   */
  z.object({ type: z.literal("workspace.landed"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), baseRef: z.string().min(1).max(200) }),
  /** Reads one file of a ticket's work: its worktree if it has one here, else its branch (R77). */
  z.object({ type: z.literal("workspace.file"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, path: z.string().min(1).max(500) }),
  /** An image (a screenshot) from the ticket's working folder, to attach to the ticket; the reply carries it as base64. */
  z.object({ type: z.literal("workspace.image"), requestId: z.string(), ticketId: Uuid, path: z.string().min(1).max(500) }),
  /**
   * Runs the check of a merge that lands through a pull request (R47, BOS-4700): in a fresh clone of `commit`, as a queued
   * check job runs, never in the ticket's own copy (the agent writes that one), and fenced wherever the runner can fence
   * (VerifyResult.fenced says so). commit: the approved head; without it (an older server) the ticket's branch head.
   * Sent only to runners with the "verify-commit" feature: an older one runs it unfenced in the ticket's own copy.
   * timeoutMs: how long the command may run, VERIFY_TIMEOUT_MS when left out.
   */
  z.object({ type: z.literal("workspace.verify"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, command: z.string().min(1), commit: CommitId.optional(), timeoutMs: z.number().int().positive().optional(), scanList: z.string().max(60_000).optional() }),
  /** Whether the ticket's new migration numbers are free (BOS-219), against the default branch and these other branches. */
  z.object({ type: z.literal("workspace.migrations"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1), others: z.array(z.string().min(1)).max(50) }),
  /** Whether the ticket's branch still merges into the target, without merging it (BOS-426). */
  z.object({ type: z.literal("workspace.clash"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1) }),
  /**
   * Which other approved branches in the merge line really conflict with this ticket's branch (BOS-1411): a
   * read-only merge-tree of `base` (the one ahead, or the target) with each branch. `branches` are the tickets
   * above this one in the line, oldest first; nothing is built, pushed or linked.
   */
  z.object({ type: z.literal("workspace.mergeLine"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1), branches: z.array(z.object({ ticketId: Uuid, branch: z.string().min(1) })).max(500) }),
  /**
   * The trial merge (BOS-4470): for each held ticket, does its branch really clash with main, and with each approved
   * ticket ahead of it once that one is merged onto main? Read-only (merge-tree, commit-tree of unreferenced objects):
   * no ref moves and nothing is pushed. `fetch`: the server sets it on a pass's first batch only, and the runner then
   * fetches only when its last fetch of that repo is older than TRIAL_MERGE_FETCH_FRESH_MS. Up to TRIAL_MERGE_BATCH
   * items per call, under one repo lock; the runner stops early after its time budget and says `done: false`.
   */
  z.object({
    type: z.literal("workspace.trialMerge"),
    requestId: z.string(),
    projectId: Uuid,
    repoUrl: z.string().min(1).optional(),
    target: z.string().min(1),
    fetch: z.boolean(),
    items: z.array(z.object({ ticketId: Uuid, ahead: z.array(z.object({ ticketId: Uuid, branch: z.string().min(1) })).max(100) })).min(1).max(5),
  }),
  /**
   * The target's newest first-parent commits after a fetch (BOS-1645): what landed on main, so the server can record a merge
   * whose answer it never got. `filesFor`: commits (from an earlier answer) whose changed files to list too. Read-only.
   */
  z.object({ type: z.literal("workspace.mainLog"), requestId: z.string(), projectId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1), max: z.number().int().min(1).max(200), filesFor: z.array(z.string().regex(/^[0-9a-f]{40}$/)).max(20).optional() }),
  /**
   * The whole-tree secrets pass over the target after a fetch (BOS-1932): the runner's own installed scanner
   * (BOSSMAN_SCAN_SCRIPT) with --tree, read from git objects. Read-only; the answer never holds a matched value.
   */
  z.object({ type: z.literal("workspace.secretScan"), requestId: z.string(), projectId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1).max(200) }),
  /** Whether the owner's sign-off on commit `signed` still covers the branch head: only clean automatic merges of the target came in since (BOS-734, DR-038). */
  z.object({ type: z.literal("workspace.covers"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1), signed: z.string().regex(/^[0-9a-f]{7,64}$/), head: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }),
  /** Merges the ticket's branch into a named target (R46). */
  z.object({ type: z.literal("workspace.merge"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1), message: z.string().min(1), phase: z.enum(["prepare", "finish", "publish", "unpublish"]).optional(), commit: z.string().min(7).optional(), tree: z.string().min(7).optional(), expectTree: z.string().min(7).optional(),
    /** BOS-1413: the branch head the reviews and sign-off covered; a branch at any other commit is not merged (branch_moved). */
    pin: z.string().min(7).optional(),
    /** Merge train (BOS-1366, runner feature "merge-base"): prepare on this commit (main's tip or a train member ahead) instead of main's tip. */
    base: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    /** Merge train: finish pushes only if main's tip is exactly this commit, the base the checked tree was prepared on. */
    expectBase: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    /**
     * BOS-1762 (runner feature "merge-carry"): finish may land the passed merge on a main that moved since prepare, when main's
     * new commits touch none of the ticket's files and nothing that re-tests the whole repo. Otherwise main_moved as before.
     */
    carry: z.boolean().optional(),
    /**
     * BOS-1820 (runner feature "merge-refresh"): on prepare, the merge prepared earlier for a queued check. The answer then says
     * (prepared.carry) whether a pass of that merge could be carried onto the new one, so the gate rebuilds only when it couldn't.
     */
    carryFrom: z.object({ commit: z.string().min(7), tree: z.string().min(7) }).optional(),
    /** BOS-1664 (runner feature "ci-publish-scan"): the owner's private-details list, applied to the secrets scan that runs before the "publish" push makes the commit public. */
    scanList: z.string().max(60_000).optional(),
    /** BOS-2300 (runner feature "ci-publish-main-workflows"): on publish, push the commit with .github/workflows taken from main (its first parent). The server sends it only to a runner that says the feature: an older one drops the field and would push the branch's own workflows. */
    mainWorkflows: z.boolean().optional() }),
  /** Propose merge checks from the repo's files on its default branch, and say which tools the runner has (R57). */
  z.object({ type: z.literal("workspace.detect"), requestId: z.string(), projectId: Uuid, repoUrl: z.string().min(1), baseRef: z.string().min(1) }),
  /** Push the ticket's branch for a pull request into target, after the same checks as a merge (R59). */
  z.object({ type: z.literal("workspace.push"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1),
    /** BOS-1413 follow-up: the branch head the reviews and sign-off covered; a branch at any other commit is not pushed (branch_moved). */
    pin: z.string().min(7).optional() }),
  /**
   * BOS-3327 (runner feature "migration-adopt"): when a held branch's only clash with the target is a database-update number,
   * merge the target into the branch, renumber the branch's new migration with the gate's own step (BOS-690) and commit the
   * result onto the branch so its journal is right before review. The SQL file is reused as the same git object. Answered with
   * "adopted" (the new branch commit and what moved), "none" (nothing to renumber), or "refused" (a clash beyond update
   * numbers, or anything unsafe: nothing is committed and the branch is left as it was).
   */
  z.object({ type: z.literal("workspace.adoptMerge"), requestId: z.string(), projectId: Uuid, ticketId: Uuid, repoUrl: z.string().min(1).optional(), target: z.string().min(1) }),
  /**
   * Which other open tickets' unmerged commits this ticket's branch carries (BOS-130), so a merge
   * can't put code on the target that nobody approved yet.
   */
  z.object({
    type: z.literal("workspace.carried"),
    requestId: z.string(),
    projectId: Uuid,
    ticketId: Uuid,
    repoUrl: z.string().min(1).optional(),
    target: z.string().min(1),
    branches: z.array(z.object({ ticketId: Uuid, branch: z.string().min(1) })).max(500),
  }),
  /**
   * What a deploy's ref is (DR-033): the commit it resolves to after a fetch, whether that commit is on the
   * base branch, and the remote's branch names (so a deploy tag can't take a branch's name). Read-only.
   */
  z.object({ type: z.literal("workspace.resolve"), requestId: z.string(), projectId: Uuid, repoUrl: z.string().min(1), ref: z.string().min(1).max(200), baseRef: z.string().min(1) }),
  /**
   * Move a deploy target's tag to the commit a deploy shipped (DR-033). The daemon checks the name and the
   * commit again, builds the refspec itself and pushes with a lease; it never deletes and never touches a branch.
   */
  z.object({ type: z.literal("workspace.tag"), requestId: z.string(), projectId: Uuid, repoUrl: z.string().min(1), name: z.string().min(1).max(100), commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/), baseRef: z.string().min(1) }),
  /** Prove the company's Claude setup-token works with one tiny prompt (R58). The runner fetches the token itself. */
  z.object({ type: z.literal("credential.check"), requestId: z.string() }),
  /** Ask an agent kind for its model list without sending a prompt: a throwaway ACP session, closed at once. */
  z.object({ type: z.literal("models.probe"), requestId: z.string(), agentKind: z.enum(["claude", "codex", "opencode", "antigravity"]) }),
  /**
   * BOS-3379, Google's agy tool. `signin.start` installs the pinned agy if it isn't there, starts agy's own
   * `agy acp --login` and replies with Google's sign-in link; `signin.code` writes the owner's one-time code to that
   * waiting process and replies when agy exits (signed in or not). The runner never logs the code; the server never
   * stores it. `signout` uses agy's own sign-out; `usage` takes a reading now and replies with it.
   */
  z.object({ type: z.literal("antigravity.signin.start"), requestId: z.string() }),
  z.object({ type: z.literal("antigravity.signin.code"), requestId: z.string(), code: z.string().min(1).max(AGY_CODE_MAX) }),
  z.object({ type: z.literal("antigravity.signout"), requestId: z.string() }),
  z.object({ type: z.literal("antigravity.usage"), requestId: z.string() }),
  /**
   * BOS-4885, signing in with ChatGPT. `signin.start` replies with OpenAI's link and needs the owner's consent to unattended
   * runs; `freshAccount` registers anew instead of reusing the account signed in with before. `signin.finish` takes the
   * 127.0.0.1 address the owner's browser ended on: it holds a one-time code, so neither side logs or stores it. `signout`
   * removes the login here and ends it at OpenAI; `check` renews it if OpenAI allows that now, and replies with a reading.
   */
  z.object({ type: z.literal("chatgpt.signin.start"), requestId: z.string(), unattendedConsent: z.literal(true), freshAccount: z.boolean().optional() }),
  z.object({ type: z.literal("chatgpt.signin.finish"), requestId: z.string(), address: z.string().min(1).max(CHATGPT_CALLBACK_MAX) }),
  z.object({ type: z.literal("chatgpt.signout"), requestId: z.string() }),
  z.object({ type: z.literal("chatgpt.check"), requestId: z.string() }),
  /** Check the runner's add-ons (docs/12); answered with AddonReport[]. Sent only to runners with the "addons" feature. */
  z.object({ type: z.literal("addons.check"), requestId: z.string() }),
  /**
   * Run a queued check job (DR-003, BOS-316) in a process the runner owns, in its own detached clone of this exact commit.
   * It is not tied to any agent session. Answered with check.progress and check.done messages, not a reply.
   */
  CheckRunCommand,
  CheckCancelCommand,
  CheckAckCommand,
  /**
   * BOS-1436: pack a check job's commit (and the runner's origin/<main>) as a git bundle for a check worker and upload it
   * to /api/check-bundles/<jobId> before replying with CheckBundleInfo. `haves`: what the worker holds (the `--not` base);
   * `full` ignores them. Sent only to a runner with the "check-bundle" feature.
   */
  z.object({ type: z.literal("check.bundle"), requestId: z.string(), projectId: Uuid, jobId: Uuid, commit: CommitId, haves: z.array(CommitId).max(CHECK_BUNDLE_MAX_HAVES), full: z.boolean() }),
  z.object({ type: z.literal("run.cancel"), runId: Uuid }),
  /**
   * Steer a running agent (R37): the text is sent as the next prompt in the same session. With interrupt, the current
   * turn is stopped first. The max leaves room for the prefix the server adds to a longest-allowed owner message (BOS-502).
   * With steer, an agent that supports ACP steering gets it inside the running turn instead, without a cancel (BOS-1016);
   * others queue it as usual. Optional, so either side can be older.
   * With atNextStep (BOS-3731), an agent that can NOT be steered gets the message at its next step instead of when its
   * whole job ends: the runner waits until no tool call is open (at most 2 minutes), sends session/cancel once, and the
   * queued text runs as the next turn of the same session. An agent that can be steered ignores it.
   */
  z.object({ type: z.literal("run.message"), runId: Uuid, text: z.string().min(1).max(RUN_MESSAGE_MAX), interrupt: z.boolean(), steer: z.boolean().optional(), atNextStep: z.boolean().optional() }),
  z.object({ type: z.literal("permission.decide"), runId: Uuid, requestId: z.string(), verdict: z.enum(["allow", "deny"]) }),
]);
export type RunnerCommand = z.infer<typeof RunnerCommand>;

/**
 * BOS-4840: runner request commands that fetch from or push to a project's upstream repo and carry an optional `repoUrl`
 * filled in by the server on the way out, so a changed project address takes effect on the next job even before any run
 * starts. Older runners ignore the optional field via Zod stripping; older servers omit it and the runner keeps what it has.
 */
export const REPO_URL_COMMAND_TYPES = [
  "workspace.diff",
  "workspace.branchState",
  "workspace.landed",
  "workspace.migrations",
  "workspace.clash",
  "workspace.mergeLine",
  "workspace.trialMerge",
  "workspace.mainLog",
  "workspace.secretScan",
  "workspace.covers",
  "workspace.merge",
  "workspace.push",
  "workspace.adoptMerge",
  "workspace.carried",
] as const;
export type RepoUrlCommandType = (typeof REPO_URL_COMMAND_TYPES)[number];

/** Harness name to exact version, e.g. { "claude-code": "2.1.0" }. */
export const HarnessVersions = z.record(z.string().max(40), z.string().max(60));
export type HarnessVersions = z.infer<typeof HarnessVersions>;

/**
 * The tools a check runs with (BOS-1570): `tools` maps a tool name to its version, `fingerprint` is the sha256 of the
 * compared ones. A check worker takes a company's checks when its fingerprint equals the runner's, so a runner update
 * that leaves the tools alone leaves every worker working. Sent in hello; absent from an image built before this.
 */
export const Toolchain = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  tools: z.record(z.string().max(40), z.string().max(80)).refine((t) => Object.keys(t).length <= 40),
});
export type Toolchain = z.infer<typeof Toolchain>;

/** Tools left out of the fingerprint: shown to the owner, never compared (a runner may lack the browser add-on a worker has). */
export const TOOLCHAIN_NOT_COMPARED = ["chromium"] as const;

/**
 * BOS-1606: tools compared one way. The worker must have each one the runner has (the web tests need playwright), but an
 * extra one on the worker is fine, so a runner built without the optional add-on still works with a worker that has it.
 * Not part of the fingerprint.
 */
export const TOOLCHAIN_ONE_WAY = ["playwright"] as const;

/**
 * BOS-4073: tools compared by major version only. `FROM node:22-bookworm-slim` floats across Node 22 minor/patch releases
 * (and GitHub CI uses `node-version: 22`), so a routine `docker build --pull` during "Build and update runners" can bump
 * the runner from e.g. 22.23.x to 22.24.0 while existing check workers stay on 22.23.x. Comparing only the major number
 * keeps workers working across compatible minor/patch updates while still flagging a major upgrade (e.g. 20 vs 22).
 */
export const TOOLCHAIN_MAJOR_ONLY = ["node"] as const;

/** The version value compared and hashed for one tool: major number for TOOLCHAIN_MAJOR_ONLY, full version otherwise. */
export function toolCompareVersion(name: string, version: string): string {
  if ((TOOLCHAIN_MAJOR_ONLY as readonly string[]).includes(name)) return version.split(".")[0] ?? version;
  return version;
}

/** One-way tools the runner has and the worker lacks, in the owner's words. Empty when the worker has all it needs. */
export function toolchainMissing(worker: Record<string, string>, runner: Record<string, string>): string[] {
  return TOOLCHAIN_ONE_WAY.filter((n) => runner[n] && !worker[n]).map((n) => `${n} missing here, ${runner[n]} on your runner`);
}

/** In the owner's words, which compared tools differ between a worker and the runner ("node 20.19.0 here, 22.24.0 on your runner"). Empty when none. */
export function toolchainDifferences(worker: Record<string, string>, runner: Record<string, string>): string[] {
  const out: string[] = [];
  for (const name of [...new Set([...Object.keys(worker), ...Object.keys(runner)])].sort()) {
    if ((TOOLCHAIN_NOT_COMPARED as readonly string[]).includes(name)) continue;
    if ((TOOLCHAIN_ONE_WAY as readonly string[]).includes(name)) continue;
    const wv = worker[name];
    const rv = runner[name];
    if (wv === rv) continue;
    if (wv !== undefined && rv !== undefined && toolCompareVersion(name, wv) === toolCompareVersion(name, rv)) continue;
    out.push(`${name} ${wv ?? "missing"} here, ${rv ?? "missing"} on your runner`);
  }
  return out;
}

/** Runner → server. */
export const RunnerMessage = z.discriminatedUnion("type", [
  /**
   * pending: permission requests this runner is still waiting on. A verdict can be lost if the
   * socket drops just after the server sends it, so the server answers these again.
   */
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    runnerVersion: z.string(),
    imageVersion: z.string().nullable(),
    /** The git commit this image was built from (BOS-764); absent from an image built before it was recorded. */
    imageCommit: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    /** Versions of the agent harnesses in this runner's image, by name (BOS-305); absent from an older runner. */
    harnessVersions: HarnessVersions.optional(),
    /** The tools checks run with (BOS-1570); absent from an older image. */
    toolchain: Toolchain.optional(),
    /** What this runner can do beyond the base protocol, so a newer server asks an older runner only for what it knows. */
    features: z.array(z.string().max(40)).max(50).optional(),
    /** New for every runner process start (BOS-352), so the server can tell a restart from a reconnect; absent from an older runner. */
    bootId: z.string().max(100).optional(),
    /** How the previous runner process ended (BOS-594): told to stop (SIGTERM) or not (a crash or out of memory); absent on a first start or from an older runner. */
    previousExit: z.enum(["stopped", "crashed"]).optional(),
    /** When the host machine booted (ISO time), so the server can tell a host restart (BOS-594); absent from an older runner. */
    hostBootAt: z.string().max(40).optional(),
    /** The ids of every run this runner really has (BOS-583); the server closes any other open run of this runner. Absent from an older runner: the server then closes nothing. */
    liveRuns: z.array(Uuid).max(2000).optional(),
    pending: z.array(z.object({ runId: Uuid, requestId: z.string().max(100) })).max(500).optional(),
    /** Check jobs this runner is running now (BOS-316): the server puts back in line any it thinks run here but are not listed. */
    checkJobs: z.array(Uuid).max(100).optional(),
    /** How many checks this machine runs at once (its own BOSSMAN_CHECK_SLOTS): the server never starts more here (BOS-1471 for the company runner, BOS-1435 for a check worker). Absent from an older runner: no cap. */
    checkSlots: z.number().int().min(1).max(64).optional(),
  }),

  z.object({ type: z.literal("event"), entry: JournalEntry }),
  /**
   * BOS-3995: a harness installed after hello (Google's agy, at the first sign-in). The whole tool-version list is
   * sent again so the server's label is current without waiting for a runner restart. Not journalled: the next hello
   * carries it anyway, and a reconnect replaces it.
   */
  z.object({ type: z.literal("harness.versions"), harnessVersions: HarnessVersions }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("pong") }),
  CheckProgressMessage,
  CheckDoneMessage,
  /** An answer to a request command. Not journalled: it can always be asked for again. */
  z.object({ type: z.literal("reply"), requestId: z.string(), ok: z.boolean(), data: z.unknown().optional(), error: z.string().optional() }),
  /**
   * BOS-4404: a run still setting up says which step it is on, at each step and every RUN_SETUP_REPEAT_MS while one lasts, so
   * the server can tell a slow start from a runner that has gone quiet. Not journalled and not behind the event queue: it is a
   * sign of life, and a lost one is replaced 30 s later. An older server answers "Malformed message" and nothing else.
   */
  z.object({ type: z.literal("run.setup"), runId: Uuid, step: z.enum(["secrets", "workspace", "agent start", "tools check", "session open", "options"]) }),
]);
export type RunnerMessage = z.infer<typeof RunnerMessage>;
export type RunSetupStep = Extract<RunnerMessage, { type: "run.setup" }>["step"];
/** BOS-4404: how often a run still setting up repeats its step. */
export const RUN_SETUP_REPEAT_MS = 30_000;

/** Runner features (hello.features). "review-copy": run.start's workspace.review gives a reviewer its own copy. "addons": answers addons.check (docs/12). "carried-check": answers workspace.carried (BOS-130). "fence": honours run.start's fence and sends runner.sandbox (BOS-321). "check-jobs": runs server-queued checks (DR-003). "clash-check": answers workspace.clash (BOS-426). "signoff-covers": answers the sign-off covers check. "deploy-tag": answers workspace.resolve and workspace.tag (DR-033). "ci-publish": workspace.merge's "publish" and "unpublish" phases and its expectTree (BOS-1070); an older runner would read an unknown phase as a plain merge, so the server only sends them to a runner that says this. "merge-base": honours workspace.merge's base and expectBase (BOS-1366; an older runner's zod would silently drop them). "merge-conflicts": answers workspace.mergeLine (BOS-1411). "merge-pin": honours workspace.merge's and workspace.push's pin and names the branch commit (branchSha) in its prepared answer (BOS-1413); the server sends no pin to a runner without it. A check worker (BOS-1435) announces WORKER_FEATURES instead. "check-bundle" (BOS-1436): on a runner, answers check.bundle (packs a job's code for a worker); on a worker, fetches it. A worker gets jobs only when both have it. "ci-publish-scan" (BOS-1664): runs the secrets scan, with the owner's private-details list from workspace.merge's scanList, before a "publish" push; the early GitHub run (pre-flight) is offered only to a runner that says this. "main-log": answers workspace.mainLog (BOS-1645). "merge-carry" (BOS-1762): honours workspace.merge's carry on finish; the server sends it only to a runner that says this. "merge-refresh" (BOS-1820): honours prepare's carryFrom and answers prepared.carry; without it the gate never refreshes a queued merge while GitHub CI gates. "secret-scan" (BOS-1932): answers workspace.secretScan. "branch-head" (BOS-3150): answers workspace.head; without it the server reads a head from the full workspace.diff. "branch-state" (BOS-3681): answers workspace.branchState (the branch head against the fetched default branch, without reopening or diffing a copy); without it the server reads "can't tell" (null). "landed-check" (BOS-5053): answers workspace.landed (whether the branch head is already in the fetched default branch, with the merge commit and its files, without reopening, syncing or diffing a copy); without it the sweep falls back to workspace.diff. "migration-adopt" (BOS-3327): answers workspace.adoptMerge, renumbering a held branch's clashing update before review; without it the release leaves the branch for the author to fix, as before. "diff-path" (BOS-4661): honours workspace.diff's path (and returns a diff with generated files last and capped per file, naming cut files); without it the server names files the runner cut and asks the reviewer to read them another way. "trial-merge" (BOS-4470): answers workspace.trialMerge; without it the same-files hold falls back to workspace.mergeLine's pair test. "opencode-store-usage" (BOS-4508): counts an OpenCode run's tokens from OpenCode's own session store, so the server records since when this runner's OpenCode 1.x runs read low only by the title call. "chatgpt-signin" (BOS-4885): signs in with ChatGPT and keeps the login on the runner. "verify-commit" (BOS-4700): runs workspace.verify in a fresh clone of its commit, fenced where it can; an older runner would run it unfenced in the ticket's own copy, so the server sends it none and says the runner needs updating. */
export const RUNNER_FEATURES = ["review-copy", "addons", "carried-check", "fence", "check-jobs", "clash-check", "signoff-covers", "deploy-tag", "ci-publish", "merge-base", "merge-conflicts", "merge-pin", "check-bundle", "ci-publish-scan", "main-log", "merge-carry", "merge-refresh", "secret-scan", "ci-publish-main-workflows", "branch-head", "branch-state", "landed-check", "migration-adopt", "diff-path", "antigravity", "trial-merge", "opencode-store-usage", "opencode-store-per-run", "chatgpt-signin", "chatgpt-plan-auth", "verify-commit", "claude-pack-watch"] as const;
/** BOS-5077 (review): the runner re-reads the Claude pack while running, so an install made after it started is used without a restart. */
export const CLAUDE_PACK_WATCH_FEATURE = "claude-pack-watch";
/** BOS-4885: the server sends ChatGPT sign-ins and checks only to a runner whose hello lists this. */
export const CHATGPT_SIGNIN_FEATURE = "chatgpt-signin";
/** BOS-4886: the server sends run.start's planAuth ("chatgpt") only to a runner whose hello lists this. */
export const CHATGPT_PLAN_AUTH_FEATURE = "chatgpt-plan-auth";
/** BOS-4508: the runner counts OpenCode runs from OpenCode's own session store (BOS-4505), so the server tells runs after this from older last-call-only runs. */
export const OPENCODE_STORE_USAGE_FEATURE = "opencode-store-usage";
/**
 * BOS-4618: information only. The runner announces this to say it sends the optional per-run storeCounted mark on
 * run.ended; servers act on the field's presence, so an older server ignores the unknown feature and an older runner
 * announces no feature and no field.
 */
export const OPENCODE_STORE_PER_RUN_FEATURE = "opencode-store-per-run";
/** BOS-3379: the server sends Google sign-ins, readings and Google runs only to a runner whose hello lists this. */
export const ANTIGRAVITY_FEATURE = "antigravity";

/** Server → runner. */
export const ServerMessage = z.discriminatedUnion("type", [
  /** Sent after hello: the highest seq the server already holds, so the runner replays the rest. */
  z.object({ type: z.literal("welcome"), lastSeq: z.number().int().nonnegative() }),
  /** Cumulative: every seq up to and including this one is stored. */
  z.object({ type: z.literal("ack"), upTo: z.number().int().nonnegative() }),
  z.object({ type: z.literal("command"), id: z.string(), command: RunnerCommand }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/**
 * Check workers (DR-060, BOS-1435): a runner image started with BOSSMAN_ROLE=check-worker dials /api/check-worker/connect
 * with its own token. That socket carries check jobs and nothing else: no journal events, no replies to requests, no runs,
 * merges or secrets. These schemas are the whole of it; the server parses with WorkerMessage, so any other message type is
 * refused there. "check-bundle" in hello.features says the worker can fetch the code itself (BOS-1436); without it the
 * server never sends it a job.
 */
export const WORKER_FEATURES = ["check-jobs", "check-bundle"] as const;
export const WorkerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    runnerVersion: z.string().max(100),
    imageVersion: z.string().max(200).nullable(),
    imageCommit: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    /** BOS-1570: the tools it checks with; the match against the runner is on this, not on the commit. */
    toolchain: Toolchain.optional(),
    features: z.array(z.string().max(40)).max(50).optional(),
    bootId: z.string().max(100).optional(),
    checkJobs: z.array(Uuid).max(100).optional(),
    checkSlots: z.number().int().min(1).max(64).optional(),
    /** BOS-2217: the memory this machine really has for its checks, in MB (container limit, or the host's memory when unlimited). Absent from an older worker. */
    memoryMb: z.number().int().min(1).max(100_000_000).optional(),
    /** BOS-1436: the commits it holds per project, so the next bundle for it is thin. */
    repos: WorkerRepos.optional(),
  }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("pong") }),
  CheckProgressMessage,
  CheckDoneMessage,
  /** BOS-1436: a thin bundle's base isn't on this worker; send the whole history once. */
  z.object({ type: z.literal("check.needCode"), jobId: Uuid }),
  /** BOS-1436: the worker couldn't get the job's code at all. The job goes back in line; it is not a failed check. */
  z.object({ type: z.literal("check.noCode"), jobId: Uuid, reason: z.string().max(500) }),
  /** BOS-1436: what the worker holds now, after a fetch. */
  z.object({ type: z.literal("check.haves"), repos: WorkerRepos }),
]);
export type WorkerMessage = z.infer<typeof WorkerMessage>;
/** Server → worker commands: check jobs only. */
export const WorkerCommand = z.discriminatedUnion("type", [CheckRunCommand, CheckCancelCommand, CheckAckCommand]);
export type WorkerCommand = z.infer<typeof WorkerCommand>;

/**
 * BOS-3681: a ticket's branch head measured against a freshly fetched default branch, read without reopening, syncing
 * or diffing its copy (workspace.branchState). `inDefaultBranch` is true when the head is already an ancestor of the
 * fetched tip; otherwise `commits` lists the commits reachable from the head but not from the tip. `staleBase` is set
 * when the fetch or the comparison couldn't be done, so a failure is never read as "no later commits".
 */
export type WorkspaceBranchState = {
  head: string;
  inDefaultBranch: boolean;
  commits: Array<{ sha: string; subject: string }>;
  staleBase?: string;
};

/**
 * BOS-5053: a ticket's branch head checked against the fetched default branch without reopening, syncing or diffing its
 * copy (workspace.landed). `inDefaultBranch` is true only when the head is an ancestor of the fetched tip; `mergedInto`
 * then names the commit that brought it in, with the files for a merge commit (as WorkspaceDiff.mergedInto). On a
 * positive ancestry answer, `clean` is true only with affirmative evidence that the branch has moved past its recorded
 * start, its live copy has no uncommitted work (read-only) and a released copy has no saved patch; otherwise `clean` is
 * false with `outstanding` saying why. `staleBase` is set when the fetch, comparison or recorded start couldn't be read,
 * so a failure is never read as "not landed". `staleScope` says whether the failure is project-wide (fetch or base ref:
 * skip the project's remaining tickets this pass) or local to this ticket (missing branch/copy, comparison or recorded
 * start failure: skip only this ticket).
 */
export type WorkspaceLanded = {
  head: string;
  inDefaultBranch: boolean;
  mergedInto?: { commit: string; files?: string[] };
  clean?: boolean;
  outstanding?: string;
  staleBase?: string;
  staleScope?: "project" | "ticket";
};

/**
 * The ticket's copy holds changes its branch doesn't: `files` are the author's to commit, `foreign` (BOS-1231) are not.
 * BOS-4619: a staged undo of the copy's own commits is listed in `files` (never moved). When the reflogs can't tell an
 * undo from a copy that fell behind, its files appear in both lists: refused as uncommitted, and never offered to commit.
 */
export type UncommittedFiles = { files: string[]; foreign?: string[] };

/** What a ticket changed against its base (R39). */
export type WorkspaceDiff = {
  baseCommit: string;
  head: string;
  /** The tree of head: two commits with one tree are the same code (check results are reused by it). */
  tree?: string;
  /** Commits on the ticket's branch since the base, newest first. */
  commits: Array<{ sha: string; subject: string }>;
  /** Files changed, with line counts, including uncommitted and untracked work. */
  files: Array<{ path: string; added: number; removed: number }>;
  diff: string;
  truncated: boolean;
  /** BOS-4661: files the runner cut or left out of `diff` (generated files capped per file, or files past the size limit). */
  cutFiles?: Array<{ path: string; reason: "generated" | "size" }>;
  /** For a last-turn diff: which checkpoint it ends at, and when that was taken. */
  turn?: { number: number; at: string };
  /**
   * BOS-1544: set when head isn't in the runner's shared repo (a clone's sync failed), with why. A check job opens its
   * work area from the shared repo, so a check of head would fail with "invalid reference": request_check refuses instead.
   */
  unsynced?: string;
  /**
   * BOS-1647: set (only on a diff measured against a fetched base branch) when the ticket's head is already inside that
   * branch, with the commit on it that brought the head in (the merge commit, or head itself for a fast-forward) and,
   * for a merge commit, the files it changed. A push that landed but was never recorded shows up as exactly this.
   */
  mergedInto?: { commit: string; files?: string[] };
  /**
   * BOS-2984: set when the diff was asked for against a base branch (baseRef) but its merge-base with that branch couldn't
   * be worked out, with why. The diff then runs from the ticket's recorded start, so a branch moved onto a newer main
   * lists main's changes since that start as its own. Fine for reading; never a file list to decide on (overlap notes).
   */
  staleBase?: string;
  /**
   * BOS-4619: files in the ticket's copy that aren't on its branch: tracked changes and untracked files that aren't
   * ignored. `foreign` (BOS-1231) differ only because the copy fell behind its branch, so they are never the author's
   * to commit. Absent from an older runner, which behaves as before.
   */
  uncommitted?: UncommittedFiles;
};

/** The outcome of a ticket's check (R47). */
/** fenced and commit: set on workspace.verify's answer (BOS-4700), saying whether the check ran fenced and on which commit. */
export type VerifyResult = { ok: boolean; exitCode: number | null; timedOut: boolean; output: string; ms: number; fenced?: boolean; commit?: string; /** BOS-1228: the whole log of a server-queued job, cut and redacted by the runner (see prepareFullLog). */ fullLog?: string; /** BOS-1923: per-step seconds and whether the full check ran, for a queued job. */ stages?: Array<{ name: string; seconds: number; files?: number; skipped?: boolean }>; ranFull?: boolean; /** BOS-4026: per-file squeeze outcomes, for a queued job. */ squeeze?: Array<{ file: string; result: "pass" | "failed" | "no_answer" | "error" }>; /** BOS-1228: set by the server when the failed job's whole log is kept (read with the check_log tool). */ keptLog?: { jobId: string; chars: number; ticketId: string } };
/**
 * A ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592): one folder per ticket on the workspaces disk, so a proof
 * or a check log outlives the runner and the temp sweep. Kept a week, or a few hours once the ticket's work is gone.
 */
export const SCRATCH_KEEP_MS = 7 * 24 * 60 * 60_000;
export const RELEASED_SCRATCH_KEEP_MS = 6 * 60 * 60_000;
/**
 * BOS-4051: the size ceilings for kept scratch. One ticket's folder over SCRATCH_TICKET_CEILING_BYTES is shown to that
 * ticket's agent on its next run; all of a runner's scratch together over SCRATCH_TOTAL_CEILING_BYTES raises the disk
 * alert card naming the biggest tickets. Nothing is deleted for these: a live ticket's proofs live there.
 */
export const SCRATCH_TICKET_CEILING_BYTES = 5 * 1024 ** 3;
export const SCRATCH_TOTAL_CEILING_BYTES = 30 * 1024 ** 3;
/**
 * How long the runner lets a ticket's check run (R47), counted from when it actually starts. A check that is waiting
 * in scripts/check-all.sh's queue is given up to VERIFY_QUEUE_MAX_MS to reach the front first; the server waits for
 * the answer a minute longer than both.
 */
export const VERIFY_TIMEOUT_MS = 60 * 60_000;
/** Default stuck-queue limit in scripts/check-slot.sh (CHECK_ALL_STUCK_AFTER): 2 h, longer than a healthy full check's 90-minute limit (BOS-4902). */
export const CHECK_ALL_STUCK_AFTER_SEC = 2 * 60 * 60;
/**
 * VERIFY_QUEUE_MAX_MS is a no-progress limit (BOS-370): the runner restarts it every time the check's place in the queue
 * changes, so a long queue that keeps moving never trips it; scripts/check-all.sh gives up sooner (CHECK_ALL_STUCK_AFTER,
 * default 2 h) on its own. It must stay strictly below this limit (BOS-4902), so the script prints its exit-75 slot
 * timeout before the runner kills the job with timedOut=true. The server's wait is only a ceiling for a queue that moves
 * for a very long time.
 */
export const VERIFY_QUEUE_MAX_MS = 150 * 60_000;
export const VERIFY_QUEUE_CEILING_MS = 24 * 60 * 60_000;
export const VERIFY_ASK_TIMEOUT_MS = VERIFY_QUEUE_CEILING_MS + VERIFY_TIMEOUT_MS + 60_000;
/** What scripts/check-all.sh prints while it waits for a slot, and when it gets one; the runner starts the run clock (VERIFY_TIMEOUT_MS) at the second, never earlier. */
export const CHECK_QUEUED_MARKER = "check-all: waiting for a free check slot";
export const CHECK_STARTED_MARKER = "check-all: slot taken, running the checks";
/**
 * How long an approved ticket can go without any activity before its merge is treated as stopped:
 * longer than a check runs, so a check still running is never mistaken for one that died. A check waiting
 * in the queue beats every minute (whileActive), so it can wait for hours without tripping this. The unmerged-approvals sweep and the merge card's stale marker both use it.
 */
export const MERGE_MISSED_AFTER_MS = VERIFY_TIMEOUT_MS + 60_000 + 5 * 60_000;

/** Proposed merge checks, and which of CHECK_TOOLS the runner has (R57). */
export type DetectResult = { checks: import("./checks.js").CheckPreset[]; tools: Record<string, boolean> };

/** The outcome of merging a ticket's branch (R46). */
export type MigrationRenamed = { from: string; to: string };

/**
 * The branch the merge gate publishes a ticket's merge commit to for the git host's CI (BOS-1070). Not bossman/<id>:
 * the runner fetches every origin branch into the agents' view, and there that name is the ticket's own branch.
 */
export const ciBranchFor = (ticketId: string) => `bossman-ci/${ticketId}`;

/**
 * The ticket's copy holds changes its branch doesn't (R46). `files` are the author's to commit. `foreign` (BOS-1231): the
 * copy fell behind its own branch (the branch moved on from another folder) and couldn't be moved up safely; these files
 * differ only because the branch moved on, so they are never the author's to commit. While any are there, the CEO is
 * told instead of the author.
 */
export type Uncommitted = { status: "uncommitted" } & UncommittedFiles;

export type MergeResult =
  /** Server-queued merge check, phase "prepare" (BOS-316): the merge commit is built and kept, not pushed. */
  | {
      status: "prepared"; commit: string; tree: string; targetSha: string; /** BOS-1413: the branch commit the merge was built from; a runner without it can't be pinned. */ branchSha?: string; renamed?: MigrationRenamed[];
      /**
       * BOS-1820 (runner feature "merge-refresh"): asked with `carryFrom`, whether a pass of that earlier merge could still be
       * carried onto this new one (the BOS-1762 rule finish applies). Absent when the tree is unchanged or carryFrom wasn't sent.
       */
      carry?: { ok: true } | { ok: false; why: string; files?: string[] };
    }
  /** BOS-1413: the branch is not at the pinned head (a commit came in after the approval). Nothing was built, kept or pushed. */
  | { status: "branch_moved"; head: string; pinned: string }
  /**
   * Phase "publish" (BOS-1070): the prepared merge commit was force-pushed to `branch` (bossman-ci/<ticket>) so the git host's
   * CI tests exactly what would land. `hasWorkflows` false: the commit has no .github/workflows, so nothing was pushed and no CI will run.
   */
  | { status: "published"; branch: string; commit: string; hasWorkflows: boolean }
  /** Phase "unpublish": the CI branch is gone from origin (or was never there). */
  | { status: "unpublished"; branch: string }
  /** `renamed`: the gate renumbered the branch's migrations itself (BOS-690): the SQL is unchanged, only the name and journal line moved. */
  /**
   * `carried` (BOS-1762): the passed merge landed on a main that had moved since it was tested (`from` the tested base, `to` the
   * tip it landed on), because main's `commits` new commits touched none of the ticket's files; `files` is how many they touched.
   */
  | { status: "merged"; commit: string; checked?: { sha: string; tree: string; ms: number }; renamed?: MigrationRenamed[]; carried?: MergeCarried }
  | { status: "already_merged"; commit: string }
  /** `why`: the migration renumber (BOS-690) looked at the clash and refused; its reason, for the send-back text (BOS-1540). */
  | { status: "conflicts"; files: string[]; why?: string }
  | Uncommitted
  /** The merged journal would make drizzle skip a migration (BOS-360); `problems` ends with what to do. */
  | { status: "migration_journal"; problems: string[] }
  /** Asked to check the merged result (BOS-313): a check failed on the merge commit, so nothing was pushed. */
  | { status: "check_failed"; command: string; result: VerifyResult }
  /**
   * The target kept moving while its merged result was checked; nothing was pushed, try again. BOS-1762: `carryEligible` means a
   * carry was allowed but the push lost a race, so finish may be asked again without preparing; `notCarried` says why a carry
   * that was asked for was not allowed (for the merge-line record).
   */
  | { status: "main_moved"; carryEligible?: boolean; notCarried?: { why: string; files?: string[] } };

/** BOS-1762: a passed merge landed on a moved main (see MergeResult "merged"). */
export type MergeCarried = { from: string; to: string; commits: number; files: number };

/**
 * BOS-3327: the answer to workspace.adoptMerge. "adopted": the target was merged into the branch and its new migration
 * renumbered onto the branch (commit is the branch's new head). "none": nothing to renumber, the branch is unchanged.
 * "refused": a clash beyond update numbers (or anything unsafe), so nothing was committed and the branch is untouched.
 */
export type AdoptMergeResult =
  | { status: "adopted"; commit: string; renamed: MigrationRenamed[] }
  | { status: "none" }
  | { status: "refused"; reason: string; files?: string[] };

/** Another open ticket whose unmerged commits a ticket's branch carries (BOS-130). */
/** `contained`: this ticket's branch holds the other branch's whole tip, so merging this one lands it too (BOS-372). */
export type CarriedTicket = { ticketId: string; branch: string; contained?: boolean };

/** The answer to workspace.carried: the other tickets whose unmerged commits this branch has. */
export type CarriedResult = { carried: CarriedTicket[] };

/** One approved branch in the merge line and what a merge-tree of this ticket's branch on top of it makes (BOS-1411). */
/** `ahead`: true when the branch sat above this ticket in the line at the time. Files is what clashes; empty when clean. */
export type MergeLineConflict = { ticketId: string; branch: string; ahead: boolean; clashes: boolean; files: string[] };

/** The answer to workspace.mergeLine (BOS-1411): only the branches that really conflict, with their files. */
export type MergeLineConflictsResult = { conflicts: MergeLineConflict[] };

/** Most held tickets in one workspace.trialMerge call (BOS-4470): one repo lock each, so run starts and checks go between. */
export const TRIAL_MERGE_BATCH = 5;
/** A trial-merge call stops starting new items after this long under the repo lock (a starting figure, BOS-4433 point 2). */
export const TRIAL_MERGE_BUDGET_MS = 2_000;
/** A pass's first batch fetches only when the runner's last fetch of the repo is older than this (BOS-4433 point 1). */
export const TRIAL_MERGE_FETCH_FRESH_MS = 5 * 60_000;
/** At most this many clash files are kept per pair, each cut to TRIAL_MERGE_PATH_MAX characters (the clash records' ceiling). */
export const TRIAL_MERGE_FILES_MAX = 20;
export const TRIAL_MERGE_PATH_MAX = 240;

/**
 * Migration bookkeeping (drizzle's meta/ folder): every two branches that add a migration clash there, and the merge
 * gate renumbers that case by itself (BOS-690), so it is never a real clash.
 */
export const isMigrationBookkeeping = (file: string) => /(^|\/)drizzle\/meta\//.test(file);

/**
 * The clash files that are really between the two tickets (BOS-4465's rule): not ones the held branch already has with
 * main alone (its author must catch up with main anyway, whoever is ahead), and not migration bookkeeping. Sorted, capped.
 */
export function realClashFiles(files: readonly string[], mainClash: readonly string[]): string[] {
  const own = new Set(mainClash);
  return [...new Set(files)]
    .filter((f) => f && !own.has(f) && !isMigrationBookkeeping(f))
    .sort()
    .slice(0, TRIAL_MERGE_FILES_MAX)
    .map((f) => f.slice(0, TRIAL_MERGE_PATH_MAX));
}

/**
 * One approved ticket ahead, tried against the held branch (BOS-4470). "clean": no real clash. "clash": `files` are the
 * real clash files (realClashFiles). "unreadable": its branch or a git step couldn't be read here, never called clean.
 */
export type TrialMergeAhead = { ticketId: string; result: "clean" | "clash" | "unreadable"; files: string[] };
/**
 * One held ticket's answer. `head`: the branch commit tested, or null when the branch can't be read (then `ahead` is
 * empty and the server treats it as no answer). `mainClash`: files it clashes in with main alone (raw, capped).
 */
export type TrialMergeItem = { ticketId: string; head: string | null; mainClash: string[]; ahead: TrialMergeAhead[] };
/**
 * The answer to workspace.trialMerge. `items` in the order asked, only those finished; `done: false` when the time budget
 * ran out first (the server sends the rest again). `fetched`: whether this call fetched (the fake-remote test counts it).
 */
export type TrialMergeResult = { items: TrialMergeItem[]; done: boolean; fetched: boolean };

/**
 * The answer to workspace.mainLog (BOS-1645): newest first. `at` is the committer time (ISO 8601); `files` only for the
 * commits named in filesFor (against the first parent). Empty when the runner has no copy of the repo or no such target.
 * `message`: the full message, trimmed; only it says which ticket a merge is (`subject` is the first paragraph, for display).
 */
export type MainLogResult = { commits: Array<{ sha: string; subject: string; message: string; at: string; files?: string[] }> };

/** One match of the whole-tree secrets pass (BOS-1932). `line` and `fingerprint` are null for a file whose name is the finding (.env, *.pem). `commit`: the commit that last changed that line. Never the value. */
export type SecretScanFinding = { kind: string; file: string; line: number | null; commit: string | null; fingerprint: string | null; length: number | null };
/**
 * The answer to workspace.secretScan (BOS-1932). `scanned`: the target commit read, or null when there was nothing to read
 * (no copy of the repo, no such branch, or no scanner installed: `reason` says which). `skipped`: files too large to read.
 */
export type SecretScanResult = { scanned: string | null; reason?: string; files: number; skipped: Array<{ file: string; bytes: number }>; findings: SecretScanFinding[] };

/** The outcome of pushing a ticket's branch for a pull request (R59). */
export type PushResult = { status: "pushed"; branch: string; commit: string } | { status: "branch_moved"; head: string; pinned: string } | { status: "already_merged"; commit: string } | { status: "conflicts"; files: string[] } | Uncommitted;

/** The answer to workspace.resolve (DR-033). `commit` is null when the ref names no commit (an image tag, say). */
export type ResolveResult = { commit: string | null; onBase: boolean; branches: string[]; error?: string };

/**
 * The answer to workspace.tag (DR-033). moved: the remote tag now points at `to` (`from` is null when it was new).
 * unchanged: it already did. refused: a check failed before any push. failed: the push was refused, or the tag
 * was moved by someone else meanwhile (it is left where they put it). `error` carries the reason or git's text.
 */
export type TagResult = { result: "moved" | "unchanged" | "refused" | "failed"; from: string | null; to: string; error?: string };

/** A deploy tag name (DR-033): one ref component, so never a path, and nothing git's check-ref-format refuses. */
export function deployTagNameProblem(name: string): string | null {
  if (!name) return "Give a tag name.";
  if (name.length > 100) return "Keep the tag name to 100 characters or fewer.";
  if (name.includes("/")) return "The tag name can't contain '/'.";
  if (name.startsWith("-") || name.startsWith(".")) return "The tag name can't start with '-' or '.'.";
  if (name.endsWith(".") || name.endsWith(".lock")) return "The tag name can't end with '.' or '.lock'.";
  if (name === "@" || name.includes("..") || name.includes("@{")) return "The tag name can't be '@' or contain '..' or '@{'.";
  // Control characters, space and the characters git keeps for revision syntax.
  if (/[\u0000- \u007f~^:?*[\\]/.test(name)) return "The tag name can't contain spaces or any of ~ ^ : ? * [ \\.";
  if (name.toUpperCase() === "HEAD") return "The tag name can't be HEAD.";
  return null;
}

/**
 * Whether a deploy ref is safe to hand to git rev-parse (DR-033): a branch, tag or sha shape, never an option.
 * Anything else (an image tag with odd characters, say) simply isn't resolved.
 */
export const DEPLOY_REF = /^[A-Za-z0-9_][A-Za-z0-9._/+-]{0,199}$/;

/**
 * Whether a ticket's new migrations take a number another branch already has (BOS-219).
 * `needed: false` means the branch is fine, `needed: true` gives the number to move to now, and
 * `needed: null` means the check couldn't say (fetch the branch, or say why): it never blocks work.
 */
export type MigrationsResult =
  | { needed: false; reason: string }
  | { needed: true; number: number; next: number; why: string[]; others: string[] }
  | { needed: null; reason: string };

/**
 * The company's agent fence setting (BOS-325): off, watch (default for new companies since BOS-940: agents run
 * fenced and refusals are logged) or enforce. "enforce" is not selectable yet: it waits for BOS-323's git fix, so the server refuses it.
 */
export const FENCE_MODES = ["off", "watch", "enforce"] as const;
export type FenceMode = (typeof FENCE_MODES)[number];
/** What Off means, in BOS-373's words, said wherever the owner chooses Off (BOS-940): Settings and the fence card. */
export const FENCE_OFF_CONSEQUENCE = "With the fence Off, agents can read the runner's key and this company's git login.";
/**
 * Why a runner ends a run asked to be fenced that it can't fence (BOS-373, DR-047), instead of starting it unfenced.
 * The server holds such a company's work as soon as it sees the runner's report, so this covers the gap before that.
 */
export const FENCE_UNAVAILABLE_ERROR =
  "This run was asked to run inside the agent fence, but this runner can't fence agents, so it didn't start: unfenced, an agent could read the runner's key and this company's git login. It runs again once the host can fence, or after the owner chooses Off (Settings → Permissions → Agent fence).";
/**
 * How the runner's run-end error starts when the agent process died (BOS-3741, BOS-4036):
 * `The agent process exited (code N). <stderr tail>`, `The agent process exited (killed by SIGKILL). <stderr tail>`,
 * or `The agent process was killed for memory (killed by SIGKILL), after using up to 18.2 GB itself. <stderr tail>`.
 * Everything after the first sentence is the process's stderr, text the agent's own session may be able to write,
 * so the server never takes a reset time or a funding-account hold length from it. The server tells this form by
 * these prefixes, so the runner and the server share one text (and runners already deployed keep working).
 */
export const AGENT_PROCESS_EXITED_PREFIX = "The agent process exited (code ";
const AGENT_PROCESS_SIGNAL_PREFIX = "The agent process exited (killed by ";
export const AGENT_PROCESS_OOM_PREFIX = "The agent process was killed for memory (";

export type AgentProcessExitDetail = {
  /** POSIX signal that killed the process (e.g. "SIGKILL", "SIGTERM"), when exited by signal. */
  signal?: string | null;
  /** Set when the runner's cgroup oom_kill counter rose during the run and the process died with SIGKILL (or exit 137). */
  oomKill?: { agentPeakBytes: number; childrenPeakBytes: number } | true;
};

/** The error a runner reports for a dead agent process: exit code or signal, OOM reason and size if killed for memory, then stderr tail. */
export const agentProcessExitedError = (code: number | null, stderrTail: string, detail?: AgentProcessExitDetail) => {
  const how = detail?.signal ? `killed by ${detail.signal}` : `code ${code}`;
  if (detail?.oomKill) {
    let size = "";
    if (typeof detail.oomKill === "object") {
      const agent = detail.oomKill.agentPeakBytes;
      const children = detail.oomKill.childrenPeakBytes;
      // Two peaks, never their sum: they may have come at different moments, so the sum may never have been in use.
      const started = children >= MIB_BYTES ? ` and up to ${formatMemoryBytes(children)} in the programs it started` : "";
      if (agent + children > 0) size = `, after using up to ${formatMemoryBytes(agent)} itself${started}`;
    }
    return `${AGENT_PROCESS_OOM_PREFIX}${how})${size}. ${stderrTail}`.trim();
  }
  return `The agent process exited (${how}). ${stderrTail}`.trim();
};

/** True for a run-end error (with or without the server's leading "error: ") that is the dead-process form, whose tail is stderr. */
export const isAgentProcessExitedError = (text: string | null | undefined) => {
  if (!text) return false;
  const body = text.replace(/^error:\s*/i, "");
  return body.startsWith(AGENT_PROCESS_EXITED_PREFIX) || body.startsWith(AGENT_PROCESS_SIGNAL_PREFIX) || body.startsWith(AGENT_PROCESS_OOM_PREFIX);
};

/** True when the run-end error is the runner's cgroup OOM-kill message (BOS-4036). */
export const isAgentProcessOomError = (text: string | null | undefined) => !!text && text.replace(/^error:\s*/i, "").startsWith(AGENT_PROCESS_OOM_PREFIX);
/**
 * How the runner's run-end error starts when a run's working copy went missing under it (BOS-4305). A new run rebuilds the copy
 * from the ticket's branch, so the server tells it by this start and resumes the run like any passing error.
 */
export const WORKSPACE_GONE_PREFIX = "This run's working copy disappeared while it was running";
/** The error a runner reports for that run: short enough to stay whole on a card, which cuts an error at 300 characters. */
export const workspaceGoneError = (ticketId: string) =>
  `${WORKSPACE_GONE_PREFIX} (ticket ${ticketId}), so it could no longer read or write its files. It was ended so a fresh run can rebuild the copy from the ticket's branch.`;
/** Flip once BOS-323 is merged and its test shows the git gap closed. */
export const FENCE_ENFORCE_AVAILABLE = false;
/** Tool output a fenced agent gets when the kernel refuses it (Landlock gives EACCES or EPERM, nothing else). */
export const FENCE_DENIED_PATTERN = /Permission denied|Operation not permitted|\bEACCES\b|\bEPERM\b/i;
