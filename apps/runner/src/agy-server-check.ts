/**
 * BOS-4616: agy (Google's Antigravity CLI) opens a local language server on two 127.0.0.1 ports for as long as a session is
 * open. With no ANTIGRAVITY_SERVER_CSRF_TOKEN in its environment it answers any program on the machine: `ReadFile` hands out
 * the run's sign-in and tool-server logins, and `RunCommand` runs commands inside agy. With the variable set, a call without
 * that token gets 401 (measured on 1.5.23, 23 Dec 2026). Google documents neither, so a later agy may stop honouring it.
 *
 * This module makes the token and proves that a given agy enforces it. "Enforced" needs positive proof: both ports seen, and
 * a 401 from each to every call. A port that is missing, silent or answers anything else is never a pass.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fencedCommand, fenceProfile, type FenceLevel } from "./fence.js";
import { retryRemoveFolder } from "./retry-remove-folder.js";

export const AGY_SERVER_ENV_NAME = "ANTIGRAVITY_SERVER_CSRF_TOKEN";
/** 256 random bits, new for every agy process. It lives in that process's environment only: never in a file, argument, log or event. */
export const newAgyServerToken = () => randomBytes(32).toString("hex");
/** Takes the token out of text agy printed (a crash can dump its environment) before the text goes anywhere. */
export const hideAgyToken = (text: string, env: NodeJS.ProcessEnv) => (env[AGY_SERVER_ENV_NAME] ? text.replaceAll(env[AGY_SERVER_ENV_NAME]!, "[removed]") : text);

/** agy opens one HTTP and one HTTPS port; one may open after the other, so one closed port is not yet a pass. */
const PORTS_EXPECTED = 2;
const CALL_TIMEOUT_MS = 5_000;
const POLL_MS = 50;

export type AgyVerdict = { state: "enforced" } | { state: "open" } | { state: "unknown"; reason: string };
export type AgyCall = { method: "ReadFile"; body: { uri: string }; token?: string } | { method: "RunCommand"; body: { command: string; cwd: string }; token?: string };

export const readFileCall = (file: string, token?: string): AgyCall => ({ method: "ReadFile", body: { uri: `file://${file}` }, token });

/** The TCP ports process `pid` itself listens on: its own sockets matched in the kernel's table, so never another run's agy. */
export function agyPorts(pid: number): number[] {
  const inodes = new Set<string>();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]!);
      } catch {
        // closed between the listing and the read
      }
    }
  } catch {
    return []; // the process has gone (or there is no /proc)
  }
  const ports = new Set<number>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(table, "utf8");
    } catch {
      continue; // no IPv6 on this host
    }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c[3] === "0A" && inodes.has(c[9]!)) ports.add(parseInt(c[1]!.split(":").pop()!, 16));
    }
  }
  return [...ports];
}

type Answer = { status: number; body: string } | { error: string };

