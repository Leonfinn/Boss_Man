import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { companies, costEvents, decisions, failureSignatures, fundingSources, quotaSamples, runnerEvents, runners, runs, settings } from "../src/db/schema.js";
import { failureSignaturesDays, KEEP_FOR_CONTEXT, measureRunnerEvents, pruneFailureSignatures, pruneQuotaSamples, pruneRunnerEvents, quotaSamplesDays, runnerEventsCeilingBytes, runnerEventsDays, runnerEventsMinDays, RUNNER_EVENTS_CEILING_BYTES, RUNNER_EVENTS_GROWTH_KEY, RUNNER_EVENTS_INDEX_ALLOWANCE, RUNNER_EVENTS_MIN_KEEP_DAYS } from "../src/services/housekeeping.js";
import { serverStatusService } from "../src/services/server-status.js";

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
    const now = new Date();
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

  it("deletes the oldest rows first using the real live-byte reading and stops under the ceiling", async () => {
    const { db, close, now, rn } = await seed();
    await db.insert(runnerEvents).values(
      Array.from({ length: 10 }, (_, i) =>
        event(rn.id, i + 1, 20 - i, now, {
          payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `t${String(i).padStart(2, "0")} ${"x".repeat(200)}` } },
        }),
      ),
    );
    const cutoff = new Date(now.getTime() - 30 * DAY);
    const before = await measureRunnerEvents(db, { now, cutoff });
    expect(before.estimatedBytes).toBeGreaterThan(0);
    const ceiling = Math.floor(before.estimatedBytes * 0.72);
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: ceiling, batch: 1, now });
    expect(deleted).toBeGreaterThan(0);
    expect(deleted).toBeLessThan(10);
    const left = await db.select({ seq: runnerEvents.seq }).from(runnerEvents).orderBy(runnerEvents.seq);
    expect(left.map((r) => r.seq)).toEqual(Array.from({ length: 10 - deleted }, (_, i) => i + 1 + deleted));
    const after = await measureRunnerEvents(db, { now, cutoff });
    expect(after.estimatedBytes).toBeLessThanOrEqual(ceiling);
    expect(await pruneRunnerEvents(db, { days: 30, ceilingBytes: ceiling, batch: 1, now })).toBe(0);
    expect(await rowCount(db)).toBe(10 - deleted);
    await close();
  });

  it("measures live data, not the table file, and leaves rows alone when live data fits under the ceiling", async () => {
    const { db, close, now, co, rn } = await seed();
    await db.insert(runnerEvents).values(
      Array.from({ length: 50 }, (_, i) =>
        event(rn.id, i + 1, 20 - Math.floor(i / 5), now, {
          payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `t${String(i).padStart(2, "0")} ${"x".repeat(500)}` } },
        }),
      ),
    );
    const cutoff = new Date(now.getTime() - 30 * DAY);
    const live = await measureRunnerEvents(db, { now, cutoff });
    const file = await db.execute(sql`select pg_total_relation_size('runner_events')::bigint as bytes`);
    const fileBytes = Number((Array.isArray(file) ? file : (file as { rows?: Array<{ bytes: unknown }> }).rows)?.[0]?.bytes ?? 0);
    expect(fileBytes).toBeGreaterThan(live.estimatedBytes);
    let raised = 0;
    const opts = {
      now,
      days: 30,
      ceilingBytes: live.estimatedBytes,
      batch: 10,
      alert: async () => {
        raised++;
        return null;
      },
      homeCompany: async () => co.id,
    };
    expect(await pruneRunnerEvents(db, opts)).toBe(0);
    expect(await rowCount(db)).toBe(50);
    expect(raised).toBe(0);
    await close();
  });

  it("never deletes a live run's rows, unsaved cost figures, run.ended or rows younger than the minimum keep", async () => {
    const { db, close, now, co, rn } = await seed();
    const [liveRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 2 * DAY) }).returning();
    const [endedRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 10 * DAY), endedAt: new Date(now.getTime() - 9 * DAY) }).returning();
    const [src] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const [savedRun] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 8 * DAY), endedAt: new Date(now.getTime() - 7 * DAY) }).returning();
    const savedCostAt = new Date(now.getTime() - 37 * DAY);
    await db.insert(costEvents).values({ runId: savedRun!.id, fundingSourceId: src!.id, companyId: co.id, costMicros: 100, occurredAt: savedCostAt });

    const unsavedCostRun = "11111111-1111-1111-1111-111111111111";
    await db.insert(runnerEvents).values([
      // Old, live run: kept.
      event(rn.id, 1, 40, now, { payload: { runId: liveRun!.id, update: { kind: "tool_call", title: "live" } } }),
      // Old, ended run: eligible for the age prune.
      event(rn.id, 2, 39, now, { payload: { runId: endedRun!.id, update: { kind: "tool_call", title: "old" } } }),
      // Old run.cost with no cost_events row: unsaved cost, kept.
      event(rn.id, 3, 38, now, { type: "run.cost", payload: { runId: unsavedCostRun, costMicrosDelta: 5, model: "synthetic/x" } }),
      // Old run.cost with its matching cost_events row (same run and occurred_at): already stored elsewhere, eligible.
      event(rn.id, 4, 37, now, { type: "run.cost", payload: { runId: savedRun!.id, costMicrosDelta: 100, model: "claude-sonnet" }, occurredAt: savedCostAt }),
      // Old run.ended: kept (usage may only live here after an apply fallback).
      event(rn.id, 5, 36, now, { type: "run.ended", payload: { runId: endedRun!.id, stopReason: "end_turn", error: null } }),
      // Recent row: newest per runner and younger than the minimum keep, kept.
      event(rn.id, 6, 1, now, { payload: { runId: endedRun!.id, update: { kind: "tool_call", title: "recent" } } }),
    ]);
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: 1, batch: 1, now });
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

  it("keeps a lost run.cost figure when the same run already has a saved one, and an invalid runId", async () => {
    const { db, close, now, co, rn } = await seed();
    const [run] = await db.insert(runs).values({ companyId: co.id, startedAt: new Date(now.getTime() - 40 * DAY), endedAt: new Date(now.getTime() - 39 * DAY) }).returning();
    const [src] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const savedAt = new Date(now.getTime() - 40 * DAY);
    const lostAt = new Date(savedAt.getTime() + 60_000);
    await db.insert(costEvents).values({ runId: run!.id, fundingSourceId: src!.id, companyId: co.id, costMicros: 100, occurredAt: savedAt });
    await db.insert(runnerEvents).values([
      event(rn.id, 1, 40, now, { type: "run.cost", payload: { runId: run!.id, costMicrosDelta: 100 }, occurredAt: savedAt }),
      event(rn.id, 2, 40, now, { type: "run.cost", payload: { runId: run!.id, costMicrosDelta: 777 }, occurredAt: lostAt }),
      event(rn.id, 3, 40, now, { type: "run.cost", payload: { runId: "not-a-uuid", costMicrosDelta: 9 } }),
      event(rn.id, 4, 1, now),
    ]);
    const deleted = await pruneRunnerEvents(db, { days: 30, now });
    expect(deleted).toBe(1);
    const left = await db.select({ seq: runnerEvents.seq }).from(runnerEvents).orderBy(runnerEvents.seq);
    expect(left.map((r) => r.seq)).toEqual([2, 3, 4]);
    await close();
  });

  it("keeps rows younger than the minimum keep even when live data is over the ceiling", async () => {
    const { db, close, now, rn } = await seed();
    await db.insert(runnerEvents).values([event(rn.id, 1, 6, now), event(rn.id, 2, 5, now), event(rn.id, 3, 1, now)]);
    const deleted = await pruneRunnerEvents(db, { days: 30, ceilingBytes: 1, now });
    expect(deleted).toBe(0);
    expect(await rowCount(db)).toBe(3);
    await close();
  });

  it("raises one CEO card when the live ceiling cannot be held, with top growth, and does not repeat after it is closed", async () => {
    const { db, close, now, co, rn } = await seed();
    await db.insert(runnerEvents).values([
      event(rn.id, 1, 5, now, { payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `t ${"x".repeat(300)}` } } }),
      event(rn.id, 2, 4, now, { type: "run.update", payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "reasoning" } } }),
      event(rn.id, 3, 1, now),
    ]);
    const raised: Array<{ kind: string; question: string; companyId: string; dedupeKey: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string; dedupeKey: string }) => {
      raised.push(input);
      await db
        .insert(decisions)
        .values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Got it", tier: "ceo", status: "open", dedupeKey: input.dedupeKey, context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const opts = { now, ceilingBytes: 1, batch: 1, alert: alert as never, homeCompany: async () => co.id };
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("runner_events_table_size");
    expect(raised[0]!.question).toContain("runner_events");
    expect(raised[0]!.question).toContain("live data");
    expect(raised[0]!.question).toContain("ceiling");
    expect(raised[0]!.question).toContain("tool_call");
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    await db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.dedupeKey, raised[0]!.dedupeKey));
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    // Once live data is under the ceiling the answered card's key is freed for a later crossing.
    await pruneRunnerEvents(db, { ...opts, ceilingBytes: 100_000_000 });
    const [row] = await db.select({ dedupeKey: decisions.dedupeKey }).from(decisions);
    expect(row?.dedupeKey).toBeNull();
    await close();
  });

  it("keeps one alert key per condition so an answered trimmed-to-fit card does not block a worse card", async () => {
    const { db, close, now, co, rn } = await seed();
    await db.insert(runnerEvents).values(
      Array.from({ length: 10 }, (_, i) =>
        event(rn.id, i + 1, 20 - i, now, {
          payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `t${String(i).padStart(2, "0")} ${"x".repeat(200)}` } },
        }),
      ),
    );
    const before = await measureRunnerEvents(db, { now, cutoff: new Date(now.getTime() - 30 * DAY) });
    const ceilingFit = Math.floor(before.estimatedBytes * 0.72);
    const raised: Array<{ kind: string; question: string; companyId: string; dedupeKey: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string; dedupeKey: string }) => {
      raised.push(input);
      await db
        .insert(decisions)
        .values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Got it", tier: "ceo", status: "open", dedupeKey: input.dedupeKey, context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const opts = { now, ceilingBytes: ceilingFit, batch: 1, alert: alert as never, homeCompany: async () => co.id };
    await pruneRunnerEvents(db, opts);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.question).toContain("trimmed");
    await db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.dedupeKey, raised[0]!.dedupeKey));
    await db.insert(runnerEvents).values(
      event(rn.id, 99, 1, now, { payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `big ${"y".repeat(2000)}` } } }),
    );
    await pruneRunnerEvents(db, { ...opts, ceilingBytes: 1 });
    expect(raised).toHaveLength(2);
    expect(raised[1]!.dedupeKey).not.toBe(raised[0]!.dedupeKey);
    expect(raised[1]!.question).toContain("could not get under");
    await close();
  });

  it("keeps an answered alert key just under the ceiling and frees it only clearly below", async () => {
    const { db, close, now, co, rn } = await seed();
    await db.insert(runnerEvents).values([event(rn.id, 1, 5, now), event(rn.id, 2, 4, now), event(rn.id, 3, 1, now)]);
    const before = await measureRunnerEvents(db, { now, cutoff: new Date(now.getTime() - 30 * DAY) });
    const live = before.estimatedBytes;
    const raised: Array<{ kind: string; question: string; companyId: string; dedupeKey: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string; dedupeKey: string }) => {
      raised.push(input);
      await db
        .insert(decisions)
        .values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Got it", tier: "ceo", status: "open", dedupeKey: input.dedupeKey, context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const base = { now, batch: 1, alert: alert as never, homeCompany: async () => co.id };
    await pruneRunnerEvents(db, { ...base, ceilingBytes: Math.max(1, Math.floor(live * 0.9)) });
    expect(raised).toHaveLength(1);
    await db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.dedupeKey, raised[0]!.dedupeKey));
    // Just under the ceiling (about 95%): the key is not freed, so crossing back over raises nothing.
    await pruneRunnerEvents(db, { ...base, ceilingBytes: Math.ceil(live / 0.95) });
    expect(raised).toHaveLength(1);
    await pruneRunnerEvents(db, { ...base, ceilingBytes: Math.max(1, live - 1) });
    expect(raised).toHaveLength(1);
    // Clearly under (about 80%): the key is freed and a later crossing alerts again.
    await pruneRunnerEvents(db, { ...base, ceilingBytes: Math.ceil(live / 0.8) });
    const [row] = await db.select({ dedupeKey: decisions.dedupeKey }).from(decisions);
    expect(row?.dedupeKey).toBeNull();
    await pruneRunnerEvents(db, { ...base, ceilingBytes: Math.max(1, live - 1) });
    expect(raised).toHaveLength(2);
    await close();
  });

  it("does not raise the could-not-get-under card when the size pass ran out of batches, and leaves alert keys alone", async () => {
    const { db, close, now, co, rn } = await seed();
    const cutoff = new Date(now.getTime() - 30 * DAY);
    // A recent newest row is always protected; the old rows below it are the rows the ceiling can trim.
    await db.insert(runnerEvents).values(event(rn.id, 1000, 1, now));
    const baseLive = await measureRunnerEvents(db, { now, cutoff });
    await db.insert(runnerEvents).values(
      Array.from({ length: 10 }, (_, i) =>
        event(rn.id, i + 1, 20 - i, now, {
          payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `t${String(i).padStart(2, "0")} ${"x".repeat(200)}` } },
        }),
      ),
    );
    const allLive = await measureRunnerEvents(db, { now, cutoff });
    const ceiling = Math.floor(((baseLive.heapBytes + allLive.heapBytes) / 2) * RUNNER_EVENTS_INDEX_ALLOWANCE);
    const raised: Array<{ kind: string; question: string; companyId: string; dedupeKey: string }> = [];
    const alert = async (input: { kind: string; question: string; companyId: string; dedupeKey: string }) => {
      raised.push(input);
      await db
        .insert(decisions)
        .values({ companyId: input.companyId, kind: "question", question: input.question, recommendedOption: "Got it", tier: "ceo", status: "open", dedupeKey: input.dedupeKey, context: { ladder: { kind: input.kind } } } as never);
      return { id: "card" };
    };
    const base = { now, ceilingBytes: ceiling, batch: 1, alert: alert as never, homeCompany: async () => co.id };

    // 10 eligible rows but only two batches: more to delete, still over, so no card and no keys touched.
    await pruneRunnerEvents(db, { ...base, maxBatches: 2 });
    expect(raised).toHaveLength(0);
    expect(await rowCount(db)).toBe(9);

    // A pass that can keep going finishes the trim and raises the trimmed-to-fit card.
    await pruneRunnerEvents(db, { ...base, maxBatches: 100 });
    expect(raised).toHaveLength(1);
    expect(raised[0]!.dedupeKey).toContain("trimmed");
    expect(raised[0]!.question).toContain("trimmed");
    expect(await rowCount(db)).toBeGreaterThan(1);

    // Once only rows younger than the minimum keep remain, a short batch proves nothing more can go: raise "over".
    await pruneRunnerEvents(db, { ...base, ceilingBytes: 1 });
    expect(raised).toHaveLength(2);
    expect(raised[1]!.dedupeKey).toContain("over");
    expect(raised[1]!.question).toContain("could not get under");

    // Answer the cards, add more old rows, and run a pass that runs out of batches: neither key is freed and no card repeats.
    await db.update(decisions).set({ status: "answered", answer: "Got it" });
    await db.insert(runnerEvents).values(
      Array.from({ length: 5 }, (_, i) =>
        event(rn.id, 200 + i, 20 - i, now, {
          payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: `m${i} ${"y".repeat(200)}` } },
        }),
      ),
    );
    await pruneRunnerEvents(db, { ...base, ceilingBytes: 1, maxBatches: 1 });
    expect(raised).toHaveLength(2);
    const keys = await db.select({ dedupeKey: decisions.dedupeKey }).from(decisions);
    expect(keys).toHaveLength(2);
    expect(keys.every((r) => r.dedupeKey !== null)).toBe(true);
    await close();
  });

  it("logs and stores rows and bytes per event type/update kind per day, readable from server_status", async () => {
    const { db, close, now, co, rn } = await seed();
    const twoDaysAgo = new Date(now.getTime() - 2 * DAY);
    await db.insert(runnerEvents).values([
      event(rn.id, 1, 2, now, { type: "run.update", payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "tool_call", title: "x".repeat(200) } } }),
      event(rn.id, 2, 2, now, { type: "run.cost", payload: { runId: "00000000-0000-0000-0000-000000000000", costMicrosDelta: 1 } }),
      event(rn.id, 3, 1, now, { type: "run.update", payload: { runId: "00000000-0000-0000-0000-000000000000", update: { kind: "reasoning" } } }),
    ]);
    const logs: string[] = [];
    await pruneRunnerEvents(db, { now, ceilingBytes: RUNNER_EVENTS_CEILING_BYTES, log: (m) => logs.push(m) });
    const joined = logs.join("\n");
    const day = twoDaysAgo.toISOString().slice(0, 10);
    expect(joined).toContain(`runner_events growth ${day}`);
    expect(joined).toContain("run.update/tool_call=1 rows");
    expect(joined).toContain("run.cost/(none)=1 rows");
    expect(joined).toContain("run.update/reasoning=1 rows");
    expect(joined).toContain("runner_events live estimate");

    const [stored] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUNNER_EVENTS_GROWTH_KEY));
    const value = stored?.value as { measuredAt: string; rows: Array<Record<string, unknown>> };
    expect(value.measuredAt).toBe(now.toISOString());
    expect(value.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ day, type: "run.update", kind: "tool_call", rows: 1, bytes: expect.any(Number) }),
        expect.objectContaining({ day, type: "run.cost", kind: "(none)", rows: 1, bytes: expect.any(Number) }),
        expect.objectContaining({ type: "run.update", kind: "reasoning", rows: 1, bytes: expect.any(Number) }),
      ]),
    );
    for (const row of value.rows) expect(Object.keys(row).sort()).toEqual(["bytes", "day", "kind", "rows", "type"]);

    const status = await serverStatusService(db, {
      role: () => "leader",
      isConnected: () => false,
      hold: async () => null,
      errors: { recent: () => [], count: () => 0, untagged: () => 0 } as never,
      deploy: async () => ({ enabled: false, pending: false, status: null, available: null }),
      commit: "abcdef12",
      startedAt: now,
      now: () => now,
    }).status(co.id);
    expect(status.runnerEventsGrowth).toEqual(value);
    expect(JSON.stringify(status.runnerEventsGrowth)).not.toContain("title");
    expect(JSON.stringify(status.runnerEventsGrowth)).not.toContain("x".repeat(10));
    await close();
  });

  it("uses the cost_events_run index for the unsaved cost check", async () => {
    const { db, close, now } = await seed();
    await pruneRunnerEvents(db, { now, ceilingBytes: RUNNER_EVENTS_CEILING_BYTES });
    await db.execute(sql`set enable_seqscan = off`);
    try {
      const res = await db.execute(sql`explain (costs off) select e.id from runner_events e where e.type = 'run.cost' and ${KEEP_FOR_CONTEXT} limit 10`);
      expect(JSON.stringify(res)).toContain("cost_events_run");
    } finally {
      await db.execute(sql`set enable_seqscan = on`);
    }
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
