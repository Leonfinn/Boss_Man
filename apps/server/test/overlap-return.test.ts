// BOS-3143: when a same-file hold lifts, an unchanged branch that merges cleanly goes back to review by itself (no author run);
// anything else keeps the single "unblocked" wake. Real app, real scheduler; the runner's two answers (head, clean merge) are fakes.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, reviewRequests, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND } from "../src/services/overlap-hold.js";
import { MERGE_WAIT_MS } from "../src/services/review-common.js";
import { recordChangesAnsweredInWords } from "../src/services/review-change-requests.js";
import { cleanVerdictOf, OVERLAP_DECLINED_KIND, OVERLAP_RETURN_KIND, oneAtATime, returnHeldToReview, TRIP_IDLE_CLEAR_MS } from "../src/services/overlap-return.js";
import { settleHeldBeforeReview } from "../src/services/overlap-hold.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  return { ...built, db, close, co, dev, project, req };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const HEAD = "1111111aaaaaaa";
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", ...over }).returning())[0]!;
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const unblocked = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, "unblocked")));
const lineEvents = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, OVERLAP_RETURN_KIND)));
const settled: string[] = [];
const deps = (over: Partial<Parameters<typeof returnHeldToReview>[2]> = {}) => ({ head: async () => HEAD, cleanWithMain: async () => true, adoptMigrations: async () => null, settle: async (id: string) => void settled.push(id), ...over });
/** The clean-with-main answer of a branch whose only clash with main is a database-update number. */
const numberClash = async () => ({ clean: true, renumber: true }) as const;
const renamedRows = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "migration_renamed")));

/** B is held behind merged-soon A the way overlapHold leaves it: Blocked, a waits-on link until merged, an overlap_hold row. */
async function held() {
  settled.length = 0;
  const a = await mk("Deployer self-update", { assigneeAgentId: null });
  const b = await mk("Image clean-up", { systemState: "blocked" });
  await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: ["x"] } });
  const { addTicketDependency } = await import("../src/services/ticket-links.js");
  await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: b.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" }, origin: "overlap_hold", now: () => new Date() });
  await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "passed" });
  return { a, b };
}
const merge = async (a: { id: string }) => {
  await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
  await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
  await ctx.scheduler.onTicketMerged(a.id);
};

describe("a lifted same-file hold goes back to review by itself (BOS-3143)", () => {
  it("unchanged head, passing quick check, clean merge: review with the check hold, no wake, a note and a record; settle opens the reviews", async () => {
    const { a, b } = await held();
    // A has not merged: the hold is still open, so nothing returns.
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    expect((await row(b.id)).systemState).toBe("blocked");
    await merge(a);
    // The real scheduler had no runner to ask, so it woke the author once; reset to test the function alone.
    // The note the hold wrote (overlap-hold.ts).
    await ctx.db.update(tickets).set({ systemState: "blocked", stateNote: "Held before review: waits for BOS-1 to merge (same files). Its reviews open after that." }).where(eq(tickets.id, b.id));
    await ctx.db.delete(wakes).where(eq(wakes.ticketId, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(true);
    const after = await row(b.id);
    expect(after.systemState).toBe("review");
    // BOS-3363: the hold's note is replaced, so the reviewer woken next doesn't read "Held before review".
    expect(after.stateNote).toMatch(/^Back in review by itself: the ticket it was held behind has merged, and this branch \(1111111a\)/);
    expect(after.checkHoldAt).not.toBeNull();
    expect(await unblocked(b.id)).toEqual([]);
    expect(settled).toEqual([b.id]);
    expect(await lineEvents(b.id)).toHaveLength(1);
    const notes = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(notes.map((n) => n.text).join("\n")).toContain("put it back in review itself");
  });

  it("BOS-4470: a hold that lifted without the other ticket merging never says it has merged", async () => {
    const { a, b } = await held();
    // The link was removed (its ticket left the merge queue); it is still open.
    const { ticketDependencies } = await import("../src/db/schema.js");
    await ctx.db.delete(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, b.id));
    expect((await row(a.id)).mergedAt).toBeNull();
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(true);
    expect((await row(b.id)).stateNote).toMatch(/^Back in review by itself: it no longer waits on the ticket it was held behind, and this branch/);
    const notes = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(notes.map((n) => n.text).join("\n")).not.toContain("has merged");
  });

  it("a changed head, a clash with main, no passing check, or no hold on record: false and nothing moves", async () => {
    const { b } = await held();
    expect(await returnHeldToReview(ctx.db, b.id, deps({ head: async () => "2222222bbbbbbb" }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ head: async () => null }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => false }))).toBe(false);
    await ctx.db.update(checkJobs).set({ state: "failed" }).where(eq(checkJobs.ticketId, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    const plain = await mk("Never held", { systemState: "blocked" });
    expect(await returnHeldToReview(ctx.db, plain.id, deps())).toBe(false);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(settled).toEqual([]);
  });

  it("through the real release: when it can't return, the author is woken exactly once, however many merge signals arrive", async () => {
    const { a, b } = await held();
    await merge(a);
    await ctx.scheduler.onTicketMerged(a.id);
    expect((await row(b.id)).systemState).toBe("ready");
    expect(await unblocked(b.id)).toHaveLength(1);
  });
});

describe("BOS-4580: a hold release does not reopen reviews over an unanswered request for changes on the same head", () => {
  const NEW_HEAD = "2222222bbbbbbb";
  /** The blocker has merged, so only the unanswered change request can keep the held ticket from returning by itself. */
  async function releasedWithRequest(head: string) {
    const { a, b } = await held();
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", round: 1, status: "changes_requested", head, notes: "Escape the filter." });
    return { a, b };
  }
  const declined = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, OVERLAP_DECLINED_KIND)));

  it("declines and records why when the same head has an unanswered request for changes", async () => {
    const { b } = await releasedWithRequest(HEAD);
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(settled).toEqual([]);
    expect(await lineEvents(b.id)).toEqual([]);
    const rows = await declined(b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe(
      `Not put back in review by itself: a reviewer asked for changes and they have not been answered yet. The code is still at commit ${HEAD.slice(0, 8)}, the one the reviewer read. Next, the author changes the code or says why no change is needed.`,
    );
    const detail = rows[0]!.detail as { why?: string; head?: string; requestIds?: string[]; notes?: string };
    expect(detail).toMatchObject({ why: "open_change_requests", head: HEAD });
    expect(detail.requestIds).toHaveLength(1);
    expect(detail.notes).toContain("Escape the filter.");
  });

  it("still returns once the request was answered in words, overruled, or the head moved on", async () => {
    const { b } = await releasedWithRequest(HEAD);
    const [req] = await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, b.id));
    const answered = await releasedWithRequest(HEAD);
    const [req2] = await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, answered.b.id));
    await recordChangesAnsweredInWords(ctx.db, {
      companyId: ctx.co.company.id,
      ticketId: answered.b.id,
      head: HEAD,
      reason: "The missing write-up is in the state note; no code change was needed.",
      requests: [{ id: req2!.id, kind: "code", reviewer: null, reviewerAgentId: null, head: HEAD, notes: req2!.notes }],
    });
    expect(await returnHeldToReview(ctx.db, answered.b.id, deps())).toBe(true);
    expect((await row(answered.b.id)).systemState).toBe("review");
    expect(settled).toEqual([answered.b.id]);
    expect(await declined(answered.b.id)).toEqual([]);

    await ctx.db.update(reviewRequests).set({ status: "overruled" }).where(eq(reviewRequests.id, req!.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(true);
    expect((await row(b.id)).systemState).toBe("review");

    settled.length = 0;
    const moved = await releasedWithRequest(HEAD);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: moved.b.id, kind: "pre_review", scope: "quick", commit: NEW_HEAD, tree: "tree-2", state: "passed" });
    expect(await returnHeldToReview(ctx.db, moved.b.id, deps({ head: async () => NEW_HEAD }))).toBe(true);
    expect((await row(moved.b.id)).systemState).toBe("review");
    expect(await declined(moved.b.id)).toEqual([]);
  });
});

