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
// BOS-4084: a process that left its run's group (setsid, as every shell command of OpenCode and Claude Code does) counts in its
// run through the run's mark (run-procs.ts). Limits: shared anonymous memory after a fork is counted in each process (rare in
// agents' tools, and it only makes a stop earlier); run-procs.ts says which processes a run can still lose.
import { readdirSync, readFileSync } from "node:fs";
import { readProcTable, RunProcs, runProcs, type ProcRow, type RunRoot } from "./run-procs.js";

const GIB = 1024 ** 3;
/** Default ceiling: half the runner's memory, but at least AGENT_MIN and at most AGENT_MAX. */
export const AGENT_SHARE = 0.5;
/**
 * 5 GB, not less: a new OpenCode agent's first start installs a plugin in-process and peaks at 3.2-4.1 GB before settling
 * (BOS-4037, Morph's measurements on OpenCode 1.19.3); working agents stay under 1.8 GB. Runaways climb about 200 MB/s past it.
 */
export const AGENT_MIN_BYTES = 5 * GIB;
export const AGENT_MAX_BYTES = 12 * GIB;

/**
 * What a run's process is (BOS-4036): the agent's own harness (OpenCode, Claude Code, Codex), an adapter or launcher in front of
 * it, or a program the agent started. The first two count as the agent.
 */
export type ProcRole = "harness" | "adapter" | "child";
/** `pgrp` is the run's group id. Without a role, the started program is the harness and everything else its child. */
export type ProcMem = { pid: number; pgrp: number; anonBytes: number; role?: ProcRole };

/**
 * Highest anonymous resident memory seen over a run, split between the agent program itself and programs it started (BOS-4036).
 * Each is the highest of its own: the two may have come at different moments, so never show their sum as a peak.
 */
export type RunMemPeak = {
  agentPeakBytes: number;
  childrenPeakBytes: number;
};

/** One live run's memory snapshot when the container's cgroup oom_kill counter rises (BOS-4036). */
export type OomKillRunSnapshot = {
  runId: string;
  agentBytes: number;
  childrenBytes: number;
  agentPeakBytes: number;
  childrenPeakBytes: number;
};

/** Reported once whenever the runner container's cgroup oom_kill counter rises (BOS-4036). */
export type OomKillReport = {
  delta: number;
  total: number;
  runs: OomKillRunSnapshot[];
};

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

/**
 * BOS-4036: the processes of the runs that are the agent itself, by pid: the started program and, for a harness behind an adapter
 * (RunRoot.harnessDepth), the chain below it down to the harness. Only within the started program's group: what the agent runs
 * has a session of its own or sits deeper (a tool server is the harness's own child).
 */
function agentRoles(runs: RunRoot[], rows: ProcRow[]): Map<number, ProcRole> {
  const roles = new Map<number, ProcRole>();
  for (const { pid, harnessDepth = 0 } of runs) {
    roles.set(pid, harnessDepth === 0 ? "harness" : "adapter");
    let level = new Set([pid]);
    for (let depth = 1; depth <= harnessDepth; depth++) {
      level = new Set(rows.filter((r) => r.pgrp === pid && level.has(r.ppid)).map((r) => r.pid));
      for (const p of level) roles.set(p, depth === harnessDepth ? "harness" : "adapter");
    }
  }
  return roles;
}

/**
 * The anonymous memory of every process of the given runs, each under its run's group id (the started program's pid). A run
 * is its group, plus (BOS-4084) every process carrying its mark and their descendants (run-procs.ts): a shell command in a
 * session of its own counts in its run's figure. A bare group id (no mark) counts the group and its descendants. Only the
 * runs' processes are read in full (status), to keep a pass cheap.
 */
