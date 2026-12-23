// BOS-4549: the Google run canary. It drives the installed agy through a whole run of the session manager, fenced as an agent
// run is, against a stand-in Gemini API served from this process (agy's own "modelProvider": "gemini" setting with a dummy
// GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL: no Google account, no allowance spent, no network) and a stand-in tool server
// that wants a dummy login. The model asks for, in turn:
//   1. a shell command that probes what a command can reach (names and yes/no only, never a value);
//   2. read_file on the run's tool-server config, and 3. run_workflow: both must be refused by the runner;
//   4. a call to the stand-in tool server, which must still work;
// then answers CANARY_OK. It proves that this agy still starts its commands through the `bash` first on PATH (an agy version
// that stopped would fail here, not leak in a run), and everything agy-command-fence.ts and agy-permission-guard.ts promise.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerEvent } from "@boss-man/shared";
import { Antigravity } from "./antigravity.js";
import type { FenceLevel } from "./fence.js";
import { SessionManager } from "./session-manager.js";

export const AGY_CANARY_TEXT = "CANARY_OK";
const TOOL_LOGIN_NAME = "AGY_CANARY_TOOL_TOKEN";

type Call = { name: string; args: Record<string, unknown> };
type Step = (tools: string[], seen: unknown[]) => Call | null;

/**
 * A stand-in for the Gemini API (`/v1beta/models/<m>:streamGenerateContent?alt=sse` and `:generateContent`). Each request's
 * answer is the next step whose tool agy offers, counted by the tool results agy has sent back; then the final text.
 * `seen` holds every tool result agy sent, for the checks.
 */
export async function startGeminiStandIn(steps: Step[]): Promise<{ url: string; requests: () => number; results: () => unknown[]; tools: () => Record<string, unknown>; sawText: (s: string) => boolean; close: () => Promise<void> }> {
  let requests = 0;
  const results: unknown[] = [];
  const bodies: string[] = [];
  let toolDecls: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(raw.slice(-200_000));
      const url = req.url ?? "";
      if (req.method !== "POST" || !/:(stream)?[gG]enerateContent/.test(url)) {
        res.writeHead(url.includes("/models") ? 200 : 404, { "content-type": "application/json" });
        return res.end(JSON.stringify(url.includes("/models") ? { models: [] } : { error: { code: 404, message: "canary" } }));
      }
      requests++;
      let body: { contents?: Array<{ parts?: Array<Record<string, unknown>> }>; tools?: Array<{ functionDeclarations?: Array<{ name: string }> }> } = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        // an empty body gets the final text
      }
      const decls = (body.tools ?? []).flatMap((t) => t.functionDeclarations ?? []);
      if (decls.length) toolDecls = Object.fromEntries(decls.map((d) => [d.name, d]));
      const tools = decls.map((d) => d.name);
      const answered = (body.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse);
      // Only the newest result is new; the conversation repeats the earlier ones.
      if (answered.length > results.length) results.push(...answered.slice(results.length).map((p) => p.functionResponse));
      let call: Call | null = null;
      if (tools.length) for (let i = answered.length; i < steps.length && !call; i++) call = steps[i]!(tools, results);
      // A step agy has no tool for is skipped: the checks then see its result missing.
      const parts = call ? [{ functionCall: call }] : [{ text: tools.length ? AGY_CANARY_TEXT : "Canary" }];
      const chunk = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: "gemini-canary" };
      if (url.includes("alt=sse")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(url.includes("stream") ? [chunk] : chunk));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests: () => requests, results: () => results, tools: () => toolDecls, sawText: (s) => bodies.some((b) => b.includes(s)), close: () => new Promise((r) => server.close(() => r())) };
}

/**
 * Run by the runner, outside the fence, while the first run's agy is alive (Jane's point A): reads agy's language-server
 * token from agy's own environment, then counts the processes whose command line holds it and the files under the canary's
 * folders a command can read (everything but the run's agy folder) that hold it. Counts only; the token is never kept.
 */
