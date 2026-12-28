// Runner daemon: one per company. Dials out to the Boss Man server, runs agents over ACP
// on its commands, and journals every event until the server has it (R31).
import "./sigusr1.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { machineMemoryMb, startupMemoryWarning } from "./machine-memory.js";
import { CpuSampler, appendCpuLogLine, checkGroups } from "./cpu-sampler.js";
import { agentCeilingFrom, fullMessage, overMessage, RunMemGuard, runnerAnonBytes, runnerLimitBytes } from "./run-mem-guard.js";
import { checkClaude } from "./claude-check.js";
import { adapterBin, claudeBin, lockHash, PACK_SOURCE, readPack, watchClaudePack, type PackReadiness } from "./claude-pack.js";
import { GUARD_REASONS, probeGuardWhenReady } from "./guard-probe.js";
import { platformReport } from "./platform.js";
import { applyCheckSlots, checkQueueDirs, pnpmStoreDir, pruneStores, runnerFence, sandboxSelfTest } from "./fence.js";
import { harnessVersions } from "./harness-versions.js";
import { readToolchain } from "./toolchain.js";
import { CheckJobs } from "./check-jobs.js";
import { DiskGuard, levelsFromEnv } from "./disk-guard.js";
import { folderMeter, folderPaths } from "./disk-folders.js";
import { JOURNAL_MAX_BYTES, Journal } from "./journal.js";
import type { OpencodeDatabaseReport } from "@boss-man/shared";
import { fencedRemover, historyDaysFrom, pruneAgentHistory, pruneSharedHistory } from "./agent-history.js";
import { cleanUpFenceLine } from "./remove-folder.js";
import { DEFAULT_VACUUM_TIMEOUT_MS, inspectOpencodeDatabases, keepDaysFrom, maxDbBytesFrom, opencodeDataHomes, opencodeDiskReport, pruneOpencodeSessions, totalMaxBytesFrom, type OpencodePruneFailureState } from "./opencode-prune.js";
import { RunnerConnection } from "./connection.js";
import { hostBootAt, markStopped, previousExit } from "./restart-info.js";
import { SessionManager } from "./session-manager.js";
import { Antigravity } from "./antigravity.js";
import { ChatgptSignin } from "./chatgpt-signin.js";
import { agyCommandCheck } from "./agy-canary.js";
import { assertSeparateStore, gateStoreDir, storeEnv } from "./store.js";
import { safeRunnerToken } from "./token.js";
import { Workspaces } from "./workspace.js";
import { CpuLanes } from "./cpu-lanes.js";
import { uploadCheckBundle } from "./check-bundle-http.js";

// BOS-1435 (DR-060): the same image started with BOSSMAN_ROLE=check-worker is a check worker (check-worker.ts) and none
// of the runner below may start: no sessions, no secrets fetch, no journal. Its socket and timers keep the process alive;
// the pending promise only stops this module from going on to the runner's start-up.
if (process.env.BOSSMAN_ROLE === "check-worker") {
  const { startCheckWorker } = await import("./check-worker.js");
  await startCheckWorker();
  await new Promise<never>(() => {});
}

const env = process.env;
const wsUrl = env.BOSSMAN_URL ?? "ws://server:3100/api/runner/connect";
const httpBase = wsUrl.replace(/^ws/, "http").replace(/\/api\/runner\/connect$/, "");
// A token in the environment sits in /proc/<pid>/environ, which the kernel keeps for the life of the
// process and a session's fence can't take away without also taking /proc away from its tools
// (BOS-322). The file is the only route that stays out of a session's reach, so refuse rather than
// run with a token any session can read.
const token = safeRunnerToken(env);

const dataDir = env.BOSSMAN_RUNNER_DATA ?? "/home/node/runner-data";
mkdirSync(dataDir, { recursive: true });
const log = (m: string) => console.log(`[runner] ${m}`);
// BOS-4101: the journal holds at most 5 MB of unsent events; what the server hasn't taken by then is dropped, oldest first.
const journal = new Journal(path.join(dataDir, "journal.jsonl"), undefined, undefined, (dropped, kept) =>
  log(`journal over its ${JOURNAL_MAX_BYTES / 1048576} MB limit while the server hasn't taken the events: dropped the ${dropped} oldest, ${Math.round(kept / 1024)} KB kept`));
