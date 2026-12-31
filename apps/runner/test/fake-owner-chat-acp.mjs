#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const log = (entry) => appendFileSync(process.env.DUMP, JSON.stringify(entry) + "\n");
const promptText = (params) => (params?.prompt ?? []).map((b) => b.text).join("");
const replies = JSON.parse(process.env.FAKE_REPLIES ?? "[]");
let turns = 0;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
  else if (msg.method === "session/prompt") {
    log({ method: msg.method, text: promptText(msg.params) });
    const reply = replies[turns++] ?? { stop: "end_turn" };
    if (reply.text) send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.text } } } });
    send({ id: msg.id, result: { stopReason: reply.stop ?? "end_turn" } });
  } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
});
