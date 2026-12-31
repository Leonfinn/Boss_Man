// BOS-3908: direct tests for merge-land.ts (BOS-1904's landing start and retry loop), from the BOS-3903 coverage sweep.
// They import the moved functions rather than going through the review service, so the file's own branches are exercised:
// the CEO's retry and the owner/CEO stop (BOS-3542), claiming and starting a landing, and the one in-place retry land()
// makes after the merge gave up waiting for GitHub CI (BOS-3542; the wait itself lives in merge-ci-step.ts).
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite, type Db } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, reviewHolds, reviewRequests, runners, settings, tickets } from "../src/db/schema.js";
import { registerDecisionTools } from "../src/mcp-decisions.js";
import { checkDispatcher } from "../src/services/check-dispatcher.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue, MERGE_CANCELLED_CHECK_TEXT, SUPERSEDED_TEXT } from "../src/services/check-queue.js";
import { cancelMerge, claimLanding, land, retryHeldBy, retryMerge, startLanding } from "../src/services/merge-land.js";
import { otherMergeControls } from "../src/services/merge-control-log.js";
import { runnerBusy, runnerChecks } from "../src/services/runner-busy.js";
import { LOCK_RETRY_ATTEMPTS, ReviewError, ReviewHeldError, setLockRetryBase } from "../src/services/review-common.js";
import type { ReviewCtx } from "../src/services/review-ctx.js";

const LOCK_RETRY_DEFAULT = 60_000;
let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  setLockRetryBase(LOCK_RETRY_DEFAULT);
  await ctx?.close();
  ctx = undefined;
});

async function setup(overrides: Record<string, unknown> = {}) {
  const { db, close } = await openPglite();
  ctx = { close };
  const [co] = await db.insert(companies).values({ name: `Co ${randomBytes(4).toString("hex")}` }).returning();
  const [worker] = await db.insert(agents).values({ companyId: co!.id, name: "Engineer", role: "worker", agentKind: "claude" }).returning();
  const [project] = await db.insert(projects).values({ companyId: co!.id, name: "Customer app", repoUrl: "https://github.com/example/app.git", verifyCommand: "pnpm test" }).returning();
  let n = 0;
  const ticket = async (systemState: "review" | "backlog" | "in_progress" = "review") => {
    n++;
    const [t] = await db
      .insert(tickets)
      .values({ companyId: co!.id, projectId: project!.id, title: `T${n}`, branch: `bossman/t${n}`, risk: "low", systemState, assigneeAgentId: worker!.id })
      .returning();
    return t!;
  };
  const approve = (ticketId: string) => db.insert(reviewRequests).values({ ticketId, kind: "code", round: 1, seq: 0, status: "approved", decidedAt: new Date() });
  const landings = new Map<string, { state: "running" | "finished"; startedAt?: string; command?: string | null; startedBy?: string; outcome?: string }>();
  const phases = new Map<string, string>();
  const beats: string[] = [];
  const ticketWithRepo = async (ticketId: string, companyId?: string) => {
    const [row] = await db
      .select({ t: tickets, repoUrl: projects.repoUrl, defaultBranch: projects.defaultBranch, verifyCommand: projects.verifyCommand, deepVerifyCommand: projects.deepVerifyCommand, landing: projects.landing })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(eq(tickets.id, ticketId));
    if (!row || (companyId && row.t.companyId !== companyId)) throw new ReviewError(404, "No such ticket.");
    return row;
  };
  const reviewCtx: any = {
    db,
    landings,
    phases,
    beatNow: async (id: string) => void beats.push(id),
    landingStale: async () => false,
    ownerSignoffOpen: async () => false,
    refuseIfHeld: async () => {},
    holdForGateFault: async () => null,
    now: () => new Date(),
    mergeStuck: async () => {},
    checkStuck: async () => {},
    tellCeo: async () => {},
    setGitNote: async () => {},
    ticketWithRepo,
    queue: checkQueue(db),
    deps: { isLeader: () => true, runners: { isSettling: () => false } },
    gitRetried: new Map<string, boolean>(),
    pushing: new Set<string>(),
    ...overrides,
  } as unknown as ReviewCtx;
  // `self` is what the moved functions call back into through `this`; each is the real function unless a test stubs it.
  const self: any = {
    claimLanding: (id: string, reviewer: string) => claimLanding.call(self, reviewCtx, id, reviewer),
    startLanding: (id: string, reviewer: string, runId?: string | null, opts?: unknown) => startLanding.call(self, reviewCtx, id, reviewer, runId, opts as never),
    land: (id: string, reviewer: string, runId?: string | null, opts?: unknown) => land.call(self, reviewCtx, id, reviewer, runId, opts as never),
    afterLandingSweep: async () => {},
    retryHeldBy: async () => [],
    releaseHolds: async () => [],
    landOnce: async () => ({ outcome: "merged", delivered: null }),
  };
  const rows = (ticketId: string) => db.select().from(activity).where(eq(activity.ticketId, ticketId));
  return { db, co: co!, worker: worker!, project: project!, ticket, approve, rows, ctx: reviewCtx, landings, phases, beats, self };
}

