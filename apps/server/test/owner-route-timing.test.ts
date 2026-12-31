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
async function build(opts: { limitMs?: number; wallMs?: number } = {}) {
  let clock = 0;
  const lines: string[] = [];
  const wall = { ms: opts.wallMs ?? Date.parse("2026-12-03T11:00:00Z") };
  const timing = ownerRouteTiming({ log: (l) => lines.push(l), now: () => clock, limitMs: opts.limitMs, wallNow: () => new Date(wall.ms) });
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
  return { app, lines, timing, hangStarted, wall };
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

  it("keeps every owner GET per route pattern for the last day with median, 95th percentile and slowest (BOS-3623)", async () => {
    // A plain app with three routes: a fast one hit many times, a 2 s one (well under the 5 s slow line), and a 7 s one.
    let clock = 0;
    const wall = { ms: Date.parse("2026-12-04T09:00:00Z") };
    const lines: string[] = [];
    const timing = ownerRouteTiming({ log: (l) => lines.push(l), now: () => clock, wallNow: () => new Date(wall.ms) });
    const app = Fastify();
    apps.push(app);
    let n = 0;
    await app.register(async (owner) => {
      timing.register(owner);
      // The clock advances before each answer, so the handler's time is what was spent "loading the screen".
      owner.get("/api/fast/:id", async () => {
        clock += 100;
        return { ok: true };
      });
      owner.get("/api/two-seconds/:id", async () => {
        clock += 2_000;
        return { ok: true };
      });
      owner.get("/api/slow-seven/:id", async () => {
        clock += 7_000;
        return { ok: true };
      });
      owner.get("/api/long/:id", async () => {
        clock += 1_000 + n++ * 100;
        return { ok: true };
      });
    });
    // Three fast loads, then the 2 s and the 7 s one.
    for (let i = 0; i < 3; i++) await app.inject({ method: "GET", url: `/api/fast/${ID}` });
    await app.inject({ method: "GET", url: `/api/two-seconds/${ID}` });
    await app.inject({ method: "GET", url: `/api/slow-seven/${ID}` });
    // 20 loads from 1.0 s to 2.9 s: the median is the 10th (1.9 s) and the 95th percentile the 19th (2.8 s).
    for (let i = 0; i < 20; i++) await app.inject({ method: "GET", url: `/api/long/${ID}` });
    const day = timing.summary().lastDay;
    expect(day.routes.map((r) => r.route)).toEqual(["GET /api/slow-seven/:id", "GET /api/long/:id", "GET /api/two-seconds/:id", "GET /api/fast/:id"]);
    expect(day.routes[0]).toEqual({ route: "GET /api/slow-seven/:id", count: 1, medianMs: 7_000, p95Ms: 7_000, maxMs: 7_000 });
    expect(day.routes[1]).toMatchObject({ route: "GET /api/long/:id", count: 20, medianMs: 1_900, p95Ms: 2_800, maxMs: 2_900 });
    expect(day.routes[2]).toMatchObject({ route: "GET /api/two-seconds/:id", count: 1, medianMs: 2_000, maxMs: 2_000 });
    expect(day.routes[3]).toMatchObject({ route: "GET /api/fast/:id", count: 3, medianMs: 100, maxMs: 100 });
    // The slow line's own list is unchanged: only the 7 s one is over 5 s, so only that one logs a line (BOS-3623: every other load is kept in memory only).
    expect(timing.summary().routes).toEqual([{ route: "GET /api/slow-seven/:id", count: 1, maxMs: 7_000 }]);
    expect(lines).toEqual(["slow owner request: GET /api/slow-seven/:id took 7.0 s (answered 200)"]);
    // The process started less than a day ago, so "since" is the start time (nothing older was counted).
    expect(day.since).toBe("2026-12-04T09:00:00.000Z");
    // Patterns only, never the id or the URL.
    expect(JSON.stringify(day)).not.toContain(ID);
    expect(day.routes.every((r) => !r.route.includes(ID))).toBe(true);
  });

  it("takes the median and 95th percentile from the day's sample (BOS-3623)", async () => {
    let clock = 0;
    const timing = ownerRouteTiming({ log: () => undefined, now: () => clock });
    // Call the hook directly through a tiny app: 20 loads in one hour, each 1 ms slower than the one before.
    const app = Fastify();
    apps.push(app);
    let i = 0;
    await app.register(async (owner) => {
      timing.register(owner);
      owner.get("/api/many/:id", async () => {
        clock += 100 + i++;
        return "ok";
      });
    });
    for (let k = 0; k < 20; k++) await app.inject({ method: "GET", url: `/api/many/${ID}` });
    const [row] = timing.summary().lastDay.routes;
    expect(row).toMatchObject({ route: "GET /api/many/:id", count: 20 });
    // Times are 100..119; sorted, the median is the 10th (109) and the 95th percentile the 19th (118).
    expect(row!.medianMs).toBe(109);
    expect(row!.p95Ms).toBe(118);
    expect(row!.maxMs).toBe(119);
  });

  it("keeps a true count and slowest over the day across 1,000+ loads, and rolls old hours off (BOS-3623)", async () => {
    let clock = 0;
    let slowNext = true;
    const start = Date.parse("2026-12-04T00:00:00Z");
    const wall = { ms: start };
    const timing = ownerRouteTiming({ log: () => undefined, now: () => clock, wallNow: () => new Date(wall.ms) });
    const app = Fastify();
    apps.push(app);
    await app.register(async (owner) => {
      timing.register(owner);
      owner.get("/api/day/:id", async () => {
        clock += slowNext ? 9_000 : 100;
        slowNext = false;
        return "ok";
      });
    });
    const HOUR = 60 * 60 * 1000;
    // One 9 s load at 03:00, then 70 loads of 100 ms in each hour from 05:00 to 20:00 (1,120 fast loads).
    wall.ms = start + 3 * HOUR;
    await app.inject({ method: "GET", url: `/api/day/${ID}` });
    for (let h = 5; h <= 20; h++) {
      for (let k = 0; k < 70; k++) {
        wall.ms = start + h * HOUR + k * 60_000;
        await app.inject({ method: "GET", url: `/api/day/${ID}` });
      }
    }
    // At 26:00 next day (02:00), the 03:00 hour is still inside the last 24 hours.
    wall.ms = start + 26 * HOUR;
    const day = timing.summary().lastDay;
    expect(day.routes).toHaveLength(1);
    const row = day.routes[0]!;
    expect(row.route).toBe("GET /api/day/:id");
    // True count: 1 + 16 × 70 = 1,121, far past any fixed sample size.
    expect(row.count).toBe(1_121);
    // The early 9 s load still sets the slowest figure even though 1,120 faster loads followed it.
    expect(row.maxMs).toBe(9_000);
    // Median and 95th percentile come from the day's sample: every other load was 100 ms.
    expect(row.medianMs).toBe(100);
    expect(row.p95Ms).toBe(100);
    // At 28:00 next day (04:00), the 03:00 bucket has left the window: its count and its slow load roll off.
    wall.ms = start + 28 * HOUR;
    const later = timing.summary().lastDay.routes[0]!;
    expect(later.count).toBe(1_120);
    expect(later.maxMs).toBe(100);
    expect(later.medianMs).toBe(100);
    expect(later.p95Ms).toBe(100);
  });

  it("weights typical times by how busy each hour was, so quiet slow hours do not outweigh a busy fast one (BOS-3623)", async () => {
    let clock = 0;
    let slow = false;
    const start = Date.parse("2026-12-04T00:00:00Z");
    const wall = { ms: start };
    const timing = ownerRouteTiming({ log: () => undefined, now: () => clock, wallNow: () => new Date(wall.ms) });
    const app = Fastify();
    apps.push(app);
    await app.register(async (owner) => {
      timing.register(owner);
      owner.get("/api/busy/:id", async () => {
        clock += slow ? 4_000 : 100;
        return "ok";
      });
    });
    const HOUR = 60 * 60 * 1000;
    // One very busy hour: 10,000 loads at 100 ms (98% of the traffic, but capped at 32 samples).
    wall.ms = start;
    for (let k = 0; k < 10_000; k++) await app.inject({ method: "GET", url: `/api/busy/${ID}` });
    // Five quiet hours: 32 loads each at 4 s (160 slow loads, only 2% of the traffic).
    slow = true;
    for (let h = 1; h <= 5; h++) {
      wall.ms = start + h * HOUR;
      for (let k = 0; k < 32; k++) await app.inject({ method: "GET", url: `/api/busy/${ID}` });
    }
    wall.ms = start + 6 * HOUR;
    const [row] = timing.summary().lastDay.routes;
    // Weighted by each hour's count / samples.length: the busy hour's 10,000 loads keep the median and 95th at 100 ms,
    // while the slowest single load is still the quiet hours' 4 s. (Unweighted, the 160 slow samples outvoted the 32 fast ones.)
    expect(row).toMatchObject({ route: "GET /api/busy/:id", count: 10_160, medianMs: 100, p95Ms: 100, maxMs: 4_000 });
  });

  it("keeps a fixed set of route patterns: a 301st pattern is not timed and is counted as dropped (BOS-3623)", async () => {
    let clock = 0;
    const timing = ownerRouteTiming({ log: () => undefined, now: () => clock });
    const app = Fastify();
    apps.push(app);
    await app.register(async (owner) => {
      timing.register(owner);
      for (let k = 0; k < 301; k++) {
        owner.get(`/api/screen-${k}`, async () => {
          clock += 10;
          return "ok";
        });
      }
    });
    for (let k = 0; k < 301; k++) await app.inject({ method: "GET", url: `/api/screen-${k}` });
    const day = timing.summary().lastDay;
    // 300 patterns are kept; the 301st new pattern adds no entry (the map never grows past ROUTE_MAX) and is reported.
    expect(day.routes).toHaveLength(300);
    expect(day.droppedPatterns).toBe(1);
    expect(day.routes.some((r) => r.route === "GET /api/screen-0")).toBe(true);
    expect(day.routes.some((r) => r.route === "GET /api/screen-300")).toBe(false);
  });

  it("drops samples older than 24 hours and says since (BOS-3623)", async () => {
    let clock = 0;
    const wall = { ms: Date.parse("2026-12-03T09:00:00Z") };
    const timing = ownerRouteTiming({ log: () => undefined, now: () => clock, wallNow: () => new Date(wall.ms) });
    const app = Fastify();
    apps.push(app);
    await app.register(async (owner) => {
      timing.register(owner);
      owner.get("/api/one/:id", async () => {
        clock += 500;
        return "ok";
      });
    });
    await app.inject({ method: "GET", url: `/api/one/${ID}` });
    // 25 hours later, nothing is left in the window.
    wall.ms += 25 * 60 * 60 * 1000;
    const day = timing.summary().lastDay;
    expect(day.routes).toEqual([]);
    expect(day.since).toBe(new Date(wall.ms - 24 * 60 * 60 * 1000).toISOString());
    // A load now is in the window again (at 10:00, an exact hour boundary): the oldest kept hour is this one.
    await app.inject({ method: "GET", url: `/api/one/${ID}` });
    expect(timing.summary().lastDay.routes).toEqual([{ route: "GET /api/one/:id", count: 1, medianMs: 500, p95Ms: 500, maxMs: 500 }]);
    expect(timing.summary().lastDay.since).toBe(new Date(wall.ms).toISOString());
  });

  it("is on the real app's owner group: the last-day figures are served at /api/data-health, patterns only (BOS-3623)", async () => {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
    try {
      const setup = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${setup.cookies.find((c) => c.name === "bm_session")!.value}`;
      await built.app.inject({ method: "GET", url: `/api/companies/${ID}/runner`, headers: { cookie } });
      const res = await built.app.inject({ method: "GET", url: "/api/data-health", headers: { cookie } });
      expect(res.statusCode).toBe(200);
      const speed = res.json().screenSpeed;
      expect(speed.windowMs).toBe(24 * 60 * 60 * 1000);
      expect(typeof speed.since).toBe("string");
      // The runner route was timed by pattern; the id it carried is not in the answer.
      const row = speed.routes.find((r: { route: string }) => r.route === "GET /api/companies/:id/runner");
      expect(row).toMatchObject({ count: 1 });
      expect(typeof row.medianMs).toBe("number");
      expect(res.body).not.toContain(ID);
    } finally {
      await built.app.close();
      await close();
    }
  });

  it("counts a fast owner GET without a database write (BOS-3623)", async () => {
    const writes: string[] = [];
    let recording = false;
    const { db, close } = await openPglite(undefined, {
      logQuery: (sql) => {
        if (recording && /^\s*(insert|update|delete|merge|truncate|create|alter|drop)\b/i.test(sql)) writes.push(sql.trim().slice(0, 80));
      },
    });
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
    try {
      const setup = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
      const cookie = `bm_session=${setup.cookies.find((c) => c.name === "bm_session")!.value}`;
      recording = true;
      const res = await built.app.inject({ method: "GET", url: "/api/run-limits", headers: { cookie } });
      recording = false;
      expect(res.statusCode).toBe(200);
      // The last-day figures live in memory only: the owner GET writes nothing to the database.
      expect(writes).toEqual([]);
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
