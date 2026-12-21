// BOS-4326 under the BOS-3955 checklist: replay 24.5 hours of anonymised live check_jobs rows from the day main was red on
// GitHub only (16-17 Dec, test/fixtures/check-line-16-17-dec.ts). The gate's own record of main stays green throughout; the
// watcher's "Main's CI is failing" failure is open from the start, naming ticket W (BOS-4303 in the live rows), until W's first
// merge check passes. Merge checks are queued as merge-rounds queues them (fixFirstReason decides fixesMain), and every claim
// runs syncFixFirst first, as the dispatcher's pump does. Verifies that:
// 1. The rule: each of W's merge checks (the live rows hold several attempts) is marked as it is queued, and while one waits,
//    every claim that starts anything starts it first; the CEO is told once, about W, with the failing run.
// 2. A GitHub-only red holds no merge: other merge checks start while it is open (unlike the gate's red in fix-first-replay).
// 3. No merge check waits behind a later-queued pre-review check, except DR-056's reserved quick slot and the 60-minute
//    starvation guard (as in check-line-replay.test.ts and fix-first-replay.test.ts).
// 4. Every queued job starts.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { fixFirstReason, syncFixFirst, type FixFirstPick } from "../src/services/fix-first.js";
import { DEC16_CHECK_ROWS, DEC16_FIX } from "./fixtures/check-line-16-17-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const RUN = "https://github.com/example/repo/actions/runs/1";

