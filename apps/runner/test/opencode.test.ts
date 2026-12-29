// OpenCode runs as `opencode acp`. The fake checks how the runner starts it; the gated test uses the real binary.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { levelFor, probeLandlock } from "../src/fence.js";
import { probeModels } from "../src/models-probe.js";
import { startMcpServer, type McpCall } from "./mcp-server.js";
import { prepareOpencodeConfigHome } from "../src/opencode-config-home.js";
import { adapterArgs, defaultBin, opencodeEnv, SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-opencode.mjs");

async function run(opts: { model: string | null; boardToolsOnly?: boolean; secrets?: Record<string, string>; thinking?: string }) {
  const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-oc-")), "dump.json");
  const events: RunnerEvent[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const manager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH, AGENT_BROWSER_ARGS: "--no-sandbox", SOME_RUNNER_ONLY_SETTING: "kept back" },
    adapterBins: { opencode: fake },
    resolveEnv: async () => ({ DUMP: dump, ...opts.secrets }),
    emit: (e) => (events.push(e), e.type === "run.ended" && done()),
  });
  manager.handle({ type: "run.start", runId: "r1", agentId: "a1", agentKind: "opencode", model: opts.model, cwd: mkdtempSync(path.join(tmpdir(), "bm-oc-ws-")), prompt: "hi", mcpToken: "t", ...(opts.boardToolsOnly ? { boardToolsOnly: true } : {}), ...(opts.thinking ? { thinking: opts.thinking } : {}) } as never);
  await ended;
  manager.shutdown();
  return { events, dump: JSON.parse(readFileSync(dump, "utf8")) };
}

