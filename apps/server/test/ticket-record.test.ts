import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, checkWorkers, costEvents, fundingSources, projects, runners as runnersT, runs, ticketTransitions, tickets } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const [t] = await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title: "Add rate limiting", systemState: "in_progress" }).returning();
  return { ...built, db, close, req, co, project, dev, ticketId: t!.id };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

describe("ticket record (BOS-2175)", () => {
  it("is empty for a ticket nothing has happened on", async () => {
    const res = await ctx.req("GET", `/api/tickets/${ctx.ticketId}/record`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null });
  });

  it("counts runs and errors, sums spend, and reports the cap and the last finished check", async () => {
    const co = ctx.co.company.id;
    const [src] = await ctx.db.insert(fundingSources).values({ name: "Key", kind: "subscription", provider: "anthropic" }).returning();
    const mk = (outcome: string) => ctx.db.insert(runs).values({ companyId: co, agentId: ctx.dev.id, ticketId: ctx.ticketId, outcome, endedAt: new Date() }).returning();
    const [a] = await mk("end_turn");
    const [b] = await mk("error: boom");
    for (const [run, micros] of [[a, 1_500_000], [b, 500_000]] as const) {
      await ctx.db.insert(costEvents).values({ runId: run!.id, fundingSourceId: src!.id, companyId: co, costMicros: micros });
    }
    await ctx.db.update(tickets).set({ costCapMicros: 5_000_000 }).where(eq(tickets.id, ctx.ticketId));
    const base = { companyId: co, projectId: ctx.project.id, ticketId: ctx.ticketId, kind: "merge", commit: "c", tree: "t" };
    await ctx.db.insert(checkJobs).values({ ...base, state: "failed", endedAt: new Date(Date.now() - 60_000) });
    await ctx.db.insert(checkJobs).values({ ...base, state: "passed", scope: "quick", endedAt: new Date() });
    await ctx.db.insert(checkJobs).values({ ...base, state: "running" });

    const body = (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/record`)).json();
    expect(body).toMatchObject({
      runs: { total: 2, errored: 1 },
      spendMicros: 2_000_000,
      capMicros: 5_000_000,
      lastCheck: { result: "pass", what: "merge", scope: "quick" },
      currentCheck: { state: "running", what: "merge" },
    });
  });

  it("BOS-3137: reports a queued check when none has finished, and counts a stuck check as the last one", async () => {
    const base = { companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: ctx.ticketId, kind: "pre_review", scope: "quick", commit: "c", tree: "t" };
    await ctx.db.insert(checkJobs).values({ ...base, state: "queued" });
    await ctx.db.insert(checkJobs).values({ ...base, state: "cancelled", endedAt: new Date() });
    let body = (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/record`)).json();
    expect(body).toMatchObject({ lastCheck: null, currentCheck: { state: "queued", what: "quick" } });

    await ctx.db.insert(checkJobs).values({ ...base, scope: "full", state: "stuck", endedAt: new Date() });
    body = (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/record`)).json();
    expect(body).toMatchObject({ lastCheck: { result: "stuck", what: "full" }, currentCheck: { state: "queued", what: "quick" } });
  });

  it("falls back to the project's cap and answers 404 for an unknown ticket", async () => {
    await ctx.db.update(projects).set({ ticketCostCapMicros: 3_000_000 }).where(eq(projects.id, ctx.project.id));
    expect((await ctx.req("GET", `/api/tickets/${ctx.ticketId}/record`)).json().capMicros).toBe(3_000_000);
    expect((await ctx.req("GET", `/api/tickets/${crypto.randomUUID()}/record`)).statusCode).toBe(404);
  });
});

describe("ticket checks list (BOS-2371)", () => {
  it("is empty for a ticket with no checks, and 404 for an unknown ticket", async () => {
    expect((await ctx.req("GET", `/api/tickets/${ctx.ticketId}/checks`)).json()).toEqual({ checks: [] });
    expect((await ctx.req("GET", `/api/tickets/${crypto.randomUUID()}/checks`)).statusCode).toBe(404);
  });

  it("lists every check newest first with what, machine and the first failing line", async () => {
    const co = ctx.co.company.id;
    const [worker] = await ctx.db.insert(checkWorkers).values({ name: "Big box", tokenHash: "h1" }).returning();
    const [runner] = await ctx.db.insert(runnersT).values({ companyId: co, tokenHash: "h2" }).returning();
    const base = { companyId: co, projectId: ctx.project.id, ticketId: ctx.ticketId, commit: "c", tree: "t" };
    const at = (minsAgo: number) => new Date(Date.UTC(2026, 10, 20, 12, 0) - minsAgo * 60_000);
    await ctx.db.insert(checkJobs).values({ ...base, kind: "pre_review", scope: "quick", state: "failed", runnerId: runner!.id, queuedAt: at(30), startedAt: at(29), endedAt: at(25), logTail: "ok one\n FAIL  test/foo.test.ts > adds up\nmore" });
    await ctx.db.insert(checkJobs).values({ ...base, kind: "merge", state: "stuck", workerId: worker!.id, queuedAt: at(20), startedAt: at(19), endedAt: at(10), reason: "no output for 15 minutes" });
    await ctx.db.insert(checkJobs).values({ ...base, kind: "pre_review", scope: "full", state: "passed", workerId: worker!.id, queuedAt: at(9), startedAt: at(8), endedAt: at(2), logTail: "error: noise in a passing log" });
    await ctx.db.insert(checkJobs).values({ ...base, kind: "merge", state: "running", runnerId: runner!.id, queuedAt: at(1.5), startedAt: at(1) });
    await ctx.db.insert(checkJobs).values({ ...base, kind: "pre_review", scope: "quick", state: "queued", queuedAt: at(1) });
    // Another ticket's check must not show.
    const [other] = await ctx.db.insert(tickets).values({ companyId: co, projectId: ctx.project.id, title: "Other" }).returning();
    await ctx.db.insert(checkJobs).values({ ...base, ticketId: other!.id, kind: "merge", state: "failed" });

    const { checks } = (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/checks`)).json() as { checks: Array<Record<string, unknown>> };
    expect(checks.map((c) => [c.what, c.state, c.machine])).toEqual([
      ["quick", "queued", null],
      ["merge", "running", "company runner"],
      ["full", "passed", "Big box"],
      ["merge", "stuck", "Big box"],
      ["quick", "failed", "company runner"],
    ]);
    expect(checks[0]!.startedAt).toBeNull();
    expect(checks[1]).toMatchObject({ startedAt: at(1).toISOString(), endedAt: null, firstLine: null }); // running: the page counts to now
    expect(checks[2]!.firstLine).toBeNull(); // a passed check has no failing line, whatever its log says
    expect(checks[3]!.firstLine).toBe("no output for 15 minutes"); // no log: the recorded reason
    expect(checks[4]!.firstLine).toContain("test/foo.test.ts");
    expect(checks[4]).toMatchObject({ startedAt: at(29).toISOString(), endedAt: at(25).toISOString() });
  });

  it("stops at the newest 50", async () => {
    const base = { companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: ctx.ticketId, kind: "pre_review", commit: "c", tree: "t", state: "passed" };
    await ctx.db.insert(checkJobs).values(Array.from({ length: 51 }, (_, i) => ({ ...base, queuedAt: new Date(Date.UTC(2026, 10, 20, 12, i)) })));
    const { checks } = (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/checks`)).json() as { checks: Array<{ queuedAt: string }> };
    expect(checks).toHaveLength(50);
    expect(checks[0]!.queuedAt).toBe(new Date(Date.UTC(2026, 10, 20, 12, 50)).toISOString());
    expect(checks.at(-1)!.queuedAt).toBe(new Date(Date.UTC(2026, 10, 20, 12, 1)).toISOString());
  });
});

describe("ticket state history (BOS-2419)", () => {
  it("lists the ticket's transitions oldest first, flags a history that starts mid-way, and 404s an unknown ticket", async () => {
    const co = ctx.co.company.id;
    const rows = async () => (await ctx.req("GET", `/api/tickets/${ctx.ticketId}/state-history`)).json() as { complete: boolean; transitions: Array<{ from: string | null; to: string }> };
    await ctx.db.delete(ticketTransitions).where(eq(ticketTransitions.ticketId, ctx.ticketId));
    expect(await rows()).toMatchObject({ complete: false, transitions: [] });
    const base = { companyId: co, ticketId: ctx.ticketId };
    await ctx.db.insert(ticketTransitions).values({ ...base, fromState: "review", toState: "in_progress", at: new Date(2000) });
    await ctx.db.insert(ticketTransitions).values({ ...base, fromState: "backlog", toState: "review", at: new Date(1000) });
    const mid = await rows();
    expect(mid.complete).toBe(false);
    expect(mid.transitions.map((t) => t.to)).toEqual(["review", "in_progress"]);
    await ctx.db.insert(ticketTransitions).values({ ...base, fromState: null, toState: "backlog", at: new Date(500) });
    expect((await rows()).complete).toBe(true);
    expect((await ctx.req("GET", `/api/tickets/${crypto.randomUUID()}/state-history`)).statusCode).toBe(404);
  });
});

describe("ticket record: a slow runner diff (BOS-3727)", () => {
  // The route in isolation, with a runner diff we control. The owner group adds only auth.
  async function route(changedPaths: (id: string) => Promise<string[] | null>) {
    const { default: Fastify } = await import("fastify");
    const { ticketRecordRoutes } = await import("../src/routes/ticket-record.js");
    const app = Fastify();
    ticketRecordRoutes(app, ctx.db, { changedPaths, liveDiffMs: 30 });
    return app;
  }
  const filesChanged = async (app: Awaited<ReturnType<typeof route>>) => ((await app.inject({ method: "GET", url: `/api/tickets/${ctx.ticketId}/record` })).json() as { filesChanged: number | null }).filesChanged;

  it("answers from the recorded files when the runner's diff never comes back", async () => {
    await ctx.db.update(tickets).set({ diffFiles: ["a.ts", "b.ts", "c.ts"] }).where(eq(tickets.id, ctx.ticketId));
    const app = await route(() => new Promise<string[]>(() => {}));
    expect(await filesChanged(app)).toBe(3);
    await app.close();
  });

  it("answers with no count, not an error, when the runner fails and nothing was recorded", async () => {
    const app = await route(() => Promise.reject(new Error("runner busy")));
    expect(await filesChanged(app)).toBeNull();
    await app.close();
  });

  // BOS-3727: the record call's database work must not grow with the ticket's history. Same route, same ticket,
  // 5 runs/transitions/checks against 150 of each: the statements counted must match. A per-row lookup (a query per
  // run or per check) would make the second count larger. No time limit: it counts statements.
  it("issues the same number of queries for a small and a large ticket", async () => {
    const statements: string[] = [];
    const counted = await openPglite(undefined, { logQuery: (q) => statements.push(q) });
    try {
      const mk = async (n: number) => {
        const [t] = await counted.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: `T${n}`, systemState: "in_progress" }).returning();
        return t!.id;
      };
      // The counted db has its own tables: copy the company, project and agent in first.
      const [co] = await ctx.db.select().from((await import("../src/db/schema.js")).companies);
      await counted.db.insert((await import("../src/db/schema.js")).companies).values(co!);
      const [proj] = await ctx.db.select().from(projects);
      await counted.db.insert(projects).values(proj!);
      const [agent] = await ctx.db.select().from((await import("../src/db/schema.js")).agents);
      await counted.db.insert((await import("../src/db/schema.js")).agents).values(agent!);
      const [src] = await counted.db.insert(fundingSources).values({ name: "Key", kind: "subscription", provider: "anthropic" }).returning();
      const seed = async (id: string, n: number) => {
        for (let i = 0; i < n; i++) {
          const [run] = await counted.db.insert(runs).values({ companyId: co!.id, agentId: agent!.id, ticketId: id, outcome: i % 3 === 0 ? "error: x" : "done" }).returning();
          await counted.db.insert(costEvents).values({ companyId: co!.id, runId: run!.id, fundingSourceId: src!.id, costMicros: 10 } as typeof costEvents.$inferInsert);
          await counted.db.insert(ticketTransitions).values({ companyId: co!.id, ticketId: id, fromState: "backlog", toState: "in_progress" } as typeof ticketTransitions.$inferInsert);
          await counted.db.insert(checkJobs).values({ companyId: co!.id, projectId: proj!.id, ticketId: id, kind: "pre_review", scope: "quick", commit: "c", tree: "t", state: "passed", endedAt: new Date() });
        }
      };
      const small = await mk(1);
      const large = await mk(2);
      await seed(small, 5);
      await seed(large, 150);
      const { default: Fastify } = await import("fastify");
      const { ticketRecordRoutes } = await import("../src/routes/ticket-record.js");
      const app = Fastify();
      ticketRecordRoutes(app, counted.db, { changedPaths: async () => ["a.ts"] });
      const count = async (id: string) => {
        statements.length = 0;
        const res = await app.inject({ method: "GET", url: `/api/tickets/${id}/record` });
        expect(res.statusCode).toBe(200);
        return { n: statements.length, body: res.json() as { runs: { total: number } } };
      };
      const a = await count(small);
      const b = await count(large);
      expect(a.body.runs.total).toBe(5);
      expect(b.body.runs.total).toBe(150);
      expect(b.n).toBe(a.n);
      await app.close();
    } finally {
      await counted.close();
    }
  });

  it("prefers the live files when the runner answers in time", async () => {
    await ctx.db.update(tickets).set({ diffFiles: ["old.ts"] }).where(eq(tickets.id, ctx.ticketId));
    const app = await route(async () => ["a.ts", "b.ts"]);
    expect(await filesChanged(app)).toBe(2);
    await app.close();
  });
});