// How the last process ended, read before anything else can fail (BOS-594).
const restart = { previousExit: previousExit(dataDir), hostBootAt: hostBootAt() };
if (restart.previousExit) log(`previous runner process: ${restart.previousExit === "stopped" ? "stopped from outside" : "ended without being stopped (crash or out of memory)"}`);

const workspacesRoot = env.BOSSMAN_WORKSPACES ?? "/home/node/workspaces";
// check-all.sh's queue, slot locks and results: one folder that every session, fenced or not, and
// the merge check share, so checks still take turns (BOS-321).
const coordDir = path.join(workspacesRoot, ".bossman-coord");
mkdirSync(coordDir, { recursive: true });
const sandbox = { ...sandboxSelfTest(), platform: platformReport(env) };
const checkSlots = applyCheckSlots(coordDir, env.BOSSMAN_CHECK_SLOTS);
if (checkSlots > 1) console.log(`[runner] full checks: ${checkSlots} at a time (BOSSMAN_CHECK_SLOTS)`);
if (checkSlots > 1) {
  // BOS-2217: each full check peaks near 5 GB (measured 3.8 to 4.7 GB); warn when the machine has less than that.
  const warning = startupMemoryWarning(checkSlots, machineMemoryMb());
  if (warning) console.warn(`[runner] ${warning}`);
}
// One pnpm store for every install an agent's checks make (BOS-568): on the workspaces volume by default,
// or at PNPM_STORE_DIR. Without it pnpm starts a fresh store in each agent's $HOME (on the root disk) and
// the old ones are left behind. Refused when it is the workspaces volume's root or outside it (BOS-633).
const storeDir = pnpmStoreDir(workspacesRoot, env.PNPM_STORE_DIR);
mkdirSync(storeDir, { recursive: true });
// The merge gate runs unfenced, so it installs from a store of its own that the fence never grants (BOS-568 review):
// a poisoned package in the shared store must not run in the gate, as the runner's own user.
const gateStore = gateStoreDir(storeDir);
assertSeparateStore(storeDir, gateStore);
mkdirSync(gateStore, { recursive: true });
// The runner's own installs use the shared store too, so the runner's ~1.3 GB isn't in a second store on the root disk.
Object.assign(env, storeEnv(storeDir));
// The 4th argument is the unfenced merge gate's store, so it gets its own (gateStore); agents can write the
// shared store, and a poisoned package there must not run in the gate as the runner's user. Server-queued check
// jobs are fenced like agents, so they use the shared store (BOS-316, BOS-568).
const workspaces = new Workspaces(workspacesRoot, process.env, coordDir, gateStore, { level: sandbox.level, pnpmStore: storeDir });
// What this host can fence agents with (DR-004, BOS-321): reported to the server below, and it
// decides whether a run asked to be fenced can be. Each agent's own home lives in the data volume.
// The runner's own git in a ticket's clone runs fenced wherever the fence works (BOS-323).
workspaces.fenceCloneGit = sandbox.level !== "unavailable";
// BOS-3871: opt-in CPU lanes for queued checks on this shared runner (off unless BOSSMAN_CHECK_CPU_LANES=on): each check
// then runs on its own CPUs, so N checks use at most N x T threads and leave the rest to agents and the server.
workspaces.cpuLanes = CpuLanes.create({ slots: Math.max(1, checkSlots), env, log, optIn: true });
// A merge check asked to run fenced gets a home of its own beside the agents', and the shared pnpm store.
if (sandbox.level !== "unavailable") workspaces.checkFence = { home: path.join(dataDir, "agents", "merge-check"), pnpmStore: storeDir, tmpRoot: path.join(dataDir, "ct") };
log(`agent fence: ${sandbox.level} (Landlock ABI ${sandbox.landlockAbi}${sandbox.errno ? `, ${sandbox.errno}` : ""}${sandbox.missing.length ? `; missing: ${sandbox.missing.join(", ")}` : ""})`);
log(cleanUpFenceLine(sandbox.level !== "unavailable"));

