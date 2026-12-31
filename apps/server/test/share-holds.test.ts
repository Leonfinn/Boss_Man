// BOS-4676 (DR-099): a company's routine work waits when the company reaches its share of a Claude subscription, and starts
// again by itself. The rule itself is tested in packages/shared; these run the real scheduler on stored rows. The clock is
// pinned to the hour the file starts in and moved by hand, so no date is fixed here.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like, sql } from "drizzle-orm";
import { isShareHeldReason, readShareHold, SHARE_HELD_LIKE, type RunnerCommand, type ShareHold } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, costEvents, decisions, fundingSources, notifications, quotaSamples, runners, runs, tickets, wakes } from "../src/db/schema.js";
import { OWNER_OVERRIDE_PRIORITY, REVIEW_REASON } from "../src/services/scheduler.js";
import { saveFundingShares } from "../src/services/funding-shares.js";
import { SHARE_REACHED_KIND, shareHoldOf } from "../src/services/share-holds.js";

// `off` runs the scheduler as it was before shares: the check answers nothing. `meterReads` counts reads of the month of runs.
const spy = vi.hoisted(() => ({ off: false, meterReads: 0, breakReads: false }));
vi.mock("../src/services/share-holds.js", async (original) => {
  const real = await original<typeof import("../src/services/share-holds.js")>();
  return {
    ...real,
    shareHolds: (...args: Parameters<typeof real.shareHolds>) => {
      const pass = real.shareHolds(...args);
      return (t: Date) => (spy.off ? { check: async () => null, started: () => {}, note: async () => {} } : pass(t));
    },
  };
});
vi.mock("../src/services/plan-share.js", async (original) => {
  const real = await original<typeof import("../src/services/plan-share.js")>();
  return {
    ...real,
    weeklyMeters: async (...args: Parameters<typeof real.weeklyMeters>) => {
      spy.meterReads++;
      if (spy.breakReads) throw new Error("the read failed");
      return real.weeklyMeters(...args);
    },
  };
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = new Date(Math.floor(Date.now() / HOUR) * HOUR);
/** Three days of the week are gone and four are left. */
const RESET = new Date(START.getTime() + 4 * DAY);
const TOKEN = ["sk-ant-oat01", "MadeUpTestTokenNotReal0123456789abcdef"].join("-");
/** The model every run here uses, so a run costs what the test says. */
const MODEL = "claude-opus-5-5";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
beforeEach(() => Object.assign(spy, { off: false, meterReads: 0, breakReads: false }));
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { company?: number } = {}) {
  const { db, close: closeDb } = await openPglite();
  const clock = { t: new Date(START) };
  const build = () => buildApp({ db, master: { version: 1, key: Buffer.alloc(32, 7) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, instance: 60, company: opts.company ?? 60,background: 60, ticketlessPerHour: 1000, selfWakesPer10Min: 1000 }, workspaceRoot: "/ws", now: () => new Date(clock.t) });
  let built = await build();
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: randomBytes(12).toString("hex") } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = async (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => {
    const res = await built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    return res.json();
  };
  const starts: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  const connected: Array<{ id: string; companyId: string }> = [];
  const connect = (id: string) =>
    built.runners.connect(id, (c) => {
      if (c.type === "run.start") starts.push(c);
      return true;
    });

  const company = async (name: string) => {
    const { company: co, ceo } = (await req("POST", "/api/companies", { name })) as { company: { id: string }; ceo: { id: string } };
    const { runnerId } = (await req("POST", `/api/companies/${co.id}/runner`)) as { runnerId: string };
    connected.push({ id: runnerId, companyId: co.id });
    connect(runnerId);
    const project = (await req("POST", `/api/companies/${co.id}/projects`, { name: "App" })) as { id: string };
    return { id: co.id, name, ceo: ceo.id, project: project.id };
  };
  type Co = Awaited<ReturnType<typeof company>>;
  let secrets = 0;
  const source = async (name: string, rank?: number) => {
    const secretId = rank && rank > 1 ? ((await req("POST", "/api/secrets", { name: `Login ${++secrets}`, kind: "claude_oauth_token", value: TOKEN })) as { secret: { id: string } }).secret.id : undefined;
    const { id } = (await req("POST", "/api/funding-sources", { name, kind: "subscription", provider: "anthropic", ...(secretId ? { secretId, fallbackRank: rank } : {}) })) as { id: string };
    if (rank === 1) await db.update(fundingSources).set({ fallbackRank: 1 }).where(eq(fundingSources.id, id));
    return { id, name };
  };
  const agent = async (co: Co, name: string, on: string) => {
    const { id } = (await req("POST", `/api/companies/${co.id}/agents`, { name })) as { id: string };
    await db.update(agents).set({ fundingSourceId: on, model: MODEL }).where(eq(agents.id, id));
    return id;
  };
  const ticket = async (co: Co, title: string, agentId: string, more: object = {}) => {
    const { id } = (await req("POST", `/api/projects/${co.project}/tickets`, { title, state: "ready", ...more })) as { id: string };
    // Set in the row, so the only wake is the one the test makes.
    await db.update(tickets).set({ assigneeAgentId: agentId }).where(eq(tickets.id, id));
    return id;
  };
  const at = (hoursAgo: number) => new Date(clock.t.getTime() - hoursAgo * HOUR);
  const reading = (on: string, points: number, hoursAgo = 0.1, resetsAt = RESET, window = "seven_day") => db.insert(quotaSamples).values({ fundingSourceId: on, window, utilization: points / 100, resetsAt, observedAt: at(hoursAgo) });
  /** A finished run and its cost: $10 is 1 point of the week (`history`). Its output tokens cost just that at list price. */
  const used = async (on: string, co: Co, points: number, hoursAgo = 10, model = MODEL) => {
    const [row] = await db.insert(runs).values({ companyId: co.id, agentId: co.ceo, fundingSourceId: on, model, startedAt: at(hoursAgo), endedAt: at(hoursAgo - 0.05), outputTokens: points * 500_000 }).returning();
    await db.insert(costEvents).values({ fundingSourceId: on, companyId: co.id, agentId: co.ceo, runId: row!.id, model, costMicros: points * 10e6, outputTokens: points * 500_000, occurredAt: at(hoursAgo - 0.05) });
    return row!.id;
  };
  /** The three weeks before this one, at $10 a point, so the plan's normal rise is known. */
  const history = async (on: string, co: Co) => {
    for (let w = 1; w <= 3; w++)
      for (let i = 1; i <= 8; i++) {
        const h = 72 + w * 168 - i * 12;
        await used(on, co, 5, h + 1);
        await reading(on, i * 5, h, new Date(START.getTime() - (72 + (w - 1) * 168) * HOUR));
      }
  };
  const share = (on: string, shares: Array<[Co, number]>, lending = true) => saveFundingShares(db, on, { shares: shares.map(([co, percent]) => ({ companyId: co.id, percent })), lending });
  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };
  const wake = (agentId: string, reason: string, more: { note?: string; ticketId?: string; priority?: number } = {}) => built.scheduler.wake({ agentId, reason, ...more });
  const ran = (agentId: string) => db.select().from(runs).where(eq(runs.agentId, agentId));
  const held = () => db.select().from(wakes).where(and(eq(wakes.status, "deferred"), like(wakes.statusReason, SHARE_HELD_LIKE)));
  const wakeOf = async (agentId: string) => (await db.select().from(wakes).where(eq(wakes.agentId, agentId))).at(-1)!;
  const lines = () => db.select().from(activity).where(eq(activity.kind, SHARE_REACHED_KIND));
  let seq = 0;
  /** Ends every run that is going, each at the cost given in points. */
  const endAll = async (points = 0) => {
    for (const run of await db.select().from(runs).where(sql`${runs.endedAt} is null`)) {
      const [row] = await db.select().from(runners).where(eq(runners.id, connected.find((c) => c.companyId === run.companyId)!.id));
      await built.runners.ingest(row!, { seq: ++seq, at: clock.t.toISOString(), event: { type: "run.ended", runId: run.id, stopReason: "end_turn", error: null } });
      if (points) await db.insert(costEvents).values({ fundingSourceId: run.fundingSourceId!, companyId: run.companyId, agentId: run.agentId, runId: run.id, model: MODEL, costMicros: points * 10e6, occurredAt: clock.t });
    }
  };
  /** A new server on the same database, as after an update or a restart. */
  const restart = async () => {
    await built.app.close();
    built = await build();
    for (const c of connected) connect(c.id);
  };
  const close = async () => {
    await built.app.close();
    await closeDb();
  };
  return { get built() { return built; }, db, clock, req, company, source, agent, ticket, reading, used, history, share, tick, wake, ran, held, wakeOf, lines, endAll, restart, close, starts };
}

