// How much CPU a check used, and how busy the machine was beside it (BOS-3507).
// usage: node check-cpu-report.mjs start <pid>            prints "<epoch ms> <container CPU-seconds | -> <own CPU-seconds | ->" to keep
//        node check-cpu-report.mjs report <start> <pid>   prints one log line, "check-all: cpu: ..."
// Why: on 4 Dec a quick check that takes 2 to 5 minutes alone took 25 to 30 with the host loaded, and nothing in the log said who
// used the CPU. "This check" is the CPU time of every process <pid> (the check's shell) started and waited for; "the rest of this
// container" is the container's own CPU counter minus that, so it is agent sessions, other checks and everything else in it.
// Works on any Docker host: a missing file leaves its words out (or says "unknown"); it never fails and always exits 0.
// BOSSMAN_CGROUP_DIR points at another folder (the tests use a made-up one); BOSSMAN_PROC_DIR likewise for /proc.
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TICKS = 100; // /proc/<pid>/stat times are in clock ticks; the kernel's USER_HZ is 100 on every Linux build we run on

const read = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};

/** CPU-seconds the whole container (cgroup) has used so far; undefined when the counter can't be read. */
export function cgroupCpuSeconds(dir = process.env.BOSSMAN_CGROUP_DIR || "/sys/fs/cgroup", readFile = read) {
  const v2 = /^usage_usec (\d+)$/m.exec(readFile(path.join(dir, "cpu.stat")) ?? "");
  if (v2) return Number(v2[1]) / 1e6;
  for (const sub of ["cpuacct", "cpu,cpuacct", "cpu"]) {
    const v1 = (readFile(path.join(dir, sub, "cpuacct.usage")) ?? "").trim();
    if (/^\d+$/.test(v1)) return Number(v1) / 1e9;
  }
  return undefined;
}

/** CPU-seconds used by the children (and their children) the process has finished and waited for; undefined when unreadable. */
export function childCpuSeconds(pid, procDir = process.env.BOSSMAN_PROC_DIR || "/proc", readFile = read) {
  const s = readFile(path.join(procDir, String(pid), "stat"));
  if (!s) return undefined;
  const rest = s.slice(s.lastIndexOf(")") + 2).split(" "); // after "(comm) ": field 3 (state) is rest[0]
  const cu = Number(rest[13]), cs = Number(rest[14]); // fields 16 and 17: cutime and cstime
  return Number.isFinite(cu) && Number.isFinite(cs) ? (cu + cs) / TICKS : undefined;
}

/** "some avg60" and "avg300" CPU pressure, in percent: the share of the time at least one task was waiting for a CPU. */
export function cpuPressure(dir = process.env.BOSSMAN_CGROUP_DIR || "/sys/fs/cgroup", procDir = process.env.BOSSMAN_PROC_DIR || "/proc", readFile = read) {
  const text = readFile(path.join(dir, "cpu.pressure")) ?? readFile(path.join(procDir, "pressure", "cpu")) ?? "";
  const line = /^some .*$/m.exec(text)?.[0] ?? "";
  const num = (k) => {
    const m = new RegExp(`${k}=([0-9.]+)`).exec(line);
    return m ? Number(m[1]) : undefined;
  };
  return { m1: num("avg60"), m5: num("avg300") };
}

const load1 = (procDir, readFile) => {
  const first = /^\s*(\d+(?:\.\d+)?)\s/.exec(readFile(path.join(procDir, "loadavg")) ?? "")?.[1];
  return first === undefined ? undefined : Number(first);
};

const fmt = (n, digits = 1) => (Math.round(n * 10 ** digits) / 10 ** digits).toString();
const dur = (s) => (s >= 90 ? `${fmt(s / 60)} min` : `${Math.round(s)} s`);

/** The "start" text: wall clock in ms, then the container's and this check's CPU-seconds ("-" when unknown). */
export function startText(pid, now = Date.now(), dir, procDir, readFile = read) {
  const c = cgroupCpuSeconds(dir, readFile), o = childCpuSeconds(pid, procDir, readFile);
  return `${now} ${c === undefined ? "-" : c} ${o === undefined ? "-" : o}`;
}

/**
 * The log line. `start` is what startText printed. All numbers are plain facts from the counters; when a counter is missing the
 * clause that needs it is left out, so a host without cgroup files still gets the check's own figure.
 */
export function reportLine({ start, pid, now = Date.now(), env = process.env, cores = availableParallelism(), dir, procDir, readFile = read }) {
  const [t0, c0, o0] = String(start ?? "").trim().split(/\s+/).map((v) => (v === "-" || v === undefined ? NaN : Number(v)));
  const c1 = cgroupCpuSeconds(dir, readFile), o1 = childCpuSeconds(pid, procDir, readFile);
  const wall = Number.isFinite(t0) ? Math.max(0, (now - t0) / 1000) : undefined;
  if (!wall || wall < 1 || o1 === undefined || !Number.isFinite(o0)) return "check-all: cpu: unknown (the machine's CPU counters could not be read)";
  const own = Math.max(0, o1 - o0);
  const budget = /^\d{1,4}$/.test(env.BOSSMAN_CHECK_THREADS ?? "") ? `, thread budget ${env.BOSSMAN_CHECK_THREADS}` : "";
  const parts = [`this check used ${fmt(own, 0)} CPU-s in ${dur(wall)} (${fmt(own / wall)} cores on average${budget})`];
  if (c1 !== undefined && Number.isFinite(c0)) {
    const rest = Math.max(0, c1 - c0 - own);
    parts.push(`the rest of this container (agent sessions, other checks) used ${fmt(rest, 0)} CPU-s (${fmt(rest / wall)} cores)`);
  }
  const p = cpuPressure(dir, procDir, readFile);
  if (p.m1 !== undefined) parts.push(`tasks here waited for a CPU ${fmt(p.m1, 0)}% of the last minute${p.m5 !== undefined ? ` (${fmt(p.m5, 0)}% of the last 5)` : ""}`);
  const l = load1(procDir ?? process.env.BOSSMAN_PROC_DIR ?? "/proc", readFile);
  if (l !== undefined) parts.push(`machine load ${fmt(l, 1)} on ${cores} cores`);
  return `check-all: cpu: ${parts.join("; ")}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, a, b] = process.argv.slice(2);
    if (mode === "start") console.log(startText(a));
    else if (mode === "report") console.log(reportLine({ start: a, pid: b }));
    else console.error("usage: check-cpu-report.mjs start <pid> | report <start> <pid>");
  } catch {
    // A report is never a reason to fail a check.
  }
}
