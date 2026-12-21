import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, failureSignatures, fundingSources, quotaSamples, runnerEvents, runners } from "../src/db/schema.js";
import { failureSignaturesDays, pruneFailureSignatures, pruneQuotaSamples, pruneRunnerEvents, quotaSamplesDays, runnerEventsDays } from "../src/services/housekeeping.js";

const DAY = 86_400_000;
describe("runner events prune (BOS-416)", () => {
  it("deletes old events in batches, keeps the newest per runner", async () => {
    const { db, close } = await openPglite();
    const now = new Date("2026-11-06T00:00:00Z");
    const [co] = await db.insert(companies).values({ name: "C", slug: "c" } as never).returning();
    const [rn] = await db.insert(runners).values({ companyId: co!.id, tokenHash: "x" }).returning();
    const ev = (seq: number, ageDays: number) => ({ runnerId: rn!.id, seq, type: "runner.log", payload: { message: "m" }, occurredAt: new Date(now.getTime() - ageDays * DAY) });
    await db.insert(runnerEvents).values([ev(1, 90), ev(2, 80), ev(3, 70), ev(4, 65), ev(5, 61), ev(6, 10), ev(7, 70)]);
    // seq 7 is the newest and old: it stays, as the resume point.
    const n = await pruneRunnerEvents(db, { days: 60, batch: 2, now });
    expect(n).toBe(5);
    const left = await db.select({ seq: runnerEvents.seq }).from(runnerEvents).orderBy(runnerEvents.seq);
    expect(left.map((r) => r.seq)).toEqual([6, 7]);
    expect(await pruneRunnerEvents(db, { days: 60, batch: 2, now })).toBe(0);
    await close();
  });
  it("reads the days setting", () => {
    expect(runnerEventsDays(undefined)).toBe(60);
    expect(runnerEventsDays("0")).toBe(60);
    expect(runnerEventsDays("abc")).toBe(60);
    expect(runnerEventsDays("30")).toBe(30);
  });
});

describe("failure signatures prune (BOS-611)", () => {
  it("deletes rows older than the cutoff in batches and keeps recent ones", async () => {
    const { db, close } = await openPglite();
    const now = new Date("2026-11-06T00:00:00Z");
    const [co] = await db.insert(companies).values({ name: "C", slug: "c" } as never).returning();
    const sig = (ageDays: number) => ({ companyId: co!.id, signature: "sig", sample: "s", createdAt: new Date(now.getTime() - ageDays * DAY) });
    await db.insert(failureSignatures).values([sig(90), sig(60), sig(31), sig(29), sig(1)]);
    expect(await pruneFailureSignatures(db, { days: 30, batch: 2, now })).toBe(3);
    expect(await db.select({ n: sql<number>`count(*)::int` }).from(failureSignatures)).toEqual([{ n: 2 }]);
    expect(await pruneFailureSignatures(db, { days: 30, batch: 2, now })).toBe(0);
    await close();
  });
  it("reads the days setting", () => {
    expect(failureSignaturesDays(undefined)).toBe(30);
    expect(failureSignaturesDays("0")).toBe(30);
    expect(failureSignaturesDays("abc")).toBe(30);
    expect(failureSignaturesDays("7")).toBe(7);
  });
});

describe("quota samples prune (BOS-4164)", () => {
  it("deletes samples older than the cutoff in batches, keeps recent ones and the newest per (source, window)", async () => {
    const { db, close } = await openPglite();
    const now = new Date("2026-12-11T00:00:00Z");
    const [src] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const sample = (window: string, ageDays: number, utilization: number) => ({
      fundingSourceId: src!.id,
      window,
      utilization,
      observedAt: new Date(now.getTime() - ageDays * DAY),
    });
    await db.insert(quotaSamples).values([
      // Active window: 3 old rows (all should go) and 2 recent rows (both should stay).
      sample("five_hour", 90, 0.1),
      sample("five_hour", 45, 0.2),
      sample("five_hour", 31, 0.3),
      sample("five_hour", 29, 0.4),
      sample("five_hour", 1, 0.5),
      // Quiet window with only old rows: the older 2 should go, the newest (age 35d) stays as latest reading.
      sample("seven_day", 80, 0.6),
      sample("seven_day", 50, 0.7),
      sample("seven_day", 35, 0.8),
    ]);
    expect(await pruneQuotaSamples(db, { days: 30, batch: 2, now })).toBe(5);
    const left = await db
      .select({ window: quotaSamples.window, utilization: quotaSamples.utilization })
      .from(quotaSamples)
      .orderBy(quotaSamples.window, quotaSamples.observedAt);
    expect(left.map((r) => [r.window, Math.round(r.utilization * 10)])).toEqual([
      ["five_hour", 4],
      ["five_hour", 5],
      ["seven_day", 8],
    ]);
    expect(await pruneQuotaSamples(db, { days: 30, batch: 2, now })).toBe(0);
    await close();
  });
  it("stops early when stop() returns true", async () => {
    const { db, close } = await openPglite();
    const now = new Date("2026-12-11T00:00:00Z");
    const [src] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    await db.insert(quotaSamples).values([
      { fundingSourceId: src!.id, window: "five_hour", utilization: 0.1, observedAt: new Date(now.getTime() - 60 * DAY) },
      { fundingSourceId: src!.id, window: "five_hour", utilization: 0.2, observedAt: new Date(now.getTime() - 1 * DAY) },
    ]);
    expect(await pruneQuotaSamples(db, { days: 30, batch: 2, now, stop: () => true })).toBe(0);
    await close();
  });
  it("reads the days setting", () => {
    expect(quotaSamplesDays(undefined)).toBe(30);
    expect(quotaSamplesDays("0")).toBe(30);
    expect(quotaSamplesDays("abc")).toBe(30);
    expect(quotaSamplesDays("14")).toBe(14);
  });
});
