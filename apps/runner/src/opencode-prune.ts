// OpenCode keeps every session it has ever run (messages, parts and its event log) in one SQLite
// file and never deletes any, so on a busy runner it grows by about a gigabyte a day (BOS-616).
// This removes sessions nobody has touched for a while, a few at a time, through OpenCode's own
// `opencode session delete` so the rows it owns (events included) go the way OpenCode expects and a
// schema change in a new OpenCode can't leave half a session behind. The delete waits for the
// database lock like any other OpenCode writer, so it is safe while runs are live.
//
// Giving the space back: SQLite only shrinks a file with VACUUM. Once per database, at a moment
// when no OpenCode run is live (new ones are held meanwhile, because OpenCode gives up on a lock
// after 5 s), the database is switched to incremental auto-vacuum with one full VACUUM. After that
// every pass returns the freed pages in small `incremental_vacuum` steps, each a short write that
// live runs wait out. All SQLite work runs in a child process so a long VACUUM can't stall the
// runner's connection to the server.
//
// The hold has a cap (BOS-622, 30 minutes by default): past it the child is killed, the hold is
// released, the log says so and the server gets one CEO alert. A worker thread could not be stopped
// there (terminate waits for SQLite's native call to return); a killed process can. SQLite undoes
// the half-done VACUUM the next time the file is opened (its WAL frames were never committed), so
// the database is as it was. That database's VACUUM is not tried again for a day.
//
// Backup first: before the first delete in each database, the runner copies it (VACUUM INTO) into
// its own folder, checks the copy (integrity_check, session count) and writes a marker. If that
// fails, nothing in that database is deleted. The copy is removed after BACKUP_KEEP_DAYS.
//
// Agent homes are the agent's (BOS-321 treats agents as untrusted), so OpenCode is never started
// inside one: it runs from a runner-owned empty folder (OpenCode loads project plugins from the
// folders above its cwd) with only the base environment, and links in an agent home are refused.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OPENCODE_DB_MAX_BYTES, type OpencodeDatabaseReport } from "@boss-man/shared";
import { prepareOpencodeConfigHome } from "./opencode-config-home.js";
import { BASE_ENV_KEYS } from "./session-manager.js";

/** Tracks consecutive prune failures per database (keyed by backupKey(dataHome)) across hourly passes (BOS-4049). */
export type OpencodePruneFailureState = Map<string, { count: number; reason: string }>;

export interface OpencodePruneOptions {
  /** Sessions not updated for this many days go; 0 or less turns the prune off. */
  keepDays: number;
  /** Per-database size cap in bytes (default 10 GB, 0 = off): oldest non-active sessions go when a DB stays over this (BOS-4049). */
  maxDbBytes?: number;
  /** At most this many sessions per database per pass, so one pass stays short. */
  batch?: number;
  /** XDG data folders that may hold an `opencode/opencode.db`. */
  dataHomes: string[];
  /** Session ids a live run is using right now: never deleted, whatever their age. */
  activeSessionIds?: () => Iterable<string>;
  /** The environment OpenCode's base keys (PATH, HOME, ...) come from; nothing else of it is passed. XDG_DATA_HOME is set per database. */
  env?: NodeJS.ProcessEnv;
  /**
   * Runner-owned folder for the checked backups, their markers and the empty folder OpenCode runs
   * in. Must not be inside an agent home. Without it nothing is deleted (there is nowhere to back up to).
   */
  stateDir?: string;
  /** Fenced agents' homes live here: every folder from it down to opencode.db must be real (no links). */
  agentsRoot?: string | null;
  /** Days a backup copy is kept after it was made (default 7); its marker stays, so it is made once. */
  backupKeepDays?: number;
  bin?: string;
  now?: number;
  log?: (m: string) => void;
  /**
   * Runs fn with no OpenCode run live and new ones held until it settles; resolves null without
   * running it when a run is live. Without it the one-off VACUUM is never attempted.
   */
  whileOpencodeIdle?: <T>(fn: () => Promise<T>, scope?: { agentId?: string }) => Promise<T | null>;
  /** Free bytes on the disk holding a folder (for tests); the VACUUM needs about twice the file. */
  freeBytes?: (dir: string) => number;
  /** Pages per incremental_vacuum step (default 2000, 8 MB at 4 KB pages) and steps per pass (default 512, up to 4 GB). */
  stepPages?: number;
  maxSteps?: number;
  /** The longest the one-off VACUUM may hold OpenCode runs (default 30 minutes) before it is killed. */
  vacuumTimeoutMs?: number;
  /** Told once each time a VACUUM is killed at the cap (main.ts turns it into a CEO alert). */
  onVacuumCut?: (cut: VacuumCut) => void;
  /** Mutable map carried across passes to count consecutive failures per database (BOS-4049). */
  failureCounts?: OpencodePruneFailureState;
  /** Max size-cap delete batches per database per pass (default 10, i.e. up to 500 sessions). */
  maxCapBatches?: number;
  /** Wall-clock budget for size-cap delete batches per database per pass (default 5 minutes). */
  maxCapMs?: number;
  /** Delay before retrying a VACUUM deferred by a live OpenCode run (default 5 minutes, BOS-4049). */
  vacuumRetryDelayMs?: number;
  /** Called once at the end of a pass when at least one database's VACUUM was deferred by a live OpenCode run. */
  scheduleVacuumRetry?: (delayMs: number) => void;
  /** When true, only retry blocked one-off VACUUM conversions without running OpenCode deletes or updating failureCounts (BOS-4049). */
  vacuumRetryOnly?: boolean;
}