let connection: RunnerConnection;
// BOS-2182: free space on the workspaces volume. Below the floor new runs and checks wait; running ones are left alone.
const diskLevels = levelsFromEnv(env);
const diskGuard = new DiskGuard(workspacesRoot, diskLevels);
const checkJobs = new CheckJobs(workspaces, (m) => connection.sendDirect(m), log, undefined, diskGuard);
// The Claude pack (DR-050, BOS-972): the image ships no Anthropic code, so Claude Code and its ACP adapter
// come from a ready folder on the bossman-claude volume, mounted read-only. The launcher's installer container
// (or the compose claude-pack service) fills it before this process starts; here we only read it. Without a
// ready pack, Claude is absent: CLAUDE_CODE_EXECUTABLE is left unset, no Claude adapter bin is given, and a
// Claude run ends with a clear "not installed" message. Codex and OpenCode are unaffected.
// BOS-5077: the pack is also read again while this runner is up, so a pack the launcher installs by itself later
// is used for the next Claude run without restarting the runner (which would cut off running work).
const claudePackRoot = env.BOSSMAN_CLAUDE_PACK?.trim();
let claudePackHash: string | null = null;
let claudePackError: string | null = null;
if (!claudePackRoot) claudePackError = "BOSSMAN_CLAUDE_PACK isn't set";
else {
  try {
    // The pack folder is named by the same lockfile hash the image ships and the installer used.
    claudePackHash = lockHash(readFileSync(path.join(env.BOSSMAN_CLAUDE_PACK_SOURCE ?? PACK_SOURCE, "package-lock.json")));
  } catch {
    claudePackError = "the image has no Claude pack lockfile to name the folder by";
  }
}
const readClaudePackNow = (): PackReadiness => (claudePackRoot && claudePackHash ? readPack(claudePackRoot, claudePackHash) : { ready: false, reason: claudePackError ?? "no ready pack" });
let claudePack: PackReadiness = readClaudePackNow();
const adapterBins: Partial<Record<string, string>> = {};
if (claudePack.ready && claudePack.dir) {
  env.CLAUDE_CODE_EXECUTABLE = claudeBin(claudePack.dir);
  adapterBins.claude = adapterBin(claudePack.dir);
  log(`Claude Code: ready pack at ${claudePack.dir} (${claudePack.version ?? "version unread"})`);
} else {
  delete env.CLAUDE_CODE_EXECUTABLE;
  log(`Claude Code: absent on this runner (${"reason" in claudePack ? claudePack.reason : "no ready pack"}). Claude agents will say so; Codex and OpenCode keep working.`);
}
/** The Claude ACP adapter's version from the ready pack, for the harness report; undefined with no pack. */
function claudePackAdapterVersion(): string | undefined {
  if (!claudePack.ready || !claudePack.dir) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(path.join(claudePack.dir, "node_modules", "@agentclientprotocol", "claude-agent-acp", "package.json"), "utf8")) as { version?: string };
    return manifest.version;
  } catch {
    return undefined;
  }
}
// BOS-3379: Google's agy tool. Nothing is downloaded and no reading is taken until the owner signs in to Google from
// Settings → Funding; after that it is read every 10 minutes, and a new pinned version installs by itself (BOS-4616). A run folder left by a crash holds an old run token: cleared.
const antigravity = new Antigravity({
  root: path.join(dataDir, "antigravity"),
  fence: sandbox.level,
  // BOS-4549: made-up runs of that very agy before any real one; no Google run starts unless they pass.
  commandCheck: (bin) => agyCommandCheck(bin, { fence: sandbox.level, dir: path.join(dataDir, "antigravity", "check"), log }),
  emit: (reading) => connection.emit(reading),
  emitModels: (models) => connection.emit({ type: "runner.models", agentKind: "antigravity", models }),
  // BOS-3995: agy is installed by the first Google sign-in, after hello. Send the tool-version list again so the
  // server's label shows it without waiting for a runner restart.
  onInstalled: (version) => {
    void harnessVersions({ claudeAdapterVersion: claudePackAdapterVersion(), agyVersion: version })
      .then((v) => connection.updateHarnessVersions(v))
      .catch((err) => log(`couldn't re-send the tool versions after installing agy: ${String((err as Error)?.message ?? err).slice(0, 200)}`));
  },
  log,
});
antigravity.clearRunDirs();
// BOS-4885: the owner's ChatGPT sign-in, kept and renewed here only. It is given up before anything works outside the fence.
const chatgpt = new ChatgptSignin({
  root: path.join(dataDir, "chatgpt"),
  fence: sandbox.level,
  emit: (reading) => connection.emit(reading),
  log,
  unfencedLive: () => sessions.unfencedRunLive() || workspaces.unfencedWorkLive(),
});
workspaces.removeSavedLogin = () => chatgpt.removeForUnfenced();
const sessions: SessionManager = new SessionManager({
  antigravity,
  chatgpt,
  mcpUrl: env.BOSSMAN_MCP_URL ?? `${httpBase}/mcp`,
  mcpPreflightMs: Number(env.BOSSMAN_MCP_PREFLIGHT_MS ?? 20_000),
  emit: (event) => connection.emit(event),
  // BOS-4404: not journalled; a lost report is replaced by the next one 30 s later.
  setup: (runId, step) => connection.sendDirect({ type: "run.setup", runId, step }),
  resolveEnv: async (runId) => {
    const res = await fetch(`${httpBase}/api/runner/env?runId=${encodeURIComponent(runId)}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { env: Record<string, string> }).env;
  },
  stateFile: path.join(dataDir, "active-runs.json"),
  workspaces,
  uploadCheckBundle: (jobId, file, meta) => uploadCheckBundle(httpBase, token, jobId, file, meta),
  reply: (requestId, result) => connection.reply(requestId, result),
  checkClaude: (credentials) => checkClaude(credentials, claudePack.ready && claudePack.dir ? { adapterBin: adapterBin(claudePack.dir) } : {}),
  coordDir,
  checkJobs,
  diskGuard,
  protectHome: true,
  // BOS-4036: memGuard is constructed once `sessions` exists below and only read when runs start/end.
  memory: {
    peekPeak: (runId) => memGuard.peekPeak(runId),
    takePeak: (runId, root) => memGuard.takePeak(runId, root),
    oomKillCount: () => memGuard.readOomKillCount(),
    checkOomKill: () => memGuard.checkOomKill(),
    harnessKilled: (runId, root) => memGuard.harnessKilled(runId, root),
  },
  // The Claude adapter comes from the ready pack, not the runner's node_modules (DR-050). The map is shared and filled
  // when a pack arrives later, so the next Claude run uses it without a restart (BOS-5077).
  adapterBins,
  fence: { ...runnerFence(sandbox.level, dataDir, workspacesRoot), pnpmStore: storeDir },
  resolveCompanyEnv: async (purpose) => {
    const res = await fetch(`${httpBase}/api/runner/env?purpose=${purpose}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { env: Record<string, string> }).env;
  },
  log,
});

