#!/usr/bin/env node
// BOS-3386: probes for Google's Antigravity CLI (agy) inside a throwaway runner container.
// No dependencies; run with the container's own node. Usage: node probe.mjs <command> [options]
//
//   check          one headless task; reports whether the stored sign-in still works (restart, rebuild, 7-day check)
//   store          lists the files the sign-in created (path, mode, size only: NEVER their content)
//   home           whether the sign-in follows $HOME (each Boss Man agent has its own HOME)
//   usage          the real output of `agy usage` and `agy -p "/usage"`
//   acp            drives `agy acp` and reports whether permission requests reach the caller
//   mcp            attaches a local tool server over Streamable HTTP with a header and reports what it saw
//   long [mins]    one headless run of about N minutes (default 35); run it detached
//   quota [max]    repeated headless prompts until one fails; prints the failing run verbatim
//
// Nothing here reads, prints or copies a token. agy keeps its own sign-in; this only looks at file names.
// AGY=/path/to/agy overrides the binary (default /home/node/agy-bin/agy).
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const AGY = process.env.AGY || "/home/node/agy-bin/agy";
const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
const now = () => new Date().toISOString();
const say = (...a) => console.log(...a);
const secs = (t0) => Math.round((Date.now() - t0) / 100) / 10;

function run(args, { input = "", timeoutMs = 120_000, cwd, extraEnv } = {}) {
  const t0 = Date.now();
  const r = spawnSync(AGY, args, { input, encoding: "utf8", timeout: timeoutMs, cwd, env: { ...env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, signal: r.signal, out: (r.stdout || "") + (r.stderr || ""), seconds: secs(t0) };
}

// Same result shape as run(), but the event loop stays free (needed while a local tool server must answer).
function runAsync(args, { input = "", timeoutMs = 120_000, cwd, extraEnv } = {}) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(AGY, args, { cwd, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal: timedOut ? "timeout" : signal, out, seconds: secs(t0) }); });
    child.stdin.end(input);
  });
}

// A sign-in prompt prints Google's link; hide it so a result pasted into a ticket carries no link.
const hideLink = (s) => s.replace(/https:\/\/accounts\.google\.com\S+/g, "<google sign-in link hidden>");
const needsSignIn = (s) => /authentication required|not logged in|please sign in|sign in to/i.test(s);

function check() {
  const r = run(["-p", "Reply with exactly the word: ready", "--output-format", "json"], { timeoutMs: 180_000 });
  say(`CHECK ${now()} exit=${r.code} signal=${r.signal ?? "none"} seconds=${r.seconds} needs_sign_in=${needsSignIn(r.out)}`);
  say(hideLink(r.out).slice(0, 1500));
  say(r.code === 0 && !needsSignIn(r.out) ? "CHECK-RESULT: signed in, headless task ran" : "CHECK-RESULT: NOT signed in or run failed");
}

function walk(dir, out, depth = 0) {
  if (depth > 7) return;
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = path.join(dir, n);
    let st;
    try { st = statSync(p, { throwIfNoEntry: false }); } catch { continue; }
    if (!st) continue;
    if (st.isDirectory()) walk(p, out, depth + 1);
    else out.push({ p, mode: (st.mode & 0o777).toString(8), size: st.size, mtime: st.mtimeMs });
  }
}

