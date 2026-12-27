import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { summariseOpencodeDatabases } from "@boss-man/shared";
import { inspectOpencodeDatabases, keepDaysFrom, maxDbBytesFrom, opencodeDataHomes, opencodeDiskReport, pruneOpencodeSessions, totalMaxBytesFrom, type DbDiskBytes, type OpencodePruneFailureState } from "../src/opencode-prune.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-opencode-db.mjs");
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 6, 12);

/**
 * A data home with the fake's sessions, ages in days, and a real SQLite opencode.db holding the
 * same session rows (made-up ones), so the backup has something to copy and count.
 */
function dataHome(root: string, name: string, ages: Record<string, number>, opts: { noSessionTable?: boolean } = {}) {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "opencode"), { recursive: true });
  const sessions = Object.entries(ages).map(([id, age]) => ({ id, time_updated: NOW - age * DAY }));
  const db = new DatabaseSync(path.join(dir, "opencode", "opencode.db"));
  if (!opts.noSessionTable) {
    db.exec("create table session (id text primary key, time_updated integer not null)");
    const ins = db.prepare("insert into session (id, time_updated) values (?, ?)");
    for (const s of sessions) ins.run(s.id, s.time_updated);
  }
  db.close();
  writeFileSync(path.join(dir, "opencode", "sessions.json"), JSON.stringify(sessions));
  return dir;
}
function addPayload(dir: string, ids: string[], bytes = 120_000) {
  const db = new DatabaseSync(path.join(dir, "opencode", "opencode.db"));
  db.exec("create table payload (session_id text, body text)");
  const ins = db.prepare("insert into payload (session_id, body) values (?, ?)");
  const chunk = "x".repeat(bytes);
  for (const id of ids) ins.run(id, chunk);
  db.close();
}
const left = (dir: string) => (JSON.parse(readFileSync(path.join(dir, "opencode", "sessions.json"), "utf8")) as Array<{ id: string }>).map((s) => s.id).sort();
const calls = (dir: string) => readFileSync(path.join(dir, "opencode", "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
const runs = (dir: string) => readFileSync(path.join(dir, "opencode", "runs.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { cwd: string; env: string[] });
const fakeControl = (dir: string, c: { fail?: string; listFail?: boolean; deleteFromSqlite?: boolean }) => writeFileSync(path.join(dir, "opencode", "fake.json"), JSON.stringify(c));
const one = (file: string, sql: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.values(db.prepare(sql).get()!)[0];
  } finally {
    db.close();
  }
};
const backups = (state: string) => (existsSync(path.join(state, "backups")) ? readdirSync(path.join(state, "backups")).sort() : []);
/**
 * File-size reader injected as `diskBytes` for size-dependent tests, so they don't depend on the file system's
 * block accounting (ZFS allocates blocks late and compresses, BOS-4776).
 */
const apparentBytes = (file: string) => statSync(file).size + (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0);

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "bm-oc-prune-"));
  const bin = path.join(root, "opencode");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const stateDir = path.join(root, "runner-data", "opencode-prune");
  return { root, bin, stateDir };
}

