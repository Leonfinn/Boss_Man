// BOS-4041: the "moved away" mark the move guide writes into the old host's database, and what the server does with it.
// The SQL under test is the guide's own (docs/21-move-to-new-host.md), read from the file, so a changed command in the
// guide that no longer matches what the server reads fails here. The leader's behaviour on a real lock is in leader.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createLeader } from "../src/leader.js";
import { openPglite } from "../src/db/client.js";
import { databaseIdentifier, MOVED_AWAY_KEY, movedAwayReason, readMovedAwayMark, type Queryable } from "../src/services/moved-away.js";

const guide = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/21-move-to-new-host.md"), "utf8");

/** The `-c "<sql>"` of the guide's one command that mentions `needle`. */
function guideSql(needle: string): string {
  const lines = guide.split("\n").filter((l) => l.startsWith("docker compose exec -T db psql") && l.includes(needle));
  expect(lines, `the guide has exactly one psql command with "${needle}"`).toHaveLength(1);
  const m = / -c "(.*)"$/.exec(lines[0]!);
  expect(m, "the command ends with -c \"<sql>\"").not.toBeNull();
  return m![1]!;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});
async function pg() {
  const { db, close } = await openPglite();
  closers.push(close);
  const client = (db as unknown as { $client: { query: (t: string, v?: unknown[]) => Promise<{ rows: unknown[] }> } }).$client;
  const q: Queryable = { query: (text, values) => client.query(text, values) as never };
  // The guide's commands run through psql; psql and PGlite take the same single statement.
  const run = (sql: string) => client.query(sql);
  return { q, run, db };
}

describe("the mark the move guide writes", () => {
  it("makes this database refuse to lead, and the guide's clear command lifts it", async () => {
    const { q, run } = await pg();
    expect(await movedAwayReason(q)).toBeNull(); // nothing marked: leads as always
    await run(guideSql("insert into settings"));
    const mark = await readMovedAwayMark(q);
    expect(mark?.systemIdentifier).toBe(await databaseIdentifier(q));
    expect(mark?.markedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const why = await movedAwayReason(q);
    expect(why).toContain("moved away on ");
    expect(why).toContain("Clearing the mark");
    expect(guide).toContain("**Clearing the mark (rollback only).**"); // the heading the reason points to is in the guide
    expect(guide).toContain(`where key = '${MOVED_AWAY_KEY}'`);
    await run(guideSql("delete from settings"));
    expect(await movedAwayReason(q)).toBeNull();
  });

  it("is safe to run twice", async () => {
    const { q, run } = await pg();
    await run(guideSql("insert into settings"));
    await run(guideSql("insert into settings"));
    expect(await movedAwayReason(q)).not.toBeNull();
  });

  it("does not stop a database whose identifier is not the one marked: the restored copy on the new host", async () => {
    const { q, run } = await pg();
    await run(guideSql("insert into settings")); // as if it travelled into the backup
    await run(`update settings set value = jsonb_set(value, '{systemIdentifier}', '"1"') where key = 'moved_away'`);
    expect(await movedAwayReason(q)).toBeNull();
  });

  it("ignores a row that is not the shape this code writes", async () => {
    const { q, run } = await pg();
    for (const v of ["null", "\"yes\"", "{}", "{\"systemIdentifier\":\"\"}", "{\"systemIdentifier\":5}"]) {
      await run(`insert into settings (key, value) values ('moved_away', '${v}') on conflict (key) do update set value = excluded.value`);
      expect(await movedAwayReason(q), v).toBeNull();
    }
  });

  it("throws when the database cannot be read, which the leader treats as not marked", async () => {
    const broken: Queryable = { query: async () => Promise.reject(new Error("permission denied for function pg_control_system")) };
    await expect(movedAwayReason(broken)).rejects.toThrow(/pg_control_system|permission/);
  });
});

describe("startup wiring", () => {
  it("main.ts hands the mark check to the leader", () => {
    const main = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/main.ts"), "utf8");
    const start = main.indexOf("createLeader({");
    expect(start).toBeGreaterThan(-1);
    expect(main.slice(start, main.indexOf("\n});", start))).toContain("refuse: movedAwayReason,");
  });
});

describe("health and readiness show why a server is on standby", () => {
  it("/api/health and /api/ready carry standbyReason", async () => {
    const { db } = await pg();
    const reason = "this copy was moved away on 2026-11-05; it stays on standby";
    // A server that is on standby (not the "single" stand-in createLeader() gives without a database URL): what a refused copy reports.
    const leader = { ...createLeader(), role: () => "standby" as const, isLeader: () => false, standbyReason: () => reason };
    const { app } = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, leader });
    closers.push(() => app.close());
    for (const url of ["/api/health", "/api/ready"]) {
      const body = (await app.inject({ method: "GET", url })).json();
      expect([url, body.role, body.standbyReason]).toEqual([url, "standby", reason]);
    }
  });

  it("an ordinary leader reports no reason", async () => {
    const { db } = await pg();
    const { app } = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, leader: createLeader() });
    closers.push(() => app.close());
    expect((await app.inject({ method: "GET", url: "/api/ready" })).json().standbyReason ?? null).toBeNull();
  });
});