connection = new RunnerConnection({
  url: wsUrl,
  token,
  journal,
  runnerVersion: "0.0.0",
  imageVersion: env.BOSSMAN_IMAGE_VERSION ?? null,
  imageCommit: /^[0-9a-f]{40}$/i.test(env.BOSSMAN_IMAGE_COMMIT ?? "") ? env.BOSSMAN_IMAGE_COMMIT : undefined,
  toolchain: await readToolchain(),
  harnessVersions: await harnessVersions({ claudeAdapterVersion: claudePackAdapterVersion(), agyVersion: antigravity.version() }),
  log,
  onCommand: (command) => sessions.handle(command),
  pendingPermissions: () => sessions.pendingPermissions(),
  restart,
  runningChecks: () => checkJobs.running(),
  checkSlots: Math.max(1, checkSlots), // applyCheckSlots says 0 when unset: one check at a time
  onWelcome: () => checkJobs.resend(),
  liveRuns: () => sessions.liveRunIds(),
});

// Runs the previous process didn't finish go into the journal as interrupted before we connect (R42).
const interrupted = sessions.recoverInterrupted();
if (interrupted.length) log(`reported ${interrupted.length} interrupted run(s) for recovery`);
connection.start();
// BOS-5077: a pack installed after this runner started (the launcher's automatic retry) is picked up without a restart.
if (!claudePack.ready) {
  watchClaudePack(
    readClaudePackNow,
    (next) => {
      claudePack = next;
      env.CLAUDE_CODE_EXECUTABLE = claudeBin(next.dir);
      adapterBins.claude = adapterBin(next.dir);
      log(`Claude Code: ready pack at ${next.dir} (${next.version ?? "version unread"}); Claude agents can start now`);
      void harnessVersions({ claudeAdapterVersion: claudePackAdapterVersion(), agyVersion: antigravity.version() })
        .then((v) => connection.updateHarnessVersions(v))
        .catch((err) => log(`couldn't re-send the tool versions after Claude Code became ready: ${String((err as Error)?.message ?? err).slice(0, 200)}`));
    },
    { everyMs: 3_000 },
  );
}
antigravity.startTimer(); // does nothing until agy was installed here once
chatgpt.startTimer(); // says and does nothing until somebody signed in here once
// The network guard proves itself: a connect to our own gateway must be refused at once (DR-049 point 2).
// Reported with the sandbox report at start and every 5 minutes.
// BOS-1362: the launcher connects the runner's network only after the guard loads, so the first probe waits
// for the default route (up to 60 s) instead of reporting "absent" for a guard that comes up seconds later.
// An absent result is looked at again after 15 s, so a late guard doesn't wait for the 5-minute probe.
let guardProbing = false; // one probe (and one 15 s retry chain) at a time
const reportGuard = async () => {
  if (guardProbing) return;
  guardProbing = true;
  try {
    sandbox.guard = await probeGuardWhenReady();
    // The raw error code belongs here, in the container log, not in the reason the owner reads.
    log(`network guard: ${sandbox.guard.state} (${sandbox.guard.reason}, ${sandbox.guard.errno ? `error ${sandbox.guard.errno}, ` : ""}${sandbox.guard.ms} ms)`);
  } catch (err) {
    log(`network guard probe failed: ${(err as Error).message}`.slice(0, 300));
    sandbox.guard = { state: "absent", reason: GUARD_REASONS.couldNotRun, errno: null, ms: 0 };
  }
  guardProbing = false;
  connection.emit({ type: "runner.sandbox", report: sandbox });
  if (sandbox.guard.state !== "on") setTimeout(() => void reportGuard(), 15_000).unref();
};
void reportGuard();
setInterval(() => void reportGuard(), 5 * 60_000).unref();

