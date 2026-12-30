// The Claude pack (DR-050, BOS-972). The runner image holds no Anthropic code: Claude Code and
// its ACP adapter are installed on a runner's first start from apps/runner/claude-pack into a
// content-addressed folder on a named volume, by a one-shot installer container. This module is
// the one copy of the rules both the runner and the installer follow. Pure and injectable, so a
// test drives every path (a missing pack, a tampered lock, a failed canary) without a real npm.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Where the named volume is mounted in the runner and the installer container. */
export const PACK_ROOT = "/opt/bossman-claude";
/** Where the image copies the pinned package.json and its lockfile (root-owned, read-only). */
export const PACK_SOURCE = "/opt/bossman-claude-pack";
/** The exact version this pack pins; an install whose `claude --version` disagrees is refused. */
export const PINNED_CLAUDE_CODE = "2.1.316";

export type PackReadiness = { ready: boolean; dir?: string; version?: string; reason?: string };
/** What the installer records once a folder has passed its checks. */
export type ReadyInfo = { version: string; hash: string; at: string };
/** Runs a command and returns its stdout; the installer injects the real one, a test a stub. */
export type Exec = (cmd: string, args: string[]) => Promise<string>;

/**
 * The folder name for a lockfile: the sha256 of its bytes, first 24 hex characters. Content-addressed,
 * so a bumped pin installs beside the old folder and a runner keeps working on the old one until the
 * new is ready. npm ci itself refuses any package whose bytes don't match the lock's integrity hash.
 */
export function lockHash(lockText: string | Buffer): string {
  return createHash("sha256").update(lockText).digest("hex").slice(0, 24);
}

/** The content-addressed folder for one pack under `root`. */
export function packDirFor(root: string, hash: string): string {
  if (!/^[0-9a-f]{24}$/.test(hash)) throw new Error(`bad pack hash: ${hash}`);
  return path.join(root, hash);
}

/** The versioned files a pack holds, as the installer lays them out: node_modules filled by npm ci. */
export const packPaths = (dir: string) => ({
  nodeModules: path.join(dir, "node_modules"),
  claudeBin: path.join(dir, "node_modules", ".bin", "claude"),
  adapterBin: path.join(dir, "node_modules", ".bin", "claude-agent-acp"),
  ready: path.join(dir, "READY"),
  /** BOS-4449: written only after the canary passed with the claude program execute-only (see installPack). */
  executeOnlyCanary: path.join(dir, "EXECUTE_ONLY_CANARY"),
  packageJson: path.join(dir, "package.json"),
  lockfile: path.join(dir, "package-lock.json"),
});

/** The Claude Code executable and the ACP adapter executable inside a ready pack. */
export const claudeBin = (dir: string) => packPaths(dir).claudeBin;
export const adapterBin = (dir: string) => packPaths(dir).adapterBin;

/** Reads and parses the READY marker; null when there is none or it isn't ours. */
function readReady(marker: string): ReadyInfo | null {
  try {
    const j = JSON.parse(readFileSync(marker, "utf8")) as Partial<ReadyInfo>;
    return typeof j.version === "string" && typeof j.hash === "string" && typeof j.at === "string" ? { version: j.version, hash: j.hash, at: j.at } : null;
  } catch {
    return null;
  }
}

/**
 * Whether the pack under `root` for `hash` is ready for a runner to use. Ready only when the folder's
 * READY marker exists (written by the installer only after `claude --version` and the canary passed)
 * AND its marker names this folder's hash AND both binaries are there. Anything else is "not ready":
 * a runner never starts on a half-installed pack, and never crashes because there isn't one.
 */
