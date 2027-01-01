// BOS-3485: a run on a model with no price starts a lookup of the provider's own price, the price is stored with its
// source and time, earlier runs of the model are costed once, a lookup that keeps failing ends as "failed" with one CEO
// card, and a price that moves by more than 2x is held.
import { readFileSync } from "node:fs";
import { builtInReadOn, expectedCostMicros, fetchedListPrice, standardCostMicros } from "@boss-man/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, fundingSources, modelPrices, runs } from "../src/db/schema.js";
import { checkEndedRun, checkUnpricedRun, coverageFromRows, NO_LIST_PRICE_CHECK, repriceRunsOnSourceChange, repriceUnpricedRuns, unpricedFindingsFor, unpricedGoneReason, unpricedModelKey } from "../src/services/cost-check.js";
import { fetchedPriceFor } from "../src/services/model-price-read.js";
import { companiesUsingPrice, FAILED_RETRY_MS, MAX_ATTEMPTS, modelPricesService, movedBeyondFactor, PRICE_REFRESH_KEY, RETRY_DELAYS_MS, type PriceFailure, type PriceHeld, type PriceUnread } from "../src/services/model-prices.js";
import { PriceSourceError, sourcesFor } from "../src/services/price-sources.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/price-sources/${name}`, import.meta.url), "utf8");

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let ollamaSource: string;
let subscriptionSource: string;
let clock = Date.now();
let page = fixture("ollama-pricing.html");
let reach = true;
let reads = 0;
let failures: PriceFailure[] = [];
let held: PriceHeld[] = [];
let unread: PriceUnread[] = [];
/** What the next tellings of the CEO answer, in order; then true. */
let tellings: Array<boolean | Error> = [];

const answer = () => {
  const next = tellings.shift() ?? true;
  if (next instanceof Error) throw next;
  return next;
};
const openRouterModels = JSON.stringify({ data: ["a", "b", "c", "d"].map((m) => ({ id: `acme/${m}`, pricing: { prompt: "0.000001", completion: "0.000002" } })).concat({ id: "acme/tiny:free", pricing: { prompt: "0", completion: "0" } }) });
const fetchPage = async (url: string) => {
  reads++;
  if (!reach) throw new PriceSourceError("ollama.com could not be reached (offline)");
  if (url === "https://ollama.com/pricing") return page;
  if (url === "https://openrouter.ai/api/v1/models") return openRouterModels;
  throw new PriceSourceError(`no stub for ${url}`);
};
const service = (over: { lookupWaitMs?: number; fetchPage?: (url: string) => Promise<string> } = {}) =>
  modelPricesService(db, {
    fetchPage: over.fetchPage ?? fetchPage,
    now: () => new Date(clock),
    log: () => {},
    lookupWaitMs: over.lookupWaitMs,
    onFailed: async (f) => void failures.push(f),
    onHeld: async (h) => (held.push(h), answer()),
    onUnread: async (u) => (unread.push(u), answer()),
  });

beforeEach(async () => {
  ({ db, close } = await openPglite());
  clock = Date.now();
  page = fixture("ollama-pricing.html");
  reach = true;
  reads = 0;
  failures = [];
  held = [];
  unread = [];
  tellings = [];
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [o] = await db.insert(fundingSources).values({ name: "Ollama", kind: "api_payg", provider: "ollama" }).returning();
  ollamaSource = o!.id;
  const [s] = await db.insert(fundingSources).values({ name: "Max", kind: "subscription", provider: "anthropic" }).returning();
  subscriptionSource = s!.id;
});
afterEach(async () => {
  await close();
});

/** An ended run of a model, 1M in and 100k out, unpriced (the state a run on a model with no price is stored in). */
async function unpricedRun(model: string, sourceId = ollamaSource, startedAt = new Date(clock - 3_600_000)) {
  const [r] = await db.insert(runs).values({ companyId, model, fundingSourceId: sourceId, startedAt, endedAt: startedAt, inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0, costCheck: NO_LIST_PRICE_CHECK }).returning();
  return r!.id;
}
const costRows = (runId: string) => db.select().from(costEvents).where(eq(costEvents.runId, runId));
const rowFor = async (key: string) => (await db.select().from(modelPrices).where(and(eq(modelPrices.provider, "ollama"), eq(modelPrices.model, key))))[0];