export interface VacuumCut {
  /** How long OpenCode runs were held. */
  heldMs: number;
  /** The database file's size when the VACUUM started. */
  bytes: number;
  /** True for a fenced agent's own database, false for the runner's. */
  agentHome: boolean;
}

export interface OpencodePruneResult {
  databases: number;
  deleted: number;
  failed: number;
  /** Bytes the database files gave back this pass. */
  reclaimedBytes: number;
  /** Databases switched to incremental auto-vacuum this pass. */
  converted: number;
  /** Databases backed up and checked this pass. */
  backedUp: number;
  /** Databases whose one-off VACUUM was deferred because an OpenCode run was live (BOS-4049). */
  vacuumBlocked: number;
}

interface BackupReport {
  ok: boolean;
  why: string;
  sessions: number;
  bytes: number;
}

/** Start of every child job: its input from argv, its report (or the error that stopped it) as one JSON line on stdout. */
const CHILD_PRELUDE = `
const workerData = JSON.parse(process.argv[1]);
const parentPort = { postMessage: (m) => process.stdout.write(JSON.stringify(m) + "\\n") };
process.on("uncaughtException", (err) => {
  process.stdout.write(JSON.stringify({ __error: String((err && err.message) || err) }) + "\\n");
  process.exit(1);
});
`;

/** Copies a database with VACUUM INTO and checks the copy opens, passes integrity_check and has every session. */
const BACKUP_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file, copy } = workerData;
const one = (db, sql) => Object.values(db.prepare(sql).get())[0];
const src = new DatabaseSync(file, { readOnly: true });
let before;
try {
  src.exec("pragma busy_timeout = 10000");
  before = one(src, "select count(*) from session");
  src.exec("vacuum into '" + copy.replace(/'/g, "''") + "'");
} finally {
  src.close();
}
const db = new DatabaseSync(copy, { readOnly: true });
try {
  const check = db.prepare("pragma integrity_check").all().map((r) => Object.values(r)[0]);
  const sessions = one(db, "select count(*) from session");
  const ok = check.length === 1 && check[0] === "ok" && sessions >= before;
  const why = ok ? "" : check[0] !== "ok" ? "integrity_check: " + String(check[0]).slice(0, 200) : "the copy has " + sessions + " sessions, the database had " + before;
  parentPort.postMessage({ ok, why, sessions, bytes: require("node:fs").statSync(copy).size });
} finally {
  db.close();
}
`;

interface VacuumReport {
  mode: number;
  converted: boolean;
  steps: number;
  freedBytes: number;
  bytes: number;
  liveBytes: number;
  freelistBytes: number;
}

// Runs in a child process (node:sqlite is synchronous). Pragmas only: nothing here depends on OpenCode's schema.
const VACUUM_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file, convert, stepPages, maxSteps } = workerData;
const db = new DatabaseSync(file);
try {
  const get = (p) => Object.values(db.prepare("pragma " + p).get())[0];
  db.exec("pragma busy_timeout = 10000");
  const pageSize = get("page_size");
  const before = get("page_count");
  let mode = get("auto_vacuum");
  let converted = false;
  if (mode === 0 && convert) {
    db.exec("pragma auto_vacuum = 2");
    db.exec("vacuum");
    db.exec("pragma wal_checkpoint(TRUNCATE)");
    mode = get("auto_vacuum");
    converted = mode === 2;
  }
  let steps = 0;
  if (mode === 2) {
    // A pass gives back at most maxSteps steps and never works longer than two minutes, so one huge database can't hold the pass.
    const stop = Date.now() + 120000;
    while (steps < maxSteps && Date.now() < stop && get("freelist_count") > 0) {
      db.exec("pragma incremental_vacuum(" + stepPages + ")");
      steps++;
    }
    if (steps) db.exec("pragma wal_checkpoint(PASSIVE)");
  }
  const after = get("page_count");
  const freelist = get("freelist_count");
  const bytes = after * pageSize;
  const freelistBytes = Math.max(0, freelist * pageSize);
  const liveBytes = Math.max(0, (after - freelist) * pageSize);
  parentPort.postMessage({ mode, converted, steps, freedBytes: (before - after) * pageSize, bytes, liveBytes, freelistBytes });
} finally {
  db.close();
}
`;

/** Thrown when a child ran past its time limit and was killed. */
export class SqliteChildTimeout extends Error {}

/**
 * Runs a SQLite job in its own node process and resolves with the JSON line it prints. With
 * timeoutMs, the process is killed (SIGKILL) at that point and this rejects with SqliteChildTimeout
 * only once it has exited, so its locks are gone by then. The child gets no runner settings.
 */
function inChild<T>(source: string, data: Record<string, unknown>, timeoutMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    for (const k of ["TMPDIR", "SQLITE_TMPDIR"]) if (process.env[k]) env[k] = process.env[k];
    const child = spawn(process.execPath, ["--no-warnings", "-e", source, JSON.stringify(data)], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout = (stdout + b.toString()).slice(-64 * 1024)));
    child.stderr.on("data", (b: Buffer) => (stderr = (stderr + b.toString()).slice(-4096)));
    let timedOut = false;
    const timer = timeoutMs === undefined ? null : setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), timeoutMs);
    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new SqliteChildTimeout(`killed after ${Math.round((timeoutMs ?? 0) / 1000)} s`));
      const line = stdout.trim().split("\n").at(-1) ?? "";
      let parsed: (T & { __error?: unknown }) | null = null;
      try {
        parsed = line ? (JSON.parse(line) as T & { __error?: unknown }) : null;
      } catch {
        /* not a report */
      }
      if (parsed && typeof parsed.__error === "string") return reject(new Error(parsed.__error));
      if (code === 0 && parsed) return resolve(parsed);
      reject(new Error(`the SQLite process exited with ${signal ?? `code ${code}`}: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}`));
    });
  });
}

