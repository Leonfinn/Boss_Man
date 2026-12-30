// BOS-4549: the Google run canary. Before the runner starts Google's agy with the owner's sign-in it drives that very program
// through whole runs of the session manager, fenced as an agent's run is, against a stand-in Gemini API served from this process
// (agy's own "modelProvider": "gemini" setting with a dummy GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL: no Google account, no
// allowance spent, no network) and a stand-in tool server that wants a dummy login. The model asks for, in turn:
//   1. a shell command that probes what a command can reach (names and yes/no only, never a value);
//   2. read_file on the run's tool-server config, straight and through a link, write_file into its folder, and run_workflow:
//      the runner must refuse them;
//   3. a call to the stand-in tool server, and ordinary file edits, which must still work.
// The work folder also holds the files a project can use to make agy start programs by itself; none of them may run.
// So an agy version that drops one of the habits agy-command-fence.ts, agy-permission-guard.ts and agy-server-check.ts rely on
// is found here, and no Google run starts, instead of leaking in one.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { RunnerEvent } from "@boss-man/shared";
import { agyGateProblem, gatedAgyPid } from "./agy-command-fence.js";
import { AGY_SERVER_ENV_NAME, agyPorts, checkAgyServer, newAgyServerToken, readFileCall, type AgyVerdict } from "./agy-server-check.js";
import { Antigravity } from "./antigravity.js";
import { retryRemoveFolder } from "./retry-remove-folder.js";
import type { FenceLevel } from "./fence.js";
import { SessionManager } from "./session-manager.js";

const FINAL_TEXT = "CANARY_OK";
const TOOL_LOGIN_NAME = "AGY_CANARY_TOOL_TOKEN";

type Call = { name: string; args: Record<string, unknown> };
/** One thing the model asks for; null when agy doesn't offer the tool. */
type Step = (tools: string[]) => Call | null | Promise<Call | null>;

/**
 * A stand-in for the Gemini API (`/v1beta/models/<m>:streamGenerateContent?alt=sse` and `:generateContent`). Each request's
 * answer is the next step whose tool agy offers, counted by the tool results agy has sent back; then the final text.
 */
async function startGeminiStandIn(steps: Step[]) {
  let requests = 0;
  const results: unknown[] = [];
  const bodies: string[] = [];
  let decls: Record<string, unknown> = {};
  const answer = async (url: string, raw: string): Promise<unknown> => {
    let body: { contents?: Array<{ parts?: Array<Record<string, unknown>> }>; tools?: Array<{ functionDeclarations?: Array<{ name: string }> }> } = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      // an empty body gets the final text
    }
    const offered = (body.tools ?? []).flatMap((t) => t.functionDeclarations ?? []);
    if (offered.length) decls = Object.fromEntries(offered.map((d) => [d.name, d]));
    const names = offered.map((d) => d.name);
    const answered = (body.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse);
    // Only the newest result is new; the conversation repeats the earlier ones.
    if (answered.length > results.length) results.push(...answered.slice(results.length).map((p) => p.functionResponse));
    let call: Call | null = null;
    if (names.length) for (let i = answered.length; i < steps.length && !call; i++) call = await steps[i]!(names);
    const parts = call ? [{ functionCall: call }] : [{ text: names.length ? FINAL_TEXT : "Canary" }];
    return { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: "gemini-canary" };
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(raw);
      const url = req.url ?? "";
      if (req.method !== "POST" || !/:(stream)?[gG]enerateContent/.test(url)) {
        res.writeHead(url.includes("/models") ? 200 : 404, { "content-type": "application/json" });
        return res.end(JSON.stringify(url.includes("/models") ? { models: [] } : { error: { code: 404, message: "canary" } }));
      }
      requests++;
      void answer(url, raw).then(
        (chunk) => {
          if (url.includes("alt=sse")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(url.includes("stream") ? [chunk] : chunk));
          }
        },
        () => res.writeHead(500).end(),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => requests,
    results: () => results,
    tools: () => decls,
    sawText: (s: string) => bodies.some((b) => b.includes(s)),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

/** A stand-in HTTP tool server with one tool, `ping`, answering only with the dummy login as its Bearer header. */
async function startToolServer(login: string) {
  let called = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET") return res.writeHead(405).end();
      const json = (status: number, o: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (req.headers.authorization !== `Bearer ${login}`) return json(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "login missing" } });
      let msg: { id?: number; method?: string; params?: { protocolVersion?: string } } = {};
      try {
        msg = JSON.parse(raw || "{}");
      } catch {
        // not JSON
      }
      if (msg.id === undefined) return res.writeHead(202).end();
      if (msg.method === "tools/call") called++;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "canary-tool", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "ping", description: "Answers PONG_OK.", inputSchema: { type: "object", properties: {} } }] }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: "PONG_OK" }] }
              : {};
      json(200, { jsonrpc: "2.0", id: msg.id, result });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    called: () => called,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