describe("a run still unpriced after its model's price was applied", () => {
  it("discovers and repairs old missing, zero and misplaced costs after a failed lookup", async () => {
    const model = "ollama-cloud/ergo";
    const startedAt = new Date(clock - 120 * 86_400_000);
    const missing = await unpricedRun(model, ollamaSource, startedAt);
    const zero = await unpricedRun(model, ollamaSource, startedAt);
    const misplaced = await unpricedRun(model, ollamaSource, startedAt);
    const legacy = await unpricedRun(model, ollamaSource, startedAt);
    const valid = await unpricedRun(model, ollamaSource, startedAt);
    await db.update(runs).set({ fundingSourceId: null }).where(eq(runs.id, legacy));
    await db.insert(costEvents).values([
      { runId: zero, companyId, fundingSourceId: ollamaSource, costMicros: 0 },
      { runId: misplaced, companyId, fundingSourceId: subscriptionSource, costMicros: 8_000_000 },
      { runId: legacy, companyId, fundingSourceId: ollamaSource, costMicros: 0 },
      { runId: valid, companyId, fundingSourceId: ollamaSource, costMicros: 1_700_000 },
    ]);
    reach = false;
    await service().sweepUnpriced();
    expect(await rowFor("ergo")).toMatchObject({ status: "pending" });
    expect(await repriceRunsOnSourceChange(db)).toMatchObject({ runs: [] });
    const restarted = service();
    for (const delay of RETRY_DELAYS_MS) {
      clock += delay;
      await restarted.retryDue();
    }
    expect(failures).toHaveLength(1);
    expect(await unpricedFindingsFor(db, { provider: "ollama", key: "ergo" }, failures[0]!.reason)).toHaveLength(1);
    reach = true;
    clock += FAILED_RETRY_MS;
    await restarted.retryDue();
    await restarted.sweepUnpriced();
    await service().sweepUnpriced();
    for (const id of [missing, zero, misplaced, legacy]) {
      expect(await costRows(id)).toEqual([expect.objectContaining({ costMicros: 1_430_000, fundingSourceId: ollamaSource })]);
    }
    expect(await costRows(valid)).toEqual([expect.objectContaining({ costMicros: 1_700_000, fundingSourceId: ollamaSource })]);
  });

  it("uses the same effective write price for checks, booking and holds", () => {
    const rates = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: null };
    const price = fetchedListPrice(rates)!;
    const tokens = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 1_000_000 };
    expect(expectedCostMicros("example", tokens, "ollama", price)).toEqual({ lo: 2_000_000, hi: 2_000_000 });
    expect(standardCostMicros("example", tokens, "ollama", price)).toBe(2_000_000);
    expect(movedBeyondFactor(price, rates)).toBe(false);
    expect(movedBeyondFactor(price, { ...rates, cacheWrite: 2.5 })).toBe(true);
  });

  /** Applies the price through one run, then returns a second run stored unpriced afterwards. */
  async function lateRun(svc: ReturnType<typeof service>) {
    await svc.beforeRunEvent({ type: "run.ended", runId: await unpricedRun("ollama-cloud/ergo") });
    expect(await rowFor("ergo")).toMatchObject({ status: "applied" });
    return unpricedRun("ollama-cloud/ergo");
  }

  it("is costed once by the minute sweep, with no second lookup", async () => {
    const svc = service();
    const late = await lateRun(svc);
    const before = reads;
    expect(await svc.sweepUnpriced()).toBe(0);
    await svc.sweepUnpriced();
    expect((await costRows(late)).map((r) => r.costMicros)).toEqual([1_430_000]);
    expect(reads).toBe(before);
  });

  it("finds a late run behind 200 unresolved price keys", async () => {
    const svc = service();
    const late = await lateRun(svc);
    const missing = Array.from({ length: 200 }, (_, i) => `a-missing-${i}`);
    await db.insert(modelPrices).values(missing.map((model) => ({ provider: "ollama", model, status: "pending" })));
    await db.insert(runs).values(missing.map((model) => ({ companyId, model, fundingSourceId: ollamaSource, startedAt: new Date(clock), endedAt: new Date(clock), inputTokens: 1, costCheck: NO_LIST_PRICE_CHECK })));
    for (let batch = 0; batch < 11; batch++) expect(await svc.sweepUnpriced()).toBe(0);
    expect(await costRows(late)).toHaveLength(1);
  });

  it("is costed at the fetched price by the moved-run reprice at start-up", async () => {
    const late = await lateRun(service());
    await repriceRunsOnSourceChange(db, { since: new Date(0) });
    expect((await costRows(late)).map((r) => r.costMicros)).toEqual([1_430_000]);
  });

  it.each([true, false])("gates the fetched-price cache by funding kind (subscription first: %s)", async (subscriptionFirst) => {
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    const [api] = await db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_payg", provider: "anthropic" }).returning();
    const model = "claude-unlisted-test-model";
    await db.insert(modelPrices).values({ provider: "anthropic", model: "unlisted-test-model", status: "applied", inputPerM: 4, outputPerM: 20 });
    const subscription = await unpricedRun(model, subscriptionSource, new Date(clock - (subscriptionFirst ? 3_000 : 1_000)));
    const dollar = await unpricedRun(model, api!.id, new Date(clock - 2_000));
    await db.update(runs).set({ companyId: other!.id }).where(eq(runs.id, dollar));
    await repriceUnpricedRuns(db);
    expect(await costRows(subscription)).toHaveLength(0);
    expect((await costRows(dollar)).map((event) => event.costMicros)).toEqual([6_000_000]);
  });
});

it("keeps pending and failed runs separate when their displayed models match", () => {
  const run = { model: "acme/ergo", check: NO_LIST_PRICE_CHECK, n: 1, tokens: 50 };
  const coverage = coverageFromRows([{ ...run, provider: "ollama" }, { ...run, provider: "openrouter" }], [{ provider: "ollama", model: "ergo" }]);
  expect(coverage).toMatchObject({ unpricedRuns: 2, lookingUp: ["acme/ergo"], lookingUpRuns: 1, unknownModels: ["acme/ergo"] });
});