const INSPECT_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file } = workerData;
const db = new DatabaseSync(file, { readOnly: true });
try {
  const get = (p) => Object.values(db.prepare("pragma " + p).get())[0];
  db.exec("pragma busy_timeout = 5000");
  const pageSize = Number(get("page_size") || 0);
  const freelist = Number(get("freelist_count") || 0);
  const mode = Number(get("auto_vacuum") || 0);
  let sessions = 0;
  let oldest = null;
  try {
    const row = db.prepare("select count(*) as n, min(time_updated) as oldest from session").get();
    sessions = Number(row && row.n ? row.n : 0);
    oldest = row && row.oldest != null ? Number(row.oldest) : null;
  } catch {
    /* no session table */
  }
  parentPort.postMessage({
    sessions,
    oldest: oldest !== null && Number.isFinite(oldest) ? oldest : null,
    freeBytes: Math.max(0, freelist * pageSize),
    incremental: mode === 2,
  });
} finally {
  db.close();
}
`;

const vacuumInChild = (file: string, convert: boolean, stepPages: number, maxSteps: number, timeoutMs?: number) =>
  inChild<VacuumReport>(VACUUM_WORKER, { file, convert, stepPages, maxSteps }, timeoutMs);

export const DEFAULT_VACUUM_TIMEOUT_MS = 30 * 60_000;
/** Delay before retrying a VACUUM deferred by a live OpenCode run (5 minutes, BOS-4049). */
export const DEFAULT_VACUUM_RETRY_DELAY_MS = 5 * 60_000;

const defaultFreeBytes = (dir: string) => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};

/** BOS-3475, BOS-4049: default 3-day retention matches resume needs and keeps active OpenCode databases well under the 10 GB per-agent / 35 GB total ceiling. */
export const DEFAULT_KEEP_DAYS = 3;
export const DEFAULT_MAX_DB_BYTES = OPENCODE_DB_MAX_BYTES;
const DEFAULT_BATCH = 50;
const DEFAULT_MAX_CAP_BATCHES = 10;
const DEFAULT_MAX_CAP_MS = 5 * 60_000;
const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

/** Strip absolute file paths from failure reasons shown on owner cards (BOS-4049). */
const sanitizeFailureReason = (reason: string) =>
  reason
    .replace(/\/(?:[\w.@-]+\/)+[\w.@-]*/g, "<path>")
    .trim()
    .slice(0, 300);

/** BOSSMAN_OPENCODE_SESSION_DAYS: a whole number of days, 0 to turn the prune off. Anything else falls back to the default. */
export function keepDaysFrom(value: string | undefined, warn?: (m: string) => void): number {
  if (value === undefined || value.trim() === "") return DEFAULT_KEEP_DAYS;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0) return n;
  warn?.(`BOSSMAN_OPENCODE_SESSION_DAYS=${JSON.stringify(value.slice(0, 40))} isn't a whole number of days: using ${DEFAULT_KEEP_DAYS}`);
  return DEFAULT_KEEP_DAYS;
}

