// Keeps whole-suite vitest runs at the merge gate. Every package's vitest config calls guardVitest(), so it covers
// `pnpm test`, `pnpm --filter X test`, `vitest run` and `vitest related`, however they are started.
// Inside an agent session (CLAUDECODE, or BOSSMAN_AGENT_SESSION from the runner; the same test check-all.sh uses):
//  - a run with no test file named, or `vitest related` over app.ts / main.ts / mcp.ts, is refused (exit 2);
//  - a small run (`vitest run` with 1 to 3 test files named by path) goes the quick lane: it runs at once in one of
//    LIGHT_PLACES places of its own, one worker, under a 3 GB memory ceiling, when the runner has room (BOS-1608, below);
//  - any other run that names test files is re-run inside the merge gate's check line (check-all.sh waits for the slot),
//    so it queues behind gate runs; it first says why and how to run now. BOSSMAN_VITEST_NO_SLOT=1 skips every limit.
// The merge gate (BOSSMAN_MERGE_CHECK), check-all.sh / check-quick.sh's own runs (BOSSMAN_CHECK_CHILD), CHECK_ALL_FORCE=1 and humans are unaffected.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cgroupFreeMemory } from "./check-threads.mjs";

// The quick lane (BOS-1608, BOS-4045). Before it, a reviewer's one-file run waited behind every merge check (30 to 50 min
// each) and agents gave up, so reviews were approved without the tests running. What the check line protects is the runner's
// memory: measured 9 Dec on a 9 GiB runner with 1 worker (check-mem-guard.mjs), hot-path-budget.test.ts peaked at 1424 MB
// (1.4 GiB) and health.test.ts (4 fresh PGlite DBs) at 1830 MB (1.8 GiB); apps/server/vitest.config.ts measures ~1.5 GB at
// 1 worker. A full check on a large runner peaks at about 4.5 GB. So a small run may skip the line when free memory covers
// LIGHT_LIMIT_SHARE (20%) of the runner's memory limit, floored at LIGHT_MIN_NEED_BYTES (1.5 GB peak + 0.5 GB margin = 2.0 GB,
// never pushing any runner OOM) and capped at LIGHT_MAX_NEED_BYTES (6.5 GB: one run + one full check's peak), with at most
// LIGHT_PLACES such runs at once (flock places beside the check lock, so a crashed run frees its place). One worker
// (BOSSMAN_TEST_WORKERS / BOSSMAN_CHECK_THREADS) and the same memory guard check-all uses, at LIGHT_CEILING_MB, keep one run
// inside what was measured. Names must be existing test files: a bare word is a filter that can match hundreds of files.
const GB = 1024 ** 3;
export const LIGHT_MAX_FILES = 3;
export const LIGHT_PLACES = 2;
export const LIGHT_CEILING_MB = 3072;
export const LIGHT_RUN_PEAK_BYTES = 1.5 * GB;
export const LIGHT_MARGIN_BYTES = 0.5 * GB;
export const LIGHT_MIN_NEED_BYTES = LIGHT_RUN_PEAK_BYTES + LIGHT_MARGIN_BYTES; // 2.0 GiB floor
export const LIGHT_CHECK_PEAK_BYTES = 4.5 * GB;
export const LIGHT_MAX_NEED_BYTES = LIGHT_MIN_NEED_BYTES + LIGHT_CHECK_PEAK_BYTES; // 6.5 GiB ceiling
export const LIGHT_LIMIT_SHARE = 0.2;
export const LIGHT_NEED_BYTES = LIGHT_MAX_NEED_BYTES; // upper bound / fallback when runner limit is unknown
const LIGHT_WAIT_SECONDS = 300; // both places busy: wait this long (quick runs take a minute or two), then join the line
const LIGHT_BUSY = 211; // the place script's "taken" exit; 212 = no flock here
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

export const REFUSAL =
  "Run the test files your change touches, or scripts/check-quick.sh; the merge gate runs the full suite. (CHECK_ALL_FORCE=1 overrides if the CEO asked for a full run.)";