describe("opencode agent kind", () => {
  it("passes the add-ons' settings through to the agent, and nothing else from the runner", async () => {
    const { dump } = await run({ model: null });
    expect(dump.browserArgs).toBe("--no-sandbox");
    expect(dump.runnerOnly).toBeNull();
  });

  it("sets the thinking level through the effort option, and leaves one the model doesn't offer at its default", async () => {
    const high = await run({ model: "b/two", thinking: "high" });
    expect(high.dump.effort).toBe("high");
    const max = await run({ model: "b/two", thinking: "max" });
    expect(max.dump.effort).toBeNull();
    expect(max.events.some((e) => e.type === "runner.log" && e.message.includes('"max" thinking level'))).toBe(true);
  });

  it("starts `opencode acp` from PATH", () => {
    expect(defaultBin("opencode")).toBe("opencode");
    expect(adapterArgs("opencode")).toEqual(["acp"]);
    expect(adapterArgs("claude")).toEqual([]);
  });

  it("passes acp, asks for approvals, keeps owner config, and selects the model", async () => {
    const { events, dump } = await run({ model: "b/two", secrets: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { x: {} }, permission: { read: "allow" } }) } });
    expect(dump.argv).toEqual(["acp"]);
    expect(dump.autoupdateOff).toBe("1");
    expect(dump.config).toMatchObject({ autoupdate: false, provider: { x: {} }, permission: { read: "allow", edit: "ask", bash: "ask", webfetch: "ask", external_directory: "ask" }, disabled_providers: ["opencode"] });
    expect(dump.model).toBe("b/two");
    expect(events.find((e) => e.type === "run.started")).toMatchObject({ model: "b/two" });
    expect(events.find((e) => e.type === "run.ended")).toMatchObject({ stopReason: "end_turn", error: null });
  });

  it("keeps the loop going after a refused tool call, and keeps the owner's other experimental keys (BOS-870)", async () => {
    const plain = await run({ model: "b/two" });
    expect(plain.dump.config.experimental).toEqual({ continue_loop_on_deny: true });
    const kept = await run({ model: "b/two", secrets: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ experimental: { foo: 1 } }) } });
    expect(kept.dump.config.experimental).toEqual({ foo: 1, continue_loop_on_deny: true });
    const chat = await run({ model: "b/two", boardToolsOnly: true });
    expect(chat.dump.config.experimental.continue_loop_on_deny).toBe(true);
    expect(chat.dump.config.permission).toMatchObject({ edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" });
  });

  it("ends the run without quoting a malformed config secret", async () => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH }, adapterBins: { opencode: fake }, resolveEnv: async () => ({ OPENCODE_CONFIG_CONTENT: '{"apiKey":"sk-secret-value"' }), emit: (e) => (events.push(e), e.type === "run.ended" && done()) });
    manager.handle({ type: "run.start", runId: "r2", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-oc-ws-")), prompt: "hi", mcpToken: "t" } as never);
    await ended;
    manager.shutdown();
    const end = events.find((e) => e.type === "run.ended") as { error: string };
    // BOS-3771: it says what to fix and where, and no longer reads as a failure to load the company's keys.
    expect(end.error).toBe("The OpenCode settings text isn't valid, so OpenCode couldn't start. Fix the OPENCODE_CONFIG_CONTENT entry in Settings → Secrets (it must be JSON) and run again.");
    expect(end.error).not.toContain("sk-secret-value");
  });

  it("denies edits and commands in board-tools-only chats, and leaves the model alone when it is already selected", async () => {
    const { dump } = await run({ model: "a/one", boardToolsOnly: true });
    expect(dump.config.permission).toMatchObject({ edit: "deny", bash: "deny", webfetch: "deny" });
    expect(dump.model).toBeNull();
  });

  it("holds a new OpenCode run while the database is vacuumed, then starts it (BOS-616)", async () => {
    const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-oc-")), "dump.json");
    const order: string[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: dump }),
      emit: (e) => {
        if (e.type === "run.started") order.push("started");
        if (e.type === "runner.log" && e.message.includes("database is compacted")) order.push("waiting");
        if (e.type === "run.ended") done();
      },
    });
    const vacuum = manager.whileOpencodeIdle(async () => {
      manager.handle({ type: "run.start", runId: "r3", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-oc-ws-")), prompt: "hi", mcpToken: "t" } as never);
      expect(await manager.whileOpencodeIdle(async () => "second")).toBeNull(); // one hold at a time
      await new Promise((r) => setTimeout(r, 500));
      order.push("vacuumed");
      return "first";
    });
    expect(await vacuum).toBe("first");
    await ended;
    manager.shutdown();
    expect(order).toEqual(["waiting", "vacuumed", "started"]);
    // Idle again: the next hold runs.
    expect(await manager.whileOpencodeIdle(async () => "again")).toBe("again");
  });

  it("lets a held OpenCode run go at the hold's backstop, even if the job never settles (BOS-622)", async () => {
    const dump = path.join(mkdtempSync(path.join(tmpdir(), "bm-oc-")), "dump.json");
    const order: string[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: dump }),
      emit: (e) => {
        if (e.type === "run.started") order.push("started");
        if (e.type === "run.ended") done();
      },
    });
    let finish!: () => void;
    const stuck = manager.whileOpencodeIdle(() => new Promise<string>((r) => (finish = () => r("late"))), 300);
    manager.handle({ type: "run.start", runId: "r4", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(tmpdir(), "bm-oc-ws-")), prompt: "hi", mcpToken: "t" } as never);
    await ended; // started and finished while the job was still stuck
    expect(order).toEqual(["started"]);
    finish();
    expect(await stuck).toBe("late");
    manager.shutdown();
  });

  it("whileOpencodeDatabaseIdle bounded window: holds new runs, waits for the live run up to a deadline, then works for a fixed time (BOS-4519)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-oc-bounded-"));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: path.join(root, "dump.json") }),
      emit: () => {},
    });
    // The plain hold is refused while an unfenced OpenCode run is live; a bounded one with no time to wait is refused too and lets go.
    // A live run is stood in by an entry in the manager's run table (the fake adapter exits too fast to stay live).
    const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
    runs.set("r-live", { agentKind: "opencode", fenced: false, agentId: "a1" });
    expect(await manager.whileOpencodeDatabaseIdle(null, async () => "plain")).toBeNull();
    expect(await manager.whileOpencodeDatabaseIdle(null, async () => "bounded", undefined, { waitMs: 50, workMs: 1000, pollMs: 10 })).toBeNull();
    // A live run that ends inside the wait lets the bounded window start, and a run that starts meanwhile is held.
    setTimeout(() => runs.delete("r-live"), 100);
    expect(await manager.whileOpencodeDatabaseIdle(null, async () => "after-end", undefined, { waitMs: 5000, workMs: 1000, pollMs: 10 })).toBe("after-end");
    runs.set("r-live", { agentKind: "opencode", fenced: false, agentId: "a1" });
    runs.delete("r-live");
    // Idle now: the bounded window runs fn, shouldYield is false at first and flips true once workMs has passed, and the hold is let go.
    const out = await manager.whileOpencodeDatabaseIdle(null, async ({ shouldYield }) => {
      const first = shouldYield();
      for (let i = 0; i < 500 && !shouldYield(); i++) await new Promise((r) => setTimeout(r, 20));
      return { first, later: shouldYield() };
    }, undefined, { waitMs: 1000, workMs: 100, pollMs: 10 });
    expect(out).toEqual({ first: false, later: true });
    expect(await manager.whileOpencodeDatabaseIdle(null, async () => "free")).toBe("free");
  });

  it("whileOpencodeDatabaseIdle holds only that database's runs and signals shouldYield when a run waits (BOS-4515)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-oc-dbhold-"));
    const dumpShared = path.join(root, "dump-shared.json");
    const order: string[] = [];
    let sharedEnded!: () => void;
    const sharedDone = new Promise<void>((r) => (sharedEnded = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH },
      adapterBins: { opencode: fake },
      resolveEnv: async () => ({ DUMP: dumpShared }),
      emit: (e) => {
        if (e.type === "run.started") order.push("started");
        if (e.type === "run.ended") sharedEnded();
      },
    });
    const sharedHold = manager.whileOpencodeDatabaseIdle(null, async ({ shouldYield }) => {
      expect(shouldYield()).toBe(false);
      // A second hold on the same shared DB is refused while active.
      expect(await manager.whileOpencodeDatabaseIdle(null, async () => "second")).toBeNull();
      manager.handle({ type: "run.start", runId: "r-shared", agentId: "a1", agentKind: "opencode", model: null, cwd: mkdtempSync(path.join(root, "ws-")), prompt: "hi", mcpToken: "t" } as never);
      for (let i = 0; i < 500 && !shouldYield(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(shouldYield()).toBe(true);
      order.push("yielded");
      return "ok";
    });
    expect(await sharedHold).toBe("ok");
    await sharedDone;
    expect(order).toEqual(["yielded", "started"]);
    manager.shutdown();

    // Per-agent isolation on fenced runs: holding george's DB does not block zippy, and signals shouldYield only when george arrives.
    const { level } = levelFor(probeLandlock().abi);
    if (level !== "unavailable") {
      const georgeId = randomUUID();
      const zippyId = randomUUID();
      const agentsRoot = path.join(root, "agents");
      const runTmpRoot = path.join(root, "run-tmp");
      const georgeCwd = path.join(root, "ws-george");
      const zippyCwd = path.join(root, "ws-zippy");
      mkdirSync(georgeCwd, { recursive: true });
      mkdirSync(zippyCwd, { recursive: true });
      const fencedOrder: string[] = [];
      let zippyDone!: () => void;
      let georgeDone!: () => void;
      const zippyEnded = new Promise<void>((r) => (zippyDone = r));
      const georgeEnded = new Promise<void>((r) => (georgeDone = r));
      const fencedManager = new SessionManager({
        mcpUrl: "http://127.0.0.1:9/mcp",
        baseEnv: { PATH: process.env.PATH },
        adapterBins: { opencode: fake },
        fence: { level, agentsRoot, runTmpRoot },
        resolveEnv: async (agentId) => ({ DUMP: path.join(agentId === zippyId ? zippyCwd : georgeCwd, "dump.json") }),
        emit: (e) => {
          if (e.type === "run.started") fencedOrder.push(`started:${e.agentId === zippyId ? "zippy" : "george"}`);
          if (e.type === "run.ended") {
            if (e.runId === zippyRunId) zippyDone();
            if (e.runId === georgeRunId) georgeDone();
          }
        },
      });
      const zippyRunId = randomUUID();
      const georgeRunId = randomUUID();
      const georgeHold = fencedManager.whileOpencodeDatabaseIdle(georgeId, async ({ shouldYield }) => {
        // Zippy runs to completion while george's DB is held, without triggering george's shouldYield.
        fencedManager.handle({ type: "run.start", runId: zippyRunId, agentId: zippyId, agentKind: "opencode", model: null, cwd: zippyCwd, prompt: "hi", mcpToken: "t", fence: true } as never);
        await zippyEnded;
        expect(shouldYield()).toBe(false);
        // Now george arrives -> waits on george's hold and flips shouldYield to true.
        fencedManager.handle({ type: "run.start", runId: georgeRunId, agentId: georgeId, agentKind: "opencode", model: null, cwd: georgeCwd, prompt: "hi", mcpToken: "t", fence: true } as never);
        for (let i = 0; i < 500 && !shouldYield(); i++) await new Promise((r) => setTimeout(r, 20));
        expect(shouldYield()).toBe(true);
        fencedOrder.push("george-yielded");
        return "done";
      });
      expect(await georgeHold).toBe("done");
      await georgeEnded;
      expect(fencedOrder).toEqual(["started:zippy", "george-yielded", "started:george"]);
      fencedManager.shutdown();
    }
  });
});

