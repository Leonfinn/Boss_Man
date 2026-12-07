#!/usr/bin/env node
// A stand-in ACP adapter for BOS-3731 (a message for an agent that can't be steered, delivered at its next step).
// Like OpenCode, the first prompt is the agent's whole job: it ends only when the agent is cancelled
// (FAKE_TURN_MS set: it ends by itself after that long, as a steerable agent's turn would).
// FAKE_STEER=none doesn't advertise steering; "injected" advertises it and takes a steered message.
// The first turn opens one tool call at once. FAKE_TOOL_MS is how long the call stays open (0 = it never ends).
// Every prompt, steer, cancel and the call's end is appended to DUMP as one JSON line, in the order it happened.
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const mode = process.env.FAKE_STEER ?? "none";
const toolMs = Number(process.env.FAKE_TOOL_MS ?? 0);
const turnMs = process.env.FAKE_TURN_MS ? Number(process.env.FAKE_TURN_MS) : 0;
const log = (entry) => appendFileSync(process.env.DUMP, JSON.stringify(entry) + "\n");
const text = (params) => (params?.prompt ?? []).map((b) => b.text).join("");
const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
let turns = 0;
let firstPromptId = null;
let finished = false;
const endFirst = (stopReason) => {
  if (finished || firstPromptId === null) return;
  finished = true;
  send({ id: firstPromptId, result: { stopReason } });
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {}, ...(mode === "none" ? {} : { _meta: { steering: { supported: true } } }) } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "s1" } });
  } else if (msg.method === "session/prompt") {
    log({ method: msg.method, text: text(msg.params) });
    turns++;
    if (turns === 1) {
      firstPromptId = msg.id;
      update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "bash", kind: "execute", status: "in_progress" });
      if (toolMs > 0) {
        setTimeout(() => {
          log({ method: "tool_done" });
          update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
        }, toolMs);
      }
      if (turnMs > 0) setTimeout(() => endFirst("end_turn"), turnMs);
    } else {
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  } else if (msg.method === "session/cancel") {
    log({ method: "session/cancel" });
    endFirst("cancelled");
  } else if (msg.method === "_session/steering") {
    log({ method: msg.method, text: text(msg.params) });
    send({ id: msg.id, result: { outcome: "injected" } });
  } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
});