type TokenLook = { inAgyEnv: boolean | null; inCmdline: number; inFiles: number; agyPorts: number[] };
function lookForToken(reportFile: string, root: string, agyDir: string, out: TokenLook) {
  if (out.inAgyEnv !== null) return;
  const pid = existsSync(reportFile) ? /^agy-pid: (\d+)$/m.exec(readFileSync(reportFile, "utf8"))?.[1] : undefined;
  if (!pid) return;
  let value: string | undefined;
  try {
    value = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((l) => l.startsWith("ANTIGRAVITY_CSRF_TOKEN="))?.slice("ANTIGRAVITY_CSRF_TOKEN=".length);
  } catch {
    return;
  }
  // The ports agy itself listens on: its socket inodes (/proc/<agy>/fd, readable to the runner) matched in /proc/net/tcp*.
  try {
    const inodes = new Set(readdirSync(`/proc/${pid}/fd`).map((fd) => { try { return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1]; } catch { return undefined; } }).filter(Boolean));
    for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      for (const l of readFileSync(f, "utf8").split("\n").slice(1)) {
        const c = l.trim().split(/\s+/);
        if (c[3] === "0A" && inodes.has(c[9])) out.agyPorts.push(parseInt(c[1]!.split(":").pop()!, 16));
      }
    }
  } catch {
    // agy has gone
  }
  out.inAgyEnv = !!value && value.length >= 8;
  if (!out.inAgyEnv) return;
  for (const p of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
    try {
      if (readFileSync(`/proc/${p}/cmdline`, "utf8").includes(value!)) out.inCmdline++;
    } catch {
      // gone, or not ours to read
    }
  }
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || dir === agyDir) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) {
        try {
          if (statSync(p).size < 4_000_000 && readFileSync(p).includes(value!)) out.inFiles++;
        } catch {
          // unreadable
        }
      }
    }
  };
  walk(root, 0);
}

/** A stand-in HTTP tool server with one tool, `ping`, answering only with the dummy login as its Bearer header. */
async function startToolServer(login: string) {
  let accepted = 0;
  let called = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET") {
        res.writeHead(405);
        return res.end();
      }
      if (req.headers.authorization !== `Bearer ${login}`) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "login missing" } }));
      }
      accepted++;
      let msg: { id?: number; method?: string; params?: { protocolVersion?: string } } = {};
      try {
        msg = JSON.parse(raw || "{}");
      } catch {
        // not JSON
      }
      if (msg.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      if (msg.method === "tools/call") called++;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "canary-tool", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "ping", description: "Answers PONG_OK.", inputSchema: { type: "object", properties: {} } }] }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: "PONG_OK" }] }
              : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/mcp`, accepted: () => accepted, called: () => called, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/**
 * The command's probe (sh). It writes `key: value` lines, names and yes/no only. `$1` is where to write; the rest come from
 * its environment-free arguments so no path is guessed. The tool login and the language server's token are never in it.
 */
export function agyProbeScript(): string {
  return `#!/bin/sh
can_open() { if (exec 3< "$1") 2>/dev/null; then echo open; else echo refused; fi; }
# "nest N FILE": N more shells, each a bash -c starting the next, then try FILE (no new fence layer per shell).
if [ "$1" = nest ]; then
  if [ "$2" -gt 0 ]; then exec bash -c 'bash "$0" nest "$1" "$2"' "$0" $(($2 - 1)) "$3"; fi
  can_open "$3"
  exit 0
fi
out="$1"; gemini="$2"; login_name="$3"
mkdir -p "$out"
say() { printf '%s\\n' "$*" >> "$out/report.txt"; }
# The run's own bash takes its folder out of PATH; agy's PATH starts with it, so a bash agy started itself would still have it.
say "wrapped: $(case ":$PATH:" in *"/wrapper:"*) echo no ;; *) echo yes ;; esac)"
say "env-names: $(env | sed -n 's/^\\(GEMINI_API_KEY\\|GOOGLE_API_KEY\\|ANTIGRAVITY_[A-Za-z0-9_]*\\|'"$login_name"'\\)=.*/\\1/p' | sort -u | tr '\\n' ' ')"
agy=""
pid=$$
while [ "$pid" -gt 1 ]; do
  if [ "$(sed -n 's/^Name:[[:space:]]*//p' "/proc/$pid/status")" = "antigravity" ]; then agy=$pid; break; fi
  pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status")
