// BOS-4253 (trim 2 from BOS-3708): when the server marks a run with `projectInstructions: false`
// (non-code roles and review wakes), the runner withholds the repository's developer hand-in /
// instruction files (CLAUDE.md, AGENTS.md, CONTEXT.md) across Claude, OpenCode and Codex while
// keeping Boss Man skills and auth settings intact. Developer runs keep them unchanged.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { standingFilesReviewed } from "../src/canary.js";
import { CLAUDE_MD_EXCLUDES } from "../src/project-config.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
import { claudeAdapterBin } from "./claude-adapter.js";

const HOOK = pathToFileURL(fileURLToPath(new URL("../src/codex-untrusted-hook.mjs", import.meta.url))).href;
const DUMMY_API_KEY = ["dummy", "anthropic", "key", "for", "bos4253"].join("-");

// Stand-in Claude ACP adapter that captures session/new params, the run-level settings file content/mode,
// and whether the settings file is already deleted by the time session/prompt arrives.
const STANDIN_CLAUDE = `#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let settingsPath = null;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { mcpCapabilities: { http: true, sse: true } } } });
  else if (msg.method === "session/new") {
    const opts = msg.params._meta?.claudeCode?.options ?? {};
    settingsPath = opts.extraArgs?.settings ?? null;
    const dump = {
      params: msg.params,
      options: opts,
      settingsPath,
      settings: settingsPath && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null,
      settingsMode: settingsPath && existsSync(settingsPath) ? statSync(settingsPath).mode & 0o777 : null,
    };
    writeFileSync(process.env.DUMP, JSON.stringify(dump));
    send({ id: msg.id, result: { sessionId: "s1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    const d = JSON.parse(readFileSync(process.env.DUMP, "utf8"));
    writeFileSync(process.env.DUMP, JSON.stringify({ ...d, settingsExistsDuringPrompt: settingsPath ? existsSync(settingsPath) : null }));
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

let root: string;
let fakeClaudeBin: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "bm-proj-inst-")));
  fakeClaudeBin = path.join(root, "fake-claude.mjs");
  writeFileSync(fakeClaudeBin, STANDIN_CLAUDE, { mode: 0o755 });
});

afterAll(async () => {
  await retryRemoveFolder(root);
});

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe("Claude runner handling of projectInstructions (BOS-4253)", () => {
  async function runClaude(over: Record<string, unknown> = {}, envExtra: Record<string, string> = {}) {
    const dir = mkdtempSync(path.join(root, "claude-"));
    const dump = path.join(dir, "dump.json");
    const cwd = path.join(dir, "repo");
    mkdirSync(cwd, { recursive: true });
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, HOME: dir },
      adapterBins: { claude: fakeClaudeBin },
      resolveEnv: async () => ({ DUMP: dump, ...envExtra }),
      emit: (e) => e.type === "run.ended" && done(),
    });
    manager.handle({
      type: "run.start",
      runId: randomUUID(),
      agentId: randomUUID(),
      agentKind: "claude",
      fundingSourceId: randomUUID(),
      model: null,
      cwd,
      prompt: "hi",
      mcpToken: "bm_run_test_token",
      skills: [{ name: "my-skill", files: [{ path: "SKILL.md", content: Buffer.from("---\nname: my-skill\ndescription: Test skill\n---\nBody.\n").toString("base64") }] }],
      ...over,
    } as never);
    await ended;
    manager.shutdown();
    return JSON.parse(readFileSync(dump, "utf8")) as {
      params: { additionalDirectories?: string[] };
      options: Record<string, unknown>;
      settingsPath: string | null;
      settings: Record<string, unknown> | null;
      settingsMode: number | null;
      settingsExistsDuringPrompt: boolean | null;
    };
  }

  it("excludes CLAUDE.md via a 0600 settings file when projectInstructions is false, keeping skills and deleting the file after open", async () => {
    const d = await runClaude({ projectInstructions: false });
    expect(d.options.settings).toBeUndefined();
    expect(d.options.settingSources).toBeUndefined();
    expect(d.settingsPath).toBeTruthy();
    expect(d.settingsMode).toBe(0o600);
    expect(d.settings).toEqual({ claudeMdExcludes: [...CLAUDE_MD_EXCLUDES] });
    expect(d.settingsExistsDuringPrompt).toBe(false);
    expect(existsSync(d.settingsPath!)).toBe(false);
    expect(d.params.additionalDirectories?.length).toBe(1);
  });

  it("merges claudeMdExcludes into the paid API-key relay settings file without clobbering apiKeyHelper or env", async () => {
    const d = await runClaude({ projectInstructions: false }, { ANTHROPIC_API_KEY: DUMMY_API_KEY });
    expect(d.options.settings).toBeUndefined();
    expect(d.settingsMode).toBe(0o600);
    expect(d.settings?.claudeMdExcludes).toEqual([...CLAUDE_MD_EXCLUDES]);
    expect(typeof d.settings?.apiKeyHelper).toBe("string");
    expect(d.settings?.env).toBeTruthy();
    expect(existsSync(d.settingsPath!)).toBe(false);
  });

  it("leaves developer runs (projectInstructions omitted or true) without claudeMdExcludes", async () => {
    for (const over of [{}, { projectInstructions: true }]) {
      const d = await runClaude(over);
      expect(d.settingsPath).toBeNull();
      expect(d.settings).toBeNull();
      expect(d.options.settings).toBeUndefined();
    }
  });
});

describe("OpenCode runner handling of projectInstructions (BOS-4253)", () => {
  async function runOpenCode(projectInstructions?: boolean) {
    const dir = mkdtempSync(path.join(root, "oc-"));
    const cwd = path.join(dir, "repo");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["-C", cwd, "init", "-q"], { stdio: "pipe" });
    put(path.join(cwd, "AGENTS.md"), "Developer hand-in notes.\n");
    const bin = path.join(dir, "stand-in.mjs");
    const seen = path.join(dir, "seen.json");
    writeFileSync(bin, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), skipNotes: process.env.BOSSMAN_SKIP_PROJECT_NOTES }));\n`);
    chmodSync(bin, 0o755);
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, HOME: dir },
      adapterBins: { opencode: bin },
      resolveEnv: async () => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/owner/notes.md"] }) }),
      reviewed: standingFilesReviewed(cwd),
      log: () => {},
      emit: (e) => e.type === "run.ended" && done(),
    });
    manager.handle({
      type: "run.start",
      runId: randomUUID(),
      agentId: randomUUID(),
      agentKind: "opencode",
      fundingSourceId: randomUUID(),
      cwd,
      model: null,
      prompt: "Go.",
      mcpToken: "bm_run_test",
      ...(projectInstructions !== undefined ? { projectInstructions } : {}),
    } as never);
    await ended;
    manager.shutdown();
    const seenRun = JSON.parse(readFileSync(seen, "utf8")) as { config: { instructions?: string[]; plugin?: string[] }; skipNotes?: string };
    return { cwd, ...seenRun };
  }

  it("omits repo AGENTS.md when projectInstructions is false, keeping owner instructions", async () => {
    const { config, skipNotes } = await runOpenCode(false);
    expect(config.instructions).toEqual(["/owner/notes.md"]);
    expect(config.plugin).toEqual([expect.stringContaining("opencode-notes-plugin.mjs")]);
    expect(skipNotes).toBe("1");
  });

  it("includes repo AGENTS.md when projectInstructions is omitted or true", async () => {
    for (const flag of [undefined, true]) {
      const { cwd, config, skipNotes } = await runOpenCode(flag);
      expect(config.instructions?.[0]).toBe("/owner/notes.md");
      expect(config.instructions?.[1]).toMatch(/bossman-notes-/);
      expect(config.instructions?.[1]).not.toBe(path.join(cwd, "AGENTS.md"));
      expect(skipNotes).toBe("0");
    }
  });
});

