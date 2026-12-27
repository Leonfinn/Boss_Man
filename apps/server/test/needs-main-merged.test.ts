// BOS-4542: finished work whose same-files hold lifts but cannot go back to review by itself (a clash with main, a new
// head, a renumber) stays in Review marked "needs main merged", with its reviews closed and its author woken once, instead
// of dropping to Ready behind the start gate. Its author merges main, hands it in on the same state, and the quick check
// then opens the reviews. Also covers a late second release, overlapping declines, the ledger, and a time-budgeted sweep
// pass for a batch of slow releases.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, expectations, projects, reviewRequests, runs, settings, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { MISSED_REASON } from "../src/services/scheduler.js";
import { issueRunToken } from "../src/mcp.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND, RELEASE_WAIT_MS, releaseLeftOverlapHolds, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { OVERLAP_DECLINED_KIND } from "../src/services/overlap-return.js";
import { STEP_TIMEOUT_MS } from "../src/services/sweep-step-guard.js";

const HEAD = "1".repeat(40);
const NEW_HEAD = "2".repeat(40);
// Each pass stops at its 120 ms wait (plus the release already in flight), far under the 20 s sweep step timeout.
// CI's shared runners are 2.5-5x slower, so they get 5 s: still catches a pass held up by a run of slow releases instead
// of its wait.
const LIMIT_MS = process.env.GITHUB_ACTIONS === "true" ? 5_000 : 1_500;

let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date();
  const { db, close } = await openPglite();
  let head = HEAD;
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    now: () => clock,
    branchHead: async () => head,
  });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/app.git" });
  await db.update(projects).set({ verifyCommand: "scripts/check-quick.sh" }).where(eq(projects.id, project.id));
  const clients: Client[] = [];
  return { ...built, db, close, base, req, co, dev, project, clients, setHead: (h: string) => (head = h), getHead: () => head };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(ctx.clients.map((c) => c.close().catch(() => undefined)));
  await ctx.app.close();
  await ctx.close();
});

const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const unblocked = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, "unblocked")));
const reviews = (id: string) => ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
const declinedWhy = async (id: string) => (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);

async function mcp() {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId: ctx.dev.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  ctx.clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

async function mergedBlocker(title = "Blocker") {
  const a = (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: null, systemState: "review" }).returning())[0]!;
  await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: clock }).where(eq(tickets.id, a.id));
  await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
  return a;
}

