// OpenCode keeps every session it has ever run (messages, parts and its event log) in one SQLite
// file and never deletes any, so on a busy runner it grows by about a gigabyte a day (BOS-616).
// This removes sessions nobody has touched for a while, a few at a time, through OpenCode's own
// `opencode session delete` so the rows it owns (events included) go the way OpenCode expects and a
// schema change in a new OpenCode can't leave half a session behind.
//
// Locking and live runs (BOS-4515): OpenCode sets SQLite `busy_timeout = 5000` (5 s). On multi-GB
// databases (10+ GB), cascading `opencode session delete` calls and back-to-back `incremental_vacuum`
// loops hold or starve SQLite's write lock past 5 s, killing live runs with "OpenCode service failure"
// and crashing starting runs with exit code 1 on `insert into "project"`. When `whileDatabaseIdle` is
// supplied, every write (deletes, sliced `incremental_vacuum` and one-off `VACUUM`) runs only while
// that specific database's agent is idle, holding only that agent's new runs and yielding immediately
// after the current single delete or small vacuum slice if a run for that agent arrives. Other OpenCode
// agents keep running unhindered, and deferred databases retry on a bounded timer.
//
// Giving the space back: SQLite only shrinks a file with VACUUM. Once per database, at a moment
// when no OpenCode run is live on it, the database is switched to incremental auto-vacuum with one
// full VACUUM. After that every pass returns freed pages in small bounded `incremental_vacuum` slices.
// All SQLite work runs in a child process so a long VACUUM can't stall the runner's connection.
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
// All databases together (BOS-4776): the age and per-database caps can leave several databases over
// the 35 GB combined ceiling. After those passes, the total is added up and, when over, the oldest
// sessions across every database go first until the total is about 31.5 GB. Sessions touched in the
// last 24 hours and sessions in use are never deleted for the total; if the total is still over after
// a pass, the server warns the owner once a day instead of deleting more.
//
// Agent homes are the agent's (BOS-321 treats agents as untrusted), so OpenCode is never started
// inside one: it runs from a runner-owned empty folder (OpenCode loads project plugins from the
// folders above its cwd) with only the base environment, and links in an agent home are refused.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OPENCODE_DB_MAX_BYTES, OPENCODE_TOTAL_MAX_BYTES, type OpencodeDatabaseReport } from "@boss-man/shared";
import { prepareOpencodeConfigHome } from "./opencode-config-home.js";
import { BASE_ENV_KEYS } from "./session-manager.js";

/** Tracks consecutive prune failures per database (keyed by backupKey(dataHome)) across hourly passes (BOS-4049). */
export type OpencodePruneFailureState = Map<string, { count: number; reason: string }>;

export interface OpencodePruneOptions {
  /** Sessions not updated for this many days go; 0 or less turns the prune off. */
  keepDays: number;
  /** Per-database size cap in bytes (default 10 GB, 0 = off): oldest non-active sessions go when a DB stays over this (BOS-4049). */
  maxDbBytes?: number;
  /** Combined size limit in bytes across all OpenCode databases (default 35 GB, 0 = off): when over, oldest sessions across all databases go first (BOS-4776). */
  totalMaxBytes?: number;
  /** When the combined limit is exceeded, delete oldest sessions until the total is at most this (default 90% of totalMaxBytes, about 31.5 GB). */
  totalTrimTargetBytes?: number;
  /** Total-limit trimming never deletes a session touched more recently than this (default 24 hours; BOS-4776). */
  totalMinAgeMs?: number;
  /** Most total-limit delete rounds per pass (default 50) and wall-clock budget (default 5 minutes). */
  maxTotalBatches?: number;
  maxTotalMs?: number;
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
   * running it when a run is live. Without it (and without whileDatabaseIdle) the one-off VACUUM is never attempted.
   */
  whileOpencodeIdle?: <T>(fn: () => Promise<T>) => Promise<T | null>;
  /**
   * Per-database idle hold (BOS-4515): runs fn while no live OpenCode run uses this database
   * (`agentId` for a fenced agent's home, `null` for the runner's shared home), holding only new runs
   * for that database. `shouldYield()` becomes true as soon as a new run waits on the hold so deletes
   * and incremental-vacuum slices stop after the current small unit and let the run start cleanly.
   */
  whileDatabaseIdle?: <T>(
    agentId: string | null,
    fn: (ctx: { shouldYield: () => boolean }) => Promise<T>,
    /** BOS-4519: when set, hold new runs at once, wait up to waitMs for the live run to end, work for up to workMs. */
    bounded?: { waitMs: number; workMs: number },
  ) => Promise<T | null>;
  /** Consecutive deferrals per database (keyed like failureCounts), carried across passes (BOS-4519). */
  deferralCounts?: Map<string, number>;
  /** Deferrals in a row before one bounded window is forced (default 6: about 30 minutes of retries). BOS-4519. */
  boundedAfterDeferrals?: number;
  /** In a bounded window: the longest to wait for the live run to end (default 10 minutes) and then to work (default 2 minutes). */
  boundedWaitMs?: number;
  boundedWorkMs?: number;
  /** Free bytes on the disk holding a folder (for tests); the VACUUM needs about twice the file. */
  freeBytes?: (dir: string) => number;
  /** Pages per incremental_vacuum step (default 2000, 8 MB at 4 KB pages) and steps per pass (default 512, up to 4 GB). */
  stepPages?: number;
  maxSteps?: number;
  /** Steps run per incremental_vacuum child slice before checking shouldYield (default 1, ~8 MB; BOS-4644). */
  vacuumSliceSteps?: number;
  /** Timeout for one incremental_vacuum child slice (default 60 s). */
  incrementalTimeoutMs?: number;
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
  /** Delay before retrying a database deferred by a live OpenCode run (default 5 minutes, BOS-4049/BOS-4515). */
  vacuumRetryDelayMs?: number;
  /** Called once at the end of a pass when at least one database was deferred by a live or waiting OpenCode run. */
  scheduleVacuumRetry?: (delayMs: number) => void;
  /** When true, only retry blocked one-off VACUUM conversions without running OpenCode deletes or updating failureCounts (BOS-4049). */
  vacuumRetryOnly?: boolean;
  /** When set, only process these data-home paths (used by bounded retries of deferred databases, BOS-4515). */
  onlyDataHomes?: ReadonlySet<string>;
  /** Real disk bytes used by an OpenCode database and its -wal file; injectable so tests don't depend on the file system's block accounting (BOS-4776). */
  diskBytes?: (file: string) => number;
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
  /** Databases whose prune or reclaim was deferred or yielded because an OpenCode run was live or arrived (BOS-4515). */
  deferred: number;
  /** Data-home paths deferred or yielded this pass so a targeted retry can revisit only them (BOS-4515). */
  deferredDataHomes: string[];
}

