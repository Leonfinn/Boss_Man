#!/usr/bin/env node
// A stand-in agent program that does what its test wants in the middle of a run (BOS-4417): it keeps the prompt it was given in
// TURN_DIR/prompt.txt, then runs TURN_DIR/turn.sh, when there is one, in its working folder with its own environment, and keeps
// what that printed in TURN_DIR/turn.log.
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const at = (name) => path.join(process.env.TURN_DIR, name);
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
  else if (msg.method === "session/prompt") {
    writeFileSync(at("prompt.txt"), msg.params.prompt.map((p) => p.text ?? "").join("\n"));
    if (existsSync(at("turn.sh"))) {
      const r = spawnSync("/bin/sh", ["-e", at("turn.sh")], { encoding: "utf8" });
      writeFileSync(at("turn.log"), `${r.stdout}${r.stderr}exit ${r.status}\n`);
    }
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
