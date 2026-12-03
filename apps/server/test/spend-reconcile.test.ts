// BOS-3207: a month's recorded cost against the same runs' tokens at list price, so an over-recorded figure (BOS-3205:
// November's plan use was about 3 times too high) cannot drift unseen between the per-run checks (BOS-1866).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, runs } from "../src/db/schema.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { ALERT_KINDS } from "../src/services/alert-kinds.js";
import { monthsToCheck, reconcileClosedReason, reconcileMonths, reconcilePeriod, reconcileSweep, type ReconcileMonth } from "../src/services/spend-reconcile.js";
import { listPriceFor, RECONCILE_BAND } from "@boss-man/shared";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let sourceId: string;
let ceoId: string;
let workerId: string;

const NOW = new Date("2026-11-21T12:00:00Z");

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [s] = await db.insert(fundingSources).values({ name: "Max", kind: "subscription", provider: "anthropic" }).returning();
  sourceId = s!.id;
  const [ceo] = await db.insert(agents).values({ companyId, name: "Marlow", role: "ceo", agentKind: "claude" }).returning();
  ceoId = ceo!.id;
  const [worker] = await db.insert(agents).values({ companyId, name: "Ivy", role: "worker", agentKind: "claude" }).returning();
  workerId = worker!.id;
});
afterEach(async () => {
  await close();
});

/** A claude-sonnet-5-5 run (1M in, 100k out) whose tokens price at exactly $3.00, recorded at `recordedMicros`. */
async function run(agentId: string, recordedMicros: number, startedAt: Date, model = "claude-sonnet-5-5") {
  // The cost check stores this when a run ends (BOS-1866/3208): a priced model "ok", a model with no list price
  // "skipped:no_list_price". Set it here as production does, so the unpriced rule (pricedCoverage) reads the truth.
  const costCheck = listPriceFor(model) ? "ok" : "skipped:no_list_price";
  const [r] = await db.insert(runs).values({ companyId, agentId, model, costCheck, startedAt, endedAt: startedAt, inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 0, cachedWriteTokens: 0 }).returning();
  if (recordedMicros > 0) await db.insert(costEvents).values({ companyId, runId: r!.id, agentId, fundingSourceId: sourceId, costMicros: recordedMicros, occurredAt: startedAt });
  return r!.id;
}

const monthOf = (months: ReconcileMonth[], month: string) => months.find((m) => m.month === month)!;

describe("reconcileMonths", () => {
  it("flags a month where one agent's recorded cost is 7x its tokens, naming that agent and month", async () => {
    // The CEO's runs: $21 recorded where the tokens price at $3 (the BOS-1857 shape, 7x).
    for (let i = 0; i < 3; i++) await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    // The worker's runs are in band.
    await run(workerId, 3_000_000, new Date("2026-11-05T11:00:00Z"));
    const months = await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW });
    const nov = monthOf(months, "2026-11");
    expect(nov.flagged).toBe(true);
    expect(nov.unpriced).toBe(false);
    expect(nov.agents.find((a) => a.agent === "Marlow")!.flagged).toBe(true);
    expect(nov.agents.find((a) => a.agent === "Marlow")!.ratio).toBeCloseTo(7);
    expect(nov.agents.find((a) => a.agent === "Marlow")!.agentId).toBe(ceoId);
    expect(nov.agents.find((a) => a.agent === "Ivy")!.flagged).toBe(false);
    // $66 recorded against $12 at list price: 5.5x for the month overall.
    expect(nov.recordedMicros).toBe(66_000_000);
    expect(nov.pricedMicros).toBe(12_000_000);
  });

  it("raises nothing for a month inside 0.4 to 1.5", async () => {
    for (let i = 0; i < 3; i++) await run(ceoId, 3_000_000, new Date("2026-11-05T10:00:00Z"));
    const months = await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW });
    expect(monthOf(months, "2026-11").flagged).toBe(false);
    expect(RECONCILE_BAND).toEqual({ lo: 0.4, hi: 1.5 });
  });

  it("flags a month recorded far below its tokens, and leaves a model with no list price unflagged but named", async () => {
    await run(workerId, 300_000, new Date("2026-11-05T10:00:00Z"));
    const low = await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW });
    expect(monthOf(low, "2026-11").flagged).toBe(true);

    await db.delete(costEvents);
    await run(workerId, 9_000_000, new Date("2026-11-06T10:00:00Z"), "qwen3:8b");
    const unknown = await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW });
    expect(monthOf(unknown, "2026-11").unpriced).toBe(true);
    expect(monthOf(unknown, "2026-11").flagged).toBe(false);
  });

  it("splits by UTC month and leaves out another company's spend", async () => {
    await run(ceoId, 3_000_000, new Date("2026-10-05T10:00:00Z"));
    await run(ceoId, 3_000_000, new Date("2026-11-05T10:00:00Z"));
    const [other] = await db.insert(companies).values({ name: "Other" }).returning();
    const [otherRun] = await db.insert(runs).values({ companyId: other!.id, agentId: ceoId, model: "claude-sonnet-5-5", startedAt: new Date("2026-11-05T10:00:00Z"), inputTokens: 1_000_000, outputTokens: 0 }).returning();
    await db.insert(costEvents).values({ companyId: other!.id, runId: otherRun!.id, fundingSourceId: sourceId, costMicros: 99_000_000, occurredAt: new Date("2026-11-05T10:00:00Z") });
    const months = await reconcileMonths(db, companyId, { since: new Date("2026-09-01T00:00:00Z"), until: NOW });
    expect(months.map((m) => m.month)).toEqual(["2026-11", "2026-10"]);
    expect(monthOf(months, "2026-11").recordedMicros).toBe(3_000_000);
    expect(monthOf(months, "2026-11").flagged).toBe(false);
  });

  it("leaves a cost row with no run out of the ratio, so a deleted run does not flag the month", async () => {
    // One healthy run in band, plus a cost row whose run was deleted (runId null): its tokens are gone, so it must not
    // count as recorded or the month would look 7x too high (BOS-3207 round 3).
    await run(ceoId, 3_000_000, new Date("2026-11-05T10:00:00Z"));
    await db.insert(costEvents).values({ companyId, runId: null, agentId: ceoId, fundingSourceId: sourceId, costMicros: 18_000_000, occurredAt: new Date("2026-11-05T10:00:00Z") });
    const months = await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW });
    const nov = monthOf(months, "2026-11");
    expect(nov.recordedMicros).toBe(3_000_000);
    expect(nov.pricedMicros).toBe(3_000_000);
    expect(nov.notTiedToRunMicros).toBe(18_000_000);
    expect(nov.flagged).toBe(false);
  });
});

