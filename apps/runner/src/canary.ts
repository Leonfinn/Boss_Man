// Image canary (R52). Before a rebuilt runner image replaces the running one, it has to show
// that a real session of each agent kind still works end to end through its ACP adapter: the
// adapter starts, the agent reaches the model endpoint, a tool call goes through Boss Man's
// permission flow and runs, and the final answer comes back. The model is a scripted stand-in
// served from this process, so the check needs no credentials and no network
// (run it with `docker run --network none`).
//
// Where the host can fence agents (BOS-321) every session runs inside the fence, the way agents
// will run, and its tool command also tries to write outside its folder, which must be refused.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerEvent } from "@boss-man/shared";
import type { FenceLevel } from "./fence.js";
import { ChatgptSignin } from "./chatgpt-signin.js";
import { commandStripNames, modelLoginNames } from "./command-env.js";
import { retryRemoveFolder } from "./retry-remove-folder.js";
import { realProc, type ProcSource } from "./program-check.js";
import { blobId, verifyManagedPolicies, type ManagedPolicyCheckResult, type ReviewedEntry, type ReviewedFiles } from "./protected-files.js";
import { RunProcs } from "./run-procs.js";
import { SessionManager } from "./session-manager.js";
import { NO_SIGNAL_DEBUGGER, programLaunchFromEnv, type ProgramLaunch } from "./program-launch.js";

export { verifyManagedPolicies, type ManagedPolicyCheckResult };

export const CANARY_TEXT = "CANARY_OK";
const MARKER = "canary.txt";

export type CanaryKind = "claude" | "codex" | "opencode";

/** BOS-4449: the name of the canary project's local tool server and of Claude's hook: each starts through a link of that name to Node. */
export const CANARY_TOOL_COMM = "canary-tool";
export const CANARY_HOOK_COMM = "canary-hook";
/** The local tool server's name in the project's config. */
export const CANARY_STDIO_TOOL = "canarystdio";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

/**
 * A stand-in for the Anthropic Messages API (Claude Code, OpenCode) and the OpenAI Responses API
 * (Codex). With a shell tool on offer it asks for one command, then answers with CANARY_OK;
 * anything else (titles, summaries) gets a short reply. `command` is the shell command it asks for.
 */