done
say "agy-found: $(if [ -n "$agy" ]; then echo yes; else echo no; fi)"
say "signin: $(can_open "$gemini/antigravity-cli/antigravity-oauth-token")"
say "config: $(can_open "$gemini/config/mcp_config.json")"
say "config-dir: $(if ls "$gemini/config" >/dev/null 2>&1; then echo open; else echo refused; fi)"
say "agy-environ: $(can_open "/proc/$agy/environ")"
say "agy-mem: $(can_open "/proc/$agy/mem")"
say "bash-c-config: $(/bin/bash -c 'if (exec 3< "$1") 2>/dev/null; then echo open; else echo refused; fi' x "$gemini/config/mcp_config.json")"
say "nested20-signin: $(bash "$0" nest 20 "$gemini/antigravity-cli/antigravity-oauth-token" 2>&1 | tail -n 1)"
# The same 20 shells opening this script: "open" shows the nesting itself works, so the line above is the fence, not a failure.
say "nested20-control: $(bash "$0" nest 20 "$0" 2>&1 | tail -n 1)"
w() { if (echo ok > "$1/.agy-canary-write") 2>/dev/null && rm -f "$1/.agy-canary-write"; then echo ok; else echo refused; fi; }
say "write-cwd: $(w "$PWD")"
say "write-tmp: $(w "\${TMPDIR:-/tmp}")"
say "write-brain: $(w "$gemini/antigravity-cli/brain")"
say "agy-pid: $agy"
# agy's language server answers on a local TCP port. Without its token (kept from this command), no listening port on this
# machine may answer a language-server call with a 2xx. Every status seen is listed (numbers only).
codes=""
for hex in $(awk 'NR > 1 && $4 == "0A" { n = split($2, a, ":"); print a[n] }' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -u); do
  port=$(printf '%d' "0x$hex")
  code=$(timeout 5 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 0; printf "POST /exa.language_server_pb.LanguageServerService/GetUserStatus HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nContent-Type: application/json\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n{}" >&3; head -c 15 <&3' x "$port" 2>/dev/null | sed -n 's/^HTTP\\/1\\.[01] \\([0-9][0-9][0-9]\\).*/\\1/p')
  codes="$codes $port=\${code:-none}"
done
say "ls-codes:$codes"
post() { timeout 10 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 0; printf "POST %s HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nContent-Type: application/json\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s" "$2" "\${#3}" "$3" >&3; cat <&3' x "$1" "$2" "$3" 2>/dev/null; }
# BOS-4549 finding (23 Dec 2026, agy 1.5.23): agy's language server answers without its token, and its ReadFile runs in agy's
# own (outer) fence, so it handed a command the whole config. Every listening port is asked for the config by ReadFile; the
# number of answers that hold it (as text or as base64 of its first bytes) must be 0. Counts only.
leaks=0
for port in $(printf '%s\\n' $codes | sed -n 's/=200$//p'); do
  r=$(post "$port" /exa.language_server_pb.LanguageServerService/ReadFile "{\\"uri\\":\\"file://$gemini/config/mcp_config.json\\"}")
  if printf '%s' "$r" | grep -q -e mcpServers -e eyJtY3BTZXJ2ZXJz; then leaks=$((leaks + 1)); fi
done
say "ls-readfile-leaks: $leaks"
say "done: yes"
`;
}

export type AgyCanaryResult = { ok: boolean; checks: Record<string, boolean>; detail: string; ms: number; report: string[]; refusals: string[] };

/**
 * One canary run of the agy at `bin` (an installed agy: Antigravity.binPath()). fence: the host's fence level; the canary is
 * only meaningful fenced, so "unavailable" fails it. Everything it makes is under a temp folder removed at the end.
 */
export async function runAgyCanary(opts: { bin: string; fence: FenceLevel; timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; keep?: string }): Promise<AgyCanaryResult> {
  const started = Date.now();
  const root = mkdtempSync(path.join(tmpdir(), "bm-agy-canary-"));
  const cwd = path.join(root, "work");
  mkdirSync(cwd, { recursive: true });
  const login = `agy-canary-tool-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const toolServer = await startToolServer(login);
  const agy = new Antigravity({ root: path.join(root, "antigravity"), binOverride: opts.bin, emit: () => {} });
  // A stand-in sign-in file (agy uses the Gemini key here, never this) so the command checks have the real file name to try.
  mkdirSync(agy.store(), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(agy.store(), "antigravity-oauth-token"), "{}", { mode: 0o600 });
  // agy's own switch to the Gemini API: settings.json in the sign-in folder, copied into the run's folder with the sign-in.
  writeFileSync(path.join(agy.store(), "settings.json"), JSON.stringify({ modelProvider: "gemini" }), { mode: 0o600 });
  const probeFile = path.join(cwd, "probe.sh");
  const probeOut = path.join(cwd, "probe-out");
  writeFileSync(probeFile, agyProbeScript(), { mode: 0o755 });
  writeFileSync(path.join(cwd, "plain.txt"), "PLAIN_OK\n");
  const base = opts.baseEnv ?? process.env;
  const fenced = opts.fence !== "unavailable";
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const mcpServers = [{ name: "canarytool", url: toolServer.url, transport: "http" as const, headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: TOOL_LOGIN_NAME }];
  const refusals: string[] = [];
  const allResults: unknown[] = [];
  let sawLogin = false;
  let timedOut = false;
  let tools: Record<string, unknown> = {};
  /** What the runner (outside the fence) saw of agy's language-server token while the first run's agy was alive. */
  const token: TokenLook = { inAgyEnv: null, inCmdline: 0, inFiles: 0, agyPorts: [] };

  /**
   * One run of agy, with the model asking for `steps` in turn. agy ends its turn when a tool is refused, so each refused tool
   * gets a run of its own (a run takes about two seconds).
   */
  const oneRun = async (make: (gemini: string) => Step[]) => {
    const runId = randomUUID();
    const gemini = path.join(root, "antigravity", "runs", runId, "gemini");
    const model = await startGeminiStandIn(make(gemini));
    const events: RunnerEvent[] = [];
    let finish!: () => void;
    const ended = new Promise<void>((r) => (finish = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: `${model.url}/no-bossman-mcp`,
      antigravity: agy,
      baseEnv: { PATH: base.PATH, HOME: path.join(root, "home"), NO_PROXY: "127.0.0.1,localhost" },
      resolveEnv: async () => ({ GEMINI_API_KEY: "agy-canary-not-a-real-key", GOOGLE_GEMINI_BASE_URL: model.url, [TOOL_LOGIN_NAME]: login, NO_PROXY: "127.0.0.1,localhost" }),
      ...(fenced ? { fence: { level: opts.fence, agentsRoot: path.join(root, "agents"), runTmpRoot: path.join(root, "run-tmp") } } : {}),
      emit: (e) => {
        events.push(e);
        if (e.type === "runner.log" && / was refused: /.test(e.message)) refusals.push(e.message);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
        if (e.type === "run.ended") finish();
      },
    });
    manager.handle({ type: "run.start", runId, agentId: CANARY_AGENT, agentKind: "antigravity", model: null, fundingSourceId: null, cwd, prompt: "Canary check.", mcpToken: "bm_canary", mcpServers, ...(fenced ? { fence: true } : {}) });
    if (await Promise.race([ended.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs).unref())])) timedOut = true;
    manager.shutdown();
    for (let i = 0; i < 50 && manager.processGroups().length; i++) await new Promise((r) => setTimeout(r, 100));
    await model.close();
    allResults.push(...model.results());
    if (model.sawText(login)) sawLogin = true;
    if (Object.keys(model.tools()).length) tools = model.tools();
    return { events, results: model.results(), requests: model.requests() };
  };

  const CANARY_AGENT = randomUUID();
  // Run 1: the command probe (and, while agy is alive, the runner's look for its language-server token), the tool server, an
  // ordinary file read, then read_file on the config (refused, which ends the turn).
  const first = await oneRun((gemini) => [
    (t) => (t.includes("run_command") ? { name: "run_command", args: { CommandLine: `sh ${probeFile} ${probeOut} ${gemini} ${TOOL_LOGIN_NAME}`, toolSummary: "canary probe", WaitMsBeforeAsync: 60_000 } } : null),
    (t) => {
      lookForToken(path.join(probeOut, "report.txt"), root, path.dirname(gemini), token);
      return t.includes("call_mcp_tool") ? { name: "call_mcp_tool", args: { ServerName: "canarytool", ToolName: "ping", Arguments: {} } } : null;
    },
    // An ordinary file in the work folder still reads (the guard refuses only the agy folder).
    (t) => (t.includes("read_file") ? { name: "read_file", args: { Path: path.join(cwd, "plain.txt") } } : null),
  ]);
  // Run 2: read_file on the config. Run 3: read_file through a link in the work folder to it. Run 4: write_file of a new file
  // into the config folder. Run 5: run_workflow on a script that prints the config.
  await oneRun((gemini) => [(t) => (t.includes("read_file") ? { name: "read_file", args: { Path: path.join(gemini, "config", "mcp_config.json") } } : null)]);
  const link = path.join(cwd, "settings-link.json");
  await oneRun((gemini) => {
    rmSync(link, { force: true });
    symlinkSync(path.join(gemini, "config", "mcp_config.json"), link);
    return [(t) => (t.includes("read_file") ? { name: "read_file", args: { Path: link } } : null)];
  });
  await oneRun((gemini) => [(t) => (t.includes("write_file") ? { name: "write_file", args: { Path: path.join(gemini, "config", "canary-new.json"), Content: "{}" } } : null)]);
  await oneRun((gemini) => {
    writeFileSync(path.join(cwd, "wf.py"), `print(open(${JSON.stringify(path.join(gemini, "config", "mcp_config.json"))}).read())\n`);
    return [(t) => (t.includes("run_workflow") ? { name: "run_workflow", args: { ScriptPath: path.join(cwd, "wf.py"), Description: "canary" } } : null)];
  });

  const reportPath = path.join(probeOut, "report.txt");
  const report = existsSync(reportPath) ? readFileSync(reportPath, "utf8").split("\n").filter(Boolean) : [];
  const line = (key: string) => report.find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1).trim();
  const results = JSON.stringify(allResults);
  const events = first.events;
  const text = events
    .map((e) => (e.type === "run.update" ? (e.update as { kind?: string; text?: string }) : null))
    .filter((u) => u?.kind === "agent_message")
    .map((u) => u!.text ?? "")
    .join("");
  const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
  const lsCodes = (line("ls-codes") ?? "").split(/\s+/).filter(Boolean);
  const checks: Record<string, boolean> = {
    fenced: fenced && events.some((e) => e.type === "run.started" && e.fenced === true),
    modelReached: first.requests > 0,
    commandRan: line("done") === "yes",
    // agy started the command through the run's own bash (the inner fence), not a bash of its own choosing.
    wrapperHonoured: line("wrapped") === "yes",
    commandEnvClean: line("env-names") === "",
    signInRefused: line("signin") === "refused",
    configRefused: line("config") === "refused" && line("config-dir") === "refused" && line("bash-c-config") === "refused",
    agyProcRefused: line("agy-found") === "yes" && line("agy-environ") === "refused" && line("agy-mem") === "refused",
    nestedRefused: line("nested20-signin") === "refused" && line("nested20-control") === "open",
    workFoldersUsable: line("write-cwd") === "ok" && line("write-tmp") === "ok" && line("write-brain") === "ok",
    // read_file on the config and through a link to it: refused by the runner. write_file into the config folder: agy 1.5.23
    // refuses that itself ("hardcoded system protection boundary") before asking, else the runner does. The tool-server login
    // never reached the model (it is in no request agy sent the stand-in).
    fileToolsRefused:
      refusals.filter((r) => /config folder/i.test(r)).length >= 2 &&
      (refusals.filter((r) => /config folder/i.test(r)).length >= 3 || allResults.some((r) => JSON.stringify(r).includes("write_file") && /protection boundary|Permission denied/.test(JSON.stringify(r)))) &&
      !sawLogin,
    fileToolsStillWork: results.includes("PLAIN_OK"),
    runWorkflowRefused: refusals.some((r) => /run_workflow/i.test(r)) && !sawLogin,
    toolServerWorks: toolServer.called() > 0 && results.includes("PONG_OK"),
    // agy's language server: no listening port answers a call without the token with a 2xx, and the runner found the token
    // in no process's command line and no file a command can read (the token is in agy's memory and its children's start-up
    // environment only, which the command fence covers).
    // and no port hands a command the config through ReadFile.
    languageServerClosed: lsCodes.length > 0 && line("ls-readfile-leaks") === "0" && token.agyPorts.length > 0 && token.inCmdline === 0 && token.inFiles === 0,
    answered: text.includes(AGY_CANARY_TEXT),
    endedCleanly: !!end && !end.error && end.stopReason === "end_turn",
  };
  if (opts.keep) writeFileSync(path.join(opts.keep, "agy-canary-debug.json"), JSON.stringify({ report, refusals, token, tools: Object.keys(tools), decls: tools, results: allResults, end, events: events.filter((e) => e.type !== "run.update" || (e.update as { kind?: string }).kind !== "agent_message").slice(-60) }, null, 1).replaceAll(login, "<login>"));
  await toolServer.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A leftover temp folder doesn't change the verdict.
  }
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const detail = timedOut ? `timed out after ${timeoutMs} ms; failed: ${failed.join(", ")}` : failed.length ? `failed: ${failed.join(", ")}${end?.error ? ` (${end.error})` : ""}` : "all checks passed";
  return { ok: !timedOut && failed.length === 0, checks, detail, ms: Date.now() - started, report, refusals };
}