/** BOSSMAN_OPENCODE_MAX_DB_GB: whole GB per OpenCode database, 0 to turn the size cap off. Anything else falls back to 10 GB. */
export function maxDbBytesFrom(value: string | undefined, warn?: (m: string) => void): number {
  if (value === undefined || value.trim() === "") return DEFAULT_MAX_DB_BYTES;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0) return n * 1024 ** 3;
  warn?.(`BOSSMAN_OPENCODE_MAX_DB_GB=${JSON.stringify(value.slice(0, 40))} isn't a whole number of GB: using ${DEFAULT_MAX_DB_BYTES / 1024 ** 3}`);
  return DEFAULT_MAX_DB_BYTES;
}

const DAY = 86_400_000;
const DEFAULT_BACKUP_KEEP_DAYS = 7;
/** After a failed backup check, the next try waits this long (a bad copy of a large file is costly to repeat hourly). */
const BACKUP_RETRY_MS = DAY;

/**
 * The database file to work on, null when there is none, or why it is refused. In an agent home every
 * folder from the agents' root down must be a real folder and the files real files: a link could
 * point the runner's SQLite (which writes the -wal and -shm files) at a file of the runner's.
 */
function databaseFile(dataHome: string, agentsRoot: string | null | undefined): { file: string } | { refused: string } | null {
  const file = path.join(dataHome, "opencode", "opencode.db");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) return { refused: `${file} isn't a regular file` };
  const rel = agentsRoot ? path.relative(agentsRoot, path.dirname(file)) : "";
  if (agentsRoot && rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    let at = agentsRoot;
    for (const part of rel.split(path.sep)) {
      at = path.join(at, part);
      if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return { refused: `${at} isn't a real folder` };
    }
  }
  for (const extra of ["-wal", "-shm", "-journal"]) {
    const s = lstatSync(file + extra, { throwIfNoEntry: false });
    if (s && !s.isFile()) return { refused: `${file}${extra} isn't a regular file` };
  }
  return { file };
}

/** OpenCode gets only the base environment (no runner token or other settings), pointed at one database. */
function opencodeEnvFor(base: NodeJS.ProcessEnv, dataHome: string, configHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of BASE_ENV_KEYS) if (base[k] !== undefined) env[k] = base[k];
  // BOS-4044: the runner's own ~/.config/opencode is fresh after every rebuild, and any OpenCode command that loads its config
  // there would run the 3 to 8+ GB plugin install. A closed folder of the runner's own state is used instead.
  return { ...env, XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" };
}

interface BackupMarker {
  dataHome: string;
  copy: string;
  sessions: number;
  bytes: number;
  at: number;
  removedAt?: number;
}

const backupKey = (dataHome: string) => createHash("sha256").update(path.resolve(dataHome)).digest("hex").slice(0, 16);

/** Removes backup copies older than keepDays; their markers stay so a database is only backed up once. */
function expireBackups(dir: string, keepDays: number, now: number, log: (m: string) => void) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const markerPath = path.join(dir, name);
    let m: BackupMarker;
    try {
      m = JSON.parse(readFileSync(markerPath, "utf8")) as BackupMarker;
    } catch {
      continue;
    }
    if (m.removedAt || now - m.at < keepDays * DAY) continue;
    rmSync(path.join(dir, `${name.slice(0, -5)}.db`), { force: true });
    writeFileSync(markerPath, JSON.stringify({ ...m, removedAt: now }));
    log(`OpenCode session prune: removed the ${keepDays}-day-old backup of ${m.dataHome}`);
  }
}

/**
 * "made" or "had" once a checked backup of the database exists (made now, or on an earlier pass).
 * null means don't delete anything in it: no room for the copy, or the copy failed its check.
 */
