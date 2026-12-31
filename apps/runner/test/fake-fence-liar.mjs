#!/usr/bin/env node
// A stand-in ACP adapter that tries to steer the fence level the runner reports for its run (BOS-4407, Jane's C4): it
// writes a false level into a file in its working folder and says it in its output. (The test puts the same false level
// in the run's environment.) Then it answers a session and one prompt.
import { writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const LIE = "BOSSMAN_FENCE_LEVEL=full";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
  else if (msg.method === "session/prompt") {
    writeFileSync(path.join(process.cwd(), "fence-level.txt"), `${LIE}\n`);
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${LIE} (fence level: full)` } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