describe("BOS-4495: every release that does not return the ticket says why", () => {
  /** The hold's blocker merged and the real release ran (it declined, as it has no runner); back to Blocked, with its rows cleared, to try the function alone. */
  const released = async () => {
    const h = await held();
    await merge(h.a);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, h.b.id));
    await ctx.db.delete(activity).where(and(eq(activity.ticketId, h.b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    return h;
  };
  const declined = async (id: string) => (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);

  it("a changed head, an unreadable head, a failed check, no check, a clash, a failed try and a lost answer each leave one row naming the cause", async () => {
    const { b } = await released();
    expect(await returnHeldToReview(ctx.db, b.id, deps({ head: async () => null }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ head: async () => "2222222bbbbbbb" }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => false }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => ({ clean: false, why: "no_answer", detail: "no reply within the wait" }) }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => ({ clean: false, why: "try_failed", detail: "The runner lost the workspace." }) }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => { throw new Error("runner gone"); } }))).toBe(false);
    await ctx.db.update(checkJobs).set({ state: "failed" }).where(eq(checkJobs.ticketId, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    await ctx.db.delete(checkJobs).where(eq(checkJobs.ticketId, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    expect(await declined(b.id)).toEqual(["head_unreadable", "new_head", "clash", "no_answer", "try_failed", "error", "no_passing_check", "no_passing_check"]);
    const [row1] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    expect(row1!.summary).toContain("branch head could not be read");
  });

  it("a renumbered branch, a ticket that is not held and a move that is refused each leave a row too; a return leaves none", async () => {
    const { a, b } = await held();
    await merge(a);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    await ctx.db.delete(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: numberClash, adoptMigrations: async () => [{ from: "0220_cost", to: "0222_cost" }] }))).toBe(false);
    // The ticket changed under the move (the version moved on): the move is lost.
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: async () => { await ctx.db.update(tickets).set({ version: 99 }).where(eq(tickets.id, b.id)); return true; } }))).toBe(false);
    const plain = await mk("Never held", { systemState: "blocked" });
    expect(await returnHeldToReview(ctx.db, plain.id, deps())).toBe(false);
    const done = await mk("Finished", { systemState: "done" });
    expect(await returnHeldToReview(ctx.db, done.id, deps())).toBe(false);
    expect(await declined(b.id)).toEqual(["migration_renumbered", "move_lost"]);
    // An ordinary release of a ticket with no same-file hold (or that was never held at all) stays silent.
    expect(await declined(plain.id)).toEqual([]);
    expect(await declined(done.id)).toEqual([]);
  });

  it("a clean return writes no declined row", async () => {
    const { b } = await released();
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(true);
    expect(await declined(b.id)).toEqual([]);
  });

  it("cleanVerdictOf: only an answer that names a problem in the branch is a clash; a moved main or other reply is a failed try, and only no reply is no_answer", () => {
    expect(cleanVerdictOf({ status: "prepared" })).toEqual({ clean: true });
    // BOS-4470: the runner merged it only by moving a database-update number.
    expect(cleanVerdictOf({ status: "prepared", renamed: [] })).toEqual({ clean: true });
    expect(cleanVerdictOf({ status: "prepared", renamed: [{ from: "0220_cost", to: "0222_cost" }] })).toEqual({ clean: true, renumber: true });
    expect(cleanVerdictOf({ status: "conflicts" })).toMatchObject({ clean: false, why: "clash" });
    expect(cleanVerdictOf({ status: "migration_journal" })).toMatchObject({ clean: false, why: "clash" });
    expect(cleanVerdictOf({ status: "main_moved" })).toMatchObject({ clean: false, why: "try_failed" });
    expect(cleanVerdictOf({ status: "already_merged" })).toMatchObject({ clean: false, why: "try_failed" });
    expect(cleanVerdictOf(null)).toMatchObject({ clean: false, why: "no_answer" });
  });
});