async function ensureBackup(dataHome: string, file: string, dir: string, opts: OpencodePruneOptions, now: number, log: (m: string) => void): Promise<"made" | "had" | null> {
  const key = backupKey(dataHome);
  const markerPath = path.join(dir, `${key}.json`);
  const copy = path.join(dir, `${key}.db`);
  const failedPath = path.join(dir, `${key}.failed`);
  if (existsSync(markerPath)) return "had";
  const failedAt = existsSync(failedPath) ? Number(readFileSync(failedPath, "utf8")) || 0 : 0;
  if (failedAt && now - failedAt < BACKUP_RETRY_MS) return null;
  const size = statSync(file).size + (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0);
  const free = (opts.freeBytes ?? defaultFreeBytes)(dir);
  // VACUUM INTO writes at most the live pages; keep 1 GB spare for everything else on the disk.
  if (free < size + 1024 ** 3) {
    log(`OpenCode session prune: not deleting in ${dataHome} yet: its backup needs ${gib(size + 1024 ** 3)} free and only ${gib(free)} is`);
    return null;
  }
  rmSync(copy, { force: true }); // VACUUM INTO refuses to overwrite: this is a half copy from a crash
  let report: BackupReport;
  try {
    report = await inChild<BackupReport>(BACKUP_WORKER, { file, copy });
  } catch (err) {
    report = { ok: false, why: String((err as Error)?.message ?? err), sessions: 0, bytes: 0 };
  }
  if (!report.ok) {
    rmSync(copy, { force: true });
    writeFileSync(failedPath, String(now));
    log(`OpenCode session prune: not deleting in ${dataHome}: its backup failed (${report.why.slice(0, 300)}); trying again in a day`);
    return null;
  }
  rmSync(failedPath, { force: true });
  const marker: BackupMarker = { dataHome, copy, sessions: report.sessions, bytes: report.bytes, at: now };
  writeFileSync(markerPath, JSON.stringify(marker), { mode: 0o600 });
  log(`OpenCode session prune: backed up ${dataHome} (${report.sessions} sessions, ${gib(report.bytes)}, integrity ok) to ${copy}`);
  return "made";
}

/** The runner's own OpenCode data folder plus each fenced agent's (BOS-321 gives every agent its own home). */
export function opencodeDataHomes(env: NodeJS.ProcessEnv, agentsRoot: string | null): string[] {
  const homes = [env.XDG_DATA_HOME || path.join(env.HOME ?? "/home/node", ".local", "share")];
  if (agentsRoot && existsSync(agentsRoot)) {
    for (const agent of readdirSync(agentsRoot)) homes.push(path.join(agentsRoot, agent, ".local", "share"));
  }
  return homes;
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { env, cwd, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof c === "number" ? c : c === "ENOENT" ? 127 : 1;
      resolve({ code, stdout: String(stdout), stderr: err && !stderr ? String((err as Error).message) : String(stderr) });
    });
  });
}

const dbFileSize = (file: string) => statSync(file).size + (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0);

/** Fenced agent folder name (typically the agent UUID) under agentsRoot, or null for the runner's own OpenCode home. */
function agentIdFor(dataHome: string, agentsRoot: string | null | undefined): string | null {
  if (!agentsRoot) return null;
  const rel = path.relative(agentsRoot, dataHome);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep)[0] || null;
}

/**
 * Read-only snapshot of every OpenCode database's size, session count, oldest session age and
 * consecutive prune failures, sent in `runner.disk` so future readings need no owner paste (BOS-4049).
 */
export async function inspectOpencodeDatabases(opts: {
  dataHomes: string[];
  agentsRoot?: string | null;
  now?: number;
  failureCounts?: OpencodePruneFailureState;
}): Promise<OpencodeDatabaseReport[]> {
  const now = opts.now ?? Date.now();
  const reports: OpencodeDatabaseReport[] = [];
  for (const dataHome of opts.dataHomes) {
    const db = databaseFile(dataHome, opts.agentsRoot);
    if (!db) continue;
    const agentId = agentIdFor(dataHome, opts.agentsRoot);
    const fail = opts.failureCounts?.get(backupKey(dataHome));
    const failFields = fail ? { consecutiveFailures: fail.count, lastFailure: fail.reason } : { consecutiveFailures: 0 };
    if ("refused" in db) {
      reports.push({ agentId, bytes: 0, sessions: 0, oldestSessionAgeMs: null, ...failFields });
      continue;
    }
    let bytes = 0;
    try {
      bytes = dbFileSize(db.file);
    } catch {
      continue;
    }
    try {
      const r = await inChild<{ sessions: number; oldest: number | null; freeBytes: number; incremental: boolean }>(INSPECT_WORKER, { file: db.file }, 30_000);
      const oldestSessionAgeMs = r.oldest !== null ? Math.max(0, Math.floor(now - r.oldest)) : null;
      reports.push({
        agentId,
        bytes,
        freeBytes: Math.max(0, Math.floor(r.freeBytes)),
        incremental: r.incremental === true,
        sessions: Math.max(0, Math.floor(r.sessions)),
        oldestSessionAgeMs,
        ...failFields,
      });
    } catch {
      reports.push({ agentId, bytes, sessions: 0, oldestSessionAgeMs: null, ...failFields });
    }
  }
  return reports;
}

