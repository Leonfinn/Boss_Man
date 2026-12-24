// BOS-4032: one agent run over its memory ceiling is stopped on its own, before it fills the runner or the machine.
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { agentCeilingBytes, anonOf, fullMessage, overMessage, pgrpOf, readOomKillCount, readProcMem, RunMemGuard, runnerAnonBytes, runnerLimitBytes, type OomKillReport, type ProcMem } from "../src/run-mem-guard.js";

const GIB = 1024 ** 3;

describe("reading /proc", () => {
  it("takes the process group from stat, even when the command name holds spaces and brackets", () => {
    expect(pgrpOf("123 (node) S 1 456 456 0 -1")).toBe(456);
    expect(pgrpOf("123 (a b) c)) S 1 789 789 0 -1")).toBe(789);
    expect(pgrpOf("garbage")).toBeNull();
  });
  it("takes RssAnon from status, 0 for a kernel thread", () => {
    expect(anonOf("Name:\tnode\nRssAnon:\t  2048 kB\nRssFile:\t 9999 kB\n")).toBe(2048 * 1024);
    expect(anonOf("Name:\tkthreadd\n")).toBe(0);
  });
  it("reads only the processes of the groups asked for", () => {
    const files: Record<string, string> = {
      "/proc/10/stat": "10 (agent) S 1 10 10",
      "/proc/10/status": "RssAnon:\t1048576 kB\n",
      "/proc/11/stat": "11 (tool) S 10 10 10",
      "/proc/11/status": "RssAnon:\t1048576 kB\n",
      "/proc/20/stat": "20 (other) S 1 20 20",
      "/proc/20/status": "RssAnon:\t9999999 kB\n",
    };
    const read = (f: string) => files[f] ?? null;
    expect(readProcMem(new Set([10]), read, () => ["10", "11", "20", "self"])).toEqual([
      { pid: 10, pgrp: 10, anonBytes: GIB, role: "harness" },
      { pid: 11, pgrp: 10, anonBytes: GIB, role: "child" },
    ]);
  });
  it("tells an adapter, its launcher and the harness from what the harness started (BOS-4036)", () => {
    // 10 adapter -> 11 launcher -> 12 harness -> 13 tool server in the group, 14 a shell command in a session of its own.
    const parents: Record<number, [number, number]> = { 10: [1, 10], 11: [10, 10], 12: [11, 10], 13: [12, 10], 14: [12, 14] };
    const files = Object.fromEntries(
      Object.entries(parents).flatMap(([pid, [ppid, pgrp]]) => [
        [`/proc/${pid}/stat`, `${pid} (node) S ${ppid} ${pgrp} ${pgrp}`],
        [`/proc/${pid}/status`, "RssAnon:\t1024 kB\n"],
      ]),
    );
    const roles = (harnessDepth: number) =>
      Object.fromEntries(readProcMem([{ pid: 10, mark: null, harnessDepth }], (f) => files[f] ?? null, () => Object.keys(parents)).map((p) => [p.pid, p.role]));
    expect(roles(0)).toEqual({ 10: "harness", 11: "child", 12: "child", 13: "child", 14: "child" });
    expect(roles(1)).toEqual({ 10: "adapter", 11: "harness", 12: "child", 13: "child", 14: "child" });
    expect(roles(2)).toEqual({ 10: "adapter", 11: "adapter", 12: "harness", 13: "child", 14: "child" });
  });
  it("finds a real process group's memory on this machine", async () => {
    // A real child in its own group: what the runner starts for every agent run.
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      const procs = readProcMem(new Set([child.pid!]));
      expect(procs.length).toBe(1);
      expect(procs[0]!.pgrp).toBe(child.pid);
    } finally {
      process.kill(-child.pid!, "SIGKILL");
    }
  });
});

