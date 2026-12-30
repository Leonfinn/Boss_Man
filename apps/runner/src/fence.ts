// The agent fence (DR-004, BOS-321). Each agent session's adapter is started through a small
// Landlock helper, so the adapter and everything it starts (Claude Code, shell commands, file
// edits, browsers) can only write the session's own folders, and can't read other agents' files
// and secrets, signal the runner, or reach other sessions' sockets. Proven in the BOS-315 spike.
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxReport } from "@boss-man/shared";
import { addonList, installedAddons } from "./addons.js";

export const FENCE_HELPER = fileURLToPath(new URL("./fence/landlock.pl", import.meta.url));
/**
 * The Perl that runs the fence helper, by its fixed path (Jane, BOS-4449 round 1). It starts with the run's logins in its
 * environment, and the image's PATH starts with a folder the agents' own user owns, so `perl` found on PATH could be a fake.
 */
export const FENCE_PERL = "/usr/bin/perl";
/** The runner's install (/usr/local/lib/bossman/app in the image, root-owned since BOS-4449): the adapters live in its node_modules. */
export const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export type FenceLevel = SandboxReport["level"];
export type LandlockProbe = { abi: number; errno: string | null };

/** The kernel's Landlock ABI, asked through the helper (AppArmor hides /sys/kernel/security/lsm in containers). */
export function probeLandlock(): LandlockProbe {
  const r = spawnSync(FENCE_PERL, [FENCE_HELPER, "--probe"], { encoding: "utf8", timeout: 10_000 });
  try {
    const p = JSON.parse(r.stdout) as { abi?: unknown; errno?: unknown };
    return { abi: typeof p.abi === "number" && p.abi > 0 ? p.abi : 0, errno: typeof p.errno === "string" ? p.errno : null };
  } catch {
    return { abi: 0, errno: (r.error?.message ?? r.stderr?.trim()) || "the fence helper didn't run" };
  }
}

/**
 * What an ABI can fence. Below 2 every rename across folders is refused, which breaks git and
 * pnpm, so it counts as unavailable. Full needs 6: signal and abstract-socket scoping.
 */
export function levelFor(abi: number): { level: FenceLevel; missing: string[] } {
  if (abi < 2) return { level: "unavailable", missing: [] };
  const missing: string[] = [];
  if (abi < 3) missing.push("truncating files by path");
  if (abi < 5) missing.push("device ioctl");
  if (abi < 6) missing.push("signals and sockets of other sessions");
  return { level: missing.length ? "partial" : "full", missing };
}

export type FenceRules = { ro: string[]; rw: string[]; roFiles: string[]; rwFiles: string[] };

const SYSTEM_RO = ["/usr", "/bin", "/lib", "/lib64", "/sbin", "/etc", "/opt", "/proc", "/sys", "/dev"];
const DEVICES_RW = ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/ptmx"];

export type FenceSpec = {
  /** The session's working folder: the ticket's copy, a review copy, or a chat folder. */
  cwd: string;
  /** The agent's own home (harness state and caches) and this run's temp folder inside it. */
  home: string;
  tmp: string;
  /** The ticket's shared bare repo. A ticket's own clone keeps everything it writes in its own .git, so the shared repo is read-only to it. */
  repo?: { bare: string };
  /** More folders to read (skills, the adapter's install) or write (the pnpm store, the check queue). */
  readOnly?: string[];
  readWrite?: string[];
};

/**
 * The rules for one session. Nothing is granted on the workspaces root or the shared Claude
 * folder: a rule covers everything beneath it, so it would expose other tickets and agents.
 * The shared repo is readable and nothing in it is writable: its config and hooks, which the
 * runner's own git reads, stay out of reach.
 */
export function fenceProfile(spec: FenceSpec): FenceRules {
  const ro = [...SYSTEM_RO, APP_ROOT, ...(spec.readOnly ?? [])];
  const rw = [spec.cwd, spec.home, spec.tmp, "/dev/shm", "/dev/pts", ...(spec.readWrite ?? [])];
  if (spec.repo) ro.push(spec.repo.bare);
  const uniq = (list: string[]) => [...new Set(list.filter(Boolean).map((p) => path.resolve(p)))];
  return { ro: uniq(ro), rw: uniq(rw), roFiles: [], rwFiles: DEVICES_RW };
}

