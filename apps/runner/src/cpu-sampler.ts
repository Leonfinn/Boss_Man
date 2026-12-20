// BOS-3509: who uses this runner's CPU. A session can't see other sessions' processes, so the runner (which started
// every agent run and every check, each in its own process group) reads /proc itself every 30 s and adds up, per group,
// the CPU time of the live processes (own plus the children they already collected: utime+stime+cutime+cstime). It
// reports two things as lines in `<coord dir>/gate/cpu-samples.log` (a folder sessions may read but not write, so an
// agent can read the numbers and none can forge them; the runner's data folder is closed to sessions):
//   cpu-window: every 5 minutes, the container's CPU (from the cgroup) split into agent runs, checks and everything else
//   cpu-run:    when a run's or check's group is gone, its CPU-seconds and the time the sampler saw it
// Limits (said in the lines' wiki page): the CPU a group used between its last sample and its end is not counted (it
// falls into "other"); a check's process that left its group (setsid) or was re-parented to init counts as "other" (a run's
// counts in its run since BOS-4084, through the run's mark: run-procs.ts); a group that ran under 30 s may never be seen.
// The container figure is the cgroup's own counter, so it is exact.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { availableParallelism } from "node:os";
import { parseStatRow, RunProcs, runProcs, type ProcRow, type RunRoot } from "./run-procs.js";

export type ProcCpu = { pgrp: number; ticks: number };

/** One /proc/<pid>/stat line: the process group and its CPU ticks (utime + stime + cutime + cstime), or null when it can't be read. */
export function parseProcStat(text: string): ProcCpu | null {
  // The command name is in parentheses and may hold spaces and ")": everything we need is after the last ")".
  const end = text.lastIndexOf(")");
  if (end < 0) return null;
  const f = text.slice(end + 2).split(" ");
  // f[0] is field 3 (state), so field n is f[n - 3]: pgrp = 5, utime = 14, stime = 15, cutime = 16, cstime = 17.
  const n = (i: number) => Number(f[i]);
  const pgrp = n(2);
  const ticks = n(11) + n(12) + n(13) + n(14);
  return Number.isFinite(pgrp) && Number.isFinite(ticks) ? { pgrp, ticks: Math.max(0, ticks) } : null;
}

/** CPU used by the whole cgroup so far, in seconds, from cpu.stat (cgroup v2); null when the file isn't there. */
export function parseCgroupCpuSeconds(text: string | null): number | null {
  const m = text?.match(/^usage_usec (\d+)$/m);
  return m ? Number(m[1]) / 1e6 : null;
}

/** The "some" avg10 and avg60 figures (percent of time tasks waited for a CPU) from cpu.pressure; null when absent. */
export function parsePressure(text: string | null): { avg10: number; avg60: number } | null {
  const m = text?.match(/^some avg10=([\d.]+) avg60=([\d.]+)/m);
  return m ? { avg10: Number(m[1]), avg60: Number(m[2]) } : null;
}

type Kind = "run" | "check";
type Tracked = { kind: Kind; label: string; firstSeen: number; cpuSeconds: number };

export type SamplerDeps = {
  /** Process groups of the agent runs live now: group id -> run id. */
  runGroups: () => Map<number, string>;
  /** BOS-4084: the runs' marks by group id (SessionManager.runRoots), so commands in a session of their own count in their run. */
  runRoots?: () => RunRoot[];
  /** Process groups of the checks live now: group id -> a short label. */
  checkGroups: () => Map<number, string>;
  emit: (message: string) => void;
  /** Every live process's group and CPU ticks. */
  readProcs?: () => ProcCpu[];
  readFile?: (file: string) => string | null;
  now?: () => number;
  ticksPerSecond?: number;
  cores?: number;
  /** Samples per cpu-window line (default 10 = 5 minutes at 30 s). */
  windowSamples?: number;
};

const defaultReadFile = (f: string): string | null => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/**
 * Every live process's CPU ticks, under its process group, except that a process of one of the runs (BOS-4084: its group, its
 * mark, their descendants; run-procs.ts) is put under its run's group id, so a shell command in a session of its own counts in
 * its run's figure, not in "other".
 */
export function readProcCpu(
  roots: RunRoot[],
  readFile: (file: string) => string | null = defaultReadFile,
  list: () => string[] = () => readdirSync("/proc"),
  finder: RunProcs = readFile === defaultReadFile ? runProcs : new RunProcs(readFile, list),
): ProcCpu[] {
  let names: string[];
  try {
    names = list();
  } catch {
    return [];
  }
  const rows: ProcRow[] = [];
  const cpu: Array<ProcCpu & { pid: number }> = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const text = readFile(`/proc/${name}/stat`);
    const p = text ? parseProcStat(text) : null;
    const row = text ? parseStatRow(Number(name), text) : null;
    if (!p || !row) continue;
    rows.push(row);
    cpu.push({ ...p, pid: row.pid });
  }
  const owners = finder.owners(roots, rows);
  return cpu.map(({ pid, pgrp, ticks }) => ({ pgrp: owners.get(pid) ?? pgrp, ticks }));
}

const r1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);

export class CpuSampler {
  private readonly tracked = new Map<number, Tracked>();
  private lastContainer: number | null = null;
  private lastAt: number | null = null;
  private win = { samples: 0, seconds: 0, container: 0, agents: 0, checks: 0, agentRuns: 0, checkRuns: 0, p10: 0, p60: 0, pn: 0 };