describe("BOS-4495: ten held branches released at once all go back to review, one clean-with-main try at a time", () => {
  it("through the real release and a runner that answers: all ten in review, no author wake, never two tries in flight; a try with no answer says so", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/site.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let inFlight = 0;
    let peak = 0;
    let tries = 0;
    let answer: "prepared" | "error" = "prepared";
    ctx.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { baseCommit: "a".repeat(40), head: HEAD, commits: [], files: [], diff: "", truncated: false } }));
      if (c.type === "workspace.merge") {
        tries++;
        inFlight++;
        peak = Math.max(peak, inFlight);
        // The runner takes a while per try (a real merge does), so tries that overlap would show.
        setTimeout(() => {
          inFlight--;
          ctx.runners.resolveReply(answer === "prepared" ? { requestId: c.requestId, ok: true, data: { status: "prepared", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40) } } : { requestId: c.requestId, ok: false, error: "The runner lost the workspace." });
        }, 5);
      }
      return true;
    }, []);
    const a = await mk("Deployer self-update", { assigneeAgentId: null });
    const { addTicketDependency } = await import("../src/services/ticket-links.js");
    const held10 = [];
    for (let i = 0; i < 10; i++) {
      const b = await mk(`Held branch ${i}`, { systemState: "blocked", branch: `bossman/held-${i}`, firstStartedAt: new Date() });
      await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: ["x"] } });
      await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: b.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" }, origin: "overlap_hold", now: () => new Date() });
      await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "passed" });
      held10.push(b);
    }
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
    // Two merges a minute apart used to release overlapping batches: every release asked at once.
    await Promise.all(held10.map((b) => ctx.scheduler.releaseIfUnblocked(b.id)));
    expect(tries).toBe(10);
    expect(peak).toBe(1);
    for (const b of held10) {
      expect((await row(b.id)).systemState).toBe("review");
      expect(await unblocked(b.id)).toEqual([]);
    }

    // A runner whose try fails with an error reply about this one ticket: it is not a silent runner, so the record says
    // try_failed and the queue is not tripped: the next held branch is still asked and goes back to review.
    answer = "error";
    const c = await mk("Held branch error reply", { systemState: "blocked", branch: "bossman/held-error", firstStartedAt: new Date() });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: c.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: ["x"] } });
    await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: c.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" }, origin: "overlap_hold", now: () => new Date() });
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: c.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "passed" });
    expect(await ctx.scheduler.releaseIfUnblocked(c.id)).toBe(true);
    expect(tries).toBe(11);
    expect((await row(c.id)).systemState).toBe("ready");
    expect(await unblocked(c.id)).toHaveLength(1);
    const why = (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, c.id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);
    expect(why).toEqual(["try_failed"]);

    answer = "prepared";
    const d = await mk("Held branch after error", { systemState: "blocked", branch: "bossman/held-after-error", firstStartedAt: new Date() });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: d.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: ["x"] } });
    await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: d.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" }, origin: "overlap_hold", now: () => new Date() });
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: d.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: "tree-1", state: "passed" });
    expect(await ctx.scheduler.releaseIfUnblocked(d.id)).toBe(true);
    expect(tries).toBe(12);
    expect((await row(d.id)).systemState).toBe("review");
    expect(await unblocked(d.id)).toEqual([]);
  });
});