async function heldInReview(aId: string, title: string, over: Partial<typeof tickets.$inferInsert> = {}) {
  const b = (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", reviewHeldAt: new Date(), branch: `bossman/${title.replace(/\s+/g, "-")}`, diffFiles: ["x.ts"], ...over }).returning())[0]!;
  await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [aId], files: ["x.ts"] } });
  await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: aId, until: "merged" });
  await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${b.id}`, state: "passed" });
  return b;
}

/** Registers and connects a stand-in runner: diff always answers the current head; merge answers `status` after `delay`, or once `gate` settles. */
async function standIn(opts: { status?: string; delay?: number; gate?: Promise<void>; onMergeRequest?: () => void } = {}) {
  const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
  const diff = (requestId: string, ticketId?: string) =>
    ctx.runners.resolveReply({
      requestId,
      ok: true,
      data: { baseCommit: "a".repeat(40), head: ctx.getHead(), tree: "t".repeat(40), commits: [{ sha: ctx.getHead(), subject: "The change" }], files: [{ path: "x.ts", added: 1, removed: 0 }], diff: "diff", truncated: false } as never,
    });
  ctx.runners.connect(
    reg.runnerId,
    (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diff(c.requestId, c.ticketId));
      if (c.type === "workspace.migrations") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { needed: null, reason: "No migrations in this branch." } as never }));
      if (c.type === "workspace.merge") {
        const answer = () => {
          const data = {
            status: opts.status ?? "prepared",
            commit: "d".repeat(40),
            tree: "t".repeat(40),
            targetSha: "e".repeat(40),
            ...(opts.status === "conflicts" ? { conflicts: ["x.ts"] } : {}),
          };
          ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: data as never });
        };
        if (opts.gate) {
          opts.onMergeRequest?.();
          void opts.gate.then(answer);
        } else if (opts.delay) setTimeout(answer, opts.delay);
        else queueMicrotask(answer);
      }
      return true;
    },
    [],
  );
  return reg.runnerId;
}

describe("BOS-4542: a declined release stays in Review marked needs main merged", () => {
  it("a real clash keeps it in Review with closed reviews, needsMainMergedAt, no owner lane, and one author wake naming the reason", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Clashes with main");
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    const after = await row(b.id);
    expect(after.systemState).toBe("review");
    expect(after.reviewHeldAt).toBeNull();
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(after.needsMainMergedWhy).toBe("clash");
    expect(after.stateNote).toContain("Needs main merged");
    expect(await reviews(b.id)).toEqual([]);
    expect(await declinedWhy(b.id)).toEqual(["clash"]);
    const woke = await unblocked(b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.agentId).toBe(ctx.dev.id);
    expect(woke[0]!.note).toContain("does not merge cleanly with main");
    expect(woke[0]!.note).toContain('marked "needs main merged"');
    expect(woke[0]!.note).toContain("Merge main into your branch");
    // A real clash asks for a merge, so the base release note must not also say to keep the head.
    expect(woke[0]!.note).not.toContain("keep the head as it is");
    expect(after.stateNote).toContain("merge main into your branch");
    const msgs = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(msgs.some((m) => m.text.includes("merge main into your branch"))).toBe(true);
    const board = (await ctx.req("GET", `/api/projects/${ctx.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; reviewStage?: string | null; heldBeforeReview?: string | null; waitingOnOwner?: boolean; noReviewer?: boolean }> }> };
    const card = board.columns.flatMap((c) => c.tickets).find((t) => t.id === b.id)!;
    expect(card).toMatchObject({ reviewStage: "held_before_review", heldBeforeReview: "merge main", waitingOnOwner: false, noReviewer: false });
  });

  it("the Board and missed-work sweep read the reason from the ticket row, not an activity scan", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Reason stored on the row");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    expect((await row(b.id)).needsMainMergedWhy).toBe("clash");
    // Remove the activity row: the Board tag and the missed-work wake must still name the reason.
    await ctx.db.delete(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "needs_main_merged")));
    const board = (await ctx.req("GET", `/api/projects/${ctx.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; heldBeforeReview?: string | null }> }> };
    const card = board.columns.flatMap((c) => c.tickets).find((t) => t.id === b.id)!;
    expect(card.heldBeforeReview).toBe("merge main");
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.ticketId, b.id));
    clock = new Date(clock.getTime() + 31 * 60_000);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1, gaveUp: 0 } });
    const again = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, b.id), eq(wakes.reason, MISSED_REASON)));
    expect(again).toHaveLength(1);
    expect(again[0]!.note).toContain("Merge main into your branch");
  });

  it("a non-clash decline (a new head) asks for a hand-in again and keeps the keep-the-head advice, not a merge", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "prepared" });
    ctx.setHead(NEW_HEAD);
    const b = await heldInReview(a.id, "New head to hand in");
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    const after = await row(b.id);
    expect(after.systemState).toBe("review");
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(after.needsMainMergedWhy).toBe("new_head");
    expect(after.stateNote).toContain("Needs hand-in again");
    expect(after.stateNote).toContain("head moved since its last passing quick check");
    expect(after.stateNote).toEqual(expect.stringContaining("merge main only if it clashes"));
    const woke = await unblocked(b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note).toContain("head moved since its last passing quick check");
    expect(woke[0]!.note).toContain("keep the head as it is");
    expect(woke[0]!.note).not.toContain("Merge main into your branch");
    expect(woke[0]!.note).toContain('marked "needs hand-in again"');
    const msgs = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(msgs.some((m) => m.text.includes("merge main only if it clashes"))).toBe(true);
    const board = (await ctx.req("GET", `/api/projects/${ctx.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; reviewStage?: string | null; heldBeforeReview?: string | null }> }> };
    const card = board.columns.flatMap((c) => c.tickets).find((t) => t.id === b.id)!;
    expect(card).toMatchObject({ reviewStage: "held_before_review", heldBeforeReview: "hand in again" });
    expect(await reviews(b.id)).toEqual([]);
  });

  it("still wakes the author at the agent's in-progress limit and sets no start-slot hold", async () => {
    await ctx.db.insert(settings).values({ key: "wip_limits", value: { agent: 1, company: null } });
    await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: "Already in progress", assigneeAgentId: ctx.dev.id, systemState: "in_progress", branch: "bossman/busy" });
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Clashes at limit");
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", wipHeldAt: null });
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(await unblocked(b.id)).toHaveLength(1);
  });

  it("blocker-done-not-moved raises no fault at 30 minutes while it waits in Review for its author", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Waits in Review for author");
    await ctx.scheduler.onTicketMerged(a.id);
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();
    clock = new Date(clock.getTime() + 31 * 60_000);
    await ctx.ledger.pass();
    const [exp] = await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "blocker-done-not-moved"), eq(expectations.subject, b.id)));
    expect(exp?.metAt).not.toBeNull();
    const faultCards = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.co.company.id), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
    expect(faultCards.filter((c) => (c.context as { fault?: { kind?: string } }).fault?.kind === "blocker-done-not-moved")).toEqual([]);
  });
});