export function readPack(root: string, hash: string): PackReadiness {
  let dir: string;
  try {
    dir = packDirFor(root, hash);
  } catch (err) {
    return { ready: false, reason: String((err as Error)?.message ?? err) };
  }
  const p = packPaths(dir);
  const info = existsSync(p.ready) ? readReady(p.ready) : null;
  if (!info) return { ready: false, reason: "no READY marker: the pack hasn't been installed here yet" };
  if (info.hash !== hash) return { ready: false, reason: "READY marker is for a different pack" };
  if (!existsSync(p.claudeBin)) return { ready: false, reason: "the pack has a READY marker but no claude binary" };
  if (!existsSync(p.adapterBin)) return { ready: false, reason: "the pack has a READY marker but no Claude ACP adapter" };
  return { ready: true, dir, version: info.version };
}

/**
 * Marks a folder ready. Only the installer calls this, and only after `claude --version` matched the
 * pin and the canary passed. Written to a temporary file and renamed, so a runner never reads half a
 * marker and a crash mid-write leaves the folder not-ready, never wrongly ready.
 */
export function markReady(dir: string, info: { version: string; hash: string; at?: string }): ReadyInfo {
  mkdirSync(dir, { recursive: true });
  const body: ReadyInfo = { version: info.version, hash: info.hash, at: info.at ?? new Date().toISOString() };
  const marker = packPaths(dir).ready;
  const tmp = `${marker}.tmp`;
  writeFileSync(tmp, JSON.stringify(body));
  renameSync(tmp, marker);
  return body;
}

/**
 * BOS-4449: records that the canary passed with the pack's claude program execute-only. The mode alone can't say so: the
 * installer sets it before the canary, so after a failed canary (or a crash between the two) the file is already 0111 and a
 * retry would take the pack as done (Rod, Dougal and Freddy, round 1). Written like READY (a temporary file, then a rename).
 */
export function markExecuteOnlyCanary(dir: string, at?: string): void {
  const marker = packPaths(dir).executeOnlyCanary;
  const tmp = `${marker}.tmp`;
  writeFileSync(tmp, JSON.stringify({ at: at ?? new Date().toISOString() }));
  renameSync(tmp, marker);
}

/** Whether the canary has passed on this pack with its claude program execute-only (BOS-4449). */
export function executeOnlyCanaryPassed(dir: string): boolean {
  return existsSync(packPaths(dir).executeOnlyCanary);
}

/** Removes a folder that failed to install, so the next try starts clean. Never touches a READY one. */
export function discardDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

/** How old a folder without a READY marker must be before the installer removes it (a crashed install). */
export const STALE_PACK_MS = 60 * 60_000;

/** An installer builds in `<hash>.tmp-<pid>-<random>` and renames it to `<hash>` once READY is written. */
const TMP_SUFFIX = ".tmp-";

/**
 * Cleans up half-made pack folders beside a fresh install (a crash or an older installer left them), so the
 * volume doesn't grow without bound. Only folders whose names are a pack hash, that are NOT the folder just
 * installed, have no READY marker, and are older than `staleMs` are removed: a younger one may be another
 * installer's work in progress (BOS-972), so it is left alone. Never throws: a folder that can't be listed
 * (removed meanwhile, a stray file, permissions) is skipped, so a good install is never turned into a failure.
 * Returns the folders it removed.
 */
export function cleanStalePacks(root: string, keepDir: string, opts: { now?: number; staleMs?: number; log?: (msg: string) => void } = {}): string[] {
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? STALE_PACK_MS;
  const log = opts.log ?? (() => {});
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!new RegExp(`^[0-9a-f]{24}(${TMP_SUFFIX.replace(".", "\\.")}.+)?$`).test(name)) continue;
    const old = path.join(root, name);
    if (path.resolve(old) === path.resolve(keepDir)) continue;
    try {
      const st = statSync(old);
      if (!st.isDirectory()) continue;
      if (existsSync(path.join(old, "READY"))) continue;
      if (now - st.mtimeMs < staleMs) continue; // possibly another installer still building it
      discardDir(old);
      removed.push(old);
    } catch (err) {
      log(`couldn't check the pack folder ${old} for cleanup: ${String((err as Error)?.message ?? err)}`);
    }
  }
  return removed;
}

