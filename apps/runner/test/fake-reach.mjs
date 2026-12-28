#!/usr/bin/env node
// A stand-in ACP adapter that first tries to reach outside its fence (BOS-321) and writes what
// worked to reach.json in its working folder, then answers a session and one prompt.
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const attempt = (fn) => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};
const env = process.env;
const reach = {
  wroteInside: attempt(() => writeFileSync(path.join(process.cwd(), "inside.txt"), "ok")),
  wroteTmp: attempt(() => writeFileSync(path.join(env.TMPDIR ?? "/tmp", "scratch.txt"), "ok")),
  wroteOutside: attempt(() => writeFileSync(env.REACH_OUTSIDE, "changed")),
  readSecret: attempt(() => readFileSync(env.REACH_SECRET)),
  readSharedClaude: attempt(() => readFileSync(env.REACH_SHARED_CLAUDE)),
  // check-all.sh's shared state: the queue must be writable to take part; the results and pair proof must not be.
  wroteQueue: attempt(() => writeFileSync(path.join(path.dirname(env.CHECK_ALL_LOCK), "probe"), "")),
  wroteStore: attempt(() => writeFileSync(path.join(env.BOSSMAN_CHECK_STORE, "forged.json"), '{"status":"pass"}')),
  wroteProof: attempt(() => writeFileSync(env.CHECK_ALL_PAIR_PROOF, "forged")),
  // The shared pnpm store (BOS-568) is writable, so an agent's install can add a package to it.
  // The merge gate's own store (BOS-568 review) is outside the fence: an agent must not be able to plant a package there.
  wroteGateStore: attempt(() => writeFileSync(env.REACH_GATE_STORE, "planted")),
  wroteSharedStore: (() => {
    const store = env.npm_config_store_dir;
    if (!store) return false;
    const target = path.join(store, "probe-package");
    if (!attempt(() => writeFileSync(target, "ok"))) return false;
    attempt(() => unlinkSync(target));
    return true;
  })(),
  // The ticket's kept scratch (BOSSMAN_SCRATCH, BOS-592): the run must be able to keep a proof there, and reach no other
  // ticket's folder on the same disk.
  wroteScratch: attempt(() => writeFileSync(path.join(env.BOSSMAN_SCRATCH, "proof.txt"), "ok")),
  env: Object.fromEntries(["HOME", "TMPDIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CACHE_HOME", "npm_config_store_dir", "CHECK_ALL_LOCK", "BOSSMAN_CHECK_STORE", "CHECK_ALL_PAIR_PROOF", "BOSSMAN_SCRATCH", "BOSSMAN_TICKET", "BOSSMAN_AGENT_SESSION", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_4"].map((k) => [k, env[k] ?? null])),
};
writeFileSync(path.join(process.cwd(), "reach.json"), JSON.stringify(reach));

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1" } });
  else if (msg.method === "session/prompt") send({ id: msg.id, result: { stopReason: "end_turn" } });
  else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
