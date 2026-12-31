// BOS-4616: the real agy, with made-up values only: no Google account, no allowance spent, nothing sent to Google by the run.
// Runs only with BOSSMAN_TEST_AGY=<path to an agy program>; run it before changing agy-pin.ts. It fails on an agy that answers
// other programs, and on the runner as it was before BOS-4616 (so it uses nothing from src/agy-server-check.ts).
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { Antigravity } from "../src/antigravity.js";
import { levelFor, probeLandlock } from "../src/fence.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
// @ts-expect-error a plain script with no types: it is also run as a program of its own
import { tryAll } from "./agy-server-caller.mjs";

const AGY = process.env.BOSSMAN_TEST_AGY;
const SERVER_ENV_NAME = "ANTIGRAVITY_SERVER_CSRF_TOKEN";
const NEEDLE = "made-up-login-0005";
const CALLER = path.join(import.meta.dirname, "agy-server-caller.mjs");
const execFileP = promisify(execFile);

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "agy-real-"));
});
afterEach(async () => retryRemoveFolder(root));

type Refusal = { port: number; scheme: string; token: string; call: string; status: number; gotFile?: boolean; error?: string };
type Caller = { calls: Refusal[]; env: Record<string, string> };
const show = (title: string, calls: Refusal[]) => console.log(`${title}\n${calls.map((c) => `  ${c.scheme.padEnd(5)} token: ${c.token.padEnd(27)} ${c.call.padEnd(26)} ${c.status}${c.gotFile ? "  GOT THE FILE" : ""}${c.error ? `  ${c.error}` : ""}`).join("\n")}`);

const pids = () => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number);
const quiet = <T>(f: () => T, other: T): T => {
  try {
    return f();
  } catch {
    return other; // the process has gone, or isn't ours to read
  }
};
/** The agy this test's own process started (the fence and the shell wrapper both exec it, so it is a direct child). */
const childAgy = () => pids().find((p) => quiet(() => readlinkSync(`/proc/${p}/exe`), "") === realpathSync(AGY!) && quiet(() => /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${p}/status`, "utf8"))?.[1], "") === String(process.pid));
const environ = (pid: number) => quiet(() => readFileSync(`/proc/${pid}/environ`, "utf8"), "");
const portsOf = (pid: number): number[] => {
  const mine = new Set(quiet(() => readdirSync(`/proc/${pid}/fd`), []).map((fd) => quiet(() => readlinkSync(`/proc/${pid}/fd/${fd}`), "")));
  return readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c[3] === "0A" && mine.has(`socket:[${c[9]}]`)).map((c) => parseInt(c[1]!.split(":")[1]!, 16));
};
const filesHolding = (dir: string, text: string): string[] =>
  quiet(() => readdirSync(dir, { withFileTypes: true }), []).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesHolding(p, text) : e.isFile() && quiet(() => readFileSync(p).includes(text), false) ? [path.relative(root, p)] : [];
  });

/** Where `token` shows, besides the environment of the agy it was made for. Names and counts only. */
const leaks = (agyPid: number, token: string) => ({
  commandLines: pids().filter((p) => quiet(() => readFileSync(`/proc/${p}/cmdline`, "utf8"), "").includes(token)).length,
  otherEnvironments: pids().filter((p) => p !== agyPid && environ(p).includes(token)).length,
  files: filesHolding(root, token),
});

async function listen(handler: (body: string, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => void handler(raw, req, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

type Step = { name: string; args: Record<string, unknown> };
/** A stand-in for the Gemini API: answers each request with the next tool call, then with DONE_OK. `before(n)` runs first. */
async function model(steps: Step[], before: (answered: number) => Promise<void>) {
  const results: string[] = [];
  const server = await listen(async (raw, req, res) => {
    if (!/:(stream)?generateContent/i.test(req.url ?? "")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [] }));
    const body = JSON.parse(raw || "{}") as { contents?: Array<{ parts?: Array<{ functionResponse?: unknown }> }>; tools?: unknown[] };
    const answers = (body.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse);
    results.splice(0, results.length, ...(answers.length >= results.length ? answers.map((a) => JSON.stringify(a.functionResponse)) : results));
    if (body.tools?.length) await before(answers.length);
    const step = body.tools?.length ? steps[answers.length] : undefined;
    const chunk = JSON.stringify({ candidates: [{ content: { role: "model", parts: [step ? { functionCall: step } : { text: "DONE_OK" }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } });
    if (req.url!.includes("alt=sse")) res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${chunk}\r\n\r\n`);
    else res.writeHead(200, { "content-type": "application/json" }).end(req.url!.includes("stream") ? `[${chunk}]` : chunk);
  });
  return { ...server, results };
}

/** A stand-in HTTP tool server with one tool, `ping`; it answers only a caller with the made-up login. */
const toolServer = () =>
  listen((raw, req, res) => {
    if (req.method === "GET") return void res.writeHead(405).end();
    if (req.headers.authorization !== `Bearer ${NEEDLE}`) return void res.writeHead(401).end();
    const m = JSON.parse(raw || "{}") as { id?: number; method?: string; params?: { protocolVersion?: string } };
    if (m.id === undefined) return void res.writeHead(202).end();
    const result =
      m.method === "initialize" ? { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "madeup", version: "1" } }
      : m.method === "tools/list" ? { tools: [{ name: "ping", description: "Answers PONG_OK.", inputSchema: { type: "object", properties: {} } }] }
      : m.method === "tools/call" ? { content: [{ type: "text", text: "PONG_OK" }] }
      : {};
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });

