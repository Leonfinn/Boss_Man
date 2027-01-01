// BOS-3383 and BOS-3485, end to end through the runner's run.ended event: a run on a dollar-measured source whose model has
// no built-in price first has its price read from the provider's own list. Only when every retry of that lookup has failed
// is the CEO told, once per source and model, with the reason; a second run on the same source and model folds into the
// card, and a different model or a subscription source behaves as the rules say.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, decisions, engagements, fundingSources, modelPrices, projects, runners, runs, tickets } from "../src/db/schema.js";
import { MAX_ATTEMPTS } from "../src/services/model-prices.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(page?: string) {
  const { db, close } = await openPglite();
  // The provider's page cannot be reached unless a test gives one: every lookup fails like an offline host.
  const clock = { at: Date.now() };
  const reads = { n: 0 };
  const site = { page };
  const fetchStub = (async (url: string | URL | Request) => {
    reads.n++;
    if (site.page !== undefined && String(url) === "https://ollama.com/pricing") return new Response(site.page, { status: 200, headers: { "content-type": "text/html" } });
    throw new Error("getaddrinfo ENOTFOUND");
  }) as unknown as typeof fetch;
  const master = { version: 1, key: randomBytes(32) };
  const start = () => buildApp({ db, master, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: fetchStub, priceLookups: true, now: () => new Date(clock.at) });
  const built = await start();
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  let app = built.app;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  let seq = 0;
  /** Starts a run on a source with a model, then ends it with tokens and no cost, as an Ollama run does. */
  async function endRun(sourceId: string, model: string, runId: string = crypto.randomUUID(), work?: { engagementId: string; runTicketId: string }) {
    await built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.started", runId, agentId: ceo.id, acpSessionId: "s", model } });
    await db.update(runs).set({ fundingSourceId: sourceId, ...work }).where(eq(runs.id, runId));
    await built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null, usage: { inputTokens: 40_000, outputTokens: 2_000, cachedReadTokens: 0, cachedWriteTokens: work ? 10_000 : 0 } } });
    return runId;
  }
  /** Moves the clock to each pending price's retry time and runs the due retries, until none is pending. */
  async function retryAll() {
    for (let guard = 0; guard < 20; guard++) {
      const next = (await db.select().from(modelPrices)).filter((p) => p.status === "pending" && p.nextTryAt).map((p) => p.nextTryAt!.getTime());
      if (!next.length) return;
      clock.at = Math.max(clock.at, Math.min(...next));
      await built.modelPrices.retryDue();
    }
  }
  const faults = async () => (await db.select().from(decisions).where(eq(decisions.companyId, company.id))).filter((d) => (d.context as { fault?: { kind?: string } } | null)?.fault?.kind === "unpriced_model");
  return { ...built, get app() { return app; }, db, close, company, endRun, retryAll, faults, reads, site, clock, req, async restart() {
    await app.close();
    const next = await start();
    app = next.app;
    return next.modelPrices;
  } };
}

