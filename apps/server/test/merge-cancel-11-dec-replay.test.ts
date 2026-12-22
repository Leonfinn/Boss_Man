// BOS-4223 / BOS-3955: replay 24 hours of anonymised live check_jobs rows (10 Dec 22:00 to 11 Dec 22:00 UTC) through the
// real check queue at 1, 3 and 5 slots, with the 11 Dec 11:30:09 stop of ticket CH's merge attempt played through the real
// cancelMerge. On 11 Dec the stop left CH's merge check running to 11:47:58, holding a slot nobody waited on.
// Verifies:
//   1. BOS-4223: the stop ends CH's merge check at the stop (cancelled, MERGE_CANCELLED_CHECK_TEXT) and its slot is free at
//      once: a check waiting at that moment starts at the stop, not when CH's check would have ended.
//   2. No merge check waits behind a later-queued pre-review check, except under the documented reserve / starvation-turn
//      rules (DR-056/BOS-1602 reserve on >=2 slots, BOS-3743 starved quick turn when no merge is late, BOS-4083 alternation
//      on 1 slot), the same rule as the 9–10 Dec replay.
//   3. Every queued job starts (CH's stopped merge check counts if it started before the stop or was stopped while queued),
//      and the replay passes through a real busy spell (5+ waiting).
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, MERGE_CANCELLED_CHECK_TEXT, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { cancelMerge } from "../src/services/merge-land.js";
import { resetTrains } from "../src/services/merge-train.js";
import type { ReviewCtx } from "../src/services/review-ctx.js";
import { DEC11_CHECK_ROWS, DEC11_STOP } from "./fixtures/check-line-11-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function replayDec11(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Dec11 Replay ${slots}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

  const q = checkQueue(db);
  await q.setSlots(slots);

  // Non-reused rows; each gets its own ticket (in review, as an approved ticket waiting to merge is) so a letter's rebuilds
  // and retries in the window do not cancel each other under a different slot count.
  const source = DEC11_CHECK_ROWS.filter((r) => !r.reused && r.tree);
  const ticketRows = await db
    .insert(tickets)
    .values(source.map((row, i) => ({ companyId: co!.id, projectId: p!.id, title: `T-${row.who}-${i}`, number: i + 1, assigneeAgentId: dev!.id, systemState: "review" as const })))
    .returning();
  const stopIdx = source.findIndex((r) => r.who === DEC11_STOP.who && r.kind === "merge" && r.queued === DEC11_STOP.queued);
  const stopMs = Date.parse(DEC11_STOP.at);

  // The real cancelMerge, with only what it reads: the ticket, its running landing, and the dispatcher's cancel.
  const landings = new Map<string, { state: "running" | "finished"; startedAt?: string }>();
  const ctx = {
    db,
    landings,
    ticketWithRepo: async (id: string) => ({ t: (await db.select().from(tickets).where(eq(tickets.id, id)))[0]! }),
    deps: { cancelCheck: (id: string, why: string) => q.cancel(id, why) },
  } as unknown as ReviewCtx;

  type Running = { jobId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; finishAt: number };
  type QueuedMeta = { jobId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queuedAt: number };

  const jobs = source
    .map((row, idx) => ({ idx, ticketId: ticketRows[idx]!.id, kind: row.kind, scope: row.scope, queuedAt: Date.parse(row.queued), durMs: Math.max(10, row.durationSec || 60) * 1000 }))
    .sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);

  const running: Running[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  const startedAt = new Map<string, number>();
  const mergeWaitViolations: string[] = [];
  let maxWaiting = 0;
  let lastStartedKind: "merge" | "pre_review" | null = null;
  let stopJobId: string | null = null;
  // Set inside stopNow(); the cast keeps TypeScript from narrowing it to null for good.
  let stop = null as { wasRunning: boolean; waitingBefore: number; startedAtStop: number } | null;

  const claimAt = async (nowMs: number) => {
    const hadLateMergeBefore = [...waiting.values()].some((w) => w.kind === "merge" && nowMs - w.queuedAt >= MERGE_STARVE_MS);
    const prevStartedKind = lastStartedKind;
    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    let n = 0;
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;
      const runningLong = running.filter((r) => r.kind === "merge" || r.scope === "full").length;
      // BOS-3955 / BOS-3932: no merge check waits behind a pre-review check queued after it, outside the documented turns.
      if (meta.kind === "pre_review") {
        const reservedForQuick = slots >= 2 && meta.scope === "quick" && runningLong >= slots - 1;
        const starvedQuick = nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        const mergeLifted = slots >= 2 ? hadLateMergeBefore : hadLateMergeBefore && prevStartedKind === "pre_review";
        if (!reservedForQuick && !(starvedQuick && !mergeLifted)) {
          for (const w of waiting.values()) {
            if (w.kind === "merge" && w.queuedAt < meta.queuedAt) mergeWaitViolations.push(`pre_review ${meta.jobId} (queued ${meta.queuedAt}) started ahead of earlier merge ${w.jobId} (queued ${w.queuedAt})`);
          }
        }
      }
      waiting.delete(c.id);
      startedJobs.add(c.id);
      startedAt.set(c.id, nowMs);
      lastStartedKind = meta.kind;
      const src = jobs.find((x) => x.ticketId === c.ticketId)!;
      running.push({ jobId: c.id, kind: meta.kind, scope: meta.scope, finishAt: nowMs + src.durMs });
      n++;
    }
    if (waiting.size > maxWaiting) maxWaiting = waiting.size;
    return n;
  };

  // The CEO stops CH's merge attempt, as at 11:30:09.
  const stopNow = async () => {
    const id = stopJobId!;
    const ticketId = ticketRows[stopIdx]!.id;
    const wasRunning = running.some((r) => r.jobId === id);
    const waitingBefore = waiting.size - (waiting.has(id) ? 1 : 0);
    landings.set(ticketId, { state: "running", startedAt: DEC11_STOP.at });
    await cancelMerge.call({} as never, ctx, ticketId, { by: "the CEO (Ada)", companyId: co!.id });
    const [row] = await db.select().from(checkJobs).where(eq(checkJobs.id, id));
    if (row!.state === "cancelled") {
      // The job really ended: it leaves the replay's running list or waiting line, as it leaves the dispatcher's.
      const i = running.findIndex((r) => r.jobId === id);
      if (i >= 0) running.splice(i, 1);
      waiting.delete(id);
    }
    stop = { wasRunning, waitingBefore, startedAtStop: await claimAt(stopMs) };
  };

  let nextIdx = 0;
  let stopped = false;
  while (nextIdx < jobs.length || running.length > 0) {
    const nextArrival = nextIdx < jobs.length ? jobs[nextIdx]!.queuedAt : Infinity;
    let nextFinish = Infinity;
    for (const r of running) if (r.finishAt < nextFinish) nextFinish = r.finishAt;
    if (!stopped && stopJobId && stopMs <= nextArrival && stopMs <= nextFinish) {
      stopped = true;
      await stopNow();
      continue;
    }
    if (nextFinish <= nextArrival) {
      const nowMs = nextFinish;
      for (let i = running.length - 1; i >= 0; i--) {
        if (running[i]!.finishAt <= nowMs) {
          const done = running.splice(i, 1)[0]!;
          await db.update(checkJobs).set({ state: "passed", endedAt: new Date(nowMs) }).where(eq(checkJobs.id, done.jobId));
        }
      }
      await claimAt(nowMs);
    } else {
      const nowMs = nextArrival;
      while (nextIdx < jobs.length && jobs[nextIdx]!.queuedAt <= nowMs) {
        const j = jobs[nextIdx]!;
        nextIdx++;
        const { job } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, commit: `c-${j.idx}`, tree: `t-${j.idx}`, priority: 1, placeAt: new Date(j.queuedAt) });
        if (j.idx === stopIdx) stopJobId = job.id;
        waiting.set(job.id, { jobId: job.id, kind: j.kind, scope: j.scope, queuedAt: j.queuedAt });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }

  const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
  const [stopRow] = stopJobId ? await db.select().from(checkJobs).where(eq(checkJobs.id, stopJobId)) : [];
  const stoppedWhileQueued = !!stopJobId && !startedJobs.has(stopJobId);
  return { total: jobs.length, started: startedJobs.size + (stoppedWhileQueued ? 1 : 0), remainingQueued: remainingQueued.length, mergeWaitViolations, maxWaiting, stopIdx, stop, stopRow };
}

