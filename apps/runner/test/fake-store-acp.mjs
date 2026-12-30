#!/usr/bin/env node
// A stand-in ACP adapter for the OpenCode token-count tests (BOS-4505). Like OpenCode 1.x, it keeps each session's
// running token total in a SQLite store (`$XDG_DATA_HOME/opencode/opencode.db`, table `session`), and its prompt reply
// carries only the turn's last model call. TURNS is a JSON list, one entry per prompt:
//   { rows: [{ id, parent?, input, output, reasoning, cacheRead, cacheWrite }], reply: { inputTokens, outputTokens, cachedReadTokens }, error?: "text" }
// `rows` are growth added to those session rows (made on first mention), written before the reply, as OpenCode does.
// NEW_SESSION_ID names the session session/new makes (its row is made at once, with zero tokens, as OpenCode does).
import readline from "node:readline";
import path from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const turns = JSON.parse(process.env.TURNS ?? "[]");
const dir = path.join(process.env.XDG_DATA_HOME, "opencode");
const file = path.join(dir, "opencode.db");
const withDb = (fn) => {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("create table if not exists session (id text primary key, parent_id text, tokens_input integer not null default 0, tokens_output integer not null default 0, tokens_reasoning integer not null default 0, tokens_cache_read integer not null default 0, tokens_cache_write integer not null default 0)");
    return fn(db);
  } finally {
    db.close();
  }
};
const grow = (db, r) => {
  db.prepare("insert or ignore into session (id, parent_id) values (?, ?)").run(r.id, r.parent ?? null);
  db.prepare("update session set tokens_input = tokens_input + ?, tokens_output = tokens_output + ?, tokens_reasoning = tokens_reasoning + ?, tokens_cache_read = tokens_cache_read + ?, tokens_cache_write = tokens_cache_write + ? where id = ?")
    .run(r.input ?? 0, r.output ?? 0, r.reasoning ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0, r.id);
};
let sessionId = process.env.NEW_SESSION_ID ?? "ses_fake1";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/new") {
    if (process.env.REFUSE_SESSION_NEW) {
      send({ id: msg.id, error: { code: -32603, message: "provider sign-in refused" } });
      return;
    }
    if (!process.env.NO_STORE) withDb((db) => grow(db, { id: sessionId }));
    send({ id: msg.id, result: { sessionId, configOptions: [] } });
  } else if (msg.method === "session/load") {
    sessionId = msg.params.sessionId;
    send({ id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === "session/prompt") void prompt(msg);
  else if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
async function prompt(msg) {
  // PROMPT_STARTED: a file the test waits for to know the prompt is in flight (for a mid-turn kill or memory stop).
  if (process.env.PROMPT_STARTED) writeFileSync(process.env.PROMPT_STARTED, "");
  const turn = turns.shift() ?? {};
  // waitFor: hold the reply until this file exists (the test sends a message meanwhile), with a deadline.
  const deadline = Date.now() + 20_000;
  while (turn.waitFor && !existsSync(turn.waitFor) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  if (!process.env.NO_STORE) withDb((db) => { for (const r of turn.rows ?? []) grow(db, r); });
  if (turn.error) send({ id: msg.id, error: { code: -32603, message: turn.error } });
  else send({ id: msg.id, result: { stopReason: "end_turn", ...(turn.reply ? { usage: { totalTokens: 0, ...turn.reply } } : {}) } });
}
