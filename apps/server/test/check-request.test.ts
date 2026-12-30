import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, runners, settings, tickets } from "../src/db/schema.js";
import { CHECK_QUEUE_MODE_KEY, checkQueue } from "../src/services/check-queue.js";
import { CHECK_REUSED_KIND, checkRequestService, CheckRequestError } from "../src/services/check-request.js";
import { reusedRow } from "../src/mcp-merge-line.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

const diff = (over: Partial<WorkspaceDiff> = {}): WorkspaceDiff => ({ baseCommit: "b", head: "headcommit1", tree: "tree1", commits: [{ sha: "headcommit1", subject: "x" }], files: [], diff: "", truncated: false, ...over });

async function setup(d: WorkspaceDiff = diff(), mode: "server" | "legacy" = "server") {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  // BOS-1503: the row is no longer read; "legacy" seeds an old install's row to prove it changes nothing.
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: mode });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: 1, assigneeAgentId: a!.id, systemState: "in_progress" } as never).returning();
  const svc = checkRequestService(db, { diff: async () => d });
  return { svc, db, co: co!.id, agent: a!.id, ticket: t!.id };
}

describe("request_check", () => {
  it("queues a quick pre-review job on the committed head and tree, and says its place", async () => {
    const s = await setup();
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).toMatch(/quick check of commit headcomm is queued/);
    expect(msg).toMatch(/number 1 in line/);
    const [job] = await s.db.select().from(checkJobs);
    expect(job).toMatchObject({ kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "tree1", requestedBy: s.agent, state: "queued" });
  });
  it("asking twice for the same code queues one job", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(await s.db.select().from(checkJobs)).toHaveLength(1);
  });
  // BOS-1412: asking again for code that is already waiting hands back the same job and place, never a re-queue.
  it("asking again for a commit that is already waiting keeps that job and its place", async () => {
    const s = await setup();
    // Another ticket is ahead in line, so this ticket's job is number 2: a re-queue would send it behind.
    const spare = await s.db.insert(tickets).values({ companyId: s.co, projectId: (await s.db.select().from(tickets))[0]!.projectId, title: "Ahead", number: 2 } as never).returning();
    await checkQueue(s.db).enqueue({ companyId: s.co, projectId: spare[0]!.projectId, ticketId: spare[0]!.id, kind: "pre_review", scope: "quick", commit: "c".repeat(40), tree: "t".repeat(40), command: "scripts/check-quick.sh" });
    const first = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(first).toMatch(/number 2 in line/);
    const [job] = await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, s.ticket));
    const started = job!.queuedAt;
    for (let i = 0; i < 3; i++) {
      const again = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      expect(again).toMatch(/already queued at no\. 2/);
      expect(again).toMatch(/its result will wake you/);
    }
    const jobs = await s.db.select().from(checkJobs).where(eq(checkJobs.ticketId, s.ticket));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.state).toBe("queued");
    expect(jobs[0]!.queuedAt.getTime()).toBe(started.getTime());
    expect(jobs[0]!.reason).toBeNull();
  });
  it("a running check is handed back as running, and a different tree still supersedes the waiting one", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const [job] = await s.db.select().from(checkJobs);
    await s.db.update(checkJobs).set({ state: "running" }).where(eq(checkJobs.id, job!.id));
    const again = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(again).toMatch(/already running now/);
    expect(await s.db.select().from(checkJobs)).toHaveLength(1);
    // Other code is a new request: the running one is left to finish, and the new commit queues.
    const moved = await setup(diff({ head: "headcommit2", tree: "tree2" }));
    await moved.svc.request({ companyId: moved.co, agentId: moved.agent, ticketId: moved.ticket });
    await moved.svc.request({ companyId: moved.co, agentId: moved.agent, ticketId: moved.ticket });
    const fresh = checkRequestService(moved.db, { diff: async () => diff({ head: "headcommit3", tree: "tree3" }) });
    await fresh.request({ companyId: moved.co, agentId: moved.agent, ticketId: moved.ticket });
    const rows = await moved.db.select().from(checkJobs).where(eq(checkJobs.ticketId, moved.ticket));
    expect(rows.map((r) => [r.tree, r.state]).sort()).toEqual([
      ["tree2", "cancelled"],
      ["tree3", "queued"],
    ]);
    expect(rows.find((r) => r.tree === "tree2")!.reason).toMatch(/newer commit/);
  });
  it("a reused request leaves one check_reused row (no agent) for the check-line export; a fresh one leaves none (BOS-1309)", async () => {
    const s = await setup();
    const mine = () => s.db.select().from(activity).where(and(eq(activity.ticketId, s.ticket), eq(activity.kind, CHECK_REUSED_KIND)));
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(await mine()).toHaveLength(0);
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await s.db.update(checkJobs).set({ state: "passed" });
    expect(await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatch(/Already answered/);
    const rows = await mine();
    // Sorted by value, not time: two rows can share a millisecond.
    expect(rows.map((r) => r.detail).sort((a, b) => String(a!.reused).localeCompare(String(b!.reused)))).toEqual([
      { reused: "live", scope: "quick", outcome: "queued" },
      { reused: "passed", scope: "quick", outcome: "passed" },
    ]);
    expect(rows.every((r) => r.agentId === null && r.companyId === s.co)).toBe(true);
  });
  // BOS-3710: a request on the very tree an earlier job passed is answered from that pass, even under another commit, and it never runs.
  it("reuses an earlier pass on an identical tree rather than queueing it (BOS-3710)", async () => {
    const s = await setup(diff({ head: "headcommit1", tree: "same-tree" }));
    const a = (await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).includes("queued");
    expect(a).toBe(true);
    const [first] = await s.db.select().from(checkJobs);
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.id, first!.id));
    // Same tree, a different commit (a rebase or an empty commit): still the same code.
    const rebased = checkRequestService(s.db, { diff: async () => diff({ head: "headcommit2", tree: "same-tree" }) });
    expect(await rebased.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatch(/Already answered/);
    const rows = await s.db.select().from(checkJobs);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.state).toBe("passed");
    // The reuse is recorded for the check-line export, with repeats (the pass it came after).
    const reuse = await s.db.select().from(activity).where(and(eq(activity.ticketId, s.ticket), eq(activity.kind, CHECK_REUSED_KIND)));
    expect(reuse.map((r) => r.detail)).toEqual([{ reused: "passed", scope: "quick", outcome: "passed" }]);
    const repeat = reusedRow({ ticketId: s.ticket, at: reuse[0]!.at, detail: reuse[0]!.detail as Record<string, unknown> }, 1);
    expect(repeat).toMatchObject({ outcome: "passed", reused: "passed", repeats: 1 });
  });
  it("an urgent ticket's check gets the urgent priority (0), ahead of a normal one", async () => {
    const s = await setup();
    await s.db.update(tickets).set({ urgent: true } as never);
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const [job] = await s.db.select().from(checkJobs);
    expect(job!.priority).toBe(0);
  });
  it("a full request carries the full command, never the quick script", async () => {
    const s = await setup();
    const svc = checkRequestService(s.db, { diff: async () => diff(), command: async (scope) => (scope === "full" ? "pnpm run full-check" : "scripts/check-quick.sh") });
    await svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket, scope: "full" });
    const [job] = await s.db.select().from(checkJobs);
    expect(job).toMatchObject({ scope: "full", command: "pnpm run full-check" });
  });
  it("queues on an install whose stored setting still says legacy (BOS-1503)", async () => {
    const old = await setup(diff(), "legacy");
    expect(await old.svc.request({ companyId: old.co, agentId: old.agent, ticketId: old.ticket })).toMatch(/is queued/);
    expect(await old.db.select().from(checkJobs)).toHaveLength(1);
  });
  it("refuses for another agent, and with nothing committed", async () => {
    const s = await setup();
    await expect(s.svc.request({ companyId: s.co, agentId: "00000000-0000-4000-8000-000000000000", ticketId: s.ticket })).rejects.toBeInstanceOf(CheckRequestError);
    const dirty = await setup(diff({ commits: [], files: [{ path: "a", added: 1, removed: 0 }] }));
    await expect(dirty.svc.request({ companyId: dirty.co, agentId: dirty.agent, ticketId: dirty.ticket })).rejects.toThrow(/commit your work first/);
  });

  it("refuses, queuing nothing, when the runner says head isn't in its shared repo, and passes on why (BOS-1544)", async () => {
    const s = await setup(diff({ unsynced: "commit headcommit1 isn't in the runner's shared repo: Couldn't bring ticket x's branch over from its copy: fatal: bad object" }));
    await expect(s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).rejects.toThrow(/couldn't copy your branch .*nothing was queued.*fatal: bad object/);
    expect(await s.db.select().from(checkJobs)).toHaveLength(0);
  });
});