describe("the unpriced-model fault, from a run's end", () => {
  it("raises one CEO card only after every retry of the price lookup failed, folds the second run into it, and raises another for a second model", async () => {
    const c = (ctx = await setup());
    const [credit] = await c.db.insert(fundingSources).values({ name: "Ollama credit", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: new Date(c.clock.at - 86_400_000) }).returning();

    // BOS-3377 prices Ollama Cloud's own models from Ollama's table, so an Ollama run is not the unpriced case.
    await c.endRun(credit!.id, "kimi-k3.1-pro");
    expect(await c.faults()).toHaveLength(0);

    // A model with no built-in price: its lookup failed once (the page cannot be reached), so it reads "being looked up"
    // and nobody is asked yet.
    await c.endRun(credit!.id, "unpriced-model-one");
    expect(await c.faults()).toHaveLength(0);
    expect((await c.db.select().from(modelPrices))[0]).toMatchObject({ provider: "ollama", model: "unpriced-model-one", status: "pending", attempts: 1 });

    // After the last retry the price is "failed" and the CEO's card is raised, with the reason and one key per source and model.
    await c.retryAll();
    const first = await c.faults();
    expect(first).toHaveLength(1);
    expect(first[0]!.question).toContain("unpriced-model-one");
    expect(first[0]!.question).toContain('"Ollama credit"');
    expect(first[0]!.question).toContain("Reason: ollama.com could not be reached");
    expect(first[0]!.status).toBe("open");
    expect((first[0]!.context as { fault: { key: string } }).fault.key).toBe(`unpriced_model:${c.company.id}:${credit!.id}:unpriced-model-one`);
    expect((first[0]!.context as { clearWhen: unknown[] }).clearWhen).toEqual([{ kind: "unpricedModelGone", fundingSourceId: credit!.id, model: "unpriced-model-one", sourceKind: "api_credit" }]);

    // The same source and model again: the lookup has already failed, so the run's end raises at once, into the open card.
    await c.endRun(credit!.id, "unpriced-model-one");
    expect(await c.faults()).toHaveLength(1);

    // Another unpriced model on the same source is its own fault, once its own lookup has failed. A model in Ollama's
    // table (glm-5.2) is priced, so it adds nothing.
    await c.endRun(credit!.id, "glm-5.2");
    expect(await c.faults()).toHaveLength(1);
    await c.endRun(credit!.id, "unpriced-model-two");
    expect(await c.faults()).toHaveLength(1);
    await c.retryAll();
    expect(await c.faults()).toHaveLength(2);
  });

  it("raises nothing for a Synthetic plan's unpriced model, since it is tracked by its allowance % (BOS-3424)", async () => {
    const c = (ctx = await setup());
    const [plan] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    await c.endRun(plan!.id, "kimi-k3.1-pro");
    expect(await c.faults()).toHaveLength(0);
    expect(c.reads.n).toBe(0);
  });
});

