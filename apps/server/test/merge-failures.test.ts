// BOS-1461: failed merge attempts are recorded with a reason, counted by reason, and three of one reason in
// 30 minutes raise one CEO alert that carries its cleared-when condition.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, projects, tickets } from "../src/db/schema.js";
import { activity } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { failedSince, failuresForStatus, recordFailedAttempt } from "../src/services/merge-failures.js";
import { EXPECT_RULES } from "../src/services/stuck-ledger.js";
import type { LineFound } from "../src/services/stuck-line-rules.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let t: { id: string; companyId: string };

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  const [p] = await db.insert(projects).values({ companyId: c!.id, name: "App" }).returning();
  const [row] = await db.insert(tickets).values({ companyId: c!.id, projectId: p!.id, title: "T", systemState: "review" }).returning();
  t = { id: row!.id, companyId: c!.id };
});
afterEach(async () => {
  await close();
});

describe("failed merge attempts", () => {
  it("records attempt_failed with the reason and job id", async () => {
    await recordFailedAttempt(db, {}, t, "check_failed", "job-1");
    const [r] = await db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(r!.detail).toMatchObject({ event: "attempt_failed", reason: "check_failed", jobId: "job-1" });
  });

  it("counts the last hour by reason", async () => {
    const now = new Date("2026-11-14T12:00:00Z");
    await recordFailedAttempt(db, { now: () => new Date(now.getTime() - 90 * 60_000) }, t, "conflict");
    await recordFailedAttempt(db, { now: () => new Date(now.getTime() - 10 * 60_000) }, t, "conflict");
    await recordFailedAttempt(db, { now: () => new Date(now.getTime() - 5 * 60_000) }, t, "restart");
    expect(await failuresForStatus(db, t.companyId, now)).toEqual({ lastHour: 2, byReason: { conflict: 1, restart: 1 } });
  });

  it("raises one fault (kind merge-failures, key merge:<reason>) on the third failure of a reason (BOS-3247: it was a CEO alert card)", async () => {
    const raised: Array<{ kind: string; f: Record<string, unknown> }> = [];
    const fault: LineFound = async (kind, f) => (raised.push({ kind, f }), { id: "f1" });
    const now = new Date("2026-11-14T12:00:00Z");
    for (const mins of [20, 10]) await recordFailedAttempt(db, { fault, now: () => new Date(now.getTime() - mins * 60_000) }, t, "main_moved");
    await recordFailedAttempt(db, { fault, now: () => new Date(now.getTime() - 5 * 60_000) }, t, "conflict");
    expect(raised).toHaveLength(0);
    await recordFailedAttempt(db, { fault, now: () => now }, t, "main_moved");
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("merge-failures");
    expect(raised[0]!.f).toMatchObject({ companyId: t.companyId, subject: "main_moved", ticketId: t.id });
    expect(String((raised[0]!.f.ref as { words: string }).words)).toContain("3 failed attempts in the last 30 minutes");
    // The rule turns that into the key and the closer the old card carried.
    const row = { id: null, companyId: t.companyId, kind: "merge-failures" as const, subject: "main_moved", subjectRef: raised[0]!.f.ref, startedAt: now, dueAt: now };
    expect(EXPECT_RULES["merge-failures"].faultKey(row)).toBe("merge:main_moved");
    expect(EXPECT_RULES["merge-failures"].clearWhen(row)).toEqual({ kind: "mergeFailuresCalm", companyId: t.companyId, reason: "main_moved" });
    expect(clearWhenOf({ clearWhen: [EXPECT_RULES["merge-failures"].clearWhen(row)] })).toHaveLength(1);
  });

  it("does not raise when the three are more than 30 minutes apart", async () => {
    const raised: unknown[] = [];
    const fault: LineFound = async (...a) => (raised.push(a), { id: "f1" });
    const now = new Date("2026-11-14T12:00:00Z");
    for (const mins of [100, 60, 0]) await recordFailedAttempt(db, { fault, now: () => new Date(now.getTime() - mins * 60_000) }, t, "gate_fault");
    expect(raised).toHaveLength(0);
  });

  it("failedSince tells calm from not calm", async () => {
    const now = new Date("2026-11-14T12:00:00Z");
    await recordFailedAttempt(db, { now: () => new Date(now.getTime() - 40 * 60_000) }, t, "restart");
    expect(await failedSince(db, t.companyId, "restart", new Date(now.getTime() - 30 * 60_000))).toBe(false);
    expect(await failedSince(db, t.companyId, "restart", new Date(now.getTime() - 60 * 60_000))).toBe(true);
  });
});