/**
 * Where Playwright's Linux WebKit keeps the media it is playing: a file named WebKit-Media-XXXXXX straight in /var/tmp. The
 * path is compiled into the browser, so TMPDIR, TMP and TEMP do not move it, and the fence refuses /var/tmp, so every video
 * that needs buffering to disk failed with `Could not create temp file "/var/tmp/WebKit-Media-XXXXXX"` (BOS-3846; a short
 * muted loop with preload="metadata" is the one kind that played).
 */
export const WEBKIT_MEDIA_DIR = "/var/tmp";

/**
 * The grant that lets WebKit play video inside the fence: /var/tmp, read-write, and only on a runner or check worker whose
 * image holds the webkit add-on (a runner without it never writes there, so it keeps the stricter fence). Nothing else of the
 * fence's state lives in /var/tmp: the check queue and results sit in the coord folder (checkQueueEnv), and every fenced
 * session and job is given those paths, so granting this folder opens no stored check result or pair proof.
 * It does make this one folder shared by all sessions on the runner, so nothing but WebKit's own temp files belongs in it.
 * `list` and `dir` are for the tests.
 */
export function webkitMediaGrant(list: string = addonList(), dir: string = WEBKIT_MEDIA_DIR): string[] {
  return installedAddons(list).some((a) => a.id === "webkit") && existsSync(dir) ? [dir] : [];
}

/** The command that runs bin inside the fence. */
export function fencedCommand(rules: FenceRules, bin: string, args: string[]): { bin: string; args: string[] } {
  const flags = [
    ...rules.ro.flatMap((p) => ["--ro", p]),
    ...rules.rw.flatMap((p) => ["--rw", p]),
    ...rules.roFiles.flatMap((p) => ["--rofile", p]),
    ...rules.rwFiles.flatMap((p) => ["--rwfile", p]),
  ];
  return { bin: FENCE_PERL, args: [FENCE_HELPER, ...flags, "--", bin, ...args] };
}

/**
 * The shared repo's grant for a session working in one of its clones: read-only, all of it. A clone
 * keeps everything it writes in its own .git, so nothing of the shared repo (objects, refs, logs,
 * config, hooks) is writable from a session (BOS-344: the worktree grant that opened objects, refs
 * and logs, and a worktree's admin folder, is gone).
 */
export function repoGrant(bare: string): { bare: string } {
  return { bare };
}

/**
 * Where scripts/check-all.sh keeps its state, shared by fenced sessions, unfenced ones and the
 * merge check so checks still take turns (its defaults in /tmp and /var/tmp are outside every
 * fence). queue/ holds the slot locks and queue entries, which a session must write to take part.
 * gate/ holds the stored results and the side-by-side pair proof, which sessions may only read:
 * a forged proof would run two checks at once before a pair was measured (BOS-321 review).
 */
export const checkQueueDirs = (dir: string) => ({ queue: path.join(dir, "queue"), gate: path.join(dir, "gate") });

/**
 * slot: the runner's own copy of scripts/check-slot.sh (BOSSMAN_CHECK_SLOT, set by the runner image), passed on only when
 * the file is there. With it every waiter, whatever branch it checks, follows one copy of the queue rules (BOS-614).
 */
export const checkQueueEnv = (dir: string, slot?: string) => {
  const { queue, gate } = checkQueueDirs(dir);
  return {
    CHECK_ALL_LOCK: path.join(queue, "check-all"),
    BOSSMAN_CHECK_STORE: path.join(gate, "check-results"),
    CHECK_ALL_PAIR_PROOF: path.join(gate, "check-pair-passed"),
    ...(slot && path.isAbsolute(slot) && existsSync(slot) ? { BOSSMAN_CHECK_SLOT: slot } : {}),
  };
};

/** Makes the check folders and returns the session's grant: the queue read-write, the gate read-only. */
export function checkQueueGrant(dir: string): { readWrite: string; readOnly: string } {
  const { queue, gate } = checkQueueDirs(dir);
  mkdirSync(queue, { recursive: true });
  mkdirSync(path.join(gate, "check-results"), { recursive: true });
  return { readWrite: queue, readOnly: gate };
}

