// BOS-4674: each company's part of a subscription's own weekly reading, from the rows the server stores to the Funding
// card's status. The split itself is tested in packages/shared/test/plan-share.test.ts; this covers what is read and how.
// Every time is counted back from now, so no date is fixed here.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, gt, gte, notExists, sql, type SQL } from "drizzle-orm";
import { shareLending } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, engagements, quotaSamples, runs } from "../src/db/schema.js";
import { planShareAccuracy, uncostedRuns, weeklyShares, type WeeklyShare } from "../src/services/plan-share.js";
import { servedBy } from "../src/services/served-account.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const HOUR = 3_600_000;
const NOW = new Date();
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
/** 10,000 written tokens and a little else: every run here uses the same, so equal work gives equal parts. */
const TOKENS = { inputTokens: 1_000, outputTokens: 10_000, cachedReadTokens: 500_000, cachedWriteTokens: 20_000 };

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const source = async (name: string, provider = "anthropic", kind = "subscription") => ({ provider, ...((await req("POST", "/api/funding-sources", { name, kind, provider })).json() as { id: string }) });
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  const agent = async (companyId: string, name: string, paidFrom: string) => {
    const a = (await req("POST", `/api/companies/${companyId}/agents`, { name })).json() as { id: string };
    await db.update(agents).set({ fundingSourceId: paidFrom }).where(eq(agents.id, a.id));
    return a.id;
  };
  const reading = (sourceId: string, points: number, hoursAgo: number, resetsIn = 48, window = "seven_day") =>
    db.insert(quotaSamples).values({ fundingSourceId: sourceId, window, utilization: points / 100, resetsAt: ago(-resetsIn), observedAt: ago(hoursAgo) });
  /** A run that ended `hoursAgo`, with its cost row as the server writes it; `usd` null: no cost row, 0: a row of nothing. */
  const run = async (r: { on: string; co: string; agent: string; hoursAgo: number; usd: number | null; model?: string; engagementId?: string }) => {
    const [row] = await db.insert(runs).values({ companyId: r.co, agentId: r.agent, fundingSourceId: r.on, model: r.model ?? "claude-opus-5-5", engagementId: r.engagementId, startedAt: ago(r.hoursAgo + 0.2), endedAt: ago(r.hoursAgo), ...TOKENS }).returning();
    if (r.usd !== null) await db.insert(costEvents).values({ fundingSourceId: r.on, companyId: r.co, agentId: r.agent, runId: row!.id, engagementId: r.engagementId, model: r.model ?? "claude-opus-5-5", costMicros: r.usd * 1e6, occurredAt: ago(r.hoursAgo) });
  };
  const status = async (id: string) => (await req("GET", `/api/funding-sources/${id}/status?tz=UTC`)).json() as { weeklyShares: WeeklyShare[]; byCompany: unknown[] };
  /** The parts by name, in points, with the last line; checks they add up to the reading. */
  const split = (w: WeeklyShare | undefined) => {
    expect(w).toBeDefined();
    expect(w!.parts.reduce((n, p) => n + p.share, w!.outside)).toBe(w!.total);
    return { total: w!.total / 10, outside: w!.outside / 10, ...Object.fromEntries(w!.parts.map((p) => [p.name, p.share / 10])) };
  };
  return { ...built, db, close, req, source, company, agent, reading, run, status, split };
}

/** Three weeks before this one at $10 a point, so the plan's normal rise is known. */
async function history(c: Awaited<ReturnType<typeof setup>>, on: string, co: string, agentId: string) {
  for (let w = 1; w <= 3; w++)
    for (let i = 1; i <= 8; i++) {
      const at = 120 + w * 168 - i * 12;
      await c.run({ on, co, agent: agentId, hoursAgo: at + 1, usd: 50 });
      await c.reading(on, i * 5, at, -(120 + (w - 1) * 168));
    }
}