function send(scheme: "http" | "https", port: number, call: AgyCall, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve) => {
    // agy's certificate is one it signed itself; the port is this machine's own and was read from agy's sockets.
    const req = (scheme === "http" ? http : https).request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/exa.language_server_pb.LanguageServerService/${call.method}`,
        agent: false,
        rejectUnauthorized: false,
        headers: { "content-type": "application/json", ...(call.token ? { "x-codeium-csrf-token": call.token } : {}) },
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body = (body + String(d)).slice(0, 64_000)));
        res.on("end", () => done({ status: res.statusCode ?? 0, body }));
        res.on("error", (err) => done({ error: err.message }));
      },
    );
    // A hard limit on the whole call: a server that takes the connection and never answers is a "couldn't tell".
    const timer = setTimeout(() => {
      done({ error: "no answer" });
      req.destroy();
    }, timeoutMs);
    const done = (a: Answer) => {
      clearTimeout(timer);
      resolve(a);
    };
    req.on("error", (err: NodeJS.ErrnoException) => done({ error: err.code ?? err.message }));
    req.end(JSON.stringify(call.body));
  });
}

const decisive = (a: Answer) => "status" in a && (a.status === 401 || (a.status >= 200 && a.status < 300));

/** One call to one of agy's ports, over plain HTTP and, when that isn't a clear answer (the port may speak TLS), over HTTPS. */
export async function callAgy(port: number, call: AgyCall, timeoutMs = CALL_TIMEOUT_MS): Promise<Answer> {
  const plain = await send("http", port, call, timeoutMs);
  if (decisive(plain)) return plain;
  const tls = await send("https", port, call, timeoutMs);
  // A plain HTTP server can't speak TLS: then its own answer (a 403, a 404) is the one to report.
  return "status" in tls || !("status" in plain) ? tls : plain;
}

/**
 * Does the agy process `pid` refuse every one of `calls` on both its ports? Waits for the ports up to `timeoutMs`; an answer
 * that lets a call through ends it at once.
 */
export async function checkAgyServer(pid: number, calls: AgyCall[], opts: { timeoutMs: number; running: () => boolean }): Promise<AgyVerdict> {
  const deadline = Date.now() + opts.timeoutMs;
  const closed = new Set<number>();
  let reason = "";
  for (;;) {
    for (const port of agyPorts(pid)) {
      if (closed.has(port)) continue;
      let refused = 0;
      for (const call of calls) {
        const a = await callAgy(port, call, Math.max(1, Math.min(CALL_TIMEOUT_MS, deadline - Date.now())));
        if ("status" in a && a.status >= 200 && a.status < 300) return { state: "open" };
        if (!("status" in a) || a.status !== 401) {
          reason = "status" in a ? `it answered ${a.status} instead of refusing` : `its local port gave no clear answer: ${a.error}`;
          break;
        }
        refused++;
      }
      if (refused === calls.length) closed.add(port);
    }
    // Read again: a port that opened while the others were asked must be asked too.
    const now = agyPorts(pid);
    if (now.length >= PORTS_EXPECTED && now.every((p) => closed.has(p))) return { state: "enforced" };
    if (!opts.running()) return { state: "unknown", reason: "it stopped before its local ports could be checked" };
    if (Date.now() >= deadline) return { state: "unknown", reason: reason || (now.length ? "only one of its two local ports opened" : "it opened no local port") };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

export async function fileHash(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/**
 * Proves the program at `bin` enforces the token before a real sign-in goes near it: a throwaway session in a private folder
 * under `root`, with a made-up sign-in, tool config and key, and no prompt. Fenced like a run where the host can, so an agy
 * that ignores the token is no way out of the fence for the moment it is up.
 */
export async function checkAgyProgram(bin: string, root: string, baseEnv: (home: string) => NodeJS.ProcessEnv, opts: { timeoutMs: number; fence?: FenceLevel }): Promise<AgyVerdict> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(root, "c-"));
  const gemini = path.join(dir, ".gemini");
  const signIn = path.join(gemini, "antigravity-cli", "antigravity-oauth-token");
  const config = path.join(gemini, "config", "mcp_config.json");
  let kill = () => {};
  try {
    for (const f of [signIn, config]) mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(signIn, "{}", { mode: 0o600 });
    writeFileSync(config, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
    // agy's own switch to an API key, so its session opens with no Google account. The address answers nothing; no prompt is sent.
    writeFileSync(path.join(gemini, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...baseEnv(dir), TMPDIR: dir, GEMINI_API_KEY: "not-a-key", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" };
    const args = ["acp", "--gemini-dir", gemini];
    const cmd = opts.fence && opts.fence !== "unavailable" ? fencedCommand(fenceProfile({ cwd: dir, home: dir, tmp: dir, readOnly: [path.dirname(bin)] }), bin, args) : { bin, args };
    const child = spawn(cmd.bin, cmd.args, { env, cwd: dir, stdio: ["pipe", "pipe", "ignore"], detached: true });
    const gone = new Promise<void>((r) => {
      child.on("close", () => r());
      child.on("error", () => r());
    });
    let ended = false;
    void gone.then(() => (ended = true));
    kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    child.stdin.on("error", () => {});
    child.stdout.resume();
    if (!child.pid) return { state: "unknown", reason: "it couldn't be started" };
    // Its ports open during session/new. The replies aren't needed: the ports, or their absence, are the answer.
    const ask = (id: number, method: string, params: unknown) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    ask(1, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    ask(2, "session/new", { cwd: dir, mcpServers: [] });
    const wrong = newAgyServerToken();
    const calls = [undefined, wrong].flatMap((token): AgyCall[] => [readFileCall(signIn, token), readFileCall(config, token), { method: "RunCommand", body: { command: "true", cwd: dir }, token }]);
    const verdict = await checkAgyServer(child.pid, calls, { timeoutMs: opts.timeoutMs, running: () => !ended });
    if (verdict.state === "enforced") {
      // The control: the same call with the right token goes through, so the 401s were about the token and nothing else.
      for (const port of agyPorts(child.pid)) {
        const a = await callAgy(port, readFileCall(signIn, env[AGY_SERVER_ENV_NAME]));
        if (!("status" in a) || a.status !== 200) return { state: "unknown", reason: `it refused Boss Man's own token too (${"status" in a ? a.status : a.error})` };
      }
    }
    kill();
    await gone;
    return verdict;
  } finally {
    kill();
    await retryRemoveFolder(dir);
  }
}

/** What the owner reads. `what` is the thing that was stopped: "This Google run didn't start". */
export function agyStopText(what: string, version: string, verdict: Exclude<AgyVerdict, { state: "enforced" }>): string {
  return verdict.state === "open"
    ? `${what} because Google's agy tool ${version} no longer keeps other programs on this machine away from its sign-in. Google agents stay stopped until Boss Man has a version that does. Other agents are not affected.`
    : `${what} because Boss Man couldn't confirm that Google's agy tool ${version} keeps other programs on this machine away from its sign-in: ${verdict.reason}. It is checked again within 10 minutes. Other agents are not affected.`;
}