interface BackupReport {
  ok: boolean;
  why: string;
  sessions: number;
  bytes: number;
}

/** Start of every child job: its input from argv, its report (or the error that stopped it) as one JSON line on stdout. */
export const CHILD_PRELUDE = `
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
  db.exec("pragma cache_size = -65536");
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
    while (steps < maxSteps && get("freelist_count") > 0) {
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
export function inChild<T>(source: string, data: Record<string, unknown>, timeoutMs?: number): Promise<T> {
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

interface ProbeReport {
  mode: number;
  bytes: number;
  liveBytes: number;
  freelistBytes: number;
}

/** Read-only header pragma snapshot: checks whether a database needs compaction or cap trimming without taking a write lock (BOS-4515). */
const PROBE_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file } = workerData;
const db = new DatabaseSync(file, { readOnly: true });
try {
  const get = (p) => Object.values(db.prepare("pragma " + p).get())[0];
  db.exec("pragma busy_timeout = 5000");
  const pageSize = get("page_size");
  const pages = get("page_count");
  const freelist = get("freelist_count");
  const mode = get("auto_vacuum");
  const bytes = pages * pageSize;
  const freelistBytes = Math.max(0, freelist * pageSize);
  const liveBytes = Math.max(0, (pages - freelist) * pageSize);
  parentPort.postMessage({ mode, bytes, liveBytes, freelistBytes });
} finally {
  db.close();
}
`;

const vacuumInChild = (file: string, convert: boolean, stepPages: number, maxSteps: number, timeoutMs?: number) =>
  inChild<VacuumReport>(VACUUM_WORKER, { file, convert, stepPages, maxSteps }, timeoutMs);

export const DEFAULT_VACUUM_TIMEOUT_MS = 30 * 60_000;
/** Delay before retrying a VACUUM or prune deferred by a live OpenCode run (5 minutes, BOS-4049/BOS-4515). */
export const DEFAULT_VACUUM_RETRY_DELAY_MS = 5 * 60_000;
/**
 * Steps per incremental_vacuum child slice before checking shouldYield (1 × 8 MB = 8 MB, BOS-4515). One step
 * keeps the slice well inside its 60 s timeout even on a large free list with a busy runner (BOS-4644).
 */
export const DEFAULT_VACUUM_SLICE_STEPS = 1;
/** Hard wall-clock timeout per incremental_vacuum child slice (60 s, BOS-4515). */
export const DEFAULT_INCREMENTAL_TIMEOUT_MS = 60_000;

const defaultFreeBytes = (dir: string) => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};

/** BOS-3475, BOS-4049: default 3-day retention matches resume needs and keeps active OpenCode databases well under the 10 GB per-agent / 35 GB total ceiling. */
export const DEFAULT_KEEP_DAYS = 3;
export const DEFAULT_MAX_DB_BYTES = OPENCODE_DB_MAX_BYTES;
/** BOS-4776: 35 GB together across all databases on one runner. */
export const DEFAULT_TOTAL_MAX_BYTES = OPENCODE_TOTAL_MAX_BYTES;
/** Trim to this share of the total limit so an hour of growth does not put it straight back over (about 31.5 GB for 35 GB). */
export const DEFAULT_TOTAL_TRIM_TARGET_RATIO = 0.9;
/**
 * BOS-4776: total-limit trimming never deletes a session touched in the last 24 hours. That keeps the last day's
 * history for looking into a failed run, stays clear of runs that just ended, and still leaves room for the limit
 * (about 13 GB a day, so 35 GB holds roughly two and a half days). Sessions in use are never deleted at any age.
 */
export const DEFAULT_TOTAL_MIN_AGE_HOURS = 24;
export const DEFAULT_TOTAL_MIN_AGE_MS = DEFAULT_TOTAL_MIN_AGE_HOURS * 3_600_000;
const DEFAULT_BATCH = 50;
const DEFAULT_MAX_CAP_BATCHES = 10;
const DEFAULT_MAX_CAP_MS = 5 * 60_000;
const DEFAULT_MAX_TOTAL_BATCHES = 50;
const DEFAULT_MAX_TOTAL_MS = 5 * 60_000;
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