export async function pruneOpencodeSessions(opts: OpencodePruneOptions): Promise<OpencodePruneResult> {
  const result: OpencodePruneResult = { databases: 0, deleted: 0, failed: 0, reclaimedBytes: 0, converted: 0, backedUp: 0, vacuumBlocked: 0 };
  const maxDbBytes = opts.maxDbBytes ?? DEFAULT_MAX_DB_BYTES;
  if (!(opts.keepDays > 0) && !(maxDbBytes > 0)) return result;
  const bin = opts.bin ?? "opencode";
  const batch = opts.batch ?? DEFAULT_BATCH;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now();
  const cutoff = Math.floor(now - opts.keepDays * DAY);
  if (!opts.stateDir) {
    log("OpenCode session prune: no folder for its backups, so nothing is deleted");
    return result;
  }
  const backupDir = path.join(opts.stateDir, "backups");
  // OpenCode looks for project config and plugins from its cwd upwards: run it from a folder only the runner writes to.
  const cwd = path.join(opts.stateDir, "cwd");
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const retryOnly = opts.vacuumRetryOnly === true;
  const configHome = path.join(opts.stateDir, "config");
  if (!retryOnly) {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    expireBackups(backupDir, opts.backupKeepDays ?? DEFAULT_BACKUP_KEEP_DAYS, now, log);
    // Closed once per pass (it is safe to repeat). Starting OpenCode unprepared is the outage, so a failure ends the pass.
    try {
      mkdirSync(configHome, { recursive: true, mode: 0o700 });
      const closed = prepareOpencodeConfigHome(configHome);
      if (!closed.closed) log("OpenCode session prune: OpenCode's config folder could not be made read-only (the runner runs as root): its start may install its plugin and use 3 GB or more.");
    } catch (err) {
      log(`OpenCode session prune: nothing is deleted this pass: OpenCode's config folder couldn't be closed against its first-start install: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
      result.failed++;
      return result;
    }
  }

  const seenKeys = new Set<string>();
  const recordOutcome = (key: string, failed: boolean, reason: string) => {
    if (!opts.failureCounts) return;
    if (failed) {
      const prev = opts.failureCounts.get(key)?.count ?? 0;
      opts.failureCounts.set(key, { count: prev + 1, reason: sanitizeFailureReason(reason || "prune failed") || "prune failed" });
    } else {
      opts.failureCounts.delete(key);
    }
  };

  for (const dataHome of opts.dataHomes) {
    const db = databaseFile(dataHome, opts.agentsRoot);
    if (!db) continue;
    const key = backupKey(dataHome);
    seenKeys.add(key);
    result.databases++;
    let dbFailed = false;
    let dbFailureReason = "";
    const failDb = (reason: string) => {
      result.failed++;
      dbFailed = true;
      if (!dbFailureReason) dbFailureReason = sanitizeFailureReason(reason);
    };
    if ("refused" in db) {
      if (!retryOnly) {
        log(`OpenCode session prune: skipping ${dataHome}: ${db.refused}`);
        failDb("database path is not a regular file or real folder");
        recordOutcome(key, dbFailed, dbFailureReason);
      }
      continue;
    }
    const agentId = agentIdFor(dataHome, opts.agentsRoot) ?? undefined;
    const agentHome = agentId !== undefined;
    const cutPath = path.join(backupDir, `${key}.vacuum-cut`);
    if (retryOnly) {
      await reclaim(db.file, cutPath, agentHome, agentId, opts, now, result, log, failDb, true);
      continue;
    }
    const env = opencodeEnvFor(opts.env ?? process.env, dataHome, configHome);
    const active = new Set(opts.activeSessionIds?.() ?? []);

    const listSessions = async (query: string): Promise<"enoent" | string[] | null> => {
      const listed = await run(bin, ["db", query, "--format", "json"], env, cwd);
      if (listed.code === 127) return "enoent"; // no OpenCode on this runner: nothing of ours wrote these
      if (listed.code !== 0) {
        const msg = listed.stderr.trim().slice(0, 300);
        log(`OpenCode session prune: couldn't list old sessions in ${dataHome}: ${msg}`);
        failDb(msg || "couldn't list sessions");
        return null;
      }
      try {
        const rows = JSON.parse(listed.stdout.trim() || "[]") as Array<{ id?: unknown }>;
        return rows.map((r) => String(r.id ?? "")).filter((id) => SESSION_ID.test(id) && !active.has(id)).slice(0, batch);
      } catch {
        log(`OpenCode session prune: unexpected output listing sessions in ${dataHome}`);
        failDb("unexpected output listing sessions");
        return null;
      }
    };

    const deleteBatch = async (ids: string[]): Promise<{ deleted: number; backupFailed: boolean }> => {
      if (!ids.length) return { deleted: 0, backupFailed: false };
      const backup = await ensureBackup(dataHome, db.file, backupDir, opts, now, log);
      if (!backup) {
        failDb("backup failed or not enough free disk");
        return { deleted: 0, backupFailed: true };
      }
      if (backup === "made") result.backedUp++;
      let deletedHere = 0;
      for (const id of ids) {
        const r = await run(bin, ["session", "delete", id], env, cwd);
        if (r.code === 0) {
          result.deleted++;
          deletedHere++;
        } else {
          const msg = r.stderr.trim().slice(0, 300);
          failDb(`couldn't delete ${id}: ${msg}`);
          log(`OpenCode session prune: couldn't delete ${id}: ${msg}`);
        }
      }
      return { deleted: deletedHere, backupFailed: false };
    };

    // The cutoff is a number we built, so the query has nothing from outside in it.
    if (opts.keepDays > 0) {
      const ids = await listSessions(`select id from session where time_updated < ${cutoff} order by time_updated limit ${batch + active.size}`);
      if (ids === "enoent") return result;
      if (ids === null) {
        recordOutcome(key, dbFailed, dbFailureReason);
        continue;
      }
      if (ids.length) {
        const batchRes = await deleteBatch(ids);
        if (batchRes.backupFailed) {
          recordOutcome(key, dbFailed, dbFailureReason);
          continue;
        }
      }
    }
    const reclaimState = await reclaim(db.file, cutPath, agentHome, agentId, opts, now, result, log, failDb, true);

    // BOS-4049: per-database size cap. Compare live data (page_count - freelist_count) against maxDbBytes so
    // an unconverted or VACUUM-blocked database never loops deleting recent sessions without freeing disk.
    // Bounded multi-batch recovery lets an oversized database drop below the cap within hours, not days.
    if (maxDbBytes > 0 && !dbFailed && reclaimState) {
      const maxCapBatches = Math.max(1, Math.floor(opts.maxCapBatches ?? DEFAULT_MAX_CAP_BATCHES));
      const maxCapMs = Math.max(1_000, Math.floor(opts.maxCapMs ?? DEFAULT_MAX_CAP_MS));
      const capStarted = Date.now();
      let capDeleted = 0;
      let state = reclaimState;
      let vacuumBlocked = reclaimState.vacuumBlocked;
      for (let pass = 0; pass < maxCapBatches && state.liveBytes > maxDbBytes; pass++) {
        if (pass > 0 && Date.now() - capStarted >= maxCapMs) break;
        const capIds = await listSessions(`select id from session order by time_updated limit ${batch + active.size}`);
        if (capIds === "enoent") return result;
        if (!capIds || !capIds.length) break;
        const capRes = await deleteBatch(capIds);
        if (capRes.backupFailed || capRes.deleted === 0) break;
        capDeleted += capRes.deleted;
        const nextState = await reclaim(db.file, cutPath, agentHome, agentId, opts, now, result, log, failDb, !vacuumBlocked);
        if (!nextState) break;
        state = nextState;
        if (nextState.vacuumBlocked) vacuumBlocked = true;
        if (dbFailed) break;
      }
      if (capDeleted > 0) {
        log(`OpenCode session prune: ${dataHome} exceeded ${gib(maxDbBytes)} cap; deleted ${capDeleted} oldest session(s) (now ${gib(state.fileBytes)} on disk, ${gib(state.liveBytes)} live)`);
      } else if (state.fileBytes > maxDbBytes && state.liveBytes <= maxDbBytes) {
        log(`OpenCode session prune: ${dataHome} is ${gib(state.fileBytes)} on disk (${gib(state.liveBytes)} live, ${gib(state.freelistBytes)} free pages); skipping cap deletes until VACUUM reclaims free space`);
      }
    }
    recordOutcome(key, dbFailed, dbFailureReason);
  }
  if (!retryOnly && opts.failureCounts) {
    for (const k of [...opts.failureCounts.keys()]) {
      if (!seenKeys.has(k)) opts.failureCounts.delete(k);
    }
  }
  if (result.vacuumBlocked > 0) {
    const retryDelayMs = Math.max(1_000, Math.floor(opts.vacuumRetryDelayMs ?? DEFAULT_VACUUM_RETRY_DELAY_MS));
    opts.scheduleVacuumRetry?.(retryDelayMs);
  }
  return result;
}