// Drives the real `review` MCP tool (registerDecisionTools) without HTTP: a fake server captures the registered
// handlers, so a test can press cancel_merge as a given agent and see what the tool does. cancelMerge itself checks
// no role; the "only the CEO" guard lives in this tool (mcp-decisions.ts), which is what this exercises.
function reviewToolHandler(db: Db, scope: { companyId: string; agentId: string }, services: Record<string, unknown> = {}) {
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
  const fakeServer = {
    registerTool: (name: string, _cfg: unknown, handler: (input: Record<string, unknown>) => Promise<unknown>) => void handlers.set(name, handler),
  };
  registerDecisionTools(fakeServer as never, db, services as never, { ...scope, runId: randomUUID() } as never, () => undefined);
  return handlers.get("review")!;
}

describe("retryMerge: the CEO starts a fresh attempt on approved work (BOS-684)", () => {
  it("records the retry and starts a landing", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await s.approve(t.id);
    const started: unknown[][] = [];
    s.self.startLanding = async (...a: unknown[]) => (started.push(a), { state: "running", startedAt: "now", command: null, startedBy: "the CEO (retrying the merge)" });
    const r = await retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id });
    expect(r).toMatchObject({ state: "running" });
    expect(started).toHaveLength(1);
    expect(started[0]!.slice(0, 2)).toEqual([t.id, "the CEO (retrying the merge)"]);
    expect((await s.rows(t.id)).some((row) => row.kind === "merge_retried")).toBe(true);
  });

  it("re-queues a landing whose earlier attempt failed, and a stale one", async () => {
    const s = await setup({ landingStale: async () => true });
    const t = await s.ticket("review");
    await s.approve(t.id);
    s.landings.set(t.id, { state: "finished", outcome: "check_stuck" });
    const started: unknown[][] = [];
    s.self.startLanding = async (...a: unknown[]) => (started.push(a), { state: "running", startedAt: "now", command: null, startedBy: "x" });
    await retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id });
    // A stale "running" marker is replaced the same way (landingStale is true here).
    s.landings.set(t.id, { state: "running", startedAt: "then" });
    await retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id });
    expect(started).toHaveLength(2);
  });

  it("a repeat call while the new landing runs does not start a second one", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await s.approve(t.id);
    const started: unknown[][] = [];
    // The first call claims the marker the way the real startLanding does.
    s.self.startLanding = async (...a: unknown[]) => {
      started.push(a);
      s.landings.set(t.id, { state: "running", startedAt: String(started.length) });
      return { state: "running", startedAt: String(started.length), command: null, startedBy: "x" };
    };
    await retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id });
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toThrow(/already being checked and merged/);
    expect(started).toHaveLength(1);
  });

  it("refuses a ticket that is not in review", async () => {
    const s = await setup();
    const t = await s.ticket("backlog");
    await s.approve(t.id);
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toThrow(/isn't in review/);
  });

  it("refuses approved-looking work whose newest review has not passed", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await s.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, seq: 0, status: "pending" });
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toThrow(/isn't approved yet/);
  });

  it("refuses while a merge is already running and not stale", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await s.approve(t.id);
    s.landings.set(t.id, { state: "running", startedAt: "now" });
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toThrow(/already being checked and merged/);
  });

  it("refuses while the owner's sign-off card is open", async () => {
    const s = await setup({ ownerSignoffOpen: async () => true });
    const t = await s.ticket("review");
    await s.approve(t.id);
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toThrow(/sign-off is open/);
  });

  it("refuses while a hold is open, without recording a retry", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await s.approve(t.id);
    await s.db.insert(reviewHolds).values({ ticketId: t.id, reason: "the reviewer holds it" });
    await expect(retryMerge.call(s.self, s.ctx, t.id, { byAgentId: s.worker.id, companyId: s.co.id })).rejects.toBeInstanceOf(ReviewHeldError);
    expect((await s.rows(t.id)).some((row) => row.kind === "merge_retried")).toBe(false);
  });
});