/** Acme and Birch with half of one subscription each: Acme has used 80 points of the 95 Boss Man may use, Birch 5, `hoursAgo`. */
async function overShare(opts: { lending?: boolean; shares?: boolean; acme?: number; birch?: number; company?: number; hoursAgo?: number } = {}) {
  const c = (ctx = await setup(opts));
  const spent = opts.hoursAgo ?? 10;
  const [acme, birch] = [await c.company("Acme"), await c.company("Birch")];
  const max = await c.source("Claude Max");
  await c.history(max.id, acme);
  await c.used(max.id, acme, opts.acme ?? 80, spent);
  await c.used(max.id, birch, opts.birch ?? 5, spent);
  // Read before the runs, as they ended and again just now, as a live account is.
  await c.reading(max.id, 0, spent + 1);
  for (const hoursAgo of [spent - 0.1, 0.1]) await c.reading(max.id, (opts.acme ?? 80) + (opts.birch ?? 5), hoursAgo);
  if (opts.shares ?? true) await c.share(max.id, [[acme, 50], [birch, 50]], opts.lending ?? true);
  const ada = await c.agent(acme, "Ada", max.id);
  const ben = await c.agent(birch, "Ben", max.id);
  return Object.assign(c, { acme, birch, max, ada, ben });
}

