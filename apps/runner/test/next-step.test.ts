// BOS-3731: a message sent atNextStep to an agent that can't be steered (OpenCode) is delivered as a new turn once its
// open tool calls end, instead of when its whole job ends. The turn is cancelled once; an agent that can be steered is
// steered and never cancelled. The fake agent's first prompt is the whole job, like OpenCode's: it ends only on a cancel.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-next-step-acp.mjs");

type Env = { FAKE_STEER: "none" | "injected"; FAKE_TOOL_MS: string; FAKE_TURN_MS?: string };

async function run(env: Env, texts: string[], nextStep?: { waitMs?: number; pollMs?: number }) {
  const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-nextstep-")), "calls.jsonl");
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  let manager!: SessionManager;
  let sent = false;
  manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    // The fake is modelled on OpenCode 2.x; say so rather than making the runner launch it for `--version`, which
    // would wait on the fake's stdin (BOS-3540).
    opencodeMajor: 2,
    resolveEnv: async () => ({ DUMP: dump, ...env }),
    atNextStep: { pollMs: 25, ...nextStep },
    emit: (e) => {
      events.push(e);
      // The agent's first tool call is open now: this is the moment a wrap-up arrives in a real run.
      if (e.type === "run.update" && (e.update as { kind?: string }).kind === "tool_call" && !sent) {
        sent = true;
        for (const text of texts) manager.handle({ type: "run.message", runId: "run-next", text, interrupt: false, steer: true, atNextStep: true } as never);
      }
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({ type: "run.start", runId: "run-next", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-nextstep-ws-")), prompt: "Work.", mcpToken: "t" } as never);
  await ended;
  manager.shutdown();
  const calls = existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; text?: string }) : [];
  const delivered = events.filter((e) => e.type === "run.update" && (e.update as { kind?: string }).kind === "message_delivered").map((e) => (e as { update: Record<string, unknown> }).update);
  return { calls, delivered, started: events.find((e) => e.type === "run.started") as { steering?: boolean } | undefined, ended: events.find((e) => e.type === "run.ended") };
}

describe("a message at the agent's next step (BOS-3731)", () => {
  it("an agent that can't be steered gets it as a new turn after the open tool call ends, with one session/cancel", async () => {
    const r = await run({ FAKE_STEER: "none", FAKE_TOOL_MS: "600" }, ["Please wrap up."]);
    // The cancel comes after the call ended, not while it ran; then the text is the next prompt.
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt", "tool_done", "session/cancel", "session/prompt"]);
    expect(r.calls[3]!.text).toBe("Please wrap up.");
    expect(r.delivered).toEqual([{ kind: "message_delivered", text: "Please wrap up.", fullLength: 15 }]);
    expect(r.started?.steering).toBe(false);
    expect(r.ended).toMatchObject({ stopReason: "end_turn", error: null });
  }, 15_000);

  it("two messages while one waits share the one cancel and arrive together", async () => {
    const r = await run({ FAKE_STEER: "none", FAKE_TOOL_MS: "600" }, ["First.", "Second."]);
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt", "tool_done", "session/cancel", "session/prompt"]);
    expect(r.calls[3]!.text).toBe("First.\n\nSecond.");
    expect(r.delivered).toHaveLength(1);
  }, 15_000);

  it("a tool call that never ends is cut off when the wait is up, once", async () => {
    const r = await run({ FAKE_STEER: "none", FAKE_TOOL_MS: "0" }, ["Please wrap up."], { waitMs: 300 });
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt", "session/cancel", "session/prompt"]);
    expect(r.calls[2]!.text).toBe("Please wrap up.");
    expect(r.ended).toMatchObject({ stopReason: "end_turn", error: null });
  }, 15_000);

  it("an agent that can be steered is steered inside its turn and never cancelled", async () => {
    const r = await run({ FAKE_STEER: "injected", FAKE_TOOL_MS: "600", FAKE_TURN_MS: "1500" }, ["Please wrap up."]);
    const methods = r.calls.map((c) => c.method);
    expect(methods).toEqual(["session/prompt", "_session/steering", "tool_done"]);
    expect(methods).not.toContain("session/cancel");
    expect(r.delivered).toEqual([{ kind: "message_delivered", text: "Please wrap up.", fullLength: 15, steered: true }]);
    expect(r.started?.steering).toBe(true);
  }, 15_000);
});