describe("each company's part of the weekly reading (BOS-4674)", () => {
  it("is on the subscription's status, by cost, for every weekly limit and no other, and adds up to the reading", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const credit = await c.source("Credit", "openai", "api_credit");
    const [a, b] = [await c.company("Acme"), await c.company("Birch")];
    const [ada, ben] = [await c.agent(a, "Ada", max.id), await c.agent(b, "Ben", max.id)];
    await c.run({ on: max.id, co: a, agent: ada, hoursAgo: 20, usd: 30 });
    await c.run({ on: max.id, co: b, agent: ben, hoursAgo: 10, usd: 10 });
    await c.run({ on: max.id, co: a, agent: ada, hoursAgo: 130, usd: 500 }); // last week
    await c.reading(max.id, 40, 0.1);
    await c.reading(max.id, 90, 0.1, 3, "five_hour");
    const s = await c.status(max.id);
    expect(s.weeklyShares.map((w) => w.window)).toEqual(["seven_day"]);
    expect(c.split(s.weeklyShares[0])).toEqual({ total: 40, outside: 0, Acme: 30, Birch: 10 });
    expect((await c.status(credit.id)).weeklyShares).toEqual([]);
  });

  it("counts a missing cost and a model with no price from their tokens", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const cos = [];
    for (const name of ["Acme", "Birch", "Cedar"]) {
      const id = await c.company(name);
      cos.push({ id, agent: await c.agent(id, `${name} worker`, max.id) });
    }
    const [a, b, d] = cos;
    await c.run({ on: max.id, co: a!.id, agent: a!.agent, hoursAgo: 20, usd: null });
    await c.run({ on: max.id, co: b!.id, agent: b!.agent, hoursAgo: 15, usd: 0 });
    await c.run({ on: max.id, co: d!.id, agent: d!.agent, hoursAgo: 10, usd: null, model: "nobody-prices-this" });
    await c.reading(max.id, 6, 0.1);
    const got = c.split((await c.status(max.id)).weeklyShares[0]) as Record<string, number>;
    // The same tokens three ways: priced from the list, a row of nothing, and no price at all.
    expect(got.Acme).toBeGreaterThan(0);
    expect(Math.abs(got.Acme! - got.Birch!)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(got.Acme! - got.Cedar!)).toBeLessThanOrEqual(0.1);
  });

  it("puts the saved shares and the hourly stretches on the card's status, so the page and the hold read shareLending on one set of figures (BOS-4677)", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const [a, b] = [await c.company("Acme"), await c.company("Birch")];
    const [ada, ben] = [await c.agent(a, "Ada", max.id), await c.agent(b, "Ben", max.id)];
    await c.run({ on: max.id, co: a, agent: ada, hoursAgo: 20, usd: 60 });
    await c.run({ on: max.id, co: b, agent: ben, hoursAgo: 10, usd: 20 });
    await c.reading(max.id, 40, 0.1);
    const saved = await c.req("PUT", `/api/funding-sources/${max.id}/shares`, {
      shares: [
        { companyId: a, percent: 50 },
        { companyId: b, percent: 40 },
      ],
      lending: true,
    });
    expect(saved.statusCode).toBe(200);
    const s = (await c.req("GET", `/api/funding-sources/${max.id}/status?tz=UTC`)).json() as {
      shares: { lending: boolean; total: number; shares: Array<{ companyId: string; percent: number }>; noShare: Array<{ companyId: string }> };
      weeklyShares: WeeklyShare[];
    };
    expect(s.shares).toEqual({
      lending: true,
      total: 90,
      shares: [
        { companyId: a, name: "Acme", percent: 50 },
        { companyId: b, name: "Birch", percent: 40 },
      ],
      noShare: [],
    });
    const w = s.weeklyShares[0]!;
    expect(w.steps?.length).toBeGreaterThan(0);
    expect(w.weekLeft).toBeGreaterThan(0);
    expect(w.weekEndsAt).toBe(w.resetsAt);
    const stepTotal = (w.steps ?? []).reduce((n, st) => n + Object.values(st.used).reduce((x, y) => x + y, 0) + (st.outside ?? 0), 0);
    expect(stepTotal).toBeCloseTo(w.total / 10, 1);
    const standing = shareLending({ holdAt: 95, lending: true, shares: { [a]: 50, [b]: 40 }, companies: [a, b], steps: w.steps ?? [], weekLeft: w.weekLeft ?? 0 });
    expect(standing.companies[a]!.used).toBeCloseTo(30, 0);
    expect(standing.companies[b]!.used).toBeCloseTo(10, 0);
    expect(standing.companies[a]!.line).toBeCloseTo(47.5, 3);
    expect(standing.companies[b]!.kept).toBeGreaterThan(0);
    // The card takes the row figures and "held" from the hold's own rule (BOS-4676), not from its own sum.
    expect(w.standing?.[a]).toMatchObject({ used: 30, line: 47.5, mayStart: true, held: null, inside: true });
    expect(w.standing?.[b]).toMatchObject({ used: 10, mayStart: true, held: null, inside: true });
  });

  it("moves an old reading forward by the runs since, and starts everyone again after the weekly reset with nobody doing anything", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const [a, b] = [await c.company("Acme"), await c.company("Birch")];
    const [ada, ben] = [await c.agent(a, "Ada", max.id), await c.agent(b, "Ben", max.id)];
    await history(c, max.id, a, ada);
    await c.run({ on: max.id, co: a, agent: ada, hoursAgo: 60, usd: 200 });
    await c.reading(max.id, 20, 10);
    await c.run({ on: max.id, co: b, agent: ben, hoursAgo: 5, usd: 100 });
    const old = (await c.status(max.id)).weeklyShares[0]!;
    expect(old).toMatchObject({ state: "estimated", learning: false });
    expect(c.split(old)).toEqual({ total: 30, outside: 0, Acme: 20, Birch: 10 });
    // Three days on, past the reset, with no run and no reading since.
    const after = (await weeklyShares(c.db, max, ago(-72)))[0]!;
    expect(after).toMatchObject({ state: "reset", total: 0, parts: [], outside: 0 });
    // A week on: the first run of the new week brings its reading, and only it counts.
    await c.run({ on: max.id, co: b, agent: ben, hoursAgo: -71, usd: 20 });
    await c.reading(max.id, 2, -71.5, 48 + 168);
    await c.reading(max.id, 2, -72, 48 + 168);
    expect(c.split((await weeklyShares(c.db, max, ago(-72)))[0])).toEqual({ total: 2, outside: 0, Birch: 2 });
  });

  it("gives the same figures after a restart: nothing is kept in memory", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const a = await c.company("Acme");
    await c.run({ on: max.id, co: a, agent: await c.agent(a, "Ada", max.id), hoursAgo: 20, usd: 30 });
    await c.reading(max.id, 30, 0.1);
    const before = (await c.status(max.id)).weeklyShares;
    const again = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
    // The clock moves a few milliseconds between the two reads, so compare the time left to a ten-thousandth, not to the millisecond.
    const rounded = (list: WeeklyShare[]) =>
      list.map((w) => ({
        ...w,
        ...(w.weekLeft === undefined ? {} : { weekLeft: Math.round(w.weekLeft * 1e4) }),
        ...(w.steps ? { steps: w.steps.map((st) => ({ ...st, weekLeft: Math.round(st.weekLeft * 1e4) })) } : {}),
      }));
    try {
      expect(rounded(await weeklyShares(c.db, max, new Date()))).toEqual(rounded(before));
    } finally {
      await again.app.close();
    }
  });

  it("shows a deleted company's use as Deleted company", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const [a, gone] = [await c.company("Acme"), await c.company("Gone Co")];
    await c.run({ on: max.id, co: a, agent: await c.agent(a, "Ada", max.id), hoursAgo: 20, usd: 30 });
    await c.run({ on: max.id, co: gone, agent: await c.agent(gone, "Gil", max.id), hoursAgo: 10, usd: 10 });
    await c.reading(max.id, 40, 0.1);
    // Deleting a company is to keep its cost rows and clear their company, and to remove its runs (BOS-3869).
    await c.db.execute(sql`alter table cost_events alter column company_id drop not null`);
    await c.db.execute(sql`update cost_events set company_id = null, agent_id = null, run_id = null where company_id = ${gone}`);
    await c.db.delete(runs).where(eq(runs.companyId, gone));
    expect(c.split((await c.status(max.id)).weeklyShares[0])).toEqual({ total: 40, outside: 0, Acme: 30, "Deleted company": 10 });
  });

  it("counts work for another company under the company whose agent did it", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const [asks, does] = [await c.company("Asks Co"), await c.company("Does Co")];
    const [eng] = await c.db.insert(engagements).values({ requesterCompanyId: asks, providerCompanyId: does, title: "Help", scope: "Help" }).returning();
    await c.run({ on: max.id, co: does, agent: await c.agent(does, "Dot", max.id), hoursAgo: 20, usd: 25, engagementId: eng!.id });
    await c.db.update(costEvents).set({ chargedCompanyId: asks });
    await c.reading(max.id, 25, 0.1);
    expect(c.split((await c.status(max.id)).weeklyShares[0])).toEqual({ total: 25, outside: 0, "Does Co": 25 });
  });

  it("leaves a moved agent's use on the plan that served it, and counts its next run on the new one", async () => {
    const c = (ctx = await setup());
    const [one, two] = [await c.source("Claude Max"), await c.source("Claude Max 2")];
    const a = await c.company("Acme");
    const ada = await c.agent(a, "Ada", one.id);
    await c.run({ on: one.id, co: a, agent: ada, hoursAgo: 40, usd: 30 });
    await c.reading(one.id, 30, 0.1);
    await c.db.update(agents).set({ fundingSourceId: two.id }).where(eq(agents.id, ada));
    await c.run({ on: two.id, co: a, agent: ada, hoursAgo: 5, usd: 12 });
    await c.reading(two.id, 12, 0.1);
    expect(c.split((await c.status(one.id)).weeklyShares[0])).toEqual({ total: 30, outside: 0, Acme: 30 });
    expect(c.split((await c.status(two.id)).weeklyShares[0])).toEqual({ total: 12, outside: 0, Acme: 12 });
  });

  it("puts a rise nobody's runs explain on the last line, once the plan's normal rise is known", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const a = await c.company("Acme");
    const ada = await c.agent(a, "Ada", max.id);
    await history(c, max.id, a, ada);
    await c.run({ on: max.id, co: a, agent: ada, hoursAgo: 60, usd: 100 });
    await c.reading(max.id, 10, 50);
    await c.reading(max.id, 25, 0.1);
    expect(c.split((await c.status(max.id)).weeklyShares[0])).toEqual({ total: 25, outside: 15, Acme: 10 });
  });
});

