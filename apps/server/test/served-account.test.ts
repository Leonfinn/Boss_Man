// BOS-3390: one reader for "which account served this run". The scenario is the owner's: every agent is set to Claude Max
// (a subscription), a switch moved some runs to Claude Max 2, and a pay-as-you-go account exists too. Each screen must say
// what the run's own account says, never what the agent's setting says now.
import { randomBytes } from "node:crypto";
import { and, eq, gte, sql, type SQL } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, fundingSources, runs } from "../src/db/schema.js";
import { bookedAccounts, notRecorded, servedAccount, servedAccounts, servedByKind } from "../src/services/served-account.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const make = async (name: string, kind: "subscription" | "api_payg") => ((await req("POST", "/api/funding-sources", { name, kind, provider: "anthropic" })).json() as { id: string }).id;
  const max = await make("Claude Max", "subscription");
  const max2 = await make("Claude Max 2", "subscription");
  const payg = await make("Pay as you go", "api_payg");
  // The agent is set to the pay-as-you-go account NOW: a reader that trusts the setting calls every past run "money".
  const agent = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer", fundingSourceId: payg })).json() as { id: string };
  return { ...built, db, close, req, company, max, max2, payg, agent };
}

describe("servedAccount (BOS-3390)", () => {
  it("is the run's own account, else the account its costs were booked to, else not recorded", () => {
    expect(servedAccount({ fundingSourceId: "a" }, ["b"])).toEqual({ id: "a", from: "run" });
    expect(servedAccount({ fundingSourceId: null }, ["b", "c"])).toEqual({ id: "b", from: "booking" });
    expect(servedAccount({ fundingSourceId: null })).toEqual({ id: null, notRecorded: true });
    expect(servedAccount({ fundingSourceId: null }, [])).toEqual({ id: null, notRecorded: true });
  });

  it("reads each run's booked accounts in booking order, once each", async () => {
    const c = (ctx = await setup());
    const t = (min: number) => new Date(Date.UTC(2026, 11, 1, 12, min));
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.agent.id, startedAt: t(0) }).returning();
    await c.db.insert(costEvents).values([
      { fundingSourceId: c.max2, companyId: c.company.id, runId: run!.id, costMicros: 1, occurredAt: t(2) },
      { fundingSourceId: c.max, companyId: c.company.id, runId: run!.id, costMicros: 1, occurredAt: t(1) },
      { fundingSourceId: c.max, companyId: c.company.id, runId: run!.id, costMicros: 1, occurredAt: t(3) },
    ]);
    expect((await bookedAccounts(c.db, [run!.id])).get(run!.id)).toEqual([c.max, c.max2]);
    expect(await bookedAccounts(c.db, [])).toEqual(new Map());
  });
});

