// BOS-4943 / BOS-3955: replay 24 hours of anonymised live check_jobs rows (26-27 Dec 2026, peak 16 waiting)
// through checkQueue (enqueue + claimNext/claimOn) on the real two-machine layout (3-slot runner + 2-slot worker).
// Verifies:
//   1. BOS-4943 reuse rule under real load: a narrowed merge job (non-null mergeBase) is reused only for a matching
//      mergeBase commit or matching mergeBaseTree (restart rebuild of identical code ahead), never across different
//      bases, un-narrowed merge requests, or pre_review requests on the same tree.
//   2. No merge check waits behind a later-queued pre-review check (except the documented kept quick slot, per-machine
//      last-slot reserve, or starvation turn).
//   3. Every queued job starts.
import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkWorkers, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, DEFAULT_SLOT_POLICY, MACHINE_RUNNER, QUICK_STARVE_MS, checkQueue, type CheckJob, type SlotMachine } from "../src/services/check-queue.js";
import { DEC26_27_CHECK_ROWS } from "./fixtures/check-line-26-27-dec.js";

// Generous ceiling so GitHub's shared runners and scripts/squeeze-test.sh pass while still catching a hang.
const LIMIT_MS = process.env.GITHUB_ACTIONS === "true" ? 180_000 : 150_000;
const hex = (n: number) => n.toString(16).padStart(40, "0");

const shared = openPglite();
afterAll(async () => (await shared).close());