describe("cancelMerge: the owner or CEO stops an attempt in place (BOS-3542)", () => {
  // cancelMerge itself checks no role: it records whoever was let through, keeping the label and agent on the line.
  // Who is allowed through (only the CEO through MCP, the owner on the ticket page) is checked where it is exposed,
  // and the test below drives that real guard (a manager is refused); see also review-kinds.test.ts's cancel_merge case.
  it.each(["the CEO (Ada)", "the owner (Cy)"])("stops an attempt for %s, recording who asked", async (by) => {
    const s = await setup();
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: "now" });
    const r = await cancelMerge.call(s.self, s.ctx, t.id, { by, byAgentId: by === "the owner (Cy)" ? null : s.worker.id, companyId: s.co.id });
    expect(r).toEqual({ stopped: true, stoppedChecks: [] });
    const rows = await s.rows(t.id);
    expect(rows.some((row) => row.kind === "merge_cancelled" && row.summary.includes(by))).toBe(true);
    expect(rows.some((row) => row.kind === "merge_line" && (row.detail as { event?: string; to?: string; by?: string })?.event === "left" && (row.detail as { to?: string }).to === "cancelled" && (row.detail as { by?: string }).by === by)).toBe(true);
    // Stopping writes the "left" row the landing reads; the marker itself is cleared when that landing ends.
    expect(s.landings.get(t.id)?.state).toBe("running");
  });

  // BOS-4110: stopping a merge also stops its running check job on the runner, frees the slot for the next check,
  // and stops a runner drain from waiting on it.
  it("stops a running merge check, frees its slot for the next check, and clears the runner drain wait", async () => {
    const s = await setup();
    await s.db.insert(settings).values([{ key: CHECK_QUEUE_MODE_KEY, value: "server" }, { key: "check_slots", value: 1 }]);
    await s.db.insert(runners).values({ companyId: s.co.id, tokenHash: `h-${randomBytes(4).toString("hex")}` } as never);
    const sent: Array<{ runnerId: string; command: any }> = [];
    const dispatcher = checkDispatcher(s.db, {
      drainPending: async () => false,
      send: (runnerId, command) => (sent.push({ runnerId, command }), true),
      isConnected: () => true,
      can: () => true,
      wake: async () => undefined,
    });
    s.ctx.deps.cancelCheck = (jobId: string, reason: string) => dispatcher.cancel(jobId, reason);

    const t1 = await s.ticket("review");
    const t2 = await s.ticket("review");
    const q = checkQueue(s.db);
    const j1 = (await q.enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t1.id, kind: "merge", scope: "full", commit: "c1", tree: "tree-1" } as never)).job;
    const j2 = (await q.enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t2.id, kind: "merge", scope: "full", commit: "c2", tree: "tree-2" } as never)).job;
    await dispatcher.pump();
    expect(sent[0]!.command).toMatchObject({ type: "check.run", jobId: j1.id });

    // Before cancel: runner drain sees j1 running on the runner.
    const now = new Date();
    expect((await runnerBusy(s.db, true, now)).checksTotal).toBe(1);
    expect((await runnerChecks(s.db, now)).map((c) => c.id)).toEqual([j1.id]);

    s.landings.set(t1.id, { state: "running", startedAt: now.toISOString() });
    sent.length = 0;
    const r = await cancelMerge.call(s.self, s.ctx, t1.id, { by: "the CEO (Ada)", byAgentId: s.worker.id, companyId: s.co.id });
    expect(r).toEqual({ stopped: true, stoppedChecks: [{ id: j1.id, was: "running" }] });

    // j1 is cancelled in DB, check.cancel was sent to the runner, and j2 immediately took the freed slot.
    const [j1After] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, j1.id));
    expect(j1After).toMatchObject({ state: "cancelled", reason: MERGE_CANCELLED_CHECK_TEXT });
    expect(sent.some((m) => m.command.type === "check.cancel" && m.command.jobId === j1.id)).toBe(true);
    expect(sent.some((m) => m.command.type === "check.run" && m.command.jobId === j2.id)).toBe(true);
    // Runner drain no longer waits for j1 (only j2, which is now running in the freed slot).
    expect((await runnerChecks(s.db, new Date())).map((c) => c.id)).toEqual([j2.id]);
  });

  // BOS-4110: with no other check waiting, a runner drain wait drops to 0 checks immediately after cancel_merge.
  it("drops the runner drain's running-check count to zero when the only running merge check is cancelled", async () => {
    const s = await setup();
    await s.db.insert(settings).values([{ key: CHECK_QUEUE_MODE_KEY, value: "server" }, { key: "check_slots", value: 1 }]);
    await s.db.insert(runners).values({ companyId: s.co.id, tokenHash: `h-${randomBytes(4).toString("hex")}` } as never);
    const dispatcher = checkDispatcher(s.db, {
      drainPending: async () => false,
      send: () => true,
      isConnected: () => true,
      can: () => true,
      wake: async () => undefined,
    });
    s.ctx.deps.cancelCheck = (jobId: string, reason: string) => dispatcher.cancel(jobId, reason);

    const t = await s.ticket("review");
    const j = (await checkQueue(s.db).enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "c1", tree: "tree-1" } as never)).job;
    await dispatcher.pump();
    expect((await runnerBusy(s.db, true)).checksTotal).toBe(1);
    expect((await runnerChecks(s.db, new Date())).map((c) => c.id)).toEqual([j.id]);

    s.landings.set(t.id, { state: "running", startedAt: new Date().toISOString() });
    await cancelMerge.call(s.self, s.ctx, t.id, { by: "the CEO (Ada)", byAgentId: s.worker.id, companyId: s.co.id });

    expect((await runnerBusy(s.db, true)).checksTotal).toBe(0);
    expect(await runnerChecks(s.db, new Date())).toEqual([]);
  });

  // BOS-4110: cancel_merge's reply says whether a running check was stopped, in plain words (no job id).
  it("cancel_merge MCP reply reports whether a running check was stopped, a queued check was cancelled, or none was active", async () => {
    const s = await setup();
    const [ceo] = await s.db.insert(agents).values({ companyId: s.co.id, name: "Ada", role: "ceo", agentKind: "claude" }).returning();
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: new Date().toISOString() });
    const call = reviewToolHandler(s.db, { companyId: s.co.id, agentId: ceo!.id }, {
      review: { cancelMerge: (id: string, input: any) => cancelMerge.call(s.self, s.ctx, id, input) },
    });

    // Case 1: no check running or queued
    const none = (await call({ action: "cancel_merge", ticketId: t.id })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(none.isError).toBeFalsy();
    expect(none.content[0]!.text).toContain("No merge check was running or queued.");

    // Case 2: queued merge check
    const queued = (await checkQueue(s.db).enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "cq", tree: "tree-q" } as never)).job;
    const qReply = (await call({ action: "cancel_merge", ticketId: t.id })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(qReply.isError).toBeFalsy();
    expect(qReply.content[0]!.text).toContain("Its queued merge check was cancelled (none was running).");
    expect((await s.db.select().from(checkJobs).where(eq(checkJobs.id, queued.id)))[0]!.state).toBe("cancelled");

    // Case 3: running merge check
    const running = (await checkQueue(s.db).enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "cr", tree: "tree-r" } as never)).job;
    await s.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, running.id));
    const rReply = (await call({ action: "cancel_merge", ticketId: t.id })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(rReply.isError).toBeFalsy();
    expect(rReply.content[0]!.text).toContain("Its running merge check was stopped and the slot freed.");
    expect(rReply.content[0]!.text).not.toContain(running.id);
  });

  // BOS-4110: the landing polls for the "left" row and may cancel its own check before cancel_merge gets to it.
  it("still reports the running check when the landing stopped it first", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    const q = checkQueue(s.db);
    const j = (await q.enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId: t.id, kind: "merge", scope: "full", commit: "c1", tree: "tree-1" } as never)).job;
    await s.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, j.id));
    s.landings.set(t.id, { state: "running", startedAt: new Date().toISOString() });
    // The landing's cancel lands between the stop being asked for and cancelMerge's own: its answer is then "nothing to cancel".
    s.ctx.deps.cancelCheck = async (id: string, reason: string) => {
      await q.cancel(id, "The ticket left review, so its merge check was stopped.");
      return q.cancel(id, reason);
    };
    const r = await cancelMerge.call(s.self, s.ctx, t.id, { by: "the CEO (Ada)", byAgentId: s.worker.id, companyId: s.co.id });
    expect(r.stoppedChecks).toEqual([{ id: j.id, was: "running" }]);
  });

  // BOS-4223: 11 Dec 11:30:09, the CEO stopped BOS-4128's merge while its merge check ran; the ticket stayed in review, so
  // the landing's left-review cancel left the job running to 11:47:58, holding a runner slot (and the runner update that
  // waits for the runner's checks). With one slot, the next queued check starts only once the stopped one gives its slot back.
  // The real check queue on the test's own database; cancelCheck ends the job the way the dispatcher's cancel does.
  async function withQueue() {
    const cancelled: Array<{ id: string; why: string }> = [];
    const box: { q?: ReturnType<typeof checkQueue> } = {};
    const s = await setup({ deps: { isLeader: () => true, runners: { isSettling: () => false }, cancelCheck: (id: string, why: string) => (cancelled.push({ id, why }), box.q!.cancel(id, why)) } });
    const q = (box.q = checkQueue(s.db));
    const enqueue = (ticketId: string, kind: "merge" | "pre_review", tree: string) => q.enqueue({ companyId: s.co.id, projectId: s.project.id, ticketId, kind, scope: "quick", commit: `c-${tree}`, tree });
    return { s, q, cancelled, enqueue };
  }

  it.each([1, 3, 5])("frees the stopped attempt's check slot at once with %i slot(s), so the next check starts (BOS-4223)", async (slots) => {
    const { s, q, cancelled, enqueue } = await withQueue();
    await q.setSlots(slots);
    const stopped = await s.ticket("review");
    const other = await s.ticket("review");
    const { job: running } = await enqueue(stopped.id, "merge", "a");
    // BOS-4581: with 2+ slots one is kept open for incoming quick checks, so fill only the other slots with merge checks
    // that keep running; a quick filler then takes the kept slot, leaving every slot busy before the stop.
    const fillers: string[] = [];
    for (let i = 1; i < Math.max(1, slots - 1); i++) fillers.push((await enqueue((await s.ticket("review")).id, "merge", `f${i}`)).job.id);
    expect((await q.claimNext(null, new Date(), s.co.id)).map((j) => j.id).sort()).toEqual([running.id, ...fillers].sort());
    if (slots >= 2) {
      const { job: quickFiller } = await enqueue((await s.ticket("review")).id, "pre_review", "q");
      expect((await q.claimNext(null, new Date(), s.co.id)).map((j) => j.id)).toEqual([quickFiller.id]);
    }
    const { job: waiting } = await enqueue(other.id, "pre_review", "b");
    // Every slot is busy: the other ticket's check waits.
    expect(await q.claimNext(null, new Date(), s.co.id)).toEqual([]);
    s.landings.set(stopped.id, { state: "running", startedAt: "now" });
    await cancelMerge.call(s.self, s.ctx, stopped.id, { by: "the CEO (Ada)", byAgentId: s.worker.id, companyId: s.co.id });
    expect(cancelled).toEqual([{ id: running.id, why: MERGE_CANCELLED_CHECK_TEXT }]);
    const [after] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, running.id));
    expect(after!.state).toBe("cancelled");
    expect((await q.claimNext(null, new Date(), s.co.id)).map((j) => j.id)).toEqual([waiting.id]);
  });

  it("stops a queued merge check too, and leaves the ticket's pre-review check and other tickets' checks alone (BOS-4223)", async () => {
    const { s, cancelled, enqueue } = await withQueue();
    const stopped = await s.ticket("review");
    const other = await s.ticket("review");
    const { job: mine } = await enqueue(stopped.id, "merge", "a");
    await enqueue(stopped.id, "pre_review", "a2");
    await enqueue(other.id, "merge", "b");
    s.landings.set(stopped.id, { state: "running", startedAt: "now" });
    await cancelMerge.call(s.self, s.ctx, stopped.id, { by: "the owner (Cy)", companyId: s.co.id });
    expect(cancelled.map((c) => c.id)).toEqual([mine.id]);
  });

  // BOS-1328/BOS-3983 boundary: a stop is deliberate, so the stopped job lends no place in the merge queue to a later
  // retry_merge, unlike SUPERSEDED_TEXT (main moved), which keeps it. The control half shows the place is lent there.
  it.each([
    ["a stop (cancel_merge)", MERGE_CANCELLED_CHECK_TEXT, false],
    ["a newer commit (control)", SUPERSEDED_TEXT, true],
  ] as const)("after %s, a retry's merge check borrows the stopped job's place only when it may (BOS-4223)",async (_label, reason, keeps) => {
    const { s, q, enqueue } = await withQueue();
    const stopped = await s.ticket("review");
    const later = await s.ticket("review");
    const { job: first } = await enqueue(stopped.id, "merge", "a");
    await s.db.update(checkJobs).set({ queuedAt: new Date(Date.now() - 60_000) }).where(eq(checkJobs.id, first.id));
    await q.cancel(first.id, reason);
    const { job: behind } = await enqueue(later.id, "merge", "b");
    const { job: retry } = await enqueue(stopped.id, "merge", "c");
    const [old] = await s.db.select().from(checkJobs).where(eq(checkJobs.id, first.id));
    if (keeps) expect(retry.queuedAt.getTime()).toBe(old!.queuedAt.getTime());
    else expect(retry.queuedAt.getTime()).toBeGreaterThanOrEqual(behind.queuedAt.getTime());
  });

  it("refuses a stop by a manager, at the tool that exposes cancel_merge", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: "now" });
    // A manager who holds the ticket's review gets past the "you don't review this" gate, so the only thing left
    // between it and a stop is the guard that only the CEO may cancel a merge.
    const [mgr] = await s.db.insert(agents).values({ companyId: s.co.id, name: "Bo", role: "manager", agentKind: "claude" }).returning();
    await s.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", round: 1, seq: 0, status: "pending", reviewerAgentId: mgr!.id });
    const call = reviewToolHandler(s.db, { companyId: s.co.id, agentId: mgr!.id });
    const r = (await call({ action: "cancel_merge", ticketId: t.id })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("Only your company's CEO can do that.");
    // Nothing was stopped: the marker still runs and no cancel line was written.
    expect(s.landings.get(t.id)?.state).toBe("running");
    expect((await s.rows(t.id)).some((row) => row.kind === "merge_cancelled")).toBe(false);
  });

  it("refuses a ticket that is not in review", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    s.landings.set(t.id, { state: "running", startedAt: "now" });
    await expect(cancelMerge.call(s.self, s.ctx, t.id, { by: "the owner", companyId: s.co.id })).rejects.toThrow(/isn't in review/);
  });

  it("refuses when no attempt is running", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    await expect(cancelMerge.call(s.self, s.ctx, t.id, { by: "the owner", companyId: s.co.id })).rejects.toThrow(/nothing to stop/);
  });

  it("refuses another company's ticket", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: "now" });
    await expect(cancelMerge.call(s.self, s.ctx, t.id, { by: "someone", companyId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(/No such ticket/);
  });
});