describe("agentCeilingBytes", () => {
  it("is half the runner's memory, within 5 and 12 GB, never above the runner", () => {
    // 5 GB at least: a new OpenCode agent's first start peaks at 3.2-4.1 GB and settles (BOS-4037).
    expect(agentCeilingBytes(undefined, 9 * GIB)).toBe(5 * GIB);
    expect(agentCeilingBytes(undefined, 16 * GIB)).toBe(8 * GIB);
    expect(agentCeilingBytes(undefined, 40 * GIB)).toBe(12 * GIB);
    expect(agentCeilingBytes(undefined, 6 * GIB)).toBe(5 * GIB);
    // Always under the runner's own limit (infra review): 1 GB below it, or a quarter of a runner under 4 GB, so the guard
    // stops the run before the container's OOM killer acts with no reason given.
    expect(agentCeilingBytes(undefined, 5 * GIB)).toBe(4 * GIB);
    expect(agentCeilingBytes(undefined, 3.75 * GIB)).toBe(3.75 * GIB - 0.25 * 3.75 * GIB);
    expect(agentCeilingBytes(undefined, 3 * GIB)).toBe(2.25 * GIB);
    expect(agentCeilingBytes(undefined, GIB)).toBe(0.75 * GIB);
    for (const limit of [GIB, 2 * GIB, 4 * GIB, 6 * GIB, 7 * GIB, 30 * GIB]) expect(agentCeilingBytes(undefined, limit)).toBeLessThan(limit);
    expect(agentCeilingBytes(undefined, null)).toBe(12 * GIB);
  });
  it("takes the owner's BOSSMAN_AGENT_MEMORY (bytes, from the launcher); 0 measures only", () => {
    expect(agentCeilingBytes(String(6 * GIB), 9 * GIB)).toBe(6 * GIB);
    expect(agentCeilingBytes("0", 9 * GIB)).toBe(0);
    expect(agentCeilingBytes("", 9 * GIB)).toBe(5 * GIB);
    expect(agentCeilingBytes("lots", 9 * GIB)).toBe(5 * GIB);
  });
  it("takes Docker's units as an owner writes them in .env for a compose runner (infra review)", () => {
    expect(agentCeilingBytes("6g", 9 * GIB)).toBe(6 * GIB);
    expect(agentCeilingBytes("6G", 9 * GIB)).toBe(6 * GIB);
    expect(agentCeilingBytes("512m", 9 * GIB)).toBe(512 * 1024 ** 2);
    expect(agentCeilingBytes("1.5g", 9 * GIB)).toBe(1.5 * GIB);
    expect(agentCeilingBytes(" 6gb ", 9 * GIB)).toBe(6 * GIB);
    expect(agentCeilingBytes("-1g", 9 * GIB)).toBe(5 * GIB);
    expect(agentCeilingBytes("6t", 9 * GIB)).toBe(5 * GIB);
  });
  it("reads the runner's limit from the cgroup, none for 'max'", () => {
    expect(runnerLimitBytes((f) => (f === "/sys/fs/cgroup/memory.max" ? "9663676416\n" : null))).toBe(9 * GIB);
    expect(runnerLimitBytes((f) => (f === "/sys/fs/cgroup/memory.max" ? "max\n" : null))).toBeNull();
    expect(runnerLimitBytes((f) => (f === "/sys/fs/cgroup/memory/memory.limit_in_bytes" ? String(8 * GIB) : null))).toBe(8 * GIB);
    expect(runnerLimitBytes(() => null)).toBeNull();
  });
});

