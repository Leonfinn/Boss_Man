// BOS-3509: the runner's CPU sampler splits the container's CPU into agent runs, checks and the rest.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CpuSampler, appendCpuLogLine, parseCgroupCpuSeconds, parsePressure, parseProcStat, trackCheckGroup, untrackCheckGroup, checkGroups } from "../src/cpu-sampler.js";

// A real /proc/<pid>/stat shape: the command name has a space and a ")" in it, which must not shift the fields.
const stat = (pgrp: number, u: number, s: number, cu: number, cs: number) =>
  `4242 (my (odd) cmd) S 1 ${pgrp} ${pgrp} 0 -1 4194560 100 0 0 0 ${u} ${s} ${cu} ${cs} 20 0 1 0 5000 1000000 500 18446744073709551615`;

describe("parseProcStat", () => {
  it("reads the process group and adds own and collected-children CPU ticks, whatever the command name holds", () => {
    expect(parseProcStat(stat(77, 100, 50, 30, 20))).toEqual({ pgrp: 77, ticks: 200 });
  });
  it("gives null for a line it can't read", () => {
    expect(parseProcStat("garbage")).toBeNull();
    expect(parseProcStat("1 (x) S")).toBeNull();
  });
});

describe("cgroup readers", () => {
  it("reads usage_usec as seconds, and null without the file", () => {
    expect(parseCgroupCpuSeconds("usage_usec 2500000\nuser_usec 1\n")).toBe(2.5);
    expect(parseCgroupCpuSeconds(null)).toBeNull();
    expect(parseCgroupCpuSeconds("nothing here")).toBeNull();
  });
  it("reads the some line of cpu.pressure", () => {
    expect(parsePressure("some avg10=14.50 avg60=20.00 avg300=9.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")).toEqual({ avg10: 14.5, avg60: 20 });
    expect(parsePressure(null)).toBeNull();
  });
});