// BOS-4336: on 16 Dec one CEO run retried merges at 17:31, another stopped 13 at 17:34, a third put them back at 17:42, none
// knowing of the others. Each retry_merge and cancel_merge now records its run, and the answer lists the other runs' actions.
describe("otherMergeControls: a CEO run sees the merge-queue actions of its other runs (BOS-4336)", () => {
  it("lists another run's retry and the owner's stop, not this run's own, nor anything older than the window", async () => {
    const s = await setup();
    const [ceo] = await s.db.insert(agents).values({ companyId: s.co.id, name: "Boss", role: "ceo", agentKind: "claude" }).returning();
    const a = await s.ticket("review");
    const b = await s.ticket("review");
    await s.approve(a.id);
    await s.approve(b.id);
    s.self.startLanding = async () => ({ state: "running", startedAt: "now", command: null, startedBy: "the CEO" });
    const runOne = randomUUID();
    const runTwo = randomUUID();
    await retryMerge.call(s.self, s.ctx, a.id, { byAgentId: ceo!.id, companyId: s.co.id, causedByRunId: runOne });
    s.landings.set(b.id, { state: "running", startedAt: "now" });
    await cancelMerge.call(s.self, s.ctx, b.id, { by: "the CEO (Boss)", byAgentId: ceo!.id, companyId: s.co.id, runId: runTwo });
    await cancelMerge.call(s.self, s.ctx, b.id, { by: "the owner", byAgentId: null, companyId: s.co.id });
    // An action from an hour ago is no longer current.
    await s.db.insert(activity).values({ companyId: s.co.id, agentId: ceo!.id, ticketId: a.id, kind: "merge_cancelled", summary: "old", detail: { runId: runOne }, at: new Date(Date.now() - 60 * 60_000) });

    const forTwo = await otherMergeControls(s.db, s.co.id, runTwo);
    expect(forTwo).toMatch(/^Merge-queue actions by other runs or the owner in the last 30 minutes/);
    const lines = forTwo.split("\n").slice(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- \d\d:\d\d UTC T-1: another CEO run started the merge again$/);
    expect(lines[1]).toMatch(/^- \d\d:\d\d UTC T-2: the owner stopped the merge attempt$/);

    // Run one sees run two's stop and the owner's, not its own retry.
    const forOne = (await otherMergeControls(s.db, s.co.id, runOne)).split("\n").slice(1);
    expect(forOne.map((l) => l.replace(/^- \d\d:\d\d UTC /, ""))).toEqual(["T-2: another CEO run stopped the merge attempt", "T-2: the owner stopped the merge attempt"]);

    // Another company's actions are never listed: nothing there, so an empty answer and the tool adds nothing.
    const [otherCo] = await s.db.insert(companies).values({ name: `Co ${randomBytes(4).toString("hex")}` }).returning();
    expect(await otherMergeControls(s.db, otherCo!.id, runOne)).toBe("");
  });

  // Dougal's round-1 point 3: retryHeldBy's own restart wrote a row with no agent, which read as "the owner started the merge
  // again". It is Boss Man's, and says why, so the CEO never thinks the owner pressed anything.
  it("Boss Man's own restart once a waited-for ticket merged is named as Boss Man's, not the owner's", async () => {
    const s = await setup({ approvedAndWaiting: async () => true });
    const merged = await s.ticket("review");
    const held = await s.ticket("review");
    await s.db.update(tickets).set({ pullRequestNote: `Waiting: its branch also carries "${merged.title}", which has not merged yet.\n${JSON.stringify([merged.title])}` }).where(eq(tickets.id, held.id));
    s.self.startLanding = async () => ({ state: "running", startedAt: "now", command: null, startedBy: "Boss Man" });
    expect(await retryHeldBy.call(s.self, s.ctx, merged.id)).toEqual([held.id]);
    const lines = (await otherMergeControls(s.db, s.co.id, randomUUID())).split("\n").slice(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- \d\d:\d\d UTC T-2: Boss Man started the merge again by itself \(the ticket it waited for merged\)$/);
    expect(lines[0]).not.toMatch(/owner/);
  });
});