describe("an agent with no account chosen (BOS-4727)", () => {
  it("is named on the card and never held; choosing the plan takes the line away, and its next everyday run is counted and held", async () => {
    const c = await overShare({ lending: false });
    // The built-in agents have no account either; they are not what this is about.
    const outside = async () => ((await c.req("GET", `/api/funding-sources/${c.max.id}/status`)).outside as Array<{ name: string; agents: Array<{ name: string }> }>).flatMap((o) => o.agents.filter((a) => a.name === "Bea").map((a) => `${o.name}: ${a.name}`));
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    await c.db.update(agents).set({ fundingSourceId: null }).where(eq(agents.id, bea));
    expect(await outside()).toEqual(["Acme: Bea"]);

    // Nothing says whose login this is, so nothing is held, though Acme is over its share.
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "Outside the share", bea) });
    await c.tick();
    expect(await c.held()).toEqual([]);
    expect(await c.ran(bea)).toMatchObject([{ fundingSourceId: null }]);
    await c.endAll();

    await c.req("PATCH", `/api/agents/${bea}`, { fundingSourceId: c.max.id });
    expect(await outside()).toEqual([]);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "Under the share", bea) });
    await c.tick();
    expect(await c.held()).toMatchObject([{ agentId: bea }]);
    expect(await c.ran(bea)).toHaveLength(1);

    // With room in its share it starts, on the plan.
    await c.share(c.max.id, [[c.acme, 95]], false);
    c.clock.t = new Date(c.clock.t.getTime() + 2 * MIN);
    await c.tick();
    expect((await c.ran(bea)).map((r) => r.fundingSourceId).sort()).toEqual([c.max.id, null].sort());
  });
});

describe("a company at its share (BOS-4676)", () => {
  it("a stepped-down wake falls back to the agent's own model and account when the company is over its share of the step account (BOS-3726)", async () => {
    const c = await overShare();
    const own = await c.source("Own plan");
    await c.db.update(agents).set({ fundingSourceId: own.id }).where(eq(agents.id, c.ada));
    const saved = (await c.req("PUT", `/api/companies/${c.acme.id}/wake-models`, { kind: "assigned", choice: { model: "haiku", provider: "anthropic", fundingSourceId: c.max.id } })) as { kinds: Array<{ reason: string; choice: unknown }> };
    expect(saved.kinds.find((k) => k.reason === "assigned")?.choice).not.toBeNull();
    const t = await c.ticket(c.acme, "Tidy the list", c.ada);
    await c.wake(c.ada, "assigned", { ticketId: t });
    await c.tick();
    const runs = await c.ran(c.ada);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ model: MODEL, fundingSourceId: own.id, steppedDown: false });
  });

  it("holds its everyday ticket and says why, while the other company's starts", async () => {
    const c = await overShare();
    const mine = await c.ticket(c.acme, "Tidy the list", c.ada);
    const theirs = await c.ticket(c.birch, "Tidy the list", c.ben);
    await c.wake(c.ada, "assigned", { ticketId: mine });
    await c.wake(c.ben, "assigned", { ticketId: theirs });
    await c.tick();
    expect(await c.ran(c.ada)).toEqual([]);
    expect(await c.ran(c.ben)).toHaveLength(1);
    const w = await c.wakeOf(c.ada);
    expect(w).toMatchObject({ status: "deferred", notBefore: RESET });
    expect(readShareHold(w.statusReason!)).toEqual({ company: "Acme", plan: "Claude Max", why: "over_share", lending: true });
    // The ticket's page gets the same cause and the reset.
    expect(await c.req("GET", `/api/tickets/${mine}`)).toMatchObject({ quotaHeldReason: w.statusReason, quotaHeldSource: "Claude Max", quotaHeldUntil: RESET.toISOString() });
  });

  it("holds a High priority ticket that isn't marked urgent", async () => {
    const c = await overShare();
    const t = await c.ticket(c.acme, "Soon please", c.ada, { priority: 1 });
    await c.wake(c.ada, "assigned", { ticketId: t, priority: 3 });
    await c.tick();
    expect(isShareHeldReason((await c.wakeOf(c.ada)).statusReason)).toBe(true);
  });

  // DR-099 question 4, "Still runs".
  it.each([
    ["the owner's chat", "owner_chat", 4],
    ["the owner's answer", "decision answered", 3],
    ["an alert", "alert", 3],
    ["a review", REVIEW_REASON, 3],
    ["a deploy approval", "deploy approved", 3],
  ])("still starts %s", async (_what, reason, priority) => {
    const c = await overShare();
    // An everyday wake is held in the same pass, so this proves the kind of work passed, not that nothing was held.
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "Everyday", bea) });
    await c.wake(c.ada, reason, { priority, note: "Please look." });
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
    expect(await c.ran(bea)).toEqual([]);
    expect(isShareHeldReason((await c.wakeOf(bea)).statusReason)).toBe(true);
  });

  it("still starts an urgent (Priority 1) ticket, also one marked urgent while it is held", async () => {
    const c = await overShare();
    const urgent = await c.ticket(c.acme, "Now", c.ada, { urgent: true });
    await c.wake(c.ada, "assigned", { ticketId: urgent });
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    const later = await c.ticket(c.acme, "Later", bea);
    await c.wake(bea, "assigned", { ticketId: later });
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
    expect(await c.ran(bea)).toEqual([]);
    await c.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, later));
    await c.tick();
    expect(await c.ran(bea)).toHaveLength(1);
  });

  it("starts a held ticket on Run now, and leaves a run that is going alone", async () => {
    const c = await overShare();
    const [going] = await c.db.insert(runs).values({ companyId: c.acme.id, agentId: c.acme.ceo, fundingSourceId: c.max.id, model: MODEL, startedAt: new Date(START.getTime() - MIN) }).returning();
    const t = await c.ticket(c.acme, "Tidy the list", c.ada);
    await c.wake(c.ada, "assigned", { ticketId: t });
    await c.tick();
    expect(await c.held()).toHaveLength(1);
    await c.req("POST", `/api/tickets/${t}/run-now`);
    expect(await c.ran(c.ada)).toHaveLength(1);
    expect(await c.held()).toEqual([]);
    expect((await c.wakeOf(c.ada)).priority).toBe(OWNER_OVERRIDE_PRIORITY);
    expect((await c.db.select().from(runs).where(eq(runs.id, going!.id)))[0]!.endedAt).toBeNull();
  });
});

