// BOS-4674: each company's part of a subscription's own weekly reading, from the rows the server stores to the Funding
// card's status. The split itself is tested in packages/shared/test/plan-share.test.ts; this covers what is read and how.
// Every time is counted back from now, so no date is fixed here.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, engagements, quotaSamples, runs } from "../src/db/schema.js";
import { planShareAccuracy, weeklyShares, type WeeklyShare } from "../src/services/plan-share.js";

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
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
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
    try {
      expect(await weeklyShares(c.db, max, new Date())).toEqual(before);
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
