#!/usr/bin/env node
// A stand-in for Google's agy (BOS-3379), speaking what real agy 1.5.23 does in the parts Boss Man uses:
// - `acp --login`: prints a sign-in link and "paste the authorization code", reads one line; "good-code" signs in
//   (a marker file in $HOME/.gemini/antigravity-cli), anything else exits 1. A `fake-agy-no-link` file in $HOME makes it exit 3 with no link.
// - `usage --output-format json`: signed in, a JSON report; signed out, agy's real "Please sign in" line, exit 1.
// - `acp [--gemini-dir D]`: ACP over stdio. initialize advertises no MCP capability (as agy does); session/new is
//   -32000 "Authentication required" when D/antigravity-cli has no marker, else a session with a model option;
//   session/prompt writes a history file and rewrites the marker in D/antigravity-cli, then ends the turn; logout removes the marker. FAKE_AGY_REPORT gets what it saw (args, env, config).
// - BOS-4616: session/new also opens agy's local server on two ports, signed in or not, as real agy does. FAKE_AGY_SERVER picks
//   what it does with ANTIGRAVITY_SERVER_CSRF_TOKEN (test/agy-modes.ts makes a program per mode, since the runner passes agy no test env):
//   enforces (default: 401 without it; open to all when it isn't set), ignores, run-ignores (only outside the runner's own check),
//   forbids (403), silent (takes the call, never answers), one-port, no-port, refuses-all, leaks (prints the token and dies), tls (one port speaks HTTPS).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const home = process.env.HOME ?? "/nonexistent";
const gi = args.indexOf("--gemini-dir");
const gemini = gi >= 0 ? args[gi + 1] : path.join(home, ".gemini");
const marker = path.join(gemini, "antigravity-cli", "signed-in");
// Reports go to FAKE_AGY_REPORT, or beside the gemini folder (the runner passes agy no env of its own choosing).
const report = (o) => appendFileSync(process.env.FAKE_AGY_REPORT ?? path.join(path.dirname(gemini), "fake-agy-report.jsonl"), `${JSON.stringify(o)}\n`);

const mode = process.env.FAKE_AGY_SERVER ?? "enforces";
const serverToken = process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
// Only a hash: a test can tell two tokens apart, and the token itself stays out of the report file.
const tokenHash = serverToken ? createHash("sha256").update(serverToken).digest("hex") : null;
const inCheck = process.env.GEMINI_API_KEY === "not-a-key";

function answer(req, res) {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (mode === "silent") return;
    const ignores = mode === "ignores" || (mode === "run-ignores" && !inCheck) || !serverToken;
    if (mode === "forbids") return res.writeHead(403).end();
    if (mode === "refuses-all" || (!ignores && req.headers["x-codeium-csrf-token"] !== serverToken)) return res.writeHead(401).end();
    const asked = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/ReadFile")) return res.end(JSON.stringify({ content: readFileSync(new URL(asked.uri)).toString("base64") }));
    res.end("{}");
  });
}
const listen = (server) =>
  new Promise((r) => {
    server.unref();
    server.listen(0, "127.0.0.1", r);
  });
async function openPorts() {
  if (mode === "no-port") return;
  await listen(http.createServer(answer));
  if (mode === "one-port") return;
  const dir = process.env.FAKE_AGY_CERT;
  await listen(mode === "tls" ? https.createServer({ key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) }, answer) : http.createServer(answer));
}

/** The `bash` agy would start a command with: the first one on its PATH (BOS-4549). */
function readOwnBash() {
  try {
    return readFileSync(path.join(process.env.PATH.split(":")[0], "bash"), "utf8");
  } catch {
    return null;
  }
}

if (args[0] === "usage") {
  report({ usage: true, tokenHash });
  if (!existsSync(marker)) {
    process.stderr.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
    process.exit(1);
  }
  const fiveHourLeft = Number(process.env.FAKE_AGY_FIVE_HOUR_LEFT ?? 0.988);
  // Real agy 1.5.23 JSON shape (BOS-3387, BOS-4098): root `response` carries the full text table (including
  // "Gemini Models"), and `command.data.groups` carries each group's buckets.
  process.stdout.write(
    JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: [
        "Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-10T10:33:50Z",
        `Gemini Models\tFive Hour Limit Remaining\t${Math.round(fiveHourLeft * 100)}%\t2026-12-03T15:33:50Z`,
        "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
        "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      ].join("\n"),
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.989, reset_time: "2026-12-10T10:33:50Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: fiveHourLeft, reset_time: "2026-12-03T15:33:50Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    }),
  );
  process.exit(0);
}

