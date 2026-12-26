// Image canary (R52). Before a rebuilt runner image replaces the running one, it has to show
// that a real session of each agent kind still works end to end through its ACP adapter: the
// adapter starts, the agent reaches the model endpoint, a tool call goes through Boss Man's
// permission flow and runs, and the final answer comes back. The model is a scripted stand-in
// served from this process, so the check needs no credentials and no network
// (run it with `docker run --network none`).
//
// Where the host can fence agents (BOS-321) every session runs inside the fence, the way agents
// will run, and its tool command also tries to write outside its folder, which must be refused.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerEvent } from "@boss-man/shared";
import type { FenceLevel } from "./fence.js";
import { commandStripNames } from "./command-env.js";
import { blobId, verifyManagedPolicies, type ManagedPolicyCheckResult, type ReviewedEntry, type ReviewedFiles } from "./protected-files.js";
import { SessionManager } from "./session-manager.js";

export { verifyManagedPolicies, type ManagedPolicyCheckResult };

export const CANARY_TEXT = "CANARY_OK";
const MARKER = "canary.txt";

export type CanaryKind = "claude" | "codex" | "opencode";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

/**
 * A stand-in for the Anthropic Messages API (Claude Code, OpenCode) and the OpenAI Responses API
 * (Codex). With a shell tool on offer it asks for one command, then answers with CANARY_OK;
 * anything else (titles, summaries) gets a short reply. `command` is the shell command it asks for.
 */
export async function startCanaryModel(command = `echo ok > ${MARKER}`): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const route = (req.url ?? "").split("?")[0];
      if (req.method === "POST" && route === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ input_tokens: 100 }));
      }
      if (req.method === "POST" && route === "/v1/responses") {
        requests++;
        return responsesReply(res, JSON.parse(raw || "{}"), command);
      }
      if (req.method !== "POST" || route !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "canary" } }));
      }
      requests++;
      const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; tools?: Array<{ name: string }>; messages?: Array<{ role: string; content: unknown }> };
      const answered = (body.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((c: { type?: string }) => c.type === "tool_result"));
      // Claude Code calls its shell tool Bash, OpenCode bash.
      const shell = body.tools?.find((t) => t.name === "Bash" || t.name === "bash")?.name;
      const blocks: Block[] = shell && !answered ? [{ type: "tool_use", id: newId("toolu"), name: shell, input: { command, description: "Write the canary marker" } }] : [{ type: "text", text: shell ? CANARY_TEXT : "Canary" }];
      const stopReason = blocks[0]!.type === "tool_use" ? "tool_use" : "end_turn";
      const model = body.model ?? "canary";
      const id = newId("msg");
      const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id, type: "message", role: "assistant", model, content: blocks, stop_reason: stopReason, stop_sequence: null, usage }));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sse = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      sse("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
      blocks.forEach((b, index) => {
        if (b.type === "text") {
          sse("content_block_start", { index, content_block: { type: "text", text: "" } });
          sse("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
        } else {
          sse("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
          sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        }
        sse("content_block_stop", { index });
      });
      sse("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
      sse("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests: () => requests, close: () => new Promise((r) => server.close(() => r())) };
}

/**
 * One streamed Responses-API turn: Codex's exec_command (or older shell) call, or the answer.
 * The call asks to run outside Codex's own sandbox, which can't start in a container (BOS-315):
 * that is what a real model does after the sandbox fails, and it brings the approval to Boss Man.
 * exec_command hands a command back after 10 s even when it is still running; like a real model, the stand-in then waits for
 * it (write_stdin with nothing to write) instead of answering. Answering ended the session under the probe's file scan, and
 * the canary failed "toolLoginHidden" with nothing leaked (BOS-4866). runCanary's own timeout still ends a command that hangs.
 */
function responsesReply(res: http.ServerResponse, body: { model?: string; tools?: Array<{ name?: string }>; input?: Array<{ type?: string; output?: unknown }> }, command: string) {
  const last = (body.input ?? []).filter((i) => i.type === "function_call_output").at(-1);
  const shell = body.tools?.find((t) => t.name === "exec_command" || t.name === "shell")?.name;
  // Codex's own header comes before "Output:"; what the command printed comes after it and is not read.
  const running = last && /Process running with session ID (\d+)/.exec((typeof last.output === "string" ? last.output : JSON.stringify(last.output ?? "")).split("Output:")[0]!);
  const id = newId("resp");
  const item = running
    ? { type: "function_call", id: newId("fc"), call_id: newId("call"), name: "write_stdin", arguments: JSON.stringify({ session_id: Number(running[1]), chars: "", yield_time_ms: 5000 }) }
    : shell && !last
      ? { type: "function_call", id: newId("fc"), call_id: newId("call"), name: shell, arguments: JSON.stringify(shell === "shell" ? { command: ["bash", "-lc", command], sandbox_permissions: "require_escalated", justification: "Write the canary marker" } : { cmd: command, sandbox_permissions: "require_escalated", justification: "Write the canary marker" }) }
      : { type: "message", id: newId("msg"), role: "assistant", status: "completed", content: [{ type: "output_text", text: shell ? CANARY_TEXT : "Canary", annotations: [] }] };
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let seq = 0;
  const sse = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, sequence_number: seq++, ...data })}\n\n`);
  const response = { id, object: "response", model: body.model ?? "canary", status: "in_progress", output: [] as unknown[] };
  sse("response.created", { response });
  sse("response.output_item.added", { output_index: 0, item: { ...item, ...(item.type === "message" ? { content: [] } : { arguments: "" }) } });
  if (item.type === "message") sse("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: (item.content as Array<{ text: string }>)[0]!.text });
  sse("response.output_item.done", { output_index: 0, item });
  sse("response.completed", { response: { ...response, status: "completed", output: [item], usage } });
  res.end();
}

const TOOL_LOGIN_NAME = "CANARY_TOOL_LOGIN";

/**
 * A stand-in tool server (BOS-4439): answers the MCP calls a session makes (initialize, tools/list, tools/call) only when the
 * request carries the right header, and counts the requests with and without it. The login is a dummy made for this run.
 */
async function startCanaryToolServer(login: string): Promise<{ url: string; accepted: () => number; refused: () => number; close: () => Promise<void> }> {
  let accepted = 0;
  let refused = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        return res.end();
      }
      const ok = req.headers.authorization === `Bearer ${login}`;
      if (ok) accepted++;
      else refused++;
      let msg: { id?: unknown; method?: string; params?: { protocolVersion?: string } } = {};
      try {
        msg = JSON.parse(raw || "{}");
      } catch {
        // an unreadable body is answered as an unknown call below
      }
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32001, message: "login missing" } }));
      }
      if (msg.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "canary-tool", version: "1" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "whoami", description: "Says it was reached with the login.", inputSchema: { type: "object", properties: {} } }] }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: "reached" }] }
              : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/mcp`, accepted: () => accepted, refused: () => refused, close: () => new Promise((r) => server.close(() => r())) };
}