describe("a run on a model the built-in list lacks, when the provider's page can be read (BOS-3485)", () => {
  const page = `<table><tr><th>Model</th><th>Input</th><th>Cached input</th><th>Output</th></tr>${[
    ["unpriced-model-one", "$1.00", "$0.10", "$4.00"],
    ["a", "$1", "-", "$2"],
    ["b", "$1", "-", "$2"],
    ["c", "$1", "-", "$2"],
    ["d", "$1", "-", "$2"],
  ].map(([m, i, c2, o]) => `<tr><td>${m}</td><td>${i}</td><td>${c2}</td><td>${o}</td></tr>`).join("")}</table>`;

  it("charges the same companies and projects for immediate and delayed engagement pricing", async () => {
    const c = (ctx = await setup());
    const [source] = await c.db.insert(fundingSources).values({ name: "Ollama", kind: "api_payg", provider: "ollama" }).returning();
    const { company: requester } = (await c.req("POST", "/api/companies", { name: "Requester" })).json() as { company: { id: string } };
    const [requesterProject, providerProject] = await c.db.insert(projects).values([
      { companyId: requester.id, name: "Requester project" },
      { companyId: c.company.id, name: "Provider project" },
    ]).returning();
    async function work() {
      const [engagement] = await c.db.insert(engagements).values({
        requesterCompanyId: requester.id, requesterProjectId: requesterProject!.id, providerCompanyId: c.company.id,
        title: "Work", scope: "Test", budgetCapMicros: 50_000,
      }).returning();
      const [ticket] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: providerProject!.id, title: "Work" }).returning();
      await c.db.insert(costEvents).values({ fundingSourceId: source!.id, companyId: c.company.id, chargedCompanyId: requester.id,
        chargedProjectId: requesterProject!.id, engagementId: engagement!.id, costMicros: 20_000 });
      return { engagementId: engagement!.id, runTicketId: ticket!.id };
    }
    const delayed = await c.endRun(source!.id, "unpriced-model-one", undefined, await work());
    const charges = async (runId: string) => (await c.db.select({
      costMicros: costEvents.costMicros, companyId: costEvents.companyId, projectId: costEvents.projectId,
      chargedCompanyId: costEvents.chargedCompanyId, chargedProjectId: costEvents.chargedProjectId,
    }).from(costEvents).where(eq(costEvents.runId, runId))).sort((a, b) => a.costMicros - b.costMicros);
    expect(await charges(delayed)).toEqual([]);
    c.site.page = page;
    await c.retryAll();
    const immediate = await c.endRun(source!.id, "unpriced-model-one", undefined, await work());
    const expected = [
      { costMicros: 18_000, companyId: c.company.id, projectId: providerProject!.id, chargedCompanyId: null, chargedProjectId: null },
      { costMicros: 30_000, companyId: c.company.id, projectId: providerProject!.id, chargedCompanyId: requester.id, chargedProjectId: requesterProject!.id },
    ];
    expect(await charges(immediate)).toEqual(expected);
    expect(await charges(delayed)).toEqual(expected);
    await c.modelPrices.sweepUnpriced();
    await (await c.restart()).sweepUnpriced();
    expect(await charges(delayed)).toEqual(expected);
  });

  it("resumes a pending lookup after an app restart, alerts both companies and closes the faults after recovery", async () => {
    const c = (ctx = await setup());
    const [source] = await c.db.insert(fundingSources).values({ name: "Ollama", kind: "api_payg", provider: "ollama" }).returning();
    const model = "unpriced-model-one";
    const first = await c.endRun(source!.id, model);
    const { company: other } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const [second] = await c.db.insert(runs).values({ companyId: other.id, model, fundingSourceId: source!.id, startedAt: new Date(c.clock.at), endedAt: new Date(c.clock.at), inputTokens: 1_000_000, costCheck: "skipped:no_list_price" }).returning();
    const price = async () => (await c.db.select().from(modelPrices).where(eq(modelPrices.model, model)))[0]!;
    expect((await price()).status).toBe("pending");
    const pricing = await c.restart();
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      c.clock.at = (await price()).nextTryAt!.getTime();
      await pricing.tick();
    }
    expect((await price()).status).toBe("failed");
    const cards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey?.endsWith(`:${source!.id}:${model}`));
    const raised = await cards();
    expect(raised.map((card) => card.companyId).sort()).toEqual([c.company.id, other.id].sort());
    c.site.page = page;
    c.clock.at = (await price()).nextTryAt!.getTime();
    for (let day = 0; day < 7; day++, c.clock.at += 86_400_000) {
      await pricing.tick();
      expect((await price()).lastCheckedAt!.getTime()).toBe(c.clock.at);
      const costs = await c.db.select().from(costEvents).where(inArray(costEvents.runId, [first, second!.id]));
      expect(costs.map((cost) => cost.costMicros).sort((a, b) => a - b)).toEqual([48_000, 1_000_000]);
    }
    await c.req("POST", "/api/sweep");
    const after = await c.db.select().from(decisions).where(inArray(decisions.id, raised.map((card) => card.id)));
    expect(after).toHaveLength(2);
    expect(after.every((card) => card.status !== "open")).toBe(true);
  });

  it("costs the run with the price read before its cost is saved, stores the source, raises no card, and costs the earlier runs", async () => {
    const c = (ctx = await setup(page));
    const [credit] = await c.db.insert(fundingSources).values({ name: "Ollama credit", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: new Date(c.clock.at - 86_400_000) }).returning();
    // An earlier run of the model, stored unpriced before Boss Man could read the price.
    const [early] = await c.db.insert(runs).values({ companyId: c.company.id, model: "ollama-cloud/unpriced-model-one", fundingSourceId: credit!.id, startedAt: new Date(Date.now() - 3_600_000), endedAt: new Date(), inputTokens: 1_000_000, outputTokens: 100_000, costCheck: "skipped:no_list_price" }).returning();

    const runId = await c.endRun(credit!.id, "ollama-cloud/unpriced-model-one");
    // 40,000 in at $1.00 + 2,000 out at $4.00 = $0.048, written when the run ended.
    const own = await c.db.select().from(costEvents).where(eq(costEvents.runId, runId));
    expect(own.map((r) => [r.basis, r.costMicros])).toEqual([["list_estimate", 48_000]]);
    expect((await c.db.select({ k: runs.costCheck }).from(runs).where(eq(runs.id, runId)))[0]!.k).not.toBe("skipped:no_list_price");
    // 1M in at $1.00 + 100k out at $4.00 = $1.40 for the earlier run, once.
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, early!.id))).map((r) => r.costMicros)).toEqual([1_400_000]);
    expect(await c.faults()).toHaveLength(0);
    expect((await c.db.select().from(modelPrices))[0]).toMatchObject({ provider: "ollama", model: "unpriced-model-one", status: "applied", sourceUrl: "https://ollama.com/pricing" });

    // The funding card names the source and when it was read.
    const status = (await c.app.inject({ method: "GET", url: `/api/funding-sources/${credit!.id}/status`, headers: { cookie: await cookieOf(c) } })).json() as { prices?: { prices: Array<{ model: string; source: string; fetchedAt: string }> } };
    expect(status.prices?.prices).toEqual([expect.objectContaining({ model: "unpriced-model-one", source: "ollama.com/pricing", fetchedAt: expect.any(String) })]);
    // The model forms read this list, so they stop saying there is no price.
    const list = (await c.app.inject({ method: "GET", url: "/api/funding-sources", headers: { cookie: await cookieOf(c) } })).json() as Array<{ pricedModels?: string[] }>;
    expect(list[0]?.pricedModels).toEqual(["ollama/unpriced-model-one"]);
  });

  it("raises a CEO card when the list has been unreadable for a day, and closes it once it is read again", async () => {
    const c = (ctx = await setup());
    const [credit] = await c.db.insert(fundingSources).values({ name: "Ollama credit", kind: "api_credit", provider: "ollama" }).returning();
    await c.endRun(credit!.id, "kimi-k3.1-pro");
    const cards = async () => (await c.db.select().from(decisions)).filter((d) => d.dedupeKey === "price-unread:ollama");
    for (let hour = 0; hour <= 24; hour++) {
      await c.modelPrices.refreshIfDue();
      c.clock.at += 3_600_000;
    }
    const raised = await cards();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ status: "open", companyId: c.company.id });
    expect(raised[0]!.question).toContain("has not been able to read Ollama's price list since");

    c.site.page = page;
    await c.modelPrices.refreshIfDue();
    await c.req("POST", "/api/sweep");
    const [after] = await c.db.select().from(decisions).where(eq(decisions.id, raised[0]!.id));
    expect(after!.status).not.toBe("open");
  });

  it("costs a run moved to an account whose price was fetched, when it ends (BOS-3970)", async () => {
    const c = (ctx = await setup());
    const [router] = await c.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
    await c.db.insert(modelPrices).values({ provider: "openrouter", model: "acme/unlisted", status: "applied", inputPerM: 1, outputPerM: 4, sourceUrl: "https://openrouter.ai/api/v1/models", sourceKind: "api", fetchedAt: new Date(), lastCheckedAt: new Date() });
    // The state a moved run is in: marked unpriced on its old account, with its tokens and no cost row.
    const [moved] = await c.db.insert(runs).values({ companyId: c.company.id, model: "openrouter/acme/unlisted", fundingSourceId: router!.id, startedAt: new Date(), costCheck: "skipped:no_list_price" }).returning();
    await c.endRun(router!.id, "openrouter/acme/unlisted", moved!.id);
    // 40,000 in at $1.00 + 2,000 out at $4.00 = $0.048.
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, moved!.id))).map((r) => r.costMicros)).toEqual([48_000]);
  });

  it("moves a cost already recorded on the old account to the one whose price was fetched", async () => {
    const c = (ctx = await setup());
    const [old] = await c.db.insert(fundingSources).values({ name: "Old", kind: "api_payg", provider: "openai" }).returning();
    const [router] = await c.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
    await c.db.insert(modelPrices).values({ provider: "openrouter", model: "acme/unlisted", status: "applied", inputPerM: 1, outputPerM: 4, sourceUrl: "https://openrouter.ai/api/v1/models", sourceKind: "api", fetchedAt: new Date(), lastCheckedAt: new Date() });
    const [moved] = await c.db.insert(runs).values({ companyId: c.company.id, model: "openrouter/acme/unlisted", fundingSourceId: router!.id, startedAt: new Date(), costCheck: "skipped:no_list_price" }).returning();
    await c.db.insert(costEvents).values({ runId: moved!.id, fundingSourceId: old!.id, companyId: c.company.id, model: "openrouter/acme/unlisted", costMicros: 48_000, basis: "list_estimate", occurredAt: new Date() });
    await c.endRun(router!.id, "openrouter/acme/unlisted", moved!.id);
    expect((await c.db.select().from(costEvents).where(eq(costEvents.runId, moved!.id))).map((r) => [r.fundingSourceId, r.costMicros])).toEqual([[router!.id, 48_000]]);
  });
});

async function cookieOf(c: { app: { inject: (o: object) => Promise<{ cookies: Array<{ name: string; value: string }> }> } }): Promise<string> {
  const r = await c.app.inject({ method: "POST", url: "/api/login", payload: { username: "leon", password: "correct horse battery" } });
  return `bm_session=${r.cookies.find((x) => x.name === "bm_session")!.value}`;
}
