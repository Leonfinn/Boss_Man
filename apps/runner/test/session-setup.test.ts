// BOS-4404: a run still setting up tells the server which step it is on, a step that hangs ends the run with a named
// error, and a stop sent before the session opens ends the run and kills the agent. On 17 Dec chat runs stuck before
// "started" were ended by the server after 3 minutes while the runner kept them (its stop did nothing until a session
// existed), and nothing said which step they were stuck in.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent, RunSetupStep } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const stuck = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-stuck-session-acp.mjs");

/** Polls until the check holds, with a deadline; the test fails with what it waited for. */
async function waitFor(what: string, check: () => boolean, deadlineMs = 20_000) {
  const until = Date.now() + deadlineMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function harness(sessionOpenMs: number) {
  const events: RunnerEvent[] = [];
  const setups: Array<{ runId: string; step: RunSetupStep }> = [];
  const m = new SessionManager({
    mcpUrl: "http://127.0.0.1:1/mcp",
    stateFile: path.join(mkdtempSync(path.join(tmpdir(), "bm-state-")), "active-runs.json"),
    adapterBins: { claude: stuck },
    baseEnv: { PATH: process.env.PATH },
    resolveEnv: async () => ({}),
    emit: (e) => events.push(e),
    setup: (runId, step) => setups.push({ runId, step }),
    setupTiming: { repeatMs: 50, deadlinesMs: { "session open": sessionOpenMs } },
  });
  const runId = randomUUID();
  m.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd: mkdtempSync(path.join(tmpdir(), "bm-ws-")), prompt: "hi", mcpToken: "bm_sess_test" });
  // The agent's process, read from the manager while the run is live (its env is filtered, so the fake can't be told where to write).
  const pid = () => (m as unknown as { runs: Map<string, { child: { pid: number } }> }).runs.get(runId)!.child.pid;
  return { m, runId, events, setups, pid, ended: () => events.filter((e) => e.type === "run.ended" && e.runId === runId) as Array<Extract<RunnerEvent, { type: "run.ended" }>> };
}

describe("a run still setting up (BOS-4404)", () => {
  it("reports each step, and repeats the step it is stuck on", async () => {
    const h = harness(60_000);
    await waitFor("three reports of session open", () => h.setups.filter((s) => s.step === "session open").length >= 3);
    const order = [...new Set(h.setups.map((s) => s.step))];
    expect(order).toEqual(["secrets", "agent start", "tools check", "session open"]);
    expect(h.setups.every((s) => s.runId === h.runId)).toBe(true);
    expect(h.events.some((e) => e.type === "run.started")).toBe(false);
    h.m.handle({ type: "run.cancel", runId: h.runId });
    await waitFor("the run's end", () => h.ended().length > 0);
    // No report after the end.
    const n = h.setups.length;
    await new Promise((r) => setTimeout(r, 200)); // test-lines-ok: checks that no report follows the end, so it must let time pass
    expect(h.setups.length).toBe(n);
  });

  it("a session that never opens ends the run past its deadline, naming the step, and kills the agent", async () => {
    const h = harness(300);
    await waitFor("the session open step", () => h.setups.some((s) => s.step === "session open"));
    const pid = h.pid();
    await waitFor("the run's end", () => h.ended().length > 0);
    expect(h.ended()).toHaveLength(1);
    expect(h.ended()[0]!.stopReason).toBeNull();
    expect(h.ended()[0]!.error).toMatch(/Couldn't start: the agent didn't open its session within .* \(step: session open\)/);
    await waitFor("the agent process to be gone", () => !alive(pid));
  });

  it("a stop while the session is opening ends the run as cancelled, once, and kills the agent", async () => {
    const h = harness(60_000);
    await waitFor("the session open step", () => h.setups.some((s) => s.step === "session open"));
    const pid = h.pid();
    expect(alive(pid)).toBe(true);
    h.m.handle({ type: "run.cancel", runId: h.runId });
    await waitFor("the run's end", () => h.ended().length > 0);
    expect(h.ended()[0]).toMatchObject({ stopReason: "cancelled", error: null });
    await waitFor("the agent process to be gone", () => !alive(pid));
    expect(h.ended()).toHaveLength(1);
  });
});