describe("every run-usage figure reads the run's served account (BOS-3390)", () => {
  async function seed(c: Awaited<ReturnType<typeof setup>>) {
    const now = new Date();
    const base = { companyId: c.company.id, agentId: c.agent.id, startedAt: now, endedAt: now, outcome: "end_turn" };
    const [onMax2, booked, unrecorded, onPayg] = await c.db
      .insert(runs)
      .values([
        { ...base, fundingSourceId: c.max2, inputTokens: 1000, outputTokens: 100 }, // the run's own account: a subscription
        { ...base, fundingSourceId: null, inputTokens: 200, outputTokens: 20 }, // older row, its cost was booked to Claude Max
        { ...base, fundingSourceId: null, inputTokens: 30, outputTokens: 3 }, // no record at all
        { ...base, fundingSourceId: c.payg, inputTokens: 4, outputTokens: 1 }, // really on the pay-as-you-go account
      ])
      .returning();
    await c.db.insert(costEvents).values({ fundingSourceId: c.max, companyId: c.company.id, runId: booked!.id, costMicros: 1, occurredAt: now });
    return { onMax2: onMax2!, booked: booked!, unrecorded: unrecorded!, onPayg: onPayg! };
  }

  it("the dashboard's plan-use tokens count the runs a subscription served, not the runs whose agent is set to one", async () => {
    const c = (ctx = await setup());
    await seed(c);
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json();
    // Claude Max 2 (1100) and the booked older row (220). Not the pay-as-you-go run (5), and not the run nothing records (33),
    // although the agent is set to a pay-as-you-go account here and, with a subscription setting, would have counted it.
    expect(data.stats.monthSubscriptionTokens).toEqual({ input: 1200, output: 120, cacheRead: 0, cacheWrite: 0 });
    expect(data.stats.monthSubscriptionRuns).toBe(2);
  });

  it("the runs page says 'plan use' or money by the account that served each run", async () => {
    const c = (ctx = await setup());
    const r = await seed(c);
    const list = (await c.req("GET", `/api/runs/recent?companyId=${c.company.id}`)).json() as { id: string; fundingKind: string | null }[];
    const kind = (id: string) => list.find((x) => x.id === id)?.fundingKind;
    expect(kind(r.onMax2.id)).toBe("subscription"); // the agent is set to pay-as-you-go now: it still was a plan run
    expect(kind(r.booked.id)).toBe("subscription");
    expect(kind(r.onPayg.id)).toBe("api_payg");
    expect(kind(r.unrecorded.id)).toBeNull(); // not recorded: not guessed from the agent's setting
  });

  it("the run's own page names the account that served it, or none", async () => {
    const c = (ctx = await setup());
    const r = await seed(c);
    const page = async (id: string) => ((await c.req("GET", `/api/runs/${id}/transcript`)).json() as { run: { account: string | null; fundingKind: string | null } }).run;
    expect(await page(r.onMax2.id)).toMatchObject({ account: "Claude Max 2", fundingKind: "subscription" });
    expect(await page(r.booked.id)).toMatchObject({ account: "Claude Max", fundingKind: "subscription" });
    expect(await page(r.unrecorded.id)).toMatchObject({ account: null, fundingKind: null });
  });

  it("servedAccounts leaves a not-recorded run out", async () => {
    const c = (ctx = await setup());
    const r = await seed(c);
    const got = await servedAccounts(c.db, [r.onMax2, r.booked, r.unrecorded, r.onPayg]);
    expect([...got.keys()].sort()).toEqual([r.onMax2.id, r.booked.id, r.onPayg.id].sort());
    expect(got.get(r.booked.id)).toMatchObject({ name: "Claude Max", kind: "subscription" });
  });
});