describe("24h live check-line replay with main red on GitHub only (BOS-4326 / BOS-3955)", () => {
  it("the watcher's ticket's merge check starts first, other merges are not held, no merge waits behind a later pre-review check, and every job starts", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}`, ticketPrefix: "BOS" }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);

    const slots = 5;
    const q = checkQueue(db);
    await q.setSlots(slots);

    const ticketByLetter = new Map<string, { id: string; projectId: string; fixesMergeCheck: boolean }>();
    let num = 0;
    for (const row of DEC16_CHECK_ROWS) {
      if (ticketByLetter.has(row.who)) continue;
      const [tk] = await db
        .insert(tickets)
        .values({ companyId: co!.id, projectId: p!.id, title: `T-${row.who}`, number: ++num, systemState: "review", diffFiles: [`apps/server/src/own-${row.who}.ts`] } as never)
        .returning();
      ticketByLetter.set(row.who, { id: tk!.id, projectId: p!.id, fixesMergeCheck: false });
    }
    const fixTicket = ticketByLetter.get(DEC16_FIX)!.id;

    // The red spell, as main-ci.ts records it: open from the first row until the fix's first merge check passes.
    const key = `main_ci:${p!.id}`;
    await db.insert(settings).values({ key, value: { status: { state: "failing", detail: "", at: "" }, seen: {}, open: { "CI / check / Run tests": { ticketId: fixTicket, workflow: "CI", runs: [RUN], job: "check", step: "Run tests", named: ["test/run-wakes.test.ts"], scope: ["apps/server/"] } } } });
    let red = true;

    const arrivals = DEC16_CHECK_ROWS.filter((r) => !r.reused && r.tree).map((r, i) => ({ ...r, idx: i, queuedMs: Date.parse(r.queued), durMs: Math.max(10, r.durationSec || 60) * 1000 }));

    type LiveJob = { kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed" };
    const running = new Map<string, LiveJob>();
    const metaByJobId = new Map<string, { durMs: number; outcome: "passed" | "failed"; queuedMs: number }>();
    const startedJobIds = new Set<string>();
    const mergeWaitViolations: string[] = [];
    const told: FixFirstPick[] = [];
    let maxWaiting = 0;
    // The fix's merge checks (a restack or a new attempt queues a new one and cancels the one still waiting).
    const fixJobs = new Set<string>();
    const fixMarked: boolean[] = [];
    let fixClaims = 0;
    let fixStarted = 0;
    const fixNotFirst: string[] = [];
    const otherMergesStartedWhileRed: string[] = [];

    const waiting = async () => db.select({ id: checkJobs.id, kind: checkJobs.kind, queuedAt: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));

    const finishDue = async (now: number) => {
      for (const [id, live] of running) {
        if (live.endMs > now) continue;
        await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
        running.delete(id);
        if (fixJobs.has(id) && red && live.outcome === "passed") {
          // The fix landed and GitHub's next run on main passed: the watcher drops the failure.
          await db.update(settings).set({ value: { status: { state: "green", detail: "", at: "" }, seen: {}, open: {} } }).where(eq(settings.key, key));
          red = false;
        }
      }
    };

    const claimAll = async (now: number) => {
      await syncFixFirst(db, new Date(now), async (pick) => (told.push(pick), true));
      const before = await waiting();
      const claimed = await q.claimNext(null, new Date(now), co!.id);
      if (!claimed.length) return;
      if (before.length > maxWaiting) maxWaiting = before.length;
      // While red, whenever the fix has a merge check waiting, the claim that starts anything starts it first.
      if (red && before.some((j) => fixJobs.has(j.id))) {
        fixClaims++;
        if (!fixJobs.has(claimed[0]!.id)) fixNotFirst.push(`claim at ${new Date(now).toISOString()} started ${claimed[0]!.ticketId} first`);
      }
      const stillQueued = await waiting();
      for (const job of claimed) {
        startedJobIds.add(job.id);
        if (fixJobs.has(job.id)) fixStarted++;
        if (red && job.kind === "merge" && job.ticketId !== fixTicket) otherMergesStartedWhileRed.push(job.id);
        const info = metaByJobId.get(job.id)!;
        const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
        if (job.kind === "pre_review") {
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
        const t = ticketByLetter.get(a.who)!;
        const outcome: "passed" | "failed" = a.outcome === "failed" ? "failed" : "passed";
        // A merge check is queued as merge-rounds queues it: fixesMain when the ticket is main's fix right now.
        const fixesMain = a.kind === "merge" && !!(await fixFirstReason(db, t));
        const { job, reused } = await q.enqueue({ companyId: co!.id, projectId: p!.id, ticketId: t.id, kind: a.kind, scope: a.scope, commit: `c-${a.idx}-${a.tree}`, tree: a.tree, priority: 1, ...(fixesMain ? { fixesMain: true } : {}) });
        if (reused || metaByJobId.has(job.id)) continue;
        await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
        metaByJobId.set(job.id, { durMs: a.durMs, outcome, queuedMs: a.queuedMs });
        if (a.who === DEC16_FIX && a.kind === "merge" && red) {
          fixJobs.add(job.id);
          fixMarked.push(fixesMain);
        }
      }
      await claimAll(clock);
    }

    // The window had real busy spells, and the red spell ended with the fix.
    expect(maxWaiting).toBeGreaterThanOrEqual(5);
    expect(fixJobs.size).toBeGreaterThan(0);
    expect(red).toBe(false);

    // 1. The rule: every merge check of the fix's is marked as queued and started first by the claim that starts anything,
    //    and the CEO is told once, about it.
    expect(fixMarked.every(Boolean)).toBe(true);
    expect(fixClaims).toBeGreaterThan(0);
    expect(fixStarted).toBeGreaterThan(0);
    expect(fixNotFirst).toEqual([]);
    expect(told.map((t) => t.ticketId)).toEqual([fixTicket]);
    expect(told[0]!.reason).toEqual({ why: "ci_ticket", runs: [RUN] });

    // 2. A GitHub-only red holds no merge: other merges ran while it was open, and the gate's own record stayed green.
    expect(otherMergesStartedWhileRed.length).toBeGreaterThan(0);
    const [proj] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, p!.id));
    expect(proj!.s).toBe("green");

    // 3. No merge waited behind a later-queued pre-review check.
    expect(mergeWaitViolations).toEqual([]);

    // 4. Every queued job started.
    expect(await waiting()).toHaveLength(0);
    const all = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    const nonCancelled = all.filter((j) => j.state !== "cancelled");
    expect(nonCancelled.length).toBeGreaterThan(200);
    for (const j of nonCancelled) expect(startedJobIds.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
  }, 60_000);
});