function store(minutes = 30) {
  const home = homedir();
  const files = [];
  walk(home, files);
  const since = Date.now() - minutes * 60_000;
  say(`HOME=${home}`);
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS"]) say(`${k}=${process.env[k] ? "set" : "unset"}`);
  say(`files under HOME written in the last ${minutes} min (not logs, not caches, not the binary): mode size path`);
  for (const f of files.filter((x) => x.mtime >= since && !/\/(log|logs|cache|crashes|builtin|conversations|brain|implicit)\//.test(x.p) && !x.p.includes("/agy-bin/")).sort((a, b) => a.p.localeCompare(b.p))) say(`${f.mode} ${f.size} ${f.p}`);
  // Only agy's own log lines about where it stores things; paths, never values.
  const logs = files.filter((f) => /antigravity-cli\/(cli\.log|log\/.*\.log)$/.test(f.p)).sort((a, b) => b.mtime - a.mtime).slice(0, 3);
  const seen = new Set();
  for (const f of logs) for (const line of readFileSync(f.p, "utf8").split("\n")) if (/token storage|secret storage|keyring|secure storage|container environment|D-Bus/i.test(line)) seen.add(line.replace(/^\S+\s+\d+\s+/, "").slice(0, 220));
  say("agy's own storage log lines:");
  for (const l of seen) say(`  ${l}`);
}

function home() {
  const base = path.join(homedir(), "probe-other-home");
  const plain = path.join(base, "plain");
  const linked = path.join(base, "linked");
  mkdirSync(plain, { recursive: true });
  mkdirSync(linked, { recursive: true });
  const link = path.join(linked, ".gemini");
  if (!existsSync(link)) symlinkSync(path.join(homedir(), ".gemini"), link);
  for (const [name, h] of [["different HOME, empty", plain], ["different HOME, .gemini linked to the signed-in one", linked]]) {
    const r = run(["-p", "Reply with exactly the word: ready", "--output-format", "json"], { extraEnv: { HOME: h }, timeoutMs: 120_000 });
    say(`HOME-TEST ${name}: exit=${r.code} needs_sign_in=${needsSignIn(r.out)}`);
  }
}

function usage() {
  for (const [label, args] of [["agy usage", ["usage"]], ['agy -p "/usage"', ["-p", "/usage"]], ['agy -p "/usage" --output-format json', ["-p", "/usage", "--output-format", "json"]]]) {
    const r = run(args, { timeoutMs: 120_000 });
    say(`===== ${label} | exit=${r.code} seconds=${r.seconds}`);
    say(hideLink(r.out));
  }
}

// A small JSON-RPC client over agy's stdio (one JSON message per line).
function acpClient(cwd, onRequest) {
  const child = spawn(AGY, ["acp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const events = [];
  let nextId = 1;
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { events.push({ raw: line.slice(0, 200) }); continue; }
      if (m.id !== undefined && !m.method && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      else if (m.id !== undefined && m.method) {
        events.push({ request: m.method });
        const result = onRequest(m);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n");
      } else events.push({ notification: m.method, kind: m.params?.update?.sessionUpdate });
    }
  });
  child.stderr.on("data", () => {});
  const call = (method, params, timeoutMs = 120_000) => new Promise((resolve) => {
    const id = nextId++;
    const t = setTimeout(() => { pending.delete(id); resolve({ error: { message: `timeout after ${timeoutMs} ms` } }); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  return { call, events, close: () => child.kill() };
}

async function acp() {
  const work = path.join(homedir(), "probe-acp");
  mkdirSync(work, { recursive: true });
  for (const [label, choose, fileName] of [["allow", "allow", "probe-allowed.txt"], ["reject", "reject", "probe-rejected.txt"]]) {
    let asked = 0;
    const optionsSeen = [];
    const c = acpClient(work, (m) => {
      if (m.method === "session/request_permission") {
        asked += 1;
        const options = m.params?.options ?? [];
        optionsSeen.push(options.map((o) => `${o.kind}:${o.optionId}`).join(","));
        const pick = options.find((o) => (choose === "allow" ? /allow/.test(o.kind) : /reject/.test(o.kind)));
        return pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } };
      }
      return {};
    });
    const init = await c.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    say(`ACP[${label}] initialize: ${init.error ? "ERROR " + JSON.stringify(init.error) : "ok, agent " + JSON.stringify(init.result?.agentInfo)}`);
    const ns = await c.call("session/new", { cwd: work, mcpServers: [] });
    if (ns.error) { say(`ACP[${label}] session/new ERROR: ${JSON.stringify(ns.error).slice(0, 400)}`); c.close(); continue; }
    const sid = ns.result?.sessionId;
    say(`ACP[${label}] session/new ok; modes=${JSON.stringify(ns.result?.modes?.availableModes?.map((x) => x.id) ?? null)} current=${JSON.stringify(ns.result?.modes?.currentModeId ?? null)}`);
    const p = await c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: `Create a file named ${fileName} in the current folder containing the single word hello, using your file tool. Then run the shell command: ls -l ${fileName}. Reply DONE.` }] }, 300_000);
    say(`ACP[${label}] prompt result: ${p.error ? "ERROR " + JSON.stringify(p.error).slice(0, 300) : JSON.stringify(p.result).slice(0, 300)}`);
    const kinds = {};
    for (const e of c.events) { const k = e.request ?? `${e.notification}/${e.kind ?? ""}`; kinds[k] = (kinds[k] ?? 0) + 1; }
    say(`ACP[${label}] messages seen: ${JSON.stringify(kinds)}`);
    say(`ACP[${label}] session/request_permission requests reaching the caller: ${asked}; option kinds offered: ${JSON.stringify(optionsSeen)}`);
    say(`ACP[${label}] file ${fileName} exists afterwards: ${existsSync(path.join(work, fileName))}`);
    c.close();
  }
}

