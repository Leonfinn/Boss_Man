#!/usr/bin/env node
// OpenCode memory soak (BOS-4037). Drives `opencode acp` through a long session against a stand-in
// model server in this process (no real provider, no cost) and logs the program's memory over time.
//
//   node soak.mjs --bin <opencode binary> --out <folder> [options]
//
// Options (defaults in brackets):
//   --label <name>        name for the logs [run]
//   --turns <n>           prompts to send [50]
//   --steps <n>           tool calls the stand-in model makes per prompt [10]
//   --tool <bash|read>    which tool it calls [bash]
//   --bytes <n>           size of each tool output [20000]
//   --command <shell>     the shell command the bash tool runs instead of printing the soak file
//   --text <n>            size of the model's closing text per prompt [400]
//   --chunk <n>           characters per streamed piece of that text [20]
//   --context <n>         context size the model declares; 0 declares none [0]
//   --output <n>          output size the model declares with it [32000]
//   --permission <ask|allow>  as the runner (ask) or no permission round trip [ask]
//   --ceiling-mb <n>      stop the program when its memory in use passes this [3000]
//   --minutes <n>         stop after this long [30]
//   --min-free-mb <n>     do not start, and stop, when the container (cgroup) has less memory free than this [2500]
//   --data <folder>       OpenCode's data folder; default is a fresh one under --out
//   --home <folder>       OpenCode's config, cache and state; default is a fresh one under --out
//   --idle <seconds>      sit idle after opening the session before the first prompt [0]
//   --settle <seconds>    sit idle after the last prompt, still sampling [0]
//   --load <sessionId>    reopen this stored session with session/load instead of session/new
//   --cwd <folder>        working folder; with --load, the folder the stored session was made in
//   --snapshot            set OPENCODE_AUTO_HEAP_SNAPSHOT=1 (the snapshot can hold conversation text: keep it in scratch)
//   --keep-odd            keep the first six requests that carry no soak script (titles, summaries) as files in <out>
//   --unprepared          BOS-4044: do NOT close the config folder first, as the runner does. This is OpenCode's own
//                         first start, which installs its plugin inside the program and can pass 8 GB. Needs an explicit
//                         --ceiling-mb, and is never for a runner with a small memory limit (see README.md)
//
// By default (BOS-4044) the config folder <home>/config/opencode is made and closed (not writable) before the program
// starts, the way the runner does it (apps/runner/src/opencode-config-home.ts), so a fresh --home is safe: the
// program skips its plugin install. The folder is opened again when the run ends, so the run's folder can be deleted.
// The summary lists what the program left in the config folder (configFolder.entries); node_modules there means the
// install ran.
//
// Writes <out>/<label>.csv (one line per sample), <label>.requests.jsonl (one line per model request)
// and <label>.summary.json. OpenCode's own folders (data, config, cache, state) are all under --out,
// so the machine's real OpenCode store is never touched.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const flag = (name) => args.includes(`--${name}`);
const num = (name, dflt) => Number(opt(name, dflt));

const bin = opt("bin");
const out = path.resolve(opt("out", "."));
if (!bin) throw new Error("--bin <opencode binary> is required");
const label = opt("label", "run");
const turns = num("turns", 50);
const steps = num("steps", 10);
const tool = opt("tool", "bash");
const bytes = num("bytes", 20000);
const text = num("text", 400);
const chunk = num("chunk", 20);
const context = num("context", 0);
const output = num("output", 32000);
const permission = opt("permission", "ask");
const ceilingMb = num("ceiling-mb", 3000);
const minutes = num("minutes", 30);
// BOS-4044: an unprepared start is the one that passed 8 GB in BOS-4037. It must name its own stop, never take the default.
const unprepared = flag("unprepared");
if (unprepared && !args.includes("--ceiling-mb")) {
  console.error("soak: --unprepared is OpenCode's own first start, which can pass 8 GB: give --ceiling-mb explicitly (and read README.md first)");
  process.exit(2);
}
const loadId = opt("load");
// --min-free-mb <n>: the soak shares its machine (a runner container) with other people's work. It refuses to start,
// and stops itself, when the container's memory limit minus the memory its programs hold falls under this [2500].
// Added 9 Dec 2026 after soaks sized for a 25 GiB runner filled one that had come back with a 9 GiB limit.
const minFreeMb = num("min-free-mb", 2500);
// SOAK_CGROUP_DIR names another folder in place of /sys/fs/cgroup: the test of the guard (BOS-4078) feeds it made-up figures.
const cgroupDir = process.env.SOAK_CGROUP_DIR ?? "/sys/fs/cgroup";
function containerFreeMb() {
  try {
    const max = readFileSync(path.join(cgroupDir, "memory.max"), "utf8").trim();
    if (max === "max") return Infinity;
    const anon = Number(/^anon (\d+)/m.exec(readFileSync(path.join(cgroupDir, "memory.stat"), "utf8"))?.[1] ?? 0);
    return (Number(max) - anon) / 1048576;
  } catch {
    return Infinity; // no cgroup v2 files here: nothing to guard against
  }
}
if (containerFreeMb() < minFreeMb + 500) {
  console.error(`soak: not started: the container has ${Math.round(containerFreeMb())} MB free, and this run wants ${minFreeMb + 500} (--min-free-mb ${minFreeMb} plus 500 for itself)`);
  process.exit(3);
}