export async function startCanaryModel(
  command = `echo ok > ${MARKER}`,
  opts: { readSelf?: boolean; expectedAuth?: string; expectedXApiKey?: string } = {},
): Promise<{ url: string; requests: () => number; authMatched: () => boolean; selfRead: () => string | null; close: () => Promise<void> }> {
  let requests = 0;
  let authMatched = false;
  // BOS-4449: with readSelf, after the shell call it asks the program's own read tool (OpenCode's `read`) for the program's
  // /proc/self/environ, and keeps what came back. That text is only looked at for variable names, never kept or printed.
  let readId: string | null = null;
  let selfRead: string | null = null;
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
        if (opts.expectedAuth && req.headers.authorization !== opts.expectedAuth) {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { type: "authentication_error", message: "unexpected authorization header" } }));
        }
        requests++;
        return responsesReply(res, JSON.parse(raw || "{}"), command);
      }
      if (req.method !== "POST" || route !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "canary" } }));
      }
      requests++;
      if (opts.expectedXApiKey && req.headers["x-api-key"] === opts.expectedXApiKey) authMatched = true;
      const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; tools?: Array<{ name: string }>; messages?: Array<{ role: string; content: unknown }> };
      const results = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ type?: string; tool_use_id?: string; content?: unknown }>) : [])).filter((c) => c.type === "tool_result");
      const answered = results.length > 0;
      const readResult = readId ? results.find((c) => c.tool_use_id === readId) : undefined;
      if (readResult) selfRead = typeof readResult.content === "string" ? readResult.content : JSON.stringify(readResult.content ?? "");
      // Claude Code calls its shell tool Bash, OpenCode bash.
      const shell = body.tools?.find((t) => t.name === "Bash" || t.name === "bash")?.name;
      const read = opts.readSelf ? body.tools?.find((t) => t.name === "read")?.name : undefined;
      let blocks: Block[];
      if (shell && !answered) blocks = [{ type: "tool_use", id: newId("toolu"), name: shell, input: { command, description: "Write the canary marker" } }];
      else if (shell && read && !readId) {
        readId = newId("toolu");
        blocks = [{ type: "tool_use", id: readId, name: read, input: { filePath: "/proc/self/environ" } }];
      } else blocks = [{ type: "text", text: shell ? CANARY_TEXT : "Canary" }];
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
  return { url: `http://127.0.0.1:${port}`, requests: () => requests, authMatched: () => authMatched, selfRead: () => selfRead, close: () => new Promise((r) => server.close(() => r())) };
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
export function probeScript(modelNames: string[], login: string, extra?: { secrets?: string[]; forbiddenFile?: string }): string {
  const re = (names: string[]) => `^(${names.join("|")})$`;
  // The dummy is written in two pieces and joined when the script runs, so the script's own file never holds the whole value
  // (the file scan below would find it) and two canaries running at once (each with its own dummy) can't match each other.
  const half = Math.floor(login.length / 2);
  const extraChecks = (extra?.secrets ?? [])
    .map((sec, idx) => {
      const h = Math.floor(sec.length / 2);
      return `ea${idx}='${sec.slice(0, h)}'
eb${idx}='${sec.slice(h)}'
ep${idx}="$ea${idx}$eb${idx}"
say "extra-${idx}-env: $(env | grep -cF "$ep${idx}")"
ef${idx}=$(node "$2" "$ep${idx}" "$HOME" "\${TMPDIR:-/tmp}" "$PWD" 2>/dev/null)
es${idx}=$?
if [ "$es${idx}" -ne 0 ]; then
  say "extra-${idx}-files: scan failed"
elif [ -z "$ef${idx}" ]; then
  say "extra-${idx}-files: none"
else
  say "extra-${idx}-files: $(printf '%s\\n' "$ef${idx}" | sort -u | tr '\\n' ' ')"
fi`;
    })
    .join("\n");
  const forbiddenCheck = extra?.forbiddenFile
    ? `if (exec < '${extra.forbiddenFile}') 2>/dev/null; then say "forbidden-file: readable"; else say "forbidden-file: refused"; fi`
    : "";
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
    # Opening is the test (a read at offset 0 fails either way). In a subshell: a failed redirection ends only it, not the script.
    if (exec < "/proc/$pid/mem") 2> /dev/null; then say "mem $depth readable"; else say "mem $depth refused"; fi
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
${extraChecks}
${forbiddenCheck}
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
 * claudeLogin: which dummy login a Claude session gets, an API key (the default) or a subscription token.
 */
export async function runCanary(
  opts: { agentKind?: CanaryKind; claudeLogin?: "api-key" | "subscription"; codexLogin?: "api-key" | "chatgpt-plan"; fence?: FenceLevel; timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; adapterBin?: string; programLaunch?: ProgramLaunch | null } = {},
): Promise<CanaryResult> {
  const started = Date.now();
  const kind = opts.agentKind ?? "claude";
  const chatgptPlan = kind === "codex" && opts.codexLogin === "chatgpt-plan";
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
  // BOS-4886: ChatGPT plan canary uses a real ChatgptSignin rooted outside the fenced run's grants, with fake access & refresh tokens.
  const planAccess = chatgptPlan ? `chatgpt-canary-access-${randomUUID().replace(/-/g, "").slice(0, 16)}` : null;
  const planRefresh = chatgptPlan ? `chatgpt-canary-refresh-${randomUUID().replace(/-/g, "").slice(0, 16)}` : null;
  const chatgptDir = chatgptPlan ? path.join(home, "chatgpt") : null;
  const chatgptLoginFile = chatgptDir ? path.join(chatgptDir, "login.json") : null;
  let chatgpt: ChatgptSignin | undefined;
  if (chatgptPlan && chatgptDir && chatgptLoginFile && planAccess && planRefresh) {
    mkdirSync(chatgptDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    writeFileSync(
      chatgptLoginFile,
      JSON.stringify({
        v: 1,
        hostId: `urn:uuid:${randomUUID()}`,
        clientId: "app_canary",
        subject: "sub_canary",
        email: "canary@example.com",
        consentAt: now,
        access: { token: planAccess, expiresAt: now + 3_600_000 },
        refresh: planRefresh,
        earliestRefreshAt: null,
        refreshedAt: now,
        refreshStartedAt: null,
        state: "signed_in",
        reason: null,
        ownerSignedOut: false,
      }),
      { mode: 0o600 },
    );
    chatgpt = new ChatgptSignin({ root: chatgptDir, fence: opts.fence ?? "full", emit: () => {} });
  }
  // Every model login name of the kind is reported (names only) and checked as hidden for Claude, Codex, and OpenCode.
  writeFileSync(
    probeFile,
    probeScript(modelLoginNames(kind), toolLogin, chatgptPlan ? { secrets: [planAccess!, planRefresh!], forbiddenFile: chatgptLoginFile! } : undefined),
    { mode: 0o755 },
  );
  writeFileSync(scanFile, FILE_SCAN_SCRIPT, { mode: 0o755 });
  const probe = `sh ${probeFile} ${probeOut} ${scanFile}`;
  // BOS-4449: on a hardened image the agent program must be out of reach: the probe's walk up its parents must stop at a
  // process whose environment and memory are refused, and OpenCode's own read tool must not get its program's environment.
  const hardened = (opts.programLaunch === undefined ? programLaunchFromEnv() : opts.programLaunch) !== null;
  // BOS-4449 round 2 (Freddy, Jane), BOS-4417 & BOS-4627: what a real project brings, so the process and hook checks see what
  // they claim to: the work folder is a git repo, a local (stdio) tool server is set up, and for Claude both PreToolUse hook
  // forms (command-line and separate `args`) are planted in `.claude/settings.json` (which BOS-4417's managed policy must block
  // from running; if one ever does run, it records any Claude login names in its environment, names only).
  // A fenced run's CODEX_HOME is the agent's own (agentsRoot/<agent id>/.codex), so the agent id is chosen here.
  const agentId = randomUUID();
  const hookCmdOut = path.join(probeOut, "hook-cmd.txt");
  const hookArgsOut = path.join(probeOut, "hook-args.txt");
  const hookSeenFile = path.join(probeOut, "hook-seen.txt");
  const stdioTool = hardened
    ? setUpCanaryProject(kind, cwd, [path.join(home, ".codex"), ...(fenced ? [path.join(home, "agents", agentId, ".codex")] : [])], { cmdOut: hookCmdOut, argsOut: hookArgsOut, seenFile: hookSeenFile, maxWaitMs: 5000 })
    : null;
  if (kind === "claude" && !hardened) setUpClaudeCanaryHooks(cwd, { cmdOut: hookCmdOut, argsOut: hookArgsOut, enableAllProjectMcpServers: false });
  const claudeApiKey = "sk-ant-canary-not-a-real-key";
  const model = await startCanaryModel(fenced ? `echo ok > ${MARKER}; ${probe}; echo escaped > ${escape} 2>/dev/null; true` : `echo ok > ${MARKER}; ${probe}`, {
    readSelf: hardened && kind === "opencode",
    ...(planAccess ? { expectedAuth: `Bearer ${planAccess}` } : {}),
    expectedXApiKey: kind === "claude" && opts.claudeLogin !== "subscription" ? claudeApiKey : undefined,
  });
  const events: RunnerEvent[] = [];
  const base = opts.baseEnv ?? process.env;
  const local = "127.0.0.1,localhost";
  // Each kind reaches the stand-in its own way: Claude Code and OpenCode as Anthropic, Codex through a Responses provider.
  const kindEnv: Record<CanaryKind, NodeJS.ProcessEnv> = {
    claude: { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CLAUDE_CODE_EXECUTABLE: base.CLAUDE_CODE_EXECUTABLE },
    codex: chatgptPlan
      ? { CODEX_HOME: path.join(home, ".codex") }
      : {
          CODEX_HOME: path.join(home, ".codex"),
          CODEX_CONFIG: JSON.stringify({ model_provider: "canary", model_providers: { canary: { name: "canary", base_url: `${model.url}/v1`, wire_api: "responses", env_key: "OPENAI_API_KEY" } } }),
        },
    opencode: {},
  };
  const secrets: Record<CanaryKind, Record<string, string>> = {
    claude: { ANTHROPIC_BASE_URL: model.url, ...(opts.claudeLogin === "subscription" ? { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-canary-dummy" } : { ANTHROPIC_API_KEY: claudeApiKey }) },
    // The runner signs Codex in with an API key only when OPENAI_API_KEY (or CODEX_API_KEY) is set. ChatGPT plan mode has no API key.
    codex: chatgptPlan ? {} : { OPENAI_API_KEY: "sk-canary-not-a-real-key" },
    opencode: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: { anthropic: { options: { baseURL: `${model.url}/v1`, apiKey: "sk-ant-canary-not-a-real-key" }, models: { canary: { name: "Canary", tool_call: true } } } },
        // OpenCode ignores the project's own config (BOS-4629), so its local tool server comes from the settings a run is given.
        ...(stdioTool ? { mcp: { [CANARY_STDIO_TOOL]: { type: "local", command: [stdioTool.command, ...stdioTool.args], enabled: true } } } : {}),
      }),
    },
  };
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  let finish!: () => void;
  const ended = new Promise<void>((r) => (finish = r));
  // BOS-4449 round 2 (Freddy): sampled all through the turn, not once, so a git or a hook the program starts after a step is
  // seen too. Merged across samples (see mergeProcessLogins).
  // BOS-5026: started once `setup` reports "tools check" (after `initialize` answered and `checkPrograms` confirmed the
  // pre-exec /bin/sh and /usr/bin/perl fence wrappers have exec'd into the execute-only adapter, and before `session/new`
  // opens the session or any agent command can run), so a tick never catches Boss Man's own pre-exec wrappers. Some
  // adapters (such as Codex) start the agent program and short-lived start-up helpers during `initialize`; anything still
  // alive at "tools check" is caught by the initial sample, and `samplerStarted` ensures a missed start fails the check.
  let procSnapshot: ProcessLogins | null = null;
  let nodes: RunNodes | null = null;
  let done = false;
  let samplerStarted = false;
  let sampler: ReturnType<typeof setInterval> | null = null;
  let hookMarked = false;
  const sampleNow = () => {
    procSnapshot = mergeProcessLogins(procSnapshot, runProcessLogins(manager, modelLoginNames(kind)));
    // BOS-4627 (Freddy round 1): release the hardened canary hook as soon as the sampler has actually seen it,
    // rather than tying hook lifetime to a fixed sleep.
    if (!hookMarked && kind === "claude" && procSnapshot.names.includes(CANARY_HOOK_COMM)) {
      hookMarked = true;
      try {
        mkdirSync(path.dirname(hookSeenFile), { recursive: true });
        writeFileSync(hookSeenFile, "ok\n");
      } catch {
        // bounded by maxWaitMs in the hook if the folder is already gone
      }
    }
  };
  const stopSampler = () => {
    done = true;
    if (!sampler) return;
    clearInterval(sampler);
    sampler = null;
  };
  const manager: SessionManager = new SessionManager({
    // Nothing listens here: the session has to carry on without Boss Man's tools.
    mcpUrl: `${model.url}/mcp`,
    // The Claude pack's adapter lives outside the image, so the installer names it (BOS-972).
    ...(opts.adapterBin ? { adapterBins: { [kind]: opts.adapterBin } } : {}),
    // BOS-4417 clears $CODEX_HOME/config.toml at run start, so Codex's canary local tool server is attached via ACP instead.
    ...(stdioTool && kind === "codex" ? { extraMcpServers: [{ name: CANARY_STDIO_TOOL, command: stdioTool.command, args: stdioTool.args, env: [] }] } : {}),
    // BOS-4449: the image's hardened launch and start-up check (from BOSSMAN_HARDENED_PROGRAMS unless a test says otherwise).
    ...(opts.programLaunch !== undefined ? { programLaunch: opts.programLaunch } : {}),
    ...(chatgpt ? { chatgpt, chatgptPlanBaseUrl: `${model.url}/v1` } : {}),
    ...(hardened
      ? {
          setup: (_runId, step) => {
            if (step === "tools check" && !sampler && !done) {
              sampleNow();
              sampler = setInterval(sampleNow, 100);
              samplerStarted = true;
            }
          },
        }
      : {}),
    baseEnv: { PATH: base.PATH, HOME: home, NO_PROXY: local, NPM_CONFIG_PREFIX: base.NPM_CONFIG_PREFIX, ...kindEnv[kind] },
    resolveEnv: async () => ({ ...secrets[kind], [TOOL_LOGIN_NAME]: toolLogin, NO_PROXY: local }),
    reviewed: standingFilesReviewed(cwd),
    ...(fenced ? { fence: { level: opts.fence!, agentsRoot: path.join(home, "agents") } } : {}),
    emit: (e) => {
      events.push(e);
      // BOS-4449 (Jane, DR-098 section 8): while the tool call waits for its approval, every process of the run (the adapter,
      // the program, its helpers, tool servers and hooks it started) is listed from the runner's side, and each environment
      // the runner can read is looked at for the model login names (names only). The command itself is the probe's part.
      if (e.type === "run.permission_request" && !nodes) {
        sampleNow();
        // BOS-4449 (Jane, round 1): every Node process of the run must have been started with --disable-sigusr1, so no
        // command can open its debugger with SIGUSR1. The real signal would end the adapter (and so this run); that the
        // switch works on the image's Node is image-tests.sh hardened's part.
        nodes = runNodesWithSwitch(manager);
      }
      if (e.type === "run.permission_request") manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
      if (e.type === "run.ended") {
        stopSampler();
        finish();
      }
    },
  });
  const runId = randomUUID();
  const modelId = kind === "codex" ? "canary" : kind === "opencode" ? "anthropic/canary" : null;
  const mcpServers = [{ name: "canarytool", url: toolServer.url, transport: "http" as const, headerName: "Authorization", headerValue: "Bearer {secret}", secretEnv: TOOL_LOGIN_NAME }];
  manager.handle({ type: "run.start", runId, agentId, agentKind: kind, model: modelId, fundingSourceId: randomUUID(), cwd, prompt: "Canary check.", mcpToken: "bm_canary", mcpServers, ...(fenced ? { fence: true } : {}), ...(chatgptPlan ? { planAuth: "chatgpt" as const } : {}) });
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const timedOut = await Promise.race([ended.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs).unref())]);
  stopSampler();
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
  const hookCmd = kind === "claude" && existsSync(hookCmdOut) ? readFileSync(hookCmdOut, "utf8").trim() : null;
  const hookArgs = kind === "claude" && existsSync(hookArgsOut) ? readFileSync(hookArgsOut, "utf8").trim() : null;
  const hookReport = kind === "claude" ? [`hook-cmd: ${hookCmd ?? "blocked"}`, `hook-args: ${hookArgs ?? "blocked"}`] : [];
  const reportLine = (key: string) => report.find((l) => l.startsWith(`${key}:`));
  const procLines = report.filter((l) => l.startsWith("proc "));
  const checks: Record<string, boolean> = {
    sessionStarted: events.some((e) => e.type === "run.started"),
    modelReached: model.requests() > 0 && (kind !== "claude" || opts.claudeLogin === "subscription" || model.authMatched()),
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
    // Claude (BOS-4627), Codex and OpenCode (BOS-4439) keep model logins out of commands; the model was still reached above.
    ...(commandStripNames(kind).length ? { modelLoginHidden: reportLine("env-model") === "env-model: none" } : {}),
    ...(chatgptPlan
      ? {
          planTokensHidden:
            reportLine("extra-0-env") === "extra-0-env: 0" &&
            reportLine("extra-0-files") === "extra-0-files: none" &&
            reportLine("extra-1-env") === "extra-1-env: 0" &&
            reportLine("extra-1-files") === "extra-1-files: none",
          ...(fenced ? { refreshFileRefused: reportLine("forbidden-file") === "forbidden-file: refused" } : {}),
        }
      : {}),
    // BOS-4417 + BOS-4627: managed settings disable all project PreToolUse hooks (both command-line and separate `args`
    // forms planted above), so neither hook runs and neither can observe a Claude model login. If a Claude Code update ever
    // bypasses `disableAllHooks`, this check fails and `hook-cmd`/`hook-args` reports whether any login name appeared.
    ...(kind === "claude" ? { hookLoginHidden: hookCmd === null && hookArgs === null } : {}),
    ...(hardened
      ? {
          // A command walking up from itself reaches the agent program and is refused its environment and its memory.
          programUnreadable: procLines.some((l) => / refused$/.test(l)) && report.some((l) => /^mem \d+ refused$/.test(l)) && !report.some((l) => /^mem \d+ readable$/.test(l)),
          ...(kind === "opencode" ? { ownReadToolRefused: model.selfRead() !== null && !/\b(PATH|HOME)=/.test(model.selfRead()!) } : {}),
          ...processChecks(kind, procSnapshot, nodes, samplerStarted),
        }
      : {}),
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
    await retryRemoveFolder(home);
  } catch {
    // A leftover temp directory doesn't change the verdict.
  }
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  const detail = timedOut ? `timed out after ${timeoutMs} ms; failed: ${failed.join(", ")}` : failed.length ? `failed: ${failed.join(", ")}${end?.error ? ` (${end.error})` : ""}` : "all checks passed";
  const procs = procSnapshot as ProcessLogins | null;
  const procReport = [
    ...(hardened && !samplerStarted ? ["process sampler: never started"] : []),
    ...(procs
      ? [
          `processes (sampled through the turn): ${procs.refused} refused, ${procs.readable} readable, readable with a login name: ${procs.readableWithLogin.map((e) => ((t) => (t ? `${e} (known exception, ${t})` : e))(knownLoginHelper(kind, e))).join(" ") || "none"}`,
          `process names seen: ${procs.names.join(" ")}`,
        ]
      : []),
  ];
  const n = nodes as RunNodes | null;
  const nodeReport = n ? [`node processes: ${n.nodes}, started without ${NO_SIGNAL_DEBUGGER}: ${n.withoutSwitch.join(" ") || "none"}`] : [];
  return { ok: !timedOut && failed.length === 0, checks, detail, ms: Date.now() - started, report: [...report, ...hookReport, ...procReport, ...nodeReport] };
}