/** Claude Code's folder name for a project: its path with everything but letters and digits as "-". */
export const claudeProjectSlug = (p: string) => path.resolve(p).replace(/[^a-zA-Z0-9]/g, "-");

/** Adds a git setting through the environment, after any already there (e.g. the auth header). */
export function addGitConfig(env: NodeJS.ProcessEnv, key: string, value: string) {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  env[`GIT_CONFIG_KEY_${n}`] = key;
  env[`GIT_CONFIG_VALUE_${n}`] = value;
  env.GIT_CONFIG_COUNT = String(n + 1);
}

/**
 * The runner's fence setting for its SessionManager: its self-tested level, each agent's home in
 * the runner's data volume, and the pnpm store under the workspaces volume's root.
 * The store is always a folder under the volume, never the volume's root itself or `/`: the fence
 * grants everything beneath a rule, so the root would hand agents the whole volume (other agents'
 * copies, the merge gate's results), and the gate's own store (`<store>-gate`) would land on the
 * runner's root disk (BOS-633).
 */
/**
 * A short folder name for a run's or check job's temp folder (BOS-1087). A Unix socket path may be at most 107 bytes
 * and headless Chromium adds ~45 to TMPDIR, so TMPDIR must stay short: 8 hex characters of the UUID, not all 36.
 * `taken` holds names live runs already use; on a clash the next 8 characters are tried (never one run's folder for two).
 */
export function shortTmpName(uuid: string, taken: ReadonlySet<string> = new Set()): string {
  const hex = uuid.replace(/-/g, "").toLowerCase();
  for (let i = 0; i + 8 <= hex.length; i += 8) {
    const name = hex.slice(i, i + 8);
    if (!taken.has(name)) return name;
  }
  return hex; // all four slices taken: a UUID's full 32 characters can't clash
}

/** Room a TMPDIR must leave for a socket path under it (Chromium's SingletonSocket needs about 45, tests allow 50). */
export const SOCKET_SUFFIX_ROOM = 50;
export const SUN_PATH_MAX = 107;

export function runnerFence(level: FenceLevel, dataDir: string, workspacesRoot: string) {
  return { level, agentsRoot: path.join(dataDir, "agents"), runTmpRoot: path.join(dataDir, "run-tmp"), pnpmStore: path.join(workspacesRoot, ".pnpm-store") };
}

/**
 * The shared pnpm store the runner will actually use (BOS-568), where PNPM_STORE_DIR may move it (e.g. to a
 * folder on a bigger volume). Empty means `<workspacesRoot>/.pnpm-store`. The value must be a folder strictly
 * under the workspaces volume: `/`, the volume's root and anything above it are refused, since the fence would
 * grant the whole volume and the gate store beside the store would leave the volume's own disk (BOS-633).
 */
export function pnpmStoreDir(workspacesRoot: string, raw: string | undefined): string {
  const p = (raw ?? "").trim();
  if (!p) return path.join(workspacesRoot, ".pnpm-store");
  if (!p.startsWith("/") || p.includes("\0") || p.split("/").includes("..")) throw new Error(`PNPM_STORE_DIR should be an absolute path inside the runner, like ${path.join(workspacesRoot, ".pnpm-store")}, not ${raw}`);
  const resolved = path.posix.normalize(p).replace(/\/+$/, "") || "/";
  const root = path.resolve(workspacesRoot);
  if (resolved === "/" || resolved === root || !resolved.startsWith(root + "/")) {
    throw new Error(`PNPM_STORE_DIR must be a folder under ${root} (the runner's only writable volume), not ${raw}: the volume's root would grant agents the whole volume and put the gate's store on the root disk`);
  }
  return resolved;
}

/**
 * What this runner can fence, reported at start-up. The probe proves the helper end to end:
 * a fenced write inside its folder must work and one outside must be refused.
 */
