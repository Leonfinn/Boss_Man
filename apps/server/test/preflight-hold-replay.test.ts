// BOS-4231 under the BOS-3955 replay rule: 24 hours of anonymised live check_jobs rows (19 Dec 2026, letters for ticket ids,
// no agent or host names; test/fixtures/check-line-19-dec.ts) replayed through the real checkQueue and the real ci-preflight
// service. The changed send-back rule is that a passed quick check whose pre-review GitHub CI cannot start (a refused push)
// keeps the ticket in review as Being checked instead of sending it back to In progress, while a failed quick check still sends
// it back. The preflight service's own publish is refused (with changing host words) for the first half of the day and answers
// after; no ci state is stubbed. Asserted:
// 1. Passed hand-ins stay held while the push is refused, failed quick checks still go back, and every held ticket is
//    released by the retry sweep once the host answers.
// 2. No merge check waits behind a later-queued pre-review check (other than DR-056's reserved quick slot or the
//    QUICK_STARVE_MS starvation guard).
// 3. Every queued job starts.
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { MergeResult, WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, checkResults, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { CHECK_QUEUE_MODE_KEY, QUICK_STARVE_MS, checkQueue } from "../src/services/check-queue.js";
import { DEFER_RETRY_MS, ciPreflightService } from "../src/services/ci-preflight.js";
import { DEC19_CHECK_ROWS } from "./fixtures/check-line-19-dec.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const FAST = { pollMs: 5, graceMs: 50, ceilingMs: 2000, retryMs: 1 };
const cfg = { kind: "github" as const, apiBase: "https://api.example.com", owner: "example-org", repo: "example-repo" };
const wf = { path: "apps/runner/Dockerfile", added: 1, removed: 0 };

describe("24h live check-line replay with a refused GitHub CI push (BOS-4231 / BOS-3955)", () => {
  it("drives the recorded rows through the real preflight service and queue: holds during the refusal, sends failures back, releases later, every job starts, no merge waits behind a later pre-review check", async () => {
    const { db } = await shared;
    await db.delete(checkResults);
    await db.delete(checkJobs);
    await db.delete(settings);
    await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
    const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
    const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev", mainState: "green" }).returning();
    await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
    const [dev] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();

    const slots = 5;
    const q = checkQueue(db);
    await q.setSlots(slots);

    // Each arrival gets its own ticket so the queue's same-ticket supersede rule doesn't drop distinct fixture rows.
    const arrivals = DEC19_CHECK_ROWS.filter((r) => !r.reused && r.tree && r.outcome !== "cancelled" && r.outcome !== "running").map((r, i) => ({
      ...r,
      idx: i,
      queuedMs: Date.parse(r.queued),
      durMs: Math.max(10, r.durationSec || 60) * 1000,
    }));
    expect(arrivals.length).toBeGreaterThan(80);
    // The refusal lasts the first half of the recorded day; after that GitHub answers again.
    const first = arrivals[0]!.queuedMs;
    const last = arrivals[arrivals.length - 1]!.queuedMs;
    expect(last - first).toBeGreaterThanOrEqual(20 * 3_600_000);
    const refusalEnds = first + (last - first) / 2;

    const ticketByIdx = new Map<number, string>();
    for (const a of arrivals) {
      const [tk] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `T-${a.who}-${a.idx}`, number: a.idx + 1, assigneeAgentId: dev!.id, systemState: "in_progress" } as never).returning();
      ticketByIdx.set(a.idx, tk!.id);
    }

    const headFor = (a: (typeof arrivals)[number]) => `head-${a.idx}-${a.tree}`;
    const treeFor = (a: (typeof arrivals)[number]) => `${a.tree}-${a.idx}`;
    const makeDiff = (a: (typeof arrivals)[number]): WorkspaceDiff => ({ baseCommit: "b", head: headFor(a), tree: treeFor(a), commits: [{ sha: headFor(a), subject: "work" }], files: [wf], diff: "", truncated: false });

    // The real preflight service's publish: refused with changing host words while the refusal lasts, then answering.
    let refusePublish = true;
    let attempt = 0;
    const opened: string[] = [];
    const bounced: string[] = [];
    let heldThroughRefusal = 0;
    let failedSentBack = 0;
    let released = 0;
    const publish = vi.fn(async (commit: string): Promise<MergeResult> => {
      attempt++;
      if (refusePublish) throw new Error(`Couldn't push the merge commit to bossman-ci/x for the git host's CI: fatal: unable to access 'https://example.com/example-org/example-repo.git/': Failed to connect to example.com port 443 after ${100 + attempt * 13} ms: Connection timed out`);
      return { status: "published", branch: `bossman-ci/${commit}`, commit, hasWorkflows: true };
    });
    const ciStatus = async (_c: unknown, _t: string, sha: string) => (sha === "mainhead1" ? { state: "none" as const, waiting: [], failed: [] } : { state: "passed" as const, waiting: [], failed: [] });
    const hosts = { ciStatus, failures: async () => [], fileText: async () => null };
    // eslint-disable-next-line prefer-const -- the hold reads the service built after it
    let pf: ReturnType<typeof ciPreflightService>;
    const hold = checkHoldService(db, {
      openReviews: async (id) => void opened.push(id),
      wake: async (id) => void bounced.push(id),
      ci: (id, head) => pf.holdState(id, head),
    });
    pf = ciPreflightService(db, {
      hosts: hosts as never,
      timing: FAST,
      wake: async () => undefined,
      settleHold: (id) => hold.settle(id),
      context: async () => ({
        target: { cfg, token: "made-up-token" },
        prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }),
        publish,
        unpublish: async () => ({ status: "unpublished" }),
      }),
    });

    type LiveJob = { kind: "merge" | "pre_review"; scope: "quick" | "full"; endMs: number; outcome: "passed" | "failed"; ticketId: string; arrival: (typeof arrivals)[number] };
    const running = new Map<string, LiveJob>();
    const metaByJobId = new Map<string, { arrival: (typeof arrivals)[number]; outcome: "passed" | "failed" }>();
    const startedJobIds = new Set<string>();
    const mergeWaitViolations: string[] = [];

    const waiting = async () => db.select({ id: checkJobs.id, kind: checkJobs.kind, queuedAt: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.companyId, co!.id), eq(checkJobs.state, "queued")));

    /** The ticket's quick check ended: hand it in (review, Being checked) and settle it through the real hold and preflight. */
    const handIn = async (job: LiveJob, endedAt: number) => {
      const ticketId = job.ticketId;
      const a = job.arrival;
      await db.update(tickets).set({ systemState: "review", checkHoldAt: new Date(endedAt) }).where(eq(tickets.id, ticketId));
      if (job.outcome !== "passed") {
        expect(await hold.settle(ticketId)).toBe("bounced");
        failedSentBack++;
        return;
      }
      const refused = endedAt < refusalEnds;
      refusePublish = refused;
      await pf.start({ id: ticketId, companyId: co!.id, projectId: p!.id }, dev!.id, makeDiff(a));
      await vi.waitFor(async () => {
        const rows = await db.select().from(checkResults).where(and(eq(checkResults.ticketId, ticketId), inArray(checkResults.kind, ["ci_preflight_deferred", "ci_preflight"])));
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      if (refused) {
        // The changed rule: a real quick-check pass is kept, the ticket stays in review, and nobody is woken.
        expect(await hold.settle(ticketId)).toBe("waiting");
        const [nowT] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
        expect(nowT).toMatchObject({ systemState: "review" });
        expect(nowT!.checkHoldAt).not.toBeNull();
        heldThroughRefusal++;
      } else {
        await vi.waitFor(async () => expect((await db.select().from(tickets).where(eq(tickets.id, ticketId)))[0]!.checkHoldAt).toBeNull(), { timeout: 5000 });
        expect(t?.systemState).toBe("review");
        released++;
      }
    };

    const finishDue = async (now: number) => {
      for (const [id, live] of [...running]) {
        if (live.endMs > now) continue;
        await db.update(checkJobs).set({ state: live.outcome, endedAt: new Date(live.endMs) }).where(eq(checkJobs.id, id));
        running.delete(id);
        if (live.kind === "pre_review" && live.scope === "quick") await handIn(live, live.endMs);
      }
    };

    const claimAll = async (now: number) => {
      const claimed = await q.claimNext(null, new Date(now), co!.id, slots);
      if (!claimed.length) return;
      const stillQueued = await waiting();
      for (const job of claimed) {
        startedJobIds.add(job.id);
        const meta = metaByJobId.get(job.id)!;
        const info = meta.arrival;
        const runningLong = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
        if (job.kind === "pre_review") {
          const waitingEarlierMerge = stillQueued.find((m) => m.kind === "merge" && m.queuedAt.getTime() < info.queuedMs);
          const waitedMs = now - info.queuedMs;
          if (waitingEarlierMerge && !(job.scope === "quick" && runningLong >= slots - 1) && waitedMs < QUICK_STARVE_MS) {
            mergeWaitViolations.push(`pre_review ${job.id} started ahead of earlier merge ${waitingEarlierMerge.id}`);
          }
        }
        running.set(job.id, { kind: job.kind as "merge" | "pre_review", scope: job.scope as "quick" | "full", endMs: now + info.durMs, outcome: meta.outcome, ticketId: job.ticketId, arrival: info });
      }
    };

    let nextIdx = 0;
    let clock = 0;
    while (nextIdx < arrivals.length || running.size > 0) {
      const nextArrival = nextIdx < arrivals.length ? arrivals[nextIdx]!.queuedMs : Infinity;
      const nextFinish = running.size > 0 ? Math.min(...[...running.values()].map((r) => r.endMs)) : Infinity;
      clock = Math.min(nextArrival, nextFinish);
      if (!Number.isFinite(clock)) break;
      await finishDue(clock);
      while (nextIdx < arrivals.length && arrivals[nextIdx]!.queuedMs <= clock) {
        const a = arrivals[nextIdx++]!;
        const ticketId = ticketByIdx.get(a.idx)!;
        const outcome: "passed" | "failed" = a.outcome === "failed" ? "failed" : "passed";
        const { job } = await q.enqueue({
          companyId: co!.id,
          projectId: p!.id,
          ticketId,
          kind: a.kind,
          scope: a.scope,
          commit: headFor(a),
          tree: treeFor(a),
          priority: 1,
        });
        await db.update(checkJobs).set({ queuedAt: new Date(a.queuedMs) }).where(eq(checkJobs.id, job.id));
        metaByJobId.set(job.id, { arrival: a, outcome });
      }
      await claimAll(clock);
    }

    expect(heldThroughRefusal).toBeGreaterThan(0);
    expect(failedSentBack).toBeGreaterThan(0);
    expect(released).toBeGreaterThan(0);

    // The host answers again: every ticket still held from the refused spell is released by the retry sweep.
    refusePublish = false;
    const heldDeferrals = await db.select().from(checkResults).where(eq(checkResults.kind, "ci_preflight_deferred"));
    expect(heldDeferrals.length).toBeGreaterThan(0);
    const latestDeferralAt = Math.max(...heldDeferrals.map((r) => r.at.getTime()));
    const started = await pf.retryDeferred(new Date(latestDeferralAt + DEFER_RETRY_MS + 60_000));
    expect(started.started).toBeGreaterThan(0);
    await vi.waitFor(async () => {
      const stillHeld = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, co!.id), eq(tickets.systemState, "review")));
      for (const { id } of stillHeld) {
        const [t] = await db.select().from(tickets).where(eq(tickets.id, id));
        if (t?.checkHoldAt) await hold.settle(id);
      }
      const left = await db.select({ id: tickets.id, checkHoldAt: tickets.checkHoldAt }).from(tickets).where(and(eq(tickets.companyId, co!.id), eq(tickets.systemState, "review")));
      expect(left.filter((t) => t.checkHoldAt)).toEqual([]);
    }, { timeout: 10_000 });

    // Queue rules: every queued job starts, and no merge check waits behind a later-queued pre-review check.
    expect(await waiting()).toHaveLength(0);
    const allJobs = await db.select().from(checkJobs).where(eq(checkJobs.companyId, co!.id));
    expect(allJobs.length).toBeGreaterThan(80);
    const nonCancelled = allJobs.filter((j) => j.state !== "cancelled");
    for (const j of nonCancelled) expect(startedJobIds.has(j.id), `job ${j.id} (${j.kind}) never started`).toBe(true);
    expect(mergeWaitViolations).toEqual([]);
  }, 120_000);
});
