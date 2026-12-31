// BOS-4505: an OpenCode run's tokens are counted from OpenCode's own session store after each turn, not from the prompt
// reply, which on 1.x carries only the turn's last model call (BOS-3540). The fake adapter keeps a store like OpenCode's
// and answers every prompt with the last call's figure only, as 1.19.3 does.
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { SessionManager } from "../src/session-manager.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-store-acp.mjs");

type Row = { id: string; parent?: string; input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number };
type Turn = { waitFor?: string; rows?: Row[]; reply?: { inputTokens: number; outputTokens: number; cachedReadTokens?: number }; error?: string };

function setup(dataHome = mkdtempSync(path.join(tmpdir(), "bm-store-tokens-"))) {
  const events: RunnerEvent[] = [];
  const waiting = new Map<string, () => void>();
  const logs: string[] = [];
  const onStarted = new Map<string, () => void>();
  const manager: SessionManager = new SessionManager({
    mcpUrl: "http://127.0.0.1:9/mcp",
    baseEnv: { PATH: process.env.PATH, XDG_DATA_HOME: dataHome },
    adapterBins: { opencode: fake, codex: fake },
    resolveEnv: async (runId: string) => ({
      TURNS: process.env[`TURNS_${runId}`] ?? "[]",
      NO_STORE: process.env[`NO_STORE_${runId}`] ?? "",
      NEW_SESSION_ID: process.env[`NEW_SESSION_${runId}`] ?? "ses_fake1",
      PROMPT_STARTED: process.env[`PROMPT_STARTED_${runId}`] ?? "",
      REFUSE_SESSION_NEW: process.env[`REFUSE_SESSION_${runId}`] ?? "",
    }),
    log: (m) => logs.push(m),
    emit: (e) => {
      events.push(e);
      if (e.type === "run.started") onStarted.get(e.runId)?.();
      if (e.type === "run.ended") waiting.get(e.runId)?.();
    },
  });
  return { manager, events, waiting, logs, dataHome, onStarted };
}

type RunOpts = { resume?: boolean; kind?: "opencode" | "codex"; noStore?: boolean; session?: string; promptStarted?: string; refuseSession?: boolean };

