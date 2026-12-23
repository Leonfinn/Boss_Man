// DR-085 (BOS-3246): job heartbeats, the watcher outside the sweep, and /api/health's job ages. Injected clock throughout; no
// sleeps and no time limits. The grace after a restart or a takeover is the point of several cases: the row a previous leader
// left behind must never be held against a server that has only just started.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, jobHeartbeats, wakes } from "../src/db/schema.js";
import { createBackground } from "../src/background.js";
import { jobHeartbeatService, passOutcome } from "../src/services/job-heartbeats.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let clock: Date;
let ctx: Awaited<ReturnType<typeof setup>>;
const MIN = 60_000;

async function build(db: Db) {
  return buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
}

async function setup() {
  clock = new Date("2026-12-02T10:00:00Z");
  const { db, close } = await openPglite();
  let built = await build(db);
  const cookie = await signedInOwner(db);
  const companyId = ((await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json() as { company: { id: string } }).company.id;
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  await db.delete(wakes);
  const watch = () => built.jobBeats.setWatched([{ name: "sweep", intervalMs: MIN }, { name: "watchdog", intervalMs: 5 * MIN }]);
  watch();
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * MIN));
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const restart = async () => {
    await built.app.close();
    built = await build(db);
    watch();
  };
  const health = async () => {
    const r = await built.app.inject({ method: "GET", url: "/api/health" });
    return { status: r.statusCode, body: r.json() as { ok: boolean; jobs: Record<string, { ageSeconds: number; ok: boolean }>; why?: string; role: string; version: string } };
  };
  return { db, close, get built() { return built; }, restart, companyId, ceo: ceo!, advance, faultCards, health };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("the heartbeat write (background.ts)", () => {
  it("writes a row at the end of each pass of a beat loop: ok on success, the error text on a throw, and okAt moves only on success", async () => {
    const beats = jobHeartbeatService(ctx.db, { now: () => clock });
    let fail = false;
    let passes = 0;
    const loops = [{ name: "demo", everyMs: 5, beat: {}, run: async () => { passes++; if (fail) throw new Error("boom"); return { failedSteps: [] }; } }, { name: "quiet", everyMs: 5, run: async () => 1 }];
    const bg = createBackground(loops, () => undefined, ({ loop, ok, error }) => beats.record(loop.name, { ok, result: ok ? "ok" : `error: ${(error as Error).message}`, intervalMs: loop.everyMs }));
    bg.startBackground();
    // Wait for the first good pass (a poll with a deadline, not a fixed sleep).
    const until = async (cond: () => Promise<boolean>) => {
      const deadline = Date.now() + 20_000;
      while (!(await cond())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for the heartbeat");
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    await until(async () => (await beats.row("demo"))?.result === "ok");
    const t0 = clock;
    expect((await beats.row("demo"))!.okAt).toEqual(t0);
    // The injected clock never moves here, so the one thing that can change between the two reads is the result text.
    fail = true;
    await until(async () => (await beats.row("demo"))?.result === "error: boom");
    await bg.stopBackground();
    const bad = await beats.row("demo");
    expect(bad!.okAt).toEqual(t0); // a pass that threw leaves the last good time alone
    expect(await beats.row("quiet")).toBeNull(); // a loop without `beat` leaves nothing
    expect(passes).toBeGreaterThan(1);
  });

  it("a failing heartbeat write never stops the loop", async () => {
    const bg = createBackground([{ name: "demo", everyMs: 5, beat: {}, run: async () => 1 }], () => undefined, () => { throw new Error("db is gone"); });
    bg.startBackground();
    await bg.stopBackground();
  });
});

describe("job-overdue: the watcher outside the sweep", () => {
  it("raises one fault for a job with no good pass inside max(2 x interval, 3 min), and folds the next finds into it", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(2.9);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(0.2);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(1);
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"minute sweep"');
    // A later watch pass with the job still late adds no card and no wake.
    ctx.advance(1);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(0);
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, "fault"))).toHaveLength(1);
  });

  it("a sweep that returns every minute with failed steps (the real shape: sweepStepGuard catches each step) is not a good pass, so it raises and /api/health answers 503", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    // The same hook main.ts hands createBackground: passOutcome decides `ok` from what the pass returned.
    const beat = (result: unknown) => {
      const o = passOutcome({ ok: true, result });
      return ctx.built.jobBeats.record("sweep", { ...o, intervalMs: MIN });
    };
    await beat({ failedSteps: [] });
    expect((await ctx.built.jobBeats.row("sweep"))!.result).toBe("ok");
    for (let i = 0; i < 6; i++) {
      ctx.advance(1);
      await beat({ failedSteps: ["milestone at risk"] });
    }
    const row = (await ctx.built.jobBeats.row("sweep"))!;
    expect(row.result).toBe("ended, 1 step failed: milestone at risk");
    expect(row.finishedAt.getTime()).toBe(clock.getTime()); // every pass ended, none was good
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(1);
    expect((await ctx.faultCards())[0]!.question).toContain("milestone at risk");
    expect((await ctx.health()).status).toBe(503);
    // One clean pass is enough: the next good pass moves okAt and the server reads healthy again.
    await beat({ failedSteps: [] });
    expect((await ctx.health()).status).toBe(200);
  });

  it("passOutcome: a throw and a pass with failed steps are not ok; a clean pass, and a pass that returns nothing, are", () => {
    expect(passOutcome({ ok: false, result: undefined, error: new Error("boom") })).toEqual({ ok: false, result: "error: boom" });
    expect(passOutcome({ ok: true, result: { failedSteps: ["a", "b"] } })).toEqual({ ok: false, result: "ended, 2 steps failed: a, b" });
    expect(passOutcome({ ok: true, result: { failedSteps: 3 } }).ok).toBe(false);
    expect(passOutcome({ ok: true, result: { failedSteps: [] } })).toEqual({ ok: true, result: "ok" });
    expect(passOutcome({ ok: true, result: undefined })).toEqual({ ok: true, result: "ok" });
  });

  it("a sweep that throws every minute still raises: finishedAt is fresh but the last good pass is old (the 28 Nov shape)", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    for (let i = 0; i < 4; i++) {
      ctx.advance(1);
      await ctx.built.jobBeats.record("sweep", { ok: false, result: "error: relation does not exist", intervalMs: MIN });
    }
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(1);
    expect((await ctx.faultCards())[0]!.question).toContain("relation does not exist");
  });

  it("the fault closes by itself when the job has a good pass again", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(4);
    await ctx.built.ledger.watchJobs();
    expect(await ctx.faultCards()).toHaveLength(1);
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    await ctx.built.alerts.sweep();
    expect((await ctx.faultCards())[0]!.status).toBe("withdrawn");
    // A new stall is a new episode: the key is free again.
    ctx.advance(4);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(1);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
  });

  it("a restart or takeover starts every clock again: no fault for a row a previous leader left behind, then one when this server's own passes do not come", async () => {
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(60); // the old leader's last good pass is an hour old
    await ctx.restart();
    ctx.built.jobBeats.markBackgroundStarted();
    ctx.advance(2);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(0);
    ctx.advance(1.5);
    expect((await ctx.built.ledger.watchJobs()).raised).toBe(1); // 3.5 minutes after this server began, with no pass of its own
  });

  it("a job that never ended a pass is judged from this server's start; a host report is judged only once it has a row", async () => {
    ctx.built.jobBeats.setWatched([{ name: "watchdog", intervalMs: 5 * MIN }, { name: "host-report", intervalMs: MIN, dueMs: 15 * MIN, rowOnly: true }]);
    ctx.built.jobBeats.markBackgroundStarted();
    ctx.advance(11); // the watchdog's deadline is 2 x 5 = 10 minutes
    expect((await ctx.built.ledger.watchJobs()).late).toBe(1); // watchdog has no row; host-report is not judged without one
    await ctx.built.jobBeats.record("host-report", { ok: true, result: "a new host report arrived", intervalMs: MIN, dueMs: 15 * MIN });
    ctx.advance(14);
    expect((await ctx.built.ledger.watchJobs()).late).toBe(1);
    ctx.advance(2);
    expect((await ctx.built.ledger.watchJobs()).late).toBe(2);
  });

  it("a healthy fixture day raises nothing and wakes nobody", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    // The sweep ends a pass every 2 minutes (its deadline is 3), the watchdog every 8 (its deadline is 10): a day of both, watched every 2 minutes.
    for (let minute = 0; minute < 24 * 60; minute += 2) {
      await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
      if (minute % 8 === 0) await ctx.built.jobBeats.record("watchdog", { ok: true, result: "ok", intervalMs: 5 * MIN });
      await ctx.built.ledger.watchJobs();
      ctx.advance(2);
    }
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, "fault"))).toHaveLength(0);
  });
});