describe("claimLanding: the running marker a page shows from the first moment", () => {
  it("claims the marker, clears the phase and beats the heartbeat", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.phases.set(t.id, "queued");
    const startedAt = await claimLanding.call(s.self, s.ctx, t.id, "the owner");
    expect(s.landings.get(t.id)).toMatchObject({ state: "running", startedAt, command: null, startedBy: "the owner" });
    expect(s.phases.has(t.id)).toBe(false);
    expect(s.beats).toEqual([t.id]);
  });

  it("refuses a live attempt", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: "then" });
    await expect(claimLanding.call(s.self, s.ctx, t.id, "the owner")).rejects.toThrow(/already being checked and merged/);
  });

  it("replaces a stale attempt", async () => {
    const s = await setup({ landingStale: async () => true });
    const t = await s.ticket("review");
    s.landings.set(t.id, { state: "running", startedAt: "then" });
    const startedAt = await claimLanding.call(s.self, s.ctx, t.id, "the CEO");
    expect(startedAt).not.toBe("then");
    expect(s.landings.get(t.id)).toMatchObject({ state: "running", startedAt, startedBy: "the CEO" });
  });
});

describe("startLanding: run land() in the background and keep the outcome for the page", () => {
  it("refuses before claiming when the ticket is held, leaving no marker", async () => {
    const s = await setup({ refuseIfHeld: async () => { throw new ReviewHeldError(); } });
    const t = await s.ticket("review");
    await expect(startLanding.call(s.self, s.ctx, t.id, "the owner")).rejects.toBeInstanceOf(ReviewHeldError);
    expect(s.landings.has(t.id)).toBe(false);
  });

  it("returns the running marker, then keeps the finished outcome", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.self.land = async () => ({ outcome: "merged", delivered: null });
    const started = await startLanding.call(s.self, s.ctx, t.id, "the owner");
    expect(started).toMatchObject({ state: "running", startedBy: "the owner", command: "pnpm test" });
    await vi.waitFor(() => expect(s.landings.get(t.id)).toMatchObject({ state: "finished", outcome: "merged", text: "Merged into main." }));
  });

  it("records a mid-merge hold as 'held', not a failure", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.self.land = async () => { throw new ReviewHeldError("A reviewer passed this work but is holding the merge."); };
    await startLanding.call(s.self, s.ctx, t.id, "the owner");
    await vi.waitFor(() => expect(s.landings.get(t.id)).toMatchObject({ state: "finished", outcome: "held", text: "A reviewer passed this work but is holding the merge." }));
  });

  it("says plainly when the merge could not run", async () => {
    const s = await setup();
    const t = await s.ticket("review");
    s.self.land = async () => { throw new Error("the runner went away"); };
    await startLanding.call(s.self, s.ctx, t.id, "the owner");
    await vi.waitFor(() => expect(s.landings.get(t.id)).toMatchObject({ state: "finished", outcome: "failed", text: "Approved, but not merged: the runner went away" }));
  });
});

