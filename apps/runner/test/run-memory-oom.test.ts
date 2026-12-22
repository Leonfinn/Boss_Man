// BOS-4036: per-run peak memory reporting, signal preservation on close, and cgroup oom_kill reporting
// wired end-to-end between SessionManager and RunMemGuard.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { RunMemGuard, type OomKillReport } from "../src/run-mem-guard.js";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-next-step-acp.mjs");
const GIB = 1024 ** 3;

describe("SessionManager + RunMemGuard memory and OOM reporting (BOS-4036)", () => {
  it("records peak memory on normal completion for Claude Code runs too (final sample before killGroup)", async () => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    let guard!: RunMemGuard;
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { claude: fake },
      resolveEnv: async () => ({ DUMP: path.join(mkdtempSync(path.join(tmpdir(), "bm-mem-claude-")), "calls.jsonl"), FAKE_STEER: "none", FAKE_TOOL_MS: "20", FAKE_TURN_MS: "50" }),
      memory: {
        peekPeak: (id) => guard.peekPeak(id),
        takePeak: (id, p) => guard.takePeak(id, p),
        oomKillCount: () => guard.readOomKillCount(),
        checkOomKill: () => guard.checkOomKill(),
      },
      emit: (e) => {
        events.push(e);
        if (e.type === "run.ended") done();
      },
    });
    guard = new RunMemGuard({
      runGroups: () => manager.runGroups(),
      ceilingBytes: 0,
      onOver: () => {},
      readOomKill: () => null,
    });

    manager.handle({ type: "run.start", runId: "run-claude", agentId: "a1", agentKind: "claude", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-mem-claude-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    await ended;

    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    expect(end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(end?.memory?.agentPeakBytes).toBeGreaterThan(0);
    expect(end?.memory?.childrenPeakBytes).toBeGreaterThanOrEqual(0);
    manager.shutdown();
  }, 15_000);

  it("records peak memory on a normal run.ended and preserves SIGKILL when killed without OOM", async () => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    let pgid: number | undefined;
    let oomCount = 3;
    const oomReports: OomKillReport[] = [];

    let guard!: RunMemGuard;
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: path.join(mkdtempSync(path.join(tmpdir(), "bm-mem-sig-")), "calls.jsonl"), FAKE_STEER: "none", FAKE_TOOL_MS: "0" }),
      memory: {
        peekPeak: (id) => guard.peekPeak(id),
        takePeak: (id, p) => guard.takePeak(id, p),
        oomKillCount: () => guard.readOomKillCount(),
        checkOomKill: () => guard.checkOomKill(),
      },
      emit: (e) => {
        events.push(e);
        if (e.type === "run.update" && (e.update as { kind?: string }).kind === "tool_call" && pgid === undefined) {
          pgid = [...manager.runGroups().entries()].find(([, runId]) => runId === "run-sig")?.[0];
          // Sample real /proc memory of the running fake agent process before killing it with SIGKILL.
          guard.sample();
          process.kill(pgid!, "SIGKILL");
        }
        if (e.type === "run.ended") done();
      },
    });
    guard = new RunMemGuard({
      runGroups: () => manager.runGroups(),
      ceilingBytes: 0,
      onOver: () => {},
      readOomKill: () => oomCount,
      onOomKill: (r) => oomReports.push(r),
    });

    manager.handle({ type: "run.start", runId: "run-sig", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-mem-sig-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    await ended;

    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    expect(end?.error).toBe("The agent process exited (killed by SIGKILL).");
    // Real /proc measurement on Linux saw the Node process's anonymous memory.
    expect(end?.memory?.agentPeakBytes).toBeGreaterThan(0);
    expect(end?.memory?.childrenPeakBytes).toBeGreaterThanOrEqual(0);
    expect(oomReports).toEqual([]);
    manager.shutdown();
  }, 15_000);

  it("reports a plain memory-kill reason with peak size and emits one oom_kill snapshot when oom_kill rises during the run", async () => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    let pgid: number | undefined;
    let oomCount = 10;
    const oomReports: OomKillReport[] = [];

    let guard!: RunMemGuard;
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: path.join(mkdtempSync(path.join(tmpdir(), "bm-mem-oom-")), "calls.jsonl"), FAKE_STEER: "none", FAKE_TOOL_MS: "0" }),
      memory: {
        peekPeak: (id) => guard.peekPeak(id),
        takePeak: (id, p) => guard.takePeak(id, p),
        oomKillCount: () => guard.readOomKillCount(),
        checkOomKill: () => guard.checkOomKill(),
      },
      emit: (e) => {
        events.push(e);
        if (e.type === "run.update" && (e.update as { kind?: string }).kind === "tool_call" && pgid === undefined) {
          pgid = [...manager.runGroups().entries()].find(([, runId]) => runId === "run-oom")?.[0];
          // Sample simulated 18.0 GB agent + 0.5 GB children before the kernel OOM-kills it.
          guard.sample();
          oomCount = 11;
          process.kill(pgid!, "SIGKILL");
        }
        if (e.type === "run.ended") done();
      },
    });
    guard = new RunMemGuard({
      runGroups: () => manager.runGroups(),
      ceilingBytes: 0,
      onOver: () => {},
      readProcs: (roots) => {
        if (!pgid || !roots.some((r) => r.pid === pgid) || oomCount > 10) return [];
        return [
          { pid: pgid, pgrp: pgid, anonBytes: 18 * GIB },
          { pid: pgid + 1, pgrp: pgid, anonBytes: 512 * 1024 ** 2 },
        ];
      },
      readOomKill: () => oomCount,
      onOomKill: (r) => oomReports.push(r),
    });

    manager.handle({ type: "run.start", runId: "run-oom", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-mem-oom-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    await ended;

    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    expect(end?.error).toBe("The agent process was killed for memory (killed by SIGKILL) at 18.5 GB peak (18.0 GB agent, 0.5 GB child programs).");
    expect(end?.memory).toEqual({ agentPeakBytes: 18 * GIB, childrenPeakBytes: 512 * 1024 ** 2 });
    // The OOM report captured the run while it was still live, with its size, and fired only once.
    expect(oomReports).toEqual([
      {
        delta: 1,
        total: 11,
        runs: [
          {
            runId: "run-oom",
            agentBytes: 18 * GIB,
            childrenBytes: 512 * 1024 ** 2,
            agentPeakBytes: 18 * GIB,
            childrenPeakBytes: 512 * 1024 ** 2,
          },
        ],
      },
    ]);
    guard.sample();
    expect(oomReports).toHaveLength(1);
    manager.shutdown();
  }, 15_000);
});
