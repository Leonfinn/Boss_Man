// BOS-4505: reading a session's running token total (and its sub-agents') from OpenCode's own store.
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { NO_OPENCODE_TOKENS, opencodeDataHomeOf, opencodeRunUsage, opencodeTokenDelta, readOpencodeSessionTokens } from "../src/opencode-usage.js";

type Row = [id: string, parent: string | null, input: number, output: number, reasoning: number, cacheRead: number, cacheWrite: number];

function store(rows: Row[], root = mkdtempSync(path.join(tmpdir(), "bm-usage-"))) {
  const dir = path.join(root, "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "opencode.db"));
  db.exec("create table session (id text primary key, parent_id text, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer)");
  const insert = db.prepare("insert into session values (?, ?, ?, ?, ?, ?, ?)");
  for (const r of rows) insert.run(...r);
  db.close();
  return root;
}

describe("readOpencodeSessionTokens (BOS-4505)", () => {
  it("sums the session with every sub-agent below it, and nothing of another session", async () => {
    const dataHome = store([
      ["ses_a", null, 1000, 50, 5, 200, 10],
      ["ses_a1", "ses_a", 400, 20, 0, 100, 0],
      ["ses_a11", "ses_a1", 30, 2, 1, 0, 0],
      ["ses_b", null, 9999, 9999, 9999, 9999, 9999],
    ]);
    const r = await readOpencodeSessionTokens({ dataHome, sessionId: "ses_a" });
    expect(r).toEqual({ tokens: { input: 1430, output: 72, reasoning: 6, cacheRead: 300, cacheWrite: 10 } });
    // The sub-agent alone is its own session: only its own tree.
    expect(await readOpencodeSessionTokens({ dataHome, sessionId: "ses_a1" })).toEqual({ tokens: { input: 430, output: 22, reasoning: 1, cacheRead: 100, cacheWrite: 0 } });
  });

  it("ends on a loop in the parent links (a tampered file) instead of running on", async () => {
    const dataHome = store([
      ["ses_a", "ses_b", 10, 1, 0, 0, 0],
      ["ses_b", "ses_a", 20, 2, 0, 0, 0],
    ]);
    expect(await readOpencodeSessionTokens({ dataHome, sessionId: "ses_a" })).toEqual({ tokens: { input: 30, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0 } });
  });

  it("says why, and never throws, when there is nothing to read", async () => {
    const dataHome = store([["ses_a", null, 1, 1, 0, 0, 0]]);
    expect(await readOpencodeSessionTokens({ dataHome, sessionId: "ses_missing" })).toEqual({ why: "the session is not in OpenCode's database" });
    expect(await readOpencodeSessionTokens({ dataHome: mkdtempSync(path.join(tmpdir(), "bm-usage-empty-")), sessionId: "ses_a" })).toEqual({ why: "OpenCode has no database there yet" });
    // An id that is not OpenCode's shape never reaches the database (it is bound as a parameter either way).
    expect(await readOpencodeSessionTokens({ dataHome, sessionId: "ses_a' or '1'='1" })).toEqual({ why: "not an OpenCode session id" });
  });

  it("refuses a database that is a link, and a folder of an agent's home that is a link", async () => {
    const elsewhere = store([["ses_a", null, 5000, 500, 0, 0, 0]]);
    const linked = mkdtempSync(path.join(tmpdir(), "bm-usage-link-"));
    mkdirSync(path.join(linked, "opencode"), { recursive: true });
    symlinkSync(path.join(elsewhere, "opencode", "opencode.db"), path.join(linked, "opencode", "opencode.db"));
    expect(await readOpencodeSessionTokens({ dataHome: linked, sessionId: "ses_a" })).toMatchObject({ why: expect.stringMatching(/isn't a regular file/) });

    const agentsRoot = mkdtempSync(path.join(tmpdir(), "bm-usage-agents-"));
    const home = path.join(agentsRoot, "agent-1", ".local");
    mkdirSync(path.join(agentsRoot, "agent-1"), { recursive: true });
    symlinkSync(path.join(elsewhere), path.join(home)); // .local points at a folder outside the agent's home
    expect(await readOpencodeSessionTokens({ dataHome: path.join(home, "share"), agentsRoot, sessionId: "ses_a" })).toMatchObject({ why: expect.any(String) });
  });

  it("counts a read as failed when a figure is not a plain non-negative whole number", async () => {
    // (SQLite's sum() reads text as 0, so a text figure counts as nothing rather than failing.)
    for (const bad of [-1, 1.5]) {
      const root = mkdtempSync(path.join(tmpdir(), "bm-usage-bad-"));
      mkdirSync(path.join(root, "opencode"), { recursive: true });
      const db = new DatabaseSync(path.join(root, "opencode", "opencode.db"));
      db.exec("create table session (id text primary key, parent_id text, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write)");
      db.prepare("insert into session values ('ses_a', null, ?, 1, 0, 0, 0)").run(bad);
      db.close();
      expect(await readOpencodeSessionTokens({ dataHome: root, sessionId: "ses_a" }), String(bad)).toMatchObject({ why: expect.stringMatching(/whole number/) });
    }
  });
});

describe("opencodeTokenDelta, opencodeRunUsage, opencodeDataHomeOf (BOS-4505)", () => {
  it("takes the growth field by field, and a field that went down counts as nothing", () => {
    const last = { input: 100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 7 };
    expect(opencodeTokenDelta({ input: 160, output: 12, reasoning: 5, cacheRead: 20, cacheWrite: 9 }, last)).toEqual({ input: 60, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 2 });
    expect(opencodeTokenDelta(last, last)).toEqual(NO_OPENCODE_TOKENS);
  });

  it("puts reasoning with output, as the provider's completion tokens do", () => {
    expect(opencodeRunUsage({ input: 3090, output: 99, reasoning: 24, cacheRead: 909, cacheWrite: 0 })).toEqual({ inputTokens: 3090, outputTokens: 123, cachedReadTokens: 909, cachedWriteTokens: 0 });
  });

  it("finds OpenCode's data folder by its own rule", () => {
    expect(opencodeDataHomeOf({ XDG_DATA_HOME: "/x/data", HOME: "/x/home" })).toBe("/x/data");
    expect(opencodeDataHomeOf({ HOME: "/x/home" })).toBe(path.join("/x/home", ".local", "share"));
    expect(opencodeDataHomeOf({})).toBeNull();
  });
});
