// BOS-4032: the most memory one agent run may use. A runner has one Docker memory limit for all its agents and checks; before
// this nothing smaller limited one agent, so on 8 Dec 2026 a single OpenCode process grew to 18-21 GB and took the whole
// machine with it. Checks have had their own ceiling since BOS-1165 (scripts/check-mem-guard.mjs); this is the same for runs.
//
// Why a watch, not a limit: the runner can't write its cgroup (no sub-cgroups, BOS-1165), and ulimit -v can't work because a
// healthy OpenCode reserves about 76 GB of address space (BOS-4033). So every couple of seconds the runner adds up, per run's
// process group, the anonymous resident memory of its processes (RssAnon in /proc/<pid>/status) and stops a run over the ceiling.
//
// Why RssAnon: it is what the kernel can't give back (file pages are dropped under pressure), it is readable for every process
// (smaps_rollup, for PSS, is not readable across sessions), and it doesn't count the shared program files many times over as
// RSS does. Measured on this runner on 9 Dec 2026: the sum over all processes was 3.44 GiB against the cgroup's own anon
// 3.46 GiB, while summed RSS came to about 28 GiB.
//
// Limits: a process that left its run's group (setsid) is counted nowhere; shared anonymous memory after a fork is counted in
// each process (rare in agents' tools, and it only makes a stop earlier).
import { readdirSync, readFileSync } from "node:fs";

const GIB = 1024 ** 3;
/** Default ceiling: half the runner's memory, but at least AGENT_MIN and at most AGENT_MAX. */
export const AGENT_SHARE = 0.5;
/**
 * 5 GB, not less: a new OpenCode agent's first start installs a plugin in-process and peaks at 3.2-4.1 GB before settling
 * (BOS-4037, Morph's measurements on OpenCode 1.19.3); working agents stay under 1.8 GB. Runaways climb about 200 MB/s past it.
 */
export const AGENT_MIN_BYTES = 5 * GIB;
export const AGENT_MAX_BYTES = 12 * GIB;

export type ProcMem = { pgrp: number; anonBytes: number };

/** The process group from a /proc/<pid>/stat line (field 5, after the command name, which may hold spaces and ")"). */
export function pgrpOf(stat: string): number | null {
  const end = stat.lastIndexOf(")");
  if (end < 0) return null;
  const n = Number(stat.slice(end + 2).split(" ")[2]);
  return Number.isInteger(n) ? n : null;
}

/** RssAnon from /proc/<pid>/status, in bytes; 0 for a kernel thread or a process that has gone. */
export function anonOf(status: string): number {
  const m = /^RssAnon:\s+(\d+) kB/m.exec(status);
  return m ? Number(m[1]) * 1024 : 0;
}

type Read = (file: string) => string | null;
const read: Read = (f) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

/** Every live process's group and anonymous memory. Only processes in `groups` are read in full (status), to keep a pass cheap. */
export function readProcMem(groups: Set<number>, readFile: Read = read, list: () => string[] = () => readdirSync("/proc")): ProcMem[] {
  const out: ProcMem[] = [];
  let names: string[];
  try {
    names = list();
  } catch {
    return out; // no /proc (macOS): nothing to watch
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readFile(`/proc/${name}/stat`);
    const pgrp = stat ? pgrpOf(stat) : null;
    if (pgrp === null || !groups.has(pgrp)) continue;
    const status = readFile(`/proc/${name}/status`);
    if (status) out.push({ pgrp, anonBytes: anonOf(status) });
  }
  return out;
}

/** "6442450944", "6g", "512m", "1024k" (Docker's 1024-based units, any case, b optional) to bytes; null when empty or not a size. */
export function parseMemoryValue(env: string | undefined): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec((env ?? "").trim());
  if (!m) return null;
  const mult = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "" | "k" | "m" | "g"];
  const v = Math.floor(Number(m[1]) * mult);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

/** The runner's own memory limit (cgroup v2 memory.max, or v1), or null when there is none. */
export function runnerLimitBytes(readFile: Read = read): number | null {
  for (const f of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    const raw = readFile(f);
    if (raw === null) continue;
    const v = Number(raw.trim());
    return Number.isFinite(v) && v > 0 && v < 2 ** 50 ? v : null;
  }
  return null;
}

/**
 * BOS-4032 (infra review): the default ceiling stays this far below the runner's own limit. The runner process, its init, the
 * kernel's own memory for the container and the other runs share that limit with no swap, so a ceiling equal to it would let the
 * container's OOM killer act first and the run would end with no reason. A limit of 6 GB or more keeps the full 5 GB minimum.
 */
