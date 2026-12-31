import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-owner-chat-acp.mjs");
const SILENT_PROMPT = "You ended without writing your reply to the owner. Write it now: what you found and what you changed.";

async function run(opts: { replies: Array<{ text?: string; stop?: string }>; ownerChat?: boolean }) {
  const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-owner-chat-")), "calls.jsonl");
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fake },
    resolveEnv: async () => ({ DUMP: dump, FAKE_REPLIES: JSON.stringify(opts.replies) }),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({
    type: "run.start",
    runId: "run-owner-chat",
    agentId: "a1",
    agentKind: "opencode",
    model: null,
    cwd: mkdtempSync(path.join(tmpdir(), "bm-owner-chat-ws-")),
    prompt: "Answer the owner.",
    mcpToken: "t",
    ...(opts.ownerChat ? { ownerChat: true } : {}),
  } as never);
  await ended;
  manager.shutdown();
  const calls = existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; text: string }) : [];
  const messages = events
    .filter((e) => e.type === "run.update" && (e.update as { kind?: string }).kind === "agent_message")
    .map((e) => (e as { update: { text: string } }).update.text);
  return { calls, messages, ended: events.find((e) => e.type === "run.ended") };
}

describe("a silent owner chat run is asked once more (BOS-4870)", () => {
  it("asks once more in the same session and sends the text it then writes as the reply", async () => {
    const r = await run({ ownerChat: true, replies: [{ stop: "end_turn" }, { text: "I found the cause and fixed it.", stop: "end_turn" }] });
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt", "session/prompt"]);
    expect(r.calls[0]!.text).toContain("Answer the owner.");
    expect(r.calls[1]!.text).toBe(SILENT_PROMPT);
    expect(r.messages).toEqual(["I found the cause and fixed it."]);
    expect(r.ended).toMatchObject({ stopReason: "end_turn", error: null });
  }, 30_000);

  it("does not ask a third time when the second turn is silent too", async () => {
    const r = await run({ ownerChat: true, replies: [{ stop: "end_turn" }, { stop: "end_turn" }] });
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt", "session/prompt"]);
    expect(r.calls[1]!.text).toBe(SILENT_PROMPT);
    expect(r.messages).toEqual([]);
    expect(r.ended).toMatchObject({ stopReason: "end_turn", error: null });
  }, 30_000);

  it.each(["max_tokens", "refusal", "cancelled"])("does not ask again when the run ends on %s", async (stop) => {
    const r = await run({ ownerChat: true, replies: [{ stop }] });
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt"]);
    expect(r.messages).toEqual([]);
    expect(r.ended).toMatchObject({ stopReason: stop, error: null });
  }, 30_000);

  it("does not ask again on a run that is not an owner chat", async () => {
    const r = await run({ replies: [{ stop: "end_turn" }, { text: "Unasked.", stop: "end_turn" }] });
    expect(r.calls.map((c) => c.method)).toEqual(["session/prompt"]);
    expect(r.messages).toEqual([]);
    expect(r.ended).toMatchObject({ stopReason: "end_turn", error: null });
  }, 30_000);
});