// Workspace clean-up and disk use (R54): at start-up, then hourly. The report is journalled
// like any event, so it reaches the server once the connection is up.
let lastDiskReport: Awaited<ReturnType<typeof workspaces.housekeeping>> | null = null;
/** The report with the volume's free space, measured now. */
// BOS-3455: the whole size of the folders this runner keeps on the host's disk, measured every few hours in the background.
const folderSizes = folderMeter({ paths: folderPaths(env, workspacesRoot, dataDir) });
// BOS-4049: per-database OpenCode sizes, session counts, oldest session ages and consecutive prune failures.
let lastOpencodeDatabases: OpencodeDatabaseReport[] | undefined;
// BOS-4776: whether the latest clean-up pass finished with no deferred OpenCode work (so a total still over the limit is a real warning).
let lastOpencodeTotalSettled = false;
const withFreeSpace = (report: NonNullable<typeof lastDiskReport>) => {
  const space = diskGuard.read();
  const folders = folderSizes.peek();
  return {
    ...report,
    ...(space ? { freeBytes: space.freeBytes, totalBytes: space.totalBytes } : {}),
    ...(folders ? { folders } : {}),
    ...opencodeDiskReport(opencodeTotalMaxBytes, lastOpencodeTotalSettled, lastOpencodeDatabases),
    holding: diskGuard.hold() !== null,
  };
};
const housekeeping = async () => {
  try {
    const report = await workspaces.housekeeping();
    if (report.removed.length) log(`removed ${report.removed.length} orphaned workspace folder(s)`);
    lastDiskReport = report;
    connection.emit({ type: "runner.disk", ...withFreeSpace(report) });
  } catch (err) {
    log(`workspace clean-up failed: ${(err as Error).message}`);
  }
  await pruneOpencode();
  await pruneHistory();
};
// BOS-3475: Claude's transcripts in the fenced agents' homes were never cleaned up. Untouched for BOSSMAN_AGENT_HISTORY_DAYS
// (default 14, 0 = off) they go, except from an agent with a run live; see agent-history.ts for what is never touched.
const historyKeepDays = historyDaysFrom(env.BOSSMAN_AGENT_HISTORY_DAYS, log);
const pruneHistory = async () => {
  if (historyKeepDays <= 0) return;
  try {
    // Fenced runner: each removal runs in a child the fence holds to that one agent's home (security round 2).
    const remove = sandbox.level !== "unavailable" ? fencedRemover() : undefined;
    await pruneAgentHistory({ agentsRoot: path.join(dataDir, "agents"), keepDays: historyKeepDays, liveAgentIds: () => sessions.liveAgentIds(), remove, log });
  } catch (err) {
    log(`Agent history clean-up failed: ${(err as Error).message}`);
  }
  // BOS-4102: the runner's own Claude folder too, which runs with no fence share. Only the folder the image names: a runner
  // started by hand without CLAUDE_CONFIG_DIR would otherwise clean that person's own ~/.claude.
  if (!env.CLAUDE_CONFIG_DIR) return;
  try {
    await pruneSharedHistory({ configDir: env.CLAUDE_CONFIG_DIR, keepDays: historyKeepDays, liveSessionIds: () => sessions.liveSessionIds(), log });
  } catch (err) {
    log(`Shared Claude history clean-up failed: ${(err as Error).message}`);
  }
};
// While space is low the report is repeated every 5 minutes with fresh free-space figures (no clean-up pass again),
// so the server can warn the owner, and sees when space comes back.
setInterval(() => {
  if (lastDiskReport && diskGuard.state() !== "ok") connection.emit({ type: "runner.disk", ...withFreeSpace(lastDiskReport) });
}, 5 * 60_000).unref();

