// BOS-1906: a ticket handed in with no passing quick check waits in review as "Being checked": its check is queued by Boss Man,
// no review round opens and nobody is woken until it passes; a failure sends it back to its agent; it counts toward neither
// WIP limit but its agent's next start waits at two of them; and the migration moves existing waiting tickets once.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, reviewRequests, runners, settings, tickets, workflowColumns } from "../src/db/schema.js";
import { agentWipHold, countInProgress } from "../src/services/agent-wip.js";
import { checkHoldService } from "../src/services/check-hold.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { CHECK_REUSED_KIND, checkRequestService } from "../src/services/check-request.js";
import { reusedRow } from "../src/mcp-merge-line.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const diff = (over: Partial<WorkspaceDiff> = {}): WorkspaceDiff => ({ baseCommit: "b", head: "headcommit1", tree: "tree1", commits: [{ sha: "headcommit1", subject: "x" }], files: [], diff: "", truncated: false, ...over });

async function setup(d: WorkspaceDiff = diff()) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  const [reviewer] = await db.insert(agents).values({ companyId: co!.id, name: "R", role: "worker", agentKind: "claude" } as never).returning();
  let n = 0;
  const ticket = async (state: "in_progress" | "review" | "ready", patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: a!.id, systemState: state, ...patch } as never).returning())[0]!;
  const woken: Array<{ agentId: string; ticketId: string; note: string }> = [];
  const opened: string[] = [];
  let wakeSeq = 0;
  const hold = checkHoldService(db, {
    openReviews: async (id) => void opened.push(id),
    wake: async (agentId, w) => (woken.push({ agentId, ticketId: w.ticketId, note: w.note }), { id: `wake-${++wakeSeq}`, outcome: "ok" }),
  });
  const svc = checkRequestService(db, { diff: async () => d });
  const job = (ticketId: string, state: string, extra: Partial<typeof checkJobs.$inferInsert> = {}) =>
    db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: `tree-${Math.random()}`, state, ...extra }).returning().then((r) => r[0]!);
  return { db, co: co!.id, project: p!.id, agent: a!.id, reviewer: reviewer!.id, ticket, hold, svc, woken, opened, job };
}

