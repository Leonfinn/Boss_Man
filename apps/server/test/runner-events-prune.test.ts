import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, decisions, failureSignatures, fundingSources, quotaSamples, runnerEvents, runners, runs } from "../src/db/schema.js";
import { failureSignaturesDays, pruneFailureSignatures, pruneQuotaSamples, pruneRunnerEvents, quotaSamplesDays, runnerEventsCeilingBytes, runnerEventsDays, runnerEventsMinDays, RUNNER_EVENTS_CEILING_BYTES, RUNNER_EVENTS_MIN_KEEP_DAYS } from "../src/services/housekeeping.js";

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
  it("reads the days, ceiling and minimum-keep settings", () => {
    expect(runnerEventsDays(undefined)).toBe(30);
    expect(runnerEventsDays("0")).toBe(30);
    expect(runnerEventsDays("abc")).toBe(30);
    expect(runnerEventsDays("60")).toBe(60);
    expect(runnerEventsCeilingBytes(undefined)).toBe(RUNNER_EVENTS_CEILING_BYTES);
    expect(runnerEventsCeilingBytes("0")).toBe(RUNNER_EVENTS_CEILING_BYTES);
    expect(runnerEventsCeilingBytes("abc")).toBe(RUNNER_EVENTS_CEILING_BYTES);
    expect(runnerEventsCeilingBytes("1000")).toBe(1000);
    expect(runnerEventsMinDays(undefined)).toBe(RUNNER_EVENTS_MIN_KEEP_DAYS);
    expect(runnerEventsMinDays("0")).toBe(RUNNER_EVENTS_MIN_KEEP_DAYS);
    expect(runnerEventsMinDays("abc")).toBe(RUNNER_EVENTS_MIN_KEEP_DAYS);
    expect(runnerEventsMinDays("3")).toBe(3);
  });
});

describe("runner events size ceiling (BOS-4755)", () => {
  async function seed() {
    const { db, close } = await openPglite();
    const now = new Date("2026-12-25T00:00:00Z");
    const [co] = await db.insert(companies).values({ name: "C", slug: "c" } as never).returning();
    const [rn] = await db.insert(runners).values({ companyId: co!.id, tokenHash: "x" }).returning();
    return { db, close, now, co: co!, rn: rn! };
  }
  const event = (runnerId: string, seq: number, ageDays: number, now: Date, extra: Partial<typeof runnerEvents.$inferInsert> = {}) => ({
    runnerId,
    seq,
    type: "run.update",
    payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: "t" } },
    occurredAt: new Date(now.getTime() - ageDays * DAY),
    ...extra,
  });
  const rowCount = async (db: Awaited<ReturnType<typeof openPglite>>["db"]) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(runnerEvents))[0]!.n;

  it("deletes the oldest rows first and stops once the table is under the ceiling", async () => {
    const { db, close, now, rn } = await seed();
    await db.insert(runnerEvents).values([
      event(rn.id, 1, 30, now),
      event(rn.id, 2, 29, now),
      event(rn.id, 3, 28, now),
      event(rn.id, 4, 27, now),
      event(rn.id, 5, 26, now),
    ]);
    // Simulated compacted size: 100 bytes per row, so a 300-byte ceiling leaves the newest 3 rows.
    const tableBytes = async () => (await rowCount(db)) * 100;
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: 300, batch: 1, tableBytes, now });
    expect(deleted).toBe(2);
    const left = await db.select({ seq: runnerEvents.seq }).from(runnerEvents).orderBy(runnerEvents.seq);
    expect(left.map((r) => r.seq)).toEqual([3, 4, 5]);
    await close();
  });

  it("never deletes a live run's rows, unsaved cost figures, run.ended or rows younger than the minimum keep", async () => {
    const { db, close, now, co, rn } = await seed();
    const [liveRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 2 * DAY) }).returning();
    const [endedRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 10 * DAY), endedAt: new Date(now.getTime() - 9 * DAY) }).returning();
    const [src] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const [savedRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 8 * DAY), endedAt: new Date(now.getTime() - 7 * DAY) }).returning();
    await db.insert(costEvents).values({ runId: savedRun!.id, fundingSourceId: src!.id, companyId: co.id, costMicros: 100, occurredAt: new Date(now.getTime() - 44 * DAY) });

    const unsavedCostRun = "11111111-1111-1111-1111-111111111111";
    await db.insert(runnerEvents).values([
      // Old, live run: kept.
      event(rn.id, 1, 40, now, { payload: { runId: liveRun!.id, update: { kind: "tool_call", title: "live" } } }),
      // Old, ended run: eligible for the ceiling prune.
      event(rn.id, 2, 39, now, { payload: { runId: endedRun!.id, update: { kind: "tool_call", title: "old" } } }),
      // Old run.cost with no cost_events row: unsaved cost, kept.
      event(rn.id, 3, 38, now, { type: "run.cost", payload: { runId: unsavedCostRun, costMicrosDelta: 5, model: "synthetic/x" } }),
      // Old run.cost with its cost_events row: already stored elsewhere, eligible.
      event(rn.id, 4, 37, now, { type: "run.cost", payload: { runId: savedRun!.id, costMicrosDelta: 100, model: "claude-sonnet" } }),
      // Old run.ended: kept (usage may only live here after an apply fallback).
      event(rn.id, 5, 36, now, { type: "run.ended", payload: { runId: endedRun!.id, stopReason: "end_turn", error: null } }),
      // Recent row: newest per runner and younger than the minimum keep, kept.
      event(rn.id, 6, 1, now, { payload: { runId: endedRun!.id, update: { kind: "tool_call", title: "recent" } } }),
    ]);
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: 1, tableBytes: async () => 10_000_000, now });
    expect(deleted).toBe(2);
    const left = await db.select({ seq: runnerEvents.seq, type: runnerEvents.type }).from(runnerEvents).orderBy(runnerEvents.seq);
    expect(left).toEqual([
      { seq: 1, type: "run.update" },
      { seq: 3, type: "run.cost" },
      { seq: 5, type: "run.ended" },
      { seq: 6, type: "run.update" },
    ]);
    await close();
  });

  it("keeps rows younger than the minimum keep even when the table is over the ceiling", async () => {
    const { db, close, now, rn } = await seed();
    await db.insert(runnerEvents).values([event(rn.id, 1, 6, now), event(rn.id, 2, 5, now), event(rn.id, 3, 1, now)]);
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: 1, tableBytes: async () => 10_000_000, now });
    expect(deleted).toBe(0);
    expect(await rowCount(db)).toBe(3);
    await close();
  });

  it("raises one CEO card while over the ceiling and does not repeat it while that card is open", async () => {
    const { db, close, now, co, rn } = await seed();
    await db.insert(runnerEvents).values([event(rn.id, 1, 40, now), event(rn.id, 2, 1, now)]);
    const raised: Array<{ kind: string; question: string; companyId: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string }) => {
      raised.push(input);
      await db.insert(decisions).values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Got it", tier: "ceo", status: "open", context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const opts = { now, ceilingBytes: 1, tableBytes: async () => 10_000_000, alert: alert as never, homeCompany: async () => co.id };
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("runner_events_table_size");
    expect(raised[0]!.question).toContain("runner_events");
    expect(raised[0]!.question).toContain("size ceiling");
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    await close();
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