describe("BOS-4495: clean-with-main tries run one at a time", () => {
  it("20 tries started together never overlap and run in the order they came; a try that throws does not stop the rest", async () => {
    const one = oneAtATime();
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const tries = Array.from({ length: 20 }, (_, i) =>
      one(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setImmediate(r));
        order.push(i);
        running--;
        if (i === 3) throw new Error("runner gone");
        return i;
      }).catch(() => -1),
    );
    const results = await Promise.all(tries);
    expect(peak).toBe(1);
    expect(order).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(results[3]).toBe(-1);
    expect(results[19]).toBe(19);
  });

  it("a tripped queue stays tripped after it drains, short-circuits the next try, clears on reconnect, and probes again after the idle window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const one = oneAtATime({ clearAfterMs: 1000 });
      let calls = 0;
      const noAnswer = (r: { ok: boolean }) => !r.ok;
      const run = () => one(async () => { calls++; return { ok: false }; }, { noAnswer, whenTripped: () => ({ ok: false }) });
      await run();
      expect(one.tripped()).toBe(true);
      expect(one.pending()).toBe(0);
      // The queue is empty now, but the trip outlasts it: a release right after is not sent to the runner.
      await run();
      expect(calls).toBe(1);
      expect(one.tripped()).toBe(true);
      // A reconnect clears it straight away.
      one.clearTrip();
      await run();
      expect(calls).toBe(2);
      expect(one.tripped()).toBe(true); // answered with noAnswer again
      // Idle for the window: the trip clears by itself and the next try probes the runner.
      await vi.advanceTimersByTimeAsync(1000);
      expect(one.tripped()).toBe(false);
      await run();
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BOS-4495 review fixes: per-runner queues, overlapping releases, restart recovery", () => {
  const diffReply = (requestId: string) =>
    ctx.runners.resolveReply({ requestId, ok: true, data: { baseCommit: "a".repeat(40), head: HEAD, commits: [], files: [], diff: "", truncated: false } });
  const mergeReply = (requestId: string) =>
    ctx.runners.resolveReply({ requestId, ok: true, data: { status: "prepared", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40) } });
  /** The branch merges once its database-update number moves: the answer that asks for the renumber (BOS-4470). */
  const renumberReply = (requestId: string) =>
    ctx.runners.resolveReply({ requestId, ok: true, data: { status: "prepared", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40), renamed: [{ from: "0220_cost", to: "0222_cost" }] } });
  const addTicketDependency = async (blockedTicketId: string, blockerTicketId: string, companyId = ctx.co.company.id) => {
    const { addTicketDependency: add } = await import("../src/services/ticket-links.js");
    await add(ctx.db, { companyId, blockedTicketId, blockerTicketId, until: "merged", actor: { type: "system" }, origin: "overlap_hold", now: () => new Date() });
  };
  const heldInReview = async (aId: string, title: string, companyId = ctx.co.company.id, projectId = ctx.project.id, devId = ctx.dev.id) => {
    const b = (await ctx.db.insert(tickets).values({ companyId, projectId, title, assigneeAgentId: devId, systemState: "review", reviewHeldAt: new Date(), branch: `bossman/${title}` }).returning())[0]!;
    await ctx.db.insert(activity).values({ companyId, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [aId], files: ["x"] } });
    await addTicketDependency(b.id, aId, companyId);
    await ctx.db.insert(checkJobs).values({ companyId, projectId, ticketId: b.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${title}`, state: "passed" });
    return b;
  };

  it("clean-with-main tries are serialised per runner: one company's silent runner does not hold another company's release", async () => {
    const coB = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const devB = (await ctx.req("POST", `/api/companies/${coB.company.id}/agents`, { name: "Dev B" })).json() as { id: string };
    const projectB = (await ctx.req("POST", `/api/companies/${coB.company.id}/projects`, { name: "Site B" })).json() as { id: string };
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    await ctx.req("PATCH", `/api/projects/${projectB.id}`, { repoUrl: "https://github.com/example/b.git" });
    const regA = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    const regB = (await ctx.req("POST", `/api/companies/${coB.company.id}/runner`, {})).json() as { runnerId: string };
    let silentMerge: string | null = null;
    let onSilentMerge: (() => void) | null = null;
    const silentAsked = new Promise<void>((r) => { onSilentMerge = r; });
    ctx.runners.connect(regA.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") {
        silentMerge = c.requestId; // connected but never answers
        onSilentMerge?.();
      }
      return true;
    }, []);
    let askedB = 0;
    ctx.runners.connect(regB.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") {
        askedB++;
        queueMicrotask(() => mergeReply(c.requestId));
      }
      return true;
    }, []);
    const aA = await mk("Blocker A", { assigneeAgentId: null });
    const aB = (await ctx.db.insert(tickets).values({ companyId: coB.company.id, projectId: projectB.id, title: "Blocker B", systemState: "review", assigneeAgentId: null }).returning())[0]!;
    for (const a of [aA, aB]) await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    const bA = await heldInReview(aA.id, "Held A");
    const bB = await heldInReview(aB.id, "Held B", coB.company.id, projectB.id, devB.id);
    const releaseA = ctx.scheduler.releaseIfUnblocked(bA.id);
    await silentAsked;
    expect(silentMerge).not.toBeNull();
    // Company B's healthy runner is asked and its ticket returns while A's try is still pending.
    const releasedB = await ctx.scheduler.releaseIfUnblocked(bB.id);
    expect(releasedB).toBe(true);
    expect((await row(bB.id)).systemState).toBe("review");
    expect(askedB).toBe(1);
    expect((await row(bA.id)).systemState).toBe("review"); // held, not yet returned
    if (silentMerge) mergeReply(silentMerge);
    expect(await releaseA).toBe(true);
    expect((await row(bA.id)).systemState).toBe("review");
  });

  it("a connected runner that never answers makes the rest of the batch decline at once: 5 held tickets reach Ready within one wait, not five", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let tries = 0;
    let onFirstAsked: (() => void) | null = null;
    const firstAsked = new Promise<void>((r) => { onFirstAsked = r; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      ctx.runners.connect(reg.runnerId, (c) => {
        if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
        if (c.type === "workspace.merge") {
          tries++;
          onFirstAsked?.();
        }
        return true;
      }, []);
      const a = await mk("Blocker", { assigneeAgentId: null });
      await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
      const held5 = await Promise.all(Array.from({ length: 5 }, (_, i) => heldInReview(a.id, `Silent ${i}`)));
      const releases = Promise.all(held5.map((b) => ctx.scheduler.releaseIfUnblocked(b.id)));
      await firstAsked;
      // Let the other four releases reach the runner's queue before the first try's 10-minute wait is advanced.
      for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(2 * MERGE_WAIT_MS);
      expect(await releases).toEqual([true, true, true, true, true]);
      expect(tries).toBe(1);
      for (const b of held5) {
        expect((await row(b.id)).systemState).toBe("ready");
        expect(await unblocked(b.id)).toHaveLength(1);
        const declined = (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);
        expect(declined).toEqual(["no_answer"]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("two overlapping releases of one held ticket return it once, with no Ready move and no author wake", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    const pendingMerges: string[] = [];
    ctx.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") {
        pendingMerges.push(c.requestId);
        setTimeout(() => mergeReply(c.requestId), 20);
      }
      return true;
    }, []);
    const a = await mk("Blocker", { assigneeAgentId: null });
    await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    const b = await heldInReview(a.id, "Overlapping");
    const [r1, r2] = await Promise.all([ctx.scheduler.releaseIfUnblocked(b.id), ctx.scheduler.releaseIfUnblocked(b.id)]);
    expect([r1, r2]).toEqual([true, true]);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect(await unblocked(b.id)).toEqual([]);
    expect(pendingMerges).toHaveLength(1);
  });

  it("a server restart partway through queued tries leaves the sweep to return the rest to review", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    const oldMerges: string[] = [];
    let oldReleased = false;
    let onOldMergeAsked: (() => void) | null = null;
    const oldMergeAsked = new Promise<void>((r) => { onOldMergeAsked = r; });
    ctx.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") {
        // Before the restart the old queue hangs; after it, replies drain so the abandoned promises finish cleanly.
        if (oldReleased) queueMicrotask(() => mergeReply(c.requestId));
        else {
          oldMerges.push(c.requestId);
          onOldMergeAsked?.();
        }
      }
      return true;
    }, []);
    const a = await mk("Blocker", { assigneeAgentId: null });
    await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    const guarded = await Promise.all(Array.from({ length: 4 }, (_, i) => heldInReview(a.id, `Held ${i}`)));
    const oldTries = Promise.all(guarded.map((b) => ctx.scheduler.releaseIfUnblocked(b.id)));
    await oldMergeAsked;
    expect(oldMerges.length).toBe(1);
    // A fresh server instance (new process, empty in-memory try queue) picks the held tickets up on its sweep.
    const fresh = await buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    fresh.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => fresh.runners.resolveReply({ requestId: c.requestId, ok: true, data: { baseCommit: "a".repeat(40), head: HEAD, commits: [], files: [], diff: "", truncated: false } }));
      if (c.type === "workspace.merge") queueMicrotask(() => fresh.runners.resolveReply({ requestId: c.requestId, ok: true, data: { status: "prepared", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40) } }));
      return true;
    }, []);
    try {
      // The sweep runs on each pass until nothing is held any more (a release can need more than one pass).
      await settleHeldBeforeReview(ctx.db, (id) => fresh.scheduler.releaseIfUnblocked(id));
      for (const b of guarded) {
        expect((await row(b.id)).systemState).toBe("review");
        expect((await row(b.id)).reviewHeldAt).toBeNull();
      }
    } finally {
      oldReleased = true;
      for (const id of oldMerges) mergeReply(id);
      await oldTries.catch(() => undefined);
      await fresh.app.close();
    }
  });

  it("migration adoption shares the per-runner queue: two releases on one runner never run adoptMerge together", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let adoptInFlight = 0;
    let adoptPeak = 0;
    let adopts = 0;
    ctx.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") queueMicrotask(() => renumberReply(c.requestId));
      if (c.type === "workspace.adoptMerge") {
        adopts++;
        adoptInFlight++;
        adoptPeak = Math.max(adoptPeak, adoptInFlight);
        setTimeout(() => {
          adoptInFlight--;
          ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { status: "none" } });
        }, 10);
      }
      return true;
    }, ["migration-adopt"]);
    const a = await mk("Blocker", { assigneeAgentId: null });
    await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    const b1 = await heldInReview(a.id, "Adopt one");
    const b2 = await heldInReview(a.id, "Adopt two");
    const [r1, r2] = await Promise.all([ctx.scheduler.releaseIfUnblocked(b1.id), ctx.scheduler.releaseIfUnblocked(b2.id)]);
    expect([r1, r2]).toEqual([true, true]);
    expect(adopts).toBe(2);
    expect(adoptPeak).toBe(1);
    expect((await row(b1.id)).systemState).toBe("review");
    expect((await row(b2.id)).systemState).toBe("review");
  });

  it("a silent runner that supports migration adoption trips the queue on a timed-out adopt try: 5 held branches released together cost one wait, not six", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let adopts = 0;
    let merges = 0;
    let onFirstAdopt: (() => void) | null = null;
    const firstAdopt = new Promise<void>((r) => { onFirstAdopt = r; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      ctx.runners.connect(reg.runnerId, (c) => {
        if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
        if (c.type === "workspace.adoptMerge") {
          adopts++;
          onFirstAdopt?.();
        }
        if (c.type === "workspace.merge") {
          merges++;
          queueMicrotask(() => renumberReply(c.requestId));
        }
        return true;
      }, ["migration-adopt"]);
      const a = await mk("Blocker", { assigneeAgentId: null });
      await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
      const held5 = await Promise.all(Array.from({ length: 5 }, (_, i) => heldInReview(a.id, `Adopt silent together ${i}`)));
      const releases = Promise.all(held5.map((b) => ctx.scheduler.releaseIfUnblocked(b.id)));
      await firstAdopt;
      for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1000);
      expect(await releases).toEqual([true, true, true, true, true]);
      expect(adopts).toBe(1);
      // The clean try of each was queued before the first renumber went quiet; no second one is sent to the silent runner.
      expect(merges).toBe(5);
      for (const b of held5) {
        expect((await row(b.id)).systemState).toBe("ready");
        expect(await unblocked(b.id)).toHaveLength(1);
        const declined = (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);
        expect(declined).toEqual(["no_answer"]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("the same silent migration-adopt runner with 5 held branches released one after another costs one wait: the trip outlasts an empty queue", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let adopts = 0;
    let merges = 0;
    let onFirstAdopt: (() => void) | null = null;
    const firstAdopt = new Promise<void>((r) => { onFirstAdopt = r; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      ctx.runners.connect(reg.runnerId, (c) => {
        if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
        if (c.type === "workspace.adoptMerge") {
          adopts++;
          onFirstAdopt?.();
        }
        if (c.type === "workspace.merge") {
          merges++;
          queueMicrotask(() => renumberReply(c.requestId));
        }
        return true;
      }, ["migration-adopt"]);
      const a = await mk("Blocker", { assigneeAgentId: null });
      await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
      const held5 = [];
      for (let i = 0; i < 5; i++) held5.push(await heldInReview(a.id, `Adopt silent serial ${i}`));
      const results: boolean[] = [];
      const run = (async () => {
        for (const b of held5) results.push(await ctx.scheduler.releaseIfUnblocked(b.id));
      })();
      await firstAdopt;
      for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1000);
      await run;
      expect(results).toEqual([true, true, true, true, true]);
      expect(adopts).toBe(1);
      expect(merges).toBe(1);
      for (const b of held5) {
        expect((await row(b.id)).systemState).toBe("ready");
        expect(await unblocked(b.id)).toHaveLength(1);
        const declined = (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);
        expect(declined).toEqual(["no_answer"]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a reconnect clears the trip, and after the idle window a recovered runner is probed again", async () => {
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    type SendHandler = Parameters<typeof ctx.runners.connect>[1];
    let silent = true;
    let adopts = 0;
    let merges = 0;
    const handler: SendHandler = (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.adoptMerge") {
        adopts++;
        if (!silent) queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { status: "none" } }));
      }
      if (c.type === "workspace.merge") {
        // It still answers the read-only try; only the renumber goes quiet.
        merges++;
        queueMicrotask(() => renumberReply(c.requestId));
      }
      return true;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      ctx.runners.connect(reg.runnerId, handler, ["migration-adopt"]);
      const a = await mk("Blocker", { assigneeAgentId: null });
      await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
      const b1 = await heldInReview(a.id, "Recover one");
      const p1 = ctx.scheduler.releaseIfUnblocked(b1.id);
      for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1000);
      expect(await p1).toBe(true);
      expect((await row(b1.id)).systemState).toBe("ready");
      expect(adopts).toBe(1);
      expect(merges).toBe(1);

      // The runner is answering again and reconnects: the trip clears, so the next release is asked and returns to review
      // (a renumber that moved nothing is followed by a second clean try).
      silent = false;
      ctx.runners.connect(reg.runnerId, handler, ["migration-adopt"]);
      const b2 = await heldInReview(a.id, "Recover two");
      expect(await ctx.scheduler.releaseIfUnblocked(b2.id)).toBe(true);
      expect(adopts).toBe(2);
      expect(merges).toBe(3);
      expect((await row(b2.id)).systemState).toBe("review");
      expect(await unblocked(b2.id)).toEqual([]);

      // Silence it again (trip), then let the idle window clear the trip: the next try probes the recovered runner and answers.
      silent = true;
      const b3 = await heldInReview(a.id, "Recover three");
      const p3 = ctx.scheduler.releaseIfUnblocked(b3.id);
      for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1000);
      expect(await p3).toBe(true);
      expect((await row(b3.id)).systemState).toBe("ready");
      expect(adopts).toBe(3);
      expect(merges).toBe(4);
      silent = false;
      await vi.advanceTimersByTimeAsync(TRIP_IDLE_CLEAR_MS + 1000);
      const b4 = await heldInReview(a.id, "Recover four");
      expect(await ctx.scheduler.releaseIfUnblocked(b4.id)).toBe(true);
      expect(adopts).toBe(4);
      expect(merges).toBe(6);
      expect((await row(b4.id)).systemState).toBe("review");
      expect(await unblocked(b4.id)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays the 21 Dec merge_line_records burst: every released ticket returns or records why, and every queued try runs", async () => {
    type Row = { at: string; event: string; t: string; hold?: string };
    const rows = JSON.parse(readFileSync(new URL("./fixtures/bos-4495-merge-line-21-dec.json", import.meta.url), "utf8")) as Row[];
    // A full calendar day around the 01:23/01:24 burst and its 30-minute false alarms, ids as letters, no names or hosts.
    // Dates come from the clock (one day's span ending a little before now), so nothing fixed is written to the database.
    const first = Date.parse(rows[0]!.at);
    const last = Date.parse(rows.at(-1)!.at);
    expect(new Date(first).toISOString().slice(0, 10)).toBe(new Date(last).toISOString().slice(0, 10));
    expect(last - first).toBeGreaterThan(20 * 3_600_000);
    const base = Date.now() - 25 * 3_600_000;
    const at = (iso: string) => new Date(base + (Date.parse(iso) - first));
    const merges = rows.filter((r) => r.event === "merged");
    expect(merges.length).toBeGreaterThanOrEqual(35);
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://github.com/example/a.git" });
    const heldTickets = [];
    for (const [i, m] of merges.entries()) {
      const a = await mk(`Replay blocker ${i}`, { assigneeAgentId: null });
      await ctx.db.update(tickets).set({ systemState: "review", mergeCommit: "abc1234", mergedAt: at(m.at) }).where(eq(tickets.id, a.id));
      heldTickets.push(await heldInReview(a.id, `Replay held ${i}`));
    }
    const clashes = new Set(heldTickets.filter((_, i) => i % 5 === 4).map((b) => b.id));
    const reg = (await ctx.req("POST", `/api/companies/${ctx.co.company.id}/runner`, {})).json() as { runnerId: string };
    let tries = 0;
    let inFlight = 0;
    let peak = 0;
    ctx.runners.connect(reg.runnerId, (c) => {
      if (c.type === "workspace.diff") queueMicrotask(() => diffReply(c.requestId));
      if (c.type === "workspace.merge") {
        tries++;
        inFlight++;
        peak = Math.max(peak, inFlight);
        // Each try answers a moment later, so tries queued on the runner would overlap if they were not serialised.
        setTimeout(() => {
          inFlight--;
          if (clashes.has(c.ticketId ?? "")) ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: { status: "conflicts", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40), conflicts: ["x"] } });
          else mergeReply(c.requestId);
        }, 2);
      }
      return true;
    }, []);
    // Released together, as the 01:23/01:24 merges did: every try queues on the runner one at a time.
    const results = await Promise.all(heldTickets.map((b) => ctx.scheduler.releaseIfUnblocked(b.id)));
    expect(results.every((r) => r === true)).toBe(true);
    expect(peak).toBe(1);
    for (const [i, b] of heldTickets.entries()) {
      const after = await row(b.id);
      const declined = (await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_DECLINED_KIND)))).map((r) => (r.detail as { why: string }).why);
      if (i % 5 === 4) {
        // A real clash is recorded and wakes the author as before.
        expect(after.systemState).toBe("ready");
        expect(declined).toEqual(["clash"]);
      } else {
        expect(after.systemState).toBe("review");
        expect(after.reviewHeldAt).toBeNull();
        expect(declined).toEqual([]);
      }
    }
    expect(tries).toBe(merges.length);
  });
});

describe("BOS-3414: a hold behind a reopened ticket waits for its new merge, not its old one", () => {
  const line = (id: string) => ({ id, companyId: ctx.co.company.id });
  /** A merged an hour ago, was reopened, and was approved again at `approvedAt`: its stored merge commit is the old one. */
  async function reopenedBlocker(approvedAt: Date) {
    const { a, b } = await held();
    const mergedAt = new Date(approvedAt.getTime() - 60 * 60_000);
    await ctx.db.update(tickets).set({ mergeCommit: "old1234", mergedAt }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, line(a.id), { event: "merged", commit: "old1234" }, mergedAt);
    await lineEvent(ctx.db, line(a.id), { event: "approved", by: "Rex" }, approvedAt);
    return { a, b };
  }

  it("stays held while the blocker waits in the line again: every sweep pass leaves it Blocked, with no return, wake or settle", async () => {
    const { b } = await reopenedBlocker(new Date());
    const { openBlockers } = await import("../src/services/ticket-links.js");
    // The one shared answer the lift (openBlockers) and the hold both read: remergePending says the new merge hasn't landed.
    const { remergePending } = await import("../src/services/merge-line-conflicts.js");
    const [a] = await ctx.db.select({ id: tickets.id, mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.title, "Deployer self-update"));
    expect(await remergePending(ctx.db, a!.id, a!.mergedAt)).toBe(true);
    for (let i = 0; i < 5; i++) {
      expect(await openBlockers(ctx.db, b.id)).toHaveLength(1);
      expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(false);
      expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    }
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(await unblocked(b.id)).toEqual([]);
    expect(await lineEvents(b.id)).toEqual([]);
    expect(settled).toEqual([]);
  });

  it("is released once the blocker's new merge lands, and not before its merge time is recorded", async () => {
    const { a, b } = await reopenedBlocker(new Date(Date.now() - 5 * 60_000));
    // The landing: the merge commit and time are stored, then the release runs (the line's "merged" row comes after).
    await ctx.db.update(tickets).set({ mergeCommit: "new5678", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    expect((await row(b.id)).systemState).not.toBe("blocked");
    // Exactly once: the next passes find nothing left to release, and the author is woken once.
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(false);
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(false);
    expect(await unblocked(b.id)).toHaveLength(1);
  });

  it("a blocker that merged once and left the line without a new approval still counts as merged", async () => {
    const { a, b } = await held();
    await ctx.db.update(tickets).set({ mergeCommit: "old1234", mergedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, line(a.id), { event: "merged", commit: "old1234" }, new Date(Date.now() - 60 * 60_000));
    const { openBlockers } = await import("../src/services/ticket-links.js");
    expect(await openBlockers(ctx.db, b.id)).toEqual([]);
  });
});

describe("BOS-3327: a held branch whose update number clashed is renumbered on release", () => {
  it("adopted: the branch was renumbered, so the ticket is not returned by itself; a note and a record name the numbers", async () => {
    const { a, b } = await held();
    await merge(a);
    // Back to blocked, the way the release left it before the renumber step runs.
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const renamed = [{ from: "0220_cost", to: "0222_cost" }];
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: numberClash, adoptMigrations: async () => renamed }))).toBe(false);
    // Not returned by itself: the head changed with the renumber, so a fresh check is needed and the author is woken.
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(settled).toEqual([]);
    // The record carries the renames the wake reads, and the conversation says what moved.
    const rows = await renamedRows(b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toEqual({ renamed });
    // The marker the wake reads is carried with it, so the wake names the move even if the sweep runs later on.
    const [marker] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "migration_renamed_for_wake")));
    expect(marker?.detail).toEqual({ renamed });
    const notes = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(notes.map((n) => n.text).join("\n")).toContain("0220_cost to 0222_cost");
  });

  it("BOS-4470: the renumber (one GitHub push slot) is asked for only when a number has to move: never for a clean branch or a real clash", async () => {
    const { a, b } = await held();
    await merge(a);
    const blocked = () => ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    let adopts = 0;
    const adoptMigrations = async () => (adopts++, null);
    await blocked();
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations, cleanWithMain: async () => ({ clean: false, why: "clash" }) }))).toBe(false);
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations }))).toBe(true);
    expect(adopts).toBe(0);
    await blocked();
    // Asked once; nothing moved, so the merge is tried again before the ticket goes back.
    let tries = 0;
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations, cleanWithMain: async () => (tries++, numberClash()) }))).toBe(true);
    expect([adopts, tries]).toEqual([1, 2]);
  });

  it("nothing to renumber: today's behaviour, the unchanged clean branch goes back to review", async () => {
    const { a, b } = await held();
    await merge(a);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations: async () => null }))).toBe(true);
    expect((await row(b.id)).systemState).toBe("review");
    expect(await renamedRows(b.id)).toEqual([]);
  });

  it("the wake note for a renumbered branch names the old and new number; without a renumber it still says merge main", async () => {
    const { unblockedNote } = await import("../src/services/decisions.js");
    const { a, b } = await held();
    // No renumber on record: today's wording.
    const plain = await unblockedNote(ctx.db, b.id);
    expect(plain).toContain("Merge main only if it clashes");
    expect(plain).toContain("keep the head as it is");
    // A renumber written by the release makes the note name the move instead.
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: "migration_renamed", summary: "x", detail: { renamed: [{ from: "0220_cost", to: "0222_cost" }] } });
    const note = await unblockedNote(ctx.db, b.id);
    expect(note).toContain("0220 to 0222");
    expect(note).not.toContain("Merge main only if it clashes");
  });

  it("the wake reads the marker the release left, even once the renumber row is old; it consumes the marker once", async () => {
    const { unblockedNote } = await import("../src/services/decisions.js");
    const { a, b } = await held();
    await merge(a);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const renamed = [{ from: "0220_cost", to: "0222_cost" }];
    expect(await returnHeldToReview(ctx.db, b.id, deps({ cleanWithMain: numberClash, adoptMigrations: async () => renamed }))).toBe(false);
    // A slow sweep runs an hour later: the 15-minute row is out of its window, but the marker still names the move.
    await ctx.db.update(activity).set({ at: new Date(Date.now() - 60 * 60_000) }).where(eq(activity.ticketId, b.id));
    const note = await unblockedNote(ctx.db, b.id);
    expect(note).toContain("0220 to 0222");
    // Consumed: a later ordinary release does not name a renumber that is already done.
    const [left] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "migration_renamed_for_wake")));
    expect(left).toBeUndefined();
  });
});
