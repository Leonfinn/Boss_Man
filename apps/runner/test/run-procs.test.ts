// BOS-4084: a run's shell commands sit in sessions and process groups of their own (OpenCode 1.19.3, Claude Code), so the old
// stop (signal the started program's group) left them running and the per-run memory and CPU figures (summed by group) missed
// them. These tests start real runs whose agent starts such a command, orphaned as BOS-4046 p10's `sleep 300` was
// (fake-setsid-acp.mjs), and check the runner's own stop, shutdown, model-list probe and figures. On the code before the change
// the leaf survives every stop and counts nowhere.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { readProcCpu } from "../src/cpu-sampler.js";
import { probeModels } from "../src/models-probe.js";
import { readProcMem, RunMemGuard } from "../src/run-mem-guard.js";
import { markIn, parseStatRow, RunProcs, stopRun, type ProcRow } from "../src/run-procs.js";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-setsid-acp.mjs");
const MB = 1024 ** 2;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The process's group, from /proc (the leaf must really be outside its run's group for these tests to mean anything). */
const pgrpOf = (pid: number) => parseStatRow(pid, readFileSync(`/proc/${pid}/stat`, "utf8"))!.pgrp;

async function waitFor<T>(what: string, get: () => T | undefined | false, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Leaves the tests started, killed at the end whatever happened, so a failing test leaves nothing behind on the runner. */
const leaves: number[] = [];
afterEach(() => {
  for (const pid of leaves.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone: the stop worked
    }
  }
});

function manager(env: Record<string, string> = {}) {
  const events: RunnerEvent[] = [];
  const m = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    resolveEnv: async () => env,
    emit: (e) => events.push(e),
  });
  const ended = (runId: string) => events.some((e) => e.type === "run.ended" && e.runId === runId);
  return { m, events, ended };
}

