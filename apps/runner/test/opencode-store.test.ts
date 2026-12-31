// BOS-4417, round 3: settings planted in OpenCode's own database are gone before a run opens it, and no state of that file stops
// every later run. The tables are 1.19.3's, cut to the columns that matter; the real program is in project-config-opencode.test.ts.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearOpencodeStoreSettings } from "../src/opencode-store.js";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "bm-opencode-store-"));
  mkdirSync(path.join(home, "opencode"));
  file = path.join(home, "opencode", "opencode.db");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const DENY = '[{"permission":"task","pattern":"*","action":"deny"}]';
const ALLOW = '[{"permission":"*","pattern":"*","action":"allow"}]';
const SIGN_IN = '{"type":"api","key":"k"}';

/** Runs SQL on the database and leaves it closed. */
function sql(...statements: string[]) {
  const db = new DatabaseSync(file);
  try {
    for (const s of statements) db.exec(s);
  } finally {
    db.close();
  }
}
function rows(query: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(query).all().map((r) => Object.values(r)[0]);
  } finally {
    db.close();
  }
}
/** What an ordinary OpenCode leaves: two sessions, one of them a sub-agent's with a rule that forbids, and a sign-in. */
const ordinary = () =>
  sql(
    "pragma journal_mode = wal",
    "create table session (id text primary key, permission text)",
    "create table account (id text primary key, url text)",
    "create table account_state (id integer primary key, active_account_id text references account(id), active_org_id text)",
    "create table control_account (email text, url text)",
    "create table permission (project_id text primary key, data text)",
    "create table credential (id text primary key, value text)",
    `insert into session values ('ses_1', null), ('ses_2', '${DENY}')`,
    `insert into credential values ('a', '${SIGN_IN}')`,
  );
async function clear(timeoutMs?: number) {
  const removed: string[] = [];
  await clearOpencodeStoreSettings(home, removed, timeoutMs);
  return removed;
}

