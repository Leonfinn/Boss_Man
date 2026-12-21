// BOS-4083 / BOS-3955: replay 25.88 hours of anonymised live check_jobs rows (9–10 Dec 2026,
// peak 26 waiting, covering the 10 Dec 00:44–06:40 UTC 1-slot backlog) across 1, 3 and 5 slots.
// Verifies:
//   1. Every queued job starts (at 1, 3 and 5 slots) and the replay exercises a real busy spell (5+ waiting).
//   2. No merge check waits behind a later-queued pre-review check except under the documented reserve /
//      starvation-turn rules (DR-056/BOS-1602 reserve on >=2 slots, BOS-3743 starved quick turn when no
//      merge is late, or BOS-4083 alternating turn on 1 slot after a merge ran).
//   3. On 1 slot, once both a >= MERGE_STARVE_MS merge and a >= QUICK_STARVE_MS pre-review check are
//      waiting, two pre-review checks never start back-to-back (BOS-4083 alternation holds under real load)
//      and survives a fresh checkQueue(db) restart mid-backlog.
//   4. Moving a freshly-queued merge to front (moveToFront / frontAt) during a starved-quick-check spell
//      starts it ahead of the >= QUICK_STARVE_MS pre-review checks.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";
import { DEC10_CHECK_ROWS } from "./fixtures/check-line-9-10-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

// BOS-4243: a project set to "before a release only" runs the full check (30 to 50 minutes) for every merge, not only for high
// and critical work. `fullMerges` plays the same live day with every merge check as a 40-minute full check.
const FULL_CHECK_MS = 40 * 60_000;

async function replayDec10(slots: number, opts: { fullMerges?: boolean } = {}) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Dec10 Replay ${slots}${opts.fullMerges ? " full" : ""}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

  let q = checkQueue(db);
  await q.setSlots(slots);

  // Non-reused rows in chronological order. Give each row its own ticket so same-letter rebuilds/retries
  // from the 24h window do not cancel each other while replaying under different slot counts.
  const source = DEC10_CHECK_ROWS.filter((r) => !r.reused && r.tree);
  const ticketIds = (
    await db
      .insert(tickets)
      .values(
        source.map((row, i) => ({
          companyId: co!.id,
          projectId: p!.id,
          title: `T-${row.who}-${i}`,
          number: i + 1,
          assigneeAgentId: dev!.id,
        })),
      )
      .returning({ id: tickets.id })
  ).map((t) => t.id);

  type Running = { jobId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; finishAt: number };
  type QueuedMeta = { jobId: string; ticketId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queuedAt: number; frontAt: number | null };

  const jobs = source
    .map((row, idx) => ({
      idx,
      ticketId: ticketIds[idx]!,
      kind: row.kind,
      scope: opts.fullMerges && row.kind === "merge" ? ("full" as const) : row.scope,
      queuedAt: Date.parse(row.queued),
      durMs: opts.fullMerges && row.kind === "merge" ? Math.max(FULL_CHECK_MS, (row.durationSec || 60) * 1000) : Math.max(10, row.durationSec || 60) * 1000,
    }))
    .sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);

  const running: Running[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  const mergeWaitViolations: string[] = [];
  const frontViolations: string[] = [];
  let backToBackPreWhileMergeLate = 0;
  let alternatedMergeTurns = 0;
  let maxWaiting = 0;
  let restartedMidBacklog = false;
  let movedMergeId: string | null = null;
  let movedMergeStartedAheadOfStarved = false;
  let lastStartedKind: "merge" | "pre_review" | null = null;

  let nextIdx = 0;

  const claimAt = async (nowMs: number) => {
    // Exercise a server restart (fresh checkQueue instance) partway through the first deep backlog.
    if (!restartedMidBacklog && waiting.size >= 5) {
      resetTrains();
      q = checkQueue(db);
      restartedMidBacklog = true;
    }

    // Once a starved pre-review check (>= QUICK_STARVE_MS) and a young merge (< MERGE_STARVE_MS) are
    // waiting together, exercise Move to front (BOS-4083) once during the replay.
    if (!movedMergeId) {
      const hasStarvedQuick = [...waiting.values()].some((w) => w.kind === "pre_review" && nowMs - w.queuedAt >= QUICK_STARVE_MS);
      const youngMerge = [...waiting.values()].find((w) => w.kind === "merge" && nowMs - w.queuedAt < MERGE_STARVE_MS);
      if (hasStarvedQuick && youngMerge) {
        const moved = await q.moveToFront(co!.id, youngMerge.ticketId, "CEO", "Fixes live", new Date(nowMs));
        if (moved) {
          youngMerge.frontAt = nowMs;
          movedMergeId = moved.id;
        }
      }
    }

    const hadLateMergeBefore = [...waiting.values()].some((w) => w.kind === "merge" && nowMs - w.queuedAt >= MERGE_STARVE_MS);
    const hadStarvedQuickBefore = [...waiting.values()].some((w) => w.kind === "pre_review" && nowMs - w.queuedAt >= QUICK_STARVE_MS);
    const prevStartedKind = lastStartedKind;

    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;

      const runningLong = running.filter((r) => r.kind === "merge" || r.scope === "full").length;

      // Verify Move to front jumped ahead of any waiting starved pre-review check.
      if (meta.jobId === movedMergeId) {
        const starvedStillWaiting = [...waiting.values()].some((w) => w.kind === "pre_review" && nowMs - w.queuedAt >= QUICK_STARVE_MS);
        if (starvedStillWaiting) movedMergeStartedAheadOfStarved = true;
      } else if (movedMergeId && waiting.has(movedMergeId) && meta.kind === "pre_review" && !(slots >= 2 && runningLong >= slots - 1)) {
        frontViolations.push(`pre_review ${meta.jobId} started ahead of moved-to-front merge ${movedMergeId}`);
      }

      // BOS-4083 1-slot alternation check: when both a late merge and a starved quick check wait,
      // two pre_review checks must never start back-to-back.
      if (slots === 1 && hadLateMergeBefore && hadStarvedQuickBefore) {
        if (prevStartedKind === "pre_review" && meta.kind === "pre_review") {
          backToBackPreWhileMergeLate++;
        }
        if (prevStartedKind === "pre_review" && meta.kind === "merge") {
          alternatedMergeTurns++;
        }
      }

      // BOS-3955 / BOS-3932 invariant: no merge check waits behind a pre-review check that queued after it,
      // except when DR-056/BOS-1602 reserves the last slot for quick checks on >=2 slots, or the pre-review
      // check is starved (>= QUICK_STARVE_MS) and it is not a merge's lifted turn.
      if (meta.kind === "pre_review") {
        const reservedForQuick = slots >= 2 && meta.scope === "quick" && runningLong >= slots - 1;
        const starvedQuick = nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        const mergeLifted = slots >= 2 ? hadLateMergeBefore : hadLateMergeBefore && prevStartedKind === "pre_review";
        const allowedStarvedTurn = starvedQuick && !mergeLifted;
        if (!reservedForQuick && !allowedStarvedTurn) {
          for (const w of waiting.values()) {
            if (w.kind === "merge" && w.queuedAt < meta.queuedAt) {
              mergeWaitViolations.push(`pre_review ${meta.jobId} (queued ${meta.queuedAt}) started ahead of earlier merge ${w.jobId} (queued ${w.queuedAt})`);
            }
          }
        }
      }

      waiting.delete(c.id);
      startedJobs.add(c.id);
      lastStartedKind = meta.kind;
      const src = jobs.find((x) => x.ticketId === c.ticketId)!;
      running.push({ jobId: c.id, kind: meta.kind, scope: meta.scope, finishAt: nowMs + src.durMs });
    }
    if (waiting.size > maxWaiting) maxWaiting = waiting.size;
  };

  while (nextIdx < jobs.length || running.length > 0) {
    const nextArrival = nextIdx < jobs.length ? jobs[nextIdx]!.queuedAt : Infinity;
    let nextFinish = Infinity;
    for (const r of running) if (r.finishAt < nextFinish) nextFinish = r.finishAt;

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
        const { job } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: j.ticketId,
          kind: j.kind,
          scope: j.scope,
          commit: `c-${j.idx}`,
          tree: `t-${j.idx}`,
          priority: 1,
          placeAt: new Date(j.queuedAt),
        });
        waiting.set(job.id, { jobId: job.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, queuedAt: j.queuedAt, frontAt: null });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }

  const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));

  return {
    total: jobs.length,
    started: startedJobs.size,
    remainingQueued: remainingQueued.length,
    mergeWaitViolations,
    frontViolations,
    backToBackPreWhileMergeLate,
    alternatedMergeTurns,
    maxWaiting,
    restartedMidBacklog,
    movedMergeId,
    movedMergeStartedAheadOfStarved,
  };
}

