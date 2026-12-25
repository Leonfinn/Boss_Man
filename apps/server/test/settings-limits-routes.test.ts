// BOS-1051: the settings, WIP-limit, run-limit and risk-tier routes moved out of app.ts into
// routes/settings-limits.ts. They are still owner routes registered on the owner scope, so each one
// answers 401 without a session, exactly as before the move.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { notifications, updateHolds } from "../src/db/schema.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" } as never);
  return { ...built, close, db };
}

const MOVED = [
  { method: "GET", url: "/api/risk-tiers" },
  { method: "GET", url: "/api/run-limits" },
  { method: "PUT", url: "/api/run-limits" },
  { method: "GET", url: "/api/wip-limits" },
  { method: "PUT", url: "/api/wip-limits" },
  { method: "GET", url: "/api/settings/check-queue" },
  { method: "PUT", url: "/api/settings/check-queue" },
  // BOS-1503: /api/settings/check-merged-result was removed with the legacy check mode.
  // BOS-1070: the owner's "Wait for GitHub CI" switch.
  { method: "GET", url: "/api/settings/wait-for-ci" },
  { method: "PUT", url: "/api/settings/wait-for-ci" },
  // BOS-2380: server health reads pg_stat_activity, so it is owner only.
  { method: "GET", url: "/api/data-health" },
] as const;

describe("the moved settings and limits routes are still owner only (BOS-1051)", () => {
  it("answers 401 without a session for every moved route", async () => {
    const c = (ctx = await setup());
    for (const { method, url } of MOVED) {
      const res = await c.app.inject({ method, url, ...(method === "PUT" ? { payload: {} } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json(), `${method} ${url}`).toEqual({ error: "not_signed_in" });
    }
  });
});

// BOS-4360: on 17 Dec a setting-change recreate cut off a passed merge and nothing said who asked for it or what had changed. A
// recreate the owner's own save causes now says both, in the hold's record and in the notice.
describe("saving Limits and checks that changes a runner says why it is recreated (BOS-4360)", () => {
  async function withLauncher() {
    const dir = await mkdtemp(path.join(tmpdir(), "bm-limits-"));
    await mkdir(path.join(dir, "inbox"));
    await mkdir(path.join(dir, "outbox"));
    await writeFile(path.join(dir, "key"), `${"k".repeat(43)}\n`);
    let slots = 1;
    const GB = 1024 ** 3;
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (pathname === "/checks" && init?.method === "PUT") slots = (JSON.parse(String(init.body)) as { slots: number }).slots;
      // The runner was made with one slot; what it should have follows the setting.
      if (pathname === "/checks") return json(200, { requested: slots, slots, memoryBytes: 8 * GB, runners: [{ slug: "app-co", slots: 1, memoryBytes: 8 * GB }] });
      if (pathname === "/runners") return json(200, [{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true }]);
      return json(404, { error: "unknown" });
    }) as typeof globalThis.fetch;
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch, deployerDir: dir, launcher: { url: "http://launcher:3105", keyFile: path.join(dir, "key") } });
    return { ...built, db, close: async () => (await close(), await rm(dir, { recursive: true, force: true })) };
  }

  it("names the save and the value that moved; a save that changes no runner starts nothing", async () => {
    const c = (ctx = await withLauncher());
    const cookie = await signedInOwner(c.db);
    const save = (slots: number) => c.app.inject({ method: "PUT", url: "/api/settings/check-queue", headers: { cookie }, payload: { slots } });
    expect((await save(1)).json()).toMatchObject({ applying: false });
    expect(await c.db.select().from(updateHolds)).toEqual([]);

    expect((await save(2)).json()).toMatchObject({ slots: 2, applying: true });
    const why = "Why: you saved Limits and checks, and the runner launcher's plan differs from what this runner was made with (app-co: check slots 1 → 2).";
    const [hold] = await c.db.select().from(updateHolds);
    expect(JSON.stringify(hold)).toContain(why);
    const told = await c.db.select({ body: notifications.body }).from(notifications);
    expect(told.map((n) => n.body).filter((b) => b?.includes(why))).toHaveLength(1);
  });
});

// BOS-4103: a launcher not yet rebuilt takes the server's and database's new limits off the runners' room, so its plan is too small.
describe("saving Limits and checks with a launcher that still counts the server and database (BOS-4103)", () => {
  async function withOldLauncher() {
    const dir = await mkdtemp(path.join(tmpdir(), "bm-limits-"));
    await mkdir(path.join(dir, "inbox"));
    await mkdir(path.join(dir, "outbox"));
    await writeFile(path.join(dir, "key"), `${"k".repeat(43)}\n`);
    let slots = 2;
    const GB = 1024 ** 3;
    const others = [{ name: "boss-man-server-1", memoryBytes: 3 * GB }, { name: "boss-man-db-1", memoryBytes: 2 * GB }];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (pathname === "/checks" && init?.method === "PUT") slots = (JSON.parse(String(init.body)) as { slots: number }).slots;
      // Made with 2 slots and 15 GB; the old launcher plans 12 GB for it.
      if (pathname === "/checks")
        return json(200, { requested: slots, slots, memoryBytes: 12 * GB, budget: { hostBytes: 20 * GB, others, over: false }, runners: [{ slug: "app-co", slots: 2, memoryBytes: 15 * GB, plannedBytes: 12 * GB, plannedSlots: Math.min(slots, 2) }] });
      if (pathname === "/runners") return json(200, [{ slug: "app-co", state: "running", status: "Up", image: "boss-man-runner:current", current: true }]);
      return json(404, { error: "unknown" });
    }) as typeof globalThis.fetch;
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch, deployerDir: dir, launcher: { url: "http://launcher:3105", keyFile: path.join(dir, "key") } });
    return { ...built, db, close: async () => (await close(), await rm(dir, { recursive: true, force: true })) };
  }

  it("restarts no runner only to make it smaller, and still applies fewer checks at once", async () => {
    const c = (ctx = await withOldLauncher());
    const cookie = await signedInOwner(c.db);
    const save = (slots: number) => c.app.inject({ method: "PUT", url: "/api/settings/check-queue", headers: { cookie }, payload: { slots } });
    // A changed setting reaches the launcher, but only memory would move.
    expect((await save(3)).json()).toMatchObject({ applying: false, runner: { pending: 0 } });
    expect(await c.db.select().from(updateHolds)).toEqual([]);

    expect((await save(1)).json()).toMatchObject({ applying: true, runner: { pending: 1 } });
    expect(await c.db.select().from(updateHolds)).toHaveLength(1);
  });
});

describe("saving a check mode that no longer exists (BOS-3648)", () => {
  it("answers in the owner's words, with no ticket number or stored code", async () => {
    const c = (ctx = await setup());
    const cookie = await signedInOwner(c.db);
    const res = await c.app.inject({ method: "PUT", url: "/api/settings/check-queue", headers: { cookie }, payload: { mode: "legacy", slots: 1 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ message: "That setting no longer exists: checks always go through the server's queue. Reload the page." });
    expect(res.body).not.toContain("BOS-");
    expect(res.body).not.toContain("legacy");
  });

  it("still accepts a page that sends the only mode there is", async () => {
    const c = (ctx = await setup());
    const cookie = await signedInOwner(c.db);
    const res = await c.app.inject({ method: "PUT", url: "/api/settings/check-queue", headers: { cookie }, payload: { mode: "server", slots: 1 } });
    expect(res.statusCode).toBe(200);
  });
});