describe("RunMemGuard", () => {
  function setup(ceilingBytes: number, procs: ProcMem[]) {
    const stopped: { runId: string; used: number; ceiling: number }[] = [];
    let current = procs;
    const groups = new Map([
      [100, "run-a"],
      [200, "run-b"],
    ]);
    const guard = new RunMemGuard({
      runGroups: () => groups,
      ceilingBytes,
      onOver: (runId, used, ceiling) => stopped.push({ runId, used, ceiling }),
      readProcs: () => current,
      readOomKill: () => null,
    });
    return { guard, stopped, groups, set: (p: ProcMem[]) => (current = p) };
  }

  it("stops the run whose group goes over the ceiling, once, and leaves the others alone", () => {
    // The 8 Dec case: one OpenCode tree grows to 18 GB; another agent holds 1.4 GB.
    const s = setup(4.5 * GIB, [
      { pid: 100, pgrp: 100, anonBytes: 17 * GIB },
      { pid: 101, pgrp: 100, anonBytes: 1 * GIB },
      { pid: 200, pgrp: 200, anonBytes: 1.4 * GIB },
    ]);
    expect(s.guard.sample()).toEqual(["run-a"]);
    expect(s.stopped).toEqual([{ runId: "run-a", used: 18 * GIB, ceiling: 4.5 * GIB }]);
    expect(s.guard.sample()).toEqual([]); // not again while its group dies
    expect(s.guard.peaks.get("run-b")).toBe(1.4 * GIB);
    expect(s.guard.peekPeak("run-a")).toEqual({ agentPeakBytes: 17 * GIB, childrenPeakBytes: 1 * GIB });
    expect(s.guard.peekPeak("run-b")).toEqual({ agentPeakBytes: 1.4 * GIB, childrenPeakBytes: 0 });
  });

  it("tracks peak memory separately for the agent process and the programs it started (BOS-4036)", () => {
    const s = setup(0, [
      { pid: 100, pgrp: 100, anonBytes: 0.7 * GIB },
      { pid: 101, pgrp: 100, anonBytes: 2.0 * GIB },
      { pid: 102, pgrp: 100, anonBytes: 0.5 * GIB },
    ]);
    s.guard.sample();
    // Agent grows while children finish: each peak keeps its own high-water mark.
    s.set([{ pid: 100, pgrp: 100, anonBytes: 1.5 * GIB }]);
    s.guard.sample();
    expect(s.guard.takePeak("run-a")).toEqual({ agentPeakBytes: 1.5 * GIB, childrenPeakBytes: 2.5 * GIB });
    expect(s.guard.peekPeak("run-a")).toBeNull();
  });

  it("keeps counting a harness as the agent after its adapter died, and says when it was killed for memory (BOS-4036)", () => {
    const root = { pid: 100, mark: null, harnessDepth: 1 };
    const adapter: ProcMem = { pid: 100, pgrp: 100, anonBytes: 0.1 * GIB, role: "adapter" };
    const harness: ProcMem = { pid: 101, pgrp: 100, anonBytes: 3 * GIB, role: "harness" };
    let procs = [adapter, harness];
    let oomCount = 1;
    const guard = new RunMemGuard({ runGroups: () => new Map([[100, "run-a"]]), runRoots: () => [root], ceilingBytes: 0, onOver: () => {}, readProcs: () => procs, readOomKill: () => oomCount });
    guard.sample();
    // The adapter died: the harness has another parent now, so the process table no longer shows it as the adapter's child.
    procs = [{ ...harness, role: "child" }];
    guard.sample();
    expect(guard.peekPeak("run-a")).toEqual({ agentPeakBytes: 3.1 * GIB, childrenPeakBytes: 0 });
    // Another process was killed for memory while this harness lived on; the harness then leaves by itself.
    oomCount = 2;
    guard.sample();
    expect(guard.harnessKilled("run-a", root)).toBe(false);
    procs = [adapter];
    expect(guard.harnessKilled("run-a", root)).toBe(false);
    // A harness that goes as the count rises was killed; one started directly is told by its own exit instead.
    procs = [adapter, harness];
    guard.sample();
    oomCount = 3;
    procs = [adapter, { ...harness, anonBytes: 0 }];
    expect(guard.harnessKilled("run-a", { ...root, harnessDepth: 0 })).toBe(false);
    expect(guard.harnessKilled("run-a", root)).toBe(true);
  });

  it("stops nothing under the ceiling, or with the ceiling off, but still keeps each run's peak", () => {
    const under = setup(4.5 * GIB, [{ pid: 100, pgrp: 100, anonBytes: 4 * GIB }]);
    expect(under.guard.sample()).toEqual([]);
    const off = setup(0, [{ pid: 100, pgrp: 100, anonBytes: 40 * GIB }]);
    expect(off.guard.sample()).toEqual([]);
    expect(off.guard.peaks.get("run-a")).toBe(40 * GIB);
  });

  it("forgets a run once its group is gone", () => {
    const s = setup(4.5 * GIB, [{ pid: 100, pgrp: 100, anonBytes: 1 * GIB }]);
    s.guard.sample();
    s.groups.delete(100);
    s.guard.sample();
    expect(s.guard.peaks.has("run-a")).toBe(false);
    expect(s.guard.peekPeak("run-a")).toBeNull();
  });

  it("reads oom_kill from cgroup v2 memory.events (and v1 fallback) and reports rises once with live runs (BOS-4036)", () => {
    expect(readOomKillCount((f) => (f === "/sys/fs/cgroup/memory.events" ? "low 0\noom 3\noom_kill 2\n" : null))).toBe(2);
    expect(readOomKillCount((f) => (f === "/sys/fs/cgroup/memory/memory.oom_control" ? "oom_kill 5\n" : null))).toBe(5);
    expect(readOomKillCount(() => null)).toBeNull();

    let oomCount = 4;
    let procs: ProcMem[] = [
      { pid: 100, pgrp: 100, anonBytes: 18 * GIB },
      { pid: 200, pgrp: 200, anonBytes: 0.6 * GIB },
    ];
    const groups = new Map([
      [100, "run-a"],
      [200, "run-b"],
    ]);
    const reports: OomKillReport[] = [];
    const guard = new RunMemGuard({
      runGroups: () => groups,
      ceilingBytes: 0,
      onOver: () => {},
      readProcs: () => procs,
      readOomKill: () => oomCount,
      onOomKill: (r) => reports.push(r),
    });
    // Baseline at 4: no report until it rises.
    guard.sample();
    expect(reports).toEqual([]);

    // Run-a is killed by OOM: its /proc entry disappears and oom_kill rises to 5.
    // The report still carries run-a's last live size and peak.
    oomCount = 5;
    procs = [{ pid: 200, pgrp: 200, anonBytes: 0.6 * GIB }];
    guard.sample();
    expect(reports).toEqual([
      {
        delta: 1,
        total: 5,
        runs: [
          { runId: "run-a", agentBytes: 18 * GIB, childrenBytes: 0, agentPeakBytes: 18 * GIB, childrenPeakBytes: 0 },
          { runId: "run-b", agentBytes: 0.6 * GIB, childrenBytes: 0, agentPeakBytes: 0.6 * GIB, childrenPeakBytes: 0 },
        ],
      },
    ]);
    // Checking again at 5 does not emit a duplicate report.
    guard.checkOomKill();
    guard.sample();
    expect(reports).toHaveLength(1);
  });

  it("ends the run with a plain reason that names both figures", () => {
    expect(overMessage(18 * GIB, 4.5 * GIB)).toMatch(/^Stopped: this agent's programs used 18\.0 GB of memory, over the 4\.5 GB a single agent may use/);
  });
});

describe("RunMemGuard: the whole runner nearly full (BOS-4089)", () => {
  // Freddy's case from the BOS-4032 review: a 9 GB runner, ceiling 5 GB each, two honest agents near 5 GB. Neither is over its
  // own ceiling, but together they reach the runner's limit and the container's OOM killer ends one with no reason given.
  function setup(procs: ProcMem[], runnerAnon: number | null, opts: { ceiling?: number; limit?: number | null; groups?: [number, string][] } = {}) {
    const over: string[] = [];
    const full: { runId: string; used: number; share: number; runnerUsed: number; limit: number }[] = [];
    const groups = new Map(opts.groups ?? [[100, "run-a"], [200, "run-b"]]);
    const guard = new RunMemGuard({
      runGroups: () => groups,
      ceilingBytes: opts.ceiling ?? 5 * GIB,
      onOver: (runId) => over.push(runId),
      readProcs: () => procs,
      runnerLimit: opts.limit === undefined ? 9 * GIB : opts.limit,
      runnerAnon: () => runnerAnon,
      onFull: (runId, used, share, runnerUsed, limit) => full.push({ runId, used, share, runnerUsed, limit }),
    });
    return { guard, over, full };
  }
  const two = (a: number, b: number): ProcMem[] => [
    { pid: 100, pgrp: 100, anonBytes: a },
    { pid: 200, pgrp: 200, anonBytes: b },
  ];

  it("stops the run using the most, with the figures, before the container's OOM killer acts", () => {
    // 8.4 GB used of a 9 GB runner: past the 8 GB of room (1 GB headroom). Each run is under its 5 GB ceiling.
    const s = setup(two(4.6 * GIB, 3.6 * GIB), 8.4 * GIB);
    expect(s.guard.sample()).toEqual(["run-a"]);
    expect(s.over).toEqual([]);
    expect(s.full).toEqual([{ runId: "run-a", used: 4.6 * GIB, share: 4 * GIB, runnerUsed: 8.4 * GIB, limit: 9 * GIB }]);
    // Only once per run.
    expect(s.guard.sample()).toEqual([]);
  });

  it("leaves every run alone while the runner has room", () => {
    const s = setup(two(4.6 * GIB, 3.2 * GIB), 7.9 * GIB);
    expect(s.guard.sample()).toEqual([]);
  });

  it("never stops a run within an even share, even when the runner is full (of checks, which have their own guard)", () => {
    const s = setup(two(1 * GIB, 0.8 * GIB), 8.8 * GIB);
    expect(s.guard.sample()).toEqual([]);
    // One run alone gets the whole room as its share: 3 GB of it is not over.
    const one = setup([{ pid: 100, pgrp: 100, anonBytes: 3 * GIB }], 8.5 * GIB, { groups: [[100, "run-a"]] });
    expect(one.guard.sample()).toEqual([]);
  });

  it("does nothing more in a pass that already stopped a run over its own ceiling", () => {
    const s = setup(two(6 * GIB, 2.5 * GIB), 8.6 * GIB);
    expect(s.guard.sample()).toEqual(["run-a"]);
    expect(s.over).toEqual(["run-a"]);
    expect(s.full).toEqual([]);
  });

  it("does nothing with measure only (ceiling 0), with no runner limit, or when the runner's memory can't be read", () => {
    expect(setup(two(4.6 * GIB, 3.6 * GIB), 8.4 * GIB, { ceiling: 0 }).guard.sample()).toEqual([]);
    expect(setup(two(4.6 * GIB, 3.6 * GIB), 8.4 * GIB, { limit: null }).guard.sample()).toEqual([]);
    expect(setup(two(4.6 * GIB, 3.6 * GIB), null).guard.sample()).toEqual([]);
  });

  it("ends the run with a plain reason naming the runner's figures and the run's", () => {
    expect(fullMessage(4.6 * GIB, 4 * GIB, 8.4 * GIB, 9 * GIB)).toMatch(/^Stopped: this runner had used 8\.4 GB of its 9\.0 GB of memory, and this agent's programs were using the most \(4\.6 GB, over an even share of 4\.0 GB\)/);
    expect(fullMessage(4.6 * GIB, 4 * GIB, 8.4 * GIB, 9 * GIB)).not.toMatch(/BOS-|\.ts\b|cgroup/);
  });
});

describe("reading the runner's cgroup (BOS-4089)", () => {
  it("reads the whole runner's anonymous memory, v2 then v1", () => {
    const v2: Record<string, string> = { "/sys/fs/cgroup/memory.stat": "file 999\nanon 4294967296\nanon_thp 0\n" };
    expect(runnerAnonBytes((f) => v2[f] ?? null)).toBe(4 * GIB);
    const v1: Record<string, string> = { "/sys/fs/cgroup/memory/memory.stat": "rss 1\ntotal_rss 2147483648\n" };
    expect(runnerAnonBytes((f) => v1[f] ?? null)).toBe(2 * GIB);
    expect(runnerAnonBytes(() => null)).toBeNull();
  });
});
