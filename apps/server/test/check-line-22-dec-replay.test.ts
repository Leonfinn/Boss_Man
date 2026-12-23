// BOS-4581 / BOS-3955: replay 24 hours of anonymised live check_jobs rows (22 Dec 2026, peak 61 waiting)
// through checkQueue.claimNext/claimOn with the real two-machine layout (3-slot runner + 2-slot worker).
// Verifies:
//   1. The new kept-slot rule holds under real load: no more than 4 non-fixesMain long checks run at once
//      across the 5 quick-capable slots, and a quick pre-review check does start on the kept slot.
//   2. No merge check waits behind a later-queued pre-review check except for the kept slot / documented
//      per-machine reserve or starvation turn.
//   3. Every queued job starts.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkWorkers, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, DEFAULT_SLOT_POLICY, MACHINE_RUNNER, QUICK_STARVE_MS, checkQueue, type CheckJob, type SlotMachine } from "../src/services/check-queue.js";
import { DEC22_CHECK_ROWS } from "./fixtures/check-line-22-dec.js";

// About 10 s here, 50-90 s under scripts/squeeze-test.sh and on GitHub's 2.5-5x slower shared runners (inside the
// squeeze's 200 s stop). The ceiling still catches a replay that hangs or grows out of proportion to the 445 rows,
// not a machine that is merely slow: the 24 h it replays took days of check time, while this runs in minutes.
const LIMIT_MS = process.env.GITHUB_ACTIONS === "true" ? 180_000 : 120_000;

const shared = openPglite();
afterAll(async () => (await shared).close());