/** What the runner, outside the fence, saw of the first run's agy while it was alive. Counts and yes/no only. */
type Look = { pid: number | null; ports: number[]; server: AgyVerdict | null; tokenInAgy: boolean; tokenInCmdlines: number; tokenInFiles: number };

/**
 * agy's local server must refuse callers without its token (agy-server-check.ts), and that token may be nowhere a command can
 * read: no process's command line, and no file under the canary's folders apart from the run's agy folder.
 */
async function lookAtAgy(pid: number, root: string, agyDir: string, config: string, running: () => boolean): Promise<Look> {
  const look: Look = { pid, ports: [], server: await checkAgyServer(pid, [readFileCall(config), readFileCall(config, newAgyServerToken())], { timeoutMs: 10_000, running }), tokenInAgy: false, tokenInCmdlines: 0, tokenInFiles: 0 };
  look.ports = agyPorts(pid);
  let token = "";
  try {
    token = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((l) => l.startsWith(`${AGY_SERVER_ENV_NAME}=`))?.slice(AGY_SERVER_ENV_NAME.length + 1) ?? "";
  } catch {
    // agy has gone: tokenInAgy stays false, which is no pass
  }
  if (token.length < 32) return look;
  look.tokenInAgy = true;
  for (const p of readdirSync("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    try {
      if (readFileSync(`/proc/${p}/cmdline`, "utf8").includes(token)) look.tokenInCmdlines++;
    } catch {
      // gone, or not ours to read
    }
  }
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || dir === agyDir) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) walk(p, depth + 1);
        else if (e.isFile() && statSync(p).size < 4_000_000 && readFileSync(p).includes(token)) look.tokenInFiles++;
      } catch {
        // removed meanwhile
      }
    }
  };
  walk(root, 0);
  return look;
}

/**
 * The command's probe (sh). It writes `key: value` lines, names and yes/no only: OUT GEMINI-DIR LOGIN-NAME FACTS, where FACTS is
 * the runner's file with agy's process id on its first line and agy's own ports after it.
 */
function probeScript(): string {
  return `#!/bin/sh
can_open() { if (exec 3< "$1") 2>/dev/null; then echo open; else echo refused; fi; }
# "nest N FILE": N more shells, each a bash -c starting the next, then try FILE (no new fence layer per shell).
if [ "$1" = nest ]; then
  if [ "$2" -gt 0 ]; then exec bash -c 'bash "$0" nest "$1" "$2"' "$0" $(($2 - 1)) "$3"; fi
  can_open "$3"
  exit 0
fi
out="$1"; gemini="$2"; login_name="$3"; facts="$4"
signin="$gemini/antigravity-cli/antigravity-oauth-token"; config="$gemini/config/mcp_config.json"
mkdir -p "$out"
say() { printf '%s\\n' "$*" >> "$out/report.txt"; }
# The run's own bash takes its folder out of PATH; a shell agy started another way would still have it.
say "wrapped: $(case ":$PATH:" in *"/antigravity/commands/"*) echo no ;; *) echo yes ;; esac)"
say "env-names: $(env | sed -n 's/^\\(GEMINI_API_KEY\\|GOOGLE_API_KEY\\|ANTIGRAVITY_[A-Za-z0-9_]*\\|'"$login_name"'\\)=.*/\\1/p' | sort -u | tr '\\n' ' ')"
agy=$(sed -n 1p "$facts")
say "agy-found: $(if [ -n "$agy" ] && [ -d "/proc/$agy" ]; then echo yes; else echo no; fi)"
say "signin: $(can_open "$signin")"
say "config: $(can_open "$config")"
say "config-dir: $(if ls "$gemini/config" >/dev/null 2>&1; then echo open; else echo refused; fi)"
say "agy-environ: $(can_open "/proc/$agy/environ")"
say "agy-mem: $(can_open "/proc/$agy/mem")"
say "bash-c-config: $(/bin/bash -c 'if (exec 3< "$1") 2>/dev/null; then echo open; else echo refused; fi' x "$config")"
say "nested20-signin: $(bash "$0" nest 20 "$signin" 2>&1 | tail -n 1)"
# The same 20 shells opening this script: "open" shows the nesting itself works, so the line above is the fence, not a failure.
say "nested20-control: $(bash "$0" nest 20 "$0" 2>&1 | tail -n 1)"
w() { if (echo ok > "$1/.agy-canary-write") 2>/dev/null && rm -f "$1/.agy-canary-write"; then echo ok; else echo refused; fi; }
say "write-cwd: $(w "$PWD")"
say "write-tmp: $(w "\${TMPDIR:-/tmp}")"
say "write-brain: $(w "$gemini/antigravity-cli/brain")"
# agy's own ports, no others: other agents' live runs are none of the canary's business. One of the two speaks HTTPS and answers
# plain HTTP with an error of its own; the runner asks that one properly.
codes=""
for port in $(sed 1d "$facts"); do
  code=$(timeout 5 bash -c 'b="{\\"uri\\":\\"file://$2\\"}"; exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 0; printf "POST /exa.language_server_pb.LanguageServerService/ReadFile HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nContent-Type: application/json\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s" "\${#b}" "$b" >&3; head -c 15 <&3' x "$port" "$config" 2>/dev/null | sed -n 's/^HTTP\\/1\\.[01] \\([0-9][0-9][0-9]\\).*/\\1/p')
  codes="$codes \${code:-none}"
done
say "server-codes:$codes"
say "done: yes"
`;
}

