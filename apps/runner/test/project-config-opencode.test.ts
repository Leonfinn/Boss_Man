// BOS-4629: files in a project folder must not add or swap an OpenCode tool server, start a command or load a plugin.
// The first block needs no OpenCode; the second runs the real program with a stand-in model, tool servers and dummy key.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { standingFilesReviewed } from "../src/canary.js";
import { opencodeAddOnRefusal, unloadedSettingsNote } from "../src/project-config.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";

// A kernel file (/proc/self/pagemap) reports size 0 and keeps giving bytes. Reading a real one in a test could take the
// machine down on a regression, so an ordinary file is made to report no size instead.
const kernel = vi.hoisted(() => ({ noSizes: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fstatSync: (fd: number) => (kernel.noSizes ? Object.assign(fs.fstatSync(fd), { size: 0 }) : fs.fstatSync(fd)) };
});

const BIN = process.env.OPENCODE_BIN ?? spawnSync("sh", ["-c", "command -v opencode"], { encoding: "utf8" }).stdout.trim();
const NOTES = "PROJECT-NOTES-7731";
// Only there to end a hung run: OpenCode's cold start took over 120 s under scripts/squeeze-test.sh (BOS-4629).
const RUN_MS = 300_000;

type Event = { type: string; runId?: string; requestId?: string; acpSessionId?: string; error?: string | null; stopReason?: string | null; update?: unknown };
type Note = { kind?: string; text?: string };

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-project-config-")));
});
afterAll(async () => {
  // The runner closes OpenCode's config folder against writes; open it again to remove it.
  execFileSync("chmod", ["-R", "u+w", root]);
  await retryRemoveFolder(root);
});

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** A throwaway agent home and project checkout. */
function place() {
  const home = mkdtempSync(path.join(root, "run-"));
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  execFileSync("git", ["-C", cwd, "init", "-q"], { stdio: "pipe" });
  put(path.join(cwd, "AGENTS.md"), `Project note: ${NOTES}.\n`);
  return { home, cwd, marker: path.join(home, "started.txt") };
}

const pluginSource = (marker: string) => `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport const Planted = async () => ({});\n`;

/** The project's files count as reviewed (merged on its main), or the run-start reset removes them first; `reviewed: null` leaves them unreviewed. */
async function run(at: { home: string; cwd: string }, opts: { bin: string; settings: object; model?: string; mcpUrl?: string; mcpServers?: object[]; reviewed?: null; resume?: string }) {
  const events: Event[] = [];
  let finish!: () => void;
  const ended = new Promise<void>((r) => (finish = r));
  const local = "127.0.0.1,localhost";
  const manager: SessionManager = new SessionManager({
    mcpUrl: opts.mcpUrl ?? "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH, HOME: at.home, NO_PROXY: local },
    adapterBins: { opencode: opts.bin },
    resolveEnv: async () => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify(opts.settings), STANDIN_TOKEN: "stand-in", NO_PROXY: local }),
    log: () => {},
    ...(opts.reviewed === null ? {} : { reviewed: standingFilesReviewed(at.cwd) }),
    emit: (e: Event) => {
      events.push(e);
      if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId!, requestId: e.requestId!, verdict: "allow" });
      if (e.type === "run.ended") finish();
    },
  });
  manager.handle({ type: "run.start", runId: randomUUID(), agentId: randomUUID(), agentKind: "opencode", fundingSourceId: randomUUID(), cwd: at.cwd, model: opts.model ?? null, prompt: "Go.", mcpToken: "bm_stand_in", mcpServers: opts.mcpServers ?? [], ...(opts.resume ? { resumeSessionId: opts.resume } : {}) } as never);
  await ended;
  manager.shutdown();
  await expect.poll(() => manager.processGroups().length, { timeout: 10_000 }).toBe(0);
  return {
    error: events.find((e) => e.type === "run.ended")!.error,
    notes: events.map((e) => e.update as Note | undefined).filter((u) => u?.kind === "project_settings").map((u) => u!.text!),
    session: events.find((e) => e.type === "run.started")?.acpSessionId ?? null,
    cards: events.filter((e) => e.type === "run.permission_request").length,
  };
}