mkdirSync(out, { recursive: true });
// --home <folder>: OpenCode's config, cache and state. A fresh one makes OpenCode install its plugin packages in the
// background on start (a separate memory cost, measured by its own run), so the soaks share one that is already set up.
const home = path.resolve(opt("home", path.join(out, `${label}.home`)));
const idle = num("idle", 0); // seconds to sit idle after opening the session, before the first prompt
const dataDir = path.resolve(opt("data", path.join(out, `${label}.data`)));
// --cwd <folder>: the working folder. With --load, give the folder the stored session was made in: a tool call
// outside it waits on an "outside folder" permission that a reopened session never gets answered.
const cwd = path.resolve(opt("cwd", path.join(out, `${label}.cwd`)));
for (const d of [home, dataDir, cwd, path.join(home, "config"), path.join(home, "cache"), path.join(home, "state"), path.join(home, "tmp")]) mkdirSync(d, { recursive: true });
// BOS-4044: the config folder the program reads (XDG_CONFIG_HOME/opencode), closed as the runner closes it, before the start.
const configFolder = path.join(home, "config", "opencode");
if (!unprepared) {
  mkdirSync(configFolder, { recursive: true });
  chmodSync(configFolder, 0o555);
}
const blob = path.join(cwd, `blob-${bytes}.txt`);
if (!existsSync(blob)) {
  // Lines of 100 characters, each different, so nothing can be stored once and shared.
  // Written a megabyte at a time, so a file of hundreds of megabytes never sits in this script's memory.
  writeFileSync(blob, "");
  let line = 0;
  for (let written = 0; written < bytes; ) {
    let s = "";
    while (s.length < 1_000_000 && written + s.length < bytes) s += `${String(line++).padStart(8, "0")} ${"soak line of filler text ".repeat(4)}`.slice(0, 99) + "\n";
    s = s.slice(0, bytes - written);
    appendFileSync(blob, s);
    written += s.length;
  }
}
const csv = path.join(out, `${label}.csv`);
const reqLog = path.join(out, `${label}.requests.jsonl`);
writeFileSync(csv, "t_s,turn,requests,rss_mb,anon_mb,tree_rss_mb,last_request_bytes\n");
writeFileSync(reqLog, "");