describe("Codex runner handling of projectInstructions (BOS-4253)", () => {
  it("never injects AGENTS.md as Codex developer instructions", () => {
    const dir = mkdtempSync(path.join(root, "codex-hook-"));
    const cwd = path.join(dir, "repo");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["-C", cwd, "init", "-q"], { stdio: "pipe" });
    put(path.join(cwd, "AGENTS.md"), "SENTINEL_CODEX_HANDIN_4253\n");
    const probe = path.join(dir, "adapter.mjs");
    // Mirrors codex-acp's patched sites so the hook loads cleanly.
    writeFileSync(
      probe,
      [
        `const projectPath = process.argv[2];`,
        `const sessionRoots = [projectPath];`,
        `const toToml = (v) => JSON.stringify(v);`,
        `const prepareCodexHookConfig = (c) => ({ sessionConfig: c, appServerStartupArgs: ["app-server"] });`,
        `const config2 = {};`,
        `const hookConfig = prepareCodexHookConfig(config2);`,
        `const sessionState = { titleGen: { onTurnCompleted() {} } };`,
        `const promptText = "hi";`,
        `const session = {`,
        `  config: {},`,
        `  codexClient: undefined,`,
        `  async make() {`,
        `    const requestedServers = [];`,
        `    let serversToConfigure = requestedServers;`,
        `    sessionState.titleGen.onTurnCompleted(promptText);`,
        `    return { projects: Object.fromEntries(sessionRoots.map((root) => [root, { trust_level: "trusted" }])) };`,
        `  },`,
        `};`,
        `console.log(JSON.stringify(await session.make()));`,
      ].join("\n"),
    );

    const withNotes = JSON.parse(execFileSync(process.execPath, ["--import", HOOK, probe, cwd], { encoding: "utf8", env: { PATH: process.env.PATH } })) as { developer_instructions?: string };
    expect(withNotes.developer_instructions).toBeUndefined();

    const withoutNotes = JSON.parse(execFileSync(process.execPath, ["--import", HOOK, probe, cwd], { encoding: "utf8", env: { PATH: process.env.PATH, BOSSMAN_SKIP_PROJECT_NOTES: "1" } })) as { developer_instructions?: string };
    expect(withoutNotes.developer_instructions).toBeUndefined();
  });

  it("clears the obsolete Codex hook note flag for every run", async () => {
    async function runCodex(projectInstructions?: boolean) {
      const dir = mkdtempSync(path.join(root, "codex-sm-"));
      const cwd = path.join(dir, "repo");
      mkdirSync(cwd, { recursive: true });
      const bin = path.join(dir, "stand-in.mjs");
      const seen = path.join(dir, "seen.json");
      writeFileSync(bin, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ skip: process.env.BOSSMAN_SKIP_PROJECT_NOTES ?? null }));\n`);
      chmodSync(bin, 0o755);
      let done!: () => void;
      const ended = new Promise<void>((r) => (done = r));
      const manager = new SessionManager({
        mcpUrl: "http://127.0.0.1:9/mcp",
        baseEnv: { PATH: process.env.PATH, HOME: dir, BOSSMAN_SKIP_PROJECT_NOTES: "1" },
        adapterBins: { codex: bin },
        resolveEnv: async () => ({}),
        log: () => {},
        emit: (e) => e.type === "run.ended" && done(),
      });
      manager.handle({
        type: "run.start",
        runId: randomUUID(),
        agentId: randomUUID(),
        agentKind: "codex",
        fundingSourceId: randomUUID(),
        cwd,
        model: null,
        prompt: "Go.",
        mcpToken: "bm_run_test",
        ...(projectInstructions !== undefined ? { projectInstructions } : {}),
      } as never);
      await ended;
      manager.shutdown();
      return JSON.parse(readFileSync(seen, "utf8")) as { skip: string | null };
    }

    expect((await runCodex(false)).skip).toBeNull();
    expect((await runCodex(true)).skip).toBeNull();
    expect((await runCodex(undefined)).skip).toBeNull();
  });
});

// Real bundled Claude Code check (runs whenever a ready Claude pack is configured, e.g. on runners).
const realClaudeAdapter = claudeAdapterBin();
const hasRealClaude = !!realClaudeAdapter && !!process.env.CLAUDE_CODE_EXECUTABLE;

describe.skipIf(!hasRealClaude)("real Claude Code session with projectInstructions (BOS-4253)", () => {
  async function startStandInModel() {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const route = (req.url ?? "").split("?")[0];
        if (route === "/v1/messages/count_tokens") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ input_tokens: 100 }));
        }
        if (route !== "/v1/messages") {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end("{}");
        }
        bodies.push(raw);
        const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean };
        const usage = { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        const msg = { id: "msg_1", type: "message", role: "assistant", model: body.model ?? "claude-sonnet-4-6", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage };
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify(msg));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const sse = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
        sse("message_start", { message: { ...msg, content: [], stop_reason: null } });
        sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } });
        sse("content_block_stop", { index: 0 });
        sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
        sse("message_stop", {});
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    return { url: `http://127.0.0.1:${port}`, bodies, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  async function runReal(projectInstructions?: boolean) {
    const model = await startStandInModel();
    const dir = mkdtempSync(path.join(root, "real-claude-"));
    const home = path.join(dir, "home");
    const cwd = path.join(dir, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(path.join(cwd, ".claude", "rules"), { recursive: true });
    put(path.join(cwd, "CLAUDE.md"), "# Hand-in guide\nSENTINEL_CLAUDE_MD_4253\n");
    put(path.join(cwd, "CLAUDE.local.md"), "# Local\nSENTINEL_CLAUDE_LOCAL_4253\n");
    put(path.join(cwd, ".claude", "CLAUDE.md"), "# Dot\nSENTINEL_DOT_CLAUDE_4253\n");
    put(path.join(cwd, ".claude", "rules", "r1.md"), "# Rule\nSENTINEL_RULE_4253\n");
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const events: Array<{ type: string; error?: string | null }> = [];
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        TMPDIR: dir,
        CLAUDE_CODE_TMPDIR: dir,
        CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE,
        NO_PROXY: "127.0.0.1,localhost",
      },
      adapterBins: { claude: realClaudeAdapter! },
      resolveEnv: async () => ({ ANTHROPIC_BASE_URL: model.url, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bos4253-dummy", NO_PROXY: "127.0.0.1,localhost" }),
      reviewed: standingFilesReviewed(cwd),
      log: () => {},
      emit: (e) => {
        events.push(e as { type: string; error?: string | null });
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({
      type: "run.start",
      runId: randomUUID(),
      agentId: randomUUID(),
      agentKind: "claude",
      fundingSourceId: randomUUID(),
      model: null,
      cwd,
      prompt: "Say OK.",
      mcpToken: "bm_run_test",
      skills: [{ name: "my-skill", files: [{ path: "SKILL.md", content: Buffer.from("---\nname: my-skill\ndescription: SENTINEL_SKILL_4253\n---\nSkill body.\n").toString("base64") }] }],
      ...(projectInstructions !== undefined ? { projectInstructions } : {}),
    } as never);
    await ended;
    manager.shutdown();
    const all = model.bodies.join("\n");
    await model.close();
    return { all, requests: model.bodies.length, end: events.find((e) => e.type === "run.ended") };
  }

  it("excludes CLAUDE.md files while still loading Boss Man skills when projectInstructions is false, and loads CLAUDE.md when true", async () => {
    const without = await runReal(false);
    expect(without.end?.error).toBeNull();
    expect(without.requests).toBeGreaterThanOrEqual(1);
    expect(without.all).not.toContain("SENTINEL_CLAUDE_MD_4253");
    expect(without.all).not.toContain("SENTINEL_CLAUDE_LOCAL_4253");
    expect(without.all).not.toContain("SENTINEL_DOT_CLAUDE_4253");
    expect(without.all).not.toContain("SENTINEL_RULE_4253");
    expect(without.all).toContain("SENTINEL_SKILL_4253");

    const withFile = await runReal(true);
    expect(withFile.end?.error).toBeNull();
    expect(withFile.requests).toBeGreaterThanOrEqual(1);
    expect(withFile.all).toContain("SENTINEL_CLAUDE_MD_4253");
    expect(withFile.all).toContain("SENTINEL_SKILL_4253");
  }, 120_000);
});
