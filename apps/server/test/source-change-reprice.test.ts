// BOS-3970: a run BOS-3609/BOS-3920 moved from a source that couldn't serve (and so couldn't price) its model - OpenRouter,
// a Claude plan - to the Ollama account stops reading "no price". The BOS-3377 reprice has already run (its once-guard is
// set), so a moved row was never caught; `repriceRunsOnSourceChange` costs it from its tokens at the serving source's
// price, exactly once, never adding a second row. The model name is the one the live runs record,
// "ollama-cloud/kimi-k3.1-pro" (Credentials.tsx), and glm-5.4 is the other model the owner's page named.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, fundingSources, runs, settings } from "../src/db/schema.js";
import { repriceRunsOnSourceChange, UNPRICED_REPRICE_DONE } from "../src/services/cost-check.js";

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
  return { ...built, db, close, company, cookie, req };
}

const DAY = 86_400_000;

describe("costing a run whose source changed to one that can price its model (BOS-3970)", () => {
  it("prices a moved run at the new source's price once, even though the once-guard is already set, and never adds a second row", async () => {
    const c = (ctx = await setup());
    // The guard BOS-3377 wrote has fired: the once-only reprice will never touch a moved row again.
    await c.db.insert(settings).values({ key: UNPRICED_REPRICE_DONE, value: { at: new Date().toISOString(), runs: 0 } });
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const startedAt = new Date(Date.now() - 2 * DAY);
    // The live shape: a Kimi run moved to the Ollama account, still marked unpriced, no cost row yet.
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 1_000_000, outputTokens: 100_000, costCheck: "skipped:no_list_price", startedAt })
      .returning();

    const dry = await repriceRunsOnSourceChange(c.db, { dryRun: true });
    expect(dry.runs.map((r) => r.runId)).toEqual([run!.id]);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(0);

    const applied = await repriceRunsOnSourceChange(c.db);
    expect(applied.runs.map((r) => r.runId)).toEqual([run!.id]);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    // kimi-k3.1-pro: $2.00 in / $10.00 out per million: 1M in + 100k out = $3.00.
    expect(rows.map((r) => r.costMicros)).toEqual([3_000_000]);
    expect(rows[0]!.basis).toBe("list_estimate");
    expect(rows[0]!.fundingSourceId).toBe(ollama!.id);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("ok");

    // Idempotent: a second pass adds nothing.
    expect((await repriceRunsOnSourceChange(c.db)).runs).toEqual([]);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(1);
  });

  it("removes a stale $0 row left on the wrong account, so the run holds exactly one row, on the serving account", async () => {
    const c = (ctx = await setup());
    const [openrouter] = await c.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 1_000_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) })
      .returning();
    // The row the run recorded while it was booked to OpenRouter at $0.
    await c.db.insert(costEvents).values({ fundingSourceId: openrouter!.id, companyId: c.company.id, runId: run!.id, model: "ollama-cloud/kimi-k3.1-pro", costMicros: 0 });

    await repriceRunsOnSourceChange(c.db);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    expect(rows.length).toBe(1);
    expect(rows[0]!.fundingSourceId).toBe(ollama!.id);
    expect(rows[0]!.costMicros).toBe(2_000_000);
  });

  it("prices a Kimi run already booked to Ollama that carries a $0 row on Ollama itself and is still marked unpriced", async () => {
    // The owner's Ollama card named runs that were never moved: booked to Ollama and still "no price", with a $0 cost
    // row left by the run's own tool on the same account. They must be priced at start too, with one row, not two.
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const startedAt = new Date(Date.now() - DAY);
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 1_000_000, outputTokens: 100_000, costCheck: "skipped:no_list_price", startedAt })
      .returning();
    // The $0 row the run's tool recorded on the Ollama account itself.
    await c.db.insert(costEvents).values({ fundingSourceId: ollama!.id, companyId: c.company.id, runId: run!.id, model: "ollama-cloud/kimi-k3.1-pro", costMicros: 0, occurredAt: startedAt });

    await repriceRunsOnSourceChange(c.db);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    expect(rows.length).toBe(1);
    expect(rows[0]!.fundingSourceId).toBe(ollama!.id);
    // $2.00 in / $10.00 out per million: 1M in + 100k out = $3.00.
    expect(rows[0]!.costMicros).toBe(3_000_000);
    expect(rows[0]!.basis).toBe("list_estimate");
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("ok");
  });

  it("prices ollama-cloud/glm-5.4 now that Ollama publishes a price for it", async () => {
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/glm-5.4", inputTokens: 1_000_000, outputTokens: 1_000_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) })
      .returning();
    await repriceRunsOnSourceChange(c.db);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    // $1.40 in + $4.40 out per million = $5.80.
    expect(rows.map((r) => r.costMicros)).toEqual([5_800_000]);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("ok");
  });

  it("re-marks a zero-token run still marked unpriced as no tokens, with no cost row, so it stops counting as no price", async () => {
    // Kind (a): a run on a then-unpriced model that recorded no tokens is stored `no_list_price` and the card counts it.
    // It costs nothing, so it is never "unpriced"; the catch-up re-marks it `skipped:no_tokens` and writes no row.
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 0, outputTokens: 0, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) })
      .returning();
    await repriceRunsOnSourceChange(c.db);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(0);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("skipped:no_tokens");
  });

  it("prices an older run with no account of its own but a cost row on the Ollama account, as the card counts it there", async () => {
    // Kind (c): a run from before the run recorded its own account, whose cost row was booked to Ollama. The card counts
    // it on Ollama through servedBy's fallback; the catch-up must use the same reader, not require the run's own account.
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const startedAt = new Date(Date.now() - DAY);
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: null, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 1_000_000, outputTokens: 100_000, costCheck: "skipped:no_list_price", startedAt })
      .returning();
    // Its $0 row on the Ollama account is the only record of which account served it.
    await c.db.insert(costEvents).values({ fundingSourceId: ollama!.id, companyId: c.company.id, runId: run!.id, model: "ollama-cloud/kimi-k3.1-pro", costMicros: 0, occurredAt: startedAt });

    await repriceRunsOnSourceChange(c.db);
    const rows = await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id));
    expect(rows.length).toBe(1);
    expect(rows[0]!.fundingSourceId).toBe(ollama!.id);
    expect(rows[0]!.costMicros).toBe(3_000_000);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("ok");
  });

  it("leaves a run with no account by either record unattributed, never guessing a provider", async () => {
    const c = (ctx = await setup());
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: null, model: "ollama-cloud/kimi-k3.1-pro", inputTokens: 1_000_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) })
      .returning();
    await repriceRunsOnSourceChange(c.db);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(0);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("skipped:no_list_price");
  });

  it("leaves a model the new source still has no price for as the card shows it (never guessed)", async () => {
    const c = (ctx = await setup());
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "api_payg", provider: "ollama" }).returning();
    const [run] = await c.db
      .insert(runs)
      .values({ companyId: c.company.id, fundingSourceId: ollama!.id, model: "ollama-cloud/brand-new-model", inputTokens: 5_000, costCheck: "skipped:no_list_price", startedAt: new Date(Date.now() - DAY) })
      .returning();
    await repriceRunsOnSourceChange(c.db);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, run!.id))).length).toBe(0);
    expect((await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.costCheck).toBe("skipped:no_list_price");
  });
});
