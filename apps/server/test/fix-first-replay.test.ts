// BOS-3569 rule D under the BOS-3955 checklist: replay 24 hours of anonymized live check_jobs rows (6–7 Dec, peak 30 waiting,
// test/fixtures/check-line-7-dec.ts) with main turning red in the middle of a busy spell. The next ticket handed in to review
// changes main's red file; its quick check is queued through holdForReview (the move to review), and every claim runs
// syncFixFirst first, as the dispatcher's pump does. Verifies that:
// 1. The rule: the fix's quick check is marked as it is queued and starts at the first claim that starts anything, ahead of
//    every job queued before it; the CEO is told once.
// 2. No merge check waits behind a later-queued pre-review check, except while the red main holds merges (the hold is the
//    point) and DR-056's reserved quick slot / the 60-minute starvation guard (as in check-line-replay.test.ts).
// 3. Every queued job starts, the held merges included once main is green again.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { checkRequestService } from "../src/services/check-request.js";
import { syncFixFirst, type FixFirstPick } from "../src/services/fix-first.js";
import { MAIN_RED_KIND } from "../src/services/main-rerun.js";
import { DEC7_CHECK_ROWS } from "./fixtures/check-line-7-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const RED = "apps/server/test/stuck-ledger.test.ts";

const makeDiff = (tree: string, idx: number, files: string[] = []): WorkspaceDiff => ({
  baseCommit: "b",
  head: `head-${idx}-${tree}`,
  tree,
  commits: [{ sha: `head-${idx}-${tree}`, subject: "work" }],
  files: files.map((path) => ({ path, added: 1, removed: 0 })),
  diff: "",
  truncated: false,
});