describe("on a busy or failing database (BOS-4674)", () => {
  it("finds the runs with no cost without reading the whole cost list again for each run, past what fits in work_mem", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const a = await c.company("Acme");
    const ada = await c.agent(a, "Ada", max.id);
    await c.db.execute(sql`insert into runs (company_id, agent_id, funding_source_id, model, started_at, ended_at, input_tokens) select ${a}, ${ada}, ${max.id}, 'claude-opus-5-5', now() - n * interval '5 minutes', now() - n * interval '5 minutes', 1 from generate_series(1, 6000) n`);
    // Every run but one in ten has a cost.
    await c.db.execute(sql`insert into cost_events (funding_source_id, company_id, agent_id, run_id, model, cost_micros, occurred_at) select funding_source_id, company_id, agent_id, id, model, 1000, ended_at from (select *, row_number() over (order by started_at) k from runs) r where k % 10 <> 0`);
    await c.db.execute(sql`analyze runs`);
    await c.db.execute(sql`analyze cost_events`);
    const plan = async (q: SQL) => ((await c.db.execute(sql`explain ${q}`)) as unknown as { rows: Array<Record<string, string>> }).rows.map((r) => r["QUERY PLAN"]).join("\n");
    await c.db.execute(sql`set work_mem = '64kB'`); // the smallest there is, so 5,400 rows stand in for 210,000
    try {
      // The size is past the limit: the same list asked with "not in" no longer gets a hash table.
      const notIn = await plan(sql`select id from runs where id not in (select run_id from cost_events where run_id is not null)`);
      expect(notIn).toContain("SubPlan");
      expect(notIn).not.toContain("hashed SubPlan");

      const query = uncostedRuns(c.db, max.id, ago(30 * 24), NOW);
      const got = await plan(query.getSQL());
      expect(got).toMatch(/Anti Join/);
      // The account filter (servedBy) looks a run's bookings up by index too. As a list it priced the query so high that
      // Postgres then read every cost row for each run in the join above, 71 s at 680,000 rows.
      expect(got).toMatch(/SubPlan \d+\n\s*->\s+Index/);
      expect((await query).reduce((n, r) => n + Number(r.input), 0)).toBe(600);
    } finally {
      await c.db.execute(sql`reset work_mem`); // the test database's one connection is kept for the next test
    }
  });

  it("finds the same runs as the query it replaced, whichever account, booking or time a run has (BOS-4698)", async () => {
    const c = (ctx = await setup());
    const [mine, other] = [await c.source("Claude Max"), await c.source("Claude Max 2")];
    const a = await c.company("Acme");
    const ada = await c.agent(a, "Ada", mine.id);
    const [since, now] = [ago(30 * 24), NOW];
    const accounts = { mine: mine.id, other: other.id, none: null };
    const bookings: Record<string, Array<{ on: string; usd: number; late?: boolean }>> = {
      "no booking": [],
      "zero on mine": [{ on: mine.id, usd: 0 }],
      "zero on other": [{ on: other.id, usd: 0 }],
      "zero on both": [{ on: mine.id, usd: 0 }, { on: other.id, usd: 0 }],
      "cost on mine": [{ on: mine.id, usd: 1 }],
      "cost on other": [{ on: other.id, usd: 1 }],
      "zero on mine, cost on other": [{ on: mine.id, usd: 0 }, { on: other.id, usd: 1 }],
      // A cost row from before the range the query reads is not seen, by either query.
      "cost on mine, booked too early": [{ on: mine.id, usd: 1, late: true }],
    };
    // [started, ended] in hours ago; null: still running.
    const times: Record<string, [number, number | null]> = {
      recent: [20.2, 20],
      "still running": [5, null],
      "started before the range, ended in it": [30 * 24 + 2, 30 * 24 - 2],
      "started over a day before the range": [32 * 24, 30 * 24 - 2],
      "ended before the range": [30 * 24 + 3, 30 * 24 + 2],
      "ends after now": [1, -1],
    };
    let n = 0;
    for (const [account, fundingSourceId] of Object.entries(accounts))
      for (const [booking, rows] of Object.entries(bookings))
        for (const [time, [started, ended]] of Object.entries(times)) {
          // The case's name goes in as the model, which the query groups by: each run comes back as a line of its own.
          const model = `${account} / ${booking} / ${time}`;
          const [run] = await c.db.insert(runs).values({ companyId: a, agentId: ada, fundingSourceId, model, startedAt: ago(started), endedAt: ended === null ? null : ago(ended), inputTokens: ++n, outputTokens: 2 * n, cachedReadTokens: 3 * n, cachedWriteTokens: 4 * n }).returning();
          for (const b of rows) await c.db.insert(costEvents).values({ fundingSourceId: b.on, companyId: a, agentId: ada, runId: run!.id, model, costMicros: b.usd * 1e6, occurredAt: b.late ? ago(33 * 24) : ago(ended ?? started) });
        }

    // The query as it was before BOS-4698: every condition asked together.
    const done = sql`coalesce(${runs.endedAt}, ${runs.startedAt})`;
    const costed = c.db.select({ one: sql`1` }).from(costEvents).where(and(eq(costEvents.runId, runs.id), gt(costEvents.costMicros, 0), gte(costEvents.occurredAt, new Date(since.getTime() - 48 * HOUR))));
    const before = (id: string) =>
      c.db
        .select({
          at: sql<number>`(extract(epoch from max(${done})) * 1000)::float8`,
          companyId: runs.companyId,
          model: runs.model,
          input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)::float8`,
          output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)::float8`,
          cacheRead: sql<number>`coalesce(sum(${runs.cachedReadTokens}), 0)::float8`,
          cacheWrite: sql<number>`coalesce(sum(${runs.cachedWriteTokens}), 0)::float8`,
        })
        .from(runs)
        .where(and(gte(runs.startedAt, new Date(since.getTime() - 24 * HOUR)), sql`${done} >= ${since.toISOString()}::timestamptz`, sql`${done} <= ${now.toISOString()}::timestamptz`, servedBy(id), notExists(costed)))
        .groupBy(sql`date_bin('15 minutes', ${done}, 'epoch'::timestamptz)`, runs.companyId, runs.model);
    const byCase = <T extends { model: string | null }>(rows: T[]) => [...rows].sort((x, y) => (x.model! < y.model! ? -1 : 1));

    for (const id of [mine.id, other.id]) {
      const got = byCase(await uncostedRuns(c.db, id, since, now));
      expect(got).toEqual(byCase(await before(id)));
      // Not two empty lists: three times are in range, and both kinds of run are found, its own and one known by its booking.
      const found = got.map((r) => r.model);
      const [own, booked] = id === mine.id ? ["mine", "zero on mine"] : ["other", "zero on other"];
      expect(found).toContain(`${own} / no booking / still running`);
      expect(found).toContain(`none / ${booked} / recent`);
      expect(found).not.toContain("none / no booking / recent");
      expect(new Set(found.map((m) => m!.split(" / ")[2]))).toEqual(new Set(["recent", "still running", "started before the range, ended in it"]));
    }
  });

  it("still gives the card its limits and balances when the split can't be read, and leaves only the split out", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const a = await c.company("Acme");
    await c.run({ on: max.id, co: a, agent: await c.agent(a, "Ada", max.id), hoursAgo: 20, usd: 30 });
    await c.reading(max.id, 30, 0.1);
    expect((await c.status(max.id)).weeklyShares).toHaveLength(1);
    // date_bin is used by the split's queries alone: make it fail as a cancelled query would.
    await c.db.execute(sql`create function public.date_bin(interval, timestamptz, timestamptz) returns timestamptz language plpgsql as $$ begin raise exception 'canceling statement due to statement timeout'; end $$`);
    await c.db.execute(sql`set search_path = public, pg_catalog`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const s = (await c.status(max.id)) as Awaited<ReturnType<typeof c.status>> & { quota: Array<{ window: string }> };
      expect(s.weeklyShares).toEqual([]);
      expect(s.quota.map((q) => q.window)).toEqual(["seven_day"]);
      expect(s.byCompany).toHaveLength(1);
      expect(warn.mock.calls.flat().join("\n")).toMatch(/week by company could not be read .*: canceling statement due to statement timeout/);
    } finally {
      warn.mockRestore();
      await c.db.execute(sql`reset search_path`);
      await c.db.execute(sql`drop function public.date_bin(interval, timestamptz, timestamptz)`);
    }
  });
});

describe("the split's error against the plan's own readings (BOS-4674)", () => {
  it("is worked out for each full week kept, per subscription, and names no company", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max");
    const a = await c.company("Acme");
    await history(c, max.id, a, await c.agent(a, "Ada", max.id));
    const [got] = await planShareAccuracy(c.db, NOW);
    expect(got).toMatchObject({ name: "Claude Max", provider: "anthropic", meters: [{ window: "seven_day", typical: 0, worst: 0, norm: { usdPerPoint: 10, outsideLevel: 1.6 } }] });
    expect(got!.meters[0]!.weeks.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(got)).not.toContain("Acme");
  });
});