describe("handing in: holdForReview", () => {
  it("queues the quick check itself, with nobody to wake on a pass, and says it is held", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    const r = await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: t.id });
    expect(r).toMatchObject({ held: true });
    const jobs = await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "pre_review", scope: "quick", commit: "headcommit1", requestedBy: null, state: "queued" });
  });

  it("is not held when the same code already passed or the ticket has no code; a stored legacy setting still holds (BOS-1503)", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    await checkQueue(s.db).enqueue({ companyId: s.co, projectId: s.project, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "tree1" });
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, t.id));
    expect(await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: t.id })).toEqual({ held: false });
    const noCode = await s.ticket("in_progress", { noCode: true });
    expect(await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: noCode.id })).toEqual({ held: false });
    const other = await s.ticket("in_progress");
    // Without the first ticket's pass on the same tree, which the hold would reuse.
    await s.db.delete(checkJobs);
    await s.db.update(settings).set({ value: "legacy" }).where(eq(settings.key, CHECK_QUEUE_MODE_KEY));
    expect(await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: other.id })).toMatchObject({ held: true });
    expect(await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, other.id))).toHaveLength(1);
  });

  // BOS-3857: a move to review answered by an earlier pass on the same code is a reuse like a request_check's; it used to write no
  // row, so the check-line export under-counted reuse. It writes the same row, queues nothing and opens no hold.
  it("a move to review answered by an earlier pass writes the reuse row and queues nothing (BOS-3857)", async () => {
    const s = await setup();
    const passed = await s.ticket("in_progress");
    await checkQueue(s.db).enqueue({ companyId: s.co, projectId: s.project, ticketId: passed.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "tree1" });
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, passed.id));
    const t = await s.ticket("in_progress");
    expect(await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: t.id })).toEqual({ held: false });
    // No second job: the earlier pass answers the hand-in.
    expect(await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id))).toHaveLength(0);
    const reuse = await s.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, CHECK_REUSED_KIND)));
    expect(reuse.map((r) => r.detail)).toEqual([{ reused: "passed", scope: "quick", outcome: "passed" }]);
    expect(reuse.every((r) => r.agentId === null && r.companyId === s.co)).toBe(true);
    // The check_jobs export lists it as a reused "passed" row with no start, finish or tree.
    const row = reusedRow({ ticketId: t.id, at: reuse[0]!.at, detail: reuse[0]!.detail as Record<string, unknown> }, 1);
    expect(row).toMatchObject({ kind: "pre_review", scope: "quick", reused: "passed", outcome: "passed", started: null, finished: null, tree: null, repeats: 1 });
  });

  // BOS-3943: a non-assignee (e.g. the CEO) moving a colleague's In progress ticket to review still gets the quick check and Being checked hold.
  it("queues the quick check and holds as Being checked when a non-assignee moves an In progress ticket (BOS-3943)", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    const r = await s.svc.holdForReview({ companyId: s.co, agentId: s.reviewer, ticketId: t.id });
    expect(r).toMatchObject({ held: true });
    const jobs = await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "pre_review", scope: "quick", commit: "headcommit1", requestedBy: null, state: "queued" });
  });

  // BOS-3943 / BOS-3955: when a non-assignee (e.g. CEO) moves a colleague's ticket and its Being checked quick check fails,
  // the bounce wakes the ticket's assignee, never the mover.
  it("non-assignee Being checked failure bounces to In progress and wakes the assignee, not the mover (BOS-3943)", async () => {
    const s = await setup();
    const t = await s.ticket("in_progress");
    const r = await s.svc.holdForReview({ companyId: s.co, agentId: s.reviewer, ticketId: t.id });
    expect(r).toMatchObject({ held: true });
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, t.id));
    const [j] = await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, t.id));
    await s.db.update(checkJobs).set({ state: "failed", reason: "tests failed in apps/server" }).where(eq(checkJobs.id, j!.id));
    await s.hold.onEnded({ ...j!, state: "failed", reason: "tests failed in apps/server" });
    const [row] = await s.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row).toMatchObject({ systemState: "in_progress", checkHoldAt: null });
    expect(s.woken).toHaveLength(1);
    expect(s.woken[0]).toMatchObject({ agentId: s.agent, ticketId: t.id });
    expect(s.woken[0]!.agentId).not.toBe(s.reviewer);
    expect(s.woken[0]!.note).toContain("tests failed in apps/server");
    expect(s.opened).toEqual([]);
  });

  // BOS-3943 / BOS-3955: check-queue ordering (BOS-3932) and slot reserve (DR-056 / BOS-1602) hold at 1, 3 and 5 slots
  // when a quick check is queued by a non-assignee holdForReview.
  for (const slots of [1, 3, 5]) {
    it(`preserves merge-first ordering and quick-check slot reserve at ${slots} slot(s) for a non-assignee hold (BOS-3943)`, async () => {
      const s = await setup();
      const q = checkQueue(s.db);
      await q.setSlots(slots);
      // Non-assignee queues a pre-review quick check via holdForReview first.
      const nonAssigneeTicket = await s.ticket("in_progress");
      const held = await s.svc.holdForReview({ companyId: s.co, agentId: s.reviewer, ticketId: nonAssigneeTicket.id });
      expect(held).toMatchObject({ held: true });
      // Queue `slots` merge checks after the non-assignee quick check.
      const merges: string[] = [];
      for (let i = 0; i < slots; i++) {
        const mt = await s.ticket("review");
        const { job } = await q.enqueue({ companyId: s.co, projectId: s.project, ticketId: mt.id, kind: "merge", scope: "full", commit: `m${i}`, tree: `tm${i}`, priority: 1 });
        await s.db.update(checkJobs).set({ queuedAt: new Date(Date.now() + (i + 1) * 1000) }).where(eq(checkJobs.id, job.id));
        merges.push(mt.id);
      }
      // Ordering: all merge checks wait ahead of the earlier-queued non-assignee pre-review check (BOS-3932).
      const waiting = (await q.list(s.co)).rows.filter((r) => r.state === "waiting").map((r) => r.ticketId);
      expect(waiting).toEqual([...merges, nonAssigneeTicket.id]);

      // Claim up to `slots`: at 1 slot, the merge takes slot 1; at 3 or 5 slots, merges take slots - 1 and the
      // non-assignee quick check gets the reserved last slot (DR-056 / BOS-1602).
      const claimed = await q.claimNext(null, new Date(), s.co);
      expect(claimed).toHaveLength(slots);
      if (slots === 1) {
        expect(claimed.map((j) => j.ticketId)).toEqual([merges[0]]);
        // Once the merge finishes, the non-assignee quick check starts.
        await s.db.update(checkJobs).set({ state: "passed", endedAt: new Date() }).where(eq(checkJobs.id, claimed[0]!.id));
        const next = await q.claimNext(null, new Date(), s.co);
        expect(next.map((j) => j.ticketId)).toEqual([nonAssigneeTicket.id]);
      } else {
        expect(claimed.slice(0, slots - 1).map((j) => j.ticketId)).toEqual(merges.slice(0, slots - 1));
        expect(claimed[slots - 1]!.ticketId).toBe(nonAssigneeTicket.id);
      }
    });
  }

  // BOS-3943 / BOS-3955: a server restart partway through a Being checked wait started by a non-assignee move
  // still settles cleanly on pass (opens reviews) and on failure (wakes assignee, not mover).
  it("survives a server restart partway through a non-assignee Being checked wait (BOS-3943)", async () => {
    const s = await setup();
    const passT = await s.ticket("in_progress");
    const failT = await s.ticket("in_progress");
    await s.svc.holdForReview({ companyId: s.co, agentId: s.reviewer, ticketId: passT.id });
    // Different tree for failT so it doesn't reuse passT's queued job.
    const svc2 = checkRequestService(s.db, { diff: async () => diff({ head: "headcommit2", tree: "tree2" }) });
    await svc2.holdForReview({ companyId: s.co, agentId: s.reviewer, ticketId: failT.id });
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, passT.id));
    await s.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, failT.id));

    // Fresh checkHoldService after server restart: no in-memory state carried over.
    const openedAfter: string[] = [];
    const wokenAfter: Array<{ agentId: string; ticketId: string; note: string }> = [];
    const restartedHold = checkHoldService(s.db, {
      openReviews: async (id) => void openedAfter.push(id),
      wake: async (agentId, w) => void wokenAfter.push({ agentId, ticketId: w.ticketId, note: w.note }),
    });
    // Mid-wait: jobs still queued -> sweep leaves both held.
    expect(await restartedHold.sweep()).toEqual({ released: 0, bounced: 0 });
    expect(openedAfter).toEqual([]);
    expect(wokenAfter).toEqual([]);

    // Jobs finish while server was down / before next sweep.
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, passT.id));
    await s.db.update(checkJobs).set({ state: "failed", reason: "lint failed" }).where(eq(checkJobs.ticketId, failT.id));
    expect(await restartedHold.sweep()).toEqual({ released: 1, bounced: 1 });
    expect(openedAfter).toEqual([passT.id]);
    expect(wokenAfter).toHaveLength(1);
    expect(wokenAfter[0]).toMatchObject({ agentId: s.agent, ticketId: failT.id });
    expect(wokenAfter[0]!.agentId).not.toBe(s.reviewer);
  });
});