/** Starts a run of the fake agent and waits until its orphaned command is up; returns the command's pid and the run's group. */
async function startRun(m: SessionManager, runId: string, pidsFile: string) {
  m.handle({ type: "run.start", runId, agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-procs-ws-")), prompt: "Work.", mcpToken: "t" } as never);
  const leaf = await waitFor(`run ${runId}'s command`, () => {
    let text = "";
    try {
      text = readFileSync(pidsFile, "utf8");
    } catch {
      return undefined;
    }
    return Number(text.trim().split("\n")[0]) || undefined;
  });
  leaves.push(leaf);
  const root = await waitFor(`run ${runId}'s group`, () => [...m.runGroups()].find(([, id]) => id === runId)?.[0]);
  // The case under test: the command is in a group of its own and is no child of the agent.
  expect(pgrpOf(leaf)).not.toBe(root);
  expect(parseStatRow(leaf, readFileSync(`/proc/${leaf}/stat`, "utf8"))!.ppid).not.toBe(root);
  // ...and its parent ("mid") has exited, so the group rule (group plus descendants) no longer reaches it. Until then the leaf
  // is mid's child and mid the agent's, which made the memory test's two figures equal on GitHub's slower machine.
  await waitFor(`run ${runId}'s command to be orphaned`, () => !new RunProcs().owners([{ pid: root, mark: null }]).has(leaf));
  return { leaf, root };
}

const pidsFile = () => path.join(mkdtempSync(path.join(tmpdir(), "bm-procs-")), "pids");

describe("which processes are a run's", () => {
  const rows: ProcRow[] = [
    { pid: 10, ppid: 1, pgrp: 10, start: "1" }, // the agent, leading its group
    { pid: 11, ppid: 10, pgrp: 11, start: "1" }, // a shell command in a session of its own, carrying the mark
    { pid: 12, ppid: 11, pgrp: 11, start: "1" }, // its child, started with a cleared environment
    { pid: 13, ppid: 1, pgrp: 13, start: "1" }, // an orphaned command, carrying the mark
    { pid: 20, ppid: 1, pgrp: 20, start: "1" }, // another run's agent
    { pid: 21, ppid: 1, pgrp: 21, start: "1" }, // another run's orphaned command
    { pid: 30, ppid: 1, pgrp: 30, start: "1" }, // the runner's own process, no mark
  ];
  const environ: Record<number, string> = { 10: "A=1\0BOSSMAN_RUN_MARK=m1\0", 11: "BOSSMAN_RUN_MARK=m1\0", 13: "X=1\0BOSSMAN_RUN_MARK=m1", 20: "BOSSMAN_RUN_MARK=m2", 21: "BOSSMAN_RUN_MARK=m2\0" };
  const finder = () => new RunProcs((f) => environ[Number(f.split("/")[2])] ?? null, () => []);

  it("is its group, its mark and their descendants, and never another run's", () => {
    const owners = finder().owners([{ pid: 10, mark: "m1" }, { pid: 20, mark: "m2" }], rows);
    expect([...owners].sort((a, b) => a[0] - b[0])).toEqual([
      [10, 10],
      [11, 10],
      [12, 10],
      [13, 10],
      [20, 20],
      [21, 20],
    ]);
  });

  it("without a mark is the group and its descendants only (what the old rule could see, plus children)", () => {
    // 13 is lost: no group, no living parent in the run, and no mark to look for. That is the case the mark is for.
    expect([...finder().owners([{ pid: 10, mark: null }], rows).keys()].sort()).toEqual([10, 11, 12]);
  });

  it("reads the mark from a NUL-separated environment", () => {
    expect(markIn("A=1\0BOSSMAN_RUN_MARK=abc\0B=2")).toBe("abc");
    expect(markIn("NOT_BOSSMAN_RUN_MARK=abc\0")).toBeNull();
    expect(markIn("BOSSMAN_RUN_MARK=\0")).toBeNull();
  });

  it("never signals the runner itself, even if it carried a run's mark", () => {
    const sent: number[] = [];
    const me = process.pid;
    const f = new RunProcs((file) => (file.endsWith("/stat") ? `${me} (node) S 1 ${me} ${me}` : "BOSSMAN_RUN_MARK=m9"), () => [String(me)]);
    expect(f.pidsOf({ pid: 999_999_999, mark: "m9" })).toEqual([me]);
    stopRun({ pid: 999_999_999, mark: "m9" }, 0, f, (pid) => void sent.push(pid));
    expect(sent).toEqual([-999_999_999]);
  });
});

describe("stopping a run (BOS-4084)", () => {
  it("a cancelled run leaves none of its processes, including a command in a session of its own whose parent is gone", async () => {
    const file = pidsFile();
    const { m, ended } = manager({ FAKE_CHILD_PIDS: file });
    const { leaf, root } = await startRun(m, "run-a", file);
    m.handle({ type: "run.cancel", runId: "run-a" });
    await waitFor("the run to end", () => ended("run-a"));
    await waitFor("the run's command to be gone", () => !alive(leaf) && !alive(root), 15_000);
    m.shutdown();
  }, 45_000);

  it("leaves a second run of the same agent untouched, and the runner's shutdown stops that one and its command", async () => {
    const fileA = pidsFile();
    const fileB = pidsFile();
    const env: Record<string, string> = { FAKE_CHILD_PIDS: fileA };
    const { m, ended } = manager(env);
    const a = await startRun(m, "run-a", fileA);
    env.FAKE_CHILD_PIDS = fileB;
    const b = await startRun(m, "run-b", fileB);
    m.handle({ type: "run.cancel", runId: "run-a" });
    await waitFor("run A to end", () => ended("run-a"));
    await waitFor("run A's command to be gone", () => !alive(a.leaf), 15_000);
    // Past run A's whole stop (5 s grace, then a second SIGKILL pass a second later): run B and its command are still going.
    await new Promise((r) => setTimeout(r, 6_500)); // test-lines-ok: the stop's own grace has to pass before "untouched" means anything
    expect(alive(b.leaf)).toBe(true);
    expect(alive(b.root)).toBe(true);
    expect(ended("run-b")).toBe(false);
    m.shutdown();
    await waitFor("run B's command to be gone after shutdown", () => !alive(b.leaf) && !alive(b.root), 15_000);
  }, 60_000);

  it("the model-list probe ends what its adapter started, through the same stop", async () => {
    const file = pidsFile();
    const models = await probeModels("claude", { FAKE_CHILD_PIDS: file }, { baseEnv: { PATH: process.env.PATH }, adapterBin: fake, timeoutMs: 30_000 });
    expect(models.map((x) => x.value)).toContain("default");
    const leaf = Number(readFileSync(file, "utf8").trim());
    leaves.push(leaf);
    await waitFor("the probe's command to be gone", () => !alive(leaf), 15_000);
  }, 45_000);
});

describe("a run's memory and CPU figures (BOS-4084)", () => {
  it("include a command in a session of its own, which the group alone counts nowhere", async () => {
    const file = pidsFile();
    // FAKE_MID_EXIT_MS: mid lingers after the leaf is up, as on GitHub's machine, so the wait for the orphaning is exercised.
    const { m } = manager({ FAKE_CHILD_PIDS: file, FAKE_CHILD_MB: "200", FAKE_CHILD_CPU_MS: "800", FAKE_MID_EXIT_MS: "1500" });
    try {
      const { root } = await startRun(m, "run-a", file);
      const sum = (rows: Array<{ pgrp: number; anonBytes: number }>) => rows.filter((r) => r.pgrp === root).reduce((n, r) => n + r.anonBytes, 0);
      const byGroup = sum(readProcMem(new Set([root]))); // the rule before the change
      const byRun = sum(readProcMem(m.runRoots()));
      // The command holds 200 MB, all touched: at least 190 MB of it shows in the run's figure and none in the group's.
      expect(byRun - byGroup).toBeGreaterThan(190 * MB);

      const cpu = (rows: Array<{ pgrp: number; ticks: number }>) => rows.filter((r) => r.pgrp === root).reduce((n, r) => n + r.ticks, 0) / 100;
      const cpuByGroup = cpu(readProcCpu([{ pid: root, mark: null }]));
      const cpuByRun = cpu(readProcCpu(m.runRoots()));
      // It burned 800 ms of CPU before saying it was up; ticks are 10 ms, so at least 0.7 s of it is in the run's figure.
      expect(cpuByRun - cpuByGroup).toBeGreaterThan(0.7);

      // And the memory guard acts on it: a ceiling just above what the group alone uses stops the run.
      const stopped: string[] = [];
      const guard = new RunMemGuard({ runGroups: () => m.runGroups(), runRoots: () => m.runRoots(), ceilingBytes: byGroup + 100 * MB, onOver: (id) => stopped.push(id) });
      guard.sample();
      expect(stopped).toEqual(["run-a"]);
    } finally {
      m.shutdown();
    }
  }, 45_000);
});
