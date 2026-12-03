// BOS-3416: owner GETs are timed (a line and a count over 5 s, with the route pattern and no ids) and bounded
// (a time limit that answers 503 with a plain reason instead of hanging the tab).
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { isHandlerTimeout, ownerRouteTiming, timeoutReply } from "../src/services/owner-route-timing.js";

const ID = "3f0c8d2e-1b2a-4c5d-8e9f-0a1b2c3d4e5f";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

/** A bare app shaped like app.ts: an owner group with the timing registered first, and the same timeout mapping in the error handler. */
async function build(opts: { limitMs?: number } = {}) {
  let clock = 0;
  const lines: string[] = [];
  const timing = ownerRouteTiming({ log: (l) => lines.push(l), now: () => clock, limitMs: opts.limitMs, wallNow: () => new Date("2026-12-03T11:00:00Z") });
  const app = Fastify();
  apps.push(app);
  app.setErrorHandler((err, req, reply) => {
    if (isHandlerTimeout(err)) return reply.code(503).send(timeoutReply(req.routeOptions.handlerTimeout || timing.limitMs));
    return reply.code(500).send({ error: "internal_error" });
  });
  const never = new Promise<never>(() => undefined);
  let started!: () => void;
  const hangStarted = new Promise<void>((r) => (started = r));
  await app.register(async (owner) => {
    timing.register(owner);
    owner.get("/api/projects/:id/cost-repair", async () => {
      clock += 7_300;
      return { ok: true };
    });
    owner.get("/api/quick/:id", async () => ({ ok: true }));
    owner.get("/api/hangs/:id", async () => {
      clock += 61_000;
      started();
      return never;
    });
    owner.get("/api/own-limit", { handlerTimeout: 300_000 }, async () => ({ ok: true }));
    owner.post("/api/slow-write/:id", async () => {
      clock += 9_000;
      return { ok: true };
    });
  });
  // Outside the owner group: neither timed nor limited.
  app.get("/api/public/:id", async () => {
    clock += 9_000;
    return { ok: true };
  });
  return { app, lines, timing, hangStarted };
}

describe("owner GET timing (BOS-3416)", () => {
  it("logs one line with the route pattern, never the id, and counts it for server_status", async () => {
    const { app, lines, timing } = await build();
    const res = await app.inject({ method: "GET", url: `/api/projects/${ID}/cost-repair?days=30` });
    expect(res.statusCode).toBe(200);
    expect(lines).toEqual(["slow owner request: GET /api/projects/:id/cost-repair took 7.3 s (answered 200)"]);
    expect(lines.join("\n")).not.toContain(ID);
    const s = timing.summary();
    expect(s).toMatchObject({ slow: 1, timedOut: 0, slowMs: 5_000, limitMs: 60_000 });
    expect(s.routes).toEqual([{ route: "GET /api/projects/:id/cost-repair", count: 1, maxMs: 7_300 }]);
    expect(s.recent).toEqual([{ at: "2026-12-03T11:00:00.000Z", route: "GET /api/projects/:id/cost-repair", ms: 7_300, outcome: "answered", status: 200 }]);
    expect(JSON.stringify(s)).not.toContain(ID);
  });

  it("leaves a fast GET, an owner write and a route outside the group alone", async () => {
    const { app, lines, timing } = await build();
    expect((await app.inject({ method: "GET", url: `/api/quick/${ID}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/slow-write/${ID}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/public/${ID}` })).statusCode).toBe(200);
    expect(lines).toEqual([]);
    expect(timing.summary().slow).toBe(0);
  });

  it("answers 503 with a plain reason at the time limit instead of hanging, and logs it as a limit hit", async () => {
    // A 50 ms limit stands in for 60 s; the handler never settles, so only the limit can answer.
    const { app, lines, timing } = await build({ limitMs: 50 });
    const res = await app.inject({ method: "GET", url: `/api/hangs/${ID}` });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(timeoutReply(50));
    expect(res.json().message).toMatch(/stopped waiting/);
    expect(lines).toEqual(["slow owner request: GET /api/hangs/:id took 61.0 s (hit the 0.05 s limit, answered 503)"]);
    expect(timing.summary()).toMatchObject({ slow: 1, timedOut: 1, routes: [{ route: "GET /api/hangs/:id", count: 1 }] });
  });

  it("still logs a slow request whose client left before the answer (a closed tab)", async () => {
    const { app, lines, timing, hangStarted } = await build();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const req = http.get({ host: "127.0.0.1", port, path: `/api/hangs/${ID}` });
    req.on("error", () => undefined);
    // The handler has started (and moved the fake clock past 5 s) before the client goes.
    await hangStarted;
    req.destroy();
    await vi.waitFor(() => expect(lines).toEqual(["slow owner request: GET /api/hangs/:id took 61.0 s (the client left before the answer)"]));
    expect(timing.summary()).toMatchObject({ slow: 1, timedOut: 0 });
  });

  it("gives every owner GET (and its HEAD twin) the limit, and keeps a route's own", async () => {
    const seen: Record<string, number> = {};
    const timing = ownerRouteTiming({ log: () => undefined });
    const app = Fastify();
    apps.push(app);
    await app.register(async (owner) => {
      timing.register(owner);
      owner.addHook("onRoute", (r) => {
        seen[`${String(r.method)} ${r.url}`] = r.handlerTimeout ?? 0;
      });
      owner.get("/a", async () => "a");
      owner.get("/b", { handlerTimeout: 300_000 }, async () => "b");
      owner.post("/c", async () => "c");
    });
    await app.ready();
    expect(seen).toEqual({ "GET /a": 60_000, "HEAD /a": 60_000, "GET /b": 300_000, "HEAD /b": 300_000, "POST /c": 0 });
  });

  it("is on the real app's owner group: owner GETs are timed by pattern, public routes are not", async () => {
    // slowMs 0 makes every owner GET "slow", so the line proves the hook is registered there and nowhere else.
    const logged: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, cb) => (logged.push(String(chunk)), cb()) });
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, logger: { level: "warn", stream }, ownerGetTiming: { slowMs: 0 } });
    // A route that never answers, with its own 20 ms limit, goes through the app's real error handler.
    built.app.get("/api/test-only-hangs", { handlerTimeout: 20 }, () => new Promise<never>(() => undefined));
    try {
      const hung = await built.app.inject({ method: "GET", url: "/api/test-only-hangs" });
      expect(hung.statusCode).toBe(503);
      expect(hung.json()).toEqual(timeoutReply(20));
      const setup = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${setup.cookies.find((c) => c.name === "bm_session")!.value}`;
      await built.app.inject({ method: "GET", url: `/api/companies/${ID}/runner`, headers: { cookie } });
      await built.app.inject({ method: "GET", url: "/api/health" });
      const slow = logged.map((l) => JSON.parse(l).msg as string).filter((m) => m.startsWith("slow owner request"));
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/^slow owner request: GET \/api\/companies\/:id\/runner took \d+\.\d s \(answered \d{3}\)$/);
      expect(logged.join("\n")).not.toContain(`${ID}/runner`);
    } finally {
      await built.app.close();
      await close();
    }
  });

  it("words the reply in seconds and knows Fastify's timeout error", () => {
    expect(timeoutReply().message).toContain("longer than 60 seconds");
    expect(timeoutReply(300_000).message).toContain("longer than 300 seconds");
    expect(isHandlerTimeout({ code: "FST_ERR_HANDLER_TIMEOUT" })).toBe(true);
    expect(isHandlerTimeout(new Error("x"))).toBe(false);
    expect(isHandlerTimeout(undefined)).toBe(false);
  });
});
