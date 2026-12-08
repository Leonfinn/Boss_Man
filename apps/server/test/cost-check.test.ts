// BOS-1866: the cost sanity check compares a run's recorded cost with its tokens at list price when it ends.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, projects, runs, tickets } from "../src/db/schema.js";
import { and as andOp, gte } from "drizzle-orm";
import { backInBandReason, BACK_IN_BAND_RUNS, checkEndedRun, costCheckKey, coverageFromRows, listFlaggedRuns, NO_LIST_PRICE_CHECK, pricedCoverage, raiseCostAlert, summarizeCostChecks } from "../src/services/cost-check.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let sourceId: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [s] = await db.insert(fundingSources).values({ name: "Src", kind: "api_payg", provider: "anthropic" }).returning();
  sourceId = s!.id;
});
afterEach(async () => {
  await close();
});

/** A run of claude-sonnet-5-5 ($2 in, $10 out per million) with 1M in and 100k out: list price $3.00. */
async function endedRun(costMicros: number, model = "claude-sonnet-5-5", endedAt = new Date()) {
  const [r] = await db.insert(runs).values({ companyId, model, startedAt: endedAt, endedAt, inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 }).returning();
  if (costMicros > 0) await db.insert(costEvents).values({ runId: r!.id, fundingSourceId: sourceId, companyId, costMicros });
  return r!.id;
}
const stored = async (id: string) => (await db.select({ c: runs.costCheck }).from(runs).where(eq(runs.id, id)))[0]!.c;

describe("checkEndedRun", () => {
  it("marks a run whose cost matches its tokens as ok and raises nothing", async () => {
    const id = await endedRun(3_000_000);
    expect(await checkEndedRun(db, id)).toBeNull();
    expect(await stored(id)).toBe("ok");
  });

  it("flags a cost about 8x the list price (the BOS-1857 shape) and returns the CEO alert", async () => {
    const id = await endedRun(24_000_000);
    const alert = await checkEndedRun(db, id);
    expect(await stored(id)).toBe("out_of_band");
    expect(alert).toMatchObject({ companyId });
    expect(alert!.question).toContain("$24.00 recorded");
  });

  it("flags a cost far below the list price", async () => {
    const id = await endedRun(300_000);
    expect(await checkEndedRun(db, id)).not.toBeNull();
    expect(await stored(id)).toBe("out_of_band");
  });

  it("skips and names a model with no list price, and a run with no recorded cost, without flagging", async () => {
    const unknown = await endedRun(24_000_000, "qwen3:8b");
    const free = await endedRun(0);
    expect(await checkEndedRun(db, unknown)).toBeNull();
    expect(await checkEndedRun(db, free)).toBeNull();
    expect(await stored(unknown)).toBe("skipped:no_list_price");
    expect(await stored(free)).toBe("skipped:no_recorded_cost");
    const sum = await summarizeCostChecks(db, eq(runs.companyId, companyId));
    expect(sum.outOfBand).toBe(0);
    expect(sum.skipped).toEqual(expect.arrayContaining([{ model: "qwen3:8b", reason: "no list price known for the model", runs: 1 }]));
  });

  it("counts out-of-band runs for the panel", async () => {
    await checkEndedRun(db, await endedRun(3_000_000));
    await checkEndedRun(db, await endedRun(30_000_000));
    expect(await summarizeCostChecks(db, eq(runs.companyId, companyId))).toMatchObject({ outOfBand: 1, checked: 2 });
  });
});

describe("the CEO alert", () => {
  it("is raised for the CEO tier with one key per company and a self-clearing condition", async () => {
    const raised: Array<Record<string, unknown>> = [];
    await raiseCostAlert(async (i) => void raised.push(i), { companyId, question: "q" });
    expect(raised[0]).toMatchObject({ kind: "cost_out_of_band", from: "ceo", dedupeKey: `cost-out-of-band:${companyId}`, clearWhen: [{ kind: "costBackInBand", companyId }] });
    expect(clearWhenOf({ clearWhen: raised[0]!.clearWhen })).toEqual([{ kind: "costBackInBand", companyId }]);
  });

  it("closes only once the latest checked runs are all in band and the newest ended after the card", async () => {
    const t0 = new Date("2026-11-19T10:00:00Z");
    const cardAt = new Date(t0.getTime() + 60_000);
    const bad = await endedRun(30_000_000, "claude-sonnet-5-5", t0);
    await checkEndedRun(db, bad);
    expect(await backInBandReason(db, companyId, cardAt)).toBeNull();
    for (let i = 0; i < BACK_IN_BAND_RUNS; i++) {
      const id = await endedRun(3_000_000, "claude-sonnet-5-5", new Date(cardAt.getTime() + (i + 1) * 60_000));
      await checkEndedRun(db, id);
      // Until the fifth, the bad run is still among the latest five.
      if (i < BACK_IN_BAND_RUNS - 1) expect(await backInBandReason(db, companyId, cardAt)).toBeNull();
    }
    expect(await backInBandReason(db, companyId, cardAt)).toMatch(/in line/);
  });
});