// ---- the stand-in model: an OpenAI-style streaming chat endpoint --------------------------------
let requests = 0;
let lastRequestBytes = 0;
let maxRequestBytes = 0;
let callSeq = 0;
let odd = 0;
const SUMMARY = [
  "## Objective", "- Run the soak test as the stand-in model says.", "", "## Requirements", "- (none)", "", "## Decisions", "- (none)", "",
  "## Work State", "### Completed", "- Earlier soak turns.", "", "### Active", "- The soak test.", "", "### Blocked", "- (none)", "",
  "## Next Move", "1. (none)", "", "## Relevant Files", "(none)", "", "## Important Context", "- (none)", "",
].join("\n");
const partText = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "");
function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { lastUser = i; break; }
  const m = lastUser >= 0 ? /SOAK steps=(\d+) tool=(\w+) bytes=(\d+) text=(\d+)/.exec(partText(messages[lastUser].content)) : null;
  if (!m) {
    // A title, a summary, a "carry on" after a summary. The first few are kept (system prompt and the last message),
    // so a version that wants its summary in a set shape can be answered in that shape.
    if (flag("keep-odd") && odd < 6) {
      const sys = messages.filter((x) => x.role === "system").map((x) => partText(x.content)).join("\n").slice(0, 6000);
      writeFileSync(path.join(out, `${label}.odd-${++odd}.txt`), `SYSTEM:\n${sys}\n\nLAST MESSAGE (${messages.at(-1)?.role}):\n${partText(messages.at(-1)?.content).slice(-6000)}\n`);
    }
    // OpenCode 2.x refuses a summary that lacks its section headings ("Compaction summary did not match the required template").
    const last = partText(messages.at(-1)?.content);
    if (last.includes("## Objective") || last.includes("required summary template")) return { kind: "fixed", body: SUMMARY };
    return { kind: "text", chars: 200 };
  }
  const done = messages.slice(lastUser + 1).filter((x) => x.role === "tool").length;
  const names = new Set((body.tools ?? []).map((t) => t.function?.name));
  // OpenCode 2.x names the shell tool "shell"; 1.x names it "bash".
  const name = m[2] === "bash" && !names.has("bash") && names.has("shell") ? "shell" : m[2];
  if (done < Number(m[1]) && names.has(name)) return { kind: "tool", name };
  return { kind: "text", chars: Number(m[4]) };
}
const server = createServer((req, res) => {
  const parts = [];
  req.on("data", (d) => parts.push(d));
  req.on("end", () => {
    const raw = Buffer.concat(parts);
    if (!req.url.endsWith("/chat/completions")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "fake", object: "model" }] }));
    }
    let body = {};
    try { body = JSON.parse(raw.toString("utf8")); } catch { /* answered as plain text below */ }
    requests++;
    lastRequestBytes = raw.length;
    maxRequestBytes = Math.max(maxRequestBytes, raw.length);
    const what = decide(body);
    appendFileSync(reqLog, JSON.stringify({ t: Date.now(), n: requests, bytes: raw.length, messages: body.messages?.length ?? 0, tools: body.tools?.length ?? 0, reply: what.kind, ...(requests === 1 ? { toolNames: (body.tools ?? []).map((t) => `${t.function?.name}(${Object.keys(t.function?.parameters?.properties ?? {}).join(",")})`) } : {}) }) + "\n");
    const id = `chatcmpl-${requests}`;
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "fake" };
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const promptTokens = Math.ceil(raw.length / 4);
    let completion = 0;
    const finish = (reason) => {
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }] });
      send({ ...base, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion } });
      res.end("data: [DONE]\n\n");
    };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (what.kind === "tool") {
      // The tools' argument names differ between 1.x and 2.x, so they are taken from what this program offers.
      const offered = Object.keys((body.tools ?? []).find((t) => t.function?.name === what.name)?.function?.parameters?.properties ?? {});
      const command = opt("command", `cat ${blob}`);
      const input = what.name === "read" ? (offered.includes("path") ? { path: blob } : { filePath: blob }) : offered.includes("description") ? { command, description: "Print the soak file" } : { command };
      completion = 30;
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${++callSeq}`, type: "function", function: { name: what.name, arguments: JSON.stringify(input) } }] }, finish_reason: null }] });
      return finish("tool_calls");
    }
    const piece = "word ".repeat(Math.ceil(chunk / 5)).slice(0, chunk);
    send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
    if (what.kind === "fixed") {
      for (let at = 0; at < what.body.length; at += 40) send({ ...base, choices: [{ index: 0, delta: { content: what.body.slice(at, at + 40) }, finish_reason: null }] });
      completion = Math.ceil(what.body.length / 4);
      return finish("stop");
    }
    for (let sent = 0; sent < what.chars; sent += chunk) send({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    completion = Math.ceil(what.chars / 4);
    finish("stop");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

// ---- the program under test ---------------------------------------------------------------------
const model = { name: "Fake", ...(context > 0 ? { limit: { context, output } } : {}) };
const config = {
  model: "soak/fake",
  small_model: "soak/fake",
  provider: { soak: { npm: "@ai-sdk/openai-compatible", name: "Soak", options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "not-a-key" }, models: { fake: model } } },
  autoupdate: false,
  share: "disabled",
  permission: { edit: permission, bash: permission, webfetch: permission, external_directory: permission },
  disabled_providers: ["opencode"],
  experimental: { continue_loop_on_deny: true },
};
const env = {
  PATH: process.env.PATH,
  HOME: home,
  LANG: process.env.LANG ?? "C.UTF-8",
  TMPDIR: path.join(home, "tmp"),
  XDG_DATA_HOME: dataDir,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"),
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
  ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
  ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  ...(flag("snapshot") ? { OPENCODE_AUTO_HEAP_SNAPSHOT: "1" } : {}),
};
const child = spawn(bin, ["acp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
let stderrTail = "";
child.stderr.on("data", (d) => (stderrTail = (stderrTail + d.toString("utf8")).slice(-2000)));
let exited = null;
child.on("close", (code, signal) => (exited = { code, signal }));

// Memory in use, from /proc: the biggest process of the tree (the program itself) and the tree's total.
const kb = (status, key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0);
function tree(pid, seen = []) {
  seen.push(pid);
  try {
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      for (const c of readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim().split(/\s+/).filter(Boolean)) tree(Number(c), seen);
    }
  } catch { /* the process went away between the two reads */ }
  return seen;
}
// OpenCode 2.x hands the work to a background service (`opencode serve --stdio`). It is still a child in the started
// program's process tree (the BOS-4046 runs show this), but it runs in its own process group and session, so a signal
// sent to the program's group does not reach it. Every process of this run carries the run's own data folder in its
// environment, so the sampler also counts any process that names it, whatever its place in the tree.
const mark = Buffer.from(`XDG_DATA_HOME=${dataDir}\0`);
function family() {
  const pids = new Set(tree(child.pid));
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || pids.has(Number(name)) || Number(name) === process.pid) continue;
    try {
      if (readFileSync(`/proc/${name}/environ`).includes(mark)) pids.add(Number(name));
    } catch { /* another user's process, or gone */ }
  }
  return [...pids];
}
function killFamily() {
  for (const pid of family()) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
}
function memory() {
  let top = { rss: 0, anon: 0 };
  let total = 0;
  for (const pid of family()) {
    try {
      const s = readFileSync(`/proc/${pid}/status`, "utf8");
      const rss = kb(s, "VmRSS");
      total += rss;
      if (rss > top.rss) top = { rss, anon: kb(s, "RssAnon") };
    } catch { /* gone */ }
  }
  return { rssMb: top.rss / 1024, anonMb: top.anon / 1024, treeMb: total / 1024 };
}
const started = Date.now();
let turn = 0;
let peak = 0;
let peakTree = 0; // every process of the run added together (2.x: the command plus its background service)
let stopWhy = null;
const samples = [];
function sample() {
  const m = memory();
  peak = Math.max(peak, m.rssMb);
  peakTree = Math.max(peakTree, m.treeMb);
  const row = { t: (Date.now() - started) / 1000, turn, requests, ...m };
  samples.push(row);
  appendFileSync(csv, `${row.t.toFixed(1)},${turn},${requests},${m.rssMb.toFixed(1)},${m.anonMb.toFixed(1)},${m.treeMb.toFixed(1)},${lastRequestBytes}\n`);
  if (m.treeMb > ceilingMb) stopRun(`memory passed the ${ceilingMb} MB ceiling`);
  if (containerFreeMb() < minFreeMb) stopRun(`the container had under ${minFreeMb} MB free (other work needs it)`);
  if (Date.now() - started > minutes * 60_000) stopRun(`the ${minutes}-minute limit`);
}
// BOS-4078: one place for every stop of the script's own (ceiling, free memory, time limit). It records the first
// reason, stops the program's processes and, at once, ends everything the script is waiting on: the open requests and
// the idle and settle waits. Before, a stop during the idle wait left the script sending a prompt to a program that
// had already closed, waiting for an answer that never came.
let halt;
const halted = new Promise((resolve) => (halt = resolve));
function stopRun(why) {
  if (stopWhy) return;
  stopWhy = why;
  killFamily();
  for (const p of pending.values()) p.reject(new Error(`stopped: ${why}`));
  pending.clear();
  halt();
}
// Waits this long, or until a stop (or the program closing) ends the run.
const pause = (ms) => Promise.race([new Promise((r) => setTimeout(r, ms)), halted]);
const sampler = setInterval(sample, 2000);

// ACP over stdio: one JSON message per line.
let nextId = 1;
const pending = new Map();
let updates = 0;
let updateBytes = 0;
const sendMsg = (m) => child.stdin.write(JSON.stringify(m) + "\n");
const request = (method, params) =>
  new Promise((resolve, reject) => {
    // A program that has already closed never answers: say so now, do not wait for ever (BOS-4078).
    if (stopWhy) return reject(new Error(`stopped: ${stopWhy}`));
    if (exited) return reject(new Error(`opencode exited: ${stderrTail.slice(-400)}`));
    const id = nextId++;
    pending.set(id, { resolve, reject });
    sendMsg({ jsonrpc: "2.0", id, method, params });
  });
let buf = "";
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error).slice(0, 500)));
      else p.resolve(m.result);
    } else if (m.method === "session/request_permission") {
      const options = m.params?.options ?? [];
      const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always") ?? options[0];
      sendMsg({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
    } else if (m.method === "session/update") {
      updates++;
      updateBytes += line.length;
    } else if (m.id !== undefined && m.method) {
      sendMsg({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by the soak" } });
    }
  }
});
child.on("close", () => {
  for (const p of pending.values()) p.reject(new Error(`opencode exited: ${stopWhy ?? stderrTail.slice(-400)}`));
  pending.clear();
  halt();
});

let sessionId = null;
let afterOpenMb = null;
let firstTurnMb = null;
let error = null;
try {
  await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  if (loadId) {
    await request("session/load", { sessionId: loadId, cwd, mcpServers: [] });
    sessionId = loadId;
  } else {
    sessionId = (await request("session/new", { cwd, mcpServers: [] })).sessionId;
  }
  sample();
  afterOpenMb = memory().rssMb;
  for (const until = Date.now() + idle * 1000; Date.now() < until && !stopWhy && !exited; ) await pause(Math.min(1000, until - Date.now()));
  const prompt = `SOAK steps=${steps} tool=${tool} bytes=${bytes} text=${text} (a soak test: do as the stand-in model says)`;
  for (turn = 1; turn <= turns; turn++) {
    await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    if (turn === 1) firstTurnMb = memory().rssMb;
  }
  turn = turns;
} catch (err) {
  error = String(err?.message ?? err).slice(0, 600);
}
const endOfWork = memory();
// --settle <seconds>: sit idle after the last prompt, still sampling, to see whether the memory is handed back.
const settle = num("settle", 0);
// A second at a time, so a run that was stopped at its ceiling ends at once and does not sit out the rest.
for (const until = Date.now() + settle * 1000; Date.now() < until && !exited && !stopWhy; ) await pause(1000);
clearInterval(sampler);
sample();
const end = memory();
// Growth per 100 model requests over the second half of the run (the first half includes warm-up).
const half = samples.filter((s) => s.requests >= requests / 2);
const slope = half.length > 1 && half.at(-1).requests > half[0].requests ? ((half.at(-1).rssMb - half[0].rssMb) / (half.at(-1).requests - half[0].requests)) * 100 : null;
const summary = {
  label, bin, version: null, turnsAsked: turns, turnsDone: error ? Math.max(0, turn - 1) : turns, steps, tool, bytes, text, chunk,
  declaredContext: context || "none", permission, loaded: loadId ?? null, sessionId,
  seconds: Math.round((Date.now() - started) / 1000), modelRequests: requests, acpUpdates: updates, acpUpdateMb: +(updateBytes / 1e6).toFixed(1),
  lastRequestBytes, maxRequestBytes,
  afterOpenMb: afterOpenMb && +afterOpenMb.toFixed(0), afterFirstTurnMb: firstTurnMb && +firstTurnMb.toFixed(0), endOfWorkMb: +endOfWork.rssMb.toFixed(0), endMb: +end.rssMb.toFixed(0), peakMb: +peak.toFixed(0),
  endAllProcessesMb: +end.treeMb.toFixed(0), peakAllProcessesMb: +peakTree.toFixed(0),
  mbPer100RequestsSecondHalf: slope === null ? null : +slope.toFixed(1),
  stopped: stopWhy, error: stopWhy ? null : error, exited,
  // BOS-4044: what the program left in its config folder. Read while the folder is still closed; node_modules means the install ran.
  configFolder: { closed: !unprepared, entries: existsSync(configFolder) ? readdirSync(configFolder) : [] },
};
writeFileSync(path.join(out, `${label}.summary.json`), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
killFamily();
if (!unprepared) chmodSync(configFolder, 0o755); // open again once the program is gone, so the run's folder can be deleted
server.close();
// BOS-4078: a stop of the script's own, or an error, is a failed run: say it on stderr and exit non-zero, so a check
// that runs the script sees the failure. 4 = stopped by the script's guard, 1 = any other error, 0 = the run finished.
if (stopWhy) console.error(`soak: STOPPED: ${stopWhy} (summary: ${path.join(out, `${label}.summary.json`)})`);
else if (error) console.error(`soak: FAILED: ${error}`);
process.exit(stopWhy ? 4 : error ? 1 : 0);