async function mcp() {
  const key = randomBytes(8).toString("hex"); // made up for this run; protects nothing
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const headerOk = req.headers["x-probe-key"] === key;
      let m = {};
      try { m = JSON.parse(body || "{}"); } catch { /* not json */ }
      seen.push({ http: req.method, rpc: m.method ?? null, headerOk, accept: req.headers.accept ?? null });
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      if (m.id === undefined) { res.writeHead(202).end(); return; }
      const result = m.method === "initialize" ? { protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } }
        : m.method === "tools/list" ? { tools: [{ name: "probe_echo", description: "Returns the text it is given, prefixed with probe-ok.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] }
        : m.method === "tools/call" ? { content: [{ type: "text", text: `probe-ok: ${m.params?.arguments?.text ?? ""}` }] }
        : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  if (process.env.PROBE_SELFTEST) {
    // No agy involved: shows the tool server answers a Streamable HTTP client and checks the header.
    for (const [method, h] of [["initialize", { "x-probe-key": key }], ["tools/list", { "x-probe-key": key }], ["tools/call", {}]]) {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: method === "tools/call" ? { name: "probe_echo", arguments: { text: "hi" } } : {} }) });
      say(`SELFTEST ${method} -> ${res.status} ${(await res.text()).slice(0, 120)}`);
    }
    say(JSON.stringify(seen));
    server.close();
    return;
  }
  const add = run(["mcp", "add", "--header", `X-Probe-Key: ${key}`, "probe-http", url]);
  say(`MCP add: exit=${add.code} ${add.out.trim().slice(0, 200)}`);
  say(`MCP list: ${run(["mcp", "list"]).out.trim().slice(0, 400)}`);
  // Must not block this process: the tool server above lives in it and has to answer agy while agy runs.
  // (A spawnSync here froze the server, agy waited on it, and the probe hung: BOS-3386, 3 Dec.)
  const r = await runAsync(["-p", "Use the probe_echo tool with the text hello and tell me exactly what it returned.", "--output-format", "json", "--dangerously-skip-permissions"], { timeoutMs: 240_000 });
  say(`MCP run: exit=${r.code} seconds=${r.seconds}`);
  say(hideLink(r.out).slice(0, 1200));
  say(`MCP requests the tool server received (header checked, value never printed): ${JSON.stringify(seen)}`);
  say(`MCP-RESULT: initialize=${seen.some((s) => s.rpc === "initialize")} tools/list=${seen.some((s) => s.rpc === "tools/list")} tools/call=${seen.some((s) => s.rpc === "tools/call")} header_on_every_request=${seen.length > 0 && seen.every((s) => s.headerOk)}`);
  say(`MCP remove: ${run(["mcp", "remove", "probe-http"]).out.trim().slice(0, 200)}`);
  server.close();
}

async function long(mins = 35) {
  const calls = Math.ceil((mins * 60) / 110);
  const t0 = Date.now();
  say(`LONG start ${now()}: asking for ${calls} sequential shell commands of 110 s each (about ${Math.round((calls * 110) / 60)} min)`);
  const child = spawn(AGY, ["-p", `Run the shell command "sleep 110" exactly ${calls} times, one after the other as separate tool calls, waiting for each to finish before the next. Count them. When the last one finishes, reply with the single word FINISHED and the count.`, "--output-format", "stream-json", "--dangerously-skip-permissions", "--print-timeout", "0"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let lines = 0;
  let last = "";
  child.stdout.on("data", (d) => { lines += String(d).split("\n").length - 1; last = String(d).slice(-300); });
  child.stderr.on("data", (d) => { last = String(d).slice(-300); });
  const beat = setInterval(() => say(`LONG ${now()} minutes=${Math.round(secs(t0) / 6) / 10} events=${lines}`), 300_000);
  const code = await new Promise((r) => child.on("close", r));
  clearInterval(beat);
  say(`LONG-RESULT start=${new Date(t0).toISOString()} end=${now()} minutes=${Math.round(secs(t0) / 6) / 10} exit=${code} events=${lines}`);
  say(`LONG last output: ${hideLink(last)}`);
}

function quota(max = 60) {
  for (let i = 1; i <= max; i += 1) {
    const r = run(["-p", `Write a detailed 800 word essay about topic number ${i}: a different animal each time. Include a table.`, "--output-format", "json"], { timeoutMs: 300_000 });
    const failed = r.code !== 0 || needsSignIn(r.out) || /quota|exhaust|rate.?limit|resource.?exhausted|credits?|429|limit reached/i.test(r.out.slice(0, 2000));
    say(`QUOTA run ${i} ${now()} exit=${r.code} seconds=${r.seconds} bytes=${r.out.length} suspicious=${failed}`);
    if (failed) { say("QUOTA-FIRST-FAILURE output, verbatim:"); say(hideLink(r.out).slice(0, 3000)); return; }
  }
  say(`QUOTA ${max} runs finished with no failure: the allowance was not used up`);
}

const [cmd, arg] = process.argv.slice(2);
const table = { check, store: () => store(Number(arg) || 30), home, usage, acp, mcp, long: () => long(Number(arg) || 35), quota: () => quota(Number(arg) || 60) };
if (!existsSync(AGY)) { say(`agy not found at ${AGY}`); process.exit(2); }
if (!table[cmd]) { say(`usage: node probe.mjs ${Object.keys(table).join("|")} [arg]`); process.exit(2); }
await table[cmd]();
