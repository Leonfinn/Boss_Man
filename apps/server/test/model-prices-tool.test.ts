// BOS-3485: a price that moved by more than 2x is held, the CEO gets one card, and the CEO's `model_prices` tool applies or
// keeps it; the card closes by itself. Only the company's CEO may use the tool.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, fundingSources, modelPrices, runs } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { alertClearing } from "../src/services/alert-clearing.js";
import { heldPriceCard } from "../src/services/model-prices.js";

const table = (rows: string[][]) => `<table><tr><th>Model</th><th>Input</th><th>Cached input</th><th>Output</th></tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table>`;
const filler = ["a", "b", "c", "d"].map((m) => [m, "$1", "-", "$2"]);

let page = table([["ergo", "$5.00", "$0.05", "$3.30"], ...filler]);
let ctx: Awaited<ReturnType<typeof setup>>;
const clock = { at: Date.now() };

async function setup() {
  const { db, close } = await openPglite();
  const fetchStub = (async () => new Response(page, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws", fetch: fetchStub, priceLookups: true, now: () => new Date(clock.at) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const [worker] = await db.insert(agents).values({ companyId: company.id, name: "Zippy", role: "worker", agentKind: "claude" }).returning();
  const [source] = await db.insert(fundingSources).values({ name: "Ollama", kind: "api_payg", provider: "ollama" }).returning();
  return { ...built, db, close, base, company, ceo, worker: worker!, source: source!, req };
}
beforeEach(async () => {
  page = table([["ergo", "$5.00", "$0.05", "$3.30"], ...filler]);
  clock.at = Date.now();
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const call = async (agentId: string, args: Record<string, unknown>, companyId = ctx.company.id) => {
  const [run] = await ctx.db.insert(runs).values({ companyId, agentId, startedAt: new Date() }).returning({ id: runs.id });
  const token = await issueRunToken(ctx.db, { companyId, agentId, runId: run!.id });
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    return (await c.callTool({ name: "model_prices", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  } finally {
    await c.close();
  }
};
const heldCards = async () => (await ctx.db.select().from(decisions).where(eq(decisions.companyId, ctx.company.id))).filter((d) => (d.dedupeKey ?? "").startsWith("price-held:"));

/** A price in use from an earlier read, and a run that used the model this month, so the company is the one concerned. */
async function seedInUse() {
  await ctx.db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, cacheReadPerM: 0.033, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock.at - 86_400_000), lastCheckedAt: new Date(clock.at - 86_400_000) });
  await ctx.db.insert(runs).values({ companyId: ctx.company.id, model: "ollama-cloud/ergo", fundingSourceId: ctx.source.id, startedAt: new Date(clock.at - 3_600_000), endedAt: new Date(clock.at - 3_000_000), inputTokens: 1000, outputTokens: 100 });
}

describe("a held price", () => {
  it("describes missing current rates without claiming that they are in use", () => {
    const card = heldPriceCard(ctx.company.id, {
      provider: "ollama",
      key: "ergo",
      previous: null,
      previousFrom: "last read price",
      proposed: { input: 0.0000001, output: 3.3, cacheRead: 0.05, cacheWrite: 0 },
      sourceUrl: "https://ollama.com/pricing",
    });
    expect(card.question).toContain("A new rate for ergo needs your approval. Current rates unavailable.");
    expect(card.question).not.toContain("Boss Man still uses the current rates");
    expect(card.question).toContain("In the model_prices tool, choose ‘apply’ to use the proposed rates or ‘keep’ to reject them. Boss Man closes this request after you decide.");
    expect(card.question).toContain("$0.0000001 in / $3.30 out / $0.05 cache read / $0 cache write");
  });

  it("raises one CEO card however many days the page says the same, and the CEO's apply puts it in use and closes the card", async () => {
    await seedInUse();
    await ctx.modelPrices.refreshAll();
    let cards = await heldCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("A new rate for ergo needs your approval. Boss Man still uses the current rates to estimate costs.");
    expect(cards[0]!.question).toContain("Current rates (last read price): $1.10 in / $3.30 out / $0.033 cache read / $0 cache write");
    expect(cards[0]!.question).toContain("Rates if approved (source: ollama.com/pricing): $5.00 in / $3.30 out / $0.05 cache read / $0 cache write");
    expect(cards[0]!.question).toContain("applies to every company on this server");
    expect(cards[0]!.status).toBe("open");
    expect(cards[0]!.dedupeKey).toBe("price-held:ollama:ergo");
    for (let day = 0; day < 7; day++) {
      clock.at += 86_400_000;
      await ctx.modelPrices.refreshAll();
    }
    cards = await heldCards();
    expect(cards).toHaveLength(1);
    // The price in use is still the old one.
    expect((await ctx.db.select().from(modelPrices))[0]).toMatchObject({ inputPerM: 1.1, heldInputPerM: 5 });

    // Only a CEO may decide it.
    const refused = await call(ctx.worker.id, { action: "apply", priceProvider: "ollama", priceModel: "ergo" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("Only the CEO");

    const listed = await call(ctx.ceo.id, { action: "list" });
    expect(JSON.parse(listed.content[0]!.text)).toEqual([expect.objectContaining({ provider: "ollama", model: "ergo", input: 1.1, held: expect.objectContaining({ input: 5, output: 3.3 }) })]);

    const [proposal] = JSON.parse(listed.content[0]!.text);
    const apply = { action: "apply", priceProvider: "ollama", priceModel: "ergo", proposalId: proposal.proposalId };
    const other = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string }; ceo: { id: string } };
    expect((await call(other.ceo.id, { action: "list" }, other.company.id)).isError).toBe(true);
    expect((await call(other.ceo.id, apply, other.company.id)).isError).toBe(true);
    expect((await call(ctx.ceo.id, { ...apply, proposalId: randomUUID() })).isError).toBe(true);
    const applied = await call(ctx.ceo.id, apply);
    expect(applied.isError).toBeFalsy();
    expect((await ctx.db.select().from(modelPrices))[0]).toMatchObject({ inputPerM: 5, heldInputPerM: null });

    // The card's own condition now reads "nothing is held": the clearing pass closes it by itself, and not before.
    const statusOf = async () => (await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status;
    expect(await statusOf()).toBe("open");
    const closer = alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => new Date(clock.at) });
    expect(await closer.check()).toBe(1);
    expect(await statusOf()).not.toBe("open");
  });

  it("keep leaves the price in use and the same figure is not held, and so not raised, again", async () => {
    await seedInUse();
    await ctx.modelPrices.refreshAll();
    const listed = await call(ctx.ceo.id, { action: "list" });
    const [proposal] = JSON.parse(listed.content[0]!.text);
    const rejected = await call(ctx.ceo.id, { action: "keep", priceProvider: "ollama", priceModel: "ergo", proposalId: proposal.proposalId });
    expect(rejected.isError).toBeFalsy();
    expect(rejected.content[0]!.text).toBe("Rejected the proposed rates for ollama/ergo.");
    clock.at += 86_400_000;
    await ctx.modelPrices.refreshAll();
    expect((await ctx.db.select().from(modelPrices))[0]).toMatchObject({ inputPerM: 1.1, heldInputPerM: null, rejectedInputPerM: 5 });
    const [previousCard] = await heldCards();
    page = table([["ergo", "$5.00", "$0.01", "$3.30"], ...filler]);
    clock.at += 86_400_000;
    await ctx.modelPrices.refreshAll();
    expect(await heldCards()).toEqual([expect.objectContaining({
      id: previousCard!.id,
      question: expect.stringContaining("$5.00 in / $3.30 out / $0.01 cache read / $0 cache write"),
    })]);
  });

  it("says plainly when nothing is held, and refuses a decision with no model", async () => {
    expect((await call(ctx.ceo.id, { action: "list" })).content[0]!.text).toBe("No price proposals are waiting for a decision.");
    const bad = await call(ctx.ceo.id, { action: "apply" });
    expect(bad.isError).toBe(true);
    const none = await call(ctx.ceo.id, { action: "keep", priceProvider: "ollama", priceModel: "nothing-here" });
    expect(none.isError).toBe(true);
  });
});
