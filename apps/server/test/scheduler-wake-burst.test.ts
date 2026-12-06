// BOS-3815: a burst of wakes must not cost wakes x wakes database reads.
//
// Measured on BOS-3799: a sweep queued about 96 wakes while no runner was connected; each new wake chained one more full
// pass, and each pass read the agent, company, runner, ticket state, urgent flag and caps one wake at a time. The next 20 s
// ran about 19,000 queries and the owner's pages waited 12-22 s behind them. These tests count statements, not time, so
// they hold on any machine: a pass's reads must not grow with the number of waiting wakes, and calls to tick() made while
// a pass is busy must merge into one more pass.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets, wakes } from "../src/db/schema.js";
import { RUNNER_OFFLINE } from "../src/services/chat.js";
import { signedInOwner } from "./helpers/owner-session.js";

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

async function setup(limits: Record<string, number> = {}) {
  const { db, close: closeDb } = await openPglite();
  // Count every statement the app sends to the database.
  const client = (db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const query = client.query.bind(client);
  const counter = { n: 0 };
  client.query = async (...a: unknown[]) => {
    counter.n++;
    return query(...a);
  };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, ...limits }, workspaceRoot: "/ws" });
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
  let made = 0;
  /** Queues one "assigned" wake per new ticket, spread over the workers. */
  const assign = async (n: number) => {
    for (let i = 0; i < n; i++, made++) await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${made}`, assigneeAgentId: workers[made % workers.length] });
  };
  /** Statements one call of fn sends. */
  const count = async (fn: () => Promise<unknown>) => {
    const before = counter.n;
    await fn();
    return counter.n - before;
  };
  return { ...built, db, req, company, project, reg, workers, assign, count };
}

describe("scheduler: a burst of wakes (BOS-3815)", () => {
  it("a pass's reads do not grow with the number of waiting wakes", async () => {
    const ctx = await setup();
    await ctx.assign(6);
    await ctx.scheduler.tickOnce(); // marks each wake "runner offline"; the next pass writes nothing
    const few = await ctx.count(() => ctx.scheduler.tickOnce());
    await ctx.assign(54);
    await ctx.scheduler.tickOnce();
    const many = await ctx.count(() => ctx.scheduler.tickOnce());
    const waiting = (await ctx.db.select().from(wakes)).filter((w) => w.status === "queued" && w.statusReason === RUNNER_OFFLINE);
    expect(waiting).toHaveLength(60);
    // Old code read about 9 rows per waiting wake (agent twice in the pass and once in launch, ticket state twice, caps,
    // urgent, company, runner): 66 statements for 6 wakes, 552 for 60. Now the facts are read once per pass, whatever the
    // number of wakes.
    expect(many - few, `6 wakes: ${few} statements, 60 wakes: ${many}`).toBeLessThanOrEqual(5);
  });

  it("tick() calls made while a pass is busy merge into one more pass, which still sees every wake", async () => {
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
    const offline = (await ctx.db.select().from(wakes)).filter((w) => w.status === "queued" && w.statusReason === RUNNER_OFFLINE);
    expect(offline).toHaveLength(13);
    // Once those are done, a new call gets a pass of its own.
    await ctx.scheduler.tick();
    expect(passes).toBe(3);
  });

  it("with the runner connected, a burst still starts exactly what the limits allow and moves those tickets", async () => {
    // Two company slots (with more than two, one is kept free for a card, DR-002).
    const ctx = await setup({ company: 2, total: 10 });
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
      const all = await ctx.db.select().from(wakes);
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