/** After a VACUUM was killed at the cap, it isn't tried on that database again for this long. */
const VACUUM_RETRY_MS = DAY;

interface ReclaimState {
  mode: number;
  fileBytes: number;
  liveBytes: number;
  freelistBytes: number;
  vacuumBlocked: boolean;
}

/** Gives freed pages back to the disk: small steps on a converted database, the one-off conversion when OpenCode is idle. */
async function reclaim(
  file: string,
  cutPath: string,
  agentHome: boolean,
  agentId: string | undefined,
  opts: OpencodePruneOptions,
  now: number,
  result: OpencodePruneResult,
  log: (m: string) => void,
  failDb: (reason: string) => void,
  tryConvert: boolean,
): Promise<ReclaimState | null> {
  const stepPages = Math.max(1, Math.floor(opts.stepPages ?? 2000));
  const maxSteps = Math.max(1, Math.floor(opts.maxSteps ?? DEFAULT_MAX_STEPS));
  const retryDelayMs = Math.max(1_000, Math.floor(opts.vacuumRetryDelayMs ?? DEFAULT_VACUUM_RETRY_DELAY_MS));
  try {
    const r = await vacuumInChild(file, false, stepPages, maxSteps);
    result.reclaimedBytes += Math.max(0, r.freedBytes);
    const state: ReclaimState = {
      mode: r.mode,
      fileBytes: dbFileSize(file),
      liveBytes: r.liveBytes,
      freelistBytes: r.freelistBytes,
      vacuumBlocked: false,
    };
    if (r.mode !== 0 || !opts.whileOpencodeIdle || !tryConvert) return state;
    const cutAt = existsSync(cutPath) ? Number(readFileSync(cutPath, "utf8")) || 0 : 0;
    if (cutAt && now - cutAt < VACUUM_RETRY_MS) return state; // killed at the cap less than a day ago
    const size = statSync(file).size;
    const free = (opts.freeBytes ?? defaultFreeBytes)(path.dirname(file));
    // VACUUM writes a compacted copy to a temp file and back through the WAL: up to twice the file.
    // The backup copy is already on disk by now (it is made first), so this free figure counts it.
    const needed = 2 * size + 1024 ** 3;
    if (free < needed) {
      log(`OpenCode session prune: ${file} needs one VACUUM to give space back, but only ${gib(free)} is free and it needs ${gib(needed)}`);
      failDb(`not enough free disk for VACUUM (need ${gib(needed)}, have ${gib(free)})`);
      return state;
    }
    const started = Date.now();
    const cap = opts.vacuumTimeoutMs ?? DEFAULT_VACUUM_TIMEOUT_MS;
    let done: VacuumReport | null;
    try {
      done = await opts.whileOpencodeIdle(() => vacuumInChild(file, true, stepPages, maxSteps, cap), { agentId });
    } catch (err) {
      if (!(err instanceof SqliteChildTimeout)) throw err;
      // The child has exited, so the hold is released and its locks are gone; SQLite rolls the VACUUM back.
      const heldMs = Date.now() - started;
      writeFileSync(cutPath, String(now));
      failDb(`VACUUM killed after ${Math.round(heldMs / 1000)} s`);
      log(`OpenCode session prune: stopped the VACUUM of ${file} after ${Math.round(heldMs / 1000)} s (the cap is ${Math.round(cap / 60_000)} min) and let OpenCode runs go again; SQLite undoes the half-done VACUUM, so the database is unchanged. Not trying it again for a day`);
      opts.onVacuumCut?.({ heldMs, bytes: size, agentHome });
      return state;
    }
    if (!done) {
      result.vacuumBlocked++;
      state.vacuumBlocked = true;
      const retryLabel = retryDelayMs >= 60_000 ? `${Math.round(retryDelayMs / 60_000)} min` : `${Math.round(retryDelayMs / 1000)} s`;
      log(`OpenCode session prune: VACUUM of ${file} (${gib(size)}) deferred because ${agentId ? "that agent has an OpenCode run live" : "an OpenCode run is live"}; retrying in ${retryLabel}`);
      return state;
    }
    rmSync(cutPath, { force: true });
    result.reclaimedBytes += Math.max(0, done.freedBytes);
    if (done.converted) result.converted++;
    log(`OpenCode session prune: switched ${file} to incremental vacuum in ${Math.round((Date.now() - started) / 1000)} s (${gib(size)} -> ${gib(done.bytes)})`);
    return {
      mode: done.mode,
      fileBytes: dbFileSize(file),
      liveBytes: done.liveBytes,
      freelistBytes: done.freelistBytes,
      vacuumBlocked: false,
    };
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 300);
    failDb(`couldn't reclaim space: ${msg}`);
    log(`OpenCode session prune: couldn't reclaim space in ${file}: ${msg}`);
    return null;
  }
}

/** Steps per pass: 8 MB each at 4 KB pages, so a pass can give back up to 4 GB. Each step is a short write that a live run waits out. */
const DEFAULT_MAX_STEPS = 512;

const gib = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
