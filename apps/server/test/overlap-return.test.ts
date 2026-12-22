// BOS-3143: when a same-file hold lifts, an unchanged branch that merges cleanly goes back to review by itself (no author run);
// anything else keeps the single "unblocked" wake. Real app, real scheduler; the runner's two answers (head, clean merge) are fakes.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, reviewRequests, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND } from "../src/services/overlap-hold.js";
import { OVERLAP_RETURN_DECLINED_KIND, OVERLAP_RETURN_KIND, returnHeldToReview } from "../src/services/overlap-return.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  return { ...built, db, close, co, dev, project };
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
const renamedRows = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "migration_renamed")));

/** B is held behind merged-soon A the way overlapHold leaves it: Blocked, a waits-on link until merged, an overlap_hold row. */
async function held() {
  settled.length = 0;
  const a = await mk("Deployer self-update", { assigneeAgentId: null });
  const b = await mk("Image clean-up", { systemState: "blocked" });
  await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a.id], files: ["x"] } });
  const { addTicketDependency } = await import("../src/services/ticket-links.js");
  await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: b.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" }, now: () => new Date() });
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
  const declined = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, OVERLAP_RETURN_DECLINED_KIND)));

  it("declines and records why when the same head has an unanswered request for changes", async () => {
    const { b } = await releasedWithRequest(HEAD);
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(false);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(settled).toEqual([]);
    expect(await lineEvents(b.id)).toEqual([]);
    const rows = await declined(b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toContain("changes");
    expect(rows[0]!.summary).toContain(HEAD.slice(0, 8));
    expect(rows[0]!.detail).toMatchObject({ reason: "changes_requested", head: HEAD });
  });

  it("still returns a ticket whose request for changes was answered (overruled)", async () => {
    const { b } = await releasedWithRequest(HEAD);
    await ctx.db.update(reviewRequests).set({ status: "overruled" }).where(eq(reviewRequests.ticketId, b.id));
    expect(await returnHeldToReview(ctx.db, b.id, deps())).toBe(true);
    expect((await row(b.id)).systemState).toBe("review");
    expect(settled).toEqual([b.id]);
    expect(await declined(b.id)).toEqual([]);
  });

  it("still returns a ticket on a new head after the requested changes", async () => {
    const { b } = await releasedWithRequest(HEAD);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: b.id, kind: "pre_review", scope: "quick", commit: NEW_HEAD, tree: "tree-2", state: "passed" });
    expect(await returnHeldToReview(ctx.db, b.id, deps({ head: async () => NEW_HEAD }))).toBe(true);
    expect((await row(b.id)).systemState).toBe("review");
    expect(settled).toEqual([b.id]);
    expect(await declined(b.id)).toEqual([]);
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
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations: async () => renamed }))).toBe(false);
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
    expect(plain).toContain("Merge main if it clashes");
    // A renumber written by the release makes the note name the move instead.
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: "migration_renamed", summary: "x", detail: { renamed: [{ from: "0220_cost", to: "0222_cost" }] } });
    const note = await unblockedNote(ctx.db, b.id);
    expect(note).toContain("0220 to 0222");
    expect(note).not.toContain("Merge main if it clashes");
  });

  it("the wake reads the marker the release left, even once the renumber row is old; it consumes the marker once", async () => {
    const { unblockedNote } = await import("../src/services/decisions.js");
    const { a, b } = await held();
    await merge(a);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const renamed = [{ from: "0220_cost", to: "0222_cost" }];
    expect(await returnHeldToReview(ctx.db, b.id, deps({ adoptMigrations: async () => renamed }))).toBe(false);
    // A slow sweep runs an hour later: the 15-minute row is out of its window, but the marker still names the move.
    await ctx.db.update(activity).set({ at: new Date(Date.now() - 60 * 60_000) }).where(eq(activity.ticketId, b.id));
    const note = await unblockedNote(ctx.db, b.id);
    expect(note).toContain("0220 to 0222");
    // Consumed: a later ordinary release does not name a renumber that is already done.
    const [left] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "migration_renamed_for_wake")));
    expect(left).toBeUndefined();
  });
});