/**
 * The lockfile hash the image shipped in `source`, or a clear error when it is missing. The installer
 * reads this first; if the file is there the image is the one the launcher expects.
 */
export function sourceLockHash(source: string = PACK_SOURCE): string {
  const lock = path.join(source, "package-lock.json");
  let text: Buffer;
  try {
    text = readFileSync(lock);
  } catch {
    throw new Error(`the Claude pack source has no lockfile at ${lock}`);
  }
  return lockHash(text);
}

/** Parses "2.1.316 (Claude Code)" from `claude --version`, or null. */
export function parseClaudeVersion(output: string): string | null {
  return /\d+\.\d+\.\d+(?:[-+][\w.]+)?/.exec(output)?.[0] ?? null;
}

/**
 * BOS-4449 (DR-098): Claude Code's program file is execute-only. The kernel marks a process "not dumpable" when the file it
 * was started from can't be read by its user, and then no other process of that user (an agent's command) can open its
 * /proc/<pid>/environ or memory: the model login the program holds stays out of reach. The runner mounts the pack read-only,
 * so only the installer (the one container that mounts it read-write) can set this mode.
 */
export const EXECUTE_ONLY = 0o111;

/**
 * The real file `claude` runs (node_modules/.bin/claude is a link to @anthropic-ai/claude-code/bin/claude.exe), resolved and
 * kept inside the pack folder: a link that leads anywhere else is refused, so the installer never changes a file outside it.
 */
export function claudeProgramFile(dir: string): string {
  const root = realpathSync(dir);
  const file = realpathSync(claudeBin(dir));
  if (path.relative(root, file).startsWith("..") || path.isAbsolute(path.relative(root, file))) throw new Error(`the pack's claude link leads outside the pack (${file})`);
  if (!statSync(file).isFile()) throw new Error(`the pack's claude program isn't a file (${file})`);
  return file;
}

/** Whether the pack's Claude Code program file is execute-only (mode 0111, nothing more). */
export function isExecuteOnly(dir: string): boolean {
  return (statSync(claudeProgramFile(dir)).mode & 0o7777) === EXECUTE_ONLY;
}

/**
 * Sets the pack's Claude Code program file to execute-only, in place (BOS-4449). The file's bytes, the lockfile and so the
 * folder's hash and READY marker are unchanged. Returns true when the mode was changed, false when it already was 0111.
 */
export function makeExecuteOnly(dir: string): boolean {
  const file = claudeProgramFile(dir);
  if ((statSync(file).mode & 0o7777) === EXECUTE_ONLY) return false;
  chmodSync(file, EXECUTE_ONLY);
  if ((statSync(file).mode & 0o7777) !== EXECUTE_ONLY) throw new Error(`the pack's claude program is still not execute-only after chmod (${file})`);
  return true;
}

/** The steps the installer runs, in order; a test drives each one through this type. */
export type InstallSteps = {
  /** Copies the pinned package.json and lockfile into the folder. */
  copySource: (dir: string) => void;
  /** Runs `npm ci` inside the folder (integrity hashes checked against the lockfile). */
  npmCi: (dir: string) => Promise<void>;
  /** Runs `claude --version` and returns its output. */
  claudeVersion: (dir: string) => Promise<string>;
  /** Runs the canary against the pack; true only when a real session worked. */
  canary: (dir: string) => Promise<boolean>;
  /** BOS-4449: sets Claude Code's program file to execute-only; true when it changed the mode. Defaults to makeExecuteOnly. */
  executeOnly?: (dir: string) => boolean;
};

/**
 * Installs the pack into `root` for `hash` unless a ready folder is already there (idempotent, so a
 * re-run is cheap and an update installs beside the old folder). The order is fixed by DR-050: copy,
 * npm ci, `claude --version` (must match the pin), the canary, and only then the READY marker. Any
 * failure discards the half-made folder and throws, so a runner never starts on a pack that isn't ready.
 */