describe("shares that decide nothing", () => {
  it("with none on the plan, every start, account, reason and notice is as before, and the month of runs is never read", async () => {
    const pass = async (off: boolean) => {
      spy.off = off;
      const c = (ctx = await setup());
      const acme = await c.company("Acme");
      const [one, two, alone] = [await c.source("Claude Max", 1), await c.source("Claude Max 2", 2), await c.source("Spare plan")];
      await c.reading(one.id, 97);
      await c.reading(two.id, 40);
      await c.reading(alone.id, 97);
      const names = new Map<string, string>([[one.id, "one"], [two.id, "two"], [alone.id, "alone"]]);
      const queue: Array<[string, string, number, object, string]> = [
        ["Ann", "assigned", 2, {}, one.id],
        ["Bob", "assigned", 3, { priority: 1 }, two.id],
        ["Cat", REVIEW_REASON, 3, {}, one.id],
        ["Dan", "assigned", 2, {}, alone.id],
        ["Eve", "assigned", 2, { urgent: true }, alone.id],
        ["Fay", "alert", 3, {}, alone.id],
      ];
      for (const [name, reason, priority, more, on] of queue) {
        const id = await c.agent(acme, name, on);
        await c.wake(id, reason, { priority, ticketId: await c.ticket(acme, `For ${name}`, id, more) });
      }
      await c.tick();
      await c.tick();
      const rows = await c.db.select({ name: agents.name, status: wakes.status, why: wakes.statusReason, until: wakes.notBefore, on: runs.fundingSourceId }).from(wakes).innerJoin(agents, eq(agents.id, wakes.agentId)).leftJoin(runs, eq(runs.id, wakes.runId));
      const out = {
        wakes: rows.map((r) => ({ ...r, on: r.on && names.get(r.on) })).sort((a, b) => a.name.localeCompare(b.name) || a.status.localeCompare(b.status)),
        activity: (await c.db.select({ kind: activity.kind, summary: activity.summary }).from(activity)).map((a) => `${a.kind}: ${a.summary}`).sort(),
      };
      await c.close();
      ctx = undefined;
      return out;
    };
    const before = await pass(true);
    const now = await pass(false);
    expect(now).toEqual(before);
    // The comparison covers a start on the second account and a whole-plan hold.
    expect(now.wakes.find((w) => w.name === "Ann")).toMatchObject({ on: "two" });
    expect(now.wakes.find((w) => w.name === "Dan")).toMatchObject({ status: "deferred", why: expect.stringContaining("subscription seven_day window nearly used up") });
    expect(spy.meterReads).toBe(0);
  });

  it("left on a source that was changed to another kind, they hold nothing", async () => {
    const c = await overShare();
    await c.db.update(fundingSources).set({ kind: "api_credit" }).where(eq(fundingSources.id, c.max.id));
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", c.ada) });
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
    expect(spy.meterReads).toBe(0);
  });

  it("a read that fails holds nothing on that pass and is logged, and the next pass decides again", async () => {
    const c = await overShare();
    const logged = vi.spyOn(c.built.app.log, "error").mockImplementation(() => {});
    spy.breakReads = true;
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", c.ada) });
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
    expect(logged.mock.calls.flat().join(" ")).toContain("working out the shares of Claude Max failed, so they hold nothing on this pass: the read failed");
    logged.mockRestore();
    spy.breakReads = false;
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "Tidy more", bea) });
    await c.tick();
    expect(await c.ran(bea)).toEqual([]);
    expect(await c.held()).toHaveLength(1);
  });

  it("a read that goes on failing is logged once a minute, not on every pass", async () => {
    const c = await overShare();
    const logged = vi.spyOn(c.built.app.log, "error").mockImplementation(() => {});
    spy.breakReads = true;
    const lines = () => logged.mock.calls.flat().join(" ").split("working out the shares of Claude Max failed").length - 1;
    const pass = async (name: string) => {
      const id = await c.agent(c.acme, name, c.max.id);
      await c.wake(id, "assigned", { ticketId: await c.ticket(c.acme, `For ${name}`, id) });
      await c.tick();
      expect(await c.ran(id)).toHaveLength(1);
    };
    for (const name of ["Cat", "Dan", "Eve"]) await pass(name);
    expect(lines()).toBe(1);
    c.clock.t = new Date(START.getTime() + MIN);
    await pass("Fay");
    expect(lines()).toBe(2);
    logged.mockRestore();
  });

  describe("a weekly limit for one model", () => {
    const FABLE = "claude-fable-5-1";
    const WINDOW = "seven_day_overage_included";
    /** Acme well inside the plan's own week, with a run on Fable; `fable` starts an agent on that model. */
    const onFable = async () => {
      const c = await overShare({ acme: 10, birch: 5 });
      await c.used(c.max.id, c.acme, 4, 10, FABLE);
      const fable = await c.agent(c.acme, "Fay", c.max.id);
      await c.db.update(agents).set({ model: FABLE }).where(eq(agents.id, fable));
      const start = async (agentId: string) => {
        await c.wake(agentId, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", agentId) });
        await c.tick();
        return (await c.ran(agentId)).length === 1;
      };
      return { c, fable, start };
    };

    it("over its share of it, holds that model's work and no other", async () => {
      const { c, fable, start } = await onFable();
      await c.reading(c.max.id, 0, 11, RESET, WINDOW);
      for (const hoursAgo of [9.9, 0.1]) await c.reading(c.max.id, 80, hoursAgo, RESET, WINDOW);
      expect(await start(fable)).toBe(false);
      expect(readShareHold((await c.wakeOf(fable)).statusReason)).toMatchObject({ company: "Acme", why: "over_share" });
      expect(await start(c.ada)).toBe(true);
    });

    it("an old reading of it with little use since holds nothing", async () => {
      const { c, fable, start } = await onFable();
      await c.reading(c.max.id, 0, 11, RESET, WINDOW);
      await c.reading(c.max.id, 6, 9.9, RESET, WINDOW);
      expect(await start(fable)).toBe(true);
    });
  });

  it("the whole plan at its hold line keeps the words it always had", async () => {
    const c = await overShare({ acme: 60, birch: 37 });
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", c.ada) });
    await c.tick();
    expect((await c.wakeOf(c.ada)).statusReason).toBe("subscription seven_day window nearly used up");
    expect(await c.lines()).toEqual([]);
  });
});