describe("when the check ends", () => {
  it("waits while the check is live, and a pass opens the reviews with no agent woken", async () => {
    const s = await setup();
    const t = await s.ticket("review", { checkHoldAt: new Date() });
    const j = await s.job(t.id, "running");
    expect(await s.hold.settle(t.id)).toBe("waiting");
    expect(s.opened).toEqual([]);
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.id, j.id));
    await s.hold.onEnded({ ...j, state: "passed" });
    expect(s.opened).toEqual([t.id]);
    expect(s.woken).toEqual([]);
    const [row] = await s.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row).toMatchObject({ systemState: "review", checkHoldAt: null });
    // Settling again (the sweep) opens nothing twice.
    expect(await s.hold.settle(t.id)).toBe("none");
    expect(s.opened).toEqual([t.id]);
  });

  it("a pass whose squeeze FAILED a changed test still opens the reviews, and the report on the ticket names the files as a must-fix (BOS-3954)", async () => {
    const s = await setup();
    const found = await s.ticket("review", { checkHoldAt: new Date() });
    const tail = ["SQUEEZE  pass: apps/server/test/ok.test.ts", "SQUEEZE  FAILED on a slow, busy CPU (a must-fix before approval; at the merge gate it is report only): apps/web/test/slow.test.tsx", "      AssertionError: too slow", "check-quick: all steps passed"].join("\n");
    await s.job(found.id, "passed", { logTail: tail });
    const clean = await s.ticket("review", { checkHoldAt: new Date() });
    await s.job(clean.id, "passed", { logTail: "SQUEEZE  no answer (stopped before it finished; neither pass nor fail): apps/server/test/b.test.ts\ncheck-quick: all steps passed" });
    expect(await s.hold.settle(found.id)).toBe("released");
    expect(await s.hold.settle(clean.id)).toBe("released");
    expect(s.opened).toEqual([found.id, clean.id]);
    expect(s.woken).toEqual([]);
    const rows = await s.db.select({ ticketId: activity.ticketId, summary: activity.summary }).from(activity).where(and(eq(activity.kind, "check_passed_review_opened"), inArray(activity.ticketId, [found.id, clean.id])));
    const byTicket = Object.fromEntries(rows.map((r) => [r.ticketId, r.summary]));
    expect(byTicket[found.id]).toBe("The quick check of headcomm passed, so the reviews opened. Its squeeze reported 1 changed test file(s) that failed on a slow, busy CPU (a must-fix before approval): apps/web/test/slow.test.tsx.");
    expect(byTicket[clean.id]).toBe("The quick check of headcomm passed, so the reviews opened.");
  });

  it("a failure moves the ticket to In progress, wakes its agent with the failing step, and leaves reviewers' records alone", async () => {
    const s = await setup();
    const t = await s.ticket("review", { checkHoldAt: new Date() });
    await s.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: s.reviewer, round: 1, status: "approved" });
    const j = await s.job(t.id, "failed", { reason: "typecheck failed in apps/server" });
    await s.hold.onEnded(j);
    const [row] = await s.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row).toMatchObject({ systemState: "in_progress", checkHoldAt: null });
    expect(s.woken).toHaveLength(1);
    expect(s.woken[0]).toMatchObject({ agentId: s.agent, ticketId: t.id });
    expect(s.woken[0]!.note).toMatch(/typecheck failed in apps\/server/);
    expect(s.opened).toEqual([]);
    const rows = await s.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "approved", round: 1 });
  });

  // BOS-4902: a quick check that only timed out waiting for a check slot never ran. The dispatcher queues it again by
  // itself; once its tries are used up the ticket stays in review, the author is not sent back, and the CEO is told.
  for (const [name, tail] of [
    ["gave up waiting for a lock", "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock"],
    ["the queue made no progress", "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock: the queue made no progress for 120 min (place 1 of 1; the check holding the slot has not changed)"],
  ] as const) {
    it(`a quick check that ${name} and never ran keeps the ticket in review and tells the CEO, not the author (BOS-4902)`, async () => {
      const s = await setup();
      const [ceo] = await s.db.insert(agents).values({ companyId: s.co, name: "CEO", role: "ceo", agentKind: "claude" } as never).returning();
      const t = await s.ticket("review", { checkHoldAt: new Date() });
      const j = await s.job(t.id, "failed", { exitCode: 75, reason: "The check failed with exit code 75.", logTail: tail });
      expect(await s.hold.settle(t.id)).toBe("waiting");
      const [row] = await s.db.select().from(tickets).where(eq(tickets.id, t.id));
      expect(row).toMatchObject({ systemState: "review" });
      expect(row!.checkHoldAt).not.toBeNull();
      expect(s.opened).toEqual([]);
      expect(s.woken).toHaveLength(1);
      expect(s.woken[0]!.agentId).toBe(ceo!.id);
      expect(s.woken[0]!.note).toContain("never ran");
      expect(s.woken[0]!.note).toContain("waited for a check slot");
      // A later sweep does not tell the CEO again or bounce the ticket.
      expect(await s.hold.settle(t.id)).toBe("waiting");
      expect(s.woken).toHaveLength(1);
      expect(await s.hold.sweep()).toEqual({ released: 0, bounced: 0 });
      expect((await s.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "quick_check_slot_timeout")))).length).toBe(1);
      // A real step failure still sends the ticket back to its author as before.
      const real = await s.ticket("review", { checkHoldAt: new Date() });
      const rj = await s.job(real.id, "failed", { exitCode: 1, reason: "The check failed with exit code 1.", logTail: "FAIL typecheck\n error TS2322: Type 'string' is not assignable to type 'number'." });
      await s.hold.onEnded(rj);
      const [back] = await s.db.select().from(tickets).where(eq(tickets.id, real.id));
      expect(back).toMatchObject({ systemState: "in_progress", checkHoldAt: null });
      expect(s.woken.filter((w) => w.agentId === s.agent && w.ticketId === real.id)).toHaveLength(1);
      expect(j.id).toBeTruthy();
      // Leave no held ticket behind for the sweep tests below (setup clears check_jobs across companies).
      await s.db.update(tickets).set({ systemState: "in_progress", checkHoldAt: null }).where(eq(tickets.id, t.id));
    });
  }

  it("the sweep settles a ticket whose check ended while no one was listening, and leaves unheld review tickets alone", async () => {
    const s = await setup();
    const passed = await s.ticket("review", { checkHoldAt: new Date() });
    await s.job(passed.id, "passed");
    const failed = await s.ticket("review", { checkHoldAt: new Date() });
    await s.job(failed.id, "failed", { reason: "boom" });
    const waiting = await s.ticket("review", { checkHoldAt: new Date() });
    await s.job(waiting.id, "queued");
    const plain = await s.ticket("review");
    expect(await s.hold.sweep()).toEqual({ released: 1, bounced: 1 });
    expect(s.opened).toEqual([passed.id]);
    const states = await s.db.select({ id: tickets.id, state: tickets.systemState }).from(tickets).where(eq(tickets.companyId, s.co));
    expect(Object.fromEntries(states.map((x) => [x.id, x.state]))).toMatchObject({ [failed.id]: "in_progress", [waiting.id]: "review", [plain.id]: "review" });
  });

  it("moving a held ticket out of review by hand clears the mark", async () => {
    const s = await setup();
    const t = await s.ticket("review", { checkHoldAt: new Date() });
    const { moveTicket } = await import("../src/services/ticket-moves.js");
    await moveTicket(s.db, t.id, "in_progress", { overLimit: true });
    const [row] = await s.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row!.checkHoldAt).toBeNull();
  });
});