describe("the whole-table filters look cost rows up by run (BOS-4691)", () => {
  const DAY = 86_400_000;
  // The forms these filters had before: a list of every cost row's run. They must pick the same runs as the ones in use.
  const listForm = {
    servedByKind: (kind: string, from: Date) =>
      sql`(${runs.fundingSourceId} in (select ${fundingSources.id} from ${fundingSources} where ${fundingSources.kind} = ${kind}) or (${runs.fundingSourceId} is null and ${runs.id} in (select ${costEvents.runId} from ${costEvents} inner join ${fundingSources} on ${fundingSources.id} = ${costEvents.fundingSourceId} where ${fundingSources.kind} = ${kind} and ${costEvents.runId} is not null and ${costEvents.occurredAt} >= ${from})))`,
    notRecorded: () => sql`(${runs.fundingSourceId} is null and ${runs.id} not in (select ${costEvents.runId} from ${costEvents} where ${costEvents.runId} is not null))`,
  };

  it("pick the same runs as before: by the run's own account, by its booking, or not recorded", async () => {
    const c = (ctx = await setup());
    const now = new Date();
    const from = new Date(now.getTime() - 5 * DAY);
    const cases: Record<string, { own: string | null; bookedTo?: string; bookedAt?: Date }> = {
      "own plan": { own: c.max },
      "own money": { own: c.payg },
      "own money, booked to a plan": { own: c.payg, bookedTo: c.max },
      "booked to a plan": { own: null, bookedTo: c.max2 },
      "booked to a plan on the first moment": { own: null, bookedTo: c.max2, bookedAt: from },
      "booked to a plan too early": { own: null, bookedTo: c.max2, bookedAt: new Date(from.getTime() - 1) },
      "booked to money": { own: null, bookedTo: c.payg },
      neither: { own: null },
    };
    const nameOf = new Map<string, string>();
    for (const [name, x] of Object.entries(cases)) {
      const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.agent.id, startedAt: now, fundingSourceId: x.own }).returning();
      nameOf.set(run!.id, name);
      if (x.bookedTo) await c.db.insert(costEvents).values({ fundingSourceId: x.bookedTo, companyId: c.company.id, runId: run!.id, costMicros: 1, occurredAt: x.bookedAt ?? now });
    }
    // A cost row of no run (an old booking) names no run.
    await c.db.insert(costEvents).values({ fundingSourceId: c.max, companyId: c.company.id, runId: null, costMicros: 1, occurredAt: now });
    const pick = async (where: SQL) => (await c.db.select({ id: runs.id }).from(runs).where(where)).map((r) => nameOf.get(r.id)!).sort();

    const expected: Array<[(f: typeof listForm) => SQL, string[]]> = [
      [(f) => f.servedByKind("subscription", from), ["booked to a plan", "booked to a plan on the first moment", "own plan"]],
      // The "this is money" figures ask it with "not": a run with no account of its own is left out of them.
      [(f) => sql`not ${f.servedByKind("subscription", from)}`, ["own money", "own money, booked to a plan"]],
      [(f) => f.notRecorded(), ["neither"]],
    ];
    for (const [where, names] of expected) {
      expect(await pick(where({ servedByKind, notRecorded }))).toEqual(names);
      expect(await pick(where(listForm))).toEqual(names);
    }
  });

  it("never read the whole cost list again for each run, past what fits in work_mem", async () => {
    const c = (ctx = await setup());
    // Older runs with no account of their own, five minutes apart; every run but one in ten has a cost row, on a plan.
    await c.db.execute(sql`insert into runs (company_id, agent_id, started_at, ended_at, input_tokens) select ${c.company.id}, ${c.agent.id}, now() - n * interval '5 minutes', now() - n * interval '5 minutes', 1 from generate_series(1, 6000) n`);
    await c.db.execute(sql`insert into cost_events (funding_source_id, company_id, agent_id, run_id, cost_micros, occurred_at) select ${c.max}, company_id, agent_id, id, 1000, ended_at from (select *, row_number() over (order by started_at) k from runs) r where k % 10 <> 0`);
    await c.db.execute(sql`analyze runs`);
    await c.db.execute(sql`analyze cost_events`);
    await c.db.execute(sql`analyze funding_sources`); // without it Postgres takes the plans' list to be a few rows long
    const since = new Date(Date.now() - 30 * DAY);
    // The callers' shapes: the Funding card's "not recorded" line, the dashboard's plan use, and the "not plan use" figures.
    const queries = (f: typeof listForm) => ({
      notRecorded: c.db.select({ n: sql<number>`count(*)::int` }).from(runs).innerJoin(agents, eq(agents.id, runs.agentId)).where(and(gte(runs.startedAt, since), f.notRecorded(), eq(agents.fundingSourceId, c.payg))),
      planUse: c.db.select({ n: sql<number>`count(*)::int` }).from(runs).where(and(eq(runs.companyId, c.company.id), gte(runs.startedAt, since), f.servedByKind("subscription", since))),
      notPlanUse: c.db.select({ n: sql<number>`count(*)::int` }).from(runs).where(and(eq(runs.companyId, c.company.id), gte(runs.startedAt, since), sql`not ${f.servedByKind("subscription", since)}`)),
    });
    const plan = async (q: { getSQL(): SQL }) => ((await c.db.execute(sql`explain ${q.getSQL()}`)) as unknown as { rows: Array<Record<string, string>> }).rows.map((r) => r["QUERY PLAN"]).join("\n");
    await c.db.execute(sql`set work_mem = '64kB'`); // the smallest there is, so 5,400 rows stand in for 210,000
    try {
      // A list too big for a hash table is kept as "Materialize" and read through for each run.
      const listAgain = /SubPlan \d+\n\s*->\s+Materialize/;
      for (const q of Object.values(queries(listForm))) expect(await plan(q)).toMatch(listAgain);

      const now = queries({ servedByKind, notRecorded });
      for (const q of Object.values(now)) {
        const got = await plan(q);
        expect(got).not.toMatch(listAgain);
        expect(got).toMatch(/cost_events_run/);
      }
      expect(await now.notRecorded).toEqual([{ n: 600 }]);
      expect(await now.planUse).toEqual([{ n: 5400 }]);
      expect(await now.notPlanUse).toEqual([{ n: 0 }]);
    } finally {
      await c.db.execute(sql`reset work_mem`); // the test database's one connection is kept for the next test
    }
  });
});
