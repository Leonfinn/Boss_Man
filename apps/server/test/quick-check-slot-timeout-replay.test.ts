// BOS-4902 / BOS-3955: replay 24 hours of anonymised live check_jobs rows (26-27 Dec 2026, peak 16 waiting,
// test/fixtures/check-line-26-27-dec-slot-timeout.ts) through the real checkQueue at 1, 3 and 5 slots.
// Verifies:
//   1. BOS-4902's rule under real load: the two live quick checks that each waited an hour for a slot keep their
//      old place (same job, same queuedAt) when queued again, up to SLOT_RETRY_ATTEMPTS tries, and never become a
//      failed check before the last try. Their final exit-75 result is recognised as "never ran".
//   2. No merge check waits behind a later-queued pre-review check, except the documented quick-slot reserve or
//      starvation turn.
//   3. Every queued job starts.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";
import { checkTimedOutForSlot, SLOT_RETRY_ATTEMPTS } from "../src/services/check-slot-wait.js";
import { DEC26_27_CHECK_ROWS, type CheckLineRow } from "./fixtures/check-line-26-27-dec-slot-timeout.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

const SLOT_TIMEOUT_TAIL = "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock";
const isSlotTimeout = (r: CheckLineRow) => r.kind === "pre_review" && r.scope === "quick" && r.outcome === "failed" && r.durationSec >= 3500;