const COMMANDS = new Set(["run", "watch", "dev", "related", "list", "bench", "init", "typecheck"]);
// Options that take a separate value, so the value is not mistaken for a test file.
const VALUE_FLAGS = new Set([
  "-c", "--config", "-r", "--root", "--dir", "--project", "--reporter", "--outputFile", "--pool", "--maxWorkers",
  "--minWorkers", "--testTimeout", "--hookTimeout", "-t", "--testNamePattern", "--environment", "--shard", "--mode",
  "--browser", "--exclude", "--retry", "--sequence", "--logHeapUsage",
]);
// Flags that select which tests run: two waiting runs differing in any of these must not replace each other
// (e.g. scripts/check-guards.sh runs owner-figures and claim-wording on the same file with different -t filters).
const SELECT_VALUE_FLAGS = new Map([
  ["-t", "-t"],
  ["--testNamePattern", "-t"],
  ["-c", "-c"],
  ["--config", "-c"],
  ["-r", "-r"],
  ["--root", "-r"],
  ["--dir", "--dir"],
  ["--project", "--project"],
  ["--shard", "--shard"],
  ["--exclude", "--exclude"],
  ["--mode", "--mode"],
  ["--environment", "--environment"],
  ["--browser", "--browser"],
]);
const SLOT_KEY_MAX = 160;

export function isAgentSession(env = process.env) {
  return !env.BOSSMAN_CHECK_CHILD && !env.BOSSMAN_MERGE_CHECK && !env.CHECK_ALL_FORCE && !!(env.CLAUDECODE || env.BOSSMAN_AGENT_SESSION);
}

// args: what follows `vitest` on the command line. Returns { command, files, changed, info }.
export function parseArgs(args) {
  const positionals = [];
  let changed = false;
  let info = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h" || a === "--version" || a === "-v") info = true;
    if (a.startsWith("-")) {
      if (a === "--changed" || a.startsWith("--changed=")) changed = true;
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    positionals.push(a);
  }
  let command;
  if (positionals.length && COMMANDS.has(positionals[0])) command = positionals.shift();
  return { command, files: positionals, changed, info };
}

// "allow" | "refuse" | "slot"
export function decide(args, env = process.env) {
  if (!isAgentSession(env) || env.BOSSMAN_VITEST_LIGHT) return "allow";
  const { command, files, changed, info } = parseArgs(args);
  if (info) return "allow";
  if (command && !["run", "watch", "dev", "related"].includes(command)) return "allow";
  if (command === "related") {
    if (files.some((f) => /(^|\/)(app|main|mcp)\.ts$/.test(f))) return "refuse";
    return files.length ? (env.BOSSMAN_VITEST_NO_SLOT ? "allow" : "slot") : "refuse";
  }
  if (!files.length && !changed) return "refuse";
  return env.BOSSMAN_VITEST_NO_SLOT ? "allow" : "slot";
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function slotCommand(cwd, nodePath, script, args) {
  return `cd ${q(cwd)} && ${q(nodePath)} ${q(script)} ${args.map(q).join(" ")}`;
}

function physicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const cleanPart = (s) => String(s).replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();

// Queue dedupe key (CHECK_ALL_FOLDER) for a vitest run in `cwd` (BOS-4057).
// check-all.sh changes to the repo root before calling check-slot.sh, so without a per-command CHECK_ALL_FOLDER every
// waiting vitest or check-guards.sh run from the same checkout shared the repo root and replaced each other.
// Keep the value single-line with no leading/trailing whitespace: check-slot.sh reads line 1 with `read -r` (which strips
// outer IFS whitespace) and writes `folder=$FOLDER` as one line in slotlog.
export function slotFolder(cwd, args) {
  const base = physicalPath(cwd);
  const { command, files } = parseArgs(args);
  const cmd = command ?? (args.includes("--run") ? "run" : "vitest");
  const normFiles = [...new Set(files.map((f) => (f ? relative(base, resolve(base, f)) || "." : "")))].sort();
  const selects = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--changed" || a.startsWith("--changed=")) {
      selects.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq === -1 ? a : a.slice(0, eq);
    const canon = SELECT_VALUE_FLAGS.get(flag);
    if (canon) {
      const val = eq === -1 ? (i + 1 < args.length ? args[++i] : "") : a.slice(eq + 1);
      selects.push(`${canon}=${val}`);
      continue;
    }
    if (eq === -1 && VALUE_FLAGS.has(a)) i++;
  }
  const normSelects = [...new Set(selects)].sort();
  const safeBase = cleanPart(base);
  const rawParts = [cmd, ...normFiles, ...normSelects];
  const label = rawParts.map(cleanPart).filter(Boolean).join(" ");
  const hash = createHash("sha256").update(JSON.stringify([base, cmd, normFiles, normSelects])).digest("hex").slice(0, 12);
  const lossy = safeBase !== base || rawParts.some((p) => p === "" || cleanPart(p) !== p || p.includes(" "));
  if (label.length > SLOT_KEY_MAX) return `${safeBase}::${label.slice(0, 120).trimEnd()}...#${hash}`;
  return lossy ? `${safeBase}::${label}#${hash}` : `${safeBase}::${label}`;
}