describe("a run on a model with no price", () => {
  it("looks the price up before the run's cost is saved, stores price + source + time, and costs the run", async () => {
    const earlier = await unpricedRun("ollama-cloud/ergo");
    const justEnded = await unpricedRun("ollama-cloud/ergo");
    const svc = service();
    await svc.beforeRunEvent({ type: "run.ended", runId: justEnded });
    const row = await rowFor("ergo");
    expect(row).toMatchObject({ status: "applied", inputPerM: 1.1, outputPerM: 3.3, cacheReadPerM: 0.033, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page" });
    expect(row!.fetchedAt!.getTime()).toBe(clock);
    // The price is in use for the run that is ending, and the run the check reads is costed with it.
    expect(await fetchedPriceFor(db, "ollama", "ollama-cloud/ergo")).toMatchObject({ input: { lo: 1.1 }, output: { lo: 3.3 } });
    // 1M in at $1.10 + 100k out at $3.30 = $1.43.
    expect((await costRows(earlier)).map((c) => [c.basis, c.costMicros])).toEqual([["list_estimate", 1_430_000]]);
    expect((await db.select({ c: runs.costCheck }).from(runs).where(eq(runs.id, earlier)))[0]!.c).toBe("ok");
  });

  it("costs the earlier runs once: a second pass adds no second cost row", async () => {
    const earlier = await unpricedRun("ollama-cloud/glm-5.4");
    const svc = service();
    await svc.ensure("ollama", "ollama-cloud/glm-5.4");
    await svc.ensure("ollama", "ollama-cloud/glm-5.4", { force: true });
    await svc.refreshAll();
    expect(await costRows(earlier)).toHaveLength(1);
  });

  it("reads the page once for many runs ending together", async () => {
    const svc = service();
    await Promise.all([svc.ensure("ollama", "ollama-cloud/ergo"), svc.ensure("ollama", "ollama-cloud/ergo"), svc.ensure("ollama", "ollama-cloud/glm-5.4")]);
    expect(reads).toBe(1);
  });

  it("starts the lookup at the run's start and finds the price waiting at its end", async () => {
    const [r] = await db.insert(runs).values({ companyId, model: "ollama-cloud/ergo", fundingSourceId: ollamaSource, startedAt: new Date(clock) }).returning();
    const svc = service();
    await svc.beforeRunEvent({ type: "run.started", runId: r!.id, model: "ollama-cloud/ergo" });
    await svc.beforeRunEvent({ type: "run.ended", runId: r!.id });
    expect((await rowFor("ergo"))!.status).toBe("applied");
    expect(reads).toBe(1);
  });

  it("does nothing for a model the built-in list prices, or on a subscription source", async () => {
    const svc = service();
    const priced = await unpricedRun("ollama-cloud/kimi-k3.1-pro");
    const sub = await unpricedRun("ollama-cloud/ergo", subscriptionSource);
    await svc.beforeRunEvent({ type: "run.ended", runId: priced });
    await svc.beforeRunEvent({ type: "run.ended", runId: sub });
    expect(reads).toBe(0);
    expect(await db.select().from(modelPrices)).toHaveLength(0);
  });

  it("stops waiting for a site that hangs, so a run's end is never held up", async () => {
    let asked!: () => void;
    const opened = new Promise<void>((resolve) => (asked = resolve));
    const svc = service({ lookupWaitMs: 30, fetchPage: () => (asked(), new Promise<string>(() => {})) });
    const id = await unpricedRun("ollama-cloud/ergo");
    // Returns only because the wait ran out: the page read never answers (the test's own time limit is the proof).
    await svc.beforeRunEvent({ type: "run.ended", runId: id });
    // The lookup may still be on its way to the page when the wait runs out.
    await opened;
    expect(await rowFor("ergo")).toBeUndefined();
  });

  it("prices a model the provider no longer lists as failed, with the reason, after the retries", async () => {
    const svc = service();
    const out = await svc.ensure("ollama", "ollama-cloud/no-such-model");
    expect(out.state).toBe("pending");
    expect((await rowFor("no-such-model"))!.lastError).toContain("does not list no-such-model");
  });
});

describe("when every lookup fails", () => {
  it("reads 'being looked up', retries at 1 minute, 10 minutes, 1 hour and 6 hours, then fails once and tells the CEO once", async () => {
    reach = false;
    const run = await unpricedRun("ollama-cloud/ergo");
    const svc = service();
    await svc.beforeRunEvent({ type: "run.ended", runId: run });
    let row = (await rowFor("ergo"))!;
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row.nextTryAt!.getTime()).toBe(clock + RETRY_DELAYS_MS[0]!);
    // Nobody is asked while it is being looked up.
    expect(await checkUnpricedRun(db, run)).toBeNull();
    expect(failures).toHaveLength(0);

    // Nothing is due yet: the retry waits for its time.
    expect(await svc.retryDue()).toBe(0);
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      clock = (await rowFor("ergo"))!.nextTryAt!.getTime();
      expect(await svc.retryDue()).toBe(1);
    }
    row = (await rowFor("ergo"))!;
    expect(row).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(row.lastError).toContain("could not be reached");
    expect(failures).toEqual([{ provider: "ollama", key: "ergo", reason: expect.stringContaining("could not be reached") }]);
    // Now the CEO's card carries the reason.
    const finding = await checkUnpricedRun(db, run);
    expect(finding!.question).toContain("Reason: ollama.com could not be reached (offline)");
    expect(finding!.question).not.toContain("add a price for the model");

    // The daily retry of a failed price raises no second card.
    clock += FAILED_RETRY_MS;
    expect(await svc.retryDue()).toBe(1);
    expect(failures).toHaveLength(1);
  });

  it("resumes pending work over the retained database and refreshes costs unattended for a week", async () => {
    const run = await unpricedRun("ollama-cloud/ergo");
    reach = false;
    await service().beforeRunEvent({ type: "run.ended", runId: run });
    const restarted = service();
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      clock = (await rowFor("ergo"))!.nextTryAt!.getTime();
      await restarted.tick();
    }
    expect(failures).toHaveLength(1);
    reach = true;
    clock = (await rowFor("ergo"))!.nextTryAt!.getTime();
    for (let day = 0; day < 7; day++, clock += FAILED_RETRY_MS) {
      await restarted.tick();
      expect((await rowFor("ergo"))!.lastCheckedAt!.getTime()).toBe(clock);
      expect((await costRows(run)).map((event) => event.costMicros)).toEqual([1_430_000]);
    }
    expect(await unpricedGoneReason(db, { fundingSourceId: ollamaSource, model: "ollama-cloud/ergo", sourceKind: "api_payg" })).toContain("has a price");
    expect(failures).toHaveLength(1);
  });

  it("delivers a committed failed lookup on the first tick after a restart", async () => {
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "failed", lastCheckedAt: new Date(clock), lastError: "offline", nextTryAt: new Date(clock + FAILED_RETRY_MS) });
    const restarted = service();
    await restarted.tick();
    await restarted.tick();
    expect(failures).toEqual([{ provider: "ollama", key: "ergo", reason: "offline" }]);
    expect((await rowFor("ergo"))!.failureToldAt).not.toBeNull();
  });

  it("retries a partial two-company delivery on the next tick without a new run", async () => {
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    await unpricedRun("ollama-cloud/ergo");
    const second = await unpricedRun("ollama-cloud/ergo");
    await db.update(runs).set({ companyId: other!.id }).where(eq(runs.id, second));
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "failed", lastCheckedAt: new Date(clock), lastError: "offline", nextTryAt: new Date(clock + FAILED_RETRY_MS) });
    const cards = new Set<string>();
    let unreachable = true;
    reach = false;
    const onFailed = async (failure: PriceFailure) => {
      const affected = await unpricedFindingsFor(db, failure, failure.reason);
      for (const finding of affected) {
        if (finding.companyId === other!.id && unreachable) continue;
        cards.add(unpricedModelKey(finding.fundingSourceId, finding.model, finding.companyId));
      }
      if (unreachable) throw new Error("the second delivery failed");
    };
    await modelPricesService(db, { fetchPage, now: () => new Date(clock), onFailed }).tick();
    expect(cards.size).toBe(1);
    expect((await rowFor("ergo"))!.failureToldAt).toBeNull();
    unreachable = false;
    await modelPricesService(db, { fetchPage, now: () => new Date(clock), onFailed }).tick();
    expect(cards.size).toBe(2);
    expect((await rowFor("ergo"))!.failureToldAt).not.toBeNull();
  });

  it("picks the price up by itself once the provider can be read again, and costs the earlier run", async () => {
    reach = false;
    const run = await unpricedRun("ollama-cloud/ergo");
    const svc = service();
    await svc.ensure("ollama", "ollama-cloud/ergo");
    reach = true;
    clock += RETRY_DELAYS_MS[0]!;
    await svc.retryDue();
    expect((await rowFor("ergo"))).toMatchObject({ status: "applied", attempts: 0, lastError: null });
    expect(await costRows(run)).toHaveLength(1);
    expect(await checkUnpricedRun(db, run)).toBeNull();
    expect(await unpricedGoneReason(db, { fundingSourceId: ollamaSource, model: "ollama-cloud/ergo", sourceKind: "api_payg" })).toBe("Boss Man now has a price for ollama-cloud/ergo");
  });

  it("goes straight to failed for a provider with no published price list, naming it", async () => {
    const [g] = await db.insert(fundingSources).values({ name: "Gateway", kind: "api_payg", provider: "gateway" }).returning();
    const svc = service();
    const out = await svc.ensure("gateway", "acme-large");
    expect(out.state).toBe("failed");
    expect(failures).toEqual([{ provider: "gateway", key: "acme-large", reason: "LLM gateway's prices depend on your contract, so there is no price list Boss Man can read" }]);
    expect(g).toBeTruthy();
    // A provider with no readable list and no contract pricing is not told its prices depend on a contract.
    await svc.ensure("synthetic", "acme-large");
    expect(failures.at(-1)!.reason).toBe("there is no price list Boss Man can read for Synthetic");
  });

  it("is picked up for a model that already has unpriced runs but no price row (runs from before this existed)", async () => {
    const run = await unpricedRun("ollama-cloud/ergo", ollamaSource, new Date(clock - 45 * 86_400_000));
    const svc = service();
    expect(await svc.sweepUnpriced()).toBe(1);
    expect(await service().sweepUnpriced()).toBe(0);
    expect((await costRows(run)).map((row) => row.costMicros)).toEqual([1_430_000]);
  });
});