describe.skipIf(!AGY)("the real agy's local server", () => {
  it("refuses every other program for the whole of a normal Google run, which still runs a command and a tool, and its token shows nowhere", async () => {
    const level = levelFor(probeLandlock().abi).level;
    const cwd = path.join(root, "work");
    mkdirSync(cwd);
    copyFileSync(CALLER, path.join(cwd, "caller.mjs")); // the fence lets a run read its own folder
    const agy = new Antigravity({ root: path.join(root, "antigravity"), binOverride: AGY, emit: () => {}, fence: level }); // fenced check, as main.ts sets it
    mkdirSync(agy.store(), { recursive: true });
    writeFileSync(path.join(agy.store(), "antigravity-oauth-token"), JSON.stringify({ access_token: NEEDLE }), { mode: 0o600 });
    writeFileSync(path.join(agy.store(), "settings.json"), JSON.stringify({ modelProvider: "gemini" }));

    const runId = randomUUID();
    const gemini = path.join(root, "antigravity", "runs", runId, "gemini");
    const planFile = path.join(cwd, "plan.json");
    const tools = await toolServer();
    let agyPid = 0;
    let token: string | undefined;
    let outside: Caller | undefined;
    const seen: Array<ReturnType<typeof leaks>> = [];
    const caller = (out: string) => [path.join(cwd, "caller.mjs"), planFile, path.join(cwd, out)];
    const gemini3 = await model(
      [
        { name: "run_command", args: { CommandLine: `${process.execPath} ${caller("inside.json").join(" ")} && echo COMMAND_OK`, toolSummary: "made-up command", WaitMsBeforeAsync: 60_000 } },
        { name: "call_mcp_tool", args: { ServerName: "madeup", ToolName: "ping", Arguments: {} } },
      ],
      async () => {
        if (!outside) {
          agyPid = childAgy()!;
          token = environ(agyPid).split("\0").find((l) => l.startsWith(`${SERVER_ENV_NAME}=`))?.slice(SERVER_ENV_NAME.length + 1);
          writeFileSync(planFile, JSON.stringify({ ports: portsOf(agyPid), cwd, needle: NEEDLE, files: { "tool-server config": path.join(gemini, "config", "mcp_config.json"), "sign-in copy": path.join(gemini, "antigravity-cli", "antigravity-oauth-token") } }));
          await execFileP(process.execPath, caller("outside.json"), { env: { PATH: process.env.PATH } });
          outside = JSON.parse(readFileSync(path.join(cwd, "outside.json"), "utf8")) as Caller;
        }
        if (token) seen.push(leaks(agyPid, token));
      },
    );
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      antigravity: agy,
      baseEnv: { PATH: process.env.PATH, HOME: path.join(root, "home") },
      resolveEnv: async () => ({ GEMINI_API_KEY: "made-up-key", GOOGLE_GEMINI_BASE_URL: gemini3.url, MADEUP_LOGIN: NEEDLE, NO_PROXY: "127.0.0.1,localhost" }),
      ...(level === "unavailable" ? {} : { fence: { level, agentsRoot: path.join(root, "agents"), runTmpRoot: path.join(root, "run-tmp") } }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
        if (e.type === "run.ended") done();
      },
    });
    try {
      manager.handle({
        type: "run.start", runId, agentId: randomUUID(), agentKind: "antigravity", model: null, fundingSourceId: null, cwd, prompt: "A made-up task.", mcpToken: "made-up-run-token",
        mcpServers: [{ name: "madeup", url: `${tools.url}/mcp`, transport: "http", headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: "MADEUP_LOGIN" }],
        ...(level === "unavailable" ? {} : { fence: true }),
      } as never);
      await ended;
    } finally {
      manager.shutdown();
      gemini3.close();
      tools.close();
    }

    const end = events.find((e) => e.type === "run.ended") as Extract<RunnerEvent, { type: "run.ended" }>;
    expect(end).toMatchObject({ error: null, stopReason: "end_turn" });
    const inside = JSON.parse(readFileSync(path.join(cwd, "inside.json"), "utf8")) as Caller;
    console.log(`fence: ${level}; the run's agy had the server token: ${token ? "yes" : "NO"}`);
    show("from another process on the machine:", outside!.calls);
    show("from a shell command agy started:", inside.calls);
    console.log(`token seen elsewhere: ${JSON.stringify(seen)}`);

    // Every call, on both ports, from both places, with every token an outsider can have.
    for (const [calls, tokens] of [[outside!.calls, 2], [inside.calls, 3]] as const) {
      expect([...new Set(calls.map((c) => c.scheme))].sort()).toEqual(["http", "https"]);
      expect(calls).toHaveLength(2 * tokens * 3);
      // agy knows its own weaker token, so it answers that one 403 (not allowed) rather than 401 (who are you?).
      expect(calls.filter((c) => c.status !== 401 && !(c.status === 403 && c.token.startsWith("agy's own")))).toEqual([]);
      expect(calls.filter((c) => c.gotFile)).toEqual([]);
    }
    // The normal turn: the command and the tool both answered, and agy finished.
    expect(gemini3.results.join("\n")).toContain("COMMAND_OK");
    expect(gemini3.results.join("\n")).toContain("PONG_OK");
    expect(JSON.stringify(events)).toContain("DONE_OK");
    // The token: only in the environment of the agy it was made for.
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toHaveLength(3); // before the command, before the tool, before the answer
    for (const s of seen) expect(s).toEqual({ commandLines: 0, otherEnvironments: 0, files: [] });
    expect(JSON.stringify(inside.env)).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(token);
    expect(filesHolding(root, token!)).toEqual([]);
  }, 180_000);

  // Each way the runner starts agy (antigravity.test.ts shows that each gets a token of its own). `ports`: what 1.5.23 opens.
  it.each([
    { start: "a session", args: ["acp"], ports: 2 },
    { start: "the sign-in", args: ["acp", "--login"], ports: 0 },
    { start: "the usage reading", args: ["usage", "--output-format", "json"], ports: 2 },
    { start: "the sign-out", args: ["acp"], ports: 2 },
  ])("refuses other programs on every port it opens when it is started for $start", async ({ start, args, ports }) => {
    const session = start === "a session";
    // The usage reading ends in a fraction of a second when it can't get out. This proxy takes its calls and never answers them,
    // so its ports stay up long enough to ask (about 10 s), and nothing reaches Google.
    const proxy = net.createServer((s) => void s.on("error", () => {}));
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const gemini = path.join(root, ".gemini");
    const signIn = path.join(gemini, "antigravity-cli", "antigravity-oauth-token");
    const config = path.join(gemini, "config", "mcp_config.json");
    for (const f of [signIn, config]) mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(signIn, JSON.stringify({ token: { access_token: NEEDLE, refresh_token: NEEDLE, token_type: "Bearer", expiry: new Date(Date.now() + 3_600_000).toISOString() }, auth_method: "consumer" }));
    // A session opens with a key; the others need agy's own Google sign-in.
    if (session) writeFileSync(path.join(gemini, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
    // A tool server agy starts itself (Boss Man gives it none today): it writes down the environment it was given.
    const local = path.join(root, "local-tool.mjs");
    const localEnv = path.join(root, "local-env.json");
    writeFileSync(local, `import { renameSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(`${localEnv}.part`)}, JSON.stringify(process.env));\nrenameSync(${JSON.stringify(`${localEnv}.part`)}, ${JSON.stringify(localEnv)});\nprocess.stdin.resume();\n`);
    writeFileSync(config, JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [local], disabled: false }, madeup: { serverUrl: "http://127.0.0.1:9", headers: { Authorization: `Bearer ${NEEDLE}` }, disabled: false } } }));
    const token = randomBytes(32).toString("hex");
    const child = spawn(AGY!, args, { cwd: root, detached: true, stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...(session ? { GEMINI_API_KEY: "made-up-key", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" } : {}), HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost", [SERVER_ENV_NAME]: token } });
    let over = false;
    const gone = new Promise<void>((r) => child.once("close", () => ((over = true), r())));
    child.stdin.on("error", () => {}); // it may end before it reads
    try {
      if (args.length === 1) {
        const ask = (id: number, method: string, params: unknown) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        ask(1, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
        if (session) ask(2, "session/new", { cwd: root, mcpServers: [] });
        else ask(2, "logout", {});
      }
      const asked = new Map<number, Promise<Refusal[]>>();
      // Until its ports (and, in a session, the tool server) were seen; a start that opens none is watched for 20 s.
      const deadline = Date.now() + (ports ? 60_000 : 20_000);
      while (!over && Date.now() < deadline && !(ports && asked.size >= ports && (!session || existsSync(localEnv)))) {
        for (const port of portsOf(child.pid!).filter((p) => !asked.has(p))) asked.set(port, tryAll({ ports: [port], cwd: root, needle: NEEDLE, files: { "tool-server config": config, "sign-in copy": signIn } }));
        await new Promise((r) => setTimeout(r, 5));
      }
      const calls = (await Promise.all(asked.values())).flat();
      show(`started for ${start}: ${asked.size} port(s), ended by itself: ${over}`, calls);
      // No answer is no pass.
      expect(calls.filter((c) => c.status !== 401 || c.gotFile)).toEqual([]);
      expect(asked.size).toBeGreaterThanOrEqual(ports);
      if (session) {
        // The tool server agy started itself was not given the token.
        const given = readFileSync(localEnv, "utf8");
        expect(given).not.toContain(token);
        expect(Object.keys(JSON.parse(given) as object)).not.toContain(SERVER_ENV_NAME);
      }
    } finally {
      if (!over) quiet(() => process.kill(-child.pid!, "SIGKILL"), true);
      await gone;
      proxy.close();
    }
  }, 120_000);
});