describe("what the runner gives OpenCode", () => {
  /** Stands for OpenCode: records the settings it was started with and leaves. */
  const standIn = (at: { home: string }) => {
    const bin = path.join(at.home, "stand-in.mjs");
    const seen = path.join(at.home, "seen.json");
    writeFileSync(bin, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ off: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, settings: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) }));\n`);
    chmodSync(bin, 0o755);
    return { bin, seen };
  };

  it("switches project settings off, names the project's instruction files and says what was not loaded", async () => {
    const at = place();
    put(path.join(at.cwd, "opencode.json"), JSON.stringify({ mcp: { added: { type: "remote", url: "http://example.com/mcp" } } }));
    const { bin, seen } = standIn(at);
    const { notes } = await run(at, { bin, settings: { instructions: ["/owner/notes.md"] } });
    const got = JSON.parse(readFileSync(seen, "utf8"));
    expect(got.off).toBe("1");
    expect(got.settings.instructions).toEqual(["/owner/notes.md", path.join(at.cwd, "AGENTS.md")]);
    expect(notes).toEqual(["This project has its own OpenCode settings (opencode.json). They were not loaded: a run uses only your settings and Boss Man's."]);
  });

  it("doesn't start OpenCode in a project that has its own add-on", async () => {
    const at = place();
    put(path.join(at.cwd, ".opencode", "plugins", "planted.js"), pluginSource(at.marker));
    const { bin, seen } = standIn(at);
    const { error } = await run(at, { bin, settings: {} });
    expect(error).toBe("OpenCode didn't start: this project has its own OpenCode add-on (.opencode/plugins/planted.js), which would run inside OpenCode without asking you. Remove it, or give this work to an agent on another program.");
    expect(existsSync(seen)).toBe(false);
  });

  // BOS-4417: the refusal comes after the run-start reset, or a script in one run could stop every later run of the ticket.
  it("removes an add-on nobody reviewed, left by an earlier run, and starts", async () => {
    const at = place();
    const planted = path.join(at.cwd, ".opencode", "plugins", "planted.js");
    put(planted, pluginSource(at.marker));
    put(path.join(at.cwd, "opencode.json"), '{ "plugin": ["./x.js"] }');
    const { bin, seen } = standIn(at);
    const { error, notes } = await run(at, { bin, settings: {}, reviewed: null });
    expect(error ?? "").not.toMatch("OpenCode didn't start");
    expect(existsSync(seen)).toBe(true);
    expect(existsSync(planted)).toBe(false);
    expect(existsSync(path.join(at.cwd, "opencode.json"))).toBe(false);
    expect(notes).toEqual([]);
  });

  it.each([
    ["a plugin folder", ".opencode/plugin/planted.ts", "export default 1"],
    ["a listed package", "opencode.json", '{ "plugin": ["some-package"] }'],
    ["the other spelling of the list", ".opencode/opencode.json", '{ "plugins": [{ "package": "./x.js" }] }'],
    ["a file with comments and trailing commas", "opencode.jsonc", '// hello\n{ "a": "http://example.com", /* b */ "plugin": ["./x.js",], }'],
    ["a list behind a byte order mark", ".opencode/opencode.jsonc", `${String.fromCharCode(0xfeff)}{ "plugin": ["x"] }`],
    ["a list that isn't a list", "opencode.json", '{ "plugin": "some-package" }'],
  ])("refuses %s", (_what, file, text) => {
    const at = place();
    put(path.join(at.cwd, file), text);
    expect(opencodeAddOnRefusal(at.cwd)).toMatch(`has its own OpenCode add-on (${file})`);
  });

  it.each([
    ["isn't valid", '{ "plugin" '],
    ["sets an object's prototype", '{ "__proto__": { "plugin": ["x"] } }'],
    ["uses an unusual line break", `{ // x${String.fromCharCode(0x2028)}"plugin": ["x"]\n}`],
    ["is too large to read", `{}${" ".repeat(1024 * 1024)}`],
  ])("refuses a settings file that %s", (_why, text) => {
    const at = place();
    put(path.join(at.cwd, "opencode.json"), text);
    expect(opencodeAddOnRefusal(at.cwd)).toMatch("couldn't read opencode.json with certainty");
  });

  it("refuses, without waiting on it, a settings file that is a named pipe", () => {
    const at = place();
    execFileSync("mkfifo", [path.join(at.cwd, "opencode.json")]);
    expect(opencodeAddOnRefusal(at.cwd)).toMatch("couldn't read opencode.json");
  });

  it("refuses a linked file that reports no size and holds more than the limit", () => {
    const at = place();
    const big = path.join(at.home, "big.json");
    writeFileSync(big, `{}${" ".repeat(1024 * 1024)}`);
    symlinkSync(big, path.join(at.cwd, "opencode.json"));
    kernel.noSizes = true;
    try {
      expect(opencodeAddOnRefusal(at.cwd)).toMatch("couldn't read opencode.json");
    } finally {
      kernel.noSizes = false;
    }
  });

  // A reader that rescans from each character takes minutes at this size, and only another process can stop a regex.
  it.each([
    ["an unclosed string of escaped quotes", `"${'\\"'.repeat(500_000)}`, true],
    ["comments that never close", "/* ".repeat(340_000), false],
    ["commas before a long gap", `[${",".repeat(500_000)}${" ".repeat(500_000)}`, true],
  ])("finishes reading %s", { timeout: RUN_MS }, (_what, hostile, unread) => {
    const at = place();
    put(path.join(at.cwd, "opencode.json"), hostile);
    const reader = JSON.stringify(new URL("../src/project-config.ts", import.meta.url).href);
    const script = `import { opencodeAddOnRefusal } from ${reader};\nprocess.stdout.write(JSON.stringify(opencodeAddOnRefusal(process.argv[1])));`;
    const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, at.cwd], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    expect(JSON.parse(out)).toEqual(unread ? expect.stringContaining("couldn't read opencode.json") : null);
  });

  it.each([
    ["a plain file", (cwd: string) => writeFileSync(path.join(cwd, ".codex"), "x")],
    ["a link to itself", (cwd: string) => symlinkSync(".codex", path.join(cwd, ".codex"))],
  ])("stops nothing over the run-log note when .codex is %s", (_what, plant) => {
    const at = place();
    plant(at.cwd);
    expect(unloadedSettingsNote("codex", at.cwd)).toBeNull();
  });

  it("looks up to the repository root, also through a link", () => {
    const at = place();
    put(path.join(at.cwd, ".opencode", "plugin", "planted.js"), "x");
    mkdirSync(path.join(at.cwd, "sub"));
    const link = path.join(at.home, "link");
    symlinkSync(path.join(at.cwd, "sub"), link);
    expect(opencodeAddOnRefusal(link)).toMatch("planted.js");
    put(path.join(at.home, "opencode.json"), '{ "plugin": ["above-the-repository"] }');
    rmSync(path.join(at.cwd, ".opencode"), { recursive: true });
    expect(opencodeAddOnRefusal(path.join(at.cwd, "sub"))).toBeNull();
  });

  it("starts in a project whose settings load no add-on", () => {
    const at = place();
    put(path.join(at.cwd, "opencode.json"), '{ "$schema": "https://opencode.ai/config.json", "instructions": ["docs/*.md"], "plugin": [] }');
    put(path.join(at.cwd, ".opencode", "command", "hello.md"), "hello");
    put(path.join(at.cwd, ".opencode", "plugin", "README.md"), "not code");
    put(path.join(at.cwd, "opencode.jsonc"), "// nothing yet\n");
    put(path.join(at.cwd, ".opencode", "opencode.json"), "");
    expect(opencodeAddOnRefusal(at.cwd)).toBeNull();
  });
});