describe("a price that moves by more than 2x", () => {
  it("checks cache write changes against both explicit and implicit rates", () => {
    const base = { input: { lo: 2, hi: 2 }, output: { lo: 10, hi: 10 } };
    expect(movedBeyondFactor(base, { input: 2, output: 10, cacheWrite: 5 })).toBe(false);
    expect(movedBeyondFactor(base, { input: 2, output: 10, cacheWrite: 6 })).toBe(true);
    expect(movedBeyondFactor({ ...base, cacheWrite: { lo: 6, hi: 6 } }, { input: 2, output: 10 })).toBe(true);
  });
  async function priceInUse(input: number, output: number) {
    await db.insert(modelPrices).values({ provider: "ollama", model: "kimi-k3.1-pro", status: "applied", inputPerM: input, outputPerM: output, cacheReadPerM: 0.2, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock - 86_400_000), lastCheckedAt: new Date(clock - 86_400_000) });
  }

  it("is held for the CEO, not applied; the old price keeps costing runs and the same figure raises nothing the next day", async () => {
    await priceInUse(0.8, 10); // the page now says $2 in: 2.5x
    const svc = service();
    await svc.refreshAll();
    let row = (await rowFor("kimi-k3.1-pro"))!;
    expect(row).toMatchObject({ status: "applied", inputPerM: 0.8, heldInputPerM: 2, heldOutputPerM: 10, heldSourceUrl: "https://ollama.com/pricing" });
    expect(held).toEqual([expect.objectContaining({ provider: "ollama", key: "kimi-k3.1-pro", previous: { input: 0.8, output: 10, cacheRead: 0.2, cacheWrite: 0 }, previousFrom: "last read price", proposed: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 } })]);
    expect(await fetchedPriceFor(db, "ollama", "kimi-k3.1-pro")).toMatchObject({ input: { lo: 0.8 } });
    // Seven daily reads of the same page: still one held card.
    for (let day = 0; day < 7; day++) {
      clock += 86_400_000;
      await svc.refreshAll();
    }
    expect(held).toHaveLength(1);
    row = (await rowFor("kimi-k3.1-pro"))!;
    expect(row.lastCheckedAt!.getTime()).toBe(clock);
    expect(row.inputPerM).toBe(0.8);
  });

  it("applies a move within 2x and records the new read time", async () => {
    await priceInUse(1.5, 9); // $2 in is 1.33x, $10 out is 1.11x
    await service().refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 2, outputPerM: 10, heldInputPerM: null });
    expect(held).toHaveLength(0);
  });

  it("holds a cache-only rise, remembers Keep, and holds a different cache-only fall", async () => {
    await priceInUse(2, 10);
    const svc = service();
    const originalPage = page;
    const withCacheRate = (rate: string) => originalPage.replace("kimi-k3.1-pro</a></td><td>$2.00</td><td>$0.20", `kimi-k3.1-pro</a></td><td>$2.00</td><td>${rate}`);
    page = withCacheRate("$2.00");
    await svc.refreshAll();
    const first = (await rowFor("kimi-k3.1-pro"))!;
    expect(first).toMatchObject({ cacheReadPerM: 0.2, heldCacheReadPerM: 2 });
    expect((await svc.decideHeld("ollama", first.model, "keep", first.heldProposalId!)).ok).toBe(true);
    await svc.refreshAll();
    expect(await rowFor(first.model)).toMatchObject({ cacheReadPerM: 0.2, heldProposalId: null });
    clock += 86_400_000;
    page = withCacheRate("$0.02");
    await svc.refreshAll();
    const second = (await rowFor(first.model))!;
    expect(second).toMatchObject({ cacheReadPerM: 0.2, heldCacheReadPerM: 0.02 });
    expect(second.heldProposalId).not.toBe(first.heldProposalId);
    expect((await svc.decideHeld("ollama", first.model, "apply", second.heldProposalId!)).ok).toBe(true);
    expect(await rowFor(first.model)).toMatchObject({ cacheReadPerM: 0.02, heldProposalId: null });
  });

  it("applies the held price when the CEO says so, and remembers a refusal so it is not held again", async () => {
    await priceInUse(0.8, 10);
    const svc = service();
    await svc.refreshAll();
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "keep", (await rowFor("kimi-k3.1-pro"))!.heldProposalId!)).ok).toBe(true);
    await svc.refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 0.8, heldInputPerM: null });
    expect(held).toHaveLength(1);

    // A different figure is held again; applying it puts it in use.
    page = page.replace("$2.00", "$4.00");
    clock += 120_000; // past the minute a read page is reused for
    await svc.refreshAll();
    expect(held).toHaveLength(2);
    const superseded = (await rowFor("kimi-k3.1-pro"))!.heldProposalId!;
    page = page.replace("$4.00", "$2.00");
    clock += 120_000;
    await svc.refreshAll();
    expect(await svc.listHeld()).toHaveLength(0);
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply", superseded)).ok).toBe(false);
    page = page.replace("$2.00", "$4.00");
    clock += 120_000;
    await svc.refreshAll();
    const current = (await rowFor("kimi-k3.1-pro"))!.heldProposalId!;
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply", superseded)).ok).toBe(false);
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply", current)).ok).toBe(true);
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 4, heldInputPerM: null });
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply", current)).ok).toBe(false);
  });

  it("holds a first read that is more than 2x away from the built-in list, and keeps using the built-in list", async () => {
    page = page.replace("$2.00", "$9.00");
    const svc = service();
    await svc.ensure("ollama", "ollama-cloud/kimi-k3.1-pro");
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ status: "held", inputPerM: null, heldInputPerM: 9 });
    expect(held[0]).toMatchObject({ previousFrom: "built-in list", previous: { input: 2, output: 10 } });
    expect(await fetchedPriceFor(db, "ollama", "ollama-cloud/kimi-k3.1-pro")).toBeNull();
    expect((await service().view("ollama")).prices).toEqual([
      expect.objectContaining({ input: 2, output: 10, sourceKind: "built-in list", lastCheckedAt: new Date(clock).toISOString() }),
    ]);
  });

  it("shows the built-in figures, not 'being looked up', while a first read is held and after it is refused", async () => {
    page = page.replace("$2.00", "$9.00");
    const svc = service();
    await svc.ensure("ollama", "ollama-cloud/kimi-k3.1-pro");
    const builtIn = { input: 2, output: 10, sourceKind: "built-in list", source: `Boss Man's built-in list, prices as of ${builtInReadOn("ollama")}` };
    expect((await svc.view("ollama")).prices).toEqual([expect.objectContaining({ ...builtIn, status: "held", held: expect.objectContaining({ input: 9 }) })]);
    await svc.decideHeld("ollama", "kimi-k3.1-pro", "keep", (await rowFor("kimi-k3.1-pro"))!.heldProposalId!);
    expect((await svc.view("ollama")).prices).toEqual([expect.objectContaining({ ...builtIn, held: null })]);
  });

  it("tells the CEO again at the next read when nobody could be told, and not after they have been", async () => {
    await priceInUse(0.8, 10);
    tellings = [new Error("database is busy"), false, true];
    const svc = service();
    for (let day = 0; day < 5; day++) {
      await svc.refreshAll();
      clock += 86_400_000;
    }
    expect(held).toHaveLength(3);
    expect((await rowFor("kimi-k3.1-pro"))!.heldToldAt).not.toBeNull();
  });
});

