// BOS-4657: the committed 22 Dec fixture (24 hours of live check jobs from merge_line_records, ids as letters, no names or
// host details, up to 61 jobs waiting) run through the real check queue at 1, 3 and 5 slots, with an urgent ticket that
// clashes with every approved one arriving again and again while at least 5 jobs wait. It checks that
//   1. an urgent ticket that isn't ready to merge makes only the merge checks still waiting for a slot give way, and none that
//      is running; when it becomes ready, the running ones give way too;
//   2. no merge check waits behind a later-queued pre-review check (but for the slot kept for quick checks and the
//      single-slot starvation turn);
//   3. every queued job starts.
// The merges themselves (jobs stopped, stacks restarted) are in merge-train-ci.test.ts and merge-urgent-yield-mid-check.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { activity, agents, checkJobs, companies, projects, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { checkQueue, QUICK_STARVE_MS } from "../src/services/check-queue.js";
import { overlapHold, takeTurnWhenReady } from "../src/services/overlap-hold.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { clashAll, fakeTrialRunner } from "./helpers/trial-runner.js";
import { DEC22_CHECK_ROWS } from "./fixtures/check-line-22-dec.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterAll(async () => shared.close());

/** At least this long, on the replay's own clock, between two urgent arrivals, and this many at most (each one links every waiting merge check, the slow part). */
const URGENT_EVERY_MS = 3 * 60 * 60_000;
const URGENT_MOST = 4;
const FILE = "src/shared.ts";