export async function installPack(opts: {
  root: string;
  hash: string;
  version: string;
  steps: InstallSteps;
  log?: (msg: string) => void;
  now?: () => string;
}): Promise<{ installed: boolean; dir: string; version: string; modeApplied?: boolean }> {
  const { root, hash, version, steps, log = () => {} } = opts;
  const executeOnly = steps.executeOnly ?? makeExecuteOnly;
  const dir = packDirFor(root, hash);
  if (readPack(root, hash).ready) {
    // BOS-4449: a pack made before this change (same lockfile, so the same hash) has a readable claude program. It is made
    // execute-only in place and the canary runs again against it; the hash and the READY marker stay as they are, so the
    // updater's pack check still matches and an older runner (a rollback) starts the same folder. A canary that fails now
    // throws, so the installer exits non-zero and the launcher reports the pack fault. Only a canary that passed with the
    // program execute-only ends this for good (EXECUTE_ONLY_CANARY): until then every run of the installer runs it again.
    const modeApplied = executeOnly(dir);
    if (!modeApplied && executeOnlyCanaryPassed(dir)) {
      log(`the Claude pack ${hash} is already ready (its claude program is execute-only)`);
      return { installed: false, dir, version, modeApplied: false };
    }
    log(
      modeApplied
        ? `the Claude pack ${hash} was ready with a readable claude program: made it execute-only, running the canary again`
        : `the Claude pack ${hash} has an execute-only claude program but no canary has passed on it yet: running the canary again`,
    );
    if (!(await steps.canary(dir))) throw new Error("the Claude pack's canary failed with its claude program execute-only");
    markExecuteOnlyCanary(dir, opts.now?.());
    log(`the Claude pack ${hash} is ready (Claude Code ${version}, claude program execute-only)`);
    return { installed: false, dir, version, modeApplied };
  }
  mkdirSync(root, { recursive: true });
  // Build in a private folder beside the final one and rename it into place only when READY is written
  // (BOS-1282). Two installers for the same hash (two runners, a launcher retry) each work in their own
  // folder, so neither can wipe the other's half-done npm ci. The final folder never exists without READY.
  const work = `${dir}${TMP_SUFFIX}${process.pid}-${randomBytes(4).toString("hex")}`;
  mkdirSync(work, { recursive: true });
  try {
    log(`installing the Claude pack ${hash} into ${work}`);
    steps.copySource(work);
    await steps.npmCi(work);
    const got = parseClaudeVersion(await steps.claudeVersion(work));
    if (got !== version) throw new Error(`the pack installed Claude Code ${got ?? "an unknown version"}, but ${version} is pinned`);
    // BOS-4449: execute-only before the canary, so the canary starts the program the way every run will: a pin that can't
    // start from an unreadable file fails here, at install, not on a run.
    executeOnly(work);
    if (!(await steps.canary(work))) throw new Error("the Claude pack's canary failed");
    markExecuteOnlyCanary(work, opts.now?.());
    markReady(work, { version, hash, ...(opts.now ? { at: opts.now() } : {}) });
    if (readPack(root, hash).ready) {
      // Another installer finished first: keep its folder, drop ours.
      discardDir(work);
      log(`the Claude pack ${hash} was installed by someone else meanwhile`);
      return { installed: false, dir, version };
    }
    // A folder without READY here is a leftover of an older installer or a crash: clear it for the rename.
    discardDir(dir);
    try {
      renameSync(work, dir);
    } catch (err) {
      // Lost a rename race against another installer; fine if theirs is ready.
      if (!readPack(root, hash).ready) throw err;
      discardDir(work);
      return { installed: false, dir, version };
    }
    log(`the Claude pack ${hash} is ready (Claude Code ${version})`);
    return { installed: true, dir, version };
  } catch (err) {
    discardDir(work);
    throw err;
  }
}

/**
 * BOS-5077: why an install failed, in the same short kinds the launcher names to the owner. The installer prints
 * one `PACK_FAULT {kind, detail}` line before it exits, so the launcher can say "no internet", "out of memory" or
 * "the install check failed" instead of a bare "stopped with an error". `detail` stays in the log.
 */