describe("re-costing earlier runs", () => {
  const price = () => db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock), lastCheckedAt: new Date(clock) });
  const only = { provider: "ollama", key: "ergo" };

  it("spends a limit only on runs of that model that can be costed", async () => {
    await price();
    const earlier = (hours: number) => new Date(clock - hours * 3_600_000);
    await unpricedRun("ollama-cloud/glm-5.4", ollamaSource, earlier(9));
    const noTokens = await unpricedRun("ollama-cloud/ergo", ollamaSource, earlier(8));
    await db.update(runs).set({ inputTokens: 0, outputTokens: 0 }).where(eq(runs.id, noTokens));
    const hasCost = await unpricedRun("ollama-cloud/ergo", ollamaSource, earlier(7));
    await db.insert(costEvents).values({ runId: hasCost, fundingSourceId: ollamaSource, companyId, costMicros: 5 });
    const target = await unpricedRun("ollama-cloud/ergo", ollamaSource, earlier(6));
    expect((await repriceUnpricedRuns(db, { only, limit: 1 })).runs.map((r) => r.runId)).toEqual([target]);
  });

  it("writes one cost row when two passes overlap", async () => {
    await price();
    const run = await unpricedRun("ollama-cloud/ergo");
    await Promise.all([repriceUnpricedRuns(db, { only }), repriceUnpricedRuns(db, { only })]);
    expect(await costRows(run)).toHaveLength(1);
  });

  it("settles a run on a free model with no cost row, so it is not looked at again", async () => {
    const [o] = await db.insert(fundingSources).values({ name: "Router", kind: "api_payg", provider: "openrouter" }).returning();
    const run = await unpricedRun("acme/tiny:free", o!.id);
    const svc = service();
    await svc.ensure("openrouter", "acme/tiny:free");
    expect(await costRows(run)).toHaveLength(0);
    expect((await db.select({ c: runs.costCheck }).from(runs).where(eq(runs.id, run)))[0]!.c).toBe("ok");
    expect(await checkUnpricedRun(db, run)).toBeNull();
    expect((await repriceUnpricedRuns(db, { only: { provider: "openrouter", key: "acme/tiny:free" } })).runs).toEqual([]);
  });
});

