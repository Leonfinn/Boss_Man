// Plan-first tickets (R40) against the real Claude ACP adapter and the Claude Code it ships:
// the session starts in plan mode, the agent's request to leave it reaches Boss Man as a
// permission request carrying the plan, and approval lets it carry on.
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";
import { claudeAdapterBin } from "./claude-adapter.js";

/** The real Claude ACP adapter now lives in the Claude pack (DR-050, BOS-972), not the runner's node_modules:
 * this suite drives it, so it runs only where a pack is pointed at, and skips otherwise. */
const claude = claudeAdapterBin();

const PLAN = "1. Read the limiter config.\n2. Add a test for the window boundary.";
let server: http.Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

/** A model that asks to leave plan mode with PLAN, then finishes. It records what it was offered.
 * With `resends`, it does what Claude did when an unanswered plan came back refused: sends it again. */
async function planningModel(seen: { tools: string[][]; systemPlanMode: boolean; asked?: string[] }, resends = 0) {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url?.startsWith("/v1/messages/count_tokens")) return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
      const body = JSON.parse(raw || "{}");
      const tools: string[] = (body.tools ?? []).map((t: { name: string }) => t.name);
      const main = tools.includes("ExitPlanMode") || tools.includes("Bash");
      if (main) {
        seen.tools.push(tools);
        seen.asked?.push(JSON.stringify(body.messages ?? []));
        if (JSON.stringify(body.messages ?? []).toLowerCase().includes("plan mode")) seen.systemPlanMode = true;
        if (JSON.stringify(body.system ?? "").toLowerCase().includes("plan mode")) seen.systemPlanMode = true;
      }
      const answered = (body.messages ?? []).some((m: { content: unknown }) => Array.isArray(m.content) && m.content.some((c: { type?: string }) => c.type === "tool_result"));
      const id = `msg_${randomUUID().slice(0, 8)}`;
      const last = (body.messages ?? []).at(-1)?.content;
      const refused = Array.isArray(last) && last.some((c: { type?: string; is_error?: boolean }) => c.type === "tool_result" && c.is_error);
      const block = main && (!answered || (refused && resends-- > 0)) ?{ type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name: "ExitPlanMode", input: { plan: PLAN } } : { type: "text", text: main ? "BUILDING" : "Plan" };
      const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
      const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      if (!body.stream) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, type: "message", role: "assistant", model: body.model, content: [block], stop_reason: stop, stop_sequence: null, usage }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sse = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      sse("message_start", { message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
      if (block.type === "text") {
        sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
      } else {
        sse("content_block_start", { index: 0, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
        sse("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      }
      sse("content_block_stop", { index: 0 });
      sse("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
      sse("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

/** A scripted agent asks to switch mode and nobody answers. `answer` is what the runner told it. */
async function unanswered(planWakes: boolean | undefined) {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-plan-wait-"));
  const dump = path.join(dir, "answer.json");
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager: SessionManager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH },
    adapterBins: { opencode: fileURLToPath(new URL("fake-acp.mjs", import.meta.url)) },
    resolveEnv: async () => ({ DUMP: dump, FAKE_PERMISSION_KIND: "switch_mode", FAKE_PERMISSION_OPTIONS: JSON.stringify([{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }]) }),
    permissionTimeoutMs: 100,
    emit: (e) => {
      events.push(e);
      if (e.type === "run.ended") done();
    },
  });
  manager.handle({ type: "run.start", runId: "run-plan-wait", agentId: "a1", agentKind: "opencode", model: null, cwd: dir, prompt: "hi", mcpToken: "t", planWakes } as never);
  await ended;
  manager.shutdown();
  const said = events.flatMap((e) => (e.type === "run.update" ? [(e.update as { text?: string }).text ?? ""] : [])).join("");
  return { answer: JSON.parse(readFileSync(dump, "utf8")), said };
}

describe("an unanswered plan (BOS-4818)", () => {
  it("is refused where no answer would wake the run, such as a chat or a run with no ticket", async () => {
    const { answer, said } = await unanswered(undefined);
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(said).not.toContain("still waiting for an answer");
  }, 30_000);

  it("ends the turn, never refused, where the answer wakes the run", async () => {
    const { answer, said } = await unanswered(true);
    expect(answer).toEqual({ outcome: { outcome: "cancelled" } });
    expect(said).toContain("still waiting for an answer");
  }, 30_000);
});

describe.skipIf(!claude)("plan-first runs (R40)", () => {
  it("start in plan mode, send the plan for approval, and carry on once it's approved", async () => {
    const seen = { tools: [] as string[][], systemPlanMode: false };
    const url = await planningModel(seen);
    const home = mkdtempSync(path.join(tmpdir(), "bm-plan-"));
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: `${url}/mcp`,
      adapterBins: { claude: claude! },
      baseEnv: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), NO_PROXY: "127.0.0.1,localhost" },
      resolveEnv: async () => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "sk-ant-test-not-real", NO_PROXY: "127.0.0.1,localhost" }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
        if (e.type === "run.ended") done();
      },
    });
    const runId = randomUUID();
    manager.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-plan-ws-")), prompt: "Plan the change.", mcpToken: "t", mode: "plan" });
    await ended;
    manager.shutdown();

    const ask = events.find((e): e is Extract<RunnerEvent, { type: "run.permission_request" }> => e.type === "run.permission_request");
    expect(ask).toBeDefined();
    expect(ask).toMatchObject({ kind: "switch_mode", detail: PLAN });
    // "Allow" picks the option that keeps Boss Man approving each tool call, never auto or bypass.
    expect(ask!.optionKinds).toContain("allow_once");
    expect(seen.systemPlanMode).toBe(true);
    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    expect(end).toMatchObject({ stopReason: "end_turn", error: null });
    const said = events.filter((e) => e.type === "run.update" && (e.update as { kind?: string }).kind === "agent_message").map((e) => (e as { update: { text: string } }).update.text);
    expect(said.join("")).toContain("BUILDING");
  }, 120_000);

  /** One manager, one home, so a later run can reopen an earlier run's session. */
  async function planRunner(url: string, onEvent: (e: RunnerEvent, manager: SessionManager) => void = () => {}) {
    const home = mkdtempSync(path.join(tmpdir(), "bm-plan-"));
    const cwd = mkdtempSync(path.join(tmpdir(), "bm-plan-ws-"));
    const events: RunnerEvent[] = [];
    const ends = new Map<string, () => void>();
    const manager: SessionManager = new SessionManager({
      mcpUrl: `${url}/mcp`,
      adapterBins: { claude: claude! },
      baseEnv: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), NO_PROXY: "127.0.0.1,localhost" },
      resolveEnv: async () => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "sk-ant-test-not-real", NO_PROXY: "127.0.0.1,localhost" }),
      // Short, since nobody answers in these tests: it only has to be longer than a verdict sent at once.
      permissionTimeoutMs: 1000,
      emit: (e) => {
        events.push(e);
        onEvent(e, manager);
        if (e.type === "run.ended") ends.get(e.runId)?.();
      },
    });
    // planWakes by default, as on a ticket's run; a chat or ticketless run has none.
    const run = async (prompt: string, extra: { mode?: "plan"; resumeSessionId?: string; leavePlanMode?: boolean; planWakes?: boolean }) => {
      const runId = randomUUID();
      const ended = new Promise<void>((r) => ends.set(runId, r));
      manager.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: null, cwd, prompt, mcpToken: "t", planWakes: true, ...extra });
      await ended;
      const of = events.filter((e) => "runId" in e && e.runId === runId);
      return {
        asks: of.filter((e) => e.type === "run.permission_request").length,
        end: of.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended")!,
        sessionId: of.find((e): e is Extract<RunnerEvent, { type: "run.started" }> => e.type === "run.started")?.acpSessionId,
        updates: of.flatMap((e) => (e.type === "run.update" ? [e.update as { kind?: string; text?: string }] : [])),
      };
    };
    return { manager, run };
  }
  const model = () => ({ tools: [] as string[][], systemPlanMode: false, asked: [] as string[] });

  it("BOS-4818: stops waiting for an unanswered plan and ends the run, so the plan isn't sent again", async () => {
    const seen = model();
    const { manager, run } = await planRunner(await planningModel(seen, 3));
    const first = await run("Plan the change.", { mode: "plan" });
    manager.shutdown();
    expect(first.asks).toBe(1);
    expect(seen.asked).toHaveLength(1);
    expect(first.end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(first.updates.filter((u) => u.kind === "agent_message").map((u) => u.text).join("")).toContain("still waiting for an answer");
  }, 120_000);

  it("BOS-4818: keeps a message sent during the wait, and gives it after the cancelled turn with word not to resend", async () => {
    const seen = model();
    const { manager, run } = await planRunner(await planningModel(seen, 3), (e, m) => {
      if (e.type === "run.permission_request") m.handle({ type: "run.message", runId: e.runId, text: "Message from Boss Man: a comment arrived.", interrupt: false, steer: true });
    });
    const first = await run("Plan the change.", { mode: "plan" });
    manager.shutdown();
    expect(first.asks).toBe(1);
    expect(seen.asked.at(-1)).toContain("don't send the same plan again");
    expect(seen.asked.at(-1)).toContain("a comment arrived");
    expect(first.updates.filter((u) => u.kind === "message_delivered").map((u) => u.text)).toEqual(["Message from Boss Man: a comment arrived."]);
    expect(first.end).toMatchObject({ stopReason: "end_turn", error: null });
  }, 120_000);

  it("BOS-4818: a plan approved after the wait, while the run is still going, is told to it", async () => {
    const seen = model();
    let asked = "";
    const { manager, run } = await planRunner(await planningModel(seen), (e, m) => {
      if (e.type === "run.permission_request") {
        asked = e.requestId;
        m.handle({ type: "run.message", runId: e.runId, text: "One more thing.", interrupt: false, steer: true });
      }
      if (e.type === "run.update" && (e.update as { kind?: string }).kind === "message_delivered" && asked) {
        m.handle({ type: "permission.decide", runId: e.runId, requestId: asked, verdict: "allow" });
        asked = "";
      }
    });
    const first = await run("Plan the change.", { mode: "plan" });
    manager.shutdown();
    expect(seen.asked.at(-1)).toContain("Your plan was approved");
    expect(seen.asked.at(-1)).toContain("Exited Plan Mode");
    expect(first.end).toMatchObject({ stopReason: "end_turn", error: null });
  }, 120_000);

  it("BOS-4818: a run woken after the approval reopens the session out of plan mode", async () => {
    const seen = model();
    const { manager, run } = await planRunner(await planningModel(seen));
    const first = await run("Plan the change.", { mode: "plan" });
    const stays = await run("Any news?", { resumeSessionId: first.sessionId! });
    expect(stays.asks).toBe(0);
    expect(seen.asked.at(-1)).not.toContain("Exited Plan Mode");
    await run("The owner approved your plan: start building it now.", { resumeSessionId: first.sessionId!, leavePlanMode: true });
    manager.shutdown();
    expect(seen.asked.at(-1)).toContain("Exited Plan Mode");
  }, 180_000);

  it("BOS-4818: a stop during the wait still ends the run as cancelled", async () => {
    const seen = model();
    const { manager, run } = await planRunner(await planningModel(seen), (e, m) => {
      if (e.type === "run.permission_request") m.handle({ type: "run.cancel", runId: e.runId });
    });
    const first = await run("Plan the change.", { mode: "plan" });
    manager.shutdown();
    expect(first.end.stopReason).toBe("cancelled");
  }, 120_000);
});