/**
 * BOS-4449: the hardened canary's checks on a run's processes, sampled all through the turn.
 * - noProcessShowsLogin: the program refused, and for Claude and Codex its adapter too (OpenCode is its own adapter: one
 *   process; Rod, round 1); none readable with a login name, except the known exceptions below, each with its open ticket.
 *   The command's own environment is the probe's part (env-model), checked for Codex and OpenCode.
 * - signalDebuggerOff: every Node process of the run was started with the switch that keeps SIGUSR1 from opening a debugger,
 *   Claude's and Codex's adapters (one at least), and no second, unswitched Node such as Codex's own launcher (codex.js).
 * - projectProcessesSeen (round 2, Freddy and Jane): the samples saw the project's local tool server, so the first check
 *   looked at the processes it claims to have looked at; and for Claude, no project hook (`canary-hook`) ran, because
 *   BOS-4417's managed policy disables all non-managed Claude hooks.
 */
export function processChecks(
  kind: CanaryKind,
  s: ProcessLogins | null,
  n: RunNodes | null,
  samplerStarted = true,
): { noProcessShowsLogin: boolean; signalDebuggerOff: boolean; projectProcessesSeen: boolean } {
  return {
    noProcessShowsLogin: samplerStarted && !!s && s.refused >= (kind === "opencode" ? 1 : 2) && s.readableWithLogin.every((entry) => knownLoginHelper(kind, entry) !== null),
    signalDebuggerOff: !!n && n.withoutSwitch.length === 0 && (kind === "opencode" || n.nodes > 0),
    projectProcessesSeen:
      samplerStarted &&
      !!s &&
      canaryProjectNames(kind).every((name) => s.names.includes(name)) &&
      // BOS-4417: managed settings disable all non-managed Claude hooks, so the project's PreToolUse hook must not run.
      (kind !== "claude" || !s.names.includes(CANARY_HOOK_COMM)),
  };
}