describe("a hold that ends by itself", () => {
  /** Ada's everyday ticket, held; `starts` says whether the next pass starts it. */
  const heldTicket = async (opts?: Parameters<typeof overShare>[0]) => {
    const c = await overShare(opts);
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy the list", c.ada) });
    await c.tick();
    expect(await c.held()).toHaveLength(1);
    const starts = async () => {
      await c.tick();
      return (await c.ran(c.ada)).length === 1;
    };
    return { c, starts };
  };

  it("when the days Birch didn't use become spare", async () => {
    const { c, starts } = await heldTicket();
    c.clock.t = new Date(START.getTime() + 12 * HOUR);
    expect(await starts()).toBe(false);
    // 10 points are left; Birch still keeps 47.5 × the part of the week left, which passes 9 (one more than spare) here.
    c.clock.t = new Date(RESET.getTime() - 24 * HOUR);
    expect(await starts()).toBe(true);
  });

  it("at the weekly reset when nothing is lent, and not before", async () => {
    const { c, starts } = await heldTicket({ lending: false });
    c.clock.t = new Date(RESET.getTime() - MIN);
    expect(await starts()).toBe(false);
    c.clock.t = new Date(RESET.getTime() + MIN);
    expect(await starts()).toBe(true);
  });

  it("when the share is raised, and when the shares are cleared", async () => {
    const { c, starts } = await heldTicket();
    await c.share(c.max.id, [[c.acme, 95], [c.birch, 5]]);
    expect(await starts()).toBe(true);
    await c.endAll();
    await c.share(c.max.id, [[c.acme, 50], [c.birch, 50]]);
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "More", bea) });
    await c.tick();
    expect(await c.held()).toHaveLength(1);
    await c.share(c.max.id, []);
    await c.tick();
    expect(await c.ran(bea)).toHaveLength(1);
  });

  it("after a restart: the new server holds what the old one held, and lets it go at the reset", async () => {
    const { c, starts } = await heldTicket({ lending: false });
    await c.restart();
    expect(await starts()).toBe(false);
    expect(await c.held()).toHaveLength(1);
    c.clock.t = new Date(RESET.getTime() + MIN);
    await c.restart();
    expect(await starts()).toBe(true);
  });

  it.each([
    ["no share while the others add up to 100%", "all_shared", (c: Awaited<ReturnType<typeof overShare>>) => [[c.birch, 100]]],
    ["a share of 0%", "zero_share", (c: Awaited<ReturnType<typeof overShare>>) => [[c.acme, 0], [c.birch, 60]]],
  ] as const)("a company with %s: the hold says the reset won't end it, and a share does", async (_, why, shares) => {
    const c = await overShare({ acme: 0, birch: 5, shares: false });
    await c.share(c.max.id, shares(c) as unknown as Parameters<typeof c.share>[1], false);
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy the list", c.ada) });
    await c.tick();
    expect(readShareHold((await c.wakeOf(c.ada)).statusReason)).toMatchObject({ company: "Acme", why, lending: false });
    // A new week with its first reading changes nothing.
    c.clock.t = new Date(RESET.getTime() + 2 * HOUR);
    await c.reading(c.max.id, 1, 0.1, new Date(RESET.getTime() + 7 * DAY));
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(0);
    await c.share(c.max.id, [[c.acme, 20], [c.birch, 60]], false);
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
  });

  it("a colleague's note held for longer than notes are kept is not dropped", async () => {
    const c = await overShare();
    await c.wake(c.ada, "nudge", { note: "Can you look at the list?" });
    await c.tick();
    expect(await c.held()).toHaveLength(1);
    c.clock.t = new Date(START.getTime() + 9 * HOUR);
    await c.tick();
    expect(await c.held()).toHaveLength(1);
    await c.share(c.max.id, []);
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
  });

  // Longer than the two hours a note is kept: another reason takes the place of the share's while the note waits its turn.
  describe("a colleague's note after a long hold is not dropped", () => {
    const nudges = (c: Awaited<ReturnType<typeof overShare>>) => c.db.select().from(wakes).where(eq(wakes.reason, "nudge"));
    const later = (c: Awaited<ReturnType<typeof overShare>>) => (c.clock.t = new Date(START.getTime() + 9 * HOUR));

    it.each(["ticket first", "note first"])("behind the agent's own held ticket (%s): the ticket starts, then the note", async (order) => {
      const c = await overShare();
      const ticketWake = async () => c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy the list", c.ada) });
      if (order === "ticket first") await ticketWake();
      else await c.wake(c.ada, "nudge", { note: "Can you look at the list?" });
      await c.tick();
      if (order === "ticket first") await c.wake(c.ada, "nudge", { note: "Can you look at the list?" });
      else await ticketWake();
      for (let i = 0; i < 2; i++) await c.tick();
      expect(await c.held()).toHaveLength(2);
      later(c);
      await c.tick();
      expect(await c.held()).toHaveLength(2);
      await c.share(c.max.id, []);
      for (let i = 0; i < 2; i++) await c.tick();
      expect((await c.starts).filter((s) => s.agentId === c.ada)).toHaveLength(1);
      expect((await nudges(c)).map((w) => w.status)).toEqual(["queued"]);
      await c.endAll();
      await c.tick();
      expect((await nudges(c)).map((w) => w.status)).toEqual(["launched"]);
    });

    it("the agent has a run going when the hold ends: the note starts when that run does", async () => {
      const c = await overShare();
      await c.wake(c.ada, "nudge", { note: "Can you look at the list?" });
      await c.tick();
      later(c);
      await c.wake(c.ada, "decision answered", { priority: 3, note: "Yes, please." });
      await c.tick();
      expect(await c.ran(c.ada)).toHaveLength(1);
      await c.share(c.max.id, []);
      for (let i = 0; i < 2; i++) await c.tick();
      expect((await nudges(c)).map((w) => w.status)).toEqual(["queued"]);
      await c.endAll();
      await c.tick();
      expect((await nudges(c)).map((w) => w.status)).toEqual(["launched"]);
    });

    it("more notes than the company has slots: each starts when one is free", async () => {
      const c = await overShare({ company: 3 });
      for (let i = 0; i < 6; i++) await c.wake(await c.agent(c.acme, `Worker ${i}`, c.max.id), "nudge", { note: "Can you look at the list?" });
      await c.tick();
      expect(await c.held()).toHaveLength(6);
      later(c);
      await c.share(c.max.id, []);
      for (let i = 0; i < 6; i++) {
        for (let pass = 0; pass < 2; pass++) await c.tick();
        expect((await nudges(c)).filter((w) => w.status === "dropped")).toEqual([]);
        await c.endAll();
      }
      expect((await nudges(c)).map((w) => w.status)).toEqual(Array(6).fill("launched"));
    });

    it("a high-priority note joins it and clears the reason", async () => {
      const c = await overShare();
      await c.wake(c.ada, "nudge", { note: "Can you look at the list?" });
      await c.tick();
      later(c);
      await c.built.scheduler.notify(c.ada, { reason: "nudge", note: "And the menu, please.", priority: 3 });
      expect(await nudges(c)).toMatchObject([{ status: "queued", statusReason: null }]);
      await c.tick();
      const [w] = await nudges(c);
      expect(isShareHeldReason(w!.statusReason)).toBe(true);
      expect(w!.note).toContain("look at the list");
      expect(w!.note).toContain("the menu");
    });
  });
});

