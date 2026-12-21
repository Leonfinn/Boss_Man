import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, fundingSources, projects, runs, tickets } from "../src/db/schema.js";
import { formatMoney, MIN_TICKETS, planCostRange, planCostRangeLine } from "../src/services/plan-cost-range.js";

let ctx: Awaited<ReturnType<typeof openPglite>> | undefined;
beforeEach(async () => {
  ctx = await openPglite();
});
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});
const db = () => ctx!.db;

const NOW = new Date("2026-12-06T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

async function setup() {
  const [company] = await db().insert(companies).values({ name: "Plan Co" }).returning();
  const [other] = await db().insert(companies).values({ name: "Other Co" }).returning();
  const [project] = await db().insert(projects).values({ companyId: company!.id, name: "Site" }).returning();
  const [api] = await db().insert(fundingSources).values({ name: "API", kind: "api_credit", provider: "anthropic" }).returning();
  // A finished ticket of a size, with its whole-ticket cost split over two runs (reviews included, same as workflow.ts).
  const finished = async (opts: { size: number | null; finishedDaysAgo?: number; outcome?: string | null; companyId?: string; costs?: number[] }) => {
    const [t] = await db()
      .insert(tickets)
      .values({
        companyId: opts.companyId ?? company!.id,
        projectId: project!.id,
        title: `Work ${Math.random()}`,
        size: opts.size,
        systemState: "done",
        outcome: opts.outcome ?? null,
        stateChangedAt: daysAgo(opts.finishedDaysAgo ?? 5),
      })
      .returning();
    for (const micros of opts.costs ?? []) {
      const [run] = await db().insert(runs).values({ companyId: opts.companyId ?? company!.id, ticketId: t!.id }).returning();
      await db().insert(costEvents).values({ runId: run!.id, companyId: opts.companyId ?? company!.id, fundingSourceId: api!.id, costMicros: micros, occurredAt: daysAgo(opts.finishedDaysAgo ?? 5) });
    }
    return t!;
  };
  return { company: company!, other: other!, finished };
}

describe("planCostRange", () => {
  it("shows nothing with fewer than three same-size finished tickets that recorded a cost", async () => {
    const s = await setup();
    await s.finished({ size: 3, costs: [1_000_000] });
    await s.finished({ size: 3, costs: [2_000_000] });
    // unmeasured: a finished ticket with no cost events is not "$0 of work", it is ignored.
    await s.finished({ size: 3, costs: [] });
    expect(await planCostRange(db(), s.company.id, 3, NOW)).toBeNull();
    expect(MIN_TICKETS).toBe(3);
  });

  it("takes the 25th to 75th percentile of whole-ticket costs, counting every run", async () => {
    const s = await setup();
    // Four tickets: 1, 2, 4 and 6 dollars, with the second split over two runs.
    await s.finished({ size: 3, costs: [1_000_000] });
    await s.finished({ size: 3, costs: [1_000_000, 1_000_000] });
    await s.finished({ size: 3, costs: [4_000_000] });
    await s.finished({ size: 3, costs: [6_000_000] });
    const r = await planCostRange(db(), s.company.id, 3, NOW);
    expect(r).not.toBeNull();
    // Linear-interpolated percentile over [1, 2, 4, 6] micro-dollars-in-millions: p25 = 1.75, p75 = 4.5.
    expect(r!.lowMicros).toBe(1_750_000);
    expect(r!.highMicros).toBe(4_500_000);
    expect(planCostRangeLine(r)).toBe("Similar work cost about $2 to $5");
  });

  it("matches the acceptance example: $1, $2, $4 and $10 finished tickets of the size", async () => {
    const s = await setup();
    await s.finished({ size: 3, costs: [1_000_000] });
    await s.finished({ size: 3, costs: [2_000_000] });
    await s.finished({ size: 3, costs: [4_000_000] });
    await s.finished({ size: 3, costs: [10_000_000] });
    const r = await planCostRange(db(), s.company.id, 3, NOW);
    // Linear-interpolated percentile over [1, 2, 4, 10]: p25 = 1.75, p75 = 5.5, shown rounded to "$2 to $6".
    expect(r).toEqual({ lowMicros: 1_750_000, highMicros: 5_500_000 });
    expect(planCostRangeLine(r)).toBe("Similar work cost about $2 to $6");
  });

  it("leaves out cancelled tickets, tickets outside 30 days, other companies and other sizes", async () => {
    const s = await setup();
    await s.finished({ size: 3, costs: [1_000_000] });
    await s.finished({ size: 3, costs: [2_000_000] });
    await s.finished({ size: 3, costs: [3_000_000] });
    // Excluded: only these three count, so the range stays their own.
    await s.finished({ size: 3, costs: [100_000_000], outcome: "cancelled" }); // cancelled
    await s.finished({ size: 3, costs: [100_000_000], finishedDaysAgo: 40 }); // too old
    await s.finished({ size: 3, costs: [100_000_000], companyId: s.other.id }); // other company
    await s.finished({ size: 5, costs: [100_000_000] }); // other size
    const r = await planCostRange(db(), s.company.id, 3, NOW);
    expect(r).toEqual({ lowMicros: 1_500_000, highMicros: 2_500_000 });
  });

  it("counts a cancelled ticket out but keeps one with no outcome", async () => {
    const s = await setup();
    await s.finished({ size: 2, costs: [4_000_000] });
    await s.finished({ size: 2, costs: [4_000_000] });
    const cancelled = await s.finished({ size: 2, costs: [4_000_000], outcome: "cancelled" });
    expect(cancelled.outcome).toBe("cancelled");
    // Only two counted: below the minimum.
    expect(await planCostRange(db(), s.company.id, 2, NOW)).toBeNull();
  });

  it("shows nothing for an unsized ticket", async () => {
    const s = await setup();
    await s.finished({ size: null, costs: [1_000_000] });
    await s.finished({ size: null, costs: [1_000_000] });
    await s.finished({ size: null, costs: [1_000_000] });
    expect(await planCostRange(db(), s.company.id, null, NOW)).toBeNull();
  });
});

describe("formatMoney", () => {
  it("gives whole dollars normally and cents under one dollar", () => {
    expect(formatMoney(4_000_000)).toBe("$4");
    expect(formatMoney(4_400_000)).toBe("$4");
    expect(formatMoney(4_600_000)).toBe("$5");
    expect(formatMoney(11_000_000)).toBe("$11");
    expect(formatMoney(430_000)).toBe("$0.43");
    expect(formatMoney(43_000)).toBe("$0.04");
    expect(formatMoney(0)).toBe("$0");
  });
});
