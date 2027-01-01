// BOS-3383: the first run on a dollar-measured funding source whose model has no list price raises one stuck-work fault
// per source and model (key unpriced_model:<source>:<model>), and the fault closes when a price exists or the source changes kind.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, modelPrices, runs } from "../src/db/schema.js";
import { priceKey } from "@boss-man/shared";
import { checkEndedRun, checkUnpricedRun, raiseUnpricedAlert, unpricedGoneReason, unpricedModelKey, unpricedQuestion } from "../src/services/cost-check.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { isAlertKind, kindCeiling } from "../src/services/alert-kinds.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let agentId: string;
let credit: typeof fundingSources.$inferSelect;
let plan: typeof fundingSources.$inferSelect;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [a] = await db.insert(agents).values({ companyId, name: "Freddy", role: "worker", agentKind: "claude" }).returning();
  agentId = a!.id;
  const [cr] = await db.insert(fundingSources).values({ name: "Ollama credit", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: new Date("2026-11-01T00:00:00Z") }).returning();
  credit = cr!;
  const [pl] = await db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
  plan = pl!;
});
afterEach(async () => {
  await close();
});

// BOS-3485: the CEO is told only once Boss Man could not read the model's price from the provider's own list, after the
// retries. `lookup` is where that lookup stands when the run ends: "failed" (every retry failed: the card is raised),
// "pending" (still being retried) or "none" (no lookup has started). Only "failed" asks the CEO.
type Opts = { source?: typeof credit | null; model?: string | null; tokens?: number; costMicros?: number; lookup?: "failed" | "pending" | "none" };
/** An ended run with the cost check already stored on it, as runners.ts does at run.ended. */
async function endedRun({ source = credit, model = "unpriced-model-one", tokens = 50_000, costMicros = 0, lookup = "failed" }: Opts = {}) {
  const [r] = await db.insert(runs).values({ companyId, agentId, model, fundingSourceId: source?.id ?? null, startedAt: new Date(), endedAt: new Date(), inputTokens: tokens, outputTokens: tokens === 0 ? 0 : 1_000, cachedReadTokens: 0, cachedWriteTokens: 0 }).returning();
  if (costMicros > 0) await db.insert(costEvents).values({ runId: r!.id, fundingSourceId: (source ?? credit).id, companyId, costMicros });
  if (model && source && lookup !== "none") {
    const provider = source.provider;
    await db
      .insert(modelPrices)
      .values({ provider, model: priceKey(provider, model), status: lookup, attempts: lookup === "failed" ? 5 : 1, lastError: "ollama.com could not be reached (offline)" })
      .onConflictDoNothing();
  }
  await checkEndedRun(db, r!.id);
  return r!.id;
}