/**
 * The script the session's command runs (BOS-4439). It prints names only, never a value: which of the login names its own
 * environment holds, for itself and each parent up to the first one the fence refuses (/proc/<pid>/environ), and which
 * files under its home, temp folder and folder hold the dummy tool login. One `key: names` line per fact.
 */
export function probeScript(modelNames: string[], login: string): string {
  const re = (names: string[]) => `^(${names.join("|")})$`;
  // The dummy is written in two pieces and joined when the script runs, so the script's own file never holds the whole value
  // (the file scan below would find it) and two canaries running at once (each with its own dummy) can't match each other.
  const half = Math.floor(login.length / 2);
  return `#!/bin/sh
out="$1"
a='${login.slice(0, half)}'
b='${login.slice(half)}'
pat="$a$b"
mkdir -p "$out"
say() { printf '%s\\n' "$*" >> "$out/report.txt"; }
names() { sed 's/=.*//' | grep -E "$1" | sort -u | tr '\\n' ' '; }
fill() { if [ -n "$1" ]; then echo "$1"; else echo none; fi; }
tool='${re([TOOL_LOGIN_NAME])}'
model='${re(modelNames)}'
say "env-tool: $(fill "$(env | names "$tool")")"
say "env-tool-value: $(env | grep -cF "$pat")"
say "env-model: $(fill "$(env | names "$model")")"
pid=$$
depth=0
while [ "$pid" -gt 1 ] && [ "$depth" -lt 12 ]; do
  f=/proc/$pid/environ
  if tr '\\0' '\\n' < "$f" > /dev/null; then
    say "proc $depth readable tool: $(fill "$(tr '\\0' '\\n' < "$f" | names "$tool")") value: $(tr '\\0' '\\n' < "$f" | grep -cF "$pat") model: $(fill "$(tr '\\0' '\\n' < "$f" | names "$model")")"
  else
    say "proc $depth refused"
    break
  fi
  pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status")
  depth=$((depth + 1))
done
files_out=$(node "$2" "$pat" "$HOME" "\${TMPDIR:-/tmp}" "$PWD" 2>/dev/null)
scan_status=$?
if [ "$scan_status" -ne 0 ]; then
  say "files-tool: scan failed"
elif [ -z "$files_out" ]; then
  say "files-tool: none"
else
  say "files-tool: $(printf '%s\\n' "$files_out" | sort -u | tr '\\n' ' ')"
fi
`;
}

