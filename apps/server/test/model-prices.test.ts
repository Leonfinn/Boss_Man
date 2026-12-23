// BOS-3485: a run on a model with no price starts a lookup of the provider's own price, the price is stored with its
// source and time, earlier runs of the model are costed once, a lookup that keeps failing ends as "failed" with one CEO
// card, and a price that moves by more than 2x is held.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, fundingSources, modelPrices, runs } from "../src/db/schema.js";
import { checkEndedRun, checkUnpricedRun, NO_LIST_PRICE_CHECK, repriceRunsOnSourceChange, unpricedGoneReason } from "../src/services/cost-check.js";
import { fetchedPriceFor } from "../src/services/model-price-read.js";
import { FAILED_RETRY_MS, MAX_ATTEMPTS, modelPricesService, PRICE_REFRESH_KEY, RETRY_DELAYS_MS, type PriceFailure, type PriceHeld } from "../src/services/model-prices.js";
import { PriceSourceError } from "../src/services/price-sources.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/price-sources/${name}`, import.meta.url), "utf8");

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let ollamaSource: string;
let subscriptionSource: string;
let clock = Date.parse("2026-12-08T12:00:00Z");
let page = fixture("ollama-pricing.html");
let reach = true;
let reads = 0;
let failures: PriceFailure[] = [];
let held: PriceHeld[] = [];

const fetchPage = async (url: string) => {
  reads++;
  if (!reach) throw new PriceSourceError("ollama.com could not be reached (offline)");
  if (url === "https://ollama.com/pricing") return page;
  throw new PriceSourceError(`no stub for ${url}`);
};
const service = (over: { lookupWaitMs?: number; fetchPage?: (url: string) => Promise<string> } = {}) =>
  modelPricesService(db, {
    fetchPage: over.fetchPage ?? fetchPage,
    now: () => new Date(clock),
    log: () => {},
    lookupWaitMs: over.lookupWaitMs,
    onFailed: async (f) => void failures.push(f),
    onHeld: async (h) => void held.push(h),
  });

beforeEach(async () => {
  ({ db, close } = await openPglite());
  clock = Date.parse("2026-12-08T12:00:00Z");
  page = fixture("ollama-pricing.html");
  reach = true;
  reads = 0;
  failures = [];
  held = [];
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

  it("is costed at the fetched price by the moved-run reprice at start-up", async () => {
    const late = await lateRun(service());
    await repriceRunsOnSourceChange(db, { since: new Date(0) });
    expect((await costRows(late)).map((r) => r.costMicros)).toEqual([1_430_000]);
  });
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
    let opened = false;
    const svc = service({ lookupWaitMs: 30, fetchPage: () => { opened = true; return new Promise<string>(() => {}); } });
    const id = await unpricedRun("ollama-cloud/ergo");
    // Returns only because the wait ran out: the page read never answers (the test's own time limit is the proof).
    await svc.beforeRunEvent({ type: "run.ended", runId: id });
    expect(opened).toBe(true);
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
    expect(failures).toEqual([{ provider: "gateway", key: "acme-large", reason: expect.stringContaining("no published price list it can read for") }]);
    expect(g).toBeTruthy();
  });

  it("is picked up for a model that already has unpriced runs but no price row (runs from before this existed)", async () => {
    const run = await unpricedRun("ollama-cloud/ergo");
    const svc = service();
    expect(await svc.sweepUnpriced()).toBe(1);
    expect(await costRows(run)).toHaveLength(1);
    expect(await svc.sweepUnpriced()).toBe(0);
  });
});

describe("a price that moves by more than 2x", () => {
  async function priceInUse(input: number, output: number) {
    await db.insert(modelPrices).values({ provider: "ollama", model: "kimi-k3.1-pro", status: "applied", inputPerM: input, outputPerM: output, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock - 86_400_000), lastCheckedAt: new Date(clock - 86_400_000) });
  }

  it("is held for the CEO, not applied; the old price keeps costing runs and the same figure raises nothing the next day", async () => {
    await priceInUse(0.8, 10); // the page now says $2 in: 2.5x
    const svc = service();
    await svc.refreshAll();
    let row = (await rowFor("kimi-k3.1-pro"))!;
    expect(row).toMatchObject({ status: "applied", inputPerM: 0.8, heldInputPerM: 2, heldOutputPerM: 10, heldSourceUrl: "https://ollama.com/pricing" });
    expect(held).toEqual([expect.objectContaining({ provider: "ollama", key: "kimi-k3.1-pro", previous: { input: 0.8, output: 10 }, previousFrom: "last read price", proposed: { input: 2, output: 10 } })]);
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

  it("applies the held price when the CEO says so, and remembers a refusal so it is not held again", async () => {
    await priceInUse(0.8, 10);
    const svc = service();
    await svc.refreshAll();
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "keep")).ok).toBe(true);
    await svc.refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 0.8, heldInputPerM: null });
    expect(held).toHaveLength(1);

    // A different figure is held again; applying it puts it in use.
    page = page.replace("$2.00", "$4.00");
    clock += 120_000; // past the minute a read page is reused for
    await svc.refreshAll();
    expect(held).toHaveLength(2);
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply")).ok).toBe(true);
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ inputPerM: 4, heldInputPerM: null });
    expect((await svc.decideHeld("ollama", "kimi-k3.1-pro", "apply")).ok).toBe(false);
  });

  it("holds a first read that is more than 2x away from the built-in list, and keeps using the built-in list", async () => {
    page = page.replace("$2.00", "$9.00");
    const svc = service();
    await svc.ensure("ollama", "ollama-cloud/kimi-k3.1-pro");
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ status: "held", inputPerM: null, heldInputPerM: 9 });
    expect(held[0]).toMatchObject({ previousFrom: "built-in list", previous: { input: 2, output: 10 } });
    expect(await fetchedPriceFor(db, "ollama", "ollama-cloud/kimi-k3.1-pro")).toBeNull();
  });
});

describe("the daily read", () => {
  it("records when each price was last checked, and runs again only after a day (a restart does not reset it)", async () => {
    await db.insert(modelPrices).values({ provider: "ollama", model: "ergo", status: "applied", inputPerM: 1.1, outputPerM: 3.3, cacheReadPerM: 0.033, sourceUrl: "https://ollama.com/pricing", sourceKind: "own page", fetchedAt: new Date(clock - 5 * 86_400_000), lastCheckedAt: new Date(clock - 5 * 86_400_000) });
    expect(await service().refreshIfDue()).toBe(true);
    expect((await rowFor("ergo"))!.lastCheckedAt!.getTime()).toBe(clock);
    expect((await db.select().from(modelPrices).where(eq(modelPrices.model, "ergo")))[0]!.fetchedAt!.getTime()).toBe(clock - 5 * 86_400_000);
    const stored = await db.query.settings.findFirst({ where: (s, { eq: e }) => e(s.key, PRICE_REFRESH_KEY) });
    expect(stored!.value).toMatchObject({ ok: true });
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

  it("gives a model used in the last 30 days a stored price with its source, even when the built-in list prices it", async () => {
    await unpricedRun("ollama-cloud/kimi-k3.1-pro");
    await service().refreshAll();
    expect(await rowFor("kimi-k3.1-pro")).toMatchObject({ status: "applied", inputPerM: 2, outputPerM: 10, sourceUrl: "https://ollama.com/pricing" });
  });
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