export const RUNNER_HEADROOM_BYTES = 1 * GIB;
/** On a tiny runner (under 4 GB) the headroom is at most this share of it, so the ceiling never falls to nothing. */
export const RUNNER_HEADROOM_SHARE = 0.25;

/**
 * The ceiling: BOSSMAN_AGENT_MEMORY when set (0 = measure only), else half the runner's limit within 5 to 12 GB, and always
 * RUNNER_HEADROOM_BYTES (a quarter of a runner under 4 GB) below the runner's limit, so the guard acts before the container's OOM.
 * With no runner limit, the 12 GB top. An explicit value is used as written: the owner chose it.
 * The value is bytes (what the launcher sends) or, as the owner writes it in .env for a compose runner, a number with k, m or g
 * (Docker's units, 1024-based), e.g. 6g. Anything else falls back to the default; agentCeilingFrom says so for the caller to log.
 */
export function agentCeilingBytes(env: string | undefined, runnerLimit: number | null): number {
  return agentCeilingFrom(env, runnerLimit).bytes;
}

/** agentCeilingBytes, plus a line to log when BOSSMAN_AGENT_MEMORY is set but isn't a size (null otherwise). */
export function agentCeilingFrom(env: string | undefined, runnerLimit: number | null): { bytes: number; invalid: string | null } {
  const v = parseMemoryValue(env);
  if (v !== null) return { bytes: v, invalid: null };
  const invalid = (env ?? "").trim() ? `BOSSMAN_AGENT_MEMORY="${(env ?? "").trim().slice(0, 40)}" is not a size (bytes, or a number with k, m or g); using the default.` : null;
  if (runnerLimit === null) return { bytes: AGENT_MAX_BYTES, invalid };
  const top = runnerLimit - Math.min(RUNNER_HEADROOM_BYTES, Math.floor(runnerLimit * RUNNER_HEADROOM_SHARE));
  return { bytes: Math.min(top, Math.max(AGENT_MIN_BYTES, Math.min(AGENT_MAX_BYTES, Math.floor(runnerLimit * AGENT_SHARE)))), invalid };
}

const gb = (b: number) => `${(b / GIB).toFixed(1)} GB`;
/** The plain reason a run stopped by the guard ends with. */
export const overMessage = (used: number, ceiling: number) =>
  `Stopped: this agent's programs used ${gb(used)} of memory, over the ${gb(ceiling)} a single agent may use, so it was ended before it could use up the runner's memory and stop other work. ` +
  `The work is picked up again on the next wake. If an agent really needs more, the owner can raise BOSSMAN_AGENT_MEMORY in the host's .env.`;

export type GuardDeps = {
  /** Process groups of the agent runs live now: group id -> run id. */
  runGroups: () => Map<number, string>;
  /** Bytes; 0 = measure only. */
  ceilingBytes: number;
  /** Called once per run that goes over; the caller ends the run and kills its group. */
  onOver: (runId: string, usedBytes: number, ceilingBytes: number) => void;
  readProcs?: (groups: Set<number>) => ProcMem[];
};

export class RunMemGuard {
  /** Highest use seen per live run, in bytes (BOS-4036 can report it with the run's end). */
  readonly peaks = new Map<string, number>();
  private readonly stopped = new Set<string>();
  constructor(private readonly d: GuardDeps) {}

  /** One pass: adds up each run's group and stops the runs over the ceiling. Returns the runs it stopped. */
  sample(): string[] {
    const groups = this.d.runGroups();
    const live = new Set(groups.values());
    for (const id of [...this.peaks.keys()]) if (!live.has(id)) this.peaks.delete(id);
    for (const id of [...this.stopped]) if (!live.has(id)) this.stopped.delete(id);
    if (!groups.size) return [];
    const used = new Map<number, number>();
    for (const p of (this.d.readProcs ?? readProcMem)(new Set(groups.keys()))) used.set(p.pgrp, (used.get(p.pgrp) ?? 0) + p.anonBytes);
    const out: string[] = [];
    for (const [pgrp, runId] of groups) {
      const bytes = used.get(pgrp) ?? 0;
      if (bytes > (this.peaks.get(runId) ?? 0)) this.peaks.set(runId, bytes);
      if (this.d.ceilingBytes > 0 && bytes > this.d.ceilingBytes && !this.stopped.has(runId)) {
        this.stopped.add(runId);
        out.push(runId);
        this.d.onOver(runId, bytes, this.d.ceilingBytes);
      }
    }
    return out;
  }
}