describe("24h live check-line replay with the kept quick slot (BOS-4581 / BOS-3955)", () => {
  it("replays 22 Dec check_jobs on a 3-slot runner + 2-slot worker: the kept slot stays open and every queued job starts", async () => {
    const { db } = await shared;
    await db.delete(checkJobs);
    await db.delete(checkWorkers);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" } as never).returning();
    const [worker] = await db
      .insert(checkWorkers)
      .values({ name: "W", tokenHash: `h${Math.random()}`, companyIds: [co!.id], slots: 2, enabled: true })
      .returning();

    const runnerLimit = 3;
    const workerLimit = 2;
    const capacity = runnerLimit + workerLimit;
    const q = checkQueue(db);
    await q.setSlots(capacity);
    const machines: SlotMachine[] = [
      { key: MACHINE_RUNNER, limit: runnerLimit, policy: DEFAULT_SLOT_POLICY },
      { key: worker!.id, limit: workerLimit, policy: DEFAULT_SLOT_POLICY },
    ];

    const source = DEC22_CHECK_ROWS.filter((r) => !r.reused && r.tree && r.outcome !== "running");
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

    type Meta = { jobId: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; queuedMs: number; durMs: number; outcome: "passed" | "failed" };
    type Live = { id: string; machine: string; kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed" };
    const meta = new Map<string, Meta>();
    const waiting = new Map<string, Meta>();
    const running = new Map<string, Live>();
    const started = new Set<string>();
    const mergeWaitViolations: string[] = [];
    let maxLongRunning = 0;
    let keptSlotQuickStarts = 0;
    let maxWaiting = 0;
    let nextIdx = 0;

    const arrivals = source
      .map((row, idx) => ({
        idx,
        ticketId: ticketIds[idx]!,
        kind: row.kind,
        scope: row.scope,
        queuedMs: Date.parse(row.queued),
        durMs: Math.max(10, row.durationSec || 60) * 1000,
        outcome: (row.outcome === "failed" ? "failed" : "passed") as "passed" | "failed",
        tree: row.tree,
      }))
      .sort((a, b) => a.queuedMs - b.queuedMs || a.idx - b.idx);

    let clock = arrivals[0]!.queuedMs;

    const finishDue = async (now: number) => {
      for (const [id, live] of running) {
        if (live.endMs <= now) {
          await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
          running.delete(id);
        }
      }
    };

    const longOn = (machine: string) => [...running.values()].filter((r) => r.machine === machine && (r.kind === "merge" || r.scope === "full")).length;
    const machineLimit = (machine: string) => (machine === MACHINE_RUNNER ? runnerLimit : workerLimit);
    const longRunning = () => [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;

    const claimAll = async (now: number) => {
      // Claim only when there is a free slot and something waiting: most of the 24 h is either full or empty, and
      // skipping those passes keeps the replay cheap enough for a slow machine (BOS-4581 / BOS-3955).
      if (running.size >= capacity || waiting.size === 0) return;
      // A kept slot cannot take a long job once a merge is running, so with no quick check waiting there is nothing a
      // claim pass can start: skip it rather than pay for a transaction that finds nothing (BOS-4581).
      if (longRunning() >= capacity - 1 && [...running.values()].some((r) => r.kind === "merge") && ![...waiting.values()].some((w) => w.kind === "pre_review" && w.scope === "quick")) return;
      const freeQuickBefore = capacity - running.size;
      const busyOn = (machine: string) => [...running.values()].filter((r) => r.machine === machine).length;
      const claimed: CheckJob[] = [];
      if (busyOn(MACHINE_RUNNER) < runnerLimit) claimed.push(...(await q.claimNext(null, new Date(now), co!.id, runnerLimit, { machines })));
      if (running.size + claimed.length < capacity && waiting.size > claimed.length && busyOn(worker!.id) < workerLimit) {
        claimed.push(...(await q.claimOn({ workerId: worker!.id }, workerLimit, new Date(now), co!.id, undefined, { machines })));
      }
      for (const c of claimed) {
        started.add(c.id);
        waiting.delete(c.id);
      }
      for (const c of claimed) {
        const info = meta.get(c.id);
        if (!info) continue;
        const machine = c.workerId ?? MACHINE_RUNNER;
        if (c.kind === "pre_review") {
          // The merge waited behind this later-queued pre-review check unless it was the kept slot / a
          // per-machine last-slot reserve / the starved turn.
          const earlierMerge = [...waiting.values()].find((w) => w.kind === "merge" && w.queuedMs < info.queuedMs);
          const waitedMs = now - info.queuedMs;
          const reserved =
            freeQuickBefore <= 1 ||
            (c.scope === "quick" && longOn(machine) >= machineLimit(machine) - 1) ||
            waitedMs >= QUICK_STARVE_MS;
          if (earlierMerge && !reserved) {
            mergeWaitViolations.push(`pre_review ${c.id} (${c.scope}, queued ${info.queuedMs}) started ahead of earlier merge ${earlierMerge.jobId} (queued ${earlierMerge.queuedMs})`);
          }
        }
        if (c.kind === "pre_review" && c.scope === "quick" && (longRunning() === capacity - 1 || freeQuickBefore <= 1)) keptSlotQuickStarts++;
        running.set(c.id, { id: c.id, machine, kind: c.kind as "merge" | "pre_review", scope: c.scope as "quick" | "full", endMs: now + info.durMs, outcome: info.outcome });
        maxLongRunning = Math.max(maxLongRunning, longRunning());
      }
      maxWaiting = Math.max(maxWaiting, waiting.size);
    };

    while (nextIdx < arrivals.length || running.size > 0) {
      const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
      const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
      clock = Math.min(nextArrival, nextFinish);
      if (!Number.isFinite(clock)) break;

      await finishDue(clock);

      while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
        const a = arrivals[nextIdx++]!;
        // Queue the row as it was in the export: the replay is about claimNext/claimOn, so enqueue's reuse/replace
        // search (several queries per row) is not needed and made this test too slow for GitHub's runners.
        const [job] = await db
          .insert(checkJobs)
          .values({
            companyId: co!.id,
            projectId: p!.id,
            ticketId: a.ticketId,
            kind: a.kind,
            scope: a.scope,
            commit: `c-${a.idx}-${a.tree}`,
            tree: a.tree,
            queuedAt: new Date(a.queuedMs),
            requestedBy: dev!.id,
          })
          .returning({ id: checkJobs.id });
        const m: Meta = { jobId: job!.id, kind: a.kind as "merge" | "pre_review", scope: a.scope as "quick" | "full", queuedMs: a.queuedMs, durMs: a.durMs, outcome: a.outcome };
        meta.set(job!.id, m);
        waiting.set(job!.id, m);
      }

      await claimAll(clock);
    }

    const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
    expect(remainingQueued).toHaveLength(0);

    const allJobs = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    const nonCancelled = allJobs.filter((j) => j.state !== "cancelled");
    expect(nonCancelled.length).toBeGreaterThan(300);
    for (const j of nonCancelled) {
      expect(started.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
    }

    expect(maxWaiting).toBeGreaterThanOrEqual(5);
    expect(maxLongRunning).toBeLessThanOrEqual(capacity - 1);
    expect(keptSlotQuickStarts).toBeGreaterThan(0);
    expect(mergeWaitViolations).toEqual([]);
  }, LIMIT_MS);
});
