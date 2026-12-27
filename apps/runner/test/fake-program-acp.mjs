#!/usr/bin/env node
// BOS-4449 / BOS-4935: a stand-in ACP adapter that starts a stand-in "agent program" (FAKE_PROGRAM, a Node binary run
// with HOLD) on session/new, the way claude-agent-acp starts Claude Code and codex-acp starts Codex, with its own
// environment (so the model login goes with it). A prompt ends the turn at once. It writes the program's pid to FAKE_PROGRAM_PID.
// FAKE_HELPER (optional, started first, also with HOLD): a readable process holding the login that is not the program, the
// shape of a project's local tool server or a slow `git` the program starts (Freddy, BOS-4449 round 1).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const HOLD = ["-e", "setTimeout(() => {}, 30_000)"];
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
let program;
let helper;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") {
    if (process.env.FAKE_HELPER) helper = spawn(process.env.FAKE_HELPER, HOLD, { stdio: "ignore" });
    if (process.env.FAKE_PROGRAM) {
      program = spawn(process.env.FAKE_PROGRAM, HOLD, { stdio: "ignore" });
      if (process.env.FAKE_PROGRAM_PID) writeFileSync(process.env.FAKE_PROGRAM_PID, String(program.pid));
    }
    send({ id: msg.id, result: { sessionId: "s1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    if (process.env.FAKE_PROMPTED) writeFileSync(process.env.FAKE_PROMPTED, "prompted");
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
process.on("exit", () => {
  program?.kill();
  helper?.kill();
});