  constructor(private readonly deps: SamplerDeps) {}

  /** One reading. Safe to call on a timer: it never throws. */
  sample(): void {
    try {
      this.take();
    } catch {
      // A sampler that can't read /proc must not hurt the runner.
    }
  }

  private take(): void {
    const d = this.deps;
    const now = (d.now ?? Date.now)();
    const read = d.readFile ?? defaultReadFile;
    const tps = d.ticksPerSecond ?? 100;
    const runs = d.runGroups();
    const marks = new Map((d.runRoots?.() ?? []).map((r) => [r.pid, r.mark]));
    const procs = d.readProcs ? d.readProcs() : readProcCpu([...runs.keys()].map((pid) => ({ pid, mark: marks.get(pid) ?? null })));
    const perGroup = new Map<number, number>();
    for (const p of procs) perGroup.set(p.pgrp, (perGroup.get(p.pgrp) ?? 0) + p.ticks / tps);

    const live = new Map<number, { kind: Kind; label: string }>();
    for (const [g, id] of runs) live.set(g, { kind: "run", label: id });
    for (const [g, id] of d.checkGroups()) live.set(g, { kind: "check", label: id });

    // Groups that were tracked and are gone: report them.
    for (const [g, t] of [...this.tracked]) {
      if (live.has(g)) continue;
      this.tracked.delete(g);
      const wall = Math.max(1, (now - t.firstSeen) / 1000);
      d.emit(`cpu-${t.kind}: ${t.label} used ${r1(t.cpuSeconds)} CPU-s over ${Math.round(wall)} s seen (${r1(t.cpuSeconds / wall)} cores on average)`);
    }

    let agents = 0;
    let checks = 0;
    let agentRuns = 0;
    let checkRuns = 0;
    for (const [g, v] of live) {
      const prev = this.tracked.get(g);
      const seen = perGroup.get(g) ?? 0;
      // The total only goes up: a process that left drops out of the sum, but its CPU was already counted.
      const total = Math.max(prev?.cpuSeconds ?? 0, seen);
      const delta = total - (prev?.cpuSeconds ?? 0);
      this.tracked.set(g, { kind: v.kind, label: v.label, firstSeen: prev?.firstSeen ?? now, cpuSeconds: total });
      if (v.kind === "run") {
        agents += delta;
        agentRuns++;
      } else {
        checks += delta;
        checkRuns++;
      }
    }

    const container = parseCgroupCpuSeconds(read("/sys/fs/cgroup/cpu.stat"));
    if (container !== null && this.lastContainer !== null && this.lastAt !== null) {
      const seconds = (now - this.lastAt) / 1000;
      if (seconds > 0 && container >= this.lastContainer) {
        const w = this.win;
        w.samples++;
        w.seconds += seconds;
        w.container += container - this.lastContainer;
        w.agents += agents;
        w.checks += checks;
        w.agentRuns = Math.max(w.agentRuns, agentRuns);
        w.checkRuns = Math.max(w.checkRuns, checkRuns);
        const press = parsePressure(read("/sys/fs/cgroup/cpu.pressure"));
        if (press) {
          w.p10 += press.avg10;
          w.p60 += press.avg60;
          w.pn++;
        }
        if (w.samples >= (d.windowSamples ?? 10)) this.flushWindow();
      }
    }
    if (container !== null) this.lastContainer = container;
    this.lastAt = now;
  }

  private flushWindow(): void {
    const w = this.win;
    this.win = { samples: 0, seconds: 0, container: 0, agents: 0, checks: 0, agentRuns: 0, checkRuns: 0, p10: 0, p60: 0, pn: 0 };
    if (w.seconds <= 0) return;
    const cores = this.deps.cores ?? availableParallelism();
    const c = w.container / w.seconds;
    const a = w.agents / w.seconds;
    const k = w.checks / w.seconds;
    const other = Math.max(0, c - a - k);
    const press = w.pn > 0 ? `, tasks waited for a CPU ${r1(w.p10 / w.pn)}% (last 10 s) / ${r1(w.p60 / w.pn)}% (last 60 s), averaged over the window` : "";
    this.deps.emit(
      `cpu-window: ${Math.round(w.seconds)} s, container ${r1(c)} of ${cores} cores busy: agent runs ${r1(a)} (most at once ${w.agentRuns}), checks ${r1(k)} (most at once ${w.checkRuns}), everything else ${r1(other)}${press}`,
    );
  }
}

/**
 * Appends one timestamped line to the CPU log; when the file passes maxBytes it is moved to `<file>.1` (the older one is
 * dropped), so the log never grows past about twice that. Never throws: a full disk must not hurt the runner.
 */
export function appendCpuLogLine(file: string, line: string, maxBytes = 2_000_000, at = new Date()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size >= maxBytes) renameSync(file, `${file}.1`);
    appendFileSync(file, `${at.toISOString()} ${line}\n`);
  } catch {
    // ignore
  }
}

// The checks' process groups, filled by the code that starts a check (Workspaces.spawnCheck) and read by the sampler.
const checkGroupMap = new Map<number, string>();
export const checkGroups = (): Map<number, string> => checkGroupMap;
export const trackCheckGroup = (pgid: number | undefined, label: string): void => {
  if (pgid) checkGroupMap.set(pgid, label);
};
export const untrackCheckGroup = (pgid: number | undefined): void => {
  if (pgid) checkGroupMap.delete(pgid);
};