describe("the daily read", () => {
  it.each(["offline", "missing"] as const)("records the first built-in price check when the list is %s", async (failure) => {
    const runId = await unpricedRun("ollama-cloud/kimi-k3.1-pro");
    await db.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, runId));
    const originalPage = page;
    if (failure === "offline") reach = false;
    else page = page.split("\n").filter((line) => !line.includes("kimi-k3.1-pro")).join("\n");
    await service().refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({
      lastCheckedAt: new Date(clock),
      lastError: expect.stringContaining(failure === "offline" ? "could not be reached" : "does not list"),
      inputPerM: null,
      fetchedAt: null,
    });
    expect(await fetchedPriceFor(db, "ollama", "ollama-cloud/kimi-k3.1-pro")).toBeNull();
    expect(standardCostMicros("ollama-cloud/kimi-k3.1-pro", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, "ollama")).toBe(2_000_000);
    clock += 86_400_000;
    reach = true;
    page = originalPage;
    await service().refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ lastCheckedAt: new Date(clock), lastError: null, inputPerM: 2 });
  });

  it("reaches model checks and recipient companies past 2,000 distinct recorded models", async () => {
    const [other] = await db.insert(fundingSources).values({ name: "Anthropic", provider: "anthropic", kind: "api_payg" }).returning();
    for (let first = 0; first < 2_001; first += 250) {
      await db.insert(runs).values(Array.from({ length: Math.min(250, 2_001 - first) }, (_, index) => ({
        companyId, fundingSourceId: other!.id, model: `other-${first + index}`, startedAt: new Date(clock),
      })));
    }
    const [recipient] = await db.insert(companies).values({ id: "ffffffff-ffff-4fff-bfff-ffffffffffff", name: "Recipient" }).returning();
    await db.insert(runs).values({ companyId: recipient!.id, fundingSourceId: ollamaSource, model: "ollama-cloud/kimi-k3.1-pro", startedAt: new Date(clock) });
    await service().refreshAll(new Set(["ollama"]));
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 2, lastCheckedAt: new Date(clock) });
    expect(await companiesUsingPrice(db, { provider: "ollama" })).toEqual([recipient!.id]);
  });

  it("records when each price was last checked, and runs again only after a day (a restart does not reset it)", async () => {
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, cacheReadPerM: 0.033, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock - 5 * 86_400_000), lastCheckedAt: new Date(clock - 5 * 86_400_000) });
    expect(await service().refreshIfDue()).toBe(true);
    expect((await rowFor("ergo"))!.lastCheckedAt!.getTime()).toBe(clock);
    expect((await db.select().from(modelPrices).where(eq(modelPrices.model, "ergo")))[0]!.fetchedAt!.getTime()).toBe(clock - 5 * 86_400_000);
    const stored = await db.query.settings.findFirst({ where: (s, { eq: e }) => e(s.key, PRICE_REFRESH_KEY) });
    expect(stored!.value).toMatchObject({ unread: {} });
    // A restarted server is a new service object over the same database.
    clock += 23 * 3_600_000;
    expect(await service().refreshIfDue()).toBe(false);
    clock += 2 * 3_600_000;
    expect(await service().refreshIfDue()).toBe(true);
  });

  it("keeps a price when the provider cannot be read, says why, and tries again within the hour", async () => {
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock - 86_400_000), lastCheckedAt: new Date(clock - 86_400_000) });
    reach = false;
    const svc = service();
    expect(await svc.refreshIfDue()).toBe(true);
    expect(await rowFor("ergo")).toMatchObject({ inputPerM: 1.1, status: "applied", lastError: expect.stringContaining("could not be reached") });
    clock += 30 * 60_000;
    expect(await svc.refreshIfDue()).toBe(false);
    clock += 31 * 60_000;
    reach = true;
    expect(await svc.refreshIfDue()).toBe(true);
    expect((await rowFor("ergo"))!.lastError).toBeNull();
  });

  it("says each source's own reason when a price is not found at the daily read", async () => {
    const fetchedAt = new Date(clock);
    await db.insert(modelPrices).values([
      { provider: "ollama", model: "gone-model", status: "applied", inputPerM: 1, outputPerM: 2, fetchedAt: new Date(clock) },
      { provider: "anthropic", model: "opus-5-5", status: "applied", inputPerM: 1, outputPerM: 2, fetchedAt: new Date(clock) },
    ]);
    const other = JSON.stringify(Object.fromEntries(["a", "b", "c", "d"].map((m) => [`claude-other-${m}`, { litellm_provider: "anthropic", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 }])));
    clock += 86_400_000;
    await service({
      fetchPage: async (url) => {
        if (url === "https://ollama.com/pricing") return page;
        if (url.startsWith("https://platform.claude.com/")) throw new PriceSourceError("platform.claude.com did not answer within 10 seconds");
        return other;
      },
    }).refreshAll();
    expect((await rowFor("gone-model"))!.lastError).toBe("ollama.com/pricing does not list gone-model");
    expect(await rowFor("gone-model")).toMatchObject({ lastCheckedAt: new Date(clock), fetchedAt, inputPerM: 1 });
    clock += 86_400_000;
    await service({ fetchPage: async () => { throw new Error("unreachable"); } }).refreshAll(new Set(["ollama"]));
    expect(await rowFor("gone-model")).toMatchObject({ lastCheckedAt: new Date(clock), fetchedAt, inputPerM: 1, lastError: "unreachable" });
    const [anthropic] = await db.select().from(modelPrices).where(eq(modelPrices.provider, "anthropic"));
    expect(anthropic!.lastError).toBe("platform.claude.com did not answer within 10 seconds; github.com/BerriAI/litellm does not list opus-5-5");
  });

  it("reports a list unreadable for a day until someone has been told, and forgets it once it is read", async () => {
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock), lastCheckedAt: new Date(clock) });
    reach = false;
    const svc = service();
    const since = clock;
    tellings = [false];
    const hours = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await svc.refreshIfDue();
        clock += 3_600_000;
      }
    };
    await hours(24);
    expect(unread).toHaveLength(0);
    await hours(30);
    // The first telling reached nobody, so there is a second, and no third.
    expect(unread).toHaveLength(2);
    expect(unread[0]).toEqual({ provider: "ollama", reason: expect.stringContaining("could not be reached"), since: new Date(since) });
    reach = true;
    await hours(1);
    const stored = await db.query.settings.findFirst({ where: (s, { eq: e }) => e(s.key, PRICE_REFRESH_KEY) });
    expect(stored!.value).toMatchObject({ unread: {} });
  });

  it("gives a model used in the last 30 days a stored price with its source, even when the built-in list prices it", async () => {
    await unpricedRun("ollama-cloud/kimi-k3.1-pro");
    await service().refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ status: "applied", inputPerM: 2, outputPerM: 10, sourceUrl: "https://ollama.com/pricing" });
  });
});