// Why a "slot" run can't take the quick lane, or "" when it can. isFile is injectable for the tests.
export function lightBlocker(args, cwd = process.cwd(), isFile = (p) => existsSync(p) && statSync(p).isFile()) {
  const { command, files, changed } = parseArgs(args);
  if (command && command !== "run") return `\`vitest ${command}\` is not a one-off run of named files`;
  if (changed) return "--changed can pick up any number of files";
  if (args.some((a) => /^--(maxWorkers|minWorkers|fileParallelism)\b/.test(a))) return "it sets its own worker count (the quick lane runs one worker)";
  if (files.length > LIGHT_MAX_FILES) return `it names ${files.length} files (the quick lane takes ${LIGHT_MAX_FILES} at most)`;
  const bad = files.find((f) => !TEST_FILE.test(f) || !isFile(resolve(cwd, f)));
  if (bad !== undefined) return `"${bad}" is not a test file path from this folder (a bare word is a filter that can match many files)`;
  return "";
}

function read(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

// Bytes the cgroup memory limit allows (cgroup v2 memory.max, or v1 memory.limit_in_bytes); undefined when unlimited or unknown.
export function cgroupMemoryLimit(readFile = read) {
  const num = (s) => (s !== undefined && /^\s*\d+\s*$/.test(s) ? Number(s) : undefined);
  const limit = num(readFile("/sys/fs/cgroup/memory.max")) ?? num(readFile("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
  // Unlimited shows as "max" (v2) or a huge number (v1).
  return limit !== undefined && limit > 0 && limit < 2 ** 60 ? limit : undefined;
}

// Runner memory limit for sizing the quick lane: the cgroup's limit, else the machine's RAM.
// BOSSMAN_CHECK_MEMORY_LIMIT (bytes) pins it for tests, like BOSSMAN_CHECK_FREE_MEMORY.
export function memoryLimitBytes(env = process.env, readFile = read, hostMem = totalmem) {
  if (/^\s*\d{1,15}\s*$/.test(env.BOSSMAN_CHECK_MEMORY_LIMIT ?? "")) {
    const pinned = Number(env.BOSSMAN_CHECK_MEMORY_LIMIT);
    if (pinned > 0) return pinned;
  }
  return cgroupMemoryLimit(readFile) ?? hostMem();
}

// Free memory required to open the quick lane for a runner with `limitBytes`: 20% of the runner's limit, clamped between
// one run's measured peak + margin (LIGHT_MIN_NEED_BYTES) and one run + a full check's peak (LIGHT_MAX_NEED_BYTES).
export function lightNeedBytes(limitBytes) {
  if (typeof limitBytes !== "number" || !Number.isFinite(limitBytes) || limitBytes <= 0) return LIGHT_MAX_NEED_BYTES;
  return Math.min(LIGHT_MAX_NEED_BYTES, Math.max(LIGHT_MIN_NEED_BYTES, Math.round(limitBytes * LIGHT_LIMIT_SHARE)));
}

// Free memory for the quick lane: the cgroup's (what the runner's limit still allows), else the machine's.
// BOSSMAN_CHECK_FREE_MEMORY (bytes) pins it, as for check-threads.mjs.
export function freeBytes(env = process.env) {
  if (/^\s*\d{1,15}\s*$/.test(env.BOSSMAN_CHECK_FREE_MEMORY ?? "")) return Number(env.BOSSMAN_CHECK_FREE_MEMORY);
  return cgroupFreeMemory() ?? freemem();
}

const gb = (b) => (b / GB).toFixed(1);

// Runs "$@" holding place $1 (flock -n on fd 9, inherited by vitest's workers so the place is held until they all end), under
// the memory guard $2. Exits LIGHT_BUSY when the place is taken, 212 when there is no flock, else the command's status.
const PLACE_SCRIPT = `command -v flock >/dev/null || exit 212
exec 9>"$1" || exit 212
flock -n 9 || exit ${LIGHT_BUSY}
guard=$2; shift 2
node "$guard" "$$" ${LIGHT_CEILING_MB} 9>&- &
exec "$@"`;

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The quick lane: returns the run's exit status, or a reason it could not run there.
function runLight(argv, args, env, say) {
  const free = freeBytes(env);
  const limit = memoryLimitBytes(env);
  const need = lightNeedBytes(limit);
  if (free < need) {
    const detail =
      need <= LIGHT_MIN_NEED_BYTES
        ? `one run's ${gb(LIGHT_RUN_PEAK_BYTES)} GB peak plus ${gb(LIGHT_MARGIN_BYTES)} GB margin`
        : `${Math.round(LIGHT_LIMIT_SHARE * 100)}% of the runner's ${gb(limit)} GB limit, capped at ${gb(LIGHT_MAX_NEED_BYTES)} GB`;
    return { why: `the runner has ${gb(free)} GB free and a quick run needs ${gb(need)} GB (${detail})` };
  }
  const lock = env.CHECK_ALL_LOCK || "/tmp/bossman-check-all";
  const guard = join(dirname(fileURLToPath(import.meta.url)), "check-mem-guard.mjs");
  const childEnv = { ...env, BOSSMAN_VITEST_LIGHT: "1", BOSSMAN_TEST_WORKERS: "1", BOSSMAN_CHECK_THREADS: "1" };
  const began = Date.now();
  let lastSaid = 0;
  for (;;) {
    for (let k = 1; k <= LIGHT_PLACES; k++) {
      const r = spawnSync("bash", ["-c", PLACE_SCRIPT, "vitest-light", `${lock}.light.${k}`, guard, process.execPath, argv[1], ...args], {
        stdio: "inherit",
        env: childEnv,
      });
      if (r.status === 212) return { why: "this machine has no flock" };
      if (r.status === LIGHT_BUSY) continue;
      return { status: r.status ?? 1 };
    }
    const waited = (Date.now() - began) / 1000;
    // BOSSMAN_VITEST_LIGHT_WAIT (seconds) shortens the wait for the tests.
    const limit = /^\d{1,5}$/.test(env.BOSSMAN_VITEST_LIGHT_WAIT ?? "") ? Number(env.BOSSMAN_VITEST_LIGHT_WAIT) : LIGHT_WAIT_SECONDS;
    if (waited >= limit) return { why: `both quick-run places stayed busy for ${Math.round(waited)} s` };
    if (Date.now() - lastSaid >= 15_000) {
      say(`vitest-guard: both quick-run places are busy (other agents' one-file runs, a minute or two each); waiting for one, up to ${LIGHT_WAIT_SECONDS / 60} min`);
      lastSaid = Date.now();
    }
    sleepMs(2000);
  }
}

export const lineBanner = (why) =>
  `vitest-guard: this run waits in the merge gate's check line because ${why}. ` +
  "Merge checks go first and take 30 to 50 min each; a progress line (\"check-all: waiting for a free check slot (place N of M)\") follows every 30 s. " +
  "A second waiting run of the same command in this folder replaces this one. " +
  `To run now instead: name at most ${LIGHT_MAX_FILES} test files by path, e.g. \`npx vitest run test/foo.test.ts\` from the package folder (CLAUDE.md, "Running one test file").`;

export function guardVitest(argv = process.argv, env = process.env) {
  // Only the vitest command line itself: its workers and other tools that load the config are left alone.
  if (!/^vitest(\.m?js)?$/.test(basename(argv[1] ?? ""))) return;
  const args = argv.slice(2);
  const verdict = decide(args, env);
  if (verdict === "refuse") {
    process.stderr.write(`${REFUSAL}\n`);
    process.exit(2);
  }
  if (verdict === "slot") {
    const say = (line) => process.stderr.write(`${line}\n`);
    let why = lightBlocker(args);
    if (!why) {
      const light = runLight(argv, args, env, say);
      if (light.status !== undefined) process.exit(light.status);
      why = light.why;
    }
    say(lineBanner(why));
    const checkAll = join(dirname(fileURLToPath(import.meta.url)), "check-all.sh");
    const cwd = process.cwd();
    const r = spawnSync("bash", [checkAll], {
      stdio: "inherit",
      env: {
        ...env,
        BOSSMAN_CHECK_CHILD: "1",
        CHECK_ALL_FOLDER: env.CHECK_ALL_FOLDER || slotFolder(cwd, args),
        CHECK_ALL_SLOT_COMMAND: slotCommand(cwd, process.execPath, argv[1], args),
      },
    });
    process.exit(r.status ?? 1);
  }
}
