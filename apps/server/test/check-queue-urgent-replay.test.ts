// BOS-4518 / BOS-3955: replay 24 hours of anonymised live check_jobs rows (20-21 Dec 2026,
// test/fixtures/check-line-20-21-dec.ts, 305 rows, peak 51 waiting) through the real
// checkQueue at 1, 3 and 5 slots. The window includes the 21 Dec 16:38-17:31 incident where the
// urgent BOS-4516 quick check waited behind >= 60-min pre-review checks.
//
// The ticket's rule: an urgent (tier 0) or fixesMergeCheck pre-review check starts ahead of
// ordinary and background-lane pre-review checks that have waited >= QUICK_STARVE_MS.
//
// The BOS-3955 invariants asserted here:
//  1. Every queued job starts (at 1, 3 and 5 slots), and the replay exercises a real busy spell (5+ waiting).
//  2. No merge check waits behind a later-queued pre-review check, except the documented reserve /
//     starvation-turn rules (DR-056/BOS-1602 quick reserve on >= 2 slots, BOS-3743 starved quick turn
//     when no merge is late, BOS-4083 alternating turn on 1 slot after a merge ran) AND one intended
//     BOS-4518 difference from BOS-3932: an urgent (tier 0 / fixesMergeCheck) pre-review check may
//     start ahead of a young merge (queued < MERGE_STARVE_MS), but NEVER ahead of a late merge
//     (>= MERGE_STARVE_MS) or on a 1-slot merge's alternating turn.
//  3. No non-urgent pre-review check starts ahead of an earlier-queued urgent pre-review check.
//  4. On 1 slot, once both a >= MERGE_STARVE_MS merge and a pre-review check (starved or urgent) are
//     waiting, two pre-review checks never start back-to-back (an urgent check does not break a
//     merge's turn) and a fresh checkQueue(db) restart mid-backlog keeps the same order.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, settings, tickets } from "../src/db/schema.js";
import { checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";
import { DEC21_CHECK_ROWS } from "./fixtures/check-line-20-21-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());
beforeEach(() => resetTrains());

async function replayDec21(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Dec21 Replay ${slots}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude", title: "Developer" }).returning();

  let q = checkQueue(db);
  await q.setSlots(slots);

  // Give each row its own ticket so same-letter rebuilds/retries from the 24h window do not cancel each
  // other while replaying under different slot counts.
  const source = DEC21_CHECK_ROWS.filter((r) => r.tree);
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
          urgent: row.urgent ?? false,
        })),
      )
      .returning({ id: tickets.id })
  ).map((t) => t.id);

  type QueuedMeta = {
    jobId: string;
    ticketId: string;
    kind: "merge" | "pre_review";
    scope: "quick" | "full";
    queuedAt: number;
    urgent: boolean;
  };

  const jobs = source
    .map((row, idx) => ({
      idx,
      ticketId: ticketIds[idx]!,
      kind: row.kind,
      scope: row.scope,
      queuedAt: Date.parse(row.queued),
      durMs: Math.max(10, row.durationSec || 60) * 1000,
      urgent: !!row.urgent,
    }))
    .sort((a, b) => a.queuedAt - b.queuedAt || a.idx - b.idx);

  const running: { jobId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; finishAt: number }[] = [];
  const waiting = new Map<string, QueuedMeta>();
  const startedJobs = new Set<string>();
  const mergeWaitViolations: string[] = [];
  const urgentWaitViolations: string[] = [];
  let backToBackPreWhileMergeLate = 0;
  let alternatedMergeTurns = 0;
  let maxWaiting = 0;
  let restartedMidBacklog = false;
  let urgentAheadOfStarved = 0;
  let urgentAheadOfYoungMerge = 0;
  let urgentStarted = 0;
  let lastStartedKind: "merge" | "pre_review" | null = null;

  let nextIdx = 0;

  const claimAt = async (nowMs: number) => {
    if (!restartedMidBacklog && waiting.size >= 5) {
      resetTrains();
      q = checkQueue(db);
      restartedMidBacklog = true;
    }

    const hadLateMergeBefore = [...waiting.values()].some((w) => w.kind === "merge" && nowMs - w.queuedAt >= MERGE_STARVE_MS);
    const hadPreReviewTurnWaitingBefore = [...waiting.values()].some(
      (w) => w.kind === "pre_review" && (nowMs - w.queuedAt >= QUICK_STARVE_MS || w.urgent),
    );
    const prevStartedKind = lastStartedKind;

    const claimed = await q.claimNext(null, new Date(nowMs), co!.id);
    for (const c of claimed) {
      const meta = waiting.get(c.id);
      if (!meta) continue;

      const runningLong = running.filter((r) => r.kind === "merge" || r.scope === "full").length;

      // BOS-4083 1-slot alternation check: when both a late merge and a starved/urgent pre-review check wait,
      // two pre_review checks must never start back-to-back (an urgent check does not break a merge's turn).
      if (slots === 1 && hadLateMergeBefore && hadPreReviewTurnWaitingBefore) {
        if (prevStartedKind === "pre_review" && meta.kind === "pre_review") backToBackPreWhileMergeLate++;
        if (prevStartedKind === "pre_review" && meta.kind === "merge") alternatedMergeTurns++;
      }

      if (meta.kind === "pre_review") {
        if (meta.urgent) {
          urgentStarted++;
          if ([...waiting.values()].some((w) => w.kind === "pre_review" && !w.urgent && nowMs - w.queuedAt >= QUICK_STARVE_MS)) urgentAheadOfStarved++;
          if ([...waiting.values()].some((w) => w.kind === "merge" && w.queuedAt < meta.queuedAt && nowMs - w.queuedAt < MERGE_STARVE_MS)) urgentAheadOfYoungMerge++;
        }

        // BOS-3955 / BOS-3932 invariant with the intended BOS-4518 exception: no merge check waits behind a
        // pre-review check that queued after it, unless:
        //  - DR-056/BOS-1602 reserves the last slot for quick checks on >= 2 slots;
        //  - it is a starved or urgent pre-review check's turn (not a late merge's lifted/alternating turn);
        //  - an urgent pre-review check may overtake a YOUNG merge (< MERGE_STARVE_MS), never a late one.
        const reservedForQuick = slots >= 2 && meta.scope === "quick" && runningLong >= slots - 1;
        const starvedQuick = nowMs - meta.queuedAt >= QUICK_STARVE_MS;
        const mergeLifted = hadLateMergeBefore && (slots >= 2 || prevStartedKind === "pre_review");
        const allowedPreReviewTurn = !mergeLifted && (starvedQuick || meta.urgent);
        if (!reservedForQuick && !allowedPreReviewTurn) {
          for (const w of waiting.values()) {
            if (w.kind === "merge" && w.queuedAt < meta.queuedAt) {
              mergeWaitViolations.push(
                `${meta.urgent ? "urgent " : ""}pre_review ${meta.jobId} (queued ${meta.queuedAt}) started ahead of earlier merge ${w.jobId} (queued ${w.queuedAt}, waited ${Math.round((nowMs - w.queuedAt) / 60_000)}m)`,
              );
            }
          }
        }

        // The ticket's rule: a non-urgent pre-review check must not start ahead of an earlier-queued urgent one.
        if (!meta.urgent) {
          for (const w of waiting.values()) {
            if (w.kind === "pre_review" && w.urgent && w.queuedAt < meta.queuedAt) {
              urgentWaitViolations.push(`pre_review ${meta.jobId} started ahead of earlier urgent pre_review ${w.jobId}`);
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
        waiting.set(job.id, { jobId: job.id, ticketId: j.ticketId, kind: j.kind, scope: j.scope, queuedAt: j.queuedAt, urgent: j.urgent });
      }
      if (waiting.size > maxWaiting) maxWaiting = waiting.size;
      if (running.length < slots) await claimAt(nowMs);
    }
  }

  const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
  const urgentRows = source.filter((r) => r.urgent && r.kind === "pre_review").length;

  return {
    total: jobs.length,
    started: startedJobs.size,
    remainingQueued: remainingQueued.length,
    mergeWaitViolations,
    urgentWaitViolations,
    backToBackPreWhileMergeLate,
    alternatedMergeTurns,
    maxWaiting,
    restartedMidBacklog,
    urgentAheadOfStarved,
    urgentAheadOfYoungMerge,
    urgentStarted,
    urgentRows,
  };
}

describe("24h live check-line replay 20-21 Dec (BOS-4518 / BOS-3955)", () => {
  for (const slots of [1, 3, 5]) {
    it(`replays all 305 20-21 Dec live jobs at ${slots} slot(s): every job starts, urgent pre-review checks go ahead of starved non-urgent checks, and merge-starve protections hold`, async () => {
      const r = await replayDec21(slots);
      expect(r.total).toBe(305);
      expect(r.started).toBe(r.total);
      expect(r.remainingQueued).toBe(0);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.restartedMidBacklog).toBe(true);
      expect(r.mergeWaitViolations).toEqual([]);
      expect(r.urgentWaitViolations).toEqual([]);
      // Real data exercises the fix: the urgent tickets' pre-review checks started ahead of older starved checks
      // (and ahead of young merges). On 5 slots the queue drains before any check is starved at 16:38, so the
      // urgent-overtakes case is exercised at 1 and 3 slots; the unit tests cover the ordering at 1, 3 and 5 slots.
      expect(r.urgentStarted).toBe(r.urgentRows);
      if (slots < 5) {
        expect(r.urgentAheadOfStarved).toBeGreaterThan(0);
        expect(r.urgentAheadOfYoungMerge).toBeGreaterThan(0);
      }
      if (slots === 1) {
        // Under the real backlog on 1 slot, alternation fires and two pre-review checks never run back-to-back
        // while a late merge waits: an urgent pre-review check does not break a merge's turn.
        expect(r.backToBackPreWhileMergeLate).toBe(0);
        expect(r.alternatedMergeTurns).toBeGreaterThan(0);
      }
    }, 60_000);
  }
});