it("costs an explicitly regional Bedrock foundation model and leaves an inference profile unpriced", async () => {
  const region = "us-east-1";
  const model = `arn:aws:bedrock:${region}::foundation-model/amazon.nova-micro-v1:0`;
  const profile = `arn:aws:bedrock:${region}:123456789012:inference-profile/us.amazon.nova-micro-v1:0`;
  const [source] = await db.insert(fundingSources).values({ name: "Bedrock", kind: "api_payg", provider: "bedrock" }).returning();
  const regionalRun = await unpricedRun(model, source!.id);
  const contractRun = await unpricedRun(profile, source!.id, new Date(clock - 120 * 86_400_000));
  const attrs = { regionCode: region, servicecode: "AmazonBedrock", model: "Nova Micro", feature: "On-demand Inference" };
  const product = (name: string, inferenceType: string) => ({ attributes: { ...attrs, inferenceType, usagetype: `USE1-NovaMicro-${name}` } });
  const term = (usd: string) => ({ term: { priceDimensions: { rate: { unit: "1K tokens", beginRange: "0", endRange: "Inf", pricePerUnit: { USD: usd } } } } });
  const url = "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json";
  expect(sourcesFor("bedrock", model)[0]?.url).toBe(url);
  const svc = service({ fetchPage: async (requested) => {
    expect(requested).toBe(url);
    return JSON.stringify({
      products: {
        in: product("input-tokens", "Input tokens"), out: product("output-tokens", "Output tokens"),
        read: product("cache-read-input-token-count", "Prompt cache read input tokens"),
        write: product("cache-write-input-token-count", "Prompt cache write input tokens"),
        cross: product("input-tokens-cross-region", "Input tokens"),
      },
      terms: { OnDemand: { in: term("0.000035"), out: term("0.00014"), read: term("0.00000875"), write: term("0"), cross: term("0.001") } },
    });
  } });
  await svc.sweepUnpriced();
  expect((await costRows(regionalRun)).map((row) => row.costMicros)).toEqual([49_000]);
  expect(await costRows(contractRun)).toEqual([]);
  expect(failures).toContainEqual(expect.objectContaining({ provider: "bedrock", key: profile }));
  expect(await unpricedFindingsFor(db, { provider: "bedrock", key: profile }, "no regional rate")).toHaveLength(1);
  expect(await svc.view("bedrock")).toMatchObject({ prices: expect.arrayContaining([expect.objectContaining({ model, input: expect.closeTo(0.035, 6), output: expect.closeTo(0.14, 6) })]) });
});

describe("the cost check uses the fetched price", () => {
  it("judges a run against the price just read (a model the built-in list did not know)", async () => {
    await service().ensure("ollama", "ollama-cloud/ergo");
    const [r] = await db.insert(runs).values({ companyId, model: "ollama-cloud/ergo", fundingSourceId: ollamaSource, startedAt: new Date(clock), endedAt: new Date(clock), inputTokens: 1_000_000, outputTokens: 100_000 }).returning();
    await db.insert(costEvents).values({ runId: r!.id, fundingSourceId: ollamaSource, companyId, costMicros: 1_430_000 });
    expect(await checkEndedRun(db, r!.id)).toBeNull();
    expect((await db.select({ c: runs.costCheck }).from(runs).where(eq(runs.id, r!.id)))[0]!.c).toBe("ok");
  });
});