describe("BOS-4542: the author hands in on the same Review state", () => {
  it("queues the quick check for the new head, opens reviews on a pass, and never moves it to In progress", async () => {
    ctx.setHead(NEW_HEAD);
    await standIn();
    const b = (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: "Merged main by hand", assigneeAgentId: ctx.dev.id, systemState: "review", needsMainMergedAt: clock, branch: "bossman/merged-main", diffFiles: ["x.ts"] }).returning())[0]!;
    const stateChangedAt = b.stateChangedAt;
    const c = await mcp();
    const reply = textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId: b.id, state: "review", summary: "Merged main into the branch and checked it; ready for review again." } }));
    expect(reply).toContain("queued its quick check");
    const checking = await row(b.id);
    expect(checking).toMatchObject({ systemState: "review", checkHoldAt: expect.any(Date), needsMainMergedAt: null });
    expect(checking.stateChangedAt?.getTime()).toBe(stateChangedAt?.getTime());
    const [job] = await ctx.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, b.id), eq(checkJobs.kind, "pre_review"), eq(checkJobs.commit, NEW_HEAD)));
    expect(job?.state).toBe("queued");
    expect(await reviews(b.id)).toEqual([]);
    // The quick check passes: the hold settles and opens the reviews, still in Review.
    await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, job!.id));
    await ctx.sweeps.run();
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", checkHoldAt: null, needsMainMergedAt: null, wipHeldAt: null });
    expect(after.stateChangedAt?.getTime()).toBe(stateChangedAt?.getTime());
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    const moves = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "state")));
    expect(moves.some((m) => m.summary.includes("review -> in_progress"))).toBe(false);
  });
});

describe("BOS-4542: late and overlapping releases", () => {
  it("a second release holding the old held copy after the first returned it to review does nothing (no Ready, no mark, no wake)", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "prepared" });
    const b = await heldInReview(a.id, "Returned before the late release");
    const stale = await row(b.id);
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    const returned = await row(b.id);
    expect(returned).toMatchObject({ systemState: "review", reviewHeldAt: null, needsMainMergedAt: null });
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect(await unblocked(b.id)).toEqual([]);

    // The late release, as a pass that read the ticket while it was still held would call it.
    expect(await ctx.scheduler.releaseHeldReview(stale)).toBe(false);
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null, needsMainMergedAt: null });
    expect(await unblocked(b.id)).toEqual([]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("two overlapping releases on a real clash mark it once and wake the author exactly once", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts", delay: 15 });
    const b = await heldInReview(a.id, "Overlapping clash");
    const results = await Promise.all([ctx.scheduler.releaseIfUnblocked(b.id), ctx.scheduler.releaseIfUnblocked(b.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null });
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(await unblocked(b.id)).toHaveLength(1);
    const marks = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "needs_main_merged")));
    expect(marks).toHaveLength(1);
    expect(await reviews(b.id)).toEqual([]);
  });

  it("two overlapping releases on a new head mark it once and wake the author exactly once", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "prepared", delay: 15 });
    ctx.setHead(NEW_HEAD);
    const b = await heldInReview(a.id, "Overlapping new head");
    const results = await Promise.all([ctx.scheduler.releaseIfUnblocked(b.id), ctx.scheduler.releaseIfUnblocked(b.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null });
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(await unblocked(b.id)).toHaveLength(1);
    expect(await declinedWhy(b.id)).toEqual(["new_head"]);
    const marks = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "needs_main_merged")));
    expect(marks).toHaveLength(1);
  });

  it("a late release cannot clear a newer hold put on while it waited on the runner", async () => {
    const a = await mergedBlocker("First blocker");
    const c = await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: "Second blocker", systemState: "review", assigneeAgentId: null }).returning();
    const second = c[0]!;
    let mergeRequested!: () => void;
    const requested = new Promise<void>((r) => (mergeRequested = r));
    let finishMerge!: () => void;
    const gate = new Promise<void>((r) => (finishMerge = r));
    await standIn({ status: "prepared", gate, onMergeRequest: () => mergeRequested() });
    const b = await heldInReview(a.id, "Re-held while releasing");
    const first = ctx.scheduler.releaseIfUnblocked(b.id);
    await requested;
    // Re-held behind the newer ticket while the first release is still waiting on the runner.
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held again", detail: { blockerIds: [second.id], files: ["x.ts"] } });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: second.id, until: "merged" });
    finishMerge();
    await first;
    // The newer hold is not finished (the second blocker is still merging), so it must still stand.
    const after = await row(b.id);
    expect(after.systemState).toBe("review");
    expect(after.reviewHeldAt).not.toBeNull();
    expect(after.needsMainMergedAt).toBeNull();
  });
});