describe("CpuSampler", () => {
  // Drives the sampler with a made-up clock, container counter and process table.
  function rig(opts: { windowSamples?: number } = {}) {
    const out: string[] = [];
    let now = 1_000_000;
    let container = 100; // CPU-seconds
    let procs: Array<{ pgrp: number; ticks: number }> = [];
    let runs = new Map<number, string>();
    let checks = new Map<number, string>();
    const sampler = new CpuSampler({
      runGroups: () => runs,
      checkGroups: () => checks,
      emit: (m) => out.push(m),
      readProcs: () => procs,
      readFile: (f) =>
        f === "/sys/fs/cgroup/cpu.stat" ? `usage_usec ${Math.round(container * 1e6)}\n` : f === "/sys/fs/cgroup/cpu.pressure" ? "some avg10=10.00 avg60=20.00 avg300=5.00 total=1\n" : null,
      now: () => now,
      ticksPerSecond: 100,
      cores: 12,
      ...opts,
    });
    return {
      out,
      sampler,
      /** Advance 30 s; the container used `c` CPU-seconds in it. */
      tick(c: number, p: typeof procs, r = runs, k = checks) {
        now += 30_000;
        container += c;
        procs = p;
        runs = r;
        checks = k;
        sampler.sample();
      },
    };
  }

  it("splits a window into agent runs, checks and the rest, and says how busy the container was", () => {
    const t = rig({ windowSamples: 2 });
    const runs = new Map([[10, "run-aaa"]]);
    const checks = new Map([[20, "ticket-bbb"]]);
    t.tick(0, [], runs, checks); // first reading only sets the baseline
    // 30 s: container used 240 CPU-s (8 cores); the run's group used 90 (3 cores), the check's 60 (2 cores)
    t.tick(240, [{ pgrp: 10, ticks: 9000 }, { pgrp: 20, ticks: 6000 }, { pgrp: 99, ticks: 100000 }]);
    expect(t.out).toEqual([]);
    // next 30 s: container 240 again; run now 180 in total (3 cores more), check 120 (2 more)
    t.tick(240, [{ pgrp: 10, ticks: 18000 }, { pgrp: 20, ticks: 12000 }]);
    expect(t.out).toHaveLength(1);
    expect(t.out[0]).toBe(
      "cpu-window: 60 s, container 8.0 of 12 cores busy: agent runs 3.0 (most at once 1), checks 2.0 (most at once 1), everything else 3.0, tasks waited for a CPU 10.0% (last 10 s) / 20.0% (last 60 s), averaged over the window",
    );
  });

  it("adds up every process of a group, and never goes backwards when one leaves", () => {
    const t = rig({ windowSamples: 99 });
    const runs = new Map([[10, "run-aaa"]]);
    t.tick(0, [], runs);
    t.tick(60, [{ pgrp: 10, ticks: 1000 }, { pgrp: 10, ticks: 2000 }], runs); // 30 CPU-s
    t.tick(60, [{ pgrp: 10, ticks: 1000 }], runs); // a worker left: the sum fell to 10, the total stays 30
    t.tick(60, [{ pgrp: 10, ticks: 5000 }], runs); // 50 now: 20 more
    t.tick(0, [], new Map()); // the run is gone
    expect(t.out).toEqual(["cpu-run: run-aaa used 50.0 CPU-s over 120 s seen (0.4 cores on average)"]);
  });

  it("reports a finished check with its label", () => {
    const t = rig();
    const checks = new Map([[20, "ticket-bbb"]]);
    t.tick(0, [], new Map(), checks);
    t.tick(10, [{ pgrp: 20, ticks: 3000 }], new Map(), checks);
    t.tick(0, [], new Map(), new Map());
    expect(t.out).toEqual(["cpu-check: ticket-bbb used 30.0 CPU-s over 60 s seen (0.5 cores on average)"]);
  });

  it("never throws when /proc or the cgroup can't be read, and says nothing", () => {
    const out: string[] = [];
    const s = new CpuSampler({
      runGroups: () => {
        throw new Error("boom");
      },
      checkGroups: () => new Map(),
      emit: (m) => out.push(m),
    });
    expect(() => s.sample()).not.toThrow();
    expect(out).toEqual([]);
  });

  it("skips the window line when the container has no cpu.stat (cgroup v1 or no cgroup)", () => {
    const out: string[] = [];
    let now = 0;
    const s = new CpuSampler({ runGroups: () => new Map(), checkGroups: () => new Map(), emit: (m) => out.push(m), readProcs: () => [], readFile: () => null, now: () => (now += 30_000), windowSamples: 1 });
    s.sample();
    s.sample();
    expect(out).toEqual([]);
  });
});

describe("appendCpuLogLine", () => {
  it("makes the folder, stamps each line, and moves a full file to .1 keeping only one older file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cpu-log-test-"));
    try {
      const file = path.join(dir, "gate", "cpu-samples.log");
      const at = new Date("2026-12-04T05:00:00Z");
      appendCpuLogLine(file, "first", 60, at);
      appendCpuLogLine(file, "second", 60, at);
      expect(readFileSync(file, "utf8")).toBe("2026-12-04T05:00:00.000Z first\n2026-12-04T05:00:00.000Z second\n");
      appendCpuLogLine(file, "third", 60, at); // the file is now over 60 bytes: it moves aside first
      expect(readFileSync(`${file}.1`, "utf8")).toContain("second");
      expect(readFileSync(file, "utf8")).toBe("2026-12-04T05:00:00.000Z third\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("never throws when the folder can't be made", () => {
    // A folder can't be made under a plain file (ENOTDIR). Not under /proc: a recursive mkdir there never returns on Node 22.
    const dir = mkdtempSync(path.join(tmpdir(), "cpu-log-test-"));
    try {
      const plainFile = path.join(dir, "plain");
      writeFileSync(plainFile, "x");
      expect(() => appendCpuLogLine(path.join(plainFile, "x", "cpu.log"), "line")).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check group registry", () => {
  it("tracks and untracks a group, ignoring a missing pid", () => {
    trackCheckGroup(555, "x");
    trackCheckGroup(undefined, "y");
    expect(checkGroups().get(555)).toBe("x");
    expect(checkGroups().size).toBe(1);
    untrackCheckGroup(555);
    untrackCheckGroup(undefined);
    expect(checkGroups().size).toBe(0);
  });
});