describe("limits", () => {
  it("tickets being checked count toward neither limit and never hold the agent's next start (BOS-2385); one sent back counts again", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "wip_limits", value: { agent: 2, company: 2 } });
    const a = await s.ticket("review", { checkHoldAt: new Date() });
    const next = await s.ticket("ready");
    expect(await countInProgress(s.db, eq(tickets.companyId, s.co))).toBe(0);
    expect(await countInProgress(s.db, eq(tickets.companyId, s.co), undefined, "company")).toBe(0);
    expect((await agentWipHold(s.db, next)).hold).toBeNull(); // one waiting on its check: room to start
    await s.ticket("review", { checkHoldAt: new Date() });
    expect((await agentWipHold(s.db, next)).hold).toBeNull(); // two being checked: still room (was held before BOS-2385)
    await s.ticket("review", { checkHoldAt: new Date() });
    expect((await agentWipHold(s.db, next)).hold).toBeNull();
    // A ticket the check sends back returns to in progress and counts again.
    await s.db.update(tickets).set({ systemState: "in_progress", checkHoldAt: null }).where(eq(tickets.id, a.id));
    expect(await countInProgress(s.db, eq(tickets.assigneeAgentId, s.agent))).toBe(1);
  });
});

describe("migration 0173 moves waiting tickets into Being checked once", () => {
  const migration = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle/0173_being_checked.sql"), "utf8");
  const update = migration.slice(migration.indexOf('UPDATE "tickets"')).trim();

  it("moves an in-progress ticket with a queued or running agent check, and nothing else", async () => {
    const s = await setup();
    const col = (name: string, systemState: "in_progress" | "review", position: number) => s.db.insert(workflowColumns).values({ projectId: s.project, name, systemState, position }).returning().then((r) => r[0]!);
    await col("In progress", "in_progress", 1);
    const review = await col("Review", "review", 2);
    const waiting = await s.ticket("in_progress");
    await s.job(waiting.id, "queued", { requestedBy: s.agent });
    const running = await s.ticket("in_progress");
    await s.job(running.id, "running", { requestedBy: s.agent });
    const noCheck = await s.ticket("in_progress");
    const finished = await s.ticket("in_progress");
    await s.job(finished.id, "passed", { requestedBy: s.agent });
    const gateCheck = await s.ticket("in_progress");
    await s.job(gateCheck.id, "queued", { kind: "merge", requestedBy: s.agent });
    await s.db.execute(sql.raw(update));
    const rows = await s.db.select().from(tickets).where(eq(tickets.companyId, s.co));
    const by = new Map(rows.map((r) => [r.id, r]));
    for (const t of [waiting, running]) expect(by.get(t.id)).toMatchObject({ systemState: "review", columnId: review.id });
    for (const t of [waiting, running]) expect(by.get(t.id)!.checkHoldAt).not.toBeNull();
    for (const t of [noCheck, finished, gateCheck]) expect(by.get(t.id)).toMatchObject({ systemState: "in_progress", checkHoldAt: null });
  });
});