describe("near the line", () => {
  it("runs that have already recorded what they usually cost are not counted twice", async () => {
    // Acme's line is 38 and it has used 34, all of it in the reading, in runs of 2 points each. Four of them still go on.
    const c = await overShare({ acme: 0, birch: 5, lending: false });
    await c.db.delete(costEvents).where(eq(costEvents.costMicros, 0));
    for (let i = 0; i < 17; i++) {
      const id = await c.used(c.max.id, c.acme, 2, 2 + i);
      if (i < 4) await c.db.update(runs).set({ endedAt: null }).where(eq(runs.id, id));
    }
    await c.db.delete(quotaSamples).where(eq(quotaSamples.resetsAt, RESET));
    await c.reading(c.max.id, 39);
    await c.share(c.max.id, [[c.acme, 40], [c.birch, 60]], false);
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", c.ada) });
    await c.tick();
    expect(await c.held()).toEqual([]);
    expect(await c.ran(c.ada)).toHaveLength(1);
  });

  it("a company with no run on the plan yet: its tasks count at what a run there usually costs", async () => {
    const c = (ctx = await setup());
    const [acme, birch] = [await c.company("Acme"), await c.company("Birch")];
    const max = await c.source("Claude Max");
    await c.history(max.id, birch);
    await c.used(max.id, birch, 93);
    await c.reading(max.id, 93);
    await c.share(max.id, [[acme, 1], [birch, 99]], false);
    for (let i = 0; i < 10; i++) {
      const id = await c.agent(acme, `Worker ${i}`, max.id);
      await c.wake(id, "assigned", { ticketId: await c.ticket(acme, `Task ${i}`, id) });
    }
    await c.tick();
    // One run would take more than the 0.95 points that are Acme's, so the second waits.
    expect(await c.db.select().from(runs).where(sql`${runs.endedAt} is null`)).toHaveLength(1);
    expect(await c.held()).toHaveLength(9);
  });

  it("ten waiting tasks: only as many start as fit, for those going count at what the company's runs usually cost", async () => {
    // Nothing is lent: Acme's line is 47.5 and it has used 38 in runs of 2 points each, so 9.5 points are left. Work the meter
    // hasn't shown yet counts at the plan's slow rate (a 1.6th of the normal one: a guess must not hold a company that is
    // inside its share), so a run going counts 1.25: the 8th starts at 46.75 and the 9th would start at 48.
    const c = await overShare({ acme: 0, birch: 5, lending: false });
    await c.db.delete(costEvents).where(eq(costEvents.costMicros, 0));
    for (let i = 0; i < 19; i++) await c.used(c.max.id, c.acme, 2, 12 + i);
    await c.db.delete(quotaSamples).where(eq(quotaSamples.resetsAt, RESET));
    await c.reading(c.max.id, 43);
    // The three weeks before were in runs of 5 points: only the last 14 days make the usual cost, where 2 is the middle one.
    for (let i = 0; i < 10; i++) {
      const id = await c.agent(c.acme, `Worker ${i}`, c.max.id);
      await c.wake(id, "assigned", { ticketId: await c.ticket(c.acme, `Task ${i}`, id) });
    }
    await c.tick();
    const going = (await c.db.select().from(runs).where(sql`${runs.endedAt} is null`)).length;
    expect(going).toBe(8);
    expect(await c.held()).toHaveLength(10 - going);
    // Another pass starts no more while those go on.
    c.clock.t = new Date(START.getTime() + 5 * MIN);
    await c.tick();
    expect(await c.held()).toHaveLength(10 - going);
  });
});