describe("24h live check-line replay with narrowed merge-base reuse (BOS-4943 / BOS-3955)", () => {
  it("replays 26-27 Dec check_jobs through checkQueue: narrowed reuse holds, merges never wait behind later pre-review checks, and every queued job starts", async () => {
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

    const source = DEC26_27_CHECK_ROWS.filter((r) => !r.reused && r.tree && r.outcome !== "running");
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

    const [probeTicket, preProbeTicket] = await db
      .insert(tickets)
      .values([
        { companyId: co!.id, projectId: p!.id, title: "Probe", number: source.length + 1, assigneeAgentId: dev!.id },
        { companyId: co!.id, projectId: p!.id, title: "PreProbe", number: source.length + 2, assigneeAgentId: dev!.id },
      ])
      .returning({ id: tickets.id });

    type Meta = {
      jobId: string;
      ticketId: string;
      kind: "merge" | "pre_review";
      scope: "quick" | "full";
      tree: string;
      commit: string;
      mergeBase: string | null;
      mergeBaseTree: string | null;
      queuedMs: number;
      durMs: number;
      outcome: "passed" | "failed";
    };
    type Live = Meta & { machine: string; endMs: number };

    const meta = new Map<string, Meta>();
    const waiting = new Map<string, Meta>();
    const running = new Map<string, Live>();
    const started = new Set<string>();
    const mergeWaitViolations: string[] = [];
    const passedNarrowed: Meta[] = [];
    let maxWaiting = 0;
    let liveSameBaseReuses = 0;
    let liveRestartTreeReuses = 0;
    let passedSameBaseReuses = 0;
    let passedRestartTreeReuses = 0;
    let nextIdx = 0;

    // Assign realistic narrowed merge bases: when another merge is already in flight, stack on its commit and tree;
    // otherwise prepare on main's current synthetic tip (mergeBaseTree null).
    let mainSeq = 1;
    let rebuildSeq = 900_000;

    const arrivals = source
      .map((row, idx) => ({
        idx,
        ticketId: ticketIds[idx]!,
        kind: row.kind,
        scope: row.scope,
        queuedMs: Date.parse(row.queued),
        durMs: Math.max(10, row.durationSec || 60) * 1000,
        outcome: (row.outcome === "failed" ? "failed" : "passed") as "passed" | "failed",
        // Keep distinct trees across arrivals so every live row in the 24h window enters the queue unless probed.
        tree: `${row.tree}-${idx}`,
        commit: hex(10_000 + idx),
      }))
      .sort((a, b) => a.queuedMs - b.queuedMs || a.idx - b.idx);

    let clock = arrivals[0]!.queuedMs;

    const finishDue = async (now: number) => {
      for (const [id, live] of running) {
        if (live.endMs <= now) {
          await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
          running.delete(id);
          if (live.kind === "merge" && live.outcome === "passed" && live.mergeBase) {
            passedNarrowed.push(live);
            // Positive reuse probes during the live 24h replay: both exact base commit and restart-rebuilt commit
            // with the same mergeBaseTree must reuse this passed job without inserting a new row.
            const sameCommit = await q.enqueue({
              companyId: co!.id,
              projectId: p!.id,
              ticketId: probeTicket!.id,
              kind: "merge",
              scope: "full",
              commit: live.commit,
              tree: live.tree,
              mergeBase: live.mergeBase,
              mergeBaseTree: live.mergeBaseTree,
              command: "scripts/check-quick.sh",
            });
            expect(sameCommit.reused).toBe("passed");
            expect(sameCommit.job.id).toBe(live.jobId);
            passedSameBaseReuses++;

            if (live.mergeBaseTree) {
              const rebuilt = await q.enqueue({
                companyId: co!.id,
                projectId: p!.id,
                ticketId: probeTicket!.id,
                kind: "merge",
                scope: "full",
                commit: hex(rebuildSeq++),
                tree: live.tree,
                mergeBase: hex(rebuildSeq++),
                mergeBaseTree: live.mergeBaseTree,
                command: "scripts/check-quick.sh",
              });
              expect(rebuilt.reused).toBe("passed");
              expect(rebuilt.job.id).toBe(live.jobId);
              passedRestartTreeReuses++;
            }
          }
        }
      }
    };

    const longOn = (machine: string) => [...running.values()].filter((r) => r.machine === machine && (r.kind === "merge" || r.scope === "full")).length;
    const machineLimit = (machine: string) => (machine === MACHINE_RUNNER ? runnerLimit : workerLimit);
    const longRunning = () => [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;

    const claimAll = async (now: number) => {
      if (running.size >= capacity || waiting.size === 0) return;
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
        running.set(c.id, { ...info, machine, endMs: now + info.durMs });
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
        // Stack on an active merge when one is already queued or running; otherwise prepare on main's tip.
        const activeMerge =
          a.kind === "merge"
            ? ([...waiting.values()].reverse().find((w) => w.kind === "merge") ?? [...running.values()].find((r) => r.kind === "merge") ?? null)
            : null;
        const mergeBase = a.kind === "merge" ? (activeMerge ? activeMerge.commit : hex(mainSeq++)) : null;
        const mergeBaseTree = a.kind === "merge" && activeMerge ? activeMerge.tree : null;

        const res = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId: a.ticketId,
          kind: a.kind,
          scope: a.scope,
          commit: a.commit,
          tree: a.tree,
          mergeBase,
          mergeBaseTree,
          command: "scripts/check-quick.sh",
          requestedBy: dev!.id,
          placeAt: new Date(a.queuedMs),
        });
        expect(res.reused).toBeNull();
        const m: Meta = {
          jobId: res.job.id,
          ticketId: a.ticketId,
          kind: a.kind,
          scope: a.scope,
          tree: a.tree,
          commit: a.commit,
          mergeBase,
          mergeBaseTree,
          queuedMs: a.queuedMs,
          durMs: a.durMs,
          outcome: a.outcome,
        };
        meta.set(res.job.id, m);
        waiting.set(res.job.id, m);

        // Live-job reuse probes on narrowed merges: exact base commit and restart-rebuilt commit with same mergeBaseTree.
        if (a.kind === "merge" && mergeBase) {
          const sameLive = await q.enqueue({
            companyId: co!.id,
            projectId: p!.id,
            ticketId: a.ticketId,
            kind: "merge",
            scope: a.scope,
            commit: a.commit,
            tree: a.tree,
            mergeBase,
            mergeBaseTree,
            command: "scripts/check-quick.sh",
          });
          expect(sameLive.reused).toBe("live");
          expect(sameLive.job.id).toBe(res.job.id);
          liveSameBaseReuses++;

          if (mergeBaseTree) {
            const rebuiltLive = await q.enqueue({
              companyId: co!.id,
              projectId: p!.id,
              ticketId: a.ticketId,
              kind: "merge",
              scope: a.scope,
              commit: hex(rebuildSeq++),
              tree: a.tree,
              mergeBase: hex(rebuildSeq++),
              mergeBaseTree,
              command: "scripts/check-quick.sh",
            });
            expect(rebuiltLive.reused).toBe("live");
            expect(rebuiltLive.job.id).toBe(res.job.id);
            liveRestartTreeReuses++;
          }
        }
      }

      await claimAll(clock);
    }

    // 1. Every queued job from the 24h live replay started and drained cleanly.
    const remainingQueued = await db.select().from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));
    expect(remainingQueued).toHaveLength(0);
    const replayJobs = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    expect(replayJobs.length).toBe(arrivals.length);
    for (const j of replayJobs) {
      expect(started.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
    }

    // 2. Peak waiting depth >= 5 and no merge check waited behind a later-queued pre-review check.
    expect(maxWaiting).toBeGreaterThanOrEqual(5);
    expect(mergeWaitViolations).toEqual([]);

    // 3. BOS-4943 positive reuse probes ran on both head-on-main and stacked merges during the 24h replay.
    expect(liveSameBaseReuses).toBeGreaterThan(20);
    expect(liveRestartTreeReuses).toBeGreaterThan(10);
    expect(passedSameBaseReuses).toBeGreaterThan(20);
    expect(passedRestartTreeReuses).toBeGreaterThan(10);

    // 4. BOS-4943 negative probes against real passed narrowed merge jobs from the 24h replay:
    //    a narrowed pass must NEVER answer a different base, an un-narrowed merge request, or a pre_review request.
    const stackedSample = passedNarrowed.filter((m) => m.mergeBaseTree !== null).slice(0, 10);
    const headSample = passedNarrowed.filter((m) => m.mergeBaseTree === null).slice(0, 10);
    expect(stackedSample.length).toBeGreaterThan(0);
    expect(headSample.length).toBeGreaterThan(0);

    for (const sample of [...stackedSample, ...headSample]) {
      const otherBase = hex(rebuildSeq++);
      const diffTree = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId: probeTicket!.id,
        kind: "merge",
        scope: "full",
        commit: hex(rebuildSeq++),
        tree: sample.tree,
        mergeBase: otherBase,
        mergeBaseTree: `other-base-tree-${sample.tree}`,
        command: "scripts/check-quick.sh",
      });
      expect(diffTree.reused).toBeNull();
      expect(diffTree.job.id).not.toBe(sample.jobId);

      const diffNoTree = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId: probeTicket!.id,
        kind: "merge",
        scope: "full",
        commit: hex(rebuildSeq++),
        tree: sample.tree,
        mergeBase: hex(rebuildSeq++),
        mergeBaseTree: null,
        command: "scripts/check-quick.sh",
      });
      expect(diffNoTree.reused).toBeNull();
      expect(diffNoTree.job.id).not.toBe(sample.jobId);

      const unnarrowed = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId: probeTicket!.id,
        kind: "merge",
        scope: "full",
        commit: hex(rebuildSeq++),
        tree: sample.tree,
        mergeBase: null,
        command: "scripts/check-quick.sh",
      });
      expect(unnarrowed.reused).toBeNull();
      expect(unnarrowed.job.id).not.toBe(sample.jobId);

      const preReview = await q.enqueue({
        companyId: co!.id,
        projectId: p!.id,
        ticketId: preProbeTicket!.id,
        kind: "pre_review",
        scope: "quick",
        commit: hex(rebuildSeq++),
        tree: sample.tree,
        command: "scripts/check-quick.sh",
      });
      expect(preReview.reused).toBeNull();
      expect(preReview.job.id).not.toBe(sample.jobId);
    }
  }, LIMIT_MS);
});
