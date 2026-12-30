// Stop must always end a run, even one the runner never started or has lost track of.
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import type { ChatgptSignin } from "../src/chatgpt-signin.js";
import { SessionManager } from "../src/session-manager.js";

function manager(resolveEnv: () => Promise<Record<string, string>>, chatgpt?: ChatgptSignin) {
  const events: RunnerEvent[] = [];
  const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv: { PATH: process.env.PATH }, resolveEnv, chatgpt, emit: (e) => events.push(e), adapterBins: { claude: "/nonexistent/adapter", codex: "/nonexistent/adapter" } });
  return { m, events };
}

const start = (m: SessionManager, runId: string) =>
  m.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd: mkdtempSync(path.join(tmpdir(), "bm-stop-")), prompt: "x", mcpToken: "bm_x" });

/** A step of the setup that hangs until the test lets it go; `reached` is called when the setup gets to it. */
function heldStep<T>(value: T) {
  let release!: () => void;
  const until = new Promise<T>((r) => (release = () => r(value)));
  return { reached: vi.fn(() => until), release };
}

const TIMEOUT = { timeout: 20_000 };

describe("stopping a run", () => {
  it("ends a run the runner doesn't know, so the server stops waiting on it", () => {
    const { m, events } = manager(async () => ({}));
    const runId = randomUUID();
    m.handle({ type: "run.cancel", runId });
    expect(events).toEqual([{ type: "run.ended", runId, stopReason: "cancelled", error: null }]);
  });

  it("ends a run stopped while it is still being set up, before its agent starts", async () => {
    const secrets = heldStep<Record<string, string>>({});
    const { m, events } = manager(secrets.reached);
    const runId = randomUUID();
    start(m, runId);
    await vi.waitFor(() => expect(secrets.reached).toHaveBeenCalled(), TIMEOUT);
    m.handle({ type: "run.cancel", runId });
    expect(events).toEqual([]);
    secrets.release();
    await vi.waitFor(() => expect(events).toEqual([{ type: "run.ended", runId, stopReason: "cancelled", error: null }]), TIMEOUT);
  });

  // BOS-4885: an unfenced run first waits for the ChatGPT login to go, so a Stop can land in that wait too.
  it("ends a run stopped while the ChatGPT login is being removed, before its agent starts", async () => {
    const removal = heldStep<void>(undefined);
    const { m, events } = manager(async () => ({}), { removeForUnfenced: removal.reached } as unknown as ChatgptSignin);
    const runId = randomUUID();
    start(m, runId);
    await vi.waitFor(() => expect(removal.reached).toHaveBeenCalled(), TIMEOUT);
    m.handle({ type: "run.cancel", runId });
    expect(events).toEqual([]);
    removal.release();
    await vi.waitFor(() => expect(events).toEqual([{ type: "run.ended", runId, stopReason: "cancelled", error: null }]), TIMEOUT);
  });
});