describe("24h live check-line replay 10–11 Dec, with the 11:30 merge stop (BOS-4223 / BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`replays the 273 non-reused jobs at ${slots} slot(s): the stopped merge's check ends at the stop and frees its slot, every job starts, no merge waits behind a later pre-review check`, async () => {
      const r = await replayDec11(slots);
      expect(r.stopIdx).toBeGreaterThanOrEqual(0);
      expect(r.total).toBe(273);
      // 1. The stop ends the check there and then, and its slot goes to a waiting check at once.
      expect(r.stopRow).toMatchObject({ state: "cancelled", reason: MERGE_CANCELLED_CHECK_TEXT });
      expect(r.stop).not.toBeNull();
      if (r.stop!.wasRunning && r.stop!.waitingBefore > 0) expect(r.stop!.startedAtStop).toBeGreaterThan(0);
      // 2 and 3.
      expect(r.mergeWaitViolations).toEqual([]);
      expect(r.started).toBe(r.total);
      expect(r.remainingQueued).toBe(0);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      if (slots === 5) {
        // At 5 slots the replay matches 11 Dec: the stopped check is running and others wait, so its slot goes to one at once.
        expect(r.stop).toMatchObject({ wasRunning: true, startedAtStop: 1 });
        expect(r.stop!.waitingBefore).toBeGreaterThan(0);
      } else {
        // At 1 and 3 slots the backlog still holds it at 11:30: it is stopped while queued and never takes a slot.
        expect(r.stop).toMatchObject({ wasRunning: false });
        expect(r.stopRow!.startedAt).toBeNull();
      }
    }, 120_000);
  }
});
