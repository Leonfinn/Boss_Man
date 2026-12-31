// BOS-4505: a run's tokens on OpenCode 1.x, read from OpenCode's own session store after each turn.
//
// On 1.x the ACP prompt reply carries only the last model call of the turn (BOS-3540), so a turn of five calls read as
// one. OpenCode writes every call's tokens to its SQLite store before the reply returns, and keeps a running total on the
// `session` row (BOS-4504 proved it on 1.19.3, against the provider's own figures: input + cache read is the provider's
// prompt tokens, output + reasoning its completion tokens). The runner reads that total after each turn and counts the
// difference from the last reading.
//
// Proven in BOS-4505 on the real 1.19.3 with a stand-in model:
//  - A sub-agent (the `task` tool) runs in its own session row (`parent_id` = the caller) and its tokens are NOT in the
//    parent's total, so the whole tree below the session is summed.
//  - A compaction's summary call is an assistant message and is in the total.
//  - A call cut off by a cancel, or refused by the provider, writes no tokens; the calls finished before it are in the total.
//  - The total survives an OpenCode restart and a reopened session, so a difference taken from the last reading is right.
// Not in the store, and not estimated here: the title call OpenCode makes once for each new session (about 600 to 1100
// tokens in and 30 to 340 out). A run's count reads low by that one call.
//
// The store is a file in the agent's own home, so its figures are the agent's to write: they are read in a child process
// (as the session prune does), through the prune's folder and link checks, with the session id checked and bound as a
// parameter, and a figure that is not a plain non-negative whole number makes the whole reading count as failed.
import path from "node:path";
import { CHILD_PRELUDE, databaseFile, inChild } from "./opencode-prune.js";

/** OpenCode's own split of a session's tokens: `input` leaves out the cached part, `output` leaves out the reasoning. */
export interface OpencodeTokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export const NO_OPENCODE_TOKENS: OpencodeTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const READ_TIMEOUT_MS = 10_000;

// The session and every session below it (sub-agents, and theirs): UNION, not UNION ALL, so a loop in a tampered file ends.
const USAGE_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file, id } = workerData;
const db = new DatabaseSync(file, { readOnly: true });
try {
  db.exec("pragma busy_timeout = 3000");
  const row = db.prepare(
    "with recursive tree(id) as (select id from session where id = ? union select s.id from session s join tree t on s.parent_id = t.id) " +
    "select count(*) as n, coalesce(sum(tokens_input), 0) as input, coalesce(sum(tokens_output), 0) as output, coalesce(sum(tokens_reasoning), 0) as reasoning, " +
    "coalesce(sum(tokens_cache_read), 0) as cacheRead, coalesce(sum(tokens_cache_write), 0) as cacheWrite from session where id in (select id from tree)"
  ).get(id);
  parentPort.postMessage({ n: Number(row.n), input: row.input, output: row.output, reasoning: row.reasoning, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite });
} finally {
  db.close();
}
`;

/** Where OpenCode keeps its data for a run with this environment (its own rule: XDG_DATA_HOME, else ~/.local/share). */
export function opencodeDataHomeOf(env: NodeJS.ProcessEnv): string | null {
  if (env.XDG_DATA_HOME) return env.XDG_DATA_HOME;
  return env.HOME ? path.join(env.HOME, ".local", "share") : null;
}

/**
 * The running total of one OpenCode session and everything below it, or why it could not be read. Never throws.
 * `agentsRoot` is where fenced agents' homes live: every folder from there down to the database must be a real folder.
 */
export async function readOpencodeSessionTokens(opts: { dataHome: string; agentsRoot?: string | null; sessionId: string; timeoutMs?: number }): Promise<{ tokens: OpencodeTokens } | { why: string }> {
  if (!SESSION_ID.test(opts.sessionId)) return { why: "not an OpenCode session id" };
  try {
    const db = databaseFile(opts.dataHome, opts.agentsRoot);
    if (!db) return { why: "OpenCode has no database there yet" };
    if ("refused" in db) return { why: db.refused };
    const r = await inChild<{ n: number } & Record<keyof OpencodeTokens, unknown>>(USAGE_WORKER, { file: db.file, id: opts.sessionId }, opts.timeoutMs ?? READ_TIMEOUT_MS);
    if (!(r.n > 0)) return { why: "the session is not in OpenCode's database" };
    const tokens = {} as OpencodeTokens;
    for (const k of Object.keys(NO_OPENCODE_TOKENS) as Array<keyof OpencodeTokens>) {
      const v = r[k];
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return { why: `the store holds ${k} as something other than a whole number` };
      tokens[k] = v;
    }
    return { tokens };
  } catch (err) {
    return { why: String((err as Error)?.message ?? err).slice(0, 200) };
  }
}

/** What `now` holds beyond `last`, field by field; a field that went down counts as nothing (a deleted sub-agent, never a reset). */
export function opencodeTokenDelta(now: OpencodeTokens, last: OpencodeTokens): OpencodeTokens {
  return {
    input: Math.max(0, now.input - last.input),
    output: Math.max(0, now.output - last.output),
    reasoning: Math.max(0, now.reasoning - last.reasoning),
    cacheRead: Math.max(0, now.cacheRead - last.cacheRead),
    cacheWrite: Math.max(0, now.cacheWrite - last.cacheWrite),
  };
}

/**
 * OpenCode's split in the run's four figures. Reasoning is billed as output by the provider (completion tokens include
 * it), so it is added to the output figure; the ACP reply left it out.
 */
export function opencodeRunUsage(t: OpencodeTokens) {
  return { inputTokens: t.input, outputTokens: t.output + t.reasoning, cachedReadTokens: t.cacheRead, cachedWriteTokens: t.cacheWrite };
}