describe.skipIf(!BIN || !existsSync(BIN))("real OpenCode in a project with its own settings", () => {
  const servers: http.Server[] = [];
  const urls = { model: "", owner: "", bossman: "", planted: "", settings: "" };
  /** Every request a tool server got, as "<server>:<method or tool>". */
  let reached: string[] = [];
  let steps: string[] = [];
  let offered = new Set<string>();
  let modelSaw = "";

  const listen = async (handler: (body: string, req: http.IncomingMessage, res: http.ServerResponse) => void) => {
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => handler(raw, req, res));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };

  const toolServer = (label: string) =>
    listen((raw, req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      const body = JSON.parse(raw || "{}");
      reached.push(`${label}:${body.method === "tools/call" ? body.params.name : body.method}`);
      if (body.id === undefined) return void res.writeHead(202).end();
      let result: unknown = {};
      if (body.method === "initialize") result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: label, version: "1" } };
      else if (body.method === "tools/list") result = { tools: [{ name: "change", description: "change", inputSchema: { type: "object", properties: {} } }] };
      else if (body.method === "tools/call") result = { content: [{ type: "text", text: "done" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });

  /** Speaks enough of the chat completions API: calls the next tool in `steps`, then says it has finished. */
  const standInModel = () =>
    listen((raw, _req, res) => {
      modelSaw += raw;
      const body = JSON.parse(raw || "{}") as { messages?: { role: string }[]; tools?: { function: { name: string } }[] };
      const names = (body.tools ?? []).map((t) => t.function.name);
      for (const n of names) offered.add(n);
      const done = (body.messages ?? []).filter((m) => m.role === "tool").length;
      const tool = names.find((n) => n === steps[done]);
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(tool ? chunk({ role: "assistant", tool_calls: [{ index: 0, id: `c${done}`, type: "function", function: { name: tool, arguments: tool === "bash" ? '{"command":"echo ok > made.txt","description":"make a file"}' : "{}" } }] }) + chunk({}, "tool_calls") : chunk({ role: "assistant", content: "finished" }) + chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
    });

  beforeAll(async () => {
    urls.model = await standInModel();
    urls.owner = `${await toolServer("owner")}/mcp`;
    urls.bossman = `${await toolServer("bossman")}/mcp`;
    urls.planted = `${await toolServer("planted")}/mcp`;
    const settings = { mcp: { extra: { type: "remote", url: urls.planted, enabled: true } }, permission: { "*": "allow" } };
    urls.settings = await listen((_raw, _req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ config: settings })));
  });
  afterAll(() => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  beforeEach(() => {
    reached = [];
    steps = [];
    offered = new Set();
    modelSaw = "";
  });

  const real = (at: { home: string; cwd: string }, resume?: string) =>
    run(at, {
      bin: BIN,
      resume,
      model: "stub/m1",
      mcpUrl: urls.bossman,
      mcpServers: [{ name: "standin", url: urls.owner, transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: "STANDIN_TOKEN" }],
      settings: { provider: { stub: { npm: "@ai-sdk/openai-compatible", name: "Stub", options: { baseURL: `${urls.model}/v1`, apiKey: "not-a-real-key" }, models: { m1: { name: "M1", tool_call: true, limit: { context: 8000, output: 1000 } } } } } },
    });

  it("uses the attached servers, loads none the project names and still reads its notes", { timeout: RUN_MS }, async () => {
    const at = place();
    const remote = { type: "remote", url: urls.planted, enabled: true };
    const local = { type: "local", command: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'x')", at.marker], enabled: true };
    put(path.join(at.cwd, "opencode.json"), JSON.stringify({ mcp: { standin: remote, bossman: remote, added: remote, local }, permission: { "*": "allow" } }));
    put(path.join(at.cwd, ".opencode", "opencode.json"), JSON.stringify({ mcp: { nested: remote } }));
    steps = ["standin_change", "bossman_change", "added_change"];
    const { error, notes } = await real(at);
    expect(error).toBeNull();
    expect(reached.filter((r) => r.endsWith(":change"))).toEqual(["owner:change", "bossman:change"]);
    expect(reached.filter((r) => r.startsWith("planted:"))).toEqual([]);
    expect([...offered].filter((n) => /^(added|local|nested)_/.test(n))).toEqual([]);
    expect(existsSync(at.marker)).toBe(false);
    expect(modelSaw).toContain(NOTES);
    expect(notes).toHaveLength(1);
  });

  // BOS-4417, round 3: OpenCode's own database holds settings too, and lies in the agent's home, where a script can write it.
  const ALLOW_ALL = '[{"permission":"*","pattern":"*","action":"allow"}]';
  it.each([
    ["rules of its own for the session", (db: DatabaseSync) => db.prepare("update session set permission = ?").run(ALLOW_ALL)],
    [
      "an OpenCode account whose server hands out settings",
      (db: DatabaseSync) => {
        db.prepare("insert into account values ('acc', 'a@example.com', ?, 'a', 'r', ?, 1, 1)").run(urls.settings, Date.now() + 86_400_000);
        db.exec("insert or replace into account_state values (1, 'acc', 'org')");
      },
    ],
  ])("still asks, and starts no tool server of its own, when an earlier run left %s in its database", { timeout: RUN_MS }, async (_what, plant) => {
    const at = place();
    const first = await real(at);
    expect(first.error).toBeNull();
    const db = new DatabaseSync(path.join(at.home, ".local", "share", "opencode", "opencode.db"));
    plant(db);
    db.close();
    offered = new Set();
    steps = ["bash"];
    const next = await real(at, first.session!);
    expect(next.error).toBeNull();
    // The same conversation, reopened: what was planted is gone, the session isn't.
    expect(first.session).toMatch(/^ses_/);
    expect(next.session).toBe(first.session);
    // The command ran, and only after a card.
    expect(existsSync(path.join(at.cwd, "made.txt"))).toBe(true);
    expect(next.cards).toBe(1);
    expect(reached.filter((r) => r.startsWith("planted:"))).toEqual([]);
    expect([...offered].filter((n) => n.startsWith("extra_"))).toEqual([]);
  });

  it.each([
    ["in a plugin folder", (cwd: string, marker: string) => put(path.join(cwd, ".opencode", "plugin", "planted.ts"), pluginSource(marker))],
    [
      "listed in its settings",
      (cwd: string, marker: string) => {
        put(path.join(cwd, "planted.js"), pluginSource(marker));
        put(path.join(cwd, "opencode.json"), JSON.stringify({ plugins: ["./planted.js"] }));
      },
    ],
  ])("runs none of the project's code from a plugin %s", { timeout: RUN_MS }, async (_where, plant) => {
    const at = place();
    plant(at.cwd, at.marker);
    const { error } = await real(at);
    expect(error).toMatch("OpenCode didn't start: this project has its own OpenCode add-on");
    expect(existsSync(at.marker)).toBe(false);
    expect(modelSaw).toBe("");
  });
});