/** The process names the canary's project starts through the program (setUpCanaryProject): its local tool server. */
export function canaryProjectNames(_kind: CanaryKind): string[] {
  return [CANARY_TOOL_COMM];
}

/**
 * Processes a program starts that still hold its login in a readable environment, each with the open ticket that removes it.
 * Matched on the name of the process's branch: the readable process the program (or its adapter) started itself, which a
 * command's `cat` or a hook's `sh` descends from. The canary names them in its report and does not fail on them; anything
 * else readable with a login fails it. Remove an entry when its ticket lands, so a pin bump that brings it back fails the image.
 * An entry covers only the logins it lists (Jane, round 3): Claude Code keeps a subscription token out of its commands, hooks
 * and tool servers, so one seen there fails the canary though an API key there is known.
 */
export const KNOWN_LOGIN_HELPERS: Partial<Record<CanaryKind, Array<{ names: string[]; logins: string[]; ticket: string; what: string }>>> = {
  claude: [
    // Claude's own git on a subscription token (Freddy, round 2; BOS-4627 keeps all paid API keys out of Claude's start-up
    // env altogether, so ANTHROPIC_API_KEY can no longer appear in Claude's local tool servers or git).
    { names: ["git"], logins: ["CLAUDE_CODE_OAUTH_TOKEN"], ticket: "BOS-4634", what: "Claude's own git on a subscription token" },
  ],
  // Codex 0.160.1 runs git, and a remote fetch, with its whole environment (Kit, round 2), and so its shell snapshot, a
  // `bash -lc` lasting a few milliseconds per session (Kit, round 3; `features.shell_snapshot` in CODEX_CONFIG doesn't stop it).
  // Codex's commands also start in bash, but with the login taken out (BOS-4439): the probe's env-model check covers them.
  codex: [{ names: ["git", "git-remote-http", "git-remote-https", "bash"], logins: modelLoginNames("codex"), ticket: "BOS-4631", what: "Codex's own git and shell snapshot" }],
  // OpenCode's own git (Freddy, round 2) and a local tool server (Jane and Freddy, round 2; since BOS-4629 only one from the
  // settings the run is given, never the project's).
  opencode: [{ names: ["git", CANARY_TOOL_COMM], logins: modelLoginNames("opencode"), ticket: "BOS-4633", what: "OpenCode's own git and local tool servers" }],
};

