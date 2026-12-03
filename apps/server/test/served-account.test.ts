// BOS-3390: one reader for "which account served this run". The scenario is the owner's: every agent is set to Claude Max
// (a subscription), a switch moved some runs to Claude Max 2, and a pay-as-you-go account exists too. Each screen must say
// what the run's own account says, never what the agent's setting says now.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, runs } from "../src/db/schema.js";
import { bookedAccounts, servedAccount, servedAccounts } from "../src/services/served-account.js";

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
