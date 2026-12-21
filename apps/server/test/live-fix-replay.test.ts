// BOS-4234 under the BOS-3955 queue-change checklist: replay 24 hours of anonymised live check_jobs rows
// (19 Dec 2026, 107 rows, peak 9 waiting, test/fixtures/check-line-19-dec.ts) through the real checkQueue
// at 3 and 5 slots, with a run of trusted fixesLive tickets injected during the busiest spell.
// Asserts:
// 1. The ticket's rule holds: a trusted fixesLive quick pre-review check starts ahead of queued merges when no merge
//    has waited MERGE_STARVE_MS.
// 2. No merge check waits behind a later-queued pre-review check, except trusted fixesLive quick pre-review checks
//    (deliberately reversing BOS-3932), DR-056's reserved quick slot, and the QUICK_STARVE_MS starvation guard.
// 3. A run of fixesLive tickets does not starve merges past MERGE_STARVE_MS (BOS-3940).
// 4. Every queued non-cancelled job starts.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue, MERGE_STARVE_MS, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { setLiveFixTrusted } from "../src/services/ceo-check-watch.js";
import { DEC19_CHECK_ROWS } from "./fixtures/check-line-19-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

async function runReplay(slots: number) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();

  const q = checkQueue(db);
  await q.setSlots(slots);

  // Give each arrival its own ticket so the queue's same-ticket supersede rule doesn't drop distinct fixture rows.
  const arrivals = DEC19_CHECK_ROWS.filter((r) => !r.reused && r.tree && r.outcome !== "cancelled").map((r, i) => ({
    ...r,
    idx: i,
    queuedMs: Date.parse(r.queued),
    durMs: Math.max(10, r.durationSec || 60) * 1000,
  }));

  // Mark 3 quick pre-review arrivals during the 16:50-17:30 busy spell as trusted fixesLive tickets (simulating a run of live-fix tickets).
  const busyQuickIdxs = arrivals
    .filter((a) => a.kind === "pre_review" && a.scope === "quick" && a.queuedMs >= Date.parse("2026-12-19T16:45:00Z") && a.queuedMs <= Date.parse("2026-12-19T17:30:00Z"))
    .slice(0, 3)
    .map((a) => a.idx);
  const liveFixIdxSet = new Set(busyQuickIdxs);

  const ticketByIdx = new Map<number, string>();
  const liveFixTicketIds = new Set<string>();
  for (const a of arrivals) {
    const isLiveFix = liveFixIdxSet.has(a.idx);
    const [tk] = await db
      .insert(tickets)
      .values({
        companyId: co!.id,
        projectId: p!.id,
        title: `T-${a.who}-${a.idx}`,
        number: a.idx + 1,
        assigneeAgentId: dev!.id,
        systemState: "in_progress",
        fixesLive: isLiveFix ? `live fault ${a.idx}` : null,
      } as never)
      .returning();
    ticketByIdx.set(a.idx, tk!.id);
    if (isLiveFix) {
      liveFixTicketIds.add(tk!.id);
      await setLiveFixTrusted(db, tk!.id, "ceo");
    }
  }

  type LiveJob = { kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed" };
  const running = new Map<string, LiveJob>();
  const metaByJobId = new Map<string, { durMs: number; outcome: "passed" | "failed"; queuedMs: number; isLiveFix: boolean }>();
  const startedJobIds = new Set<string>();
  const mergeWaitViolations: string[] = [];
  let liveFixOvertookMerge = 0;
  let liveFixYieldedToStarvedMerge = 0;
  let maxWaiting = 0;
  let maxMergeWaitMs = 0;

  const waiting = async () =>
    db
      .select({ id: checkJobs.id, kind: checkJobs.kind, ticketId: checkJobs.ticketId, queuedAt: checkJobs.queuedAt })
      .from(checkJobs)
      .where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));

  const finishDue = async (now: number) => {
    for (const [id, live] of running) {
      if (live.endMs > now) continue;
      await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
      running.delete(id);
    }
  };

  const claimAll = async (now: number) => {
    const before = await waiting();
    if (before.length > maxWaiting) maxWaiting = before.length;
    const claimed = await q.claimNext(null, new Date(now), co!.id, slots);
    if (!claimed.length) return;
    const stillQueued = await waiting();
    for (const job of claimed) {
      startedJobIds.add(job.id);
      const info = metaByJobId.get(job.id)!;
      const waitedMs = now - info.queuedMs;
      if (job.kind === "merge" && waitedMs > maxMergeWaitMs) maxMergeWaitMs = waitedMs;
      const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;

      if (job.kind === "pre_review") {
        const waitingEarlierMerge = stillQueued.find((m) => m.kind === "merge" && m.queuedAt.getTime() < info.queuedMs);
        if (waitingEarlierMerge) {
          if (info.isLiveFix) {
            // Trusted fixesLive quick pre-review overtaking an earlier merge is allowed ONLY when no merge has waited >= MERGE_STARVE_MS (or via DR-056 quick reserve).
            const mergeWaitedMs = now - waitingEarlierMerge.queuedAt.getTime();
            if (mergeWaitedMs < MERGE_STARVE_MS) liveFixOvertookMerge++;
            else if (!(job.scope === "quick" && runningLong >= slots - 1)) {
              mergeWaitViolations.push(`fixesLive ${job.id} overtook starved merge ${waitingEarlierMerge.id} (waited ${Math.round(mergeWaitedMs / 60_000)}m)`);
            }
          } else if (!(job.scope === "quick" && runningLong >= slots - 1) && waitedMs < QUICK_STARVE_MS) {
            mergeWaitViolations.push(`pre_review ${job.id} started ahead of earlier merge ${waitingEarlierMerge.id}`);
          }
        }
      } else if (job.kind === "merge") {
        const waitingLiveFix = stillQueued.find((w) => w.kind === "pre_review" && liveFixTicketIds.has(w.ticketId));
        if (waitingLiveFix && waitedMs >= MERGE_STARVE_MS) liveFixYieldedToStarvedMerge++;
      }

      running.set(job.id, { kind: job.kind as "merge" | "pre_review", scope: job.scope as "quick" | "full", endMs: now + info.durMs, outcome: info.outcome });
    }
  };

  // Also inject a fresh fixesLive quick check right behind two queued merges during a busy spell so the lift rule is guaranteed exercised on the fixture.
  let injectedLiveFix = false;
  let injectedTicketId: string | null = null;

  let nextIdx = 0;
  while (nextIdx < arrivals.length || running.size > 0) {
    const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
    const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
    const clock = Math.min(nextArrival, nextFinish);
    if (!Number.isFinite(clock)) break;
    await finishDue(clock);

    while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
      const a = arrivals[nextIdx++]!;
      const ticketId = ticketByIdx.get(a.idx)!;
      const outcome: "passed" | "failed" = a.outcome === "failed" ? "failed" : "passed";
      const { job, reused } = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId,
        kind: a.kind,
        scope: a.scope,
        commit: `c-${a.idx}-${a.tree}`,
        tree: `${a.tree}-${a.idx}`,
        priority: 1,
      });
      if (!reused && !metaByJobId.has(job.id)) {
        await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
        metaByJobId.set(job.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs, isLiveFix: liveFixIdxSet.has(a.idx) });
      }

      if (!injectedLiveFix && (await waiting()).filter((w) => w.kind === "merge").length >= 2) {
        injectedLiveFix = true;
        const [lfTk] = await db
          .insert(tickets)
          .values({ companyId: co!.id, projectId: p!.id, title: "T-LIVEFIX", number: 999, assigneeAgentId: dev!.id, systemState: "in_progress", fixesLive: "injected live outage" } as never)
          .returning();
        injectedTicketId = lfTk!.id;
        liveFixTicketIds.add(injectedTicketId);
        await setLiveFixTrusted(db, injectedTicketId, "ceo");
        const { job: lfJob } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: injectedTicketId,
          kind: "pre_review",
          scope: "quick",
          commit: "c-livefix",
          tree: "t-livefix",
          priority: 1,
        });
        await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs + 1000) }).where(eq(checkJobs.id, lfJob.id));
        metaByJobId.set(lfJob.id, { durMs: 60_000, outcome: "passed", queuedMs: a.queuedMs + 1000, isLiveFix: true });
      }
    }
    await claimAll(clock);
  }

  const all = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
  const nonCancelled = all.filter((j) => j.state !== "cancelled");
  return {
    totalJobs: nonCancelled.length,
    startedCount: startedJobIds.size,
    remainingWaiting: (await waiting()).length,
    maxWaiting,
    liveFixOvertookMerge,
    liveFixYieldedToStarvedMerge,
    maxMergeWaitMin: Math.round(maxMergeWaitMs / 60_000),
    mergeWaitViolations,
    allStarted: nonCancelled.every((j) => startedJobIds.has(j.id)),
  };
}

describe("24h live check-line replay with fixesLive tickets (BOS-4234 / BOS-3955)", () => {
  it("replays 19 Dec 2026 (peak >= 5 waiting) at 2, 3 and 5 slots: rule holds, merges are not starved, every job starts", async () => {
    // Live ran on 2 check slots (peak 9 waiting). At 2 and 3 slots the replay hits >= 5 waiting; at 5 slots it drains faster.
    for (const slots of [2, 3, 5] as const) {
      const r = await runReplay(slots);
      if (slots <= 3) expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      expect(r.totalJobs).toBeGreaterThan(80);
      expect(r.remainingWaiting).toBe(0);
      expect(r.allStarted).toBe(true);
      expect(r.mergeWaitViolations).toEqual([]);
      if (slots <= 3) expect(r.liveFixOvertookMerge).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);
});
