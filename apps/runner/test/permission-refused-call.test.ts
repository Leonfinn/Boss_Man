// BOS-4079: the runner marks a failed tool call as refused: true so the server logs it with the run, agent and ticket
// (BOS-306). OpenCode 1.19.3 and 2.5.0 use different refusal text from Claude Code; all three must set refused: true,
// while non-refusal failures and completed calls carrying refusal text must not.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-acp.mjs");
const permOptions = [
  { optionId: "a1", name: "Allow", kind: "allow_once" },
  { optionId: "r1", name: "Reject", kind: "reject_once" },
];

async function runToolUpdate(
  agentKind: "opencode" | "claude",
  updates: Array<{ sessionUpdate: "tool_call" | "tool_call_update"; toolCallId: string; title?: string; kind?: string; status: string; content?: Array<{ type: "content"; content: { type: "text"; text: string } }> }>,
) {
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager: SessionManager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { [agentKind]: fake },
    resolveEnv: async () => ({
      FAKE_PERMISSION_OPTIONS: JSON.stringify(permOptions),
      FAKE_TOOL_UPDATE: JSON.stringify(updates),
    }),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.permission_request") {
        manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "deny" });
      }
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({
    type: "run.start",
    runId: "run-refused",
    agentId: "a1",
    agentKind,
    model: null,
    cwd: mkdtempSync(path.join(tmpdir(), "bm-perm-refused-ws-")),
    prompt: "hi",
    mcpToken: "t",
  } as never);
  await ended;
  manager.shutdown();
  return events
    .filter((e): e is Extract<RunnerEvent, { type: "run.update" }> => e.type === "run.update")
    .map((e) => e.update as Record<string, unknown>);
}

const failedCall = (text: string) => [
  {
    sessionUpdate: "tool_call_update" as const,
    toolCallId: "tc-1",
    title: "touch /tmp/x",
    kind: "execute",
    status: "failed",
    content: [{ type: "content" as const, content: { type: "text" as const, text } }],
  },
];

describe("permission refusal marking on failed tool calls (BOS-4079)", () => {
  it("marks OpenCode 1.19.3 refusal wording with refused: true", async () => {
    const updates = await runToolUpdate("opencode", failedCall("The user rejected permission to use this specific tool call."));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ kind: "tool_call_update", status: "failed", refused: true });
  }, 30_000);

  it("marks OpenCode 2.5.0 refusal wording with refused: true", async () => {
    const updates = await runToolUpdate("opencode", failedCall("The user declined this tool call"));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ kind: "tool_call_update", status: "failed", refused: true });
  }, 30_000);

  it("still marks Claude Code refusal wording with refused: true", async () => {
    const updates = await runToolUpdate("claude", failedCall("User refused permission"));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ kind: "tool_call_update", status: "failed", refused: true });
  }, 30_000);

  it("does not mark non-refusal tool failures as refused", async () => {
    for (const text of ["Permission denied", "exit code 1"]) {
      const updates = await runToolUpdate("opencode", failedCall(text));
      expect(updates).toHaveLength(1);
      expect(updates[0]?.refused).toBeUndefined();
    }
  }, 30_000);

  it("does not mark a completed tool call as refused even if its output contains refusal text", async () => {
    const updates = await runToolUpdate("opencode", [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        title: "cat notes.txt",
        kind: "read",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "The user rejected permission to use this specific tool call." } }],
      },
    ]);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.refused).toBeUndefined();
  }, 30_000);
});
