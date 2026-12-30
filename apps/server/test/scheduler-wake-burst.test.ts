// BOS-3815: a burst of wakes must not cost wakes x wakes database reads.
//
// Measured on BOS-3799: a sweep queued about 96 wakes while no runner was connected; each new wake chained one more full
// pass, and each pass read the agent, company, runner, ticket state, urgent flag and caps one wake at a time. The next 20 s
// ran about 19,000 queries and the owner's pages waited 12-22 s behind them. These tests count statements, not time, so
// they hold on any machine: a pass's reads must not grow with the number of waiting wakes, and calls to tick() made while
// a pass is busy must merge into one more pass.
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, fundingSources, settings, tickets, wakes } from "../src/db/schema.js";
import { RUNNER_OFFLINE } from "../src/services/chat.js";
import { signedInOwner } from "./helpers/owner-session.js";

/**
 * The most statements one queue pass may send with any number of waiting wakes that are already marked (no status to
 * write): the queue read, the hold, runs, limits, budgets, paused flags, fence rows, and the four reads of the wakes'
 * agents, companies, runners and tickets. Old code sent about 9 more per waiting wake (agent three times, ticket state
 * twice, caps, urgent, company, runner): 66 statements for 6 wakes, 552 for 60. This branch sends 16 for 10 or 100; the
 * bound leaves room for a few new per-pass reads, not per-wake ones.
 */
const PASS_BOUND = 30;

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

async function setup(opts: { tickOnWake?: boolean; limits?: Record<string, number>; wakeModel?: boolean } = {}) {
  const { db, close: closeDb } = await openPglite();
  // Count every statement the app sends to the database.
  const client = (db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const query = client.query.bind(client);
  const counter = { n: 0 };
  client.query = async (...a: unknown[]) => {
    counter.n++;
    return query(...a);
  };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: opts.tickOnWake ?? false, limits: { quickBatchMs: 0, ...opts.limits }, workspaceRoot: "/ws" });
  close = async () => {
    await built.app.close();
    await closeDb();
  };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Burst Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const workers: string[] = [];
  for (let i = 0; i < 12; i++) workers.push(((await req("POST", `/api/companies/${company.id}/agents`, { name: `Worker ${i}` })).json() as { id: string }).id);
  if (opts.wakeModel) {
    // A saved wake model for the burst's wake kind, with a funding source every worker's harness can use.
    await db.update(agents).set({ agentKind: "opencode", model: "synthetic/own" }).where(eq(agents.companyId, company.id));
    const [source] = await db.insert(fundingSources).values({ name: "Synthetic", kind: "subscription", provider: "synthetic" }).returning();
    await db.insert(settings).values({ key: `wake_model:${company.id}`, value: { assigned: { model: "synthetic/cheap", provider: "synthetic", fundingSourceId: source!.id } } });
  }
  // Nothing from the setup is left waiting.
  await built.scheduler.settled();
  await db.update(wakes).set({ status: "dropped", statusReason: "test setup" });
  let made = 0;
  /** n ready tickets spread over the workers, each with one "assigned" wake queued through notify(), one after another. */
  const assign = async (n: number) => {
    const rows = Array.from({ length: n }, (_, i) => ({ companyId: company.id, projectId: project.id, title: `Ticket ${made + i}`, assigneeAgentId: workers[(made + i) % workers.length]!, systemState: "ready" as const }));
    const ids = (await db.insert(tickets).values(rows).returning({ id: tickets.id, agentId: tickets.assigneeAgentId })).map((t) => ({ id: t.id, agentId: t.agentId! }));
    made += n;
    for (const t of ids) await built.scheduler.notify(t.agentId, { ticketId: t.id, reason: "assigned" });
  };
  /** Statements sent while fn runs. */
  const count = async (fn: () => Promise<unknown>) => {
    const before = counter.n;
    await fn();
    return counter.n - before;
  };
  const offline = async () => (await db.select().from(wakes)).filter((w) => w.status === "queued" && w.statusReason === RUNNER_OFFLINE);
  return { ...built, db, req, company, project, reg, workers, assign, count, offline };
}

