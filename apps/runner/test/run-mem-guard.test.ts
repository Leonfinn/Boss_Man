// BOS-4032: one agent run over its memory ceiling is stopped on its own, before it fills the runner or the machine.
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { agentCeilingBytes, anonOf, overMessage, pgrpOf, readOomKillCount, readProcMem, RunMemGuard, runnerLimitBytes, type OomKillReport, type ProcMem } from "../src/run-mem-guard.js";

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
      { pid: 10, pgrp: 10, anonBytes: GIB },
      { pid: 11, pgrp: 10, anonBytes: GIB },
    ]);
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