describe("BOS-4542: a batch of slow releases is time-budgeted across sweep passes", () => {
  it("40 held tickets behind a merge each with a slow trial merge: each held-before-review pass fits its budget, the next carries on, every ticket releases once", async () => {
    expect(RELEASE_WAIT_MS).toBeLessThan(STEP_TIMEOUT_MS);
    const a = await mergedBlocker();
    await standIn({ status: "conflicts", delay: 5 });
    const held = [] as Array<{ id: string }>;
    for (let i = 0; i < 40; i++) held.push(await heldInReview(a.id, `Slow hold ${i}`));
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: clock }).where(eq(tickets.id, a.id));
    const calls = new Map<string, number>();
    const inFlight = new Set<Promise<unknown>>();
    const release = (id: string) => {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      const p = ctx.scheduler.releaseIfUnblocked(id);
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
      return p;
    };
    const remaining = async () =>
      (await ctx.db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.systemState, "review"), sql`${tickets.reviewHeldAt} is not null`))).length;
    let released = 0;
    let passes = 0;
    let stalled = 0;
    let lastRemaining = held.length;
    for (; passes < 100 && (await remaining()) > 0; passes++) {
      const started = Date.now();
      const out = await settleHeldBeforeReview(ctx.db, release, () => new Date(), { waitMs: 120 });
      expect(Date.now() - started).toBeLessThan(LIMIT_MS);
      released += out.released;
      // Releases left "running" when a pass hits its wait finish in the background; wait for them before counting this pass.
      await Promise.all([...inFlight]);
      const left = await remaining();
      stalled = left === lastRemaining ? stalled + 1 : 0;
      lastRemaining = left;
      if (stalled >= 10) break;
    }
    expect(passes).toBeGreaterThan(1);
    expect(await remaining()).toBe(0);
    expect(released).toBeGreaterThan(0);
    for (const b of held) {
      const after = await row(b.id);
      expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null });
      expect(after.needsMainMergedAt).not.toBeNull();
      expect(calls.get(b.id)).toBe(1);
      expect(await unblocked(b.id)).toHaveLength(1);
    }
  });

  it("40 held tickets whose blockers leave the merge queue: each release-left-overlap-holds pass fits its budget, the next carries on, every link is removed and ticket released once", async () => {
    const a = (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title: "Left the line", systemState: "in_progress", assigneeAgentId: null }).returning())[0]!;
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    await standIn({ status: "conflicts", delay: 5 });
    const held = [] as Array<{ id: string }>;
    for (let i = 0; i < 40; i++) held.push(await heldInReview(a.id, `Slow left hold ${i}`));
    const calls = new Map<string, number>();
    const inFlight = new Set<Promise<unknown>>();
    const release = (id: string) => {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      const p = ctx.scheduler.releaseIfUnblocked(id);
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
      return p;
    };
    const remaining = async () =>
      (await ctx.db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.systemState, "review"), sql`${tickets.reviewHeldAt} is not null`))).length;
    let removed = 0;
    let passes = 0;
    let stalled = 0;
    let lastRemaining = held.length;
    for (; passes < 100 && (await remaining()) > 0; passes++) {
      const started = Date.now();
      const n = await releaseLeftOverlapHolds(ctx.db, release, () => new Date(), { waitMs: 120 });
      expect(Date.now() - started).toBeLessThan(LIMIT_MS);
      removed += n;
      // Releases left "running" when a pass hits its wait finish in the background; wait for them before counting this pass.
      await Promise.all([...inFlight]);
      const left = await remaining();
      stalled = left === lastRemaining ? stalled + 1 : 0;
      lastRemaining = left;
      if (stalled >= 10) break;
    }
    expect(passes).toBeGreaterThan(1);
    expect(removed).toBe(40);
    expect(await remaining()).toBe(0);
    for (const b of held) {
      const after = await row(b.id);
      expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null });
      expect(after.needsMainMergedAt).not.toBeNull();
      expect(calls.get(b.id)).toBe(1);
      expect(await ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, b.id))).toEqual([]);
      expect(await unblocked(b.id)).toHaveLength(1);
    }
  });
});

