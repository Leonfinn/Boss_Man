// BOS-3475 review round 1, must-fix 2: a run still in setup after run.start (not yet in the live runs) counts as live for the
// agent history clean-up, so the transcript it is about to reopen is never removed under it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude-acp.mjs");
const AGENT = "44444444-4444-4444-8444-444444444444";

describe("liveAgentIds (BOS-3475)", () => {
  it("names an agent from run.start, through its setup and its run, until the run ends", async () => {
    // The run waits in setup (reading its secrets) until the test lets it go on.
    let releaseEnv!: () => void;
    let askedForEnv!: () => void;
    const envAsked = new Promise<void>((r) => (askedForEnv = r));
    let ended!: () => void;
    const runEnded = new Promise<void>((r) => (ended = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { claude: fake },
      resolveEnv: () =>
        new Promise((resolve) => {
          releaseEnv = () => resolve({});
          askedForEnv();
        }),
      emit: (e) => e.type === "run.ended" && ended(),
    });
    expect(manager.liveAgentIds()).toEqual([]);
    manager.handle({ type: "run.start", runId: "55555555-5555-4555-8555-555555555555", agentId: AGENT, agentKind: "claude", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-live-ws-")), prompt: "hi", mcpToken: "t" } as never);
    await envAsked;
    // In setup: not a live run yet, but its agent is already named.
    expect(manager.activeSessionIds()).toEqual([]);
    expect(manager.liveAgentIds()).toEqual([AGENT]);
    releaseEnv();
    await runEnded;
    // run.ended goes out a moment before the start step settles; until then the agent still counts as live (the safe side).
    await vi.waitFor(() => expect(manager.liveAgentIds()).toEqual([]), { timeout: 10_000 });
    manager.shutdown();
  });
});
