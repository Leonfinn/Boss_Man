// BOS-4032 (adversarial review): the memory guard's stop, wired into a real run. The guard itself is tested with made-up process
// lists (run-mem-guard.test.ts); this checks that stopForMemory ends a live run once, with the plain reason, and kills its
// process group. The fake agent opens a tool call that never ends, so the run only ends because of the stop.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { overMessage } from "../src/run-mem-guard.js";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-next-step-acp.mjs");
const GIB = 1024 ** 3;

/** True while any process of the group is alive and not yet reaped (kill 0 only asks). */
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("SessionManager.stopForMemory", () => {
  it("kills the run's process group and ends the run once with the guard's reason", async () => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    let pgid: number | undefined;
    let first: boolean | undefined;
    const reason = overMessage(18 * GIB, 5 * GIB);
    const manager: SessionManager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: path.join(mkdtempSync(path.join(tmpdir(), "bm-memstop-")), "calls.jsonl"), FAKE_STEER: "none", FAKE_TOOL_MS: "0" }),
      emit: (e) => {
        events.push(e);
        // The agent is busy inside a tool call that never ends: the moment a runaway agent is caught.
        if (e.type === "run.update" && (e.update as { kind?: string }).kind === "tool_call" && first === undefined) {
          pgid = [...manager.runGroups().entries()].find(([, runId]) => runId === "run-mem")?.[0];
          first = manager.stopForMemory("run-mem", reason);
        }
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({ type: "run.start", runId: "run-mem", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-memstop-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    await ended;
    expect(first).toBe(true);
    expect(pgid).toBeGreaterThan(0);
    expect(events.filter((e) => e.type === "run.ended")).toHaveLength(1);
    expect(events.find((e) => e.type === "run.ended")).toMatchObject({ runId: "run-mem", error: reason });
    // The run is gone: a second stop (the next 2 s sample) does nothing.
    expect(manager.stopForMemory("run-mem", reason)).toBe(false);
    // The group was sent SIGKILL: wait for the kernel and Node to reap it, with a deadline.
    const deadline = Date.now() + 5_000;
    while (groupAlive(pgid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(groupAlive(pgid!)).toBe(false);
    expect(events.filter((e) => e.type === "run.ended")).toHaveLength(1);
    manager.shutdown();
  }, 15_000);
});

describe("an agent the container's OOM killer ends (BOS-4089)", () => {
  // The guard's backstop: the kernel can still act first (a run growing faster than one 2 s sample, or checks filling the
  // runner). Before this, such a run ended "The agent process exited (code null)." with nothing to say why.
  async function killedRun(oomRises: boolean) {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    let oomKills = 3;
    let killed = false;
    const manager: SessionManager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      memory: { peekPeak: () => null, takePeak: () => null, oomKillCount: () => oomKills, checkOomKill: () => oomKills, harnessKilled: () => false },
      resolveEnv: async () => ({ DUMP: path.join(mkdtempSync(path.join(tmpdir(), "bm-oom-")), "calls.jsonl"), FAKE_STEER: "none", FAKE_TOOL_MS: "0" }),
      emit: (e) => {
        events.push(e);
        // What the OOM killer does: SIGKILL, from outside the runner, while the agent is busy.
        if (e.type === "run.update" && (e.update as { kind?: string }).kind === "tool_call" && !killed) {
          killed = true;
          if (oomRises) oomKills += 1;
          const pgid = [...manager.runGroups().entries()].find(([, runId]) => runId === "run-oom")?.[0];
          process.kill(-pgid!, "SIGKILL");
        }
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({ type: "run.start", runId: "run-oom", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-oom-ws-")), prompt: "Work.", mcpToken: "t" } as never);
    await ended;
    manager.shutdown();
    expect(events.filter((e) => e.type === "run.ended")).toHaveLength(1);
    return (events.find((e) => e.type === "run.ended") as { error?: string }).error;
  }

  it("ends the run with the plain out-of-memory reason and signal when the OOM count rose (BOS-4089 & BOS-4036)", async () => {
    expect(await killedRun(true)).toBe("The agent process was killed for memory (killed by SIGKILL).");
  }, 15_000);

  it("names the signal for a SIGKILL that wasn't the OOM killer (BOS-4036)", async () => {
    expect(await killedRun(false)).toBe("The agent process exited (killed by SIGKILL).");
  }, 15_000);
});