export function sandboxSelfTest(): SandboxReport {
  const { abi, errno } = probeLandlock();
  const { level, missing } = levelFor(abi);
  const userns = spawnSync("unshare", ["-Ur", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  let probe: boolean | null = null;
  if (level !== "unavailable") {
    const root = mkdtempSync(path.join(tmpdir(), "bm-fence-probe-"));
    try {
      const inside = path.join(root, "in");
      const outside = path.join(root, "out");
      mkdirSync(inside);
      mkdirSync(outside);
      const rules = fenceProfile({ cwd: inside, home: inside, tmp: inside });
      const cmd = fencedCommand(rules, "/bin/sh", ["-c", 'echo ok > "$1/x"; echo no > "$2/x"', "sh", inside, outside]);
      spawnSync(cmd.bin, cmd.args, { stdio: "ignore", timeout: 10_000 });
      probe = existsSync(path.join(inside, "x")) && !existsSync(path.join(outside, "x"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { landlockAbi: abi, errno, level: probe === false ? "unavailable" : level, missing, userns, probe };
}

/**
 * Prunes one pnpm store of packages no install references any more (BOS-633). Both stores only ever grow as
 * lockfiles change, on the volume every agent's work lives on, so the runner does this daily. pnpm's store
 * lock makes it safe beside a running install, and it never removes a package something still links to.
 * Runs asynchronously (a large store can take minutes) so the runner's event loop, connection and live sessions
 * keep going; the child is killed on the timeout. Never rejects: a missing store, a wrong pnpm or a busy lock is
 * logged and skipped, and there is always the next run.
 */
export async function pruneStore(
  storeDir: string,
  log: (m: string) => void = () => {},
  bin = "pnpm",
): Promise<{ pruned: boolean; why?: string }> {
  if (!existsSync(storeDir)) return { pruned: false, why: "no store yet" };
  try {
    const { stdout, stderr } = await promisify(execFile)(bin, ["store", "prune", "--store-dir", storeDir], {
      encoding: "utf8",
      timeout: 10 * 60_000,
      killSignal: "SIGKILL",
    });
    log(`pnpm store prune of ${storeDir}: ${(stdout || "").trim().split("\n").pop() ?? "done"}`);
    return { pruned: true };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message: string; killed?: boolean };
    const why = e.killed
      ? "timed out"
      : (e.stderr || e.stdout || "").trim().split("\n").slice(-3).join(" ") || e.message;
    log(`pnpm store prune of ${storeDir} failed: ${why}`);
    return { pruned: false, why };
  }
}

/**
 * Prunes the shared store and the gate's store beside it, one after the other, one failing without stopping the
 * other. The gate store is exactly `${shared}-gate`: validation keeps that path on the same volume as the shared
 * store (pnpmStoreDir), so a prune can never reach the root disk. Nothing in this repo creates the gate store yet
 * (the merge gate's installs use the ambient PNPM_STORE_DIR like every other run), so pruning it is a no-op until
 * that exists; pruneStore skips the folder when it is absent, and there is no fence grant for it (sessions only
 * get the shared store, and the gate is fenced separately).
 */
export async function pruneStores(shared: string, log: (m: string) => void = () => {}, bin = "pnpm") {
  const sharedResult = await pruneStore(shared, log, bin);
  const gateResult = await pruneStore(`${shared}-gate`, log, bin);
  return { shared: sharedResult, gate: gateResult };
}

/**
 * Applies the operator's BOSSMAN_CHECK_SLOTS (how many full checks may run at once on this host) by writing
 * or removing the proof file in gate/, which sessions can only read. Unset, empty, "1" or anything that is not
 * a whole number from 2 to 16 means one at a time (the safe default). A hand-made proof file (a pair-measurement
 * note) is left alone when the setting is unset, but a number written earlier by this function is removed.
 * Returns the slots set, or 0 when the setting was unset.
 */
export function applyCheckSlots(dir: string, raw: string | undefined): number {
  const { gate } = checkQueueDirs(dir);
  const proof = path.join(gate, "check-pair-passed");
  const text = (raw ?? "").trim();
  if (text === "") {
    if (existsSync(proof) && /^\d+\s*$/.test(readFileSync(proof, "utf8"))) rmSync(proof, { force: true });
    return 0;
  }
  const n = /^\d{1,2}$/.test(text) ? Number(text) : 1;
  const slots = n >= 2 && n <= 16 ? n : 1;
  mkdirSync(gate, { recursive: true });
  if (slots > 1) writeFileSync(proof, `${slots}\n`);
  else rmSync(proof, { force: true });
  return slots;
}