describe("BOS-4542 review: the safety net, restarts, and the old-round skip", () => {
  const missed = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, MISSED_REASON)));
  const freshApp = () =>
    buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const diffData = () => ({
    baseCommit: "a".repeat(40),
    head: HEAD,
    tree: "t".repeat(40),
    commits: [{ sha: HEAD, subject: "The change" }],
    files: [{ path: "x.ts", added: 1, removed: 0 }],
    diff: "diff",
    truncated: false,
  });
  const conflictData = { status: "conflicts", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40), conflicts: ["x.ts"] };

  it("a lost first wake is re-woken once after the 30-minute limit, then escalated to the Scrum Master or CEO", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Lost wake chain");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    const first = await unblocked(b.id);
    expect(first).toHaveLength(1);
    const at = clock.getTime();
    // The author got the first wake and its run ended without a hand-in.
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.id, first[0]!.id));
    await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: b.id, startedAt: new Date(at), endedAt: new Date(at), lastEventAt: new Date(at), outcome: "end_turn" });

    clock = new Date(at + 31 * 60_000);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1, gaveUp: 0 } });
    const again = await missed(b.id);
    expect(again).toHaveLength(1);
    expect(again[0]!.agentId).toBe(ctx.dev.id);
    expect(again[0]!.note).toContain("still in Review");
    expect(again[0]!.note).toContain("Merge main into your branch");
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();

    // That re-wake is spent on another run with no hand-in: past the next window it escalates instead of waking for ever.
    const t1 = clock.getTime();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.id, again[0]!.id));
    await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: b.id, startedAt: new Date(t1), endedAt: new Date(t1), lastEventAt: new Date(t1), outcome: "end_turn" });
    clock = new Date(t1 + 4 * 3_600_000 + 60_000);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 1 } });
    expect(await missed(b.id)).toHaveLength(1);
    const cards = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.co.company.id), sql`${decisions.dedupeKey} like ${`missed:${b.id}:%`}`));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("looks stuck");
    expect(cards[0]!.question).toContain("waits in Review");
  });

  it("the safety net stays quiet while the author has a live run or the ticket has a queued/running check", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Quiet while busy");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    const first = await unblocked(b.id);
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.id, first[0]!.id));
    const at = clock.getTime();
    clock = new Date(at + 31 * 60_000);

    const [live] = await ctx.db.insert(runs).values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: b.id, startedAt: clock, outcome: null }).returning();
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    expect(await missed(b.id)).toEqual([]);

    // The run ended long ago; a queued check still holds the wake off.
    await ctx.db.update(runs).set({ endedAt: new Date(at), lastEventAt: new Date(at) }).where(eq(runs.id, live!.id));
    const [job] = await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "pre_review", scope: "quick", commit: NEW_HEAD, tree: "tree-busy", state: "queued" }).returning();
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    await ctx.db.update(checkJobs).set({ state: "running" }).where(eq(checkJobs.id, job!.id));
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    expect(await missed(b.id)).toEqual([]);
  });

  it("a restart between the release and the mark: the fresh server's sweep releases it, marks it and wakes its author once", async () => {
    const a = await mergedBlocker();
    const b = await heldInReview(a.id, "Restart before mark");
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let oldRequest: string | null = null;
    let onOldAsked: (() => void) | null = null;
    const oldAsked = new Promise<void>((r) => (onOldAsked = r));
    ctx.runners.connect(
      reg.runnerId,
      (c) => {
        if (c.type === "workspace.diff") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: diffData() as never }));
        if (c.type === "workspace.merge") {
          oldRequest = c.requestId;
          onOldAsked?.();
        }
        return true;
      },
      [],
    );
    const old = ctx.scheduler.releaseIfUnblocked(b.id);
    await oldAsked;
    expect(oldRequest).not.toBeNull();

    // The server restarts while the old clean-with-main try is still out; the fresh server has an empty try queue.
    const fresh = await freshApp();
    try {
      fresh.runners.connect(
        reg.runnerId,
        (c) => {
          if (c.type === "workspace.diff") queueMicrotask(() => fresh.runners.resolveReply({ requestId: c.requestId, ok: true, data: diffData() as never }));
          if (c.type === "workspace.merge") queueMicrotask(() => fresh.runners.resolveReply({ requestId: c.requestId, ok: true, data: conflictData as never }));
          return true;
        },
        [],
      );
      await settleHeldBeforeReview(ctx.db, (id) => fresh.scheduler.releaseIfUnblocked(id));
      // The old release finally gets its conflict too: it sees the mark and does not mark or wake a second time.
      ctx.runners.resolveReply({ requestId: oldRequest!, ok: true, data: conflictData as never });
      expect(await old).toBe(false);
    } finally {
      await fresh.app.close();
    }
    const after = await row(b.id);
    expect(after).toMatchObject({ systemState: "review", reviewHeldAt: null });
    expect(after.needsMainMergedAt).not.toBeNull();
    expect(await unblocked(b.id)).toHaveLength(1);
    expect(await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "needs_main_merged")))).toHaveLength(1);
  });

  it("a restart between the mark and the wake: the mark survives, and the fresh server's missed-work sweep re-wakes the author", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Restart after mark");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();
    // The mark transaction committed but the process died before the wake reached the queue.
    await ctx.db.delete(wakes).where(eq(wakes.ticketId, b.id));
    const fresh = await freshApp();
    try {
      clock = new Date(clock.getTime() + 10 * 60_000);
      expect(await fresh.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
      expect(await missed(b.id)).toEqual([]);
      clock = new Date(clock.getTime() + 25 * 60_000);
      expect(await fresh.sweeps.run()).toMatchObject({ missedWork: { woken: 1, gaveUp: 0 } });
      const again = await missed(b.id);
      expect(again).toHaveLength(1);
      expect(again[0]!.note).toContain("still in Review");
    } finally {
      await fresh.app.close();
    }
  });

  it("a marked ticket later unassigned raises one card to have it assigned instead of sitting silent", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Unassigned while marked");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    await ctx.db.update(tickets).set({ assigneeAgentId: null }).where(eq(tickets.id, b.id));
    clock = new Date(clock.getTime() + 31 * 60_000);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 1 } });
    const cards = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.co.company.id), eq(decisions.dedupeKey, `missed:${b.id}:unassigned`)));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("nobody is assigned");
    expect(cards[0]!.options).toEqual(["Assign it", "Got it"]);
    // A second pass leaves the open card alone.
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
  });

  it("approvedUnmerged skips a marked ticket with an older approved round: no retry and no merge-didn't-finish card", async () => {
    const a = await mergedBlocker();
    await standIn({ status: "conflicts" });
    const b = await heldInReview(a.id, "Marked with an old approved round");
    await ctx.scheduler.releaseIfUnblocked(b.id);
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", reviewerAgentId: ctx.dev.id, round: 1, seq: 0, status: "approved", createdAt: new Date(clock.getTime() - 2 * 3_600_000), decidedAt: new Date(clock.getTime() - 3_600_000) });
    clock = new Date(clock.getTime() + 2 * 3_600_000);
    expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
    expect(await ctx.db.select().from(decisions).where(eq(decisions.dedupeKey, `merge-stuck:${b.id}`))).toEqual([]);
  });
});