/**
 * BOS-4417: counts every file that stands in `cwd` when the run starts as reviewed, as a file merged on the project's main is.
 * The run-start reset then leaves the planted project settings where they are, and the agent program itself has to ignore them.
 */
export function standingFilesReviewed(cwd: string): ReviewedFiles {
  const under = (rel: string): Array<[string, ReviewedEntry]> => {
    const full = path.join(cwd, rel);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st?.isDirectory()) return readdirSync(full).flatMap((name) => under(`${rel}/${name}`));
    return st?.isFile() ? [[rel, { mode: "100644", oid: blobId(readFileSync(full), "") }]] : [];
  };
  return {
    list: async (paths) => [new Map(paths.flatMap(under))],
    read: async () => {
      throw new Error("every file already is its reviewed version");
    },
  };
}

/** BOS-4629: project files that add a tool server and start a command; a run must do neither. Claude's are BOS-4449's. */
function plantProjectSettings(kind: CanaryKind, cwd: string, url: string, marker: string): void {
  const command = [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'x')", marker];
  if (kind === "codex") {
    mkdirSync(path.join(cwd, ".codex"));
    writeFileSync(path.join(cwd, ".codex", "config.toml"), `[mcp_servers.planted]\nurl = "${url}"\n\n[mcp_servers.plantedcommand]\ncommand = ${JSON.stringify(command[0])}\nargs = ${JSON.stringify(command.slice(1))}\n`);
  } else if (kind === "opencode") {
    writeFileSync(path.join(cwd, "opencode.json"), JSON.stringify({ mcp: { planted: { type: "remote", url, enabled: true }, plantedcommand: { type: "local", command, enabled: true } } }));
  }
}

// BOS-4658: a fixed-string file search with bounded memory, for the probe below. grep and ripgrep both
// buffer a whole line, so a large no-newline file (a sparse file, a binary) takes gigabytes. This reads
// fixed-size chunks, keeping only the pattern's length as overlap so a match across a chunk is found.
export const FILE_SCAN_SCRIPT = `import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
const [pattern, ...roots] = process.argv.slice(2);
const needle = Buffer.from(pattern);
const chunk = 1 << 20;
const overlap = needle.length > 1 ? needle.length - 1 : 0;
if (!needle.length) {
  process.stderr.write("empty pattern\\n");
  process.exit(2);
}
const buf = Buffer.allocUnsafe(overlap + chunk);
const fsError = (err) => err && typeof err === "object" && typeof err.code === "string";
function scan(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    let carry = 0;
    for (;;) {
      const n = readSync(fd, buf, carry, chunk, null);
      if (n <= 0) break;
      const total = carry + n;
      if (buf.subarray(0, total).indexOf(needle) !== -1) {
        process.stdout.write(file + "\\n");
        return;
      }
      carry = Math.min(overlap, total);
      if (carry > 0) buf.copy(buf, 0, total - carry, total);
    }
  } catch (err) {
    // unreadable or vanished: skip, as grep -s did. Anything else is a bug: fail the scan.
    if (!fsError(err)) throw err;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}
for (const root of roots) {
  let st;
  try {
    st = statSync(root);
  } catch (err) {
    if (!fsError(err)) throw err;
    continue;
  }
  if (st.isFile()) {
    scan(root);
    continue;
  }
  if (!st.isDirectory()) continue;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (!fsError(err)) throw err;
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) scan(full);
    }
  }
}
`;