describe("checkUnpricedRun", () => {
  it("finds a run with tokens, no recorded cost and no list price on a dollar source, and names the source, model and agent", async () => {
    const id = await endedRun();
    const found = await checkUnpricedRun(db, id);
    expect(found).toMatchObject({ companyId, fundingSourceId: credit.id, sourceKind: "api_credit", model: "unpriced-model-one" });
    expect(found!.question).toContain('"Ollama credit"');
    expect(found!.question).toContain("unpriced-model-one");
    expect(found!.question).toContain("(last used by Freddy)");
    // BOS-3485: says what Boss Man tried and why it failed, and asks for nothing the product could do itself.
    expect(found!.question).toContain("Boss Man could not find a price");
    expect(found!.question).toContain("Reason: ollama.com could not be reached (offline)");
    expect(found!.question).toContain("Boss Man couldn’t read a price for this model after several tries. It checks again daily.");
    expect(found!.question).not.toMatch(/add a price for the model/);
  });

  it("promises no retries for a provider with no price list, and leaves out an unknown agent (BOS-3485)", () => {
    const question = unpricedQuestion("claude-example", "Bedrock", "bedrock", null, "Amazon Bedrock's prices depend on your contract, so there is no price list Boss Man can read");
    expect(question).toContain('Boss Man has no price for the model claude-example on the funding source "Bedrock", so');
    expect(question).toContain("The provider's own usage page has the real cost.");
    expect(question).not.toContain("tried");
    expect(question).not.toContain("last used by");
  });

  it("asks nobody while the price is still being looked up or no lookup has started (BOS-3485)", async () => {
    expect(await checkUnpricedRun(db, await endedRun({ lookup: "pending" }))).toBeNull();
    expect(await checkUnpricedRun(db, await endedRun({ lookup: "none", model: "unpriced-model-two" }))).toBeNull();
  });

  it("finds a run on a pay-as-you-go source too (a dollar-measured source, not only credit)", async () => {
    const [payg] = await db.insert(fundingSources).values({ name: "Gateway", kind: "api_payg", provider: "gateway" }).returning();
    expect(await checkUnpricedRun(db, await endedRun({ source: payg! }))).not.toBeNull();
  });

  it("finds a run on a usage-credits source too, since it is measured in dollars", async () => {
    const [credits] = await db.insert(fundingSources).values({ name: "Top-up", kind: "usage_credits", provider: "ollama" }).returning();
    expect(await checkUnpricedRun(db, await endedRun({ source: credits! }))).not.toBeNull();
  });

  it("finds nothing for a priced model", async () => {
    const id = await endedRun({ model: "claude-sonnet-5-5", costMicros: 3_000_000 });
    expect(await checkUnpricedRun(db, id)).toBeNull();
  });

  it("finds nothing on a subscription (a Synthetic plan): the source reads by its allowance %, so a $0 is expected (BOS-3424)", async () => {
    expect(await checkUnpricedRun(db, await endedRun({ source: plan }))).toBeNull();
  });

  it("finds nothing when the run used no tokens, or recorded a real cost, or has no source or model", async () => {
    expect(await checkUnpricedRun(db, await endedRun({ tokens: 0 }))).toBeNull();
    expect(await checkUnpricedRun(db, await endedRun({ costMicros: 400_000 }))).toBeNull();
    expect(await checkUnpricedRun(db, await endedRun({ source: null }))).toBeNull();
    expect(await checkUnpricedRun(db, await endedRun({ model: null }))).toBeNull();
  });

  it("finds nothing for a run the cost check has not marked, so it never guesses a price", async () => {
    const [r] = await db.insert(runs).values({ companyId, agentId, model: "unpriced-model-one", fundingSourceId: credit.id, startedAt: new Date(), endedAt: new Date(), inputTokens: 5_000 }).returning();
    expect(await checkUnpricedRun(db, r!.id)).toBeNull();
  });

  it("never throws: a database that fails returns null", async () => {
    const broken = { select: () => { throw new Error("boom"); }, update: () => { throw new Error("boom"); } } as unknown as Parameters<typeof checkUnpricedRun>[0];
    expect(await checkUnpricedRun(broken, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });
});

describe("the fault raised for it", () => {
  it("is a CEO fault with one key per source and model, never the owner's, closing on unpricedModelGone", async () => {
    const found = (await checkUnpricedRun(db, await endedRun()))!;
    const raised: Array<Record<string, unknown>> = [];
    await raiseUnpricedAlert(async (i) => void raised.push(i), found);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      companyId,
      kind: "unpriced_model",
      from: "ceo",
      dedupeKey: `unpriced_model:${companyId}:${credit.id}:unpriced-model-one`,
      clearWhen: [{ kind: "unpricedModelGone", fundingSourceId: credit.id, model: "unpriced-model-one", sourceKind: "api_credit" }],
    });
    expect(unpricedModelKey(credit.id, "unpriced-model-one", found.companyId)).toBe(raised[0]!.dedupeKey);
    // The stored condition reads back as itself, so the clearing pass can check it.
    expect(clearWhenOf({ clearWhen: raised[0]!.clearWhen })).toEqual([{ kind: "unpricedModelGone", fundingSourceId: credit.id, model: "unpriced-model-one", sourceKind: "api_credit" }]);
    expect(isAlertKind("unpriced_model")).toBe(true);
    expect(kindCeiling("unpriced_model", undefined)).toBe("ceo");
  });

  it("two models on one source, or one model on two sources, have different keys (a mixed card raises for each)", () => {
    expect(unpricedModelKey("s1", "a")).not.toBe(unpricedModelKey("s1", "b"));
    expect(unpricedModelKey("s1", "a")).not.toBe(unpricedModelKey("s2", "a"));
  });

  it("a raise that throws is swallowed, so the run still ends", async () => {
    const found = (await checkUnpricedRun(db, await endedRun()))!;
    await expect(raiseUnpricedAlert(async () => { throw new Error("ladder down"); }, found)).resolves.toBeUndefined();
  });
});

describe("unpricedGoneReason", () => {
  const cond = () => ({ fundingSourceId: credit.id, model: "unpriced-model-one", sourceKind: "api_credit" });

  it("keeps the fault while the model has no price and the source is the same kind", async () => {
    expect(await unpricedGoneReason(db, cond())).toBeNull();
  });

  it("closes it once Boss Man has a price for the model", async () => {
    expect(await unpricedGoneReason(db, { ...cond(), model: "claude-sonnet-5-5" })).toMatch(/now has a price for claude-sonnet-5-5/);
  });

  // BOS-3377 round 3: an Ollama Cloud model is priced from Ollama's own table, not Anthropic's list, so a bare
  // "kimi-k3.1-pro" on the Ollama source must close the fault too (the old check read only the Claude list price).
  it("closes it once Ollama's table prices the model on an Ollama source", async () => {
    expect(await unpricedGoneReason(db, { ...cond(), model: "kimi-k3.1-pro" })).toMatch(/now has a price for kimi-k3\.1-pro/);
  });

  it("closes it when the source changes kind", async () => {
    await db.update(fundingSources).set({ kind: "subscription" }).where(eq(fundingSources.id, credit.id));
    expect(await unpricedGoneReason(db, cond())).toMatch(/"Ollama credit" is now a subscription source/);
  });

  it("closes it when the source is removed", async () => {
    await db.delete(runs);
    await db.delete(fundingSources).where(eq(fundingSources.id, credit.id));
    expect(await unpricedGoneReason(db, cond())).toBe("the funding source was removed");
  });

  // BOS-3424: a card raised on a source that is (or has become) an allowance kind is moot, since that source is
  // tracked by its own allowance %, not dollars. This is what closes the live Synthetic card after the fix.
  it("closes it when the source is an allowance kind, even though it matches the kind stored on the card", async () => {
    expect(await unpricedGoneReason(db, { fundingSourceId: plan.id, model: "kimi-k3.1-pro", sourceKind: "subscription" })).toMatch(/"Synthetic plan" is tracked by allowance, not dollars/);
  });
});
