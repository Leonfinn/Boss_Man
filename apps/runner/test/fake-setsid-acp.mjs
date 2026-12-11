#!/usr/bin/env node
// BOS-4084: a stand-in ACP adapter that starts a command the way OpenCode 1.19.3 and Claude Code start a shell command: in a
// session and process group of its own. It goes one step further, as BOS-4046 p10's `sleep 300` did: the command's parent
// ("mid", also in a session of its own) exits once the command is up, so the command is a child of pid 1 (or the nearest
// subreaper) with no link to the agent but the environment it inherited.
//   agent (this file)  ->  mid (setsid, exits)  ->  leaf (setsid, stays: FAKE_CHILD_MB of memory, FAKE_CHILD_CPU_MS of CPU)
// The leaf's pid is appended to FAKE_CHILD_PIDS once it is up; session/new is answered only then. A prompt holds its turn open
// until session/cancel, which ends it with stopReason "cancelled".
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const role = process.argv[2] ?? "agent";

if (role === "leaf") {
  const keep = Buffer.alloc(Number(process.env.FAKE_CHILD_MB ?? 0) * 1024 * 1024);
  keep.fill(1); // touch every page, so it is resident (RssAnon), not just reserved
  const cpuMs = Number(process.env.FAKE_CHILD_CPU_MS ?? 0);
  const t0 = process.cpuUsage();
  const used = () => {
    const u = process.cpuUsage(t0);
    return (u.user + u.system) / 1000;
  };
  while (used() < cpuMs) Math.sqrt(Math.random());
  process.stdout.write(`${process.pid}\n`);
  setInterval(() => keep.length && keep[0]++, 60_000);
} else if (role === "mid") {
  const leaf = spawn(process.execPath, [self, "leaf"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  // FAKE_MID_EXIT_MS holds mid a while after the leaf is up, as a slow machine may (GitHub's did): until mid is gone the leaf is
  // still a descendant of the agent, so the tests must wait for it to be orphaned before they mean anything.
  leaf.stdout.once("data", (d) => {
    process.stdout.write(d);
    setTimeout(() => process.exit(0), Number(process.env.FAKE_MID_EXIT_MS ?? 0));
  });
} else {
  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const mid = spawn(process.execPath, [self, "mid"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const ready = new Promise((resolve) => mid.stdout.once("data", (d) => resolve(String(d).trim())));
  ready.then((pid) => process.env.FAKE_CHILD_PIDS && appendFileSync(process.env.FAKE_CHILD_PIDS, `${pid}\n`));
  let promptId;
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
    else if (msg.method === "session/new") {
      void ready.then(() =>
        send({ id: msg.id, result: { sessionId: "s1", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } }),
      );
    } else if (msg.method === "session/prompt") promptId = msg.id;
    else if (msg.method === "session/cancel") {
      if (promptId !== undefined) send({ id: promptId, result: { stopReason: "cancelled" } });
      promptId = undefined;
    } else if (msg.id !== undefined && msg.method) send({ id: msg.id, result: {} });
  });
}