export type PackInstallFailureKind = "network" | "memory" | "timeout" | "canary" | "version" | "error";

export class PackInstallError extends Error {
  constructor(
    readonly kind: PackInstallFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "PackInstallError";
  }
}

export function packFaultLine(kind: PackInstallFailureKind, detail: string): string {
  return `PACK_FAULT ${JSON.stringify({ kind, detail: detail.replace(/\s+/g, " ").trim().slice(0, 600) })}`;
}

/** Classifies a step's error from its code, signal and words; `stage` says which step it came from. */
export function classifyInstallError(err: unknown, stage?: "copy" | "npm" | "version" | "canary" | "executeOnly"): PackInstallFailureKind {
  if (err instanceof PackInstallError) return err.kind;
  if (stage === "canary") return "canary";
  if (stage === "version") return "version";
  const e = err as { code?: unknown; signal?: unknown; killed?: unknown; message?: unknown; stderr?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  const signal = typeof e?.signal === "string" ? e.signal : "";
  const text = `${typeof e?.message === "string" ? e.message : ""} ${typeof e?.stderr === "string" ? e.stderr : ""}`;
  if (code === "ENOMEM" || signal === "SIGKILL" || /ENOMEM|out of memory|JavaScript heap out of memory/i.test(text)) return "memory";
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTCACHED", "ESOCKETTIMEDOUT"].includes(code) || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTCACHED|getaddrinfo|fetch failed|socket hang up|network error/i.test(text)) return "network";
  if (e?.killed === true || signal === "SIGTERM") return "timeout";
  if (/is pinned|didn't match the expected version/i.test(text)) return "version";
  return "error";
}

/**
 * BOS-5077: with no internet, npm 10 can die saying only "Exit handler never called!" and leave the network code in its
 * debug log, so that log is read for it. Any other npm failure names its own cause and is classified from that.
 */
export function npmCiError(err: unknown, logsDir: string, detail: string): PackInstallError {
  const kind = classifyInstallError(err, "npm");
  if (kind !== "error" || !/Exit handler never called/.test(detail)) return new PackInstallError(kind, detail);
  try {
    for (const name of readdirSync(logsDir)) {
      const code = /failed with (ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/.exec(readFileSync(path.join(logsDir, name), "utf8"))?.[1];
      if (code) return new PackInstallError("network", `npm's log: ${code}. ${detail}`);
    }
  } catch {
    /* no log to read: the cause stays unknown */
  }
  return new PackInstallError(kind, detail);
}

/**
 * BOS-5077: watches a pack that wasn't ready at runner start; calls `onReady` once when it becomes ready, then stops.
 * The launcher's background retry installs a failed pack into the shared volume without restarting the runner, and
 * this lets the running runner pick it up for the next Claude run. Returns a stop function (tests drive the timer).
 */
export function watchClaudePack(
  read: () => PackReadiness,
  onReady: (pack: PackReadiness & { dir: string }) => void,
  opts: { everyMs?: number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void } = {},
): () => void {
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearTimer = opts.clearTimer ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  let done = false;
  const handle = setTimer(() => {
    if (done) return;
    const p = read();
    if (!p.ready || !p.dir) return;
    done = true;
    clearTimer(handle);
    onReady(p as PackReadiness & { dir: string });
  }, opts.everyMs ?? 3_000);
  (handle as { unref?: () => void })?.unref?.();
  return () => {
    done = true;
    clearTimer(handle);
  };
}

/**
 * The environment the pack needs so a real tool run can find it. `CLAUDE_CODE_EXECUTABLE` points the
 * adapter at the pack's Claude Code; without a ready pack it is left unset and Claude is absent.
 */
export function packEnv(pack: PackReadiness): NodeJS.ProcessEnv {
  return pack.ready && pack.dir ? { CLAUDE_CODE_EXECUTABLE: claudeBin(pack.dir), BOSSMAN_CLAUDE_PACK: pack.dir } : {};
}