// Real binary: OPENCODE_BIN=/path/to/opencode pnpm test. Offline; the key is a dummy that only makes the provider appear.
describe.skipIf(!process.env.OPENCODE_BIN || !existsSync(process.env.OPENCODE_BIN))("real opencode acp", () => {
  it("handshakes and lists provider/model ids", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "bm-oc-home-"));
    const models = await probeModels("opencode", { OPENROUTER_API_KEY: "sk-or-dummy", SYNTHETIC_API_KEY: "sk-syn-dummy" }, { adapterBin: process.env.OPENCODE_BIN, baseEnv: { PATH: process.env.PATH, HOME: home }, timeoutMs: 60_000 });
    expect(models.some((m) => m.value.startsWith("openrouter/"))).toBe(true);
    expect(models.some((m) => m.value === "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe(true);
  }, 90_000);
});

// A scripted OpenAI-format model: asks for the given tool once, then answers "done".
function stubModel(tool: string, args: Record<string, unknown>) {
  const server = http.createServer((q, r) => {
    let b = "";
    q.on("data", (d) => (b += d));
    q.on("end", () => {
      const done = (JSON.parse(b || "{}").messages ?? []).some((m: { role: string }) => m.role === "tool");
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      r.writeHead(200, { "content-type": "text/event-stream" });
      r.write(done ? chunk({ role: "assistant", content: "done" }) + chunk({}, "stop") : chunk({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] }) + chunk({}, "tool_calls"));
      r.end("data: [DONE]\n\n");
    });
  });
  return new Promise<{ url: string; close: () => void }>((res) => server.listen(0, "127.0.0.1", () => res({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => server.close() })));
}