function begin(s: ReturnType<typeof setup>, runId: string, turns: Turn[], opts: RunOpts = {}) {
  process.env[`TURNS_${runId}`] = JSON.stringify(turns);
  process.env[`NO_STORE_${runId}`] = opts.noStore ? "1" : "";
  process.env[`NEW_SESSION_${runId}`] = opts.session ?? "ses_fake1";
  process.env[`PROMPT_STARTED_${runId}`] = opts.promptStarted ?? "";
  process.env[`REFUSE_SESSION_${runId}`] = opts.refuseSession ? "1" : "";
  const ended = new Promise<Extract<RunnerEvent, { type: "run.ended" }>>((resolve) => {
    s.waiting.set(runId, () => resolve(s.events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended" && e.runId === runId)!));
  });
  s.manager.handle({
    type: "run.start", runId, agentId: "a1", agentKind: opts.kind ?? "opencode", model: null, fundingSourceId: "fs-1",
    cwd: mkdtempSync(path.join(tmpdir(), "bm-store-tokens-ws-")), prompt: "hi", mcpToken: "t",
    ...(opts.resume ? { resumeSessionId: opts.session ?? "ses_fake1" } : {}),
  } as never);
  return ended;
}

async function run(s: ReturnType<typeof setup>, runId: string, turns: Turn[], opts: RunOpts = {}) {
  return begin(s, runId, turns, opts);
}

const waitForFile = async (file: string, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Grows a session row in the store the way a turn's model calls do while the prompt is still in flight. */
function growStore(dataHome: string, row: { id: string; input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number }) {
  const dir = path.join(dataHome, "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "opencode.db"));
  try {
    db.exec("create table if not exists session (id text primary key, parent_id text, tokens_input integer not null default 0, tokens_output integer not null default 0, tokens_reasoning integer not null default 0, tokens_cache_read integer not null default 0, tokens_cache_write integer not null default 0)");
    db.prepare("insert or ignore into session (id, parent_id) values (?, ?)").run(row.id, null);
    db.prepare("update session set tokens_input = tokens_input + ?, tokens_output = tokens_output + ?, tokens_reasoning = tokens_reasoning + ?, tokens_cache_read = tokens_cache_read + ?, tokens_cache_write = tokens_cache_write + ? where id = ?")
      .run(row.input ?? 0, row.output ?? 0, row.reasoning ?? 0, row.cacheRead ?? 0, row.cacheWrite ?? 0, row.id);
  } finally {
    db.close();
  }
}

describe("OpenCode run tokens come from its store (BOS-4505)", () => {
  it("counts every call of a turn, where the reply holds only the last one", async () => {
    const s = setup();
    // Three calls: 100 + 120 + 80 in, with cache and reasoning; the reply carries the last call (80 in, 9 out).
    const ended = await run(s, "r1", [{ rows: [{ id: "ses_fake1", input: 300, output: 30, reasoning: 6, cacheRead: 40, cacheWrite: 5 }], reply: { inputTokens: 80, outputTokens: 9, cachedReadTokens: 15 } }]);
    s.manager.shutdown();
    // Reasoning is billed as output, so it is part of the output figure.
    expect(ended.usage).toEqual({ inputTokens: 300, outputTokens: 36, cachedReadTokens: 40, cachedWriteTokens: 5 });
    expect(ended.storeCounted).toBe(true);
  }, 60_000);

  it("adds up the turns of a run: only what each added", async () => {
    const s = setup();
    const gate = path.join(mkdtempSync(path.join(tmpdir(), "bm-store-gate-")), "go");
    // A message sent while the first turn runs becomes the run's second turn on the same session.
    s.onStarted.set("r1", () => {
      s.manager.handle({ type: "run.message", runId: "r1", text: "one more thing", interrupt: false } as never);
      writeFileSync(gate, "");
    });
    const ended = await run(s, "r1", [
      { waitFor: gate, rows: [{ id: "ses_fake1", input: 1000, output: 100 }], reply: { inputTokens: 400, outputTokens: 40 } },
      { rows: [{ id: "ses_fake1", input: 600, output: 20 }], reply: { inputTokens: 250, outputTokens: 20 } },
    ] as Turn[]);
    s.manager.shutdown();
    // The two turns' growth (1000 + 600), not the two replies' last calls (400 + 250), and not the second total again.
    expect(ended.usage).toEqual({ inputTokens: 1600, outputTokens: 120, cachedReadTokens: 0, cachedWriteTokens: 0 });
  }, 60_000);

  it("counts a sub-agent's own session, below the run's, and one below that", async () => {
    const s = setup();
    const ended = await run(s, "r1", [{
      rows: [
        { id: "ses_fake1", input: 1000, output: 50 },
        { id: "ses_child1", parent: "ses_fake1", input: 500, output: 20 },
        { id: "ses_grand1", parent: "ses_child1", input: 70, output: 3 },
        { id: "ses_other1", input: 9999, output: 9999 }, // another run's session in the same store
      ],
      reply: { inputTokens: 1000, outputTokens: 50 },
    }]);
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 1570, outputTokens: 73, cachedReadTokens: 0, cachedWriteTokens: 0 });
  }, 60_000);

  it("a resumed run counts only what it added, and a runner restarted since counts the same", async () => {
    const s = setup();
    await run(s, "r1", [{ rows: [{ id: "ses_fake1", input: 1000, output: 100 }] }]);
    // Same runner: it remembers where the session stood.
    const again = await run(s, "r2", [{ rows: [{ id: "ses_fake1", input: 50, output: 5 }] }], { resume: true });
    expect(again.usage).toEqual({ inputTokens: 50, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(again.storeCounted).toBe(true);
    s.manager.shutdown();
    // A new runner process has no figure: the total at open is the baseline, so neither the history nor the new turn is lost.
    const restarted = setup(s.dataHome);
    const after = await run(restarted, "r3", [{ rows: [{ id: "ses_fake1", input: 7, output: 2 }] }], { resume: true });
    restarted.manager.shutdown();
    expect(after.usage).toEqual({ inputTokens: 7, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(after.storeCounted).toBe(true);
  }, 90_000);

  it("marks a reopened run with no starting reading as not store-counted because it fell back to the reply's last-call figure", async () => {
    // Fresh data folder: there is no store before the first prompt, so the open-time baseline read fails and the first
    // reading after the turn is only a baseline. That turn uses the reply's last-call figure (80 in, 9 out), not 1000.
    const s = setup();
    const ended = await run(s, "r1", [{ rows: [{ id: "ses_fake1", input: 1000, output: 100 }], reply: { inputTokens: 80, outputTokens: 9 } }], { resume: true });
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 80, outputTokens: 9, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(ended.storeCounted).toBe(false);
  }, 60_000);

  it("a turn that fails still counts the calls that ran before it", async () => {
    const s = setup();
    const ended = await run(s, "r1", [{ rows: [{ id: "ses_fake1", input: 400, output: 40 }], error: "the provider refused the next call" }]);
    s.manager.shutdown();
    expect(ended.error).toMatch(/refused the next call/);
    expect(ended.usage).toEqual({ inputTokens: 400, outputTokens: 40, cachedReadTokens: 0, cachedWriteTokens: 0 });
  }, 60_000);

  it("falls back to the reply's figure when the store can't be read, and says so", async () => {
    const s = setup();
    const ended = await run(s, "r1", [{ reply: { inputTokens: 80, outputTokens: 9 } }], { noStore: true });
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 80, outputTokens: 9, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(ended.storeCounted).toBe(false);
    expect(s.logs.join("\n")).toMatch(/couldn't read the session's tokens from OpenCode's store/);
  }, 60_000);

  it("marks a run killed mid-turn as not store-counted, since that turn's tokens were never read", async () => {
    const s = setup();
    const dir = mkdtempSync(path.join(tmpdir(), "bm-store-midkill-"));
    const started = path.join(dir, "prompt-started");
    const gate = path.join(dir, "never");
    const endedP = begin(s, "r1", [{ waitFor: gate }], { promptStarted: started });
    await waitForFile(started);
    // The turn's model calls are already in the store when the agent process dies.
    growStore(s.dataHome, { id: "ses_fake1", input: 5000, output: 500 });
    const pgid = [...s.manager.runGroups().entries()].find(([, id]) => id === "r1")?.[0];
    process.kill(-pgid!, "SIGKILL");
    const ended = await endedP;
    s.manager.shutdown();
    expect(ended.usage).toBeUndefined();
    expect(ended.storeCounted).toBe(false);
  }, 60_000);

  it("marks a run stopped for memory mid-turn as not store-counted", async () => {
    const s = setup();
    const dir = mkdtempSync(path.join(tmpdir(), "bm-store-midmem-"));
    const started = path.join(dir, "prompt-started");
    const gate = path.join(dir, "never");
    const endedP = begin(s, "r1", [{ waitFor: gate }], { promptStarted: started });
    await waitForFile(started);
    growStore(s.dataHome, { id: "ses_fake1", input: 5000, output: 500 });
    expect(s.manager.stopForMemory("r1", "the run's memory limit was reached")).toBe(true);
    const ended = await endedP;
    s.manager.shutdown();
    expect(ended.error).toContain("memory limit");
    expect(ended.usage).toBeUndefined();
    expect(ended.storeCounted).toBe(false);
  }, 60_000);

  it("does not mark a run as reading low when session/new is refused and no prompt was sent", async () => {
    const s = setup();
    const ended = await run(s, "r1", [], { refuseSession: true });
    s.manager.shutdown();
    expect(ended.error).toMatch(/refused/);
    expect(ended.storeCounted).not.toBe(false);
  }, 60_000);

  it("refuses a store that is a link, and counts the reply's figure instead", async () => {
    const dataHome = mkdtempSync(path.join(tmpdir(), "bm-store-link-"));
    const elsewhere = mkdtempSync(path.join(tmpdir(), "bm-store-elsewhere-"));
    const real = path.join(elsewhere, "real.db");
    const db = new DatabaseSync(real);
    db.exec("create table session (id text primary key, parent_id text, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer)");
    db.exec("insert into session values ('ses_fake1', null, 5000, 500, 0, 0, 0)");
    db.close();
    mkdirSync(path.join(dataHome, "opencode"), { recursive: true });
    symlinkSync(real, path.join(dataHome, "opencode", "opencode.db"));
    const s = setup(dataHome);
    // The fake can't write through the link either (it would write the target), so it keeps its own store off.
    const ended = await run(s, "r1", [{ reply: { inputTokens: 80, outputTokens: 9 } }], { noStore: true });
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 80, outputTokens: 9, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(s.logs.join("\n")).toMatch(/isn't a regular file/);
  }, 60_000);

  it("leaves other agents alone: a Codex run counts its reply, whatever a store holds", async () => {
    const s = setup();
    const ended = await run(s, "r1", [{ rows: [{ id: "ses_fake1", input: 9000, output: 900 }], reply: { inputTokens: 80, outputTokens: 9 } }], { kind: "codex" });
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 80, outputTokens: 9, cachedReadTokens: 0, cachedWriteTokens: 0 });
    expect(ended.storeCounted).toBeUndefined();
  }, 60_000);

  it("never counts a figure that isn't a plain non-negative whole number", async () => {
    const dataHome = mkdtempSync(path.join(tmpdir(), "bm-store-tamper-"));
    mkdirSync(path.join(dataHome, "opencode"), { recursive: true });
    const db = new DatabaseSync(path.join(dataHome, "opencode", "opencode.db"));
    db.exec("create table session (id text primary key, parent_id text, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write)");
    db.exec("insert into session values ('ses_fake1', null, -5, 1.5, 'lots', 0, 0)");
    db.close();
    const s = setup(dataHome);
    // NO_STORE: the fake writes nothing, so the tampered rows stay as they are.
    const ended = await run(s, "r1", [{ reply: { inputTokens: 80, outputTokens: 9 } }], { noStore: true });
    s.manager.shutdown();
    expect(ended.usage).toEqual({ inputTokens: 80, outputTokens: 9, cachedReadTokens: 0, cachedWriteTokens: 0 });
  }, 60_000);
});