// OpenCode never deletes its old sessions (BOS-616, BOS-4049, BOS-3475, BOS-4776): drop ones untouched for
// BOSSMAN_OPENCODE_SESSION_DAYS (default 3, 0 = off), cap each database at
// BOSSMAN_OPENCODE_MAX_DB_GB (default 10 GB, 0 = off), and hold all databases together under
// BOSSMAN_OPENCODE_TOTAL_MAX_GB (default 35 GB, 0 = off), 50 per database per pass, then give the
// space back (one VACUUM per database while no run of that database's agent is live, small steps after that).
// Each database is backed up and checked into runner-data/opencode-prune before its first delete.
const opencodeKeepDays = keepDaysFrom(env.BOSSMAN_OPENCODE_SESSION_DAYS, log);
const opencodeMaxDbBytes = maxDbBytesFrom(env.BOSSMAN_OPENCODE_MAX_DB_GB, log);
const opencodeTotalMaxBytes = totalMaxBytesFrom(env.BOSSMAN_OPENCODE_TOTAL_MAX_GB, log);
const opencodeFailures: OpencodePruneFailureState = new Map();
const opencodeDeferrals = new Map<string, number>(); // BOS-4519: consecutive deferrals per database
let pruning = false;
let deferredOpencodeHomes = new Set<string>();
let vacuumRetryTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleOpencodeVacuumRetry = (delayMs: number) => {
  if (vacuumRetryTimer) return;
  vacuumRetryTimer = setTimeout(() => {
    vacuumRetryTimer = null;
    void pruneOpencode(true);
  }, delayMs);
  vacuumRetryTimer.unref();
};
const pruneOpencode = async (deferredRetry = false) => {
  if (pruning) return;
  if (deferredRetry && deferredOpencodeHomes.size === 0) return;
  pruning = true;
  if (vacuumRetryTimer) {
    clearTimeout(vacuumRetryTimer);
    vacuumRetryTimer = null;
  }
  try {
    const agentsRoot = path.join(dataDir, "agents");
    const dataHomes = opencodeDataHomes(env, agentsRoot);
    const onlyDataHomes = deferredRetry ? new Set(deferredOpencodeHomes) : undefined;
    if (!deferredRetry) deferredOpencodeHomes.clear();
    let changed = false;
    if (opencodeKeepDays > 0 || opencodeMaxDbBytes > 0 || opencodeTotalMaxBytes > 0) {
      const r = await pruneOpencodeSessions({
        keepDays: opencodeKeepDays,
        maxDbBytes: opencodeMaxDbBytes,
        totalMaxBytes: opencodeTotalMaxBytes,
        dataHomes,
        onlyDataHomes,
        agentsRoot,
        stateDir: path.join(dataDir, "opencode-prune"),
        activeSessionIds: () => sessions.activeSessionIds(),
        // BOS-4515: per-database idle hold so deletes and incremental_vacuum never contend with a live
        // OpenCode run on the same opencode.db (OpenCode's busy_timeout is 5 s). Yields immediately
        // when a new run for that agent arrives, without holding other OpenCode agents.
        whileDatabaseIdle: (agentId, fn, bounded) => sessions.whileOpencodeDatabaseIdle(agentId, fn, DEFAULT_VACUUM_TIMEOUT_MS + 5 * 60_000, bounded),
        deferralCounts: opencodeDeferrals,
        // The prune kills its VACUUM at 30 minutes (BOS-622); the hold lets go 5 minutes later whatever happens.
        whileOpencodeIdle: (fn) => sessions.whileOpencodeIdle(fn, DEFAULT_VACUUM_TIMEOUT_MS + 5 * 60_000),
        onVacuumCut: (cut) => connection.emit({ type: "runner.opencode_vacuum_cut", heldSeconds: Math.round(cut.heldMs / 1000), bytes: cut.bytes, agentHome: cut.agentHome }),
        failureCounts: opencodeFailures,
        scheduleVacuumRetry: scheduleOpencodeVacuumRetry,
        log,
      });
      if (deferredRetry) deferredOpencodeHomes = new Set(r.deferredDataHomes);
      else for (const d of r.deferredDataHomes) deferredOpencodeHomes.add(d);
      changed = r.deleted > 0 || r.converted > 0 || r.reclaimedBytes > 0;
      if (r.deleted || r.failed || r.reclaimedBytes > 0 || r.converted > 0)
        log(`OpenCode session prune${deferredRetry ? " (deferred retry)" : ""} (keep ${opencodeKeepDays}d, cap ${Math.round(opencodeMaxDbBytes / 1024 ** 3)} GB each / ${Math.round(opencodeTotalMaxBytes / 1024 ** 3)} GB total): ${r.deleted} deleted, ${r.failed} failed, ${Math.round(r.reclaimedBytes / 1024 ** 2)} MB given back`);
    }
    // BOS-4776: settled once no OpenCode database is deferred, so the server warns about a total still over the
    // configured limit only after a clean-up pass had its full chance (not before one ran, or while retries pend).
    const settledNow = deferredOpencodeHomes.size === 0;
    const settledChanged = settledNow !== lastOpencodeTotalSettled;
    lastOpencodeTotalSettled = settledNow;
    if (!deferredRetry || changed || settledChanged) {
      lastOpencodeDatabases = await inspectOpencodeDatabases({ dataHomes, agentsRoot, failureCounts: opencodeFailures });
      if (lastDiskReport) connection.emit({ type: "runner.disk", ...withFreeSpace(lastDiskReport) });
    }
  } catch (err) {
    log(`OpenCode session prune failed: ${(err as Error).message}`);
  } finally {
    pruning = false;
  }
};
void housekeeping();
const sweep = setInterval(() => void housekeeping(), 3_600_000);
// The pnpm stores only grow as lockfiles change (BOS-633). Pruned once at start-up and then daily: pnpm's store lock
// makes each prune safe beside a running install, and it only drops packages no install references any more. The
// prune runs asynchronously, so start-up and the daily tick never wait on it, and a slow prune can't stall
// the connection or live sessions; it never rejects.
void pruneStores(storeDir, log);
const prune = setInterval(() => void pruneStores(storeDir, log), 24 * 3_600_000);
prune.unref();