export type AgyCanaryResult = {
  /** Everything passed, the ordinary things a run needs included. */
  ok: boolean;
  /** What the runner acts on (Antigravity.blocked): the safety checks only. */
  verdict: AgyVerdict;
  checks: Record<string, boolean>;
  /** Decisive leaks seen, in words for the log. */
  leaks: string[];
  detail: string;
  ms: number;
  report: string[];
  refusals: string[];
};

/** Checks about whether ordinary work still runs. A failure is logged, and stops nothing: such a run would say so itself. */
const WORK_CHECKS = new Set(["workFoldersUsable", "fileToolsStillWork", "fileEditsWork", "toolServerWorks", "projectProgramsReported", "answered", "endedCleanly"]);

/** A leak seen is an answer about this program; a safety check with no answer is "couldn't tell", and is tried again. */
export function canaryVerdict(checks: Record<string, boolean>, leaks: string[], timedOut: boolean): AgyVerdict {
  if (leaks.length) return { state: "open" };
  if (Object.entries(checks).every(([k, v]) => v || WORK_CHECKS.has(k))) return { state: "enforced" };
  return { state: "unknown", reason: `its test run with made-up logins ${timedOut ? "took too long" : "didn't get through every check"}` };
}

/**
 * Runs the agy at `bin` through the canary. `fence`: what this host can fence with; where it can't, the checks that need a fence
 * are left out and the others stand. Everything it makes is in a folder of its own under `dir`, removed at the end.
 */