describe("another account", () => {
  /** Acme is over its share of the first account; `second` says how it stands on the next one. */
  const twoAccounts = async (second: "none" | "borrow" | "over") => {
    const c = (ctx = await setup());
    const [acme, birch] = [await c.company("Acme"), await c.company("Birch")];
    const [one, two] = [await c.source("Claude Max", 1), await c.source("Claude Max 2", 2)];
    for (const s of [one, two]) await c.history(s.id, acme);
    await c.used(one.id, acme, 80);
    await c.used(one.id, birch, 5);
    await c.reading(one.id, 85);
    const points = { none: 10, borrow: 55, over: 85 }[second];
    await c.used(two.id, acme, points);
    await c.reading(two.id, points);
    for (const s of [one, two]) await c.share(s.id, [[acme, 50], [birch, 50]]);
    const ada = await c.agent(acme, "Ada", one.id);
    await c.wake(ada, "assigned", { ticketId: await c.ticket(acme, "Tidy", ada) });
    return Object.assign(c, { acme, birch, one, two, ada });
  };

  it("is used when the company is held on the first, with no notice that accounts changed", async () => {
    const c = await twoAccounts("none");
    await c.tick();
    expect((await c.ran(c.ada))[0]).toMatchObject({ fundingSourceId: c.two.id });
    expect((await c.db.select().from(activity)).filter((a) => /account/i.test(a.kind) || /new runs/i.test(a.summary))).toEqual([]);
  });

  it("where the company is inside its share comes before the first, where it would borrow", async () => {
    const c = await twoAccounts("none");
    // Acme now borrows on the first account: over its half, with allowance to spare.
    await c.db.delete(costEvents).where(and(eq(costEvents.fundingSourceId, c.one.id), eq(costEvents.costMicros, 800e6)));
    await c.db.delete(quotaSamples).where(and(eq(quotaSamples.fundingSourceId, c.one.id), eq(quotaSamples.resetsAt, RESET)));
    await c.used(c.one.id, c.acme, 55);
    await c.reading(c.one.id, 60);
    await c.tick();
    expect((await c.ran(c.ada))[0]).toMatchObject({ fundingSourceId: c.two.id });
  });

  it("where it would borrow is still used when it is held on the first", async () => {
    const c = await twoAccounts("borrow");
    await c.tick();
    expect((await c.ran(c.ada))[0]).toMatchObject({ fundingSourceId: c.two.id });
  });

  it("held too: the hold names both accounts", async () => {
    const c = await twoAccounts("over");
    await c.tick();
    expect(readShareHold((await c.wakeOf(c.ada)).statusReason!)).toMatchObject({ company: "Acme", plan: "Claude Max and Claude Max 2" });
  });

  it("never says the work can't start when another account's hold ends by itself", () => {
    const at = (plan: string, why: ShareHold["why"]) => ({ share: "held" as const, until: RESET, hold: { company: "Acme", plan, why, lending: false } });
    expect(readShareHold(shareHoldOf([at("Claude Max", "all_shared"), at("Claude Max 2", "over_share")]))).toMatchObject({ plan: "Claude Max 2", why: "over_share" });
    expect(readShareHold(shareHoldOf([at("Claude Max", "all_shared"), at("Claude Max 2", "all_shared")]))).toMatchObject({ plan: "Claude Max and Claude Max 2", why: "all_shared" });
  });

  it("a used-up account's probe still goes, and the company's other work waits with the share as its reason", async () => {
    const c = await twoAccounts("over");
    await c.db.update(fundingSources).set({ usedUpUntil: new Date(START.getTime() - MIN), usedUpSince: new Date(START.getTime() - HOUR), usedUpResetKnown: false, usedUpWindow: "the weekly limit" }).where(eq(fundingSources.id, c.one.id));
    const bea = await c.agent(c.acme, "Bea", c.one.id);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "More", bea) });
    await c.tick();
    const [a, b] = [await c.ran(c.ada), await c.ran(bea)];
    expect([...a, ...b]).toHaveLength(1);
    expect([...a, ...b][0]!.fundingSourceId).toBe(c.one.id);
    expect(readShareHold((await c.held())[0]!.statusReason!)).toMatchObject({ plan: "Claude Max 2" });
  });
});