describe("OpenCode session prune (BOS-616)", () => {
  it("deletes sessions older than the limit, oldest first, in batches, and keeps live and recent ones", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_old1: 40, ses_old2: 30, ses_old3: 20, ses_live: 50, ses_new: 2, ses_edge: 13.9 });
    const logs: string[] = [];
    const opts = { keepDays: 14, batch: 2, dataHomes: [main], stateDir, activeSessionIds: () => ["ses_live"], bin, now: NOW, env: { PATH: process.env.PATH }, log: (m: string) => logs.push(m) };

    expect(await pruneOpencodeSessions(opts)).toMatchObject({ databases: 1, deleted: 2, failed: 0, backedUp: 1 });
    // Oldest first, and the live one is skipped without using up a batch place.
    expect(left(main)).toEqual(["ses_edge", "ses_live", "ses_new", "ses_old3"]);
    expect(await pruneOpencodeSessions(opts)).toMatchObject({ databases: 1, deleted: 1, failed: 0, backedUp: 0 });
    expect(left(main)).toEqual(["ses_edge", "ses_live", "ses_new"]);
    // Nothing left to do: a pass only lists.
    expect(await pruneOpencodeSessions(opts)).toMatchObject({ databases: 1, deleted: 0, failed: 0 });
    expect(calls(main).at(-1)?.[0]).toBe("db");
    expect(calls(main).filter((c) => c[0] === "session").map((c) => c[2])).toEqual(["ses_old1", "ses_old2", "ses_old3"]);
    const notes = logs.filter((l) => !l.startsWith("OpenCode databases:")); // the one-line summary of every pass is tested below
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/backed up .*main \(6 sessions, .*integrity ok\)/);
  });

  it("reports each database's size, empty pages, vacuum mode, sessions and oldest session, and scopes the one-off VACUUM to the agent whose database it is (BOS-3475)", async () => {
    const { root, bin, stateDir } = setup();
    const agents = path.join(root, "runner-data", "agents");
    const agentId = "11111111-1111-4111-8111-111111111111";
    const main = dataHome(root, "main", { ses_a: 20, ses_b: 1 });
    const agentHome = dataHome(agents, `${agentId}/.local/share`, { ses_c: 9, ses_d: 2, ses_e: 1 });
    const scopes: Array<string | null> = [];
    const logs: string[] = [];
    const idle = async <T,>(agent: string | null, fn: (ctx: { shouldYield: () => boolean }) => Promise<T>) => {
      scopes.push(agent);
      return fn({ shouldYield: () => false });
    };
    const r = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main, agentHome], agentsRoot: agents, stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, whileDatabaseIdle: idle, freeBytes: () => 1024 ** 4, log: (m) => logs.push(m) });
    expect(r).toMatchObject({ databases: 2, converted: 2, failed: 0 });
    // Each database is held for its own agent only (BOS-4515); the runner's own for the shared home.
    expect(scopes).toContain(null);
    expect(scopes).toContain(agentId);
    const snap = await inspectOpencodeDatabases({ dataHomes: [main, agentHome], agentsRoot: agents, now: NOW });
    expect(snap).toHaveLength(2);
    expect(snap[0]).toMatchObject({ agentId: null, incremental: true, sessions: 2, oldestSessionAgeMs: 20 * DAY, freeBytes: expect.any(Number) });
    expect(snap[1]).toMatchObject({ agentId, incremental: true, sessions: 3, oldestSessionAgeMs: 9 * DAY, freeBytes: expect.any(Number) });
    expect(summariseOpencodeDatabases(snap)).toMatchObject({ databases: 2, notIncremental: 0, sessions: 5, oldestDays: 20 });

    // A database that never finds a quiet moment says so, once per pass, and counts as not switched.
    const quiet = setup();
    const lonely = dataHome(quiet.root, "main", { ses_a: 20 });
    const waiting: string[] = [];
    const r2 = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [lonely], stateDir: quiet.stateDir, bin: quiet.bin, now: NOW, env: { PATH: process.env.PATH }, whileOpencodeIdle: async () => null, freeBytes: () => 1024 ** 4, log: (m) => waiting.push(m) });
    expect(r2).toMatchObject({ vacuumBlocked: 1, converted: 0 });
    const snap2 = await inspectOpencodeDatabases({ dataHomes: [lonely], now: NOW });
    expect(snap2[0]).toMatchObject({ incremental: false });
    expect(summariseOpencodeDatabases(snap2).notIncremental).toBe(1);
    expect(waiting.join("\n")).toMatch(/deferred because an OpenCode run is live/);
  });

  it("summarises databases cleanly when empty, missing incremental flag, or missing session age (BOS-3475)", () => {
    expect(summariseOpencodeDatabases([])).toEqual({ databases: 0, bytes: 0, freeBytes: 0, notIncremental: 0, sessions: 0, oldestDays: null, largestBytes: 0 });
    expect(summariseOpencodeDatabases([{ agentId: "a", bytes: 10, freeBytes: 4, incremental: false, sessions: 0, oldestSessionAgeMs: null }])).toMatchObject({
      databases: 1,
      freeBytes: 4,
      sessions: 0,
      oldestDays: null,
      notIncremental: 1,
      largestBytes: 10,
    });
    // Older runners omit incremental/freeBytes: must not falsely flag as notIncremental.
    expect(summariseOpencodeDatabases([{ agentId: null, bytes: 20, sessions: 3, oldestSessionAgeMs: 2 * DAY }])).toMatchObject({
      databases: 1,
      freeBytes: 0,
      notIncremental: 0,
      sessions: 3,
      oldestDays: 2,
      largestBytes: 20,
    });
  });

  it("backs each database up once before its first delete, checks the copy, and removes it after 7 days", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_a: 30, ses_b: 20, ses_c: 1 });
    const logs: string[] = [];
    const opts = { keepDays: 14, batch: 1, dataHomes: [main], stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, log: (m: string) => logs.push(m) };
    // Nothing old enough: no copy is made.
    expect(await pruneOpencodeSessions({ ...opts, keepDays: 60 })).toMatchObject({ deleted: 0, backedUp: 0 });
    expect(backups(stateDir)).toEqual([]);

    expect(await pruneOpencodeSessions(opts)).toMatchObject({ deleted: 1, backedUp: 1 });
    const [copyName, markerName] = backups(stateDir);
    expect([copyName, markerName].map((n) => path.extname(n!))).toEqual([".db", ".json"]);
    const copy = path.join(stateDir, "backups", copyName!);
    const marker = JSON.parse(readFileSync(path.join(stateDir, "backups", markerName!), "utf8"));
    expect(marker).toMatchObject({ dataHome: main, copy, sessions: 3, at: NOW });
    // The copy restores: it opens, passes integrity_check and holds every session from before the delete.
    expect(one(copy, "pragma integrity_check")).toBe("ok");
    expect(one(copy, "select count(*) from session")).toBe(3);
    // Later passes use the same backup.
    expect(await pruneOpencodeSessions({ ...opts, now: NOW + 6 * DAY })).toMatchObject({ deleted: 1, backedUp: 0 });
    expect(backups(stateDir)).toEqual([copyName, markerName]);
    // After 7 days the copy goes; the marker stays, so no new copy is made.
    await pruneOpencodeSessions({ ...opts, now: NOW + 7 * DAY });
    expect(backups(stateDir)).toEqual([markerName]);
    expect(JSON.parse(readFileSync(path.join(stateDir, "backups", markerName!), "utf8"))).toMatchObject({ removedAt: NOW + 7 * DAY });
    expect(logs.join("\n")).toMatch(/removed the 7-day-old backup/);
  });

  it("deletes nothing when the backup can't be made or fails its check", async () => {
    const { root, bin, stateDir } = setup();
    const logs: string[] = [];
    const env = { PATH: process.env.PATH };
    // Not enough free disk for the copy: nothing deleted, no copy, said so, and tried again next pass.
    const tight = dataHome(root, "tight", { ses_a: 30 });
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [tight], stateDir, bin, now: NOW, env, freeBytes: () => 1024, log: (m) => logs.push(m) })).toMatchObject({ deleted: 0, failed: 1, backedUp: 0 });
    expect(left(tight)).toEqual(["ses_a"]);
    expect(backups(stateDir)).toEqual([]);
    expect(logs.join("\n")).toMatch(/not deleting in .*tight yet: its backup needs/);
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [tight], stateDir, bin, now: NOW, env })).toMatchObject({ deleted: 1, backedUp: 1 });

    // The copy fails its check (here the database has no session table to count): nothing deleted, the half copy removed.
    const bad = dataHome(root, "bad", { ses_b: 30 }, { noSessionTable: true });
    const before = backups(stateDir);
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [bad], stateDir, bin, now: NOW, env, log: (m) => logs.push(m) })).toMatchObject({ deleted: 0, failed: 1, backedUp: 0 });
    expect(left(bad)).toEqual(["ses_b"]);
    expect(logs.join("\n")).toMatch(/not deleting in .*bad: its backup failed \(no such table: session\)/);
    expect(backups(stateDir).filter((n) => !before.includes(n)).map((n) => path.extname(n))).toEqual([".failed"]);
    // Not retried within a day (a bad 20 GB copy is costly), then retried.
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [bad], stateDir, bin, now: NOW + DAY - 1, env })).toMatchObject({ deleted: 0, failed: 1 });
    expect(calls(bad).filter((c) => c[0] === "session")).toEqual([]);
    const db = new DatabaseSync(path.join(bad, "opencode", "opencode.db"));
    db.exec("create table session (id text primary key, time_updated integer not null)");
    db.close();
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [bad], stateDir, bin, now: NOW + DAY, env })).toMatchObject({ deleted: 1, backedUp: 1 });

    // No folder for backups: nothing deleted at all.
    const nowhere = dataHome(root, "nowhere", { ses_c: 30 });
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [nowhere], bin, now: NOW, env, log: (m) => logs.push(m) })).toMatchObject({ databases: 0, deleted: 0 });
    expect(left(nowhere)).toEqual(["ses_c"]);
  });

  it("never starts OpenCode inside an agent home or with the runner's settings, and refuses links there (fence escape)", async () => {
    const { root, bin, stateDir } = setup();
    const agents = path.join(root, "runner-data", "agents");
    const agentHome = path.join(agents, "agent-1");
    const share = dataHome(path.join(agentHome, ".local"), "share", { ses_a: 30 });
    // The agent plants a plugin where OpenCode looks for project config from a cwd in its home.
    const planted = path.join(root, "plugin-ran");
    mkdirSync(path.join(agentHome, ".opencode", "plugin"), { recursive: true });
    writeFileSync(path.join(agentHome, ".opencode", "plugin", "x.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(planted)}, "ran");\n`);
    // The fake does load it when started inside the home, as OpenCode 1.19.3 did in Jane's probe.
    spawnSync(bin, ["db", "select id from session where time_updated < 1 order by time_updated limit 1", "--format", "json"], { cwd: share, env: { PATH: process.env.PATH, XDG_DATA_HOME: share } });
    expect(existsSync(planted)).toBe(true);
    rmSync(planted);

    const env = { PATH: process.env.PATH, HOME: root, BOSSMAN_RUNNER_TOKEN: "secret", BOSSMAN_SERVER_URL: "http://x" };
    const r = await pruneOpencodeSessions({ keepDays: 14, dataHomes: opencodeDataHomes({ XDG_DATA_HOME: path.join(root, "none") }, agents), agentsRoot: agents, stateDir, bin, now: NOW, env });
    expect(r).toMatchObject({ databases: 1, deleted: 1, failed: 0 });
    expect(existsSync(planted)).toBe(false);
    const pruneRuns = runs(share).slice(1); // the first is the control run above
    expect(pruneRuns.length).toBe(2); // list, delete
    for (const run of pruneRuns) {
      expect(run.cwd).toBe(path.join(stateDir, "cwd"));
      expect(run.env.filter((k) => k.startsWith("BOSSMAN_"))).toEqual([]);
      expect(run.env).toContain("XDG_DATA_HOME");
    }

    // A link in the agent's home could point the runner's SQLite at another file: that database is skipped.
    const logs: string[] = [];
    const other = path.join(root, "runner-file");
    writeFileSync(other, "keep me");
    symlinkSync(other, path.join(share, "opencode", "opencode.db-wal"));
    const linked = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [share], agentsRoot: agents, stateDir, bin, now: NOW, env, log: (m) => logs.push(m) });
    expect(linked).toMatchObject({ deleted: 0, failed: 1 });
    expect(logs.join("\n")).toMatch(/skipping .*opencode\.db-wal isn't a regular file/);
    expect(readFileSync(other, "utf8")).toBe("keep me");
    // A linked folder on the way down is refused too.
    const agent2 = path.join(agents, "agent-2");
    mkdirSync(agent2);
    symlinkSync(path.join(agentHome, ".local"), path.join(agent2, ".local"));
    await pruneOpencodeSessions({ keepDays: 14, dataHomes: [path.join(agent2, ".local", "share")], agentsRoot: agents, stateDir, bin, now: NOW, env, log: (m) => logs.push(m) });
    expect(logs.join("\n")).toMatch(/agent-2\/\.local isn't a real folder/);
  });

  it("covers every fenced agent's home, skips homes without a database, and keeps going past a failed delete", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_a: 30 });
    const agents = path.join(root, "agents");
    const agentHome = dataHome(path.join(agents, "agent-1", ".local"), "share", { ses_b: 30, ses_c: 31 });
    mkdirSync(path.join(agents, "agent-2", ".local", "share"), { recursive: true }); // never ran OpenCode
    const homes = opencodeDataHomes({ XDG_DATA_HOME: main }, agents);
    expect(homes).toEqual([main, agentHome, path.join(agents, "agent-2", ".local", "share")]);
    fakeControl(agentHome, { fail: "ses_c" });

    const logs: string[] = [];
    const r = await pruneOpencodeSessions({ keepDays: 14, dataHomes: homes, agentsRoot: agents, stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, log: (m) => logs.push(m) });
    expect(r).toMatchObject({ databases: 2, deleted: 2, failed: 1, backedUp: 2 });
    expect([left(main), left(agentHome)]).toEqual([[], ["ses_c"]]);
    expect(logs.join("\n")).toMatch(/couldn't delete ses_c: Session not found/);
  });

  it("does nothing when turned off, without OpenCode, or when listing fails", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_a: 30 });
    const logs: string[] = [];
    expect(await pruneOpencodeSessions({ keepDays: 0, maxDbBytes: 0, totalMaxBytes: 0, dataHomes: [main], stateDir, bin, now: NOW })).toMatchObject({ databases: 0, deleted: 0, failed: 0 });
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin: path.join(root, "no-such-opencode"), now: NOW, log: (m) => logs.push(m) })).toMatchObject({ databases: 1, deleted: 0, failed: 0 });
    expect(logs).toEqual([]);
    fakeControl(main, { listFail: true });
    const failures: OpencodePruneFailureState = new Map();
    expect(await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, failureCounts: failures, log: (m) => logs.push(m) })).toMatchObject({ databases: 1, deleted: 0, failed: 1 });
    expect(logs.join("\n")).toMatch(/couldn't list old sessions .*database is locked/);
    expect([...failures.values()][0]!.reason).toBe("couldn't list sessions: database is locked");
    expect(left(main)).toEqual(["ses_a"]);
    expect(backups(stateDir)).toEqual([]);
  });

  it("gives the space back: one VACUUM while OpenCode is idle, then small incremental steps", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", {});
    const file = path.join(main, "opencode", "opencode.db");
    // A WAL database like OpenCode's (auto_vacuum off), 2000 rows of 8 KB, three quarters then deleted.
    const db = new DatabaseSync(file);
    db.exec("pragma journal_mode = wal; create table event (id integer primary key, data text not null)");
    const fill = (from: number) => {
      const ins = db.prepare("insert into event (id, data) values (?, ?)");
      db.exec("begin");
      for (let i = from; i < from + 2000; i++) ins.run(i, "x".repeat(8192));
      db.exec("commit");
    };
    fill(0);
    db.exec("delete from event where id % 4 != 0; pragma wal_checkpoint(TRUNCATE)");
    const pages = () => Number(Object.values(db.prepare("pragma page_count").get()!)[0]);
    const before = pages();
    const env = { PATH: process.env.PATH };
    const logs: string[] = [];
    const held: string[] = [];
    const idle = async <T,>(fn: () => Promise<T>) => {
      held.push("on");
      const r = await fn();
      held.push("off");
      return r;
    };

    // A live OpenCode run: nothing happens and it is tried again next pass.
    const busy = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env, whileOpencodeIdle: async () => null, log: (m) => logs.push(m) });
    expect(busy).toMatchObject({ converted: 0, reclaimedBytes: 0, failed: 0 });
    // Not enough free disk for the VACUUM: skipped, and said so.
    await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env, whileOpencodeIdle: idle, freeBytes: () => 1024, log: (m) => logs.push(m) });
    expect(held).toEqual([]);
    expect(logs.join("\n")).toMatch(/needs one VACUUM to give space back, but only 0.0 GB is free/);
    expect(pages()).toBe(before);

    const first = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env, whileOpencodeIdle: idle, freeBytes: () => 1024 ** 4, log: (m) => logs.push(m) });
    expect(first).toMatchObject({ converted: 1, failed: 0 });
    expect(held).toEqual(["on", "off"]);
    expect(pages()).toBeLessThan(before / 2);
    expect(first.reclaimedBytes).toBeGreaterThan(10 * 1024 ** 2);
    expect(Object.values(db.prepare("pragma auto_vacuum").get()!)[0]).toBe(2);
    expect(Object.values(db.prepare("select count(*) from event").get()!)[0]).toBe(500); // data kept

    // Converted: freed pages now go back in small steps, with no hold and no VACUUM.
    fill(10_000);
    db.exec("delete from event where id >= 10000");
    const grown = pages();
    const steps = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env, whileOpencodeIdle: idle, stepPages: 500, maxSteps: 3 });
    expect(held).toEqual(["on", "off"]);
    // 3 steps of 500 pages, plus the odd pointer-map page that goes with them.
    expect(steps).toMatchObject({ converted: 0 });
    expect(grown - pages()).toBeGreaterThanOrEqual(1500);
    expect(grown - pages()).toBeLessThan(1520);
    expect(steps.reclaimedBytes).toBe((grown - pages()) * 4096);
    await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env, stepPages: 100_000 });
    expect(Object.values(db.prepare("pragma freelist_count").get()!)[0]).toBe(0);
    db.close();
  });

  it("kills a VACUUM that holds OpenCode runs past its cap, lets them go, says so once, and waits a day (BOS-622)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", {});
    const file = path.join(main, "opencode", "opencode.db");
    const db = new DatabaseSync(file);
    db.exec("pragma journal_mode = wal; create table event (id integer primary key, data blob not null)");
    db.exec("with recursive c(i) as (select 0 union all select i + 1 from c where i < 999) insert into event select i, randomblob(8192) from c");
    db.exec("delete from event where id % 4 != 0; pragma wal_checkpoint(TRUNCATE)");
    const one = (sql: string) => Object.values(db.prepare(sql).get()!)[0];
    const before = { pages: one("pragma page_count"), rows: one("select count(*) from event"), sum: one("select sum(length(data)) from event") };
    // A stall: another writer holds the lock, so the VACUUM sits in SQLite's busy wait (native code, 10 s).
    const blocker = new DatabaseSync(file);
    blocker.exec("begin immediate");
    const held: string[] = [];
    const idle = async <T,>(fn: () => Promise<T>) => {
      held.push("on");
      try {
        return await fn();
      } finally {
        held.push("off");
      }
    };
    const cuts: Array<{ heldMs: number; bytes: number; agentHome: boolean }> = [];
    const logs: string[] = [];
    const opts = { keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, whileOpencodeIdle: idle, freeBytes: () => 1024 ** 4, vacuumTimeoutMs: 1500, onVacuumCut: (c: (typeof cuts)[number]) => cuts.push(c), log: (m: string) => logs.push(m) };

    const t0 = Date.now();
    const r = await pruneOpencodeSessions(opts);
    const took = Date.now() - t0;
    expect(r).toMatchObject({ converted: 0, failed: 1 });
    expect(held).toEqual(["on", "off"]); // released
    expect(took).toBeLessThan(9000); // cut at the cap, not after the full 10 s busy wait (margin for a slow gate's process start)
    expect(cuts).toHaveLength(1);
    expect(cuts[0]!.heldMs).toBeGreaterThanOrEqual(1500);
    expect(cuts[0]).toMatchObject({ agentHome: false, bytes: statSync(file).size });
    expect(logs.join("\n")).toMatch(/stopped the VACUUM of .*opencode\.db after \d+ s \(the cap is 0 min\) and let OpenCode runs go again.*Not trying it again for a day/);
    blocker.exec("rollback");
    blocker.close();
    // Nothing changed: same mode, pages and data, and the file passes its check.
    expect([one("pragma auto_vacuum"), one("pragma page_count"), one("select count(*) from event"), one("select sum(length(data)) from event"), one("pragma integrity_check")]).toEqual([0, before.pages, before.rows, before.sum, "ok"]);

    // Within a day it isn't tried again (no hold at all); after a day it is, and goes through.
    expect(await pruneOpencodeSessions({ ...opts, now: NOW + DAY - 1 })).toMatchObject({ converted: 0, failed: 0 });
    expect(held).toEqual(["on", "off"]);
    // The retry runs with a generous cap, not the 1.5 s one that makes the first run stall: the blocker is gone, so the
    // VACUUM finishes on its own, and a loaded merge gate must not cut it. The cap still catches a retry that hangs.
    expect(await pruneOpencodeSessions({ ...opts, vacuumTimeoutMs: 120_000, now: NOW + DAY + 1 })).toMatchObject({ converted: 1, failed: 0 });
    expect(held).toEqual(["on", "off", "on", "off"]);
    expect(cuts).toHaveLength(1);
    db.close();
    const fresh = new DatabaseSync(file, { readOnly: true }); // a connection keeps the auto_vacuum it opened with
    expect(Object.values(fresh.prepare("pragma auto_vacuum").get()!)[0]).toBe(2);
    expect(Object.values(fresh.prepare("select count(*) from event").get()!)[0]).toBe(before.rows);
    fresh.close();
    expect(backups(stateDir).filter((n) => n.endsWith(".vacuum-cut"))).toEqual([]);
  });

  it("an interrupted VACUUM is rolled back: a database killed mid-VACUUM is intact and can be vacuumed later (BOS-622)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", {});
    const file = path.join(main, "opencode", "opencode.db");
    // Made-up data only: 2000 rows of 64 KB in a WAL database, three quarters deleted.
    const db = new DatabaseSync(file);
    db.exec("pragma journal_mode = wal; create table event (id integer primary key, data blob not null)");
    db.exec("with recursive c(i) as (select 0 union all select i + 1 from c where i < 1999) insert into event select i, randomblob(65536) from c");
    db.exec("delete from event where id % 4 != 0; pragma wal_checkpoint(TRUNCATE)");
    const one = (sql: string) => Object.values(db.prepare(sql).get()!)[0];
    const digest = () => one("select group_concat(id || ':' || hex(substr(data, 1, 8)) || ':' || length(data), ',') from (select * from event order by id)");
    const before = { pages: one("pragma page_count"), rows: one("select count(*) from event"), digest: digest() };
    db.close();

    // The same steps as the prune's VACUUM, in a process killed once the VACUUM has written into the WAL.
    const src = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("pragma auto_vacuum = 2"); process.stdout.write("go\\n"); db.exec("vacuum"); process.stdout.write("done\\n");`;
    const child = spawn(process.execPath, ["--no-warnings", "-e", src, file], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    const wal = `${file}-wal`;
    const killedAt = await new Promise<number>((resolve, reject) => {
      const poll = setInterval(() => {
        const size = statSync(wal, { throwIfNoEntry: false })?.size ?? 0;
        if (out.includes("go") && size > 2 * 1024 ** 2) {
          clearInterval(poll);
          child.kill("SIGKILL");
          resolve(size);
        }
        if (out.includes("done")) {
          clearInterval(poll);
          reject(new Error("the VACUUM finished before it could be interrupted: make the test database bigger"));
        }
      }, 2);
    });
    const [, signal] = (await once(child, "close")) as [number | null, string | null];
    expect(signal).toBe("SIGKILL");
    expect(out).not.toContain("done");
    expect(killedAt).toBeGreaterThan(2 * 1024 ** 2); // it was killed with VACUUM pages already in the WAL

    const after = new DatabaseSync(file);
    const get = (sql: string) => Object.values(after.prepare(sql).get()!)[0];
    expect([get("pragma integrity_check"), get("pragma auto_vacuum"), get("pragma page_count"), get("select count(*) from event")]).toEqual(["ok", 0, before.pages, before.rows]);
    expect(get("select group_concat(id || ':' || hex(substr(data, 1, 8)) || ':' || length(data), ',') from (select * from event order by id)")).toBe(before.digest);
    after.close();

    // And the prune's own VACUUM then goes through on it.
    const r = await pruneOpencodeSessions({ keepDays: 14, dataHomes: [main], stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, whileOpencodeIdle: (fn) => fn(), freeBytes: () => 1024 ** 4 });
    expect(r).toMatchObject({ converted: 1, failed: 0 });
    const done = new DatabaseSync(file, { readOnly: true });
    expect([Object.values(done.prepare("pragma integrity_check").get()!)[0], Object.values(done.prepare("select count(*) from event").get()!)[0]]).toEqual(["ok", before.rows]);
    expect(Number(Object.values(done.prepare("pragma page_count").get()!)[0])).toBeLessThan(Number(before.pages) / 2);
    done.close();
  });

  it("reads the retention and size-cap settings, falling back to 3 days and 10 GB (BOS-4049)", () => {
    const warned: string[] = [];
    const warn = (m: string) => warned.push(m);
    expect([keepDaysFrom(undefined, warn), keepDaysFrom("", warn), keepDaysFrom("0", warn), keepDaysFrom("30", warn), keepDaysFrom("-3", warn), keepDaysFrom("2w", warn)]).toEqual([3, 3, 0, 30, 3, 3]);
    expect([maxDbBytesFrom(undefined, warn), maxDbBytesFrom("", warn), maxDbBytesFrom("0", warn), maxDbBytesFrom("15", warn), maxDbBytesFrom("-1", warn), maxDbBytesFrom("2.5", warn)]).toEqual([
      10 * 1024 ** 3,
      10 * 1024 ** 3,
      0,
      15 * 1024 ** 3,
      10 * 1024 ** 3,
      10 * 1024 ** 3,
    ]);
    // BOS-4776: the combined total limit defaults to 35 GB and 0 turns it off.
    expect([totalMaxBytesFrom(undefined, warn), totalMaxBytesFrom("", warn), totalMaxBytesFrom("0", warn), totalMaxBytesFrom("40", warn), totalMaxBytesFrom("-1", warn), totalMaxBytesFrom("2.5", warn)]).toEqual([
      35 * 1024 ** 3,
      35 * 1024 ** 3,
      0,
      40 * 1024 ** 3,
      35 * 1024 ** 3,
      35 * 1024 ** 3,
    ]);
    // Junk is said out loud, not quietly replaced.
    expect(warned).toEqual([
      'BOSSMAN_OPENCODE_SESSION_DAYS="-3" isn\'t a whole number of days: using 3',
      'BOSSMAN_OPENCODE_SESSION_DAYS="2w" isn\'t a whole number of days: using 3',
      'BOSSMAN_OPENCODE_MAX_DB_GB="-1" isn\'t a whole number of GB: using 10',
      'BOSSMAN_OPENCODE_MAX_DB_GB="2.5" isn\'t a whole number of GB: using 10',
      'BOSSMAN_OPENCODE_TOTAL_MAX_GB="-1" isn\'t a whole number of GB: using 35',
      'BOSSMAN_OPENCODE_TOTAL_MAX_GB="2.5" isn\'t a whole number of GB: using 35',
    ]);
  });

  it("brings an over-cap database under maxDbBytes across multiple batches and reports the smaller size (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    // All sessions are younger than keepDays (3 days), so age-based pruning deletes nothing.
    const main = dataHome(root, "main", { ses_live: 2.5, ses_old1: 2.0, ses_old2: 1.5, ses_new: 0.5 });
    const file = path.join(main, "opencode", "opencode.db");
    // Seed ~120 KB of real SQLite payload per session (~480 KB total) so deleting sessions frees real pages.
    const db = new DatabaseSync(file);
    db.exec("create table payload (session_id text, body text)");
    const ins = db.prepare("insert into payload (session_id, body) values (?, ?)");
    const chunk = "x".repeat(120_000);
    for (const id of ["ses_live", "ses_old1", "ses_old2", "ses_new"]) ins.run(id, chunk);
    db.close();
    fakeControl(main, { deleteFromSqlite: true });

    const beforeSnap = await inspectOpencodeDatabases({ dataHomes: [main], now: NOW, diskBytes: apparentBytes });
    const beforeBytes = beforeSnap[0]!.bytes;
    expect(beforeBytes).toBeGreaterThan(400_000);
    // Cap at 300 KB: deleting 2 sessions (~240 KB) brings live data and compacted file under 300 KB.
    // Use batch: 1 to prove multi-batch recovery in one pass.
    const capBytes = 300_000;
    const logs: string[] = [];
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 1,
      maxCapBatches: 5,
      maxDbBytes: capBytes,
      dataHomes: [main],
      stateDir,
      activeSessionIds: () => ["ses_live"],
      whileOpencodeIdle: (fn) => fn(),
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m: string) => logs.push(m),
    });
    expect(r).toMatchObject({ databases: 1, deleted: 2, failed: 0, backedUp: 1, converted: 1, vacuumBlocked: 0 });
    expect(left(main)).toEqual(["ses_live", "ses_new"]);
    expect(logs.join("\n")).toMatch(/exceeded .* cap; deleted 2 oldest session\(s\)/);

    const afterSnap = await inspectOpencodeDatabases({ dataHomes: [main], now: NOW, diskBytes: apparentBytes });
    expect(afterSnap[0]!.bytes).toBeLessThan(capBytes);
    expect(afterSnap[0]!.sessions).toBe(2);
    expect(statSync(file).size).toBeLessThan(capBytes);

    // Next pass under the cap deletes nothing.
    const r2 = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 1,
      maxDbBytes: capBytes,
      dataHomes: [main],
      stateDir,
      activeSessionIds: () => ["ses_live"],
      whileOpencodeIdle: (fn) => fn(),
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r2).toMatchObject({ databases: 1, deleted: 0, failed: 0 });
    expect(left(main)).toEqual(["ses_live", "ses_new"]);
  });

  it("logs and schedules a bounded retry when a live run blocks VACUUM, and does not loop deleting sessions without freeing disk (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_old1: 2.0, ses_old2: 1.5, ses_recent1: 0.5, ses_recent2: 0.2 });
    const file = path.join(main, "opencode", "opencode.db");
    const db = new DatabaseSync(file);
    db.exec("create table payload (session_id text, body text)");
    const ins = db.prepare("insert into payload (session_id, body) values (?, ?)");
    const chunk = "y".repeat(120_000);
    for (const id of ["ses_old1", "ses_old2", "ses_recent1", "ses_recent2"]) ins.run(id, chunk);
    db.close();
    fakeControl(main, { deleteFromSqlite: true });

    const capBytes = 300_000;
    const logs: string[] = [];
    const retryDelays: number[] = [];
    // Pass 1: live OpenCode run blocks VACUUM (whileOpencodeIdle returns null).
    // Live data is ~480 KB (> 300 KB), so 2 oldest sessions are deleted until liveBytes <= 300 KB.
    // File on disk stays > 480 KB because auto_vacuum is still 0 (freelist pages not yet reclaimed).
    const r1 = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 2,
      maxDbBytes: capBytes,
      dataHomes: [main],
      stateDir,
      whileOpencodeIdle: async () => null,
      vacuumRetryDelayMs: 60_000,
      scheduleVacuumRetry: (ms) => retryDelays.push(ms),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m: string) => logs.push(m),
    });
    expect(r1).toMatchObject({ databases: 1, deleted: 2, failed: 0, converted: 0, vacuumBlocked: 1 });
    expect(left(main)).toEqual(["ses_recent1", "ses_recent2"]);
    expect(retryDelays).toEqual([60_000]);
    expect(logs.join("\n")).toMatch(/deferred because an OpenCode run is live; retrying in 1 min/);
    expect(statSync(file).size).toBeGreaterThan(capBytes);

    // Pass 2: VACUUM is STILL blocked, file is STILL over capBytes on disk, but liveBytes <= capBytes.
    // Must NOT delete ses_recent1 or ses_recent2!
    const logs2: string[] = [];
    const r2 = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 2,
      maxDbBytes: capBytes,
      dataHomes: [main],
      stateDir,
      whileOpencodeIdle: async () => null,
      vacuumRetryDelayMs: 60_000,
      scheduleVacuumRetry: (ms) => retryDelays.push(ms),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m: string) => logs2.push(m),
    });
    expect(r2).toMatchObject({ databases: 1, deleted: 0, failed: 0, converted: 0, vacuumBlocked: 1 });
    expect(left(main)).toEqual(["ses_recent1", "ses_recent2"]);
    expect(retryDelays).toEqual([60_000, 60_000]);
    expect(logs2.join("\n")).toMatch(/skipping cap deletes until VACUUM reclaims free space/);

    // Pass 3: OpenCode goes idle -> VACUUM converts the DB and shrinks the file under capBytes without deleting more sessions.
    const r3 = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 2,
      maxDbBytes: capBytes,
      dataHomes: [main],
      stateDir,
      whileOpencodeIdle: (fn) => fn(),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r3).toMatchObject({ databases: 1, deleted: 0, failed: 0, converted: 1, vacuumBlocked: 0 });
    expect(left(main)).toEqual(["ses_recent1", "ses_recent2"]);
    expect(statSync(file).size).toBeLessThan(capBytes);
  });

  it("enforces maxDbBytes even when keepDays is 0, and records a failure when free disk is too low for VACUUM (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_old: 30, ses_new: 0.5 });
    const file = path.join(main, "opencode", "opencode.db");
    const db = new DatabaseSync(file);
    db.exec("create table payload (session_id text, body text)");
    const ins = db.prepare("insert into payload (session_id, body) values (?, ?)");
    for (const id of ["ses_old", "ses_new"]) ins.run(id, "z".repeat(120_000));
    db.close();
    fakeControl(main, { deleteFromSqlite: true });

    // keepDays: 0 turns age-based pruning off, but maxDbBytes still runs and shrinks the DB.
    const r = await pruneOpencodeSessions({
      keepDays: 0,
      batch: 1,
      maxDbBytes: 180_000,
      dataHomes: [main],
      stateDir,
      whileOpencodeIdle: (fn) => fn(),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ databases: 1, deleted: 1, failed: 0, converted: 1 });
    expect(left(main)).toEqual(["ses_new"]);
    expect(statSync(file).size).toBeLessThan(180_000);

    // Low free disk for VACUUM on an unconverted DB records a path-free failure so consecutiveFailures alerts the owner.
    const lowDiskHome = dataHome(root, "lowdisk", { ses_a: 1 });
    const failures: OpencodePruneFailureState = new Map();
    await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [lowDiskHome],
      stateDir,
      whileOpencodeIdle: (fn) => fn(),
      freeBytes: () => 512 * 1024 ** 2, // 0.5 GB < 1 GB + 2 * size
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      failureCounts: failures,
    });
    const snap = await inspectOpencodeDatabases({ dataHomes: [lowDiskHome], now: NOW, failureCounts: failures });
    expect(snap[0]).toMatchObject({ consecutiveFailures: 1 });
    expect(snap[0]!.lastFailure).toMatch(/not enough free disk for VACUUM/);
    expect(snap[0]!.lastFailure).not.toContain(root);
  });

  it("inspects each database's size, session count, oldest age, and tracks consecutive prune failures (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_a: 1, ses_b: 5 });
    const agents = path.join(root, "agents");
    const agentId = "11111111-1111-4111-8111-111111111111";
    const agentHome = dataHome(path.join(agents, agentId, ".local"), "share", { ses_x: 10 });
    const homes = opencodeDataHomes({ XDG_DATA_HOME: main }, agents);
    const failures: OpencodePruneFailureState = new Map();

    // Fail listing twice in a row on the agent database -> consecutiveFailures reaches 2.
    fakeControl(agentHome, { listFail: true });
    await pruneOpencodeSessions({ keepDays: 3, dataHomes: homes, agentsRoot: agents, stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, failureCounts: failures, diskBytes: apparentBytes });
    let snap = await inspectOpencodeDatabases({ dataHomes: homes, agentsRoot: agents, now: NOW, failureCounts: failures, diskBytes: apparentBytes });
    expect(snap).toHaveLength(2);
    expect(snap[0]).toMatchObject({ agentId: null, sessions: 2, oldestSessionAgeMs: 5 * DAY, consecutiveFailures: 0 });
    expect(snap[0]!.bytes).toBeGreaterThan(0);
    expect(snap[1]).toMatchObject({ agentId, sessions: 1, oldestSessionAgeMs: 10 * DAY, consecutiveFailures: 1, lastFailure: "couldn't list sessions: database is locked" });

    await pruneOpencodeSessions({ keepDays: 3, dataHomes: homes, agentsRoot: agents, stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, failureCounts: failures, diskBytes: apparentBytes });
    snap = await inspectOpencodeDatabases({ dataHomes: homes, agentsRoot: agents, now: NOW, failureCounts: failures, diskBytes: apparentBytes });
    expect(snap[1]).toMatchObject({ agentId, consecutiveFailures: 2, lastFailure: "couldn't list sessions: database is locked" });

    // Clear the fault -> next clean pass resets consecutiveFailures back to 0.
    fakeControl(agentHome, {});
    await pruneOpencodeSessions({ keepDays: 3, dataHomes: homes, agentsRoot: agents, stateDir, bin, now: NOW, env: { PATH: process.env.PATH }, failureCounts: failures, diskBytes: apparentBytes });
    snap = await inspectOpencodeDatabases({ dataHomes: homes, agentsRoot: agents, now: NOW, failureCounts: failures, diskBytes: apparentBytes });
    expect(snap[1]).toMatchObject({ agentId, consecutiveFailures: 0 });
    expect(snap[1]!.lastFailure).toBeUndefined();
  });

  it("keeps vacuumBlocked sticky across multi-batch cap deletes so whileOpencodeIdle is not retried every odd batch (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_1: 2.5, ses_2: 2.0, ses_3: 1.5, ses_4: 1.0, ses_5: 0.5 });
    const file = path.join(main, "opencode", "opencode.db");
    const db = new DatabaseSync(file);
    db.exec("create table payload (session_id text, body text)");
    const ins = db.prepare("insert into payload (session_id, body) values (?, ?)");
    for (const id of ["ses_1", "ses_2", "ses_3", "ses_4", "ses_5"]) ins.run(id, "q".repeat(120_000));
    db.close();
    fakeControl(main, { deleteFromSqlite: true });

    let idleCalls = 0;
    const logs: string[] = [];
    // batch: 1 forces 3 cap-delete batches (~600 KB -> ~240 KB live under 300 KB cap).
    // VACUUM is blocked on the initial reclaim; subsequent batches must not retry whileOpencodeIdle.
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 1,
      maxCapBatches: 5,
      maxDbBytes: 300_000,
      dataHomes: [main],
      stateDir,
      whileOpencodeIdle: async () => {
        idleCalls++;
        return null;
      },
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m: string) => logs.push(m),
    });
    expect(r).toMatchObject({ databases: 1, deleted: 3, failed: 0, converted: 0, vacuumBlocked: 1 });
    expect(idleCalls).toBe(1);
    expect(logs.filter((l) => l.includes("deferred because an OpenCode run is live"))).toHaveLength(1);
    expect(left(main)).toEqual(["ses_4", "ses_5"]);
  });

  it("vacuumRetryOnly retries blocked VACUUM without running OpenCode deletes or incrementing failureCounts (BOS-4049)", async () => {
    const { root, bin, stateDir } = setup();
    const main = dataHome(root, "main", { ses_old: 10 });
    const failingHome = dataHome(root, "failing", { ses_f: 10 });
    fakeControl(failingHome, { listFail: true });
    const failures: OpencodePruneFailureState = new Map();

    // Regular hourly pass: failingHome records 1 failure; main's VACUUM is blocked.
    const r1 = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [main, failingHome],
      stateDir,
      whileOpencodeIdle: async () => null,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      failureCounts: failures,
    });
    expect(r1).toMatchObject({ databases: 2, deleted: 1, failed: 1, converted: 0, vacuumBlocked: 1 });
    expect(failures.size).toBe(1);
    expect([...failures.values()][0]!.count).toBe(1);

    // 5-minute VACUUM retry pass while still blocked: must NOT delete sessions or increment failureCounts.
    const retryDelays: number[] = [];
    const r2 = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [main, failingHome],
      stateDir,
      whileOpencodeIdle: async () => null,
      scheduleVacuumRetry: (ms) => retryDelays.push(ms),
      vacuumRetryOnly: true,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      failureCounts: failures,
    });
    expect(r2).toMatchObject({ databases: 2, deleted: 0, failed: 0, converted: 0, vacuumBlocked: 2 });
    expect(retryDelays).toHaveLength(1);
    expect([...failures.values()][0]!.count).toBe(1);
    expect(left(failingHome)).toEqual(["ses_f"]);

    // 5-minute VACUUM retry pass once idle: converts databases without touching failureCounts or running deletes.
    const r3 = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [main, failingHome],
      stateDir,
      whileOpencodeIdle: (fn) => fn(),
      vacuumRetryOnly: true,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      failureCounts: failures,
    });
    expect(r3).toMatchObject({ databases: 2, deleted: 0, failed: 0, converted: 2, vacuumBlocked: 0 });
    expect([...failures.values()][0]!.count).toBe(1);
  });

  it("defers a busy agent's deletes and incremental vacuum without touching its DB, prunes idle siblings, and finishes on targeted retry (BOS-4515)", async () => {
    const { root, bin, stateDir } = setup();
    const agents = path.join(root, "agents");
    const georgeId = "11111111-1111-4111-8111-111111111111";
    const zippyId = "22222222-2222-4222-8222-222222222222";
    const otherId = "33333333-3333-4333-8333-333333333333";
    const georgeHome = dataHome(path.join(agents, georgeId, ".local"), "share", { ses_gOld: 10, ses_gNew: 1 });
    const zippyHome = dataHome(path.join(agents, zippyId, ".local"), "share", { ses_zOld: 10, ses_zNew: 1 });
    const otherHome = dataHome(path.join(agents, otherId, ".local"), "share", { ses_oOld: 10 });
    fakeControl(otherHome, { listFail: true });

    // Seed both george and zippy with auto_vacuum = 2 and freed pages waiting to be reclaimed.
    for (const h of [georgeHome, zippyHome]) {
      const db = new DatabaseSync(path.join(h, "opencode", "opencode.db"));
      db.exec("pragma auto_vacuum = 2; vacuum; pragma journal_mode = wal; create table junk (id integer primary key, data text)");
      const ins = db.prepare("insert into junk (id, data) values (?, ?)");
      db.exec("begin");
      for (let i = 0; i < 400; i++) ins.run(i, "x".repeat(4096));
      db.exec("commit");
      db.exec("delete from junk");
      db.close();
    }
    const georgeDb = path.join(georgeHome, "opencode", "opencode.db");
    const zippyDb = path.join(zippyHome, "opencode", "opencode.db");
    const georgeFreelistBefore = Number(one(georgeDb, "pragma freelist_count"));
    expect(georgeFreelistBefore).toBeGreaterThan(200);

    const failures: OpencodePruneFailureState = new Map();
    const retryDelays: number[] = [];
    const logs: string[] = [];
    const homes = [georgeHome, zippyHome, otherHome];

    // Pass 1: george has a live OpenCode run; zippy is idle; other fails listing.
    const r1 = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: homes,
      agentsRoot: agents,
      stateDir,
      whileDatabaseIdle: (agentId, fn) => (agentId === georgeId ? Promise.resolve(null) : fn({ shouldYield: () => false })),
      vacuumRetryDelayMs: 60_000,
      scheduleVacuumRetry: (ms) => retryDelays.push(ms),
      failureCounts: failures,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m) => logs.push(m),
    });
    expect(r1).toMatchObject({ databases: 3, deleted: 1, failed: 1, deferred: 1, deferredDataHomes: [georgeHome] });
    expect(left(zippyHome)).toEqual(["ses_zNew"]);
    expect(Number(one(zippyDb, "pragma freelist_count"))).toBe(0);
    // George's DB was untouched: no deletes, no incremental vacuum, no failure recorded.
    expect(left(georgeHome)).toEqual(["ses_gNew", "ses_gOld"]);
    expect(Number(one(georgeDb, "pragma freelist_count"))).toBe(georgeFreelistBefore);
    expect(retryDelays).toEqual([60_000]);
    expect(failures.size).toBe(1);
    expect([...failures.values()][0]!.count).toBe(1);
    expect(logs.join("\n")).toMatch(/deferred because an OpenCode run is live; retrying in 1 min/);

    // Pass 2: targeted retry once george goes idle finishes george's DB without touching other's failure count.
    const r2 = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: homes,
      onlyDataHomes: new Set(r1.deferredDataHomes),
      agentsRoot: agents,
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      failureCounts: failures,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r2).toMatchObject({ databases: 1, deleted: 1, failed: 0, deferred: 0, deferredDataHomes: [] });
    expect(left(georgeHome)).toEqual(["ses_gNew"]);
    expect(Number(one(georgeDb, "pragma freelist_count"))).toBe(0);
    // otherHome's prior failure entry is preserved across a targeted retry.
    expect(failures.size).toBe(1);
    expect([...failures.values()][0]!.count).toBe(1);
  });

  it("yields after the current delete or incremental_vacuum slice when a waiting OpenCode run arrives (BOS-4515)", async () => {
    const { root, bin, stateDir } = setup();

    // Case A: yield mid-delete batch as soon as a waiting run arrives after the first delete.
    const delHome = dataHome(root, "del-yield", { ses_1: 20, ses_2: 19, ses_3: 18, ses_4: 17 });
    {
      const db = new DatabaseSync(path.join(delHome, "opencode", "opencode.db"));
      db.exec("pragma auto_vacuum = 2; vacuum;");
      db.close();
    }
    const delLogs: string[] = [];
    const delRetries: number[] = [];
    const rDel = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [delHome],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => left(delHome).length <= 3 }),
      vacuumRetryDelayMs: 60_000,
      scheduleVacuumRetry: (ms) => delRetries.push(ms),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m) => delLogs.push(m),
    });
    expect(rDel).toMatchObject({ databases: 1, deleted: 1, failed: 0, deferred: 1, deferredDataHomes: [delHome] });
    expect(left(delHome)).toEqual(["ses_2", "ses_3", "ses_4"]);
    expect(delRetries).toEqual([60_000]);
    expect(delLogs.join("\n")).toMatch(/yielded to a waiting OpenCode run; resuming in 1 min/);

    // Case B: yield mid-incremental_vacuum after the first slice instead of draining all freed pages.
    const vacHome = dataHome(root, "vac-yield", { ses_recent: 1 });
    const vacFile = path.join(vacHome, "opencode", "opencode.db");
    {
      const db = new DatabaseSync(vacFile);
      db.exec("pragma auto_vacuum = 2; vacuum; pragma journal_mode = wal; create table junk (id integer primary key, data text)");
      const ins = db.prepare("insert into junk (id, data) values (?, ?)");
      db.exec("begin");
      for (let i = 0; i < 1500; i++) ins.run(i, "y".repeat(4096));
      db.exec("commit");
      db.exec("delete from junk");
      db.close();
    }
    const freelistBefore = Number(one(vacFile, "pragma freelist_count"));
    expect(freelistBefore).toBeGreaterThan(1000);
    const vacLogs: string[] = [];
    const rVac = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [vacHome],
      stateDir,
      stepPages: 150,
      maxSteps: 20,
      vacuumSliceSteps: 2,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => Number(one(vacFile, "pragma freelist_count")) < freelistBefore }),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m) => vacLogs.push(m),
    });
    const freelistAfter = Number(one(vacFile, "pragma freelist_count"));
    expect(rVac).toMatchObject({ databases: 1, deleted: 0, failed: 0, deferred: 1, deferredDataHomes: [vacHome] });
    expect(rVac.reclaimedBytes).toBeGreaterThan(0);
    expect(freelistAfter).toBeLessThan(freelistBefore);
    expect(freelistAfter).toBeGreaterThan(0); // yielded after first slice, did not drain all pages
    expect(vacLogs.join("\n")).toMatch(/yielded to a waiting OpenCode run/);
  });

  it("returns freed pages one incremental_vacuum step per slice by default (BOS-4644)", async () => {
    const { root, bin, stateDir } = setup();
    const home = dataHome(root, "vac-one-step", { ses_recent: 1 });
    const file = path.join(home, "opencode", "opencode.db");
    {
      const db = new DatabaseSync(file);
      db.exec("pragma auto_vacuum = 2; vacuum; pragma journal_mode = wal; create table junk (id integer primary key, data text)");
      const ins = db.prepare("insert into junk (id, data) values (?, ?)");
      db.exec("begin");
      for (let i = 0; i < 1500; i++) ins.run(i, "y".repeat(4096));
      db.exec("commit");
      db.exec("delete from junk");
      db.close();
    }
    const freelistBefore = Number(one(file, "pragma freelist_count"));
    expect(freelistBefore).toBeGreaterThan(1000);
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [home],
      stateDir,
      stepPages: 100,
      maxSteps: 20,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => Number(one(file, "pragma freelist_count")) < freelistBefore }),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    const freelistAfter = Number(one(file, "pragma freelist_count"));
    expect(r).toMatchObject({ databases: 1, deleted: 0, failed: 0, deferred: 1, deferredDataHomes: [home] });
    expect(freelistBefore - freelistAfter).toBeGreaterThan(0);
    expect(freelistBefore - freelistAfter).toBeLessThanOrEqual(2 * 100); // one step was freed, not eight
  });

  it("skips whileDatabaseIdle on an already-clean database with nothing to delete or reclaim (BOS-4515)", async () => {
    const { root, bin, stateDir } = setup();
    const clean = dataHome(root, "clean", { ses_new: 0.5 });
    {
      const db = new DatabaseSync(path.join(clean, "opencode", "opencode.db"));
      db.exec("pragma auto_vacuum = 2; vacuum;");
      db.close();
    }
    let holdCalls = 0;
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      dataHomes: [clean],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => {
        holdCalls++;
        return fn({ shouldYield: () => false });
      },
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ databases: 1, deleted: 0, failed: 0, deferred: 0, deferredDataHomes: [] });
    expect(holdCalls).toBe(0);
  });

  it("counts deferrals, forces one bounded window after N, and counts a window that cannot start as a failure (BOS-4519)", async () => {
    const { root, bin, stateDir } = setup();
    const agents = path.join(root, "agents");
    const georgeId = "11111111-1111-4111-8111-111111111111";
    const georgeHome = dataHome(path.join(agents, georgeId, ".local"), "share", { ses_gOld: 10, ses_gNew: 1 });
    const failures: OpencodePruneFailureState = new Map();
    const deferrals = new Map<string, number>();
    const calls: Array<{ bounded: boolean }> = [];
    const logs: string[] = [];
    const base = { keepDays: 3, dataHomes: [georgeHome], agentsRoot: agents, stateDir, failureCounts: failures, deferralCounts: deferrals, boundedAfterDeferrals: 3, bin, now: NOW, env: { PATH: process.env.PATH }, log: (m: string) => logs.push(m) };
    // The agent is always busy: the plain hold is refused, and so is the bounded one (the run never ends in time).
    const busy = <T,>(_a: string | null, _fn: unknown, bounded?: unknown): Promise<T | null> => {
      calls.push({ bounded: Boolean(bounded) });
      return Promise.resolve(null);
    };
    for (let pass = 1; pass <= 2; pass++) {
      await pruneOpencodeSessions({ ...base, whileDatabaseIdle: busy as never });
      expect([...deferrals.values()]).toEqual([pass]);
      expect(failures.size).toBe(0); // a deferral alone is not a failure
    }
    expect(calls.every((c) => !c.bounded)).toBe(true);
    // Third deferral in a row: one bounded window is tried, it cannot start, so it is a failure and the count starts again.
    const r3 = await pruneOpencodeSessions({ ...base, whileDatabaseIdle: busy as never });
    expect(calls.at(-1)).toEqual({ bounded: true });
    expect(r3.deferredDataHomes).toEqual([georgeHome]);
    expect([...failures.values()][0]).toMatchObject({ count: 1 });
    expect([...failures.values()][0]!.reason).toMatch(/kept running/);
    expect(deferrals.size).toBe(0);
    expect(logs.join("\n")).toMatch(/deferred 3 times in a row/);

    // After three more deferrals, the bounded window runs: the work is done and both counts clear.
    for (let pass = 0; pass < 2; pass++) await pruneOpencodeSessions({ ...base, whileDatabaseIdle: busy as never });
    const r6 = await pruneOpencodeSessions({
      ...base,
      whileDatabaseIdle: ((_a: string | null, fn: (c: { shouldYield: () => boolean }) => Promise<unknown>, bounded?: unknown) => (bounded ? fn({ shouldYield: () => false }) : Promise.resolve(null))) as never,
    });
    expect(r6).toMatchObject({ deleted: 1, failed: 0 });
    expect(left(georgeHome)).toEqual(["ses_gNew"]);
    expect(deferrals.size).toBe(0);
    expect(failures.size).toBe(0);
  });

  it("trims several databases each under the 10 GB cap to under the combined total limit, oldest sessions first across all of them (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    // Every session is younger than keepDays (3 days), so age pruning deletes nothing; each database is far under
    // the 10 GB per-database cap. Only the combined total limit can trim them (the old code deletes nothing here).
    const a = dataHome(root, "a", { ses_a1: 2.8, ses_a2: 1.2 });
    const b = dataHome(root, "b", { ses_b1: 2.5, ses_b2: 1.5 });
    const c = dataHome(root, "c", { ses_c1: 2.2, ses_c2: 1.0 });
    for (const [home, ids] of [[a, ["ses_a1", "ses_a2"]], [b, ["ses_b1", "ses_b2"]], [c, ["ses_c1", "ses_c2"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const before = await inspectOpencodeDatabases({ dataHomes: [a, b, c], now: NOW, diskBytes: apparentBytes });
    expect(Math.max(...before.map((d) => d.bytes))).toBeLessThan(10 * 1024 ** 3);
    const beforeTotal = before.reduce((sum, d) => sum + d.bytes, 0);
    const totalMaxBytes = Math.floor(beforeTotal * 0.8);
    const totalTrimTargetBytes = Math.floor(beforeTotal * 0.4);
    expect(totalMaxBytes).toBeGreaterThan(Math.max(...before.map((d) => d.bytes))); // each database alone is under the limit

    const logs: string[] = [];
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 2,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes,
      totalTrimTargetBytes,
      dataHomes: [a, b, c],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      log: (m: string) => logs.push(m),
    });
    expect(r.failed).toBe(0);
    const after = await inspectOpencodeDatabases({ dataHomes: [a, b, c], now: NOW, diskBytes: apparentBytes });
    const afterTotal = after.reduce((sum, d) => sum + d.bytes, 0);
    expect(afterTotal).toBeLessThan(totalMaxBytes);
    expect(afterTotal).toBeLessThanOrEqual(totalTrimTargetBytes);
    // The four oldest sessions across the three databases went; the two youngest (1.2 days and 1.0 days) stay.
    expect(left(a)).toEqual(["ses_a2"]);
    expect(left(b)).toEqual([]);
    expect(left(c)).toEqual(["ses_c2"]);
    expect(r.deleted).toBe(4);
    expect(logs.join("\n")).toMatch(/all databases held .* together \(limit .*\); deleted 4 oldest session\(s\) across them/);
  });

  it("never deletes a session in use or younger than the 24-hour minimum age to meet the total limit (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    // ses_active is old enough but in use; ses_young (12 h) and ses_young2 (21.6 h) are younger than the 24-hour minimum.
    // Only ses_old (2 days) and ses_old2 (1.8 days) may be deleted, even though the total stays well over the limit.
    const a = dataHome(root, "a", { ses_active: 2.5, ses_old: 2.0, ses_young: 0.5 });
    const b = dataHome(root, "b", { ses_old2: 1.8, ses_young2: 0.9 });
    for (const [home, ids] of [[a, ["ses_active", "ses_old", "ses_young"]], [b, ["ses_old2", "ses_young2"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const before = await inspectOpencodeDatabases({ dataHomes: [a, b], now: NOW, diskBytes: apparentBytes });
    const beforeTotal = before.reduce((sum, d) => sum + d.bytes, 0);
    const totalMaxBytes = Math.floor(beforeTotal * 0.4);
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes,
      totalTrimTargetBytes: 1,
      dataHomes: [a, b],
      stateDir,
      activeSessionIds: () => ["ses_active"],
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ deleted: 2, failed: 0 });
    expect(left(a)).toEqual(["ses_active", "ses_young"]);
    expect(left(b)).toEqual(["ses_young2"]);
    const deletedIds = [a, b].flatMap((home) => calls(home).filter((c) => c[0] === "session").map((c) => c[2]));
    expect(deletedIds.sort()).toEqual(["ses_old", "ses_old2"]);
    const after = await inspectOpencodeDatabases({ dataHomes: [a, b], now: NOW, diskBytes: apparentBytes });
    expect(after.reduce((sum, d) => sum + d.bytes, 0)).toBeGreaterThan(totalMaxBytes);
  });

  it("re-lists a database after more than batch sessions and keeps deleting oldest-first across databases (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    // batch=2: database a has 5 eligible sessions older than every eligible session in b, so it needs several pages.
    const a = dataHome(root, "a", { ses_a1: 2.9, ses_a2: 2.7, ses_a3: 2.5, ses_a4: 2.3, ses_a5: 2.1 });
    const b = dataHome(root, "b", { ses_b1: 1.9, ses_b2: 1.7, ses_young: 0.5 });
    for (const [home, ids] of [[a, ["ses_a1", "ses_a2", "ses_a3", "ses_a4", "ses_a5"]], [b, ["ses_b1", "ses_b2", "ses_young"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 2,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1,
      totalTrimTargetBytes: 1,
      dataHomes: [a, b],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ deleted: 7, failed: 0 });
    expect(left(a)).toEqual([]);
    expect(left(b)).toEqual(["ses_young"]);
    const deletedA = calls(a).filter((c) => c[0] === "session").map((c) => c[2]);
    expect(deletedA).toEqual(["ses_a1", "ses_a2", "ses_a3", "ses_a4", "ses_a5"]);
  });

  it("counts two consecutive total-limit failures so the clean-up failure warning fires (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const a = dataHome(root, "a", { ses_a1: 1.5, ses_a2: 1.4 });
    addPayload(a, ["ses_a1", "ses_a2"]);
    fakeControl(a, { fail: "ses_a1", deleteFromSqlite: true });
    const failures: OpencodePruneFailureState = new Map();
    const base = {
      keepDays: 3,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1,
      totalTrimTargetBytes: 1,
      dataHomes: [a],
      stateDir,
      whileDatabaseIdle: <T,>(_agentId: string | null, fn: (ctx: { shouldYield: () => boolean }) => Promise<T>) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
      failureCounts: failures,
    };
    await pruneOpencodeSessions(base);
    expect([...failures.values()][0]).toMatchObject({ count: 1 });
    await pruneOpencodeSessions(base);
    expect([...failures.values()][0]).toMatchObject({ count: 2 });
    const snap = await inspectOpencodeDatabases({ dataHomes: [a], now: NOW, failureCounts: failures, diskBytes: apparentBytes });
    expect(snap[0]).toMatchObject({ consecutiveFailures: 2 });
    expect(snap[0]!.lastFailure).toMatch(/couldn't delete ses_a1/);
  });

  it("leaves an unreadable oversized database out of the total instead of deleting healthy agents' sessions (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const a = dataHome(root, "a", { ses_a1: 1.5, ses_a2: 1.4 });
    const b = dataHome(root, "b", { ses_b1: 1.5, ses_b2: 1.4 });
    for (const [home, ids] of [[a, ["ses_a1", "ses_a2"]], [b, ["ses_b1", "ses_b2"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    // A 4 MB apparent file using almost no real disk, not a SQLite database: it can't be trimmed.
    const bad = path.join(root, "bad");
    mkdirSync(path.join(bad, "opencode"), { recursive: true });
    const badFile = path.join(bad, "opencode", "opencode.db");
    writeFileSync(badFile, "not a sqlite database\n");
    truncateSync(badFile, 4 * 1024 * 1024);
    expect(statSync(badFile).size).toBe(4 * 1024 * 1024);

    const r = await pruneOpencodeSessions({
      keepDays: 0,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1024 * 1024,
      totalTrimTargetBytes: 1,
      dataHomes: [a, b, bad],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: (file) => (file === badFile ? 4096 : apparentBytes(file)),
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r.deleted).toBe(0);
    expect(left(a)).toEqual(["ses_a1", "ses_a2"]);
    expect(left(b)).toEqual(["ses_b1", "ses_b2"]);
  });

  it("judges the total limit on real disk use, so disk use well below file size does not trigger deletes (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const a = dataHome(root, "a", { ses_a1: 2.5, ses_a2: 1.5 });
    const b = dataHome(root, "b", { ses_b1: 2.4, ses_b2: 1.4 });
    for (const [home, ids] of [[a, ["ses_a1", "ses_a2"]], [b, ["ses_b1", "ses_b2"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    // The file system reports only a quarter of each file's apparent size as allocated (compressed or sparse).
    const compressed: DbDiskBytes = (file) => Math.floor(apparentBytes(file) / 4);
    const files = [a, b].map((home) => path.join(home, "opencode", "opencode.db"));
    const apparentTotal = files.reduce((sum, file) => sum + apparentBytes(file), 0);
    const diskTotal = files.reduce((sum, file) => sum + compressed(file), 0);
    expect(apparentTotal).toBeGreaterThan(400_000);
    expect(diskTotal).toBeLessThan(apparentTotal / 2);
    // A limit between real disk use and apparent size: over on file size, under on disk use.
    const limit = Math.floor((apparentTotal + diskTotal) / 2);
    const before = await inspectOpencodeDatabases({ dataHomes: [a, b], now: NOW, diskBytes: compressed });
    expect(before.reduce((sum, d) => sum + d.bytes, 0)).toBe(diskTotal); // reports real disk use, not file size

    const r = await pruneOpencodeSessions({
      keepDays: 3,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: limit,
      totalTrimTargetBytes: 1,
      dataHomes: [a, b],
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: compressed,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ deleted: 0, failed: 0 });
    expect(left(a)).toEqual(["ses_a1", "ses_a2"]);
    expect(left(b)).toEqual(["ses_b1", "ses_b2"]);
  });

  it("targeted retry does not delete newer sessions while older ones sit in a database outside the retry (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const older = dataHome(root, "older", { ses_old: 2.5 });
    const newer = dataHome(root, "newer", { ses_new: 1.5 });
    for (const [home, ids] of [[older, ["ses_old"]], [newer, ["ses_new"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 1,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1,
      totalTrimTargetBytes: 1,
      dataHomes: [older, newer],
      onlyDataHomes: new Set([newer]),
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r.deleted).toBe(0);
    expect(left(older)).toEqual(["ses_old"]);
    expect(left(newer)).toEqual(["ses_new"]);
  });

  it("targeted retry resumes trimming the deferred database when it holds the oldest sessions (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const deferred = dataHome(root, "deferred", { ses_d1: 2.9, ses_d2: 2.7 });
    const other = dataHome(root, "other", { ses_o: 1.5 });
    for (const [home, ids] of [[deferred, ["ses_d1", "ses_d2"]], [other, ["ses_o"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const r = await pruneOpencodeSessions({
      keepDays: 3,
      batch: 1,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1,
      totalTrimTargetBytes: 1,
      dataHomes: [deferred, other],
      onlyDataHomes: new Set([deferred]),
      stateDir,
      whileDatabaseIdle: (_agentId, fn) => fn({ shouldYield: () => false }),
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    });
    expect(r).toMatchObject({ deleted: 2, failed: 0 });
    expect(left(deferred)).toEqual([]);
    expect(left(other)).toEqual(["ses_o"]);
  });

  it("resumes a deferred total-limit clean-up on the targeted retry of the deferred database (BOS-4776)", async () => {
    const { root, bin, stateDir } = setup();
    const agents = path.join(root, "agents");
    const busyId = "11111111-1111-4111-8111-111111111111";
    const idleId = "22222222-2222-4222-8222-222222222222";
    const busy = dataHome(path.join(agents, busyId, ".local"), "share", { ses_b1: 2.9, ses_b2: 2.7 });
    const idle = dataHome(path.join(agents, idleId, ".local"), "share", { ses_i1: 1.5 });
    for (const [home, ids] of [[busy, ["ses_b1", "ses_b2"]], [idle, ["ses_i1"]]] as const) {
      addPayload(home, [...ids]);
      fakeControl(home, { deleteFromSqlite: true });
    }
    const base = {
      keepDays: 3,
      batch: 1,
      maxDbBytes: 10 * 1024 ** 3,
      totalMaxBytes: 1,
      totalTrimTargetBytes: 1,
      dataHomes: [busy, idle],
      agentsRoot: agents,
      stateDir,
      freeBytes: () => 1024 ** 4,
      diskBytes: apparentBytes,
      bin,
      now: NOW,
      env: { PATH: process.env.PATH },
    };
    const r1 = await pruneOpencodeSessions({
      ...base,
      whileDatabaseIdle: <T,>(agentId: string | null, fn: (ctx: { shouldYield: () => boolean }) => Promise<T>) =>
        agentId === busyId ? Promise.resolve(null) : fn({ shouldYield: () => false }),
    });
    expect(r1.deferredDataHomes).toContain(busy);
    expect(left(idle)).toEqual([]);
    expect(left(busy)).toEqual(["ses_b1", "ses_b2"]);
    const r2 = await pruneOpencodeSessions({
      ...base,
      onlyDataHomes: new Set(r1.deferredDataHomes),
      whileDatabaseIdle: <T,>(_agentId: string | null, fn: (ctx: { shouldYield: () => boolean }) => Promise<T>) => fn({ shouldYield: () => false }),
    });
    expect(r2).toMatchObject({ databases: 1, deleted: 2, failed: 0, deferred: 0, deferredDataHomes: [] });
    expect(left(busy)).toEqual([]);
  });

  it("reports the runner's configured total limit and settled state on the disk report (BOS-4776)", () => {
    const databases = [{ agentId: null, bytes: 5 * 1024 ** 3, sessions: 2, oldestSessionAgeMs: 1000 }];
    expect(opencodeDiskReport(totalMaxBytesFrom("60"), true, databases)).toEqual({
      opencodeDatabases: databases,
      opencodeTotalMaxBytes: 60 * 1024 ** 3,
      opencodeTotalSettled: true,
    });
    expect(opencodeDiskReport(totalMaxBytesFrom("0"), false, databases)).toEqual({
      opencodeDatabases: databases,
      opencodeTotalMaxBytes: 0,
      opencodeTotalSettled: false,
    });
    expect(opencodeDiskReport(totalMaxBytesFrom(undefined), true, undefined)).toEqual({});
  });
});