async function replay(slots: number) {
  await shared.reset();
  const { db } = shared;
  const [co] = await db.insert(companies).values({ name: "Replay Co" }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Main" }).returning();
  const [dev, other] = await db
    .insert(agents)
    .values([
      { companyId: co!.id, name: "Dev", role: "worker", agentKind: "claude" },
      { companyId: co!.id, name: "Other", role: "worker", agentKind: "claude" },
    ])
    .returning();
  await db.delete(settings);
  const q = checkQueue(db);
  await q.setSlots(slots);
  const trial = await fakeTrialRunner(db, co!.id, clashAll(FILE));

  const rows = DEC22_CHECK_ROWS.filter((r) => !r.reused && r.outcome !== "running")
    .map((r) => ({ kind: r.kind, scope: r.scope, queuedAt: Date.parse(r.queued), durMs: Math.max(10, r.durationSec) * 1000 }))
    .sort((a, b) => a.queuedAt - b.queuedAt);
  type Job = (typeof rows)[number] & { jobId: string; ticketId: string; finishAt: number };
  const waiting = new Map<string, Job>();
  const running = new Map<string, Job>();
  const out = { total: rows.length, started: 0, maxWaiting: 0, urgentArrivals: 0, ranOnPast: 0, violations: [] as string[] };
  let nextUrgentAt = 0;

  /** Rows due by now join the queue; a merge check's ticket is approved and in the merge queue. */
  let next = 0;
  const arrive = async (now: number) => {
    while (next < rows.length && rows[next]!.queuedAt <= now) {
      const r = rows[next++]!;
      const at = new Date(r.queuedAt);
      const merge = r.kind === "merge";
      const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: `Job ${next}`, number: next, assigneeAgentId: dev!.id, systemState: merge ? "review" : "in_progress", ...(merge ? { diffFiles: [FILE] } : {}) }).returning({ id: tickets.id });
      if (merge) await db.insert(activity).values({ companyId: co!.id, ticketId: t!.id, kind: "merge_line", summary: "approved", detail: { event: "approved", by: "Reviewer" }, at });
      const [j] = await db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: r.kind, scope: r.scope, commit: `c-${next}`, tree: `t-${next}`, queuedAt: at, enqueuedAt: at }).returning({ id: checkJobs.id });
      waiting.set(j!.id, { ...r, jobId: j!.id, ticketId: t!.id, finishAt: Infinity });
    }
  };

  const claim = async (now: number) => {
    if (running.size >= slots || !waiting.size) return;
    for (const c of await q.claimNext(null, new Date(now), co!.id)) {
      const j = waiting.get(c.id)!;
      const long = [...running.values()].filter((r) => r.kind === "merge" || r.scope === "full").length;
      const keptForQuick = slots >= 2 && j.scope === "quick" && long >= slots - 1;
      const starvedTurn = slots === 1 && now - j.queuedAt >= QUICK_STARVE_MS;
      if (j.kind === "pre_review" && !keptForQuick && !starvedTurn) {
        for (const w of waiting.values()) if (w.kind === "merge" && w.queuedAt < j.queuedAt) out.violations.push(`pre-review check of ${new Date(j.queuedAt).toISOString()} started before the merge check of ${new Date(w.queuedAt).toISOString()}`);
      }
      waiting.delete(c.id);
      running.set(c.id, { ...j, finishAt: now + j.durMs });
      out.started++;
    }
  };

  /** An urgent ticket moves to review, is later approved, and lands (its links go with it). */
  const urgentArrives = async (now: number) => {
    const checking = [...running.values()].filter((j) => j.kind === "merge").map((j) => j.ticketId).sort();
    const queued = [...waiting.values()].filter((j) => j.kind === "merge").map((j) => j.ticketId).sort();
    if (waiting.size < 5 || !checking.length || !queued.length || now < nextUrgentAt || out.urgentArrivals >= URGENT_MOST) return;
    nextUrgentAt = now + URGENT_EVERY_MS;
    out.urgentArrivals++;
    const at = () => new Date(now);
    const [u] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "Urgent", number: 10_000 + out.urgentArrivals, assigneeAgentId: other!.id, systemState: "review", urgent: true, diffFiles: [FILE] }).returning({ id: tickets.id });
    const waitForU = async () => (await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, u!.id))).map((d) => d.id).sort();

    const r = await overlapHold(db, u!.id, { trial, now: at });
    expect(r).toMatchObject({ held: false, tested: "clash", unreadable: [] });
    expect([...(r.landsFirst ?? [])].sort()).toEqual(checking);
    expect(await waitForU()).toEqual(queued);
    out.ranOnPast += checking.length;

    await db.insert(activity).values({ companyId: co!.id, ticketId: u!.id, kind: "merge_line", summary: "approved", detail: { event: "approved", by: "Reviewer" }, at: at() });
    expect((await takeTurnWhenReady(db, u!.id, { trial, now: at })).sort()).toEqual(checking);
    expect(await waitForU()).toEqual([...checking, ...queued].sort());

    // It lands: gone from review, and nothing waits for it any more.
    await db.delete(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, u!.id));
    await db.delete(tickets).where(eq(tickets.id, u!.id));
  };

  while (next < rows.length || running.size) {
    const finish = Math.min(...[...running.values()].map((r) => r.finishAt), Infinity);
    const now = Math.min(next < rows.length ? rows[next]!.queuedAt : Infinity, finish);
    const done = [...running.values()].filter((r) => r.finishAt <= now);
    if (done.length) {
      // A finished job's ticket leaves with it, which keeps the replay's tables small and quick.
      await db.delete(checkJobs).where(inArray(checkJobs.id, done.map((d) => d.jobId)));
      await db.update(tickets).set({ systemState: "done", mergedAt: new Date(now) }).where(inArray(tickets.id, done.map((d) => d.ticketId)));
      for (const d of done) running.delete(d.jobId);
    }
    await arrive(now);
    out.maxWaiting = Math.max(out.maxWaiting, waiting.size);
    await claim(now);
    await urgentArrives(now);
  }
  return { ...out, stranded: waiting.size };
}

describe("24 hours of live check jobs with urgent same-files tickets arriving (BOS-4657)", () => {
  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: only waiting merge checks give way to an urgent ticket that isn't ready; order kept, and every job starts`, async () => {
      const r = await replay(slots);
      expect(r.total).toBeGreaterThan(300);
      expect(r.started).toBe(r.total);
      expect(r.stranded).toBe(0);
      expect(r.violations).toEqual([]);
      expect(r.maxWaiting).toBeGreaterThanOrEqual(5);
      // The case is really met, several times over.
      expect(r.urgentArrivals).toBeGreaterThanOrEqual(3);
      expect(r.ranOnPast).toBeGreaterThanOrEqual(r.urgentArrivals);
      // About 10 to 17 s here; the limit only catches a hang, on GitHub's slower machines too.
    }, 300_000);
  }
});
