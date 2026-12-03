// BOS-3383, end to end through the runner's run.ended event: the first run on a dollar-measured source with an unpriced
// model raises one CEO fault card, a second run on the same source and model folds into it, and a different model or
// a subscription source behaves as the rules say.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, fundingSources, runners, runs } from "../src/db/schema.js";
import { unpricedGoneReason } from "../src/services/cost-check.js";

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
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  let seq = 0;
  /** Starts a run on a source with a model, then ends it with tokens and no cost, as an Ollama run does. */
  async function endRun(sourceId: string, model: string) {
    const runId = crypto.randomUUID();
    await built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.started", runId, agentId: ceo.id, acpSessionId: "s", model } });
    await db.update(runs).set({ fundingSourceId: sourceId }).where(eq(runs.id, runId));
    await built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null, usage: { inputTokens: 40_000, outputTokens: 2_000, cachedReadTokens: 0, cachedWriteTokens: 0 } } });
    return runId;
  }
  const faults = async () => (await db.select().from(decisions).where(eq(decisions.companyId, company.id))).filter((d) => (d.context as { fault?: { kind?: string } } | null)?.fault?.kind === "unpriced_model");
  return { ...built, db, close, company, endRun, faults };
}

describe("the unpriced-model fault, from a run's end", () => {
  it("raises one CEO card on the first unpriced run, folds the second on the same source and model, and raises another for a second model", async () => {
    const c = (ctx = await setup());
    const [credit] = await c.db.insert(fundingSources).values({ name: "Ollama credit", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: new Date("2026-11-01T00:00:00Z") }).returning();

    // BOS-3377 prices Ollama Cloud's own models from Ollama's table, so an Ollama run is not the unpriced case.
    await c.endRun(credit!.id, "kimi-k3.1-pro");
    expect(await c.faults()).toHaveLength(0);

    // A model with no price on that source is: tokens recorded, no cost, and no row in the Ollama table.
    await c.endRun(credit!.id, "unpriced-model-one");
    const first = await c.faults();
    expect(first).toHaveLength(1);
    expect(first[0]!.question).toContain("unpriced-model-one");
    expect(first[0]!.question).toContain('"Ollama credit"');
    expect(first[0]!.status).toBe("open");
    expect((first[0]!.context as { fault: { key: string } }).fault.key).toBe(`unpriced_model:${credit!.id}:unpriced-model-one`);
    expect((first[0]!.context as { clearWhen: unknown[] }).clearWhen).toEqual([{ kind: "unpricedModelGone", fundingSourceId: credit!.id, model: "unpriced-model-one", sourceKind: "api_credit" }]);

    // The same source and model again: the open card takes it, there is no second card.
    await c.endRun(credit!.id, "unpriced-model-one");
    expect(await c.faults()).toHaveLength(1);

    // Another unpriced model on the same source is its own fault (a mixed card: some runs priced, some not). A model
    // in Ollama's table (glm-5.2) is priced, so it adds nothing.
    await c.endRun(credit!.id, "glm-5.2");
    expect(await c.faults()).toHaveLength(1);
    await c.endRun(credit!.id, "unpriced-model-two");
    expect(await c.faults()).toHaveLength(2);
  });

  it("raises for a Synthetic plan's unpriced model too, and the card closes when the model gets a price (criterion 2)", async () => {
    const c = (ctx = await setup());
    const [plan] = await c.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    await c.endRun(plan!.id, "kimi-k3.1-pro");
    const [card] = await c.faults();
    expect(card!.status).toBe("open");
    // Boss Man learns a price: the same condition now reads as met, so the clearing pass closes the card.
    const cond = (card!.context as { clearWhen: Array<{ fundingSourceId: string; model: string; sourceKind: string }> }).clearWhen[0]!;
    expect(await unpricedGoneReason(c.db, cond)).toBeNull();
    expect(await unpricedGoneReason(c.db, { ...cond, model: "claude-sonnet-5-5" })).toMatch(/now has a price/);
  });
});