describe("/api/health", () => {
  it("keeps every old field, adds each job's age, and answers 200 while the sweep is fresh", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(2);
    const h = await ctx.health();
    expect(h.status).toBe(200);
    expect(h.body).toMatchObject({ ok: true, role: "single", version: expect.any(String) });
    expect(h.body.jobs.sweep).toEqual({ ageSeconds: 120, ok: true });
  });

  it("answers 503 with the same body once the minute sweep has had no good pass for 5 minutes", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(4.9);
    expect((await ctx.health()).status).toBe(200);
    ctx.advance(0.3);
    const h = await ctx.health();
    expect(h.status).toBe(503);
    expect(h.body).toMatchObject({ ok: false, role: "single", why: expect.stringContaining("minute sweep") });
    expect(h.body.jobs.sweep!.ok).toBe(false);
  });

  it("a sweep that throws every minute is unhealthy too (only a good pass counts)", async () => {
    ctx.built.jobBeats.markBackgroundStarted();
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    for (let i = 0; i < 6; i++) {
      ctx.advance(1);
      await ctx.built.jobBeats.record("sweep", { ok: false, result: "error: x", intervalMs: MIN });
    }
    expect((await ctx.health()).status).toBe(503);
  });

  it("start-up grace: a freshly started server is healthy for 5 minutes whatever old row is in the table, and unhealthy only after, with no pass of its own", async () => {
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(120); // the old server's last pass is two hours old
    await ctx.restart();
    expect((await ctx.health()).status).toBe(200); // +0
    ctx.advance(4);
    expect((await ctx.health()).status).toBe(200); // +4
    ctx.advance(1.5);
    expect((await ctx.health()).status).toBe(503); // +5.5 with no pass
  });

  it("a promotion resets the clock: the first pass of the new leader keeps it healthy", async () => {
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(30);
    ctx.built.jobBeats.markBackgroundStarted(); // this server just took charge
    ctx.advance(3);
    expect((await ctx.health()).status).toBe(200);
    await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
    ctx.advance(4);
    expect((await ctx.health()).status).toBe(200);
  });

  it("a standby is never judged, whatever the table says", async () => {
    const beats = jobHeartbeatService(ctx.db, { now: () => clock });
    await ctx.db.insert(jobHeartbeats).values({ name: "sweep", finishedAt: new Date(clock.getTime() - 600 * MIN), okAt: new Date(clock.getTime() - 600 * MIN), result: "ok", intervalMs: MIN, dueMs: 3 * MIN });
    ctx.advance(60);
    const h = await beats.health("standby");
    expect(h.unhealthy).toBe(false);
    expect((await beats.health("leader")).unhealthy).toBe(true);
  });

  it("a database that cannot be read shows no job ages and a healthy answer (that is /api/ready's to report)", async () => {
    const broken = jobHeartbeatService({ select: () => { throw new Error("gone"); } } as unknown as Db, { now: () => clock });
    expect(await broken.health("leader")).toEqual({ jobs: null, unhealthy: false, why: null });
  });

  it("BOSSMAN_JOB_HEALTH_503=0 turns the 503 off and keeps the ages", async () => {
    process.env.BOSSMAN_JOB_HEALTH_503 = "0";
    try {
      ctx.built.jobBeats.markBackgroundStarted();
      await ctx.built.jobBeats.record("sweep", { ok: true, result: "ok", intervalMs: MIN });
      ctx.advance(30);
      const h = await ctx.health();
      expect(h.status).toBe(200);
      expect(h.body.jobs.sweep!.ok).toBe(false);
    } finally {
      delete process.env.BOSSMAN_JOB_HEALTH_503;
    }
  });
});