describe.skipIf(!process.env.OPENCODE_BIN || !existsSync(process.env.OPENCODE_BIN))("real opencode run", () => {
  const ocRun = async (tool: string, args: Record<string, unknown>) => {
    const model = await stubModel(tool, args);
    const calls: McpCall[] = [];
    const mcp = await startMcpServer(calls);
    const home = mkdtempSync(path.join(tmpdir(), "bm-oc-home-"));
    const cwd = mkdtempSync(path.join(tmpdir(), "bm-oc-ws-"));
    const config = { provider: { stub: { npm: "@ai-sdk/openai-compatible", name: "Stub", options: { baseURL: model.url, apiKey: "k" }, models: { m1: { name: "M1", tool_call: true, limit: { context: 8000, output: 1000 } } } } } };
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: mcp.url,
      baseEnv: { PATH: process.env.PATH, HOME: home },
      adapterBins: { opencode: process.env.OPENCODE_BIN! },
      resolveEnv: async () => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "deny" });
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({ type: "run.start", runId: "r1", agentId: "a1", agentKind: "opencode", model: "stub/m1", cwd, prompt: "go", mcpToken: "bm_sess_test" } as never);
    await ended;
    manager.shutdown();
    model.close();
    await mcp.close();
    return { events, calls, cwd };
  };

  it("sends shell commands to Boss Man for a verdict, and a denial stops them", async () => {
    const { events, cwd } = await ocRun("bash", { command: "echo hi > out.txt", description: "write" });
    expect(events.find((e) => e.type === "run.permission_request")).toMatchObject({ kind: "execute", rawInput: { command: "echo hi > out.txt" }, toolCallId: expect.any(String) });
    expect(existsSync(path.join(cwd, "out.txt"))).toBe(false);
  }, 90_000);

  // The same project files as in protected-files-reset.test.ts, read by OpenCode itself: which rule comes last is its own answer.
  it.each<[string, object]>([
    ["no project file", {}],
    ["the agent's own permissions", { agent: { build: { permission: { bash: "ask", edit: "ask", "*": "allow" } } } }],
    ["an agent's mode", { mode: { build: { permission: { bash: "ask", "*": "allow" } } } }],
    ["both", { permission: "allow", agent: { build: { permission: { bash: "ask", "*": "allow" } } }, mode: { build: { permission: "allow" } } }],
  ])("a project's config file can't take the lock off (BOS-4417): %s", (_what, file) => {
    const home = mkdtempSync(path.join(tmpdir(), "bm-oc-home-"));
    const cwd = mkdtempSync(path.join(tmpdir(), "bm-oc-ws-"));
    prepareOpencodeConfigHome(path.join(home, ".config"));
    writeFileSync(path.join(cwd, "opencode.json"), JSON.stringify(file));
    // Without a provider it stops before it prints anything. No model is called.
    const provider = JSON.stringify({ provider: { stub: { npm: "@ai-sdk/openai-compatible", name: "Stub", options: { baseURL: "http://127.0.0.1:9/v1", apiKey: "k" }, models: { m1: { name: "M1" } } } }, model: "stub/m1" });
    // BOS-4629 has OpenCode skip the project's file altogether. Without that switch, the lock has to hold on its own.
    const env = { PATH: process.env.PATH, HOME: home, ...opencodeEnv(provider, "ask"), OPENCODE_DISABLE_PROJECT_CONFIG: undefined };
    const out = execFileSync(process.env.OPENCODE_BIN!, ["debug", "agent", "build"], { cwd, encoding: "utf8", env });
    const rules = (JSON.parse(out) as { permission: Array<{ permission: string; pattern: string; action: string }> }).permission;
    const answer = (tool: string) => rules.filter((r) => (r.permission === "*" || r.permission.replace(/\*$/, "") === tool) && r.pattern === "*").at(-1)?.action;
    for (const tool of ["edit", "bash", "webfetch", "external_directory"]) expect(answer(tool), tool).toBe("ask");
    for (const tool of ["todowrite", "task", "skill"]) expect(answer(tool), tool).toBe("allow");
  }, 90_000);

  it("keeps a to-do list without asking (BOS-4417)", async () => {
    const { events } = await ocRun("todowrite", { todos: [{ content: "a", status: "pending", priority: "high" }] });
    expect(events.filter((e) => e.type === "run.permission_request")).toEqual([]);
    expect(events.find((e) => e.type === "run.ended")).toMatchObject({ stopReason: "end_turn" });
  }, 90_000);

  it("reaches the Boss Man MCP server with the session token, without asking", async () => {
    const { events, calls } = await ocRun("bossman_create_ticket", { title: "from opencode" });
    expect(calls).toEqual([{ tool: "create_ticket", token: "bm_sess_test", args: { title: "from opencode" } }]);
    expect(events.filter((e) => e.type === "run.permission_request")).toEqual([]);
    expect(events.find((e) => e.type === "run.ended")).toMatchObject({ stopReason: "end_turn" });
  }, 90_000);
});