// BOS-1922: the move to review waits for the quick check on the current head.
describe("review refusal for the quick check", () => {
  it("no check on the head, or a no-code ticket: allowed", async () => {
    const s = await setup();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await s.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });
  it("queued, running and failed refuse with the head and state; passed allows", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    // Blocked, so the requester's own move isn't held as "Being checked" and the refusal wording shows.
    await s.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, s.ticket));
    for (const state of ["queued", "running"]) {
      await s.db.update(checkJobs).set({ state }).where(eq(checkJobs.ticketId, s.ticket));
      expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBe(`the quick check on headcomm hasn't passed yet (${state}). It wakes you when it finishes; move to review then.`);
    }
    await s.db.update(checkJobs).set({ state: "failed" }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBe("the quick check on headcomm hasn't passed yet (failed). Fix what it reports, commit, then move to review again (that queues a new check).");
    await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });
  it("a check that only timed out waiting for a slot does not refuse the move to review, and a real failure still does (BOS-4902)", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    for (const tail of [
      "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock",
      "check-all: gave up waiting for the heavy-phase lock /tmp/x.lock: the queue made no progress for 120 min (place 1 of 1; the check holding the slot has not changed)",
    ]) {
      await s.db.update(checkJobs).set({ state: "failed", exitCode: 75, logTail: tail }).where(eq(checkJobs.ticketId, s.ticket));
      expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBeNull();
    }
    await s.db.update(checkJobs).set({ state: "failed", exitCode: 1, logTail: "FAIL typecheck" }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toMatch(/Fix what it reports/);
  });

  it("a check on an older head does not hold a new head, and a cancelled one is not a hold", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const newer = checkRequestService(s.db, { diff: async () => diff({ head: "headcommit2", tree: "tree2" }) });
    expect(await newer.reviewRefusal(s.co, s.ticket)).toBeNull();
    await s.db.update(checkJobs).set({ state: "cancelled" }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });
  it("a stored legacy setting changes nothing: a failed check on the head still refuses (BOS-1503)", async () => {
    const s = await setup(diff(), "legacy");
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await s.db.update(checkJobs).set({ state: "failed" }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toMatch(/hasn't passed yet \(failed\)/);
  });
});