describe("24h live check-line replay 9–10 Dec (BOS-4083 / BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`replays all 223 non-reused 9–10 Dec live jobs at ${slots} slot(s): every job starts, no merge waits behind a later pre-review check, and 1-slot alternation + Move to front hold`, async () => {
      const r = await replayDec10(slots);
      expect(r.total).toBeGreaterThan(200);
      expect(r.started).toBe(r.total);
      expect(r.remainingQueued).toBe(0);
      expect(r.mergeWaitViolations).toEqual([]);
      expect(r.frontViolations).toEqual([]);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.restartedMidBacklog).toBe(true);
      if (slots === 1) {
        // Under the real 9–10 Dec load on 1 slot, the backlog crosses both starvation thresholds:
        // alternation must fire and two pre-review checks must never run back-to-back while a late merge waits.
        expect(r.backToBackPreWhileMergeLate).toBe(0);
        expect(r.alternatedMergeTurns).toBeGreaterThan(0);
        expect(r.movedMergeId).not.toBeNull();
        expect(r.movedMergeStartedAheadOfStarved).toBe(true);
      }
    }, 60_000);
  }

  // BOS-4243, under the BOS-3955 rule: "before a release only" turns every merge check into a full check. The queue's ordering
  // is not changed by it (the gate only picks the check's scope), so the same invariants must hold on the same live day with
  // every merge a 40-minute full check: all jobs start, none is stranded, and no merge waits behind a later pre-review check.
  for (const slots of [1, 3, 5]) {
    it(`the same day with every merge a 40-minute full check (before a release only) at ${slots} slot(s): every job starts and no merge waits behind a later pre-review check`, async () => {
      const r = await replayDec10(slots, { fullMerges: true });
      expect(r.total).toBeGreaterThan(200);
      expect(r.started).toBe(r.total);
      expect(r.remainingQueued).toBe(0);
      expect(r.mergeWaitViolations).toEqual([]);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.restartedMidBacklog).toBe(true);
    }, 60_000);
  }
});