describe("24h live check-line replay with a red main (BOS-3569 / BOS-3955)", () => {
  it("the fix's quick check starts first, no merge waits behind a later pre-review check outside the red hold, and every job starts", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();

    const slots = 5;
    const q = checkQueue(db);
    await q.setSlots(slots);

    const ticketByLetter = new Map<string, string>();
    let num = 0;
    for (const row of DEC7_CHECK_ROWS) {
      if (ticketByLetter.has(row.who)) continue;
      const [tk] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title: `T-${row.who}`, number: ++num, assigneeAgentId: dev!.id, systemState: "in_progress", diffFiles: [] } as never)
        .returning();
      ticketByLetter.set(row.who, tk!.id);
    }

    let currentDiff: WorkspaceDiff = makeDiff("t0", 0);
    const svc = checkRequestService(db, { diff: async () => currentDiff });

    const arrivals = DEC7_CHECK_ROWS.filter((r) => !r.reused && r.tree).map((r, i) => ({
      ...r,
      idx: i,
      queuedMs: Date.parse(r.queued),
      durMs: Math.max(10, r.durationSec || 60) * 1000,
    }));

    type LiveJob = { kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed" };
    const running = new Map<string, LiveJob>();
    const metaByJobId = new Map<string, { durMs: number; outcome: "passed" | "failed"; queuedMs: number }>();
    const startedJobIds = new Set<string>();
    const mergeWaitViolations: string[] = [];
    const told: FixFirstPick[] = [];
    let maxWaiting = 0;

    // The red spell: main turns red at the first arrival (past the first 50) that finds 5 or more jobs waiting, and green
    // again when the fix's quick check finishes.
    let red = false;
    let redAt = 0;
    let fixTicket: string | null = null;
    let fixJob: string | null = null;
    let fixStartedAt: number | null = null;
    let fixFirstBatch: string[] | null = null;
    const otherMergesStartedWhileRed: string[] = [];

    const waiting = async () => db.select({ id: checkJobs.id, kind: checkJobs.kind, queuedAt: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));

    const finishDue = async (now: number) => {
      for (const [id, live] of running) {
        if (live.endMs > now) continue;
        await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
        running.delete(id);
        if (id === fixJob && red) {
          await q.setMainState(p!.id, "green", "a".repeat(40), new Date(live.endMs));
          red = false;
        }
      }
    };

    const claimAll = async (now: number) => {
      // As checkDispatcher.pump: mark the fix first, then start what the free slots allow.
      await syncFixFirst(db, new Date(now), async (pick) => (told.push(pick), true));
      const before = await waiting();
      const claimed = await q.claimNext(null, new Date(now), co!.id);
      if (!claimed.length) return;
      if (before.length > maxWaiting) maxWaiting = before.length;
      if (fixJob && fixStartedAt === null && !fixFirstBatch) fixFirstBatch = claimed.map((j) => j.id);
      const stillQueued = await waiting();
      for (const job of claimed) {
        startedJobIds.add(job.id);
        if (job.id === fixJob) fixStartedAt = now;
        if (red && job.kind === "merge" && job.ticketId !== fixTicket) otherMergesStartedWhileRed.push(job.id);
        const info = metaByJobId.get(job.id)!;
        const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
        if (job.kind === "pre_review" && !red && job.id !== fixJob) {
          const waitingEarlierMerge = stillQueued.find((m) => m.kind === "merge" && m.queuedAt.getTime() < info.queuedMs);
          const waitedMs = now - info.queuedMs;
          if (waitingEarlierMerge && !(job.scope === "quick" && runningLong >= slots - 1) && waitedMs < 60 * 60_000) {
            mergeWaitViolations.push(`pre_review ${job.id} (queued ${info.queuedMs}) started ahead of earlier merge ${waitingEarlierMerge.id}`);
          }
        }
        running.set(job.id, { kind: job.kind as "merge" | "pre_review", scope: job.scope as "quick" | "full", endMs: now + info.durMs, outcome: info.outcome });
      }
    };

    let nextIdx = 0;
    while (nextIdx < arrivals.length || running.size > 0) {
      const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
      const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
      const clock = Math.min(nextArrival, nextFinish);
      if (!Number.isFinite(clock)) break;
      await finishDue(clock);

      while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
        const a = arrivals[nextIdx++]!;
        const ticketId = ticketByLetter.get(a.who)!;
        const outcome: "passed" | "failed" = a.outcome === "failed" ? "failed" : "passed";
        if (!redAt && a.idx >= 50 && (await waiting()).length >= 5) {
          red = true;
          redAt = a.queuedMs;
          await q.setMainState(p!.id, "red", "f".repeat(40), new Date(redAt));
          await db.insert(activity).values({ companyId: co!.id, kind: MAIN_RED_KIND, summary: "Main failed its own check", detail: { projectId: p!.id, files: [RED] }, at: new Date(redAt + 1) });
        }
        if (a.kind === "pre_review" && a.scope === "quick") {
          await db.update(tickets).set({ systemState: "in_progress", checkHoldAt: null }).where(eq(tickets.id, ticketId));
          // The first hand-in after main turns red is the fix: its branch changes the red file. Its ticket starts with no files recorded.
          const isFix = red && !fixTicket;
          currentDiff = makeDiff(a.tree, a.idx, isFix ? ["apps/server/src/services/stuck-ledger.ts", RED] : []);
          const res = await svc.holdForReview({ companyId: co!.id, agentId: dev!.id, ticketId });
          if (!res.held) continue;
          const [latest] = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.state, "queued")));
          if (latest && !metaByJobId.has(latest.id)) {
            await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, latest.id));
            metaByJobId.set(latest.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs });
            if (isFix) {
              fixTicket = ticketId;
              fixJob = latest.id;
              // Marked as it is queued (fixFirstOnEnqueue), before any pump.
              expect(latest.fixesMain).toBe(true);
            }
          }
        } else {
          const { job, reused } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId, kind: a.kind, scope: a.scope, commit: `c-${a.idx}-${a.tree}`, tree: a.tree, priority: 1 });
          if (!reused && !metaByJobId.has(job.id)) {
            await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
            metaByJobId.set(job.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs });
          }
        }
      }
      await claimAll(clock);
    }

    // The window had a real busy spell, and the red spell happened inside it.
    expect(maxWaiting).toBeGreaterThanOrEqual(5);
    expect(redAt).toBeGreaterThan(0);
    expect(fixJob).not.toBeNull();
    expect(red).toBe(false);

    // 1. The rule: the fix's quick check is the first job started after it was queued, and the CEO was told once, about it.
    expect(fixFirstBatch?.[0]).toBe(fixJob);
    expect(fixStartedAt).not.toBeNull();
    expect(told.map((t) => t.ticketId)).toEqual([fixTicket]);
    expect(told[0]!.reason).toEqual({ why: "touches", files: [RED] });

    // 2. No merge waited behind a later-queued pre-review check outside the red hold.
    expect(mergeWaitViolations).toEqual([]);

    // 3. Every queued job started, the merges held by the red main included.
    expect(await waiting()).toHaveLength(0);
    const all = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    const nonCancelled = all.filter((j) => j.state !== "cancelled");
    expect(nonCancelled.length).toBeGreaterThan(200);
    for (const j of nonCancelled) expect(startedJobIds.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
    // The red main held every other ticket's merge check while its fix ran (BOS-3247's hold is unchanged).
    expect(otherMergesStartedWhileRed).toEqual([]);
  }, 60_000);
});