describe("land: the GitHub CI give-up is retried in place, not charged against the lock tries (BOS-3542)", () => {
  it("retries after a ci_gave_up, however many lock tries the wait would otherwise spend, and lands once GitHub answers", async () => {
    setLockRetryBase(1);
    const s = await setup();
    const t = await s.ticket("review");
    let calls = 0;
    s.self.landOnce = async () => {
      calls++;
      // merge-ci-step.ts returns this once in its window; the point here is that merge-land.ts never counts it as a lock try.
      if (calls <= LOCK_RETRY_ATTEMPTS) return { outcome: "lock_wait", delivered: null, detail: { status: "ci_gave_up" } };
      return { outcome: "merged", delivered: null };
    };
    const r = await land.call(s.self, s.ctx, t.id, "the owner");
    expect(r.outcome).toBe("merged");
    expect(calls).toBe(LOCK_RETRY_ATTEMPTS + 1);
    const rows = await s.rows(t.id);
    // ciStep writes its own "gave up" line; the wait must not add a lock-wait line or give up on the cap, and it did
    // call landOnce once more than the cap allows before landing.
    expect(rows.some((row) => row.kind === "merge_check_lock_wait")).toBe(false);
    expect(rows.some((row) => row.kind === "merge_line" && (row.detail as { event?: string })?.event === "attempt")).toBe(true);
  });

  it("with a fixed clock, the first give-up is retried once and the second stops as a gate fault, never a loop", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T10:00:00Z"));
    try {
      setLockRetryBase(1);
      const s = await setup();
      const t = await s.ticket("review");
      // merge-ci-step.ts raises the CEO's card on its second give-up (it is not raised here, so the assertions below
      // test land() itself); land() is handed the check_stuck result and must stop after it, recording the failed
      // attempt as a gate fault and returning, never retrying a third time.
      let calls = 0;
      s.self.landOnce = async () => {
        calls++;
        if (calls === 1) return { outcome: "lock_wait", delivered: null, detail: { status: "ci_gave_up", waitMinutes: 30 } };
        return { outcome: "check_stuck", delivered: null, detail: { ci: "timeout", waiting: ["check"] } };
      };
      const r = await land.call(s.self, s.ctx, t.id, "the owner");
      expect(r.outcome).toBe("check_stuck");
      expect(calls).toBe(2);
      const line = (await s.rows(t.id)).filter((row) => row.kind === "merge_line").map((row) => row.detail as { event?: string; reason?: string });
      // land()'s own handling of the check_stuck result: one failed attempt, a gate fault. It does not treat the
      // give-up as a lock timeout, and it does not loop.
      expect(line.filter((e) => e.event === "attempt_failed").map((e) => e.reason)).toEqual(["gate_fault"]);
      expect(line.some((e) => e.reason === "lock_timeout")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
