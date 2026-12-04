// BOS-3377 round 3: after Ollama Cloud's prices were added, the runs that were costed at $0 before the price existed
// (marked skipped:no_list_price) must be costed from their tokens on the owner's card, and "Who used it" must not say
// "Not used" while the card above counts the same runs. The model name is the one the live runs record,
// "ollama-cloud/kimi-k3.1-pro" (Credentials.tsx), not a bare "kimi-k3.1-pro".
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, fundingSources, runs } from "../src/db/schema.js";
import { repriceUnpricedRuns } from "../src/services/cost-check.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const get = (url: string) => req("GET", url);
  return { ...built, db, close, company, cookie, req, get };
}

const LIVE_MODEL = "ollama-cloud/kimi-k3.1-pro";
const DAY = 86_400_000;

describe("repricing runs an unpriced model left at $0 (BOS-3377)", () => {
  it("costs a skipped:no_list_price run from its tokens once the model has a price, and leaves one still without one", async () => {
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Pro", kind: "subscription", provider: "ollama" }).returning();
    const startedAt = new Date(Date.now() - 2 * DAY);
    // The live shape: tokens recorded, no cost row, marked skipped:no_list_price before the price table had the model.
    const [priced] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: LIVE_MODEL, inputTokens: 1_000_000, outputTokens: 100_000, costCheck: "skipped:no_list_price", startedAt })
      .returning();
    const [unpriced] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/brand-new-model", inputTokens: 5_000, costCheck: "skipped:no_list_price", startedAt })
      .returning();

    const dry = await repriceUnpricedRuns(c.db, { dryRun: true });
    expect(dry.runs.map((r) => r.runId)).toEqual([priced!.id]);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, priced!.id))).length).toBe(0);

    const applied = await repriceUnpricedRuns(c.db);
    expect(applied.runs.map((r) => r.runId)).toEqual([priced!.id]);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, priced!.id));
    // kimi-k3.1-pro: $2.00 in / $10.00 out per million: 1M in + 100k out = $3.00.
    expect(rows.map((r) => r.costMicros)).toEqual([3_000_000]);
    expect(rows[0]!.basis).toBe("list_estimate");
    expect((await c.db.select().from(runs).where(eq(runs.id, priced!.id)))[0]!.costCheck).toBe("ok");
    // A model still without a price is untouched: the card keeps naming it as unpriced, never a guessed figure.
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, unpriced!.id))).length).toBe(0);
    expect((await c.db.select().from(runs).where(eq(runs.id, unpriced!.id)))[0]!.costCheck).toBe("skipped:no_list_price");

    // Idempotent: a second pass adds nothing.
    expect((await repriceUnpricedRuns(c.db)).runs).toEqual([]);
  });

  it("never adds a second cost row to a run that already has one", async () => {
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Pro", kind: "subscription", provider: "ollama" }).returning();
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: LIVE_MODEL, inputTokens: 1_000_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) }).returning();
    await c.db.insert(costEvents).values({ fundingSourceId: ollama!.id, companyId: c.company.id, runId: run!.id, model: LIVE_MODEL, costMicros: 2_000_000 });
    expect((await repriceUnpricedRuns(c.db)).runs).toEqual([]);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(1);
  });

  it("costs a run that used tokens and the model is priced, on the live model name, from the end-of-run fill-in (input without output)", async () => {
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Pro", kind: "subscription", provider: "ollama" }).returning();
    // A run with a prompt but no output row, as OpenCode reports for some Ollama Cloud turns: it still costs money.
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: LIVE_MODEL, inputTokens: 1_000_000, outputTokens: 0, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) }).returning();
    await repriceUnpricedRuns(c.db);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    // 1M input at $2.00 = $2.00, no output term.
    expect(rows.map((r) => r.costMicros)).toEqual([2_000_000]);
  });
});

describe("Who used it, on a provider whose runs have no cost rows (BOS-3377)", () => {
  it("keeps the cost-row basis (BOS-3391 conservation) but the card's daily chart still counts the runs", async () => {
    const c = (ctx = await setup());
    const [agent] = await c.db.insert(fundingSources).values({ name: "Ollama Pro", kind: "subscription", provider: "ollama" }).returning();
    const ag = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Freddy" })).json() as { id: string };
    // A run with tokens and no cost row at all (an unpriced model): the chart counts it, so the page must not say
    // "Not used in the last 7 days" for it. Who used it keeps spend on the cost rows (0 here); since BOS-3425 its
    // tokens come from the runs (all four kinds), so the run's 42,000 tokens show there and agree with the chart.
    await c.db.insert(runs).values({ companyId: c.company.id, fundingSourceId: agent!.id, agentId: ag.id, model: LIVE_MODEL, inputTokens: 40_000, outputTokens: 2_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) });
    const status = (await c.get(`/api/funding-sources/${agent!.id}/status`)).json();
    expect(status.whoUsedIt.totalTokens).toEqual({ input: 40_000, output: 2_000, cacheRead: 0, cacheWrite: 0, total: 42_000 });
    expect(status.whoUsedIt.totalMicros).toBe(0);
    // The daily chart (what the card's day bars read) shows the run and its tokens.
    expect(status.daily.some((d: { runs: number }) => d.runs === 1)).toBe(true);
    expect(status.daily.reduce((n: number, d: { inputTokens: number; outputTokens: number }) => n + d.inputTokens + d.outputTokens, 0)).toBe(42_000);
  });
});
