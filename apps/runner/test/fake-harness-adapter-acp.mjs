#!/usr/bin/env node
// A stand-in ACP adapter that runs its harness as a separate program, as Claude Code's and Codex's do (BOS-4036).
//   FAKE_LAUNCHER=1   a small launcher sits between the adapter and the harness (Codex's npm package), else none (Claude Code)
//   FAKE_ON_DEATH     what the adapter does when its harness dies: "error" answers the prompt with an error and stays, "exit" leaves with code 1
//   FAKE_HARNESS_MB   memory the harness really holds
// The harness starts one tool in a session of its own, as an agent's shell command. The prompt opens a tool call, titled with
// the harness's pid, only once the harness holds its memory and the tool runs.
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const start = (role, opts = {}) => spawn(process.execPath, [self], { env: { ...process.env, FAKE_ROLE: role }, stdio: ["ignore", "pipe", "inherit"], ...opts });
const stay = () => setInterval(() => {}, 1_000);

if (process.env.FAKE_ROLE === "tool") {
  process.stdout.write("ready\n");
  stay();
} else if (process.env.FAKE_ROLE === "harness") {
  globalThis.held = Buffer.alloc(Number(process.env.FAKE_HARNESS_MB) * 1024 ** 2, 1);
  start("tool", { detached: true }).stdout.once("data", () => process.stdout.write(`${process.pid}\n`));
  stay();
} else if (process.env.FAKE_ROLE === "launcher") {
  start("harness", { stdio: "inherit" }).on("exit", () => process.exit(1));
} else {
  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  let promptId = null;
  const harness = start(process.env.FAKE_LAUNCHER ? "launcher" : "harness");
  const ready = new Promise((resolve) => harness.stdout.once("data", (d) => resolve(String(d).trim())));
  harness.on("exit", () => {
    if (process.env.FAKE_ON_DEATH === "exit") process.exit(1);
    send({ id: promptId, error: { code: -32603, message: "Internal error: the harness has gone" } });
  });
  readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
    else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
    else if (msg.method === "session/prompt") {
      promptId = msg.id;
      const title = await ready;
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c1", title, kind: "execute", status: "in_progress" } } });
    } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
  });
}