describe("no alarm for a hold", () => {
  it("one activity line per company, plan and week, however often the hold ends and starts, and after a restart", async () => {
    const c = await overShare();
    await c.wake(c.ada, "assigned", { ticketId: await c.ticket(c.acme, "Tidy", c.ada) });
    for (let i = 0; i < 4; i++) {
      await c.share(c.max.id, [[c.acme, 50], [c.birch, 50]]);
      const id = await c.agent(c.acme, `Worker ${i}`, c.max.id);
      await c.wake(id, "assigned", { ticketId: await c.ticket(c.acme, `Task ${i}`, id) });
      c.clock.t = new Date(c.clock.t.getTime() + 2 * MIN);
      await c.tick();
      expect((await c.held()).length).toBeGreaterThan(0);
      await c.share(c.max.id, []);
      await c.tick();
      expect(await c.held()).toEqual([]);
      await c.endAll();
      if (i === 1) await c.restart();
    }
    expect((await c.lines()).map((l) => [l.companyId, l.summary])).toEqual([[c.acme.id, "Acme reached its share of Claude Max this week"]]);
  });

  it("every sweep for hours, then across the reset into the next week: no card, no push, one line a week", async () => {
    // Spent on an earlier UTC day whatever hour the test starts: $800 today would rightly raise the owner's spending card.
    const c = await overShare({ lending: false, hoursAgo: 60 });
    const mine = await c.ticket(c.acme, "Tidy", c.ada);
    await c.wake(c.ada, "assigned", { ticketId: mine });
    await c.tick();
    const cardsBefore = (await c.db.select().from(decisions)).length;
    const pushesBefore = (await c.db.select().from(notifications)).length;
    for (let h = 0; h < 30; h += 3) {
      c.clock.t = new Date(START.getTime() + h * HOUR);
      await c.reading(c.max.id, 85);
      await c.tick();
      await c.built.watchdog.run();
      await c.built.sweeps.run();
      await c.built.ledger.pass();
    }
    // Nobody was woken to chase it either.
    expect(await c.db.select().from(wakes)).toHaveLength(1);
    const cards = (await c.db.select().from(decisions)).slice(cardsBefore);
    expect(cards.map((d) => d.question)).toEqual([]);
    // The daily summary still comes, and doesn't call the held ticket stuck.
    const told = (await c.db.select().from(notifications)).slice(pushesBefore);
    expect(told.filter((n) => !/daily summary/.test(n.title)).map((n) => n.title)).toEqual([]);
    for (const n of told) expect(n.body).toContain("No tickets are stuck past their limit.");
    expect(await c.held()).toHaveLength(1);
    expect(await c.lines()).toHaveLength(1);

    // The reset: it starts with nobody doing anything. Acme then uses its half again in the new week.
    c.clock.t = new Date(RESET.getTime() + MIN);
    await c.tick();
    expect(await c.ran(c.ada)).toHaveLength(1);
    await c.endAll();
    c.clock.t = new Date(RESET.getTime() + 2 * DAY);
    await c.used(c.max.id, c.acme, 60, 5);
    await c.reading(c.max.id, 60, 0.1, new Date(RESET.getTime() + 7 * DAY));
    const bea = await c.agent(c.acme, "Bea", c.max.id);
    await c.wake(bea, "assigned", { ticketId: await c.ticket(c.acme, "Next week", bea) });
    await c.tick();
    expect(await c.ran(bea)).toEqual([]);
    expect(await c.lines()).toHaveLength(2);
  });
});