async function replayDec26(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Dec26 Replay ${slots} ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

  const q = checkQueue(db);
  await q.setSlots(slots);

  const source = DEC26_27_CHECK_ROWS.filter((r) => !r.reused && r.tree && r.outcome !== "running");
  const ticketByLetter = new Map<string, string>();
  let number = 0;
  for (const row of source) {
    if (ticketByLetter.has(row.who)) continue;
    const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Job ${row.who}`, number: ++number, assigneeAgentId: dev!.id }).returning();
    ticketByLetter.set(row.who, t!.id);
  }

  type Meta = { kind: "merge" | "pre_review"; scope: "quick" | "full"; queuedMs: number; durMs: number; outcome: "passed" | "failed"; slotTimeout: boolean; attempts: number };
  type Running = { id: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed"; slotTimeout: boolean; attempts: number };
  const metaByJobId = new Map<string, Meta>();
  const running = new Map<string, Running>();
  const startedJobIds = new Set<string>();
  const mergeWaitViolations: string[] = [];
  let maxWaiting = 0;
  let bos4902Requeues = 0;
  let bos4902Exhausted = 0;
  let nextIdx = 0;

  const queuedRows = () => db.select({ id: checkJobs.id, kind: checkJobs.kind, queuedAt: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
  const noteWaiting = async () => {
    const n = (await queuedRows()).length;
    if (n > maxWaiting) maxWaiting = n;
  };

  const arrivals = source
    .map((row, idx) => ({ idx, row, ticketId: ticketByLetter.get(row.who)!, queuedMs: Date.parse(row.queued), durMs: Math.max(10, row.durationSec || 60) * 1000 }))
    .sort((a, b) => a.queuedMs - b.queuedMs || a.idx - b.idx);

  const finishDue = async (now: number) => {
    for (const [id, live] of [...running]) {
      if (live.endMs > now) continue;
      if (live.slotTimeout && live.attempts < SLOT_RETRY_ATTEMPTS) {
        const meta = metaByJobId.get(id)!;
        const before = await db.select({ queuedAt: checkJobs.queuedAt }).from(checkJobs).where(eq(checkJobs.id, id));
        const back = await q.requeue(id, `The quick check only waited for a check slot and never ran (try ${live.attempts} of ${SLOT_RETRY_ATTEMPTS}), so it went back in line. Nothing failed.`);
        expect(back, "the timed-out pre-review check is queued again, not failed").not.toBeNull();
        expect(back!.id).toBe(id);
        expect(back!.state).toBe("queued");
        expect(back!.queuedAt.getTime()).toBe(meta.queuedMs);
        expect(back!.queuedAt.getTime()).toBe(before[0]!.queuedAt.getTime());
        bos4902Requeues++;
        running.delete(id);
        continue;
      }
      if (live.slotTimeout) {
        bos4902Exhausted++;
        expect(checkTimedOutForSlot({ exitCode: 75, output: SLOT_TIMEOUT_TAIL })).toBe(true);
      }
      await db
        .update(checkJobs)
        .set({
          state: live.slotTimeout ? "failed" : live.outcome,
          endedAt: new Date(live.endMs),
          ...(live.slotTimeout ? { exitCode: 75, logTail: SLOT_TIMEOUT_TAIL, reason: "The check failed with exit code 75." } : {}),
        })
        .where(eq(checkJobs.id, id));
      running.delete(id);
    }
  };

  const claimAll = async (now: number) => {
    const claimed = await q.claimNext(null, new Date(now), co!.id);
    if (!claimed.length) return;
    const stillQueued = await queuedRows();
    if (stillQueued.length > maxWaiting) maxWaiting = stillQueued.length;
    for (const job of claimed) {
      startedJobIds.add(job.id);
      const info = metaByJobId.get(job.id)!;
      info.attempts++;
      const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
      if (job.kind === "pre_review") {
        const waitingEarlierMerge = stillQueued.find((m) => m.kind === "merge" && m.queuedAt.getTime() < info.queuedMs);
        const waitedMs = now - info.queuedMs;
        const reserved = (slots >= 2 && job.scope === "quick" && runningLong >= slots - 1) || waitedMs >= QUICK_STARVE_MS;
        if (waitingEarlierMerge && !reserved) {
          mergeWaitViolations.push(`pre_review ${job.id} (queued ${info.queuedMs}) started ahead of earlier merge ${waitingEarlierMerge.id} (queued ${waitingEarlierMerge.queuedAt.getTime()})`);
        }
      }
      running.set(job.id, { id: job.id, kind: job.kind as "merge" | "pre_review", scope: job.scope as "quick" | "full", endMs: now + info.durMs, outcome: info.outcome, slotTimeout: info.slotTimeout, attempts: info.attempts });
    }
  };

  const first = arrivals[0]!;
  let clock = first.queuedMs;

  while (nextIdx < arrivals.length || running.size > 0) {
    const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
    const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
    clock = Math.min(nextArrival, nextFinish);
    if (!Number.isFinite(clock)) break;

    await finishDue(clock);

    while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
      const a = arrivals[nextIdx++]!;
      const { job, reused } = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId: a.ticketId,
        kind: a.row.kind,
        scope: a.row.scope,
        commit: `c-${a.idx}-${a.row.tree}`,
        tree: a.row.tree,
        priority: 1,
      });
      if (!reused && !metaByJobId.has(job.id)) {
        await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
        metaByJobId.set(job.id, {
          kind: a.row.kind,
          scope: a.row.scope,
          queuedMs: a.queuedMs,
          durMs: a.durMs,
          outcome: a.row.outcome === "failed" ? "failed" : "passed",
          slotTimeout: isSlotTimeout(a.row),
          attempts: 0,
        });
      }
    }
    await noteWaiting();
    await claimAll(clock);
  }

  const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
  const allJobs = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
  const nonCancelled = allJobs.filter((j) => j.state !== "cancelled");
  const unstarted = nonCancelled.filter((j) => !startedJobIds.has(j.id)).map((j) => ({ id: j.id, kind: j.kind }));
  return { sourceRows: source.length, allJobs: allJobs.length, nonCancelled: nonCancelled.length, remainingQueued: remainingQueued.length, unstarted, maxWaiting, mergeWaitViolations, bos4902Requeues, bos4902Exhausted };
}

describe("24h live check-line replay 26-27 Dec (BOS-4902 / BOS-3955)", () => {
  it("the fixture covers 24 hours and includes the live quick checks that timed out waiting for a slot", () => {
    const rows = DEC26_27_CHECK_ROWS;
    const firstQueued = Math.min(...rows.map((r) => Date.parse(r.queued)));
    const lastQueued = Math.max(...rows.map((r) => Date.parse(r.queued)));
    expect(lastQueued - firstQueued).toBeGreaterThan(23 * 60 * 60_000);
    const timeouts = rows.filter(isSlotTimeout);
    expect(timeouts.length).toBeGreaterThanOrEqual(2);
    expect(timeouts.every((r) => r.kind === "pre_review" && r.scope === "quick")).toBe(true);
  });

  for (const slots of [1, 3, 5]) {
    it(`replays 26-27 Dec at ${slots} slot${slots > 1 ? "s" : ""}: BOS-4902 requeues the timed-out quick checks at their old place, no merge waits behind a later pre-review check, and every queued job starts`, async () => {
      const r = await replayDec26(slots);
      expect(r.sourceRows).toBeGreaterThan(200);
      expect(r.remainingQueued).toBe(0);
      expect(r.nonCancelled).toBeGreaterThan(120);
      expect(r.unstarted).toEqual([]);
      // BOS-4902: every live slot-timeout quick check that started went back in line SLOT_RETRY_ATTEMPTS - 1 times at
      // its old place, and ended only after its last try (on fewer slots one can be superseded before it starts).
      expect(r.bos4902Requeues).toBe(r.bos4902Exhausted * (SLOT_RETRY_ATTEMPTS - 1));
      if (slots === 5) expect(r.bos4902Exhausted).toBe(2);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.mergeWaitViolations).toEqual([]);
    }, 60_000);
  }
});
