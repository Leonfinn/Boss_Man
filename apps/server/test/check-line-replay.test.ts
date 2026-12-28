// BOS-3943 / BOS-3955: replay 24 hours of anonymized live check_jobs rows (6–7 Dec, peak 30 waiting)
// through holdForReview (including non-assignee CEO moves) and checkQueue.claimNext.
// Verifies that:
// 1. Every non-assignee holdForReview on an unchecked head queues a quick check and holds as Being checked.
// 2. No merge check waits behind a later-queued pre-review check (except when DR-056 reserves the last slot
//    for a quick check while slots-1 long jobs are already running).
// 3. Every non-cancelled queued job starts.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { checkRequestService } from "../src/services/check-request.js";
import { DEC7_CHECK_ROWS } from "./fixtures/check-line-7-dec.js";

// The replay is about 10,000 small queries with no slow one among them: 13 to 19 s on a busy machine, about 80 s on one CPU
// shared with busy loops, so the old 30 s limit failed merge checks of unrelated tickets (BOS-4770). This limit catches only a
// replay that never ends (a queue that stops serving); how fast the queue answers is not what this test is about.
const LIMIT_MS = 150_000;

const shared = openPglite();
afterAll(async () => (await shared).close());

const makeDiff = (tree: string, idx: number): WorkspaceDiff => ({
  baseCommit: "b",
  head: `head-${idx}-${tree}`,
  tree,
  commits: [{ sha: `head-${idx}-${tree}`, subject: "work" }],
  files: [],
  diff: "",
  truncated: false,
});