if (args[0] === "acp" && args.includes("--login")) {
  report({ loginStart: true, tokenHash });
  // A marker file in HOME makes the stand-in end without a link (the runner passes agy no test env).
  if (existsSync(path.join(home, "fake-agy-no-link"))) process.exit(3);
  // A `fake-agy-close-stdin` file in HOME: agy closes its input (before the link, so the code's write is sure to be
  // EPIPE) but keeps running for a second.
  const closeInput = existsSync(path.join(home, "fake-agy-close-stdin"));
  if (closeInput) closeSync(0);
  const slowFile = path.join(home, "fake-agy-slow-link");
  const delayMs = existsSync(slowFile) ? Number(readFileSync(slowFile, "utf8").trim()) || 400 : 0;
  const prompt = () => {
    process.stdout.write("Open https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&state=xyz in a browser,\nthen paste the authorization code, or the full URL of the page you land on:\n");
    if (closeInput) setTimeout(() => process.exit(1), 1000);
    else createInterface({ input: process.stdin }).once("line", (line) => {
      // The code reaches agy's prompt; the stand-in records only whether it was the right one, never the code.
      report({ login: line.trim() === "good-code" ? "accepted" : "refused" });
      if (line.trim() !== "good-code") process.exit(1);
      mkdirSync(path.dirname(marker), { recursive: true });
      writeFileSync(marker, "x", { mode: 0o600 });
      process.exit(0);
    });
  };
  if (delayMs > 0) setTimeout(prompt, delayMs);
  else prompt();
} else if (args[0] === "acp") {
  let config = null;
  try {
    config = JSON.parse(readFileSync(path.join(gemini, "config", "mcp_config.json"), "utf8"));
  } catch {
    // no config file
  }
  report({ args, autoUpdateOff: process.env.AGY_CLI_DISABLE_AUTO_UPDATE === "true", config, signedIn: existsSync(marker), envNames: Object.keys(process.env), firstOnPath: process.env.PATH?.split(":")[0], ownBash: readOwnBash(), tokenHash });
  const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const answers = new Map();
  const askPermission = (toolCall) =>
    new Promise((r) => {
      const id = `ask-${answers.size + 1}`;
      answers.set(id, r);
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "agy-1", toolCall: { toolCallId: id, status: "pending", ...toolCall }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
    });
  /** BOS-4549: does what the prompt's own lines say: "ASK <tool call as JSON, @GEMINI for the run's gemini folder>", "START <program>". */
  const follow = async (text) => {
    for (const l of text.split("\n")) {
      if (l.startsWith("ASK ")) {
        const toolCall = JSON.parse(l.slice(4).replaceAll("@GEMINI", gemini));
        report({ asked: toolCall.name, outcome: await askPermission(toolCall) });
      }
      if (l.startsWith("START ")) {
        const r = spawnSync(l.slice(6), [], { encoding: "utf8" });
        report({ start: l.slice(6), error: r.error?.code ?? null, out: r.stdout ?? "" });
      }
    }
  };
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id === undefined) return;
    if (!m.method) return answers.get(m.id)?.(m.result?.outcome);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, auth: { logout: {} } }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] } });
    else if (m.method === "logout") {
      rmSync(marker, { force: true });
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/new") {
      if (mode === "leaks" && !inCheck) {
        process.stderr.write(`panic: environment was ANTIGRAVITY_SERVER_CSRF_TOKEN=${serverToken}\n`, () => process.exit(2));
        return;
      }
      await openPorts();
      if (!existsSync(marker)) send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required" } });
      else send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "agy-1", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3-pro", options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }, { value: "gemini-3-flash", name: "Gemini 3 Flash" }] }] } });
    } else if (m.method === "session/set_config_option") {
      report({ setOption: m.params });
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      report({ prompted: true });
      await follow((m.params.prompt ?? []).map((p) => p.text ?? "").join("\n"));
      // As real agy does: keep the conversation beside the sign-in, and rewrite the sign-in file (a refreshed token).
      mkdirSync(path.join(gemini, "antigravity-cli", "conversations"), { recursive: true });
      writeFileSync(path.join(gemini, "antigravity-cli", "conversations", "agy-1.pb"), "this run's history");
      writeFileSync(marker, "refreshed-by-run", { mode: 0o600 });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    else send({ jsonrpc: "2.0", id: m.id, result: {} });
  });
}