/** BOS-4776: BOSSMAN_OPENCODE_TOTAL_MAX_GB, whole GB across all OpenCode databases on one runner (0 turns it off). Anything else falls back to 35 GB. */
export function totalMaxBytesFrom(value: string | undefined, warn?: (m: string) => void): number {
  if (value === undefined || value.trim() === "") return DEFAULT_TOTAL_MAX_BYTES;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0) return n * 1024 ** 3;
  warn?.(`BOSSMAN_OPENCODE_TOTAL_MAX_GB=${JSON.stringify(value.slice(0, 40))} isn't a whole number of GB: using ${DEFAULT_TOTAL_MAX_BYTES / 1024 ** 3}`);
  return DEFAULT_TOTAL_MAX_BYTES;
}

/** BOS-4776: the total-limit figures a runner reports on runner.disk so the server warns against the configured limit, not a fixed one, and only after a clean-up pass settled. */
export function opencodeDiskReport(
  totalMaxBytes: number,
  settled: boolean,
  databases: OpencodeDatabaseReport[] | undefined,
): { opencodeDatabases?: OpencodeDatabaseReport[]; opencodeTotalMaxBytes?: number; opencodeTotalSettled?: boolean } {
  if (!databases) return {};
  return {
    opencodeDatabases: databases,
    opencodeTotalMaxBytes: Number.isFinite(totalMaxBytes) && totalMaxBytes > 0 ? Math.floor(totalMaxBytes) : 0,
    opencodeTotalSettled: settled,
  };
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
export function databaseFile(dataHome: string, agentsRoot: string | null | undefined): { file: string } | { refused: string } | null {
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
/**
 * Real disk use (allocated blocks, not apparent size) so a sparse or padded file can't count as gigabytes against
 * everyone else (BOS-4776). This is the measure the total limit uses and the one reported to the server, so the
 * clean-up, the server's figures and the warning card all agree on compressed or sparse file systems.
 */
export type DbDiskBytes = (file: string) => number;
export const dbDiskBytes: DbDiskBytes = (file) => {
  const disk = (f: string) => {
    const s = statSync(f, { throwIfNoEntry: false });
    return s && s.isFile() ? s.blocks * 512 : 0;
  };
  return disk(file) + disk(`${file}-wal`);
};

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
  diskBytes?: DbDiskBytes;
}): Promise<OpencodeDatabaseReport[]> {
  const now = opts.now ?? Date.now();
  const readDiskBytes = opts.diskBytes ?? dbDiskBytes;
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
      bytes = readDiskBytes(db.file);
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
  const result: OpencodePruneResult = { databases: 0, deleted: 0, failed: 0, reclaimedBytes: 0, converted: 0, backedUp: 0, vacuumBlocked: 0, deferred: 0, deferredDataHomes: [] };
  const maxDbBytes = opts.maxDbBytes ?? DEFAULT_MAX_DB_BYTES;
  const totalMaxBytes = opts.totalMaxBytes ?? DEFAULT_TOTAL_MAX_BYTES;
  const readDiskBytes = opts.diskBytes ?? dbDiskBytes;
  if (!(opts.keepDays > 0) && !(maxDbBytes > 0) && !(totalMaxBytes > 0)) return result;
  const bin = opts.bin ?? "opencode";
  const batch = opts.batch ?? DEFAULT_BATCH;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now();
  const cutoff = Math.floor(now - opts.keepDays * DAY);
  const retryDelayMs = Math.max(1_000, Math.floor(opts.vacuumRetryDelayMs ?? DEFAULT_VACUUM_RETRY_DELAY_MS));
  const retryLabel = retryDelayMs >= 60_000 ? `${Math.round(retryDelayMs / 60_000)} min` : `${Math.round(retryDelayMs / 1000)} s`;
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
  const failedKeys = new Set<string>();
  // BOS-4776: with the total-limit pass after the per-database passes, each database's final outcome is recorded
  // once at the end of the full pass (so a total-limit failure is not reset to 0 by the per-database pass first).
  const outcomes = new Map<string, { failed: boolean; reason: string }>();
  const markOutcome = (key: string, failed: boolean, reason: string) => {
    const prev = outcomes.get(key);
    if (failed) {
      if (!prev?.failed) outcomes.set(key, { failed: true, reason: sanitizeFailureReason(reason || "prune failed") || "prune failed" });
    } else if (!prev?.failed) {
      outcomes.set(key, { failed: false, reason: "" });
    }
  };
  let hitEnoentLoop = false;

  for (const dataHome of opts.dataHomes) {
    if (opts.onlyDataHomes && !opts.onlyDataHomes.has(dataHome)) continue;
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
      failedKeys.add(key);
      if (!dbFailureReason) dbFailureReason = sanitizeFailureReason(reason);
    };
    if ("refused" in db) {
      if (!retryOnly) {
        log(`OpenCode session prune: skipping ${dataHome}: ${db.refused}`);
        failDb("database path is not a regular file or real folder");
        markOutcome(key, dbFailed, dbFailureReason);
      }
      continue;
    }
    const agentId = agentIdFor(dataHome, opts.agentsRoot);
    const agentHome = agentId !== null;
    const cutPath = path.join(backupDir, `${key}.vacuum-cut`);
    const env = opencodeEnvFor(opts.env ?? process.env, dataHome, configHome);

    const listSessions = async (query: string): Promise<"enoent" | string[] | null> => {
      const active = new Set(opts.activeSessionIds?.() ?? []);
      const listed = await run(bin, ["db", query, "--format", "json"], env, cwd);
      if (listed.code === 127) return "enoent"; // no OpenCode on this runner: nothing of ours wrote these
      if (listed.code !== 0) {
        const msg = listed.stderr.trim().slice(0, 300);
        log(`OpenCode session prune: couldn't list old sessions in ${dataHome}: ${msg}`);
        failDb(msg ? `couldn't list sessions: ${msg}` : "couldn't list sessions");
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

    const deleteBatch = async (
      ids: string[],
      shouldYield?: () => boolean,
      backupReady = false,
    ): Promise<{ deleted: number; backupFailed: boolean; yielded: boolean }> => {
      if (!ids.length) return { deleted: 0, backupFailed: false, yielded: false };
      if (!backupReady) {
        const backup = await ensureBackup(dataHome, db.file, backupDir, opts, now, log);
        if (!backup) {
          failDb("backup failed or not enough free disk");
          return { deleted: 0, backupFailed: true, yielded: false };
        }
        if (backup === "made") result.backedUp++;
      }
      let deletedHere = 0;
      for (const id of ids) {
        if (shouldYield?.()) return { deleted: deletedHere, backupFailed: false, yielded: true };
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
      return { deleted: deletedHere, backupFailed: false, yielded: false };
    };

    const runCapLoop = async (
      initial: ReclaimState,
      shouldYield?: () => boolean,
      alreadyHeld = false,
      backupReady = false,
    ): Promise<{ enoent: boolean; yielded: boolean }> => {
      if (!(maxDbBytes > 0) || dbFailed) return { enoent: false, yielded: false };
      const maxCapBatches = Math.max(1, Math.floor(opts.maxCapBatches ?? DEFAULT_MAX_CAP_BATCHES));
      const maxCapMs = Math.max(1_000, Math.floor(opts.maxCapMs ?? DEFAULT_MAX_CAP_MS));
      const capStarted = Date.now();
      let capDeleted = 0;
      let state = initial;
      let vacuumBlocked = initial.vacuumBlocked;
      let yielded = false;
      for (let pass = 0; pass < maxCapBatches && state.liveBytes > maxDbBytes; pass++) {
        if (shouldYield?.()) {
          yielded = true;
          break;
        }
        if (pass > 0 && Date.now() - capStarted >= maxCapMs) break;
        const activeCount = [...(opts.activeSessionIds?.() ?? [])].length;
        const capIds = await listSessions(`select id from session order by time_updated limit ${batch + activeCount}`);
        if (capIds === "enoent") return { enoent: true, yielded: false };
        if (!capIds || !capIds.length) break;
        const capRes = await deleteBatch(capIds, shouldYield, backupReady);
        capDeleted += capRes.deleted;
        if (capRes.yielded) {
          yielded = true;
          break;
        }
        if (capRes.backupFailed || capRes.deleted === 0) break;
        backupReady = true;
        if (shouldYield?.()) {
          yielded = true;
          break;
        }
        const nextState = await reclaim(db.file, cutPath, agentHome, opts, now, result, log, failDb, !vacuumBlocked, shouldYield, alreadyHeld);
        if (!nextState) break;
        state = nextState;
        if (nextState.vacuumBlocked) vacuumBlocked = true;
        if (nextState.yielded) {
          yielded = true;
          break;
        }
        if (dbFailed) break;
      }
      if (capDeleted > 0) {
        log(`OpenCode session prune: ${dataHome} exceeded ${gib(maxDbBytes)} cap; deleted ${capDeleted} oldest session(s) (now ${gib(state.fileBytes)} on disk, ${gib(state.liveBytes)} live)`);
      } else if (!yielded && state.fileBytes > maxDbBytes && state.liveBytes <= maxDbBytes) {
        log(`OpenCode session prune: ${dataHome} is ${gib(state.fileBytes)} on disk (${gib(state.liveBytes)} live, ${gib(state.freelistBytes)} free pages); skipping cap deletes until VACUUM reclaims free space`);
      }
      return { enoent: false, yielded };
    };

    // BOS-4515: per-database idle hold path (production runner). Read-only listing, header probe and one-off
    // backup run outside the hold; every SQLite writer (deletes, sliced incremental_vacuum, one-off VACUUM)
    // runs inside the hold and yields right after the current single delete or small slice if a run arrives.
    if (opts.whileDatabaseIdle) {
      let ageIds: string[] | null = null;
      if (!retryOnly && opts.keepDays > 0) {
        const activeCount = [...(opts.activeSessionIds?.() ?? [])].length;
        const listed = await listSessions(`select id from session where time_updated < ${cutoff} order by time_updated limit ${batch + activeCount}`);
        if (listed === "enoent") {
          hitEnoentLoop = true;
          break;
        }
        if (listed === null) {
          markOutcome(key, dbFailed, dbFailureReason);
          continue;
        }
        ageIds = listed;
      }
      let probe: ProbeReport | null = null;
      try {
        probe = await inChild<ProbeReport>(PROBE_WORKER, { file: db.file }, 30_000);
      } catch {
        probe = null;
      }
      const cutAt = existsSync(cutPath) ? Number(readFileSync(cutPath, "utf8")) || 0 : 0;
      const cutRecently = Boolean(cutAt && now - cutAt < VACUUM_RETRY_MS);
      const needsAgeDelete = !retryOnly && Boolean(ageIds && ageIds.length > 0);
      const needsCapDelete = !retryOnly && maxDbBytes > 0 && probe !== null && probe.liveBytes > maxDbBytes;
      const needsConvert = probe !== null && probe.mode === 0 && !cutRecently;
      const needsIncremental = probe !== null && probe.mode === 2 && probe.freelistBytes > 0;
      if (probe !== null && !needsAgeDelete && !needsCapDelete && !needsConvert && !needsIncremental) {
        if (!retryOnly) markOutcome(key, false, "");
        continue;
      }
      let backupReady = false;
      if (needsAgeDelete || needsCapDelete) {
        const backup = await ensureBackup(dataHome, db.file, backupDir, opts, now, log);
        if (!backup) {
          failDb("backup failed or not enough free disk");
          if (!retryOnly) markOutcome(key, dbFailed, dbFailureReason);
          continue;
        }
        if (backup === "made") result.backedUp++;
        backupReady = true;
      }
      let yielded = false;
      let hitEnoent = false;
      const work = async ({ shouldYield }: { shouldYield: () => boolean }) => {
        if (retryOnly) {
          const st = await reclaim(db.file, cutPath, agentHome, opts, now, result, log, failDb, true, shouldYield, true);
          if (st?.yielded) yielded = true;
          return;
        }
        if (ageIds && ageIds.length) {
          const batchRes = await deleteBatch(ageIds, shouldYield, backupReady);
          if (batchRes.yielded) {
            yielded = true;
            return;
          }
          if (batchRes.backupFailed) return;
        }
        if (shouldYield()) {
          yielded = true;
          return;
        }
        const reclaimState = await reclaim(db.file, cutPath, agentHome, opts, now, result, log, failDb, true, shouldYield, true);
        if (reclaimState?.yielded) {
          yielded = true;
          return;
        }
        if (reclaimState) {
          const capOut = await runCapLoop(reclaimState, shouldYield, true, backupReady);
          if (capOut.enoent) hitEnoent = true;
          if (capOut.yielded) yielded = true;
        }
      };
      let ran = await opts.whileDatabaseIdle(agentId, work);
      // BOS-4519: a database whose agent runs back to back never finds a gap. After N deferrals in a row, one bounded
      // window: new runs for it wait, the live run gets a deadline to end, the work is sliced. N = 6 is about 30 minutes
      // of 5-minute retries, so an agent with real gaps still prunes without holding anyone.
      const deferrals = opts.deferralCounts;
      const after = Math.max(1, Math.floor(opts.boundedAfterDeferrals ?? 6));
      if (ran === null && deferrals && !retryOnly && (deferrals.get(key) ?? 0) + 1 >= after) {
        log(`OpenCode session prune: ${dataHome} deferred ${(deferrals.get(key) ?? 0) + 1} times in a row; holding its new runs for one bounded clean-up`);
        ran = await opts.whileDatabaseIdle(agentId, work, { waitMs: opts.boundedWaitMs ?? 10 * 60_000, workMs: opts.boundedWorkMs ?? 2 * 60_000 });
        if (ran === null) {
          deferrals.delete(key);
          log(`OpenCode session prune: ${dataHome}'s run did not end within the bounded window; counted as a failure`);
          failDb("agent kept running; clean-up could not start after repeated deferrals");
          markOutcome(key, dbFailed, dbFailureReason);
          result.deferred++;
          result.deferredDataHomes.push(dataHome);
          continue;
        }
      }
      if (hitEnoent) {
        hitEnoentLoop = true;
        break;
      }
      if (ran !== null) deferrals?.delete(key);
      if (ran === null) {
        if (!retryOnly) deferrals?.set(key, (deferrals.get(key) ?? 0) + 1);
        result.deferred++;
        result.deferredDataHomes.push(dataHome);
        if (needsConvert) result.vacuumBlocked++;
        log(`OpenCode session prune: ${dataHome} deferred because an OpenCode run is live; retrying in ${retryLabel}`);
        continue;
      }
      if (yielded) {
        result.deferred++;
        result.deferredDataHomes.push(dataHome);
        log(`OpenCode session prune: ${dataHome} yielded to a waiting OpenCode run; resuming in ${retryLabel}`);
      }
      if (!retryOnly) markOutcome(key, dbFailed, dbFailureReason);
      continue;
    }

    if (retryOnly) {
      await reclaim(db.file, cutPath, agentHome, opts, now, result, log, failDb, true);
      continue;
    }

    // The cutoff is a number we built, so the query has nothing from outside in it.
    if (opts.keepDays > 0) {
      const activeCount = [...(opts.activeSessionIds?.() ?? [])].length;
      const ids = await listSessions(`select id from session where time_updated < ${cutoff} order by time_updated limit ${batch + activeCount}`);
      if (ids === "enoent") {
        hitEnoentLoop = true;
        break;
      }
      if (ids === null) {
        markOutcome(key, dbFailed, dbFailureReason);
        continue;
      }
      if (ids.length) {
        const batchRes = await deleteBatch(ids);
        if (batchRes.backupFailed) {
          markOutcome(key, dbFailed, dbFailureReason);
          continue;
        }
      }
    }
    const reclaimState = await reclaim(db.file, cutPath, agentHome, opts, now, result, log, failDb, true);
    if (reclaimState) {
      const capOut = await runCapLoop(reclaimState);
      if (capOut.enoent) {
        hitEnoentLoop = true;
        break;
      }
    }
    markOutcome(key, dbFailed, dbFailureReason);
  }

  // BOS-4776: the 10 GB per-database cap and the 3-day age limit do not stop several databases together exceeding
  // 35 GB. After those passes, add every database up; when the total is over, delete the oldest sessions across all
  // databases first (never one in use or touched in the last 24 hours), trimming to about 90% of the limit. This uses
  // the same idle hold, bounded window, backup check and space reclaim as the per-database clean-up.
  if (totalMaxBytes > 0 && !retryOnly && !hitEnoentLoop) {
    type TotalSession = { id: string; time_updated: number };
    type TotalState = {
      dataHome: string;
      file: string;
      key: string;
      agentId: string | null;
      agentHome: boolean;
      env: NodeJS.ProcessEnv;
      cutPath: string;
      fileBytes: number;
      physicalBytes: number;
      liveBytes: number;
      freelistBytes: number;
      backupReady: boolean;
      included: boolean;
      failed: boolean;
      blocked: boolean;
      deletable: boolean;
      eligible: TotalSession[] | null;
      exhausted: boolean;
      noMore: boolean;
    };
    const paths: Array<{ dataHome: string; file: string; key: string; size: number; physical: number }> = [];
    for (const dataHome of opts.dataHomes) {
      const db = databaseFile(dataHome, opts.agentsRoot);
      if (!db || "refused" in db) continue;
      let size = 0;
      let physical = 0;
      try {
        size = dbFileSize(db.file);
        physical = readDiskBytes(db.file);
      } catch {
        continue;
      }
      paths.push({ dataHome, file: db.file, key: backupKey(dataHome), size, physical });
    }
    const states: TotalState[] = [];
    const failState = (s: TotalState, reason: string) => {
      if (s.failed) return;
      s.failed = true;
      s.included = false;
      failedKeys.add(s.key);
      result.failed++;
      markOutcome(s.key, true, reason);
      log(`OpenCode session prune: total-limit clean-up failed in ${s.dataHome}: ${sanitizeFailureReason(reason)}`);
    };
    for (const p of paths) {
      let probe: ProbeReport | null = null;
      try {
        probe = await inChild<ProbeReport>(PROBE_WORKER, { file: p.file }, 30_000);
      } catch {
        probe = null;
      }
      const agentId = agentIdFor(p.dataHome, opts.agentsRoot);
      const alreadyFailed = failedKeys.has(p.key);
      const s: TotalState = {
        dataHome: p.dataHome,
        file: p.file,
        key: p.key,
        agentId,
        agentHome: agentId !== null,
        env: opencodeEnvFor(opts.env ?? process.env, p.dataHome, configHome),
        cutPath: path.join(backupDir, `${p.key}.vacuum-cut`),
        fileBytes: p.size,
        physicalBytes: p.physical,
        liveBytes: probe ? probe.liveBytes : 0,
        freelistBytes: probe ? probe.freelistBytes : 0,
        backupReady: false,
        // An unreadable database is left out of the total the other databases must make up for (security review).
        included: probe !== null && !alreadyFailed,
        failed: alreadyFailed,
        blocked: false,
        deletable: !opts.onlyDataHomes || opts.onlyDataHomes.has(p.dataHome),
        eligible: null,
        exhausted: false,
        noMore: false,
      };
      if (probe === null && !alreadyFailed) failState(s, "couldn't read database for the total limit");
      states.push(s);
    }
    const minCutoff = Math.floor(now - Math.max(0, opts.totalMinAgeMs ?? DEFAULT_TOTAL_MIN_AGE_MS));
    const trimTarget = Math.max(0, Math.floor(opts.totalTrimTargetBytes ?? totalMaxBytes * DEFAULT_TOTAL_TRIM_TARGET_RATIO));
    const maxTotalBatches = Math.max(1, Math.floor(opts.maxTotalBatches ?? DEFAULT_MAX_TOTAL_BATCHES));
    const maxTotalMs = Math.max(1_000, Math.floor(opts.maxTotalMs ?? DEFAULT_MAX_TOTAL_MS));
    const totalStarted = Date.now();
    // Real disk use, each database counted at most up to its per-database cap when that cap is on: one oversized
    // file cannot push the other agents out, and an unreadable/failed database is left out entirely.
    const counted = (s: TotalState, bytes: number) => {
      if (!s.included || s.failed) return 0;
      return maxDbBytes > 0 ? Math.min(bytes, maxDbBytes) : bytes;
    };
    const sumCounted = () => states.reduce((sum, s) => sum + counted(s, s.physicalBytes), 0);
    const sumLiveCounted = () => states.reduce((sum, s) => sum + counted(s, s.liveBytes), 0);
    const initialTotal = sumCounted();
    if (initialTotal > totalMaxBytes) {
      let totalDeleted = 0;
      let hitEnoentTotal = false;

      const listEligible = async (
        s: TotalState,
        active: Set<string>,
        markFailure: boolean,
      ): Promise<"enoent" | { rows: TotalSession[]; exhausted: boolean } | null> => {
        const queryLimit = batch + active.size;
        const listed = await run(bin, ["db", `select id, time_updated from session where time_updated < ${minCutoff} order by time_updated limit ${queryLimit}`, "--format", "json"], s.env, cwd);
        if (listed.code === 127) return "enoent"; // no OpenCode on this runner: nothing of ours wrote these
        if (listed.code !== 0) {
          const msg = listed.stderr.trim().slice(0, 300);
          log(`OpenCode session prune: couldn't list sessions for the total limit in ${s.dataHome}: ${msg}`);
          if (markFailure) failState(s, msg ? `couldn't list sessions: ${msg}` : "couldn't list sessions");
          return null;
        }
        try {
          const raw = JSON.parse(listed.stdout.trim() || "[]") as Array<{ id?: unknown; time_updated?: unknown }>;
          const rows = raw
            .map((r) => ({ id: String(r.id ?? ""), time_updated: Number(r.time_updated) }))
            .filter((r) => SESSION_ID.test(r.id) && Number.isFinite(r.time_updated) && r.time_updated < minCutoff && !active.has(r.id))
            .sort((a, b) => a.time_updated - b.time_updated || a.id.localeCompare(b.id))
            .slice(0, batch);
          return { rows, exhausted: raw.length < queryLimit };
        } catch {
          log(`OpenCode session prune: unexpected output listing sessions for the total limit in ${s.dataHome}`);
          if (markFailure) failState(s, "unexpected output listing sessions");
          return null;
        }
      };

      for (let round = 0; round < maxTotalBatches && Date.now() - totalStarted < maxTotalMs; round++) {
        if (sumCounted() <= trimTarget || sumLiveCounted() <= trimTarget) break;
        const active = new Set(opts.activeSessionIds?.() ?? []);
        let orderUnknown = false;
        for (const s of states) {
          if (!s.included || s.failed || s.blocked || s.noMore) continue;
          if (s.eligible !== null && s.eligible.length === 0) {
            if (s.exhausted) {
              s.noMore = true;
              continue;
            }
            s.eligible = null;
          }
          if (s.eligible === null) {
            const listed = await listEligible(s, active, s.deletable);
            if (listed === "enoent") {
              hitEnoentTotal = true;
              break;
            }
            if (listed === null) {
              // A database outside this targeted retry couldn't be listed, so we can't prove we're taking the oldest.
              if (!s.deletable) orderUnknown = true;
              continue;
            }
            s.eligible = listed.rows;
            s.exhausted = listed.exhausted;
            if (!listed.rows.length && listed.exhausted) s.noMore = true;
          }
        }
        if (hitEnoentTotal || orderUnknown) break;

        const pool: Array<{ s: TotalState; e: TotalSession }> = [];
        for (const s of states) {
          if (!s.included || s.failed || s.blocked || s.noMore) continue;
          for (const e of s.eligible ?? []) pool.push({ s, e });
        }
        if (!pool.length) break;
        pool.sort((a, b) => a.e.time_updated - b.e.time_updated || a.s.dataHome.localeCompare(b.s.dataHome) || a.e.id.localeCompare(b.e.id));
        const selected: Array<{ s: TotalState; e: TotalSession }> = [];
        for (const item of pool) {
          if (selected.length >= batch) break;
          // On a targeted retry, only deferred databases may be trimmed: never take a newer session from them while
          // an older one sits in a database outside the retry (security review).
          if (!item.s.deletable) break;
          selected.push(item);
        }
        if (!selected.length) break;
        const groups = new Map<TotalState, TotalSession[]>();
        for (const { s, e } of selected) {
          if (!groups.has(s)) groups.set(s, []);
          groups.get(s)!.push(e);
        }
        for (const [s, entries] of groups) {
          const ids = new Set(entries.map((e) => e.id));
          s.eligible = (s.eligible ?? []).filter((x) => !ids.has(x.id));
        }

        for (const [target, entries] of groups) {
          if (hitEnoentTotal) break;
          if (target.failed || target.blocked) continue;
          if (!target.backupReady) {
            const backup = await ensureBackup(target.dataHome, target.file, backupDir, opts, now, log);
            if (!backup) {
              failState(target, "backup failed or not enough free disk");
              continue;
            }
            if (backup === "made") result.backedUp++;
            target.backupReady = true;
          }
          const failChosen = (reason: string) => failState(target, reason);
          let deletedHere = 0;
          let yielded = false;
          const runRound = async ({ shouldYield }: { shouldYield: () => boolean }): Promise<void> => {
            for (const e of entries) {
              if (shouldYield()) {
                yielded = true;
                return;
              }
              if (new Set(opts.activeSessionIds?.() ?? []).has(e.id)) continue;
              const r = await run(bin, ["session", "delete", e.id], target.env, cwd);
              if (r.code === 127) {
                hitEnoentTotal = true;
                return;
              }
              if (r.code !== 0) {
                const msg = r.stderr.trim().slice(0, 300);
                log(`OpenCode session prune: couldn't delete ${e.id} in ${target.dataHome}: ${msg}`);
                failChosen(`couldn't delete ${e.id}: ${msg}`);
                return;
              }
              result.deleted++;
              deletedHere++;
            }
            if (shouldYield()) {
              yielded = true;
              return;
            }
            const st = await reclaim(target.file, target.cutPath, target.agentHome, opts, now, result, log, failChosen, true, shouldYield, Boolean(opts.whileDatabaseIdle));
            if (st) {
              target.fileBytes = st.fileBytes;
              target.liveBytes = st.liveBytes;
              target.freelistBytes = st.freelistBytes;
              if (st.yielded) yielded = true;
            } else {
              try {
                target.fileBytes = dbFileSize(target.file);
              } catch {
                /* the file is gone */
              }
            }
            try {
              target.physicalBytes = readDiskBytes(target.file);
            } catch {
              /* the file is gone */
            }
          };
          if (opts.whileDatabaseIdle) {
            const deferrals = opts.deferralCounts;
            const after = Math.max(1, Math.floor(opts.boundedAfterDeferrals ?? 6));
            let ran = await opts.whileDatabaseIdle(target.agentId, runRound);
            if (ran === null && deferrals && (deferrals.get(target.key) ?? 0) + 1 >= after) {
              log(`OpenCode session prune: ${target.dataHome} deferred ${(deferrals.get(target.key) ?? 0) + 1} times in a row; holding its new runs for one bounded clean-up of the total limit`);
              ran = await opts.whileDatabaseIdle(target.agentId, runRound, { waitMs: opts.boundedWaitMs ?? 10 * 60_000, workMs: opts.boundedWorkMs ?? 2 * 60_000 });
              if (ran === null) {
                deferrals.delete(target.key);
                log(`OpenCode session prune: ${target.dataHome}'s run did not end within the bounded window; counted as a failure`);
                failChosen("agent kept running; clean-up could not start after repeated deferrals");
                result.deferred++;
                result.deferredDataHomes.push(target.dataHome);
                target.blocked = true;
              }
            }
            if (ran === null && !target.blocked) {
              deferrals?.set(target.key, (deferrals.get(target.key) ?? 0) + 1);
              result.deferred++;
              result.deferredDataHomes.push(target.dataHome);
              log(`OpenCode session prune: ${target.dataHome} deferred because an OpenCode run is live; retrying in ${retryLabel}`);
              target.blocked = true;
            } else if (ran !== null) {
              deferrals?.delete(target.key);
            }
          } else {
            await runRound({ shouldYield: () => false });
          }
          totalDeleted += deletedHere;
          if (yielded) {
            result.deferred++;
            result.deferredDataHomes.push(target.dataHome);
            target.blocked = true;
            log(`OpenCode session prune: ${target.dataHome} yielded to a waiting OpenCode run while trimming the total limit; resuming in ${retryLabel}`);
          }
          if (hitEnoentTotal) break;
        }
      }
      if (totalDeleted > 0) {
        log(`OpenCode session prune: all databases held ${gib(initialTotal)} together (limit ${gib(totalMaxBytes)}); deleted ${totalDeleted} oldest session(s) across them (now ${gib(sumCounted())} on disk, ${gib(sumLiveCounted())} live)`);
      } else if (!hitEnoentTotal) {
        log(`OpenCode session prune: all databases hold ${gib(sumCounted())} together (limit ${gib(totalMaxBytes)}); no session was old or idle enough to delete`);
      }
    }
  }
  if (!retryOnly && opts.failureCounts) {
    for (const [key, outcome] of outcomes) {
      if (outcome.failed) {
        const prev = opts.failureCounts.get(key)?.count ?? 0;
        opts.failureCounts.set(key, { count: prev + 1, reason: outcome.reason });
      } else {
        opts.failureCounts.delete(key);
      }
    }
  }
  if (hitEnoentLoop) return result;
  if (!retryOnly && !opts.onlyDataHomes && opts.failureCounts) {
    for (const k of [...opts.failureCounts.keys()]) {
      if (!seenKeys.has(k)) opts.failureCounts.delete(k);
    }
    for (const k of [...(opts.deferralCounts?.keys() ?? [])]) {
      if (!seenKeys.has(k)) opts.deferralCounts?.delete(k);
    }
  }
  if (result.vacuumBlocked > 0 || result.deferred > 0) {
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
  yielded?: boolean;
}

/** Gives freed pages back to the disk: bounded incremental_vacuum slices on a converted database, the one-off conversion when idle. */
async function reclaim(
  file: string,
  cutPath: string,
  agentHome: boolean,
  opts: OpencodePruneOptions,
  now: number,
  result: OpencodePruneResult,
  log: (m: string) => void,
  failDb: (reason: string) => void,
  tryConvert: boolean,
  shouldYield?: () => boolean,
  alreadyHeld = false,
): Promise<ReclaimState | null> {
  const stepPages = Math.max(1, Math.floor(opts.stepPages ?? 2000));
  const maxSteps = Math.max(1, Math.floor(opts.maxSteps ?? DEFAULT_MAX_STEPS));
  const sliceSteps = Math.max(1, Math.min(maxSteps, Math.floor(opts.vacuumSliceSteps ?? DEFAULT_VACUUM_SLICE_STEPS)));
  const incTimeoutMs = Math.max(1_000, Math.floor(opts.incrementalTimeoutMs ?? DEFAULT_INCREMENTAL_TIMEOUT_MS));
  const retryDelayMs = Math.max(1_000, Math.floor(opts.vacuumRetryDelayMs ?? DEFAULT_VACUUM_RETRY_DELAY_MS));
  try {
    let totalSteps = 0;
    let last: VacuumReport | null = null;
    while (totalSteps < maxSteps) {
      if (shouldYield?.()) {
        return {
          mode: last?.mode ?? 2,
          fileBytes: dbFileSize(file),
          liveBytes: last?.liveBytes ?? 0,
          freelistBytes: last?.freelistBytes ?? 0,
          vacuumBlocked: false,
          yielded: true,
        };
      }
      const r = await vacuumInChild(file, false, stepPages, Math.min(sliceSteps, maxSteps - totalSteps), incTimeoutMs);
      result.reclaimedBytes += Math.max(0, r.freedBytes);
      last = r;
      totalSteps += r.steps;
      if (r.mode !== 2 || r.steps === 0 || r.freelistBytes === 0) break;
    }
    const r = last!;
    const state: ReclaimState = {
      mode: r.mode,
      fileBytes: dbFileSize(file),
      liveBytes: r.liveBytes,
      freelistBytes: r.freelistBytes,
      vacuumBlocked: false,
    };
    if (r.mode !== 0 || (!alreadyHeld && !opts.whileOpencodeIdle) || !tryConvert) return state;
    if (shouldYield?.()) return { ...state, yielded: true };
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
      done = alreadyHeld
        ? await vacuumInChild(file, true, stepPages, maxSteps, cap)
        : await opts.whileOpencodeIdle!(() => vacuumInChild(file, true, stepPages, maxSteps, cap));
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
      log(`OpenCode session prune: VACUUM of ${file} (${gib(size)}) deferred because ${agentHome ? "that agent has an OpenCode run live" : "an OpenCode run is live"}; retrying in ${retryLabel}`);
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