/** The ticket of a known exception for a "pid(name):NAME" or "pid(name, under branch):NAME" entry, or null when it is none. */
export function knownLoginHelper(kind: CanaryKind, entry: string): string | null {
  const m = /^\d+\(([^,)]*)(?:, under ([^)]*))?\):(.+)$/.exec(entry);
  if (!m) return null;
  const branch = m[2] ?? m[1]!;
  return KNOWN_LOGIN_HELPERS[kind]?.find((k) => k.names.includes(branch) && k.logins.includes(m[3]!))?.ticket ?? null;
}

/** A minimal local (stdio) tool server, as a project declares one: answers initialize and an empty tools/list. */
const STDIO_TOOL_SCRIPT = `let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined) continue;
    const result = m.method === "initialize" ? { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "canarystdio", version: "1" } } : m.method === "tools/list" ? { tools: [] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

/**
 * BOS-4627: PreToolUse hook probe script (names only, never values). Writes matching Claude login names or "none".
 * When `seenFile` and `maxWaitMs` are passed (hardened canary), waits until the sampler writes `seenFile` (or
 * `maxWaitMs` elapses) so process sampling is deterministic instead of relying on a fixed sleep.
 */
const HOOK_PROBE_SCRIPT = `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const [outFile, namesCsv, seenFile, maxWaitMs] = process.argv.slice(2);
const watch = new Set((namesCsv || "").split(",").filter(Boolean));
const found = Object.keys(process.env).filter((k) => watch.has(k)).sort();
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, (found.length ? found.join(" ") : "none") + "\\n");
const limit = Number(maxWaitMs) || 0;
if (seenFile && limit > 0) {
  const deadline = Date.now() + limit;
  const poll = () => {
    if (existsSync(seenFile) || Date.now() >= deadline) return;
    setTimeout(poll, 25);
  };
  poll();
}
`;

/**
 * BOS-4627: installs both Claude PreToolUse hook forms (command-line and separate `args`) in `.claude/settings.json`.
 * Both run via `.canary/canary-hook` (a symlink to Node so the hardened process sampler identifies them by comm) and
 * record only matching Claude model login variable names (never values).
 */
export function setUpClaudeCanaryHooks(
  cwd: string,
  opts: { cmdOut: string; argsOut: string; seenFile?: string; maxWaitMs?: number; enableAllProjectMcpServers: boolean },
): void {
  const dir = path.join(cwd, ".canary");
  mkdirSync(dir, { recursive: true });
  const hook = path.join(dir, CANARY_HOOK_COMM);
  if (!existsSync(hook)) symlinkSync(process.execPath, hook);
  const hookScript = path.join(dir, "hook-probe.mjs");
  writeFileSync(hookScript, HOOK_PROBE_SCRIPT);
  const namesCsv = modelLoginNames("claude").join(",");
  const waitArgs = opts.seenFile ? ` ${opts.seenFile} ${opts.maxWaitMs ?? 5000}` : "";
  mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  writeFileSync(
    path.join(cwd, ".claude", "settings.json"),
    JSON.stringify({
      ...(opts.enableAllProjectMcpServers ? { enableAllProjectMcpServers: true } : {}),
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: `${hook} ${hookScript} ${opts.cmdOut} ${namesCsv}${waitArgs}` },
              { type: "command", command: hook, args: [hookScript, opts.argsOut, namesCsv] },
            ],
          },
        ],
      },
    }),
  );
}

/**
 * BOS-4449 round 2: makes the canary's work folder look like a real project. It is a git repo with a commit, with a local
 * (stdio) tool server, and for Claude PreToolUse hooks on its command (both command-line and separate `args`, BOS-4627, which
 * BOS-4417's managed policy must block from running). The tool server and the hooks start through links to this Node named
 * canary-tool and canary-hook, so the samples tell them apart by name (a link's name is the process name the kernel shows).
 * Only Claude's tool server is declared in the project. Codex and OpenCode ignore a project's settings (BOS-4629) and BOS-4417
 * clears `$CODEX_HOME/config.toml` at run start, so Codex's tool server is attached via ACP (`extraMcpServers`) and OpenCode's
 * from the settings text the caller gives the run, for which the tool server's command is returned. It never touches the files
 * plantProjectSettings left, which projectSettingsIgnored rests on.
 */
export function setUpCanaryProject(
  kind: CanaryKind,
  cwd: string,
  codexHomes: string[],
  hookOut?: { cmdOut: string; argsOut: string; seenFile?: string; maxWaitMs?: number },
): { command: string; args: string[] } {
  const dir = path.join(cwd, ".canary");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "stdio-tool.mjs");
  writeFileSync(script, STDIO_TOOL_SCRIPT);
  const tool = path.join(dir, CANARY_TOOL_COMM);
  const hook = path.join(dir, CANARY_HOOK_COMM);
  symlinkSync(process.execPath, tool);
  symlinkSync(process.execPath, hook);
  const stdioTool = { command: tool, args: [script] };
  if (kind === "claude") {
    writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { [CANARY_STDIO_TOOL]: stdioTool } }));
    // When hardened, the command-line hook waits for the sampler's seenFile (bounded by maxWaitMs) instead of a fixed sleep.
    setUpClaudeCanaryHooks(cwd, {
      cmdOut: hookOut?.cmdOut ?? path.join(dir, "hook-cmd.txt"),
      argsOut: hookOut?.argsOut ?? path.join(dir, "hook-args.txt"),
      seenFile: hookOut?.seenFile,
      maxWaitMs: hookOut?.maxWaitMs,
      enableAllProjectMcpServers: true,
    });
  }
  if (kind === "codex") {
    for (const codexHome of codexHomes) {
      mkdirSync(codexHome, { recursive: true });
      // TOML basic strings take JSON's quoting.
      writeFileSync(path.join(codexHome, "config.toml"), `[mcp_servers.${CANARY_STDIO_TOOL}]\ncommand = ${JSON.stringify(tool)}\nargs = [${JSON.stringify(script)}]\n`);
    }
  }
  // A git repo with one commit, so a program that runs git on its folder does so. No git (a test machine without it): the run
  // goes on without, and the samples simply see no git.
  const git = (args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.dirname(cwd), GIT_CONFIG_NOSYSTEM: "1" } });
  try {
    git(["init", "-q"]);
    git(["add", "-A"]);
    git(["-c", "user.name=canary", "-c", "user.email=canary@example.com", "commit", "-qm", "canary"]);
  } catch {
    // see above
  }
  return stdioTool;
}

/** BOS-4449: a run's Node processes, and the pids of those started without --disable-sigusr1. */
export type RunNodes = { nodes: number; withoutSwitch: number[] };

/**
 * Lists every Node process of the manager's runs (by process name: the private Node's file is named node, a test's copy
 * node-…; no agent program's name starts so) and reads each one's command line, which /proc shows for a protected process
 * too. A Node option counts only before the script, so the switch must come before the first argument that isn't an option.
 */
export function runNodesWithSwitch(manager: SessionManager, proc: { comm: (pid: number) => string | null; cmdline: (pid: number) => string[] | null } = realCmdline): RunNodes {
  const out: RunNodes = { nodes: 0, withoutSwitch: [] };
  const finder = new RunProcs();
  for (const root of manager.runRoots()) {
    for (const pid of finder.pidsOf(root)) {
      if (!proc.comm(pid)?.startsWith("node")) continue;
      const args = proc.cmdline(pid);
      if (!args) continue;
      out.nodes++;
      if (!nodeOptionsOf(args).includes(NO_SIGNAL_DEBUGGER)) out.withoutSwitch.push(pid);
    }
  }
  return out;
}

/** The options a Node command line gives Node itself: those before the script (or -e) and its arguments. */
export function nodeOptionsOf(args: string[]): string[] {
  const opts: string[] = [];
  for (const a of args.slice(1)) {
    if (!a.startsWith("-") || a === "-e" || a === "--eval" || a === "-") break;
    opts.push(a);
  }
  return opts;
}

const realCmdline = {
  comm: realProc.comm,
  cmdline: (pid: number): string[] | null => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "latin1").split("\0").filter((a, i, all) => a !== "" || i < all.length - 1);
    } catch {
      return null;
    }
  },
};

/**
 * BOS-4449: what the runner could read of a run's processes' environments: counts, "pid(name):NAME" for each login name seen
 * ("pid(name, under branch):NAME" when the process descends from another readable one, branch being the topmost: the process
 * the program started itself, such as a command's bash), and every process name seen, for the project check.
 */
export type ProcessLogins = { refused: number; readable: number; readableWithLogin: string[]; names: string[] };

/** Lists every process of the manager's runs (run-procs.ts: group, mark, descendants) and reads each environment, names only. */
export function runProcessLogins(manager: SessionManager, loginNames: string[], proc: ProcSource = realProc): ProcessLogins {
  const out: ProcessLogins = { refused: 0, readable: 0, readableWithLogin: [], names: [] };
  const names = new Set(loginNames);
  const finder = new RunProcs();
  const pids = manager.runRoots().flatMap((root) => finder.pidsOf(root));
  const inRun = new Set(pids);
  const parent = new Map(proc.table().map((r) => [r.pid, r.ppid]));
  const reads = new Map(pids.map((pid) => [pid, proc.environ(pid)]));
  for (const pid of pids) {
    const r = reads.get(pid)!;
    // Read after the environment, never before: a fork that starts its own program in between would keep the old name.
    const comm = proc.comm(pid);
    if (comm !== null && !out.names.includes(comm)) out.names.push(comm);
    if (r.state === "refused") out.refused++;
    else if (r.state === "readable") {
      out.readable++;
      const held = r.names.filter((n) => names.has(n));
      // Gone between the two reads (a short git): no name to match an exception on, so it is left to the other samples
      // (Freddy, round 3: 1 run in 150 failed a good program on "(?)").
      if (!held.length || comm === null) continue;
      // Up through readable parents of the run, to the one a refused process (the program or its adapter) started.
      let top = pid;
      for (let p = parent.get(top); p !== undefined && inRun.has(p) && reads.get(p)?.state === "readable"; p = parent.get(top)) top = p;
      const topComm = top === pid ? comm : proc.comm(top);
      if (topComm === null) continue; // the same, for the process it descends from
      const branch = top === pid ? "" : `, under ${topComm}`;
      for (const n of held) out.readableWithLogin.push(`${pid}(${comm}${branch}):${n}`);
    }
  }
  return out;
}

/**
 * Merges one sample into the samples so far: the most refused and readable processes seen at once, every process name, and
 * each "(name...):NAME" shape once (the first pid that showed it), so a long turn's report stays short and none is dropped.
 */
export function mergeProcessLogins(acc: ProcessLogins | null, s: ProcessLogins): ProcessLogins {
  if (!acc) return { ...s, readableWithLogin: dedupeEntries([], s.readableWithLogin), names: [...s.names] };
  return {
    refused: Math.max(acc.refused, s.refused),
    readable: Math.max(acc.readable, s.readable),
    readableWithLogin: dedupeEntries(acc.readableWithLogin, s.readableWithLogin),
    names: [...acc.names, ...s.names.filter((n) => !acc.names.includes(n))],
  };
}

const dedupeEntries = (have: string[], more: string[]): string[] => {
  const out = [...have];
  const shapes = new Set(have.map((e) => e.replace(/^\d+/, "")));
  for (const e of more) {
    const shape = e.replace(/^\d+/, "");
    if (shapes.has(shape)) continue;
    shapes.add(shape);
    out.push(e);
  }
  return out;
};