describe("costCheckKey: one alert key per company", () => {
  it("names the company in the key", () => {
    expect(costCheckKey("8a5f1c2e-0000-4000-8000-000000000001")).toBe("cost-out-of-band:8a5f1c2e-0000-4000-8000-000000000001");
  });

  it("keeps the id exactly as given, so two companies never share a key", () => {
    expect(costCheckKey("example-co")).toBe("cost-out-of-band:example-co");
    expect(costCheckKey("")).toBe("cost-out-of-band:");
    expect(costCheckKey("example-co")).not.toBe(costCheckKey("example-co-2"));
  });
});

// BOS-3208: the flagged runs could not be read before; they are now listable with agent, ticket, model and cost.
describe("listFlaggedRuns", () => {
  it("lists only out-of-band runs, newest first, with agent, ticket, model and recorded cost", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Moony", role: "worker", agentKind: "claude" }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Site" }).returning();
    const [ticket] = await db.insert(tickets).values({ companyId, projectId: project!.id, title: "Work", number: 42 }).returning();
    await db.update(companies).set({ ticketPrefix: "DEV" }).where(eq(companies.id, companyId));
    const flagged = await endedRun(24_000_000, "claude-sonnet-5-5", new Date("2026-11-20T10:00:00Z"));
    await db.update(runs).set({ agentId: agent!.id, ticketId: ticket!.id }).where(eq(runs.id, flagged));
    await checkEndedRun(db, flagged); // out of band
    const ok = await endedRun(3_000_000, "claude-sonnet-5-5", new Date("2026-11-21T10:00:00Z"));
    await checkEndedRun(db, ok); // in band: left out
    const skim = await endedRun(24_000_000, "qwen3:8b", new Date("2026-11-22T10:00:00Z"));
    await checkEndedRun(db, skim); // skipped: no list price, left out

    const rows = await listFlaggedRuns(db, eq(runs.companyId, companyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: flagged, agent: "Moony", ticket: "DEV-42", model: "claude-sonnet-5-5", recordedMicros: 24_000_000 });
  });
});

describe("pricedCoverage (BOS-3381)", () => {
  it("splits runs by their stored check into priced and unpriced, and names the unpriced models with their tokens", async () => {
    const priced = await endedRun(0, "claude-sonnet-5-5");
    await db.update(runs).set({ costCheck: "ok", inputTokens: 1000, outputTokens: 10 }).where(eq(runs.id, priced));
    const unpricedA = await endedRun(0, "kimi-k3.1-pro");
    await db.update(runs).set({ costCheck: NO_LIST_PRICE_CHECK, inputTokens: 2000, outputTokens: 20 }).where(eq(runs.id, unpricedA));
    const unpricedB = await endedRun(0, "kimi-k3.1-pro");
    await db.update(runs).set({ costCheck: NO_LIST_PRICE_CHECK, inputTokens: 500, outputTokens: 5 }).where(eq(runs.id, unpricedB));
    const c = await pricedCoverage(db, eq(runs.companyId, companyId));
    expect(c.runs).toBe(3);
    expect(c.pricedRuns).toBe(1);
    expect(c.unpricedRuns).toBe(2);
    expect(c.unpricedModels).toEqual(["kimi-k3.1-pro"]);
    expect(c.unpricedTokens).toBe(2525);
  });

  it("coverageFromRows is the same rule, from rows already grouped (the Agents page's one query)", () => {
    const c = coverageFromRows([
      { model: "opus", check: "ok", n: 2, tokens: 10 },
      { model: "kimi", check: NO_LIST_PRICE_CHECK, n: 3, tokens: 900 },
      { model: "kimi", check: NO_LIST_PRICE_CHECK, n: 1, tokens: 100 },
    ]);
    expect(c).toEqual({ runs: 6, pricedRuns: 2, unpricedRuns: 4, unpricedModels: ["kimi"], unpricedTokens: 1000 });
  });

  it("a run with no check yet counts in runs but in neither split", async () => {
    await endedRun(0, "claude-sonnet-5-5"); // costCheck stays null (still running / unchecked)
    const c = await pricedCoverage(db, andOp(gte(runs.startedAt, new Date(0))));
    expect(c).toMatchObject({ runs: 1, pricedRuns: 0, unpricedRuns: 0 });
  });
});