describe("24h live check-line replay (BOS-3943 / BOS-3955)", () => {
  it("replays 6–7 Dec check_jobs with non-assignee holds: no merge waits behind a later-queued pre-review check and every queued job starts", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();
    const [ceo] = await db.insert(agents).values({ companyId: co!.id, name: "CEO", role: "ceo", agentKind: "claude" } as never).returning();

    const slots = 5;
    const q = checkQueue(db);
    await q.setSlots(slots);

    // Create one ticket per anonymized letter label.
    const ticketByLetter = new Map<string, string>();
    let num = 0;
    for (const row of DEC7_CHECK_ROWS) {
      if (ticketByLetter.has(row.who)) continue;
      const [tk] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title: `T-${row.who}`, number: ++num, assigneeAgentId: dev!.id, systemState: "in_progress" } as never)
        .returning();
      ticketByLetter.set(row.who, tk!.id);
    }

    // Current diff fed to holdForReview for each incoming pre_review quick check.
    let currentDiff: WorkspaceDiff = makeDiff("t0", 0);
    const svc = checkRequestService(db, { diff: async () => currentDiff });

    // Non-reused rows in chronological order.
    const arrivals = DEC7_CHECK_ROWS.filter((r) => !r.reused && r.tree).map((r, i) => ({
      ...r,
      idx: i,
      queuedMs: Date.parse(r.queued),
      durMs: Math.max(10, r.durationSec || 60) * 1000,
    }));

    type LiveJob = { id: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed" };
    const running = new Map<string, LiveJob>();
    const metaByJobId = new Map<string, { durMs: number; outcome: "passed" | "failed"; queuedMs: number }>();
    const startedJobIds = new Set<string>();
    const mergeWaitViolations: string[] = [];
    let nonAssigneeHolds = 0;
    let maxWaiting = 0;

    let nextIdx = 0;
    let clock = arrivals[0]!.queuedMs;

    const finishDue = async (now: number) => {
      for (const [id, live] of running) {
        if (live.endMs <= now) {
          await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
          running.delete(id);
        }
      }
    };

    const claimAll = async (now: number) => {
      const claimed = await q.claimNext(null, new Date(now), co!.id);
      if (!claimed.length) return;
      const stillQueued = await db
        .select({ id: checkJobs.id, kind: checkJobs.kind, queuedAt: checkJobs.queuedAt })
        .from(checkJobs)
        .where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
      if (stillQueued.length > maxWaiting) maxWaiting = stillQueued.length;

      for (const job of claimed) {
        startedJobIds.add(job.id);
        const info = metaByJobId.get(job.id)!;
        // Count long jobs (merge or full) running before this claim (excluding this job if it was just added).
        const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
        if (job.kind === "pre_review") {
          // Under BOS-3932, a pre-review check may only start ahead of an earlier-queued merge check when
          // DR-056/BOS-1602 reserves the last slot for a quick check (runningLong >= slots - 1) OR the
          // pre-review check has waited >= 60 minutes (starvation guard).
          const waitingEarlierMerge = stillQueued.find((m) => m.kind === "merge" && m.queuedAt.getTime() < info.queuedMs);
          const waitedMs = now - info.queuedMs;
          if (waitingEarlierMerge && !(job.scope === "quick" && runningLong >= slots - 1) && waitedMs < 60 * 60_000) {
            mergeWaitViolations.push(`pre_review ${job.id} (queued ${info.queuedMs}) started ahead of earlier merge ${waitingEarlierMerge.id} (queued ${waitingEarlierMerge.queuedAt.getTime()})`);
          }
        }
        running.set(job.id, { id: job.id, kind: job.kind as "merge" | "pre_review", scope: job.scope as "quick" | "full", endMs: now + info.durMs, outcome: info.outcome });
      }
    };

    while (nextIdx < arrivals.length || running.size > 0) {
      const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
      const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
      clock = Math.min(nextArrival, nextFinish);
      if (!Number.isFinite(clock)) break;

      await finishDue(clock);

      while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
        const a = arrivals[nextIdx++]!;
        const ticketId = ticketByLetter.get(a.who)!;
        const outcome: "passed" | "failed" = a.outcome === "failed" ? "failed" : "passed";
        if (a.kind === "pre_review" && a.scope === "quick") {
          // Route half of pre-review quick checks through non-assignee (CEO) holdForReview to exercise BOS-3943 under real load.
          const mover = a.idx % 2 === 0 ? ceo!.id : dev!.id;
          await db.update(tickets).set({ systemState: "in_progress", checkHoldAt: null }).where(eq(tickets.id, ticketId));
          currentDiff = makeDiff(a.tree, a.idx);
          const res = await svc.holdForReview({ companyId: co!.id, agentId: mover, ticketId });
          if (res.held) {
            if (mover === ceo!.id) nonAssigneeHolds++;
            const [latest] = await db
              .select()
              .from(checkJobs)
              .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.state, "queued")));
            if (latest && !metaByJobId.has(latest.id)) {
              await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, latest.id));
              metaByJobId.set(latest.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs });
            }
          }
        } else {
          const { job, reused } = await q.enqueue({
            companyId: co!.id,
            projectId: p!.id,
            ticketId,
            kind: a.kind,
            scope: a.scope,
            commit: `c-${a.idx}-${a.tree}`,
            tree: a.tree,
            priority: 1,
          });
          if (!reused && !metaByJobId.has(job.id)) {
            await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
            metaByJobId.set(job.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs });
          }
        }
      }

      await claimAll(clock);
    }

    // Drain any remaining queued jobs if clock hit end of arrivals with idle slots.
    const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
    expect(remainingQueued).toHaveLength(0);

    // Every non-cancelled job that was enqueued must have started.
    const allJobs = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    const nonCancelled = allJobs.filter((j) => j.state !== "cancelled");
    expect(nonCancelled.length).toBeGreaterThan(200);
    for (const j of nonCancelled) {
      expect(startedJobIds.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
    }

    // Non-assignee holds were exercised extensively and the window had a real busy spell (5+ waiting).
    expect(nonAssigneeHolds).toBeGreaterThan(50);
    expect(maxWaiting).toBeGreaterThanOrEqual(5);

    // No merge check waited behind a later-queued pre-review check.
    expect(mergeWaitViolations).toEqual([]);
  }, LIMIT_MS);
});
