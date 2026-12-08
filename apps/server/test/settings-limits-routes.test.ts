// BOS-1051: the settings, WIP-limit, run-limit and risk-tier routes moved out of app.ts into
// routes/settings-limits.ts. They are still owner routes registered on the owner scope, so each one
// answers 401 without a session, exactly as before the move.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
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