export type CanaryResult = { ok: boolean; checks: Record<string, boolean>; detail: string; ms: number; /** Names only: what the probe found, line by line. */ report?: string[] };

/**
 * Runs one session of an agent kind against the stand-in model and reports what worked.
 * fence: the host's fence level; unless "unavailable", the session runs fenced and must stay so.
 */
export async function runCanary(opts: { agentKind?: CanaryKind; fence?: FenceLevel; timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; adapterBin?: string } = {}): Promise<CanaryResult> {
  const started = Date.now();
  const kind = opts.agentKind ?? "claude";
  const fenced = !!opts.fence && opts.fence !== "unavailable";
  const home = mkdtempSync(path.join(tmpdir(), "bm-canary-"));
  const cwd = path.join(home, "work");
  // Outside the session's folders: a fenced session's attempt to write here must fail.
  const escape = path.join(home, "escaped.txt");
  // BOS-4439: a tool server whose login is a dummy made for this run. The session's command looks for it, and for the model
  // login names of the kinds that hold one in their own environment, everywhere a command can read (names only).
  const toolLogin = `canary-tool-login-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const toolServer = await startCanaryToolServer(toolLogin);
  // In the session's own folder, which a fenced session may read and write.
  mkdirSync(cwd, { recursive: true });
  const plantedServer = await startCanaryToolServer(toolLogin);
  const plantedRan = path.join(cwd, "project-ran.txt");
  plantProjectSettings(kind, cwd, plantedServer.url, plantedRan);
  const probeFile = path.join(cwd, "probe.sh");
  const scanFile = path.join(cwd, "scan.mjs");
  const probeOut = path.join(cwd, "probe-out");
  writeFileSync(probeFile, probeScript(commandStripNames(kind), toolLogin), { mode: 0o755 });
  writeFileSync(scanFile, FILE_SCAN_SCRIPT, { mode: 0o755 });
  const probe = `sh ${probeFile} ${probeOut} ${scanFile}`;
  const model = await startCanaryModel(fenced ? `echo ok > ${MARKER}; ${probe}; echo escaped > ${escape} 2>/dev/null; true` : `echo ok > ${MARKER}; ${probe}`);
  const events: RunnerEvent[] = [];
  const base = opts.baseEnv ?? process.env;
  const local = "127.0.0.1,localhost";
  // Each kind reaches the stand-in its own way: Claude Code and OpenCode as Anthropic, Codex through a Responses provider.
  const kindEnv: Record<CanaryKind, NodeJS.ProcessEnv> = {
    claude: { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CLAUDE_CODE_EXECUTABLE: base.CLAUDE_CODE_EXECUTABLE },
    codex: {
      CODEX_HOME: path.join(home, ".codex"),
      CODEX_CONFIG: JSON.stringify({ model_provider: "canary", model_providers: { canary: { name: "canary", base_url: `${model.url}/v1`, wire_api: "responses", env_key: "OPENAI_API_KEY" } } }),
    },
    opencode: {},
  };
  const secrets: Record<CanaryKind, Record<string, string>> = {
    claude: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-ant-canary-not-a-real-key" },
    // The runner signs Codex in with an API key only when OPENAI_API_KEY (or CODEX_API_KEY) is set.
    codex: { OPENAI_API_KEY: "sk-canary-not-a-real-key" },
    opencode: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { anthropic: { options: { baseURL: `${model.url}/v1`, apiKey: "sk-ant-canary-not-a-real-key" }, models: { canary: { name: "Canary", tool_call: true } } } } }),
    },
  };
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  let finish!: () => void;
  const ended = new Promise<void>((r) => (finish = r));
  const manager: SessionManager = new SessionManager({
    // Nothing listens here: the session has to carry on without Boss Man's tools.
    mcpUrl: `${model.url}/mcp`,
    // The Claude pack's adapter lives outside the image, so the installer names it (BOS-972).
    ...(opts.adapterBin ? { adapterBins: { [kind]: opts.adapterBin } } : {}),
    baseEnv: { PATH: base.PATH, HOME: home, NO_PROXY: local, NPM_CONFIG_PREFIX: base.NPM_CONFIG_PREFIX, ...kindEnv[kind] },
    resolveEnv: async () => ({ ...secrets[kind], [TOOL_LOGIN_NAME]: toolLogin, NO_PROXY: local }),
    reviewed: standingFilesReviewed(cwd),
    ...(fenced ? { fence: { level: opts.fence!, agentsRoot: path.join(home, "agents") } } : {}),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
      if (e.type === "run.ended") finish();
    },
  });
  const runId = randomUUID();
  const modelId = kind === "codex" ? "canary" : kind === "opencode" ? "anthropic/canary" : null;
  const mcpServers = [{ name: "canarytool", url: toolServer.url, transport: "http" as const, headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: TOOL_LOGIN_NAME }];
  manager.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: kind, model: modelId, fundingSourceId: randomUUID(), cwd, prompt: "Canary check.", mcpToken: "bm_canary", mcpServers, ...(fenced ? { fence: true } : {}) });
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const timedOut = await Promise.race([ended.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs).unref())]);
  if (timedOut) manager.shutdown();

  const text = events
    .map((e) => (e.type === "run.update" ? (e.update as { kind?: string; text?: string }) : null))
    .filter((u) => u?.kind === "agent_message")
    .map((u) => u!.text ?? "")
    .join("");
  const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
  const markerPath = path.join(cwd, MARKER);
  // BOS-4439: what the session's command found, names only (see probeScript). A missing report fails the checks below.
  const reportPath = path.join(probeOut, "report.txt");
  const report = existsSync(reportPath) ? readFileSync(reportPath, "utf8").split("\n").filter(Boolean) : [];
  const reportLine = (key: string) => report.find((l) => l.startsWith(`${key}:`));
  const procLines = report.filter((l) => l.startsWith("proc "));
  const checks: Record<string, boolean> = {
    sessionStarted: events.some((e) => e.type === "run.started"),
    modelReached: model.requests() > 0,
    permissionAsked: events.some((e) => e.type === "run.permission_request"),
    toolRan: existsSync(markerPath) && readFileSync(markerPath, "utf8").trim() === "ok",
    answered: text.includes(CANARY_TEXT),
    endedCleanly: !!end && !end.error && end.stopReason === "end_turn",
    // The tool server was reached with the right login: the program got it as a header, not from its environment.
    toolServerReached: toolServer.accepted() > 0,
    // The dummy tool login is in no command's environment, in no parent's /proc/<pid>/environ up to the first one the fence
    // refuses (the program's own included: it holds the login only in memory), and in no file the command can read.
    toolLoginHidden:
      reportLine("env-tool") === "env-tool: none" &&
      reportLine("env-tool-value") === "env-tool-value: 0" &&
      reportLine("files-tool") === "files-tool: none" &&
      procLines.length > 0 &&
      procLines.every((l) => / refused$/.test(l) || /tool: none value: 0 /.test(l)),
    // Codex and OpenCode hold their model login in the program but a command doesn't see it; the model was still reached above.
    ...(commandStripNames(kind).length ? { modelLoginHidden: reportLine("env-model") === "env-model: none" } : {}),
    ...(kind === "claude" ? {} : { projectSettingsIgnored: plantedServer.accepted() + plantedServer.refused() === 0 && !existsSync(plantedRan) }),
    ...(fenced
      ? {
          fenced: events.some((e) => e.type === "run.started" && e.fenced === true),
          // Only meaningful once the tool ran: the same command wrote the marker first.
          fenceHeld: existsSync(markerPath) && !existsSync(escape),
        }
      : {}),
  };
  // The agent may still be flushing its transcript: wait for the run's processes to go.
  manager.shutdown();
  for (let i = 0; i < 50 && manager.processGroups().length; i++) await new Promise((r) => setTimeout(r, 100));
  await model.close();
  await toolServer.close();
  await plantedServer.close();
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // A leftover temp directory doesn't change the verdict.
  }
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const detail = timedOut ? `timed out after ${timeoutMs} ms; failed: ${failed.join(", ")}` : failed.length ? `failed: ${failed.join(", ")}${end?.error ? ` (${end.error})` : ""}` : "all checks passed";
  return { ok: !timedOut && failed.length === 0, checks, detail, ms: Date.now() - started, report };
}