// The container healthcheck reads this file: it's touched while the server connection is live.
const marker = path.join(dataDir, "connected");
const beat = setInterval(() => {
  try {
    if (connection.isLive) writeFileSync(marker, new Date().toISOString());
    else rmSync(marker, { force: true });
  } catch (err) {
    log(`couldn't update the health marker: ${(err as Error).message}`);
  }
}, 15_000);

// BOS-3509: who uses the container's CPU (agent runs, checks, the rest), as lines in gate/cpu-samples.log, which agent
// sessions can read (the server's stored runner log has no reader, so lines sent there would never be seen).
const cpuLog = path.join(checkQueueDirs(coordDir).gate, "cpu-samples.log");
const cpuSampler = new CpuSampler({
  runGroups: () => sessions.runGroups(),
  runRoots: () => sessions.runRoots(),
  checkGroups,
  emit: (message) => appendCpuLogLine(cpuLog, message),
});
const cpuBeat = setInterval(() => cpuSampler.sample(), 30_000);
cpuBeat.unref();

// BOS-4032 & BOS-4036: one agent run may use at most this much memory before it is stopped, so a runaway agent ends inside its
// own run and never fills the runner (or, with the runner's limit, the machine). The launcher passes BOSSMAN_AGENT_MEMORY.
// The same sampler also tracks per-run peak memory and watches the container's cgroup oom_kill counter.
const runnerLimit = runnerLimitBytes();
const { bytes: agentCeiling, invalid: agentCeilingFault } = agentCeilingFrom(process.env.BOSSMAN_AGENT_MEMORY, runnerLimit);
if (agentCeilingFault) log(agentCeilingFault);
const mb = (b: number) => Math.round(b / 1024 ** 2);
const memGuard = new RunMemGuard({
  runGroups: () => sessions.runGroups(),
  runRoots: () => sessions.runRoots(),
  ceilingBytes: agentCeiling,
  onOver: (runId, used, ceiling) => {
    const message = overMessage(used, ceiling);
    log(`run ${runId} stopped for memory: ${mb(used)} MB over ${mb(ceiling)} MB`);
    connection.emit({ type: "runner.log", level: "warn", message: `Run ${runId}: ${message}` });
    sessions.stopForMemory(runId, message);
  },
  // BOS-4089: the whole runner nearly full; the run using the most (above an even share) is stopped with a reason.
  runnerLimit,
  runnerAnon: () => runnerAnonBytes(),
  onFull: (runId, used, share, runnerUsed, limit) => {
    const message = fullMessage(used, share, runnerUsed, limit);
    log(`run ${runId} stopped for memory: runner at ${mb(runnerUsed)} of ${mb(limit)} MB, run at ${mb(used)} MB over a share of ${mb(share)} MB`);
    connection.emit({ type: "runner.log", level: "warn", message: `Run ${runId}: ${message}` });
    sessions.stopForMemory(runId, message);
  },
  onOomKill: (report) => {
    log(`runner cgroup oom_kill rose by ${report.delta} (total ${report.total}), ${report.runs.length} live run(s)`);
    connection.emit({
      type: "runner.oom_kill",
      delta: report.delta,
      total: report.total,
      ...(runnerLimit !== null ? { limitBytes: runnerLimit } : {}),
      runs: report.runs,
    });
  },
});
const memBeat = setInterval(() => memGuard.sample(), 2_000);
memBeat.unref();

const stop = () => {
  markStopped(dataDir);
  clearInterval(beat);
  clearInterval(cpuBeat);
  clearInterval(memBeat);
  clearInterval(sweep);
  clearInterval(prune);
  rmSync(marker, { force: true });
  sessions.shutdown();
  connection.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
