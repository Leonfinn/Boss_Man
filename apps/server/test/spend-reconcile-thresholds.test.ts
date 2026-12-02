// BOS-3278: the monthly spend reconciliation's two fixed thresholds (BOS-3207) — the floor below which two figures
// are not compared, and how many months back the sweep reads. Row 136 of the untested-helpers list. Neither has a
// test anywhere else, and `outOfBand` is private, so the floor is exercised through reconcileMonths.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { agents, companies, costEvents, fundingSources, runs } from "../src/db/schema.js";
import { monthsToCheck, reconcileMonths, RECONCILE_MIN_MICROS, RECONCILE_MONTHS } from "../src/services/spend-reconcile.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let sourceId: string;
let agentId: string;

const NOW = new Date("2026-11-21T12:00:00Z");

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [s] = await db.insert(fundingSources).values({ name: "Max", kind: "subscription", provider: "anthropic" }).returning();
  sourceId = s!.id;
  const [a] = await db.insert(agents).values({ companyId, name: "Ivy", role: "worker", agentKind: "claude" }).returning();
  agentId = a!.id;
});
afterEach(async () => {
  await close();
});

/** A claude-sonnet-5-5 run whose tokens price at exactly `inputTokens` x $2 per million, recorded at `recordedMicros`. */
async function run(inputTokens: number, recordedMicros: number) {
  const startedAt = new Date("2026-11-05T10:00:00Z");
  const [r] = await db
    .insert(runs)
    .values({ companyId, agentId, model: "claude-sonnet-5-5", startedAt, endedAt: startedAt, inputTokens, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 })
    .returning();
  if (recordedMicros > 0) await db.insert(costEvents).values({ companyId, runId: r!.id, agentId, fundingSourceId: sourceId, costMicros: recordedMicros, occurredAt: startedAt });
  return r!.id;
}

const nov = (months: Awaited<ReturnType<typeof reconcileMonths>>) => months.find((m) => m.month === "2026-11")!;

describe("RECONCILE_MIN_MICROS", () => {
  it("is the 50,000 micro-dollar floor (row 136)", () => {
    expect(RECONCILE_MIN_MICROS).toBe(50_000);
  });

  it("does not flag a month below the floor, even when its ratio is out of band", async () => {
    // $0.033 priced against $0.049999 recorded: 1.515x, above the 1.5 band, but the larger figure is one micro-dollar
    // under the floor, so the two are not compared.
    await run(16_500, RECONCILE_MIN_MICROS - 1);
    const month = nov(await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW }));
    expect(month.pricedMicros).toBe(33_000);
    expect(month.recordedMicros).toBe(49_999);
    expect(month.ratio).toBeGreaterThan(1.5);
    expect(month.flagged).toBe(false);
  });

  it("flags the same ratio once the larger figure reaches the floor", async () => {
    // The same 1.515x, with the recorded figure exactly at the floor: now it is compared, and flagged.
    await run(16_500, RECONCILE_MIN_MICROS);
    const month = nov(await reconcileMonths(db, companyId, { since: new Date("2026-11-01T00:00:00Z"), until: NOW }));
    expect(month.pricedMicros).toBe(33_000);
    expect(month.recordedMicros).toBe(50_000);
    expect(month.ratio).toBeGreaterThan(1.5);
    expect(month.flagged).toBe(true);
  });
});

describe("RECONCILE_MONTHS", () => {
  it("is the three-month window (row 136)", () => {
    expect(RECONCILE_MONTHS).toBe(3);
  });

  it("reads exactly RECONCILE_MONTHS months back, this one included", () => {
    // 1 March 2026: Jan, Feb and Mar are all still inside the window (Jan's close day, 3 Mar, has not passed).
    const months = monthsToCheck(new Date("2026-03-01T00:00:00Z"));
    expect(months).toHaveLength(RECONCILE_MONTHS);
    expect(months.map((m) => m.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(months[0]!.since).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  it("never scans more than RECONCILE_MONTHS months", () => {
    expect(monthsToCheck(NOW).length).toBeLessThanOrEqual(RECONCILE_MONTHS);
  });
});
