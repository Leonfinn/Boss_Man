#!/usr/bin/env node
// BOS-4305: a stand-in ACP adapter that answers a prompt only when it is told to, so a test can act mid-turn (a release
// arriving while the run is live, the working folder vanishing). The first turn is held until the file FAKE_RELEASE_TURN
// exists (a test makes it); later turns end as soon as they start. While it is held, each time the file FAKE_FAIL_TOOL
// appears it is removed and one failed tool call is reported. Every prompt it gets is appended to DUMP as one JSON line.
import { appendFileSync, existsSync, rmSync } from "node:fs";
import readline from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const log = (entry) => appendFileSync(process.env.DUMP, JSON.stringify(entry) + "\n");
const text = (params) => (params?.prompt ?? []).map((b) => b.text).join("");
let promptId;
let turns = 0;
let calls = 0;

function endHeldTurn() {
  if (promptId === undefined) return;
  send({ id: promptId, result: { stopReason: "end_turn" } });
  promptId = undefined;
}

function failOneToolCall() {
  const toolCallId = `call-${++calls}`;
  const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: { toolCallId, ...u } } });
  update({ sessionUpdate: "tool_call", title: "read", kind: "read", status: "in_progress", rawInput: { path: "README.md" } });
  update({ sessionUpdate: "tool_call_update", status: "failed" });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
  else if (msg.method === "session/prompt") {
    log({ method: msg.method, text: text(msg.params) });
    turns++;
    if (turns === 1) {
      promptId = msg.id;
      const wait = setInterval(() => {
        if (existsSync(process.env.FAKE_FAIL_TOOL)) {
          rmSync(process.env.FAKE_FAIL_TOOL);
          failOneToolCall();
        }
        if (existsSync(process.env.FAKE_RELEASE_TURN)) {
          clearInterval(wait);
          endHeldTurn();
        }
      }, 20);
    } else {
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  } else if (msg.method === "session/cancel") {
    endHeldTurn();
  } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
});