export function readProcMem(
  roots: Set<number> | RunRoot[],
  readFile: Read = read,
  list: () => string[] = () => readdirSync("/proc"),
  finder: RunProcs = readFile === read ? runProcs : new RunProcs(readFile, list),
): ProcMem[] {
  const out: ProcMem[] = [];
  const runs: RunRoot[] = Array.isArray(roots) ? roots : [...roots].map((pid) => ({ pid, mark: null }));
  const rows = readProcTable(readFile, list);
  const owners = finder.owners(runs, rows);
  const roles = agentRoles(runs, rows);
  for (const [pid, pgrp] of owners) {
    const status = readFile(`/proc/${pid}/status`);
    if (status) out.push({ pid, pgrp, anonBytes: anonOf(status), role: roles.get(pid) ?? "child" });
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
 * BOS-4036: the runner container's cumulative out-of-memory kill count from /sys/fs/cgroup/memory.events
 * (cgroup v2, falling back to cgroup v1 memory.oom_control), readable with no extra privilege.
 * Counts every process of the container killed for memory by the container limit or host killer.
 */
export function readOomKillCount(readFile: Read = read): number | null {
  for (const f of ["/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory/memory.oom_control"]) {
    const raw = readFile(f);
    if (raw === null) continue;
    const m = /^oom_kill\s+(\d+)/m.exec(raw);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 0) return n;
    }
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
  const top = runnerRoomBytes(runnerLimit);
  return { bytes: Math.min(top, Math.max(AGENT_MIN_BYTES, Math.min(AGENT_MAX_BYTES, Math.floor(runnerLimit * AGENT_SHARE)))), invalid };
}

/** The memory the runner's limit counts against, less RUNNER_HEADROOM_BYTES (a quarter of a runner under 4 GB). */
export function runnerRoomBytes(runnerLimit: number): number {
  return runnerLimit - Math.min(RUNNER_HEADROOM_BYTES, Math.floor(runnerLimit * RUNNER_HEADROOM_SHARE));
}

/**
 * BOS-4089: the whole runner's anonymous memory (cgroup v2 memory.stat `anon`, v1 `total_rss`), or null when unreadable. This is
 * what the container's OOM killer weighs against the limit, less the page cache it can drop first, so a busy disk doesn't count.
 */
export function runnerAnonBytes(readFile: Read = read): number | null {
  for (const [f, key] of [
    ["/sys/fs/cgroup/memory.stat", "anon"],
    ["/sys/fs/cgroup/memory/memory.stat", "total_rss"],
  ] as const) {
    const raw = readFile(f);
    if (raw === null) continue;
    const m = new RegExp(`^${key} (\\d+)$`, "m").exec(raw);
    return m ? Number(m[1]) : null;
  }
  return null;
}

const gb = (b: number) => `${(b / GIB).toFixed(1)} GB`;
/** The plain reason a run stopped by the guard ends with. */
export const overMessage = (used: number, ceiling: number) =>
  `Stopped: this agent's programs used ${gb(used)} of memory, over the ${gb(ceiling)} a single agent may use, so it was ended before it could use up the runner's memory and stop other work. ` +
  `The work is picked up again on the next wake. If an agent really needs more, the owner can raise BOSSMAN_AGENT_MEMORY in the host's .env.`;

/** BOS-4089: the plain reason a run stopped because the runner as a whole was nearly out of memory ends with. */
export const fullMessage = (used: number, share: number, runnerUsed: number, runnerLimit: number) =>
  `Stopped: this runner had used ${gb(runnerUsed)} of its ${gb(runnerLimit)} of memory, and this agent's programs were using the most (${gb(used)}, over an even share of ${gb(share)}), ` +
  `so it was ended before the runner ran out and the system stopped work at random. The work is picked up again on the next wake. ` +
  `If this happens often, lower Agents at once or give the runner more memory.`;

export type GuardDeps = {
  /** Process groups of the agent runs live now: group id -> run id. */
  runGroups: () => Map<number, string>;
  /** BOS-4084: the runs' marks by group id (SessionManager.runRoots), so commands in a session of their own count too. */
  runRoots?: () => RunRoot[];
  /** Bytes; 0 = measure only. */
  ceilingBytes: number;
  /** Called once per run that goes over; the caller ends the run and kills its group. */
  onOver: (runId: string, usedBytes: number, ceilingBytes: number) => void;
  readProcs?: (roots: RunRoot[]) => ProcMem[];
  /** BOS-4036: reads the container's cgroup oom_kill counter (default: /sys/fs/cgroup/memory.events). */
  readOomKill?: () => number | null;
  /** BOS-4036: called once whenever the container's oom_kill counter rises, with all live runs and their memory sizes. */
  onOomKill?: (report: OomKillReport) => void;
  /**
   * BOS-4089: the runner's own limit (null = none) and its anonymous memory now. With both, a pass that finds the runner within
   * RUNNER_HEADROOM_BYTES of its limit stops the run using the most, if it uses more than an even share, through onFull.
   */
  runnerLimit?: number | null;
  runnerAnon?: () => number | null;
  onFull?: (runId: string, usedBytes: number, shareBytes: number, runnerUsedBytes: number, runnerLimitBytes: number) => void;
};

export class RunMemGuard {
  /** Highest combined use seen per live run, in bytes. */
  readonly peaks = new Map<string, number>();
  /** Highest use seen per live run, split between the agent (its harness and any adapter) and the programs it started (BOS-4036). */
  private readonly peakDetails = new Map<string, RunMemPeak>();
  /** Per live run, the processes seen to be the agent: once an adapter dies its harness has another parent, and is still the agent. */
  private readonly agentPids = new Map<string, Map<number, ProcRole>>();
  /** Per live run whose harness was seen: whether it was there in the last pass, and the oom_kill count just before it last was. */
  private readonly harness = new Map<string, { alive: boolean; oomKills: number | null }>();
  private readonly current = new Map<string, { agentBytes: number; childrenBytes: number }>();
  private readonly lastLive = new Map<string, { agentBytes: number; childrenBytes: number }>();
  private readonly stopped = new Set<string>();
  private lastOomKill: number | null;
  constructor(private readonly d: GuardDeps) {
    this.lastOomKill = (d.readOomKill ?? readOomKillCount)();
  }

  private rootsFor(groups: Map<number, string>): RunRoot[] {
    const roots = new Map((this.d.runRoots?.() ?? []).map((r) => [r.pid, r]));
    return [...groups.keys()].map((pid) => roots.get(pid) ?? { pid, mark: null });
  }

  /** Whether each process is the agent's, and whether its harness is alive; remembers both for the next pass. */
  private rolesFor(runId: string, pgrp: number, list: ProcMem[], oomKills: number | null): Map<number, ProcRole> {
    const before = this.agentPids.get(runId);
    const roles = new Map<number, ProcRole>();
    const agent = new Map<number, ProcRole>();
    for (const p of list) {
      const now = p.role ?? (p.pid === pgrp ? "harness" : "child");
      const role = now === "child" ? (before?.get(p.pid) ?? "child") : now;
      roles.set(p.pid, role);
      if (role !== "child") agent.set(p.pid, role);
    }
    this.agentPids.set(runId, agent);
    // A process that is being torn down has no memory of its own left: gone, for this.
    if (list.some((p) => roles.get(p.pid) === "harness" && p.anonBytes > 0)) this.harness.set(runId, { alive: true, oomKills });
    else {
      const seen = this.harness.get(runId);
      if (seen) seen.alive = false;
    }
    return roles;
  }

  private recordProcs(groups: Map<number, string>, explicitRoots?: RunRoot[]): Map<string, number> {
    const byPgrp = new Map<number, ProcMem[]>();
    // Read before the processes: a harness still there in the listing was killed, if at all, after this count.
    const oomKills = groups.size > 0 ? this.readOomKillCount() : null;
    if (groups.size > 0) {
      const roots = explicitRoots ?? this.rootsFor(groups);
      for (const p of (this.d.readProcs ?? readProcMem)(roots)) {
        const list = byPgrp.get(p.pgrp);
        if (list) list.push(p);
        else byPgrp.set(p.pgrp, [p]);
      }
    }
    const totals = new Map<string, number>();
    for (const [pgrp, runId] of groups) {
      const list = byPgrp.get(pgrp);
      const roles = this.rolesFor(runId, pgrp, list ?? [], oomKills);
      if (!list?.length) {
        this.current.set(runId, { agentBytes: 0, childrenBytes: 0 });
        totals.set(runId, 0);
        continue;
      }
      let self = 0;
      let children = 0;
      for (const p of list) {
        if (roles.get(p.pid) === "child") children += p.anonBytes;
        else self += p.anonBytes;
      }
      const total = self + children;
      const prev = this.peakDetails.get(runId) ?? { agentPeakBytes: 0, childrenPeakBytes: 0 };
      this.peakDetails.set(runId, {
        agentPeakBytes: Math.max(prev.agentPeakBytes, self),
        childrenPeakBytes: Math.max(prev.childrenPeakBytes, children),
      });
      if (total > (this.peaks.get(runId) ?? 0)) this.peaks.set(runId, total);
      this.current.set(runId, { agentBytes: self, childrenBytes: children });
      if (total > 0) this.lastLive.set(runId, { agentBytes: self, childrenBytes: children });
      totals.set(runId, total);
    }
    return totals;
  }

  private dropRun(runId: string) {
    this.peaks.delete(runId);
    this.peakDetails.delete(runId);
    this.current.delete(runId);
    this.lastLive.delete(runId);
    this.agentPids.delete(runId);
    this.harness.delete(runId);
    this.stopped.delete(runId);
  }

  /** Reads the runner container's current cgroup oom_kill count, or null if unreadable. */
  readOomKillCount(): number | null {
    return (this.d.readOomKill ?? readOomKillCount)();
  }

  /**
   * Checks whether the container's oom_kill counter rose since the previous check; when it did, emits
   * one report with every live run and its memory sizes (falling back to the last live reading for a
   * run whose process just died). Returns the current oom_kill count (or null if unreadable).
   */
  checkOomKill(alreadySampled = false): number | null {
    const now = this.readOomKillCount();
    if (now === null) return null;
    if (this.lastOomKill === null) {
      this.lastOomKill = now;
      return now;
    }
    if (now > this.lastOomKill) {
      const delta = now - this.lastOomKill;
      this.lastOomKill = now;
      const groups = this.d.runGroups();
      if (!alreadySampled && groups.size > 0) this.recordProcs(groups);
      const runs: OomKillRunSnapshot[] = [];
      for (const runId of groups.values()) {
        const cur = this.current.get(runId);
        const last = this.lastLive.get(runId);
        const peak = this.peakDetails.get(runId);
        const curTotal = (cur?.agentBytes ?? 0) + (cur?.childrenBytes ?? 0);
        runs.push({
          runId,
          agentBytes: curTotal > 0 ? cur!.agentBytes : (last?.agentBytes ?? 0),
          childrenBytes: curTotal > 0 ? cur!.childrenBytes : (last?.childrenBytes ?? 0),
          agentPeakBytes: peak?.agentPeakBytes ?? 0,
          childrenPeakBytes: peak?.childrenPeakBytes ?? 0,
        });
      }
      this.d.onOomKill?.({ delta, total: now, runs });
    } else if (now < this.lastOomKill) {
      this.lastOomKill = now;
    }
    return now;
  }

  /**
   * BOS-4036: whether the harness an ACP adapter runs was killed for memory: it was seen, a fresh reading finds it gone, and the
   * container's oom_kill count rose since the last pass that saw it alive. The runner is not its parent, so it never gets the
   * signal itself. Always false for a harness started directly: its exit says how it ended. Limit: a harness that dies of
   * something else within the same 2 s pass as another process's memory kill is counted as killed too.
   */
  harnessKilled(runId: string, root: RunRoot): boolean {
    if (!root.harnessDepth) return false;
    this.recordProcs(new Map([[root.pid, runId]]), [root]);
    const seen = this.harness.get(runId);
    if (!seen || seen.alive || seen.oomKills === null) return false;
    const now = this.readOomKillCount();
    return now !== null && now > seen.oomKills;
  }

  /** Returns the peak memory recorded so far for a live run, without removing it. */
  peekPeak(runId: string): RunMemPeak | null {
    const p = this.peakDetails.get(runId);
    return p ? { ...p } : null;
  }

  /**
   * Returns a run's peak memory as it ends, taking one last /proc reading first when `root` is given
   * so short runs that finish before the 2 s tick still record their memory, then drops the run's state.
   */
  takePeak(runId: string, root?: number | RunRoot): RunMemPeak | null {
    if (root !== undefined) {
      const r: RunRoot = typeof root === "number" ? { pid: root, mark: null } : root;
      this.recordProcs(new Map([[r.pid, runId]]), [r]);
    }
    const p = this.peakDetails.get(runId) ?? null;
    this.dropRun(runId);
    return p ? { ...p } : null;
  }

  /** One pass: adds up each run's processes, stops runs over the ceiling or filling the runner, and checks the container's oom_kill counter. */
  sample(): string[] {
    const groups = this.d.runGroups();
    const live = new Set(groups.values());
    for (const id of [...this.peaks.keys()]) if (!live.has(id)) this.dropRun(id);
    for (const id of [...this.peakDetails.keys()]) if (!live.has(id)) this.dropRun(id);
    for (const id of [...this.current.keys()]) if (!live.has(id)) this.dropRun(id);
    for (const id of [...this.lastLive.keys()]) if (!live.has(id)) this.dropRun(id);
    for (const id of [...this.stopped]) if (!live.has(id)) this.dropRun(id);
    const out: string[] = [];
    if (groups.size > 0) {
      const totals = this.recordProcs(groups);
      for (const runId of groups.values()) {
        const bytes = totals.get(runId) ?? 0;
        if (this.d.ceilingBytes > 0 && bytes > this.d.ceilingBytes && !this.stopped.has(runId)) {
          this.stopped.add(runId);
          out.push(runId);
          this.d.onOver(runId, bytes, this.d.ceilingBytes);
        }
      }
      // BOS-4089 (Freddy, BOS-4032 review): each run under its own ceiling can still fill the runner together (two agents near
      // 5 GB on a 9 GB runner), and then the container's OOM killer ends one with no reason. So when the whole runner is within
      // its headroom of the limit, stop the run using the most, once per pass, but only if it uses more than an even share of the
      // room: runs within their share are never stopped for others (the runner may be full of checks, which have their own guard).
      // An even share is not the per-agent ceiling itself, since it can fall below the 5 GB a new agent needs to start.
      const limit = this.d.runnerLimit ?? null;
      // Not in a pass that already stopped a run over its ceiling: that memory is on its way back.
      if (!out.length && this.d.ceilingBytes > 0 && limit !== null && this.d.onFull && this.d.runnerAnon) {
        const room = runnerRoomBytes(limit);
        const runnerUsed = this.d.runnerAnon();
        const left = [...groups].filter(([, id]) => !this.stopped.has(id));
        if (runnerUsed !== null && runnerUsed > room && left.length) {
          const share = Math.floor(room / groups.size);
          const [, runId] = left.reduce((a, b) => ((totals.get(b[1]) ?? 0) > (totals.get(a[1]) ?? 0) ? b : a));
          const bytes = totals.get(runId) ?? 0;
          if (bytes > share) {
            this.stopped.add(runId);
            out.push(runId);
            this.d.onFull(runId, bytes, share, runnerUsed, limit);
          }
        }
      }
    }
    this.checkOomKill(true);
    return out;
  }
}