// BOS-2714: finished work whose check is already queued goes to review as "Being checked", not refused and left In progress.
describe("hand-in while the agent's own quick check is queued or running", () => {
  for (const state of ["queued", "running"] as const) {
    it(`${state}: the assignee's move is not refused, and the hold reuses that job with its result going to the hold`, async () => {
      const s = await setup();
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      const [asked] = await s.db.select().from(checkJobs);
      await s.db.update(checkJobs).set({ state }).where(eq(checkJobs.id, asked!.id));
      expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBeNull();
      const hold = await s.svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      expect(hold.held).toBe(true);
      const jobs = await s.db.select().from(checkJobs);
      // Same job, same place in line: nothing re-queued, nothing cancelled.
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ id: asked!.id, state, queuedAt: asked!.queuedAt });
      // No "check passed" wake for the agent: a pass opens the reviews, a failure wakes them from the hold's bounce.
      expect(jobs[0]!.requestedBy).toBeNull();
    });
  }
  it("a failed check on the head is still refused for the assignee", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await s.db.update(checkJobs).set({ state: "failed" });
    expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBe("the quick check on headcomm hasn't passed yet (failed). Fix what it reports, commit, then move to review again (that queues a new check).");
  });
  // BOS-3050 (N4b): the result wakes the job's requester only, so a mover who didn't ask is not promised a wake.
  it("a mover who didn't ask for the check is told nothing will wake them", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const other = "00000000-0000-4000-8000-000000000000";
    // Blocked so the move can't be held as "Being checked" (BOS-3943 holds an In progress ticket for any mover).
    await s.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket, other)).toBe("the quick check on headcomm hasn't passed yet (queued). Its result wakes the agent that asked for it, not you: nothing will wake you, so call schedule_check with waitFor { event: \"check_result\" } to be woken when it is recorded.");
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toMatch(/not you: nothing will wake you, so call schedule_check/);
    // A hold's job has no requester: its result books no wake for anyone.
    await s.db.update(checkJobs).set({ requestedBy: null }).where(eq(checkJobs.ticketId, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toBe("the quick check on headcomm hasn't passed yet (queued). Its result goes to the ticket's review hold, not you: nothing will wake you, so call schedule_check with waitFor { event: \"check_result\" } to be woken when it is recorded.");
  });
  it("still refused when the move can't be held: no mover, or a ticket not In progress", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(await s.svc.reviewRefusal(s.co, s.ticket, null)).toMatch(/hasn't passed yet \(queued\)/);
    await s.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, s.ticket));
    expect(await s.svc.reviewRefusal(s.co, s.ticket, s.agent)).toMatch(/hasn't passed yet \(queued\)/);
  });
  // BOS-3943: a non-assignee (e.g. CEO) moving an In progress ticket to review is held as Being checked too, reusing a live check.
  it("a non-assignee mover on an In progress ticket is not refused while a check is queued, and holdForReview adopts it (BOS-3943)", async () => {
    const s = await setup();
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const other = "00000000-0000-4000-8000-000000000000";
    expect(await s.svc.reviewRefusal(s.co, s.ticket, other)).toBeNull();
    const hold = await s.svc.holdForReview({ companyId: s.co, agentId: other, ticketId: s.ticket });
    expect(hold.held).toBe(true);
    const jobs = await s.db.select().from(checkJobs);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.requestedBy).toBeNull();
  });
});
