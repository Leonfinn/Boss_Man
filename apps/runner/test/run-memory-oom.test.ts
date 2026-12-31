// BOS-4036: per-run peak memory reporting, signal preservation on close, and cgroup oom_kill reporting
// wired end-to-end between SessionManager and RunMemGuard.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isAgentProcessOomError, type RunnerEvent } from "@boss-man/shared";
import { realProc } from "../src/program-check.js";
import { RunMemGuard, type OomKillReport } from "../src/run-mem-guard.js";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-next-step-acp.mjs");
const fakeAdapter = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-harness-adapter-acp.mjs");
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
        harnessKilled: (id, root) => guard.harnessKilled(id, root),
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
        harnessKilled: (id, root) => guard.harnessKilled(id, root),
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
        harnessKilled: (id, root) => guard.harnessKilled(id, root),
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
    expect(end?.error).toBe("The agent process was killed for memory (killed by SIGKILL), after using up to 18.0 GB itself and up to 0.5 GB in the programs it started.");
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

describe("a harness that runs under an ACP adapter (BOS-4036)", () => {
  const HARNESS_MB = 150;
  const MB = 1024 ** 2;

  /** Runs the stand-in adapter with a real harness child, SIGKILLs the harness once it is at work, and returns what the run ended with. */
  async function killedHarness(o: { agentKind: "claude" | "codex" | "opencode"; onDeath: "error" | "exit"; oomRises: boolean; hardened?: boolean }) {
    let done!: (e: Extract<RunnerEvent, { type: "run.ended" }>) => void;
    const ended = new Promise<Extract<RunnerEvent, { type: "run.ended" }>>((r) => (done = r));
    let oomCount = 4;
    const oomReports: OomKillReport[] = [];
    let guard!: RunMemGuard;
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { [o.agentKind]: fakeAdapter },
      resolveEnv: async () => ({ FAKE_HARNESS_MB: String(HARNESS_MB), FAKE_ON_DEATH: o.onDeath, ...(o.agentKind === "codex" && !o.hardened ? { FAKE_LAUNCHER: "1" } : {}), ...(o.hardened && o.agentKind === "claude" ? { CLAUDE_CODE_EXECUTABLE: process.execPath } : {}) }),
      // BOS-4449: a hardened runner's launch (the stand-in's harness is this Node). The start-up check is program-check.test.ts's
      // subject, so here every environment reads as refused, as a protected program's does.
      ...(o.hardened
        ? { programLaunch: { privateNode: process.execPath, opencode: process.execPath, codex: process.execPath }, programCheck: { proc: { ...realProc, environ: () => ({ state: "refused" as const }) } } }
        : { programLaunch: null }),
      memory: {
        peekPeak: (id) => guard.peekPeak(id),
        takePeak: (id, p) => guard.takePeak(id, p),
        oomKillCount: () => guard.readOomKillCount(),
        checkOomKill: () => guard.checkOomKill(),
        harnessKilled: (id, root) => guard.harnessKilled(id, root),
      },
      emit: (e) => {
        const update = e.type === "run.update" ? (e.update as { kind?: string; title?: string }) : null;
        if (update?.kind === "tool_call") {
          guard.sample();
          // What the kernel does: the count goes up and the harness gets SIGKILL; its adapter lives on.
          if (o.oomRises) oomCount += 1;
          // (OpenCode has no adapter: there the program the runner started is the harness.)
          process.kill(o.agentKind === "opencode" ? [...manager.runGroups().keys()][0]! : Number(update.title), "SIGKILL");
        }
        if (e.type === "run.ended") done(e);
      },
    });
    guard = new RunMemGuard({
      runGroups: () => manager.runGroups(),
      runRoots: () => manager.runRoots(),
      ceilingBytes: 0,
      onOver: () => {},
      readOomKill: () => oomCount,
      onOomKill: (r) => oomReports.push(r),
    });
    manager.handle({ type: "run.start", runId: "run-h", agentId: "a1", agentKind: o.agentKind, model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-mem-harness-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    const end = await ended;
    manager.shutdown();
    return { end, oomReports };
  }

  it.each([
    ["claude", "error", ""],
    ["claude", "exit", ""],
    ["codex", "error", ""],
    ["codex", "exit", ""],
    // BOS-4449: there Codex's adapter starts the Codex program itself, with no launcher between them.
    ["codex", "error", " on a hardened runner"],
    ["claude", "error", " on a hardened runner"],
  ] as const)("%s: counts the harness as the agent, and says it was killed for memory when its adapter ends on %s%s", async (agentKind, onDeath, where) => {
    const { end, oomReports } = await killedHarness({ agentKind, onDeath, oomRises: true, hardened: where !== "" });
    // The harness's own memory is the agent's; only the tool it started (a bare Node) counts as a child program.
    expect(end.memory!.agentPeakBytes).toBeGreaterThan(HARNESS_MB * MB);
    expect(end.memory!.childrenPeakBytes).toBeGreaterThan(0);
    expect(end.memory!.childrenPeakBytes).toBeLessThan(HARNESS_MB * MB);
    expect(end.error).toMatch(/^The agent process was killed for memory \(killed by SIGKILL\), after using up to [\d.]+ GB itself and up to [\d.]+ [GM]B in the programs it started\./);
    expect(isAgentProcessOomError(end.error)).toBe(true);
    // The runner's one report names the run, which was still live, with the harness's size.
    expect(oomReports).toHaveLength(1);
    expect(oomReports[0]!.runs).toMatchObject([{ runId: "run-h" }]);
    expect(oomReports[0]!.runs[0]!.agentPeakBytes).toBeGreaterThan(HARNESS_MB * MB);
  }, 30_000);

  it.each(["error", "exit"] as const)("a harness that dies without a memory kill keeps its adapter's own reason (%s)", async (onDeath) => {
    const { end, oomReports } = await killedHarness({ agentKind: "claude", onDeath, oomRises: false });
    expect(isAgentProcessOomError(end.error)).toBe(false);
    // On "exit" the tool still holds the adapter's stderr, so the run ends on the closed connection, not on "close".
    expect(end.error).toMatch(onDeath === "exit" ? /^Claude Code, the program the agent runs in, stopped unexpectedly/ : /the harness has gone/);
    expect(oomReports).toEqual([]);
  }, 30_000);

  it("says so too when the started program itself is killed and a program it started still holds its stderr", async () => {
    const { end } = await killedHarness({ agentKind: "opencode", onDeath: "error", oomRises: true });
    expect(isAgentProcessOomError(end.error)).toBe(true);
    expect(end.error).toContain("(killed by SIGKILL)");
  }, 30_000);
});