describe("reconcilePeriod", () => {
  it("counts only plan (subscription) use, against the same runs' tokens at list price", async () => {
    await run(ceoId, 9_000_000, new Date("2026-11-19T10:00:00Z"));
    // An API source's spend is not plan use and is left out.
    const [api] = await db.insert(fundingSources).values({ name: "API", kind: "api_credit", provider: "anthropic" }).returning();
    const [apiRun] = await db.insert(runs).values({ companyId, agentId: ceoId, model: "claude-sonnet-5-5", startedAt: new Date("2026-11-19T11:00:00Z"), inputTokens: 1_000_000, outputTokens: 100_000 }).returning();
    await db.insert(costEvents).values({ companyId, runId: apiRun!.id, agentId: ceoId, fundingSourceId: api!.id, costMicros: 50_000_000, occurredAt: new Date("2026-11-19T11:00:00Z") });
    const p = await reconcilePeriod(db, companyId, { since: new Date("2026-11-15T00:00:00Z"), until: NOW });
    expect(p.recordedMicros).toBe(9_000_000);
    expect(p.pricedMicros).toBe(3_000_000);
    expect(p.ratio).toBeCloseTo(3);
  });

  it("leaves a run-less cost row out of the ratio but keeps it as a not-tied-to-a-run figure", async () => {
    await run(ceoId, 3_000_000, new Date("2026-11-19T10:00:00Z"));
    await db.insert(costEvents).values({ companyId, runId: null, agentId: ceoId, fundingSourceId: sourceId, costMicros: 21_000_000, occurredAt: new Date("2026-11-19T10:00:00Z") });
    const p = await reconcilePeriod(db, companyId, { since: new Date("2026-11-15T00:00:00Z"), until: NOW });
    expect(p.recordedMicros).toBe(3_000_000);
    expect(p.pricedMicros).toBe(3_000_000);
    expect(p.ratio).toBeCloseTo(1);
    expect(p.notTiedToRunMicros).toBe(21_000_000);
  });
});