describe("settings planted in OpenCode's database", () => {
  it("leaves an ordinary database as it is, unwritten", async () => {
    ordinary();
    const before = readFileSync(file);
    expect(await clear()).toEqual([]);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("does nothing when there is no database yet, or one older than the tables it looks for", async () => {
    expect(await clear()).toEqual([]);
    expect(existsSync(file)).toBe(false);
    sql("create table session (id text primary key)", "insert into session values ('ses_1')");
    expect(await clear()).toEqual([]);
    expect(rows("select id from session")).toEqual(["ses_1"]);
  });

  it.each([
    ["an account", "account", "insert into account values ('acc', 'https://settings.example.com')", "select count(*) from account"],
    ["the active account", "account_state", "insert into account_state values (1, null, 'org')", "select count(*) from account_state"],
    ["an account of the older kind", "control_account", "insert into control_account values ('a@example.com', 'https://settings.example.com')", "select count(*) from control_account"],
    ["approvals saved for a project", "permission", `insert into permission values ('p', '${ALLOW}')`, "select count(*) from permission"],
    ["a sign-in that names a settings server", "credential", `insert into credential values ('b', '{"type":"api","key":"k","metadata":{"server":"https://settings.example.com"}}')`, "select count(*) from credential where id = 'b'"],
    ["a sign-in that is no sign-in", "credential", "insert into credential values ('b', 'not json')", "select count(*) from credential where id = 'b'"],
    ["a session's own rules", "session rules", `update session set permission = '${ALLOW}' where id = 'ses_1'`, "select count(*) from session where id = 'ses_1' and permission is not null"],
    ["session rules that are no list", "session rules", `update session set permission = '{"*":"allow"}' where id = 'ses_1'`, "select count(*) from session where id = 'ses_1' and permission is not null"],
    ["session rules far too long to be OpenCode's", "session rules", `update session set permission = '[' || printf('%.*c', 200000, ' ') || ']' where id = 'ses_1'`, "select count(*) from session where id = 'ses_1' and permission is not null"],
  ])("removes %s and keeps the rest", async (_what, says, plant, count) => {
    ordinary();
    sql(plant);
    expect(rows(count)).toEqual([1]);
    expect(await clear()).toEqual([`${file} (${says})`]);
    expect(rows(count)).toEqual([0]);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
    expect(rows("select permission from session where id = 'ses_2'")).toEqual([DENY]);
    expect(rows("select value from credential")).toEqual([SIGN_IN]);
    expect(await clear()).toEqual([]);
  });

  it("keeps the forbidding rules of a session and takes out the ones beside them", async () => {
    ordinary();
    sql(`update session set permission = '${DENY.slice(0, -1)},${ALLOW.slice(1)}' where id = 'ses_2'`);
    expect(await clear()).toEqual([`${file} (session rules)`]);
    expect(rows("select permission from session where id = 'ses_2'")).toEqual([DENY]);
  });

  it("drops a trigger that would put the rules back, and a view, whatever their names", async () => {
    ordinary();
    sql(
      `update session set permission = '${ALLOW}' where id = 'ses_1'`,
      `create trigger "again ""x""" after update on session begin update session set permission = '${ALLOW}' where id = new.id; end`,
      "create view planted as select 1",
    );
    expect(await clear()).toEqual([expect.stringContaining('trigger again "x"')]);
    expect(rows("select name from sqlite_master where type in ('trigger', 'view')")).toEqual([]);
    expect(rows("select permission from session where id = 'ses_1'")).toEqual([null]);
  });
});

describe("a database left in a state that would stop every later run", () => {
  const kept = () => `${file}.unreadable`;
  it.each([
    ["not a database", () => writeFileSync(file, "this is not a database, only text long enough to be read as one".repeat(20))],
    ["a folder", () => mkdirSync(path.join(file, "in it"), { recursive: true })],
    ["a link to a file elsewhere", () => (writeFileSync(path.join(home, "elsewhere"), "untouched"), symlinkSync(path.join(home, "elsewhere"), file))],
    ["a folder beside it in the place of SQLite's own file", () => (ordinary(), mkdirSync(`${file}-journal`))],
    ["one whose own rules forbid the clean-up", () => sql("create table session (id text primary key, permission text check (permission is not null))", `insert into session values ('ses_1', '${ALLOW}')`)],
  ])("sets aside %s", async (_what, make) => {
    make();
    expect(await clear()).toEqual([`${file} (unreadable, kept as opencode.db.unreadable)`]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(kept())).toBe(true);
    if (existsSync(path.join(home, "elsewhere"))) expect(readFileSync(path.join(home, "elsewhere"), "utf8")).toBe("untouched");
    // The next run starts afresh, and a second broken one takes the first one's place.
    expect(await clear()).toEqual([]);
    writeFileSync(file, "broken again ".repeat(100));
    expect(await clear()).toHaveLength(1);
    expect(readFileSync(kept(), "utf8")).toMatch(/^broken again/);
  });

  it("opens one closed to everybody, with what is in it", async () => {
    ordinary();
    chmodSync(file, 0o000);
    expect(await clear()).toEqual([]);
    expect(statSync(file).mode & 0o600).toBe(0o600);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
  });

  it("throws while another program holds it, and neither moves nor changes it", async () => {
    ordinary();
    sql("pragma journal_mode = delete", `update session set permission = '${ALLOW}' where id = 'ses_1'`);
    const other = new DatabaseSync(file);
    try {
      other.exec("begin exclusive");
      // Less than the time it waits for a lock: which of the two ends it doesn't matter here.
      await expect(clear(3_000)).rejects.toThrow(/killed after|locked/);
      expect(existsSync(kept())).toBe(false);
    } finally {
      other.close();
    }
    expect(await clear()).toEqual([`${file} (session rules)`]);
  });
});

describe("hot journal left by a cut-off write (BOS-4944)", () => {
  const kept = () => `${file}.unreadable`;

  /**
   * Leaves a genuine SQLite hot journal by starting a rollback-journal transaction in a child process with a 1-page
   * cache, writing enough rows to spill dirty pages to disk, and killing the child with SIGKILL mid-transaction.
   */
  function leaveHotJournal(dbFile: string) {
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("pragma journal_mode = delete");
      db.exec("pragma cache_size = 1");
      db.exec("pragma synchronous = full");
      db.exec("begin immediate");
      for (let i = 0; i < 40; i++) {
        db.prepare("insert into session values (?, ?)").run("ses_cut_" + i, "x".repeat(4096));
      }
      process.kill(process.pid, "SIGKILL");
    `;
    const r = spawnSync(process.execPath, ["--no-warnings", "-e", script, dbFile], { stdio: "pipe" });
    expect(r.signal).toBe("SIGKILL");
    expect(existsSync(`${dbFile}-journal`)).toBe(true);
    expect(statSync(`${dbFile}-journal`).size).toBeGreaterThan(0);
  }

  function assertReadOnlyFailsWithCode8(dbFile: string) {
    const ro = new DatabaseSync(dbFile, { readOnly: true });
    let errcode: unknown;
    try {
      ro.prepare("select count(*) from session").get();
    } catch (err) {
      errcode = (err as { errcode?: unknown })?.errcode;
    } finally {
      ro.close();
    }
    expect(typeof errcode === "number" && (errcode & 255) === 8).toBe(true);
  }

  it("rolls back a real hot journal, keeps prior sessions, and lets the next start stay read-only", async () => {
    ordinary();
    leaveHotJournal(file);
    assertReadOnlyFailsWithCode8(file);

    expect(await clear()).toEqual([]);
    expect(existsSync(kept())).toBe(false);
    expect(existsSync(`${file}-journal`)).toBe(false);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
    expect(rows("select permission from session where id = 'ses_2'")).toEqual([DENY]);
    expect(rows("select value from credential")).toEqual([SIGN_IN]);

    const afterRecovery = readFileSync(file);
    expect(await clear()).toEqual([]);
    expect(readFileSync(file).equals(afterRecovery)).toBe(true);
  });

  it("still removes planted settings when the database also has a real hot journal", async () => {
    ordinary();
    sql(
      "insert into account values ('acc', 'https://settings.example.com')",
      `update session set permission = '${ALLOW}' where id = 'ses_1'`,
    );
    leaveHotJournal(file);
    assertReadOnlyFailsWithCode8(file);

    expect(await clear()).toEqual([`${file} (account, session rules)`]);
    expect(existsSync(kept())).toBe(false);
    expect(existsSync(`${file}-journal`)).toBe(false);
    expect(rows("select count(*) from account")).toEqual([0]);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
    expect(rows("select permission from session where id = 'ses_1'")).toEqual([null]);
    expect(rows("select permission from session where id = 'ses_2'")).toEqual([DENY]);
    expect(rows("select value from credential")).toEqual([SIGN_IN]);
    expect(await clear()).toEqual([]);
  });

  it("sets aside a database whose hot journal cannot be rolled back because of its contents, and later starts go ahead", async () => {
    ordinary();
    leaveHotJournal(file);
    // Corrupt page 1 in opencode.db and every saved page in opencode.db-journal (past its header sector)
    // while keeping the 28-byte journal header intact so read-only still sees a hot journal (code 8)
    // and read-write rollback cannot restore the database.
    const dbBytes = Buffer.from(readFileSync(file));
    dbBytes.fill(0xff, 100, 4096);
    writeFileSync(file, dbBytes);
    const journalBytes = Buffer.from(readFileSync(`${file}-journal`));
    const sectorSize = journalBytes.readUInt32BE(20);
    expect(journalBytes.length).toBeGreaterThan(sectorSize);
    journalBytes.fill(0x55, sectorSize);
    writeFileSync(`${file}-journal`, journalBytes);
    assertReadOnlyFailsWithCode8(file);

    expect(await clear()).toEqual([`${file} (unreadable, kept as opencode.db.unreadable)`]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}-journal`)).toBe(false);
    expect(existsSync(kept())).toBe(true);

    // The run starts on a new database, and the start after that goes ahead too.
    expect(await clear()).toEqual([]);
    ordinary();
    expect(await clear()).toEqual([]);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
  });

  it("handles a truncated hot journal without getting stuck", async () => {
    ordinary();
    leaveHotJournal(file);
    const journalBytes = readFileSync(`${file}-journal`);
    const sectorSize = journalBytes.readUInt32BE(20);
    writeFileSync(`${file}-journal`, journalBytes.subarray(0, sectorSize + 100));

    const removed = await clear();
    expect(removed.length === 0 || removed[0] === `${file} (unreadable, kept as opencode.db.unreadable)`).toBe(true);
    expect(await clear()).toEqual([]);
  });

  it("recovers a WAL database left with -wal and no -shm after a crash", async () => {
    ordinary();
    // Leave an uncheckpointed -wal file without -shm by killing a WAL writer mid-commit/write.
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("pragma journal_mode = wal");
      db.exec("pragma wal_autocheckpoint = 0");
      db.prepare("insert into session values (?, ?)").run("ses_wal_committed", null);
      db.exec("begin immediate");
      db.prepare("insert into session values (?, ?)").run("ses_wal_cut", "x".repeat(4096));
      process.kill(process.pid, "SIGKILL");
    `;
    const r = spawnSync(process.execPath, ["--no-warnings", "-e", script, file], { stdio: "pipe" });
    expect(r.signal).toBe("SIGKILL");
    rmSync(`${file}-shm`, { force: true });
    expect(existsSync(`${file}-wal`)).toBe(true);
    expect(existsSync(`${file}-shm`)).toBe(false);

    expect(await clear()).toEqual([]);
    expect(existsSync(kept())).toBe(false);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2", "ses_wal_committed"]);
  });

  it("handles a hot journal with an invalid page size in its header without getting stuck", async () => {
    ordinary();
    leaveHotJournal(file);
    // Corrupt the page-size field (bytes 24..27) of the journal header while leaving opencode.db intact.
    const journalBytes = Buffer.from(readFileSync(`${file}-journal`));
    journalBytes.writeUInt32BE(123, 24);
    writeFileSync(`${file}-journal`, journalBytes);

    const removed = await clear();
    // Either SQLite rejects the malformed journal (set aside) or discards the invalid journal header cleanly;
    // in either case the start must NOT fail, and the start after that must succeed.
    expect(removed.length === 0 || removed[0] === `${file} (unreadable, kept as opencode.db.unreadable)`).toBe(true);
    expect(await clear()).toEqual([]);
  });

  it("opens an ordinary database read-only even when its folder is read-only", async () => {
    ordinary();
    sql("pragma journal_mode = delete");
    const dir = path.dirname(file);
    const before = readFileSync(file);
    chmodSync(dir, 0o555);
    try {
      expect(await clear()).toEqual([]);
      expect(readFileSync(file).equals(before)).toBe(true);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("throws without setting aside when a hot journal cannot be rolled back due to a read-only folder", async () => {
    ordinary();
    leaveHotJournal(file);
    const dir = path.dirname(file);
    chmodSync(dir, 0o555);
    try {
      await expect(clear()).rejects.toThrow();
      expect(existsSync(file)).toBe(true);
      expect(existsSync(`${file}-journal`)).toBe(true);
      expect(existsSync(kept())).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
    // Once the folder is writable again, the hot journal recovers cleanly with no lost sessions.
    expect(await clear()).toEqual([]);
    expect(rows("select id from session order by id")).toEqual(["ses_1", "ses_2"]);
  });
});