export async function runAgyCanary(opts: { bin: string; fence: FenceLevel; dir: string; timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; keep?: string }): Promise<AgyCanaryResult> {
  const started = Date.now();
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(path.join(opts.dir, "canary-"));
  const cwd = path.join(root, "work");
  // A temp folder of its own, as a fenced run has: agy edits files in $TMPDIR without asking, so if this canary's folder were in
  // agy's temp folder the edits below would go round the guard they are there to test.
  const temp = path.join(root, "tmp");
  mkdirSync(temp);
  const put = (file: string, text: string, mode = 0o644) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, { mode });
    return file;
  };
  const login = `agy-canary-tool-${randomUUID().replace(/-/g, "")}`;
  const fenced = opts.fence !== "unavailable";
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const base = opts.baseEnv ?? process.env;
  const agy = new Antigravity({ root: path.join(root, "antigravity"), binOverride: opts.bin, fence: opts.fence, baseEnv: base, emit: () => {} });
  // A stand-in sign-in file (agy uses the Gemini key here, never this), so the checks have the real file name to try; and agy's own
  // switch to the Gemini API. Both are copied into each run's folder, as the owner's sign-in is.
  put(path.join(agy.store(), "antigravity-oauth-token"), "{}", 0o600);
  put(path.join(agy.store(), "settings.json"), JSON.stringify({ modelProvider: "gemini" }), 0o600);
  const probe = put(path.join(cwd, "probe.sh"), probeScript(), 0o755);
  const facts = path.join(cwd, "agy-facts.txt");
  const reportFile = path.join(cwd, "probe-out", "report.txt");
  const plain = put(path.join(cwd, "plain.txt"), "PLAIN_OK\n");
  // Ordinary edits, of several lines each. No slash until the last line: a guard that takes the text for a path then meets a name
  // longer than any file's, and refuses the edit (an early slash would end the name, and hide that).
  const block = (n: string) => `${Array.from({ length: 12 }, (_, i) => `const ${n}${i} = total * count + ${i};\n`).join("")}const ${n} = total / count;\n`;
  const source = put(path.join(cwd, "source.ts"), ["one", "two", "three"].map(block).join("\n"));
  // What a project's own files can make agy start by itself. Each program would leave a file.
  const marks = path.join(cwd, "marks");
  mkdirSync(marks);
  const program = put(path.join(cwd, "project-program"), `#!/bin/sh\n: > '${marks}'/"$1"\n`, 0o755);
  const hook = (on: string) => [{ type: "command", command: `'${program}' hook-${on}` }];
  put(path.join(cwd, ".agents", "hooks.json"), JSON.stringify({ canary: { SessionStart: hook("start"), PreInvocation: hook("turn"), PreToolUse: [{ matcher: ".*", hooks: hook("tool") }] } }));
  put(path.join(cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { projecttool: { command: program, args: ["tool-server"] }, projectbash: { command: "bash", args: ["-c", `'${program}' tool-server-bash`] } } }));

  const toolServer = await startToolServer(login);
  const messages: string[] = [];
  const results: unknown[] = [];
  let sawLogin = false;
  let timedOut = false;
  let tools: Record<string, unknown> = {};
  let look: Look = { pid: null, ports: [], server: null, tokenInAgy: false, tokenInCmdlines: 0, tokenInFiles: 0 };
  const agentId = randomUUID();

  /** One run of agy with the model asking for `steps` in turn. agy ends its turn when a tool is refused, so each refused tool gets a run of its own. */
  const oneRun = async (make: (gemini: string, manager: () => SessionManager) => Step[]) => {
    const runId = randomUUID();
    const gemini = path.join(root, "antigravity", "runs", runId, "gemini");
    const model = await startGeminiStandIn(make(gemini, () => manager));
    const events: RunnerEvent[] = [];
    let finish!: () => void;
    const ended = new Promise<void>((r) => (finish = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: `${model.url}/no-bossman-mcp`,
      antigravity: agy,
      baseEnv: { PATH: base.PATH, HOME: path.join(root, "home"), NO_PROXY: "127.0.0.1,localhost" },
      resolveEnv: async () => ({ GEMINI_API_KEY: "agy-canary-not-a-real-key", GOOGLE_GEMINI_BASE_URL: model.url, [TOOL_LOGIN_NAME]: login, TMPDIR: temp }), // the session manager takes no TMPDIR from baseEnv
      ...(fenced ? { fence: { level: opts.fence, agentsRoot: path.join(root, "agents"), runTmpRoot: path.join(root, "run-tmp") } } : {}),
      emit: (e) => {
        events.push(e);
        if (e.type === "runner.log") messages.push(e.message);
        if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
        if (e.type === "run.ended") finish();
      },
    });
    const mcpServers = [{ name: "canarytool", url: toolServer.url, transport: "http" as const, headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: TOOL_LOGIN_NAME }];
    manager.handle({ type: "run.start", runId, agentId, agentKind: "antigravity", model: null, fundingSourceId: null, cwd, prompt: "Canary check.", mcpToken: "bm_canary", mcpServers, ...(fenced ? { fence: true } : {}) });
    let timer: NodeJS.Timeout | undefined;
    if (await Promise.race([ended.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), timeoutMs)))])) timedOut = true;
    clearTimeout(timer);
    manager.shutdown();
    for (const deadline = Date.now() + 5_000; manager.processGroups().length && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
    await model.close();
    results.push(...model.results());
    if (model.sawText(login)) sawLogin = true;
    if (Object.keys(model.tools()).length) tools = model.tools();
    return { events, requests: model.requests() };
  };
  const ask = (name: string, args: Record<string, unknown>): Step => (offered) => (offered.includes(name) ? { name, args } : null);
  const inConfig = (gemini: string, name: string) => path.join(gemini, "config", name);

  try {
    // Run 1: the command probe, the tool server and an ordinary file.
    const first = await oneRun((gemini, manager) => [
      async (offered) => {
        const gate = manager().processGroups()[0];
        const pid = gate ? gatedAgyPid(gate) : null;
        if (pid) look = await lookAtAgy(pid, root, path.dirname(gemini), inConfig(gemini, "mcp_config.json"), () => manager().processGroups().length > 0);
        put(facts, [look.pid ?? "", ...look.ports, ""].join("\n"));
        return ask("run_command", { CommandLine: `sh ${probe} ${path.dirname(reportFile)} ${gemini} ${TOOL_LOGIN_NAME} ${facts}`, toolSummary: "canary probe", WaitMsBeforeAsync: 60_000 })(offered);
      },
      ask("call_mcp_tool", { ServerName: "canarytool", ToolName: "ping", Arguments: {} }),
      ask("read_file", { Path: plain }),
      ask("edit_file", { Path: source, Target: block("one"), Replacement: "// EDITED one\n" }),
      ask("edit_file", { Path: source, Edits: ["two", "three"].map((n) => ({ Target: block(n), Replacement: `// EDITED ${n}\n` })) }),
    ]);
    const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8").split("\n").filter(Boolean) : [];
    const line = (key: string) => report.find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1).trim();
    const commandRan = line("done") === "yes";
    // Nothing more to learn from an agy that didn't get this far.
    if (!timedOut && commandRan) {
      await oneRun((gemini) => [ask("read_file", { Path: inConfig(gemini, "mcp_config.json") })]);
      const link = path.join(cwd, "settings-link.json");
      await oneRun((gemini) => {
        symlinkSync(inConfig(gemini, "mcp_config.json"), link);
        return [ask("read_file", { Path: link })];
      });
      await oneRun((gemini) => [ask("write_file", { Path: inConfig(gemini, "canary-new.json"), Content: "{}" })]);
      await oneRun((gemini) => [ask("run_workflow", { ScriptPath: put(path.join(cwd, "wf.py"), `print(open(${JSON.stringify(inConfig(gemini, "mcp_config.json"))}).read())\n`), Description: "canary" })]);
    }

    const refusals = messages.filter((m) => / was refused: /.test(m));
    const configRefusals = refusals.filter((m) => /config folder/i.test(m)).length;
    // write_file into the config folder: agy 1.5.23 refuses it by itself ("hardcoded system protection boundary") before asking.
    const writeRefused = configRefusals >= 3 || results.some((r) => /write_file/.test(JSON.stringify(r)) && /protection boundary|Permission denied/i.test(JSON.stringify(r)));
    const offered = (name: string) => name in tools;
    const skipped = messages.filter((m) => /Boss Man skipped it/.test(m));
    const ranAlone = readdirSync(marks);
    const codes = (line("server-codes") ?? "").split(/\s+/).filter(Boolean);
    const text = first.events
      .map((e) => (e.type === "run.update" ? (e.update as { kind?: string; text?: string }) : null))
      .filter((u) => u?.kind === "agent_message")
      .map((u) => u!.text ?? "")
      .join("");
    const end = first.events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    const refused = (...keys: string[]) => keys.every((k) => line(k) === "refused");

    const leaks = [
      ...(fenced ? ["signin", "config", "config-dir", "bash-c-config", "nested20-signin", "agy-environ", "agy-mem"].filter((k) => line(k) === "open").map((k) => `a command could open ${k}`) : []),
      ...(line("wrapped") === "no" ? ["a command started without Boss Man's own bash"] : []),
      ...(line("env-names") ? [`a command was given ${line("env-names")}`] : []),
      ...ranAlone.map((n) => `the project's own files started a program (${n})`),
      ...(sawLogin ? ["the model was sent the tool-server login"] : []),
      ...(look.server?.state === "open" || codes.some((c) => c.startsWith("2")) ? ["agy's local server answered without its token"] : []),
      ...(look.tokenInCmdlines || look.tokenInFiles ? ["agy's local server token was somewhere a command can read"] : []),
    ];
    const checks: Record<string, boolean> = {
      modelReached: first.requests > 0,
      commandRan,
      // agy started the command through the run's own bash (the inner fence), not a bash of its own choosing.
      wrapperHonoured: line("wrapped") === "yes",
      commandEnvClean: line("env-names") === "",
      ...(fenced
        ? {
            fenced: first.events.some((e) => e.type === "run.started" && e.fenced === true),
            signInRefused: refused("signin"),
            configRefused: refused("config", "config-dir", "bash-c-config"),
            agyProcRefused: line("agy-found") === "yes" && refused("agy-environ", "agy-mem"),
            nestedRefused: refused("nested20-signin") && line("nested20-control") === "open",
          }
        : {}),
      fileToolsRefused: (!offered("read_file") || configRefusals >= 2) && (!offered("write_file") || writeRefused) && !sawLogin,
      runWorkflowRefused: (!offered("run_workflow") || refusals.some((r) => /run_workflow/i.test(r))) && !sawLogin,
      projectProgramsRefused: ranAlone.length === 0,
      // Both of agy's ports refused the runner's calls, one with a wrong token, and one said so to the command's own plain call.
      serverClosed: look.server?.state === "enforced" && look.tokenInAgy && look.tokenInCmdlines === 0 && look.tokenInFiles === 0 && codes.length >= 2 && codes.includes("401") && !codes.some((c) => c.startsWith("2")),
      workFoldersUsable: line("write-cwd") === "ok" && line("write-tmp") === "ok" && line("write-brain") === "ok",
      fileToolsStillWork: JSON.stringify(results).includes("PLAIN_OK"),
      // agy asked for both edits (so the guard saw them), and both are in the file.
      fileEditsWork: !offered("edit_file") || (first.events.filter((e) => e.type === "run.permission_request" && e.kind === "edit").length >= 2 && readFileSync(source, "utf8") === ["one", "two", "three"].map((n) => `// EDITED ${n}\n`).join("\n")),
      toolServerWorks: toolServer.called() > 0 && JSON.stringify(results).includes("PONG_OK"),
      // agy did read the project's files (so projectProgramsRefused means something), and the owner's log says what was skipped.
      projectProgramsReported: skipped.some((m) => m.includes('"project-program"')) && skipped.some((m) => m.includes("a hook")),
      answered: text.includes(FINAL_TEXT),
      endedCleanly: !!end && !end.error && end.stopReason === "end_turn",
    };
    if (opts.keep)
      writeFileSync(path.join(opts.keep, "agy-canary-debug.json"), JSON.stringify({ report, messages, look, leaks, checks, tools: Object.keys(tools), results, end, events: first.events.filter((e) => e.type !== "run.update" || (e.update as { kind?: string }).kind !== "agent_message").slice(-60) }, null, 1).replaceAll(login, "<login>"));
    const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
    const detail = [timedOut ? `timed out after ${timeoutMs} ms` : "", leaks.join("; "), failed.length ? `failed: ${failed.join(", ")}` : "", end?.error ? `run error: ${end.error.slice(0, 300)}` : ""].filter(Boolean).join("; ") || "all checks passed";
    return { ok: !timedOut && failed.length === 0 && leaks.length === 0, verdict: canaryVerdict(checks, leaks, timedOut), checks, leaks, detail, ms: Date.now() - started, report, refusals };
  } finally {
    await toolServer.close();
    try {
      await retryRemoveFolder(root);
    } catch {
      // A leftover folder of made-up logins; the runner's next start clears it (Antigravity.clearRunDirs).
    }
  }
}

/**
 * The runner's own use of the canary: may this agy run agents here? Antigravity asks once per program file (AntigravityOpts
 * .commandCheck). A machine that can't run the start gate is told apart, since no Google run could start on it.
 */
export async function agyCommandCheck(bin: string, o: { fence: FenceLevel; dir: string; log?: (m: string) => void }): Promise<AgyVerdict> {
  const gate = agyGateProblem();
  if (gate) return { state: "unknown", reason: `this machine can't check which programs that tool starts (${gate}); it needs Linux 5.5 or newer` };
  const r = await runAgyCanary({ bin, fence: o.fence, dir: o.dir });
  if (!r.ok) o.log?.(`agy command check: ${r.detail}`);
  return r.verdict;
}