describe("monthsToCheck", () => {
  it("skips a month past its close day and keeps the three-month window otherwise", () => {
    // 2026-09-15: Jul ended 07-31 and its close day (08-30) has passed, so Aug and Sep remain of the three-month window.
    expect(monthsToCheck(new Date("2026-09-15T12:00:00Z")).map((m) => m.month)).toEqual(["2026-08", "2026-09"]);
    // Sep ended 2026-09-30; its close day is +30 days (2026-10-30). On that last day it is still checked.
    expect(monthsToCheck(new Date("2026-10-30T23:59:00Z")).map((m) => m.month)).toEqual(["2026-09", "2026-10"]);
    // From the next day, Sep is past its close day and out of the scan, so the sweep can't re-raise it.
    expect(monthsToCheck(new Date("2026-10-31T00:01:00Z")).map((m) => m.month)).toEqual(["2026-10"]);
  });

  it("is this month and the three-month window before any close day has passed", () => {
    // NOW is 2026-11-21: Sep ended 09-30 and its close day (10-30) has passed, so only Oct and Nov remain.
    expect(monthsToCheck(NOW).map((m) => m.month)).toEqual(["2026-10", "2026-11"]);
    expect(monthsToCheck(NOW).at(-1)!.until).toEqual(new Date("2026-12-01T00:00:00Z"));
  });
});

describe("the monthly check's CEO card (BOS-3207)", () => {
  const sweep = (now: Date, raised: Array<Record<string, unknown>>) => reconcileSweep(db, { alert: async (i) => void raised.push(i), now: () => now });

  it("raises one card per flagged month for the CEO, naming the worst agent and with a self-closing condition", async () => {
    await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(NOW, raised).run()).raised).toBe(1);
    expect(raised[0]).toMatchObject({ companyId, kind: "spend_reconcile", from: "ceo", dedupeKey: `spend-reconcile:${companyId}:2026-11` });
    expect(raised[0]!.clearWhen).toEqual([{ kind: "spendReconcileClosed", companyId, month: "2026-11" }]);
    expect(clearWhenOf({ clearWhen: raised[0]!.clearWhen })).toEqual([{ kind: "spendReconcileClosed", companyId, month: "2026-11" }]);
    expect(String(raised[0]!.question)).toContain("Marlow");
    expect(String(raised[0]!.question)).toContain("Marlow owns this check");
    expect(ALERT_KINDS.spend_reconcile.topRung).toBe("ceo");
    // Once that day, not again on the next pass.
    expect((await sweep(NOW, raised).run()).raised).toBe(0);
  });

  it("checks at most once an hour, and again once the hour has passed", async () => {
    await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(NOW, raised).run()).raised).toBe(1);
    // A different month flagged within the hour is not looked at until the hour is up.
    await run(ceoId, 21_000_000, new Date("2026-10-05T10:00:00Z"));
    expect((await sweep(new Date("2026-11-21T12:30:00Z"), raised).run()).raised).toBe(0);
    expect((await sweep(new Date("2026-11-21T13:05:00Z"), raised).run()).raised).toBe(1);
  });

  it("raises nothing for a month inside the band", async () => {
    await run(ceoId, 3_000_000, new Date("2026-11-05T10:00:00Z"));
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(NOW, raised).run()).raised).toBe(0);
  });

  it("raises nothing for a paused company, whose spend is not moving", async () => {
    await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    await db.update(companies).set({ paused: true });
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(NOW, raised).run()).raised).toBe(0);
  });

  it("does not re-raise a month it raised, closed, and that is still out of band past its close day", async () => {
    // The BOS-3207 shape: a month flagged at 7x. Raised in November.
    await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(NOW, raised).run()).raised).toBe(1);
    // A month after the month ended, the card closes itself ("the month is over") even though the month is still flagged.
    const later = new Date("2027-01-05T12:00:00Z"); // well past 2026-11-30 + 30 days
    expect(await reconcileClosedReason(db, companyId, "2026-11", later)).toBe("the month is over");
    // November is now past its close day and has left the scan window: the sweep does not raise it again.
    expect(monthsToCheck(later).map((m) => m.month)).not.toContain("2026-11");
    expect((await sweep(later, raised).run()).raised).toBe(0);
  });
});

describe("reconcileClosedReason", () => {
  it("stays open while the month is flagged, and closes once it is back in band", async () => {
    const id = await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    expect(await reconcileClosedReason(db, companyId, "2026-11", NOW)).toBeNull();
    // The run is corrected to have the tokens its cost implies: the month is back in band, so the card can close itself.
    await db.update(runs).set({ inputTokens: 7_000_000 }).where(eq(runs.id, id));
    expect(await reconcileClosedReason(db, companyId, "2026-11", NOW)).toMatch(/back in band/);
  });

  it("closes a month more than a month after it ended, whether or not it is still flagged", async () => {
    await run(ceoId, 21_000_000, new Date("2026-11-05T10:00:00Z"));
    expect(await reconcileClosedReason(db, companyId, "2026-11", new Date("2027-01-15T00:00:00Z"))).toBe("the month is over");
  });
});