describe("scheduler: a burst of wakes (BOS-3815)", () => {
  it("wakes queued one after another through notify cost statements in proportion to their number, not its square", async () => {
    // Each notify() starts a pass (tickOnWake), as a sweep's wakes do on the live server. The count is everything the
    // burst sends until the last pass ends: the passes plus notify()'s own few writes per wake, which are linear anyway.
    const burst = async (n: number) => {
      const ctx = await setup({ tickOnWake: true });
      const statements = await ctx.count(async () => {
        await ctx.assign(n);
        await ctx.scheduler.settled();
      });
      expect(await ctx.offline()).toHaveLength(n);
      await close?.();
      close = null;
      return statements;
    };
    const hundred = await burst(100);
    const twoHundred = await burst(200);
    console.log(`BOS-3815 burst through notify: 100 wakes ${hundred} statements, 200 wakes ${twoHundred}`);
    // Linear cost doubles; old code, one pass per wake over every waiting wake, about quadruples.
    expect(twoHundred / hundred, `100 wakes: ${hundred} statements, 200 wakes: ${twoHundred}`).toBeLessThanOrEqual(2.5);
  });

  it(`one pass over 100 waiting wakes sends at most ${PASS_BOUND} statements, as many as over 10`, async () => {
    const ctx = await setup();
    await ctx.assign(10);
    await ctx.scheduler.tickOnce(); // marks each wake "runner offline"; the next pass has nothing to write
    const ten = await ctx.count(() => ctx.scheduler.tickOnce());
    await ctx.assign(90);
    await ctx.scheduler.tickOnce();
    const hundred = await ctx.count(() => ctx.scheduler.tickOnce());
    expect(await ctx.offline()).toHaveLength(100);
    console.log(`BOS-3815 one pass: 10 waiting wakes ${ten} statements, 100 waiting wakes ${hundred}`);
    expect(hundred, `10 wakes: ${ten} statements, 100 wakes: ${hundred}`).toBeLessThanOrEqual(PASS_BOUND);
    expect(hundred).toBe(ten);
  });

  it(`with a wake model saved, one pass over 100 waiting wakes still sends at most ${PASS_BOUND} statements, as many as over 10`, async () => {
    const ctx = await setup({ wakeModel: true });
    await ctx.assign(10);
    await ctx.scheduler.tickOnce(); // marks each wake "runner offline"; the next pass has nothing to write
    const ten = await ctx.count(() => ctx.scheduler.tickOnce());
    await ctx.assign(90);
    await ctx.scheduler.tickOnce();
    const hundred = await ctx.count(() => ctx.scheduler.tickOnce());
    expect(await ctx.offline()).toHaveLength(100);
    console.log(`BOS-3815 one pass with a wake model: 10 waiting wakes ${ten} statements, 100 waiting wakes ${hundred}`);
    expect(hundred, `10 wakes: ${ten} statements, 100 wakes: ${hundred}`).toBeLessThanOrEqual(PASS_BOUND);
    expect(hundred).toBe(ten);
  });

  it("tick() calls made while a pass runs lead to one more pass, which still sees every wake", async () => {
    const ctx = await setup();
    await ctx.assign(12);
    let passes = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const tickOnce = ctx.scheduler.tickOnce.bind(ctx.scheduler);
    ctx.scheduler.tickOnce = async () => {
      // The first pass stays busy until the test lets it go, so the calls below arrive while a pass runs.
      if (++passes === 1) await gate;
      return tickOnce();
    };
    const first = ctx.scheduler.tick();
    await new Promise((r) => setImmediate(r));
    expect(passes).toBe(1);
    // 49 calls during the busy pass: one more pass is queued and the rest join it.
    const calls = Array.from({ length: 49 }, () => ctx.scheduler.tick());
    expect(new Set(calls).size).toBe(1);
    // A wake made while they wait: the queued pass has not started yet, so it must pick this one up.
    await ctx.assign(1);
    open();
    await Promise.all([first, ...calls]);
    expect(passes).toBe(2);
    expect(await ctx.offline()).toHaveLength(13);
    // Once those are done, a new call gets a pass of its own.
    await ctx.scheduler.tick();
    expect(passes).toBe(3);
  });

  it("with the runner connected, a burst still starts exactly what the limits allow and moves those tickets", async () => {
    // Two company slots (with more than two, one is kept free for a card, DR-002).
    const ctx = await setup({ limits: { company: 2, total: 10 } });
    const started: string[] = [];
    const release = ctx.runners.connect(ctx.reg.runnerId, (c) => {
      if (c.type === "run.start") started.push(c.runId);
      return true;
    });
    try {
      await ctx.assign(24);
      const result = await ctx.scheduler.tickOnce();
      expect(result.launched).toBe(2);
      expect(started).toHaveLength(2);
      const all = (await ctx.db.select().from(wakes)).filter((w) => w.statusReason !== "test setup");
      const launched = all.filter((w) => w.status === "launched");
      // One run per agent, each on its own ticket, and each of those tickets started.
      expect(new Set(launched.map((w) => w.agentId)).size).toBe(2);
      const ticketRows = await ctx.db.select().from(tickets);
      for (const w of launched) expect(ticketRows.find((t) => t.id === w.ticketId)?.systemState).toBe("in_progress");
      // The rest wait, each for its agent's slot (the two that started) or the company's, never for nothing.
      const queued = all.filter((w) => w.status === "queued");
      expect(queued).toHaveLength(22);
      const busy = new Set(launched.map((w) => w.agentId));
      const reasons = new Set(queued.map((w) => `${busy.has(w.agentId) ? "busy agent" : "other agent"}: ${w.statusReason}`));
      expect(reasons.size, [...reasons].join(" | ")).toBe(2);
    } finally {
      release();
    }
  });
});
