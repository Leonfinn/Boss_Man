// BOS-3752: a ticket held before review (overlap-hold.ts) is woken only for what changes its work: the hold lifting (one
// "unblocked" wake, or the return to review with none), a review send-back, an owner message and a nudge. On 4-5 Dec its
// author was woken once per blocker that merged ("checking an old card": "The owner acted (a ticket it is about merged)"),
// and every run could only say "still held". Real app and scheduler; the hold is made the way onTicketReview makes it, and
// the clock is the app's own, moved one hour at a time with the stall, watchdog and re-check sweeps run at each step.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";

let ctx: Awaited<ReturnType<typeof setup>>;
let offset = 0;
const T0 = Date.parse("2026-12-05T10:00:00Z");
const clock = () => new Date(T0 + offset);
const HOUR = 3_600_000;

async function setup() {
  const { db, close } = await openPglite();
  offset = 0;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: clock });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  return { ...built, db, close, co, dev, other, project, req };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const FILES = ["apps/web/src/styles.css", "apps/web/src/pages/Board.tsx"];
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", ...over }).returning())[0]!;
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const authorWakes = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.agentId, ctx.dev.id)));
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
const merge = async (id: string, commit: string) => {
  await ctx.db.update(tickets).set({ mergeCommit: commit, mergedAt: clock() }).where(eq(tickets.id, id));
  await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "merged", commit });
  await ctx.scheduler.onTicketMerged(id);
};

/** B (Dev's) held behind approved A1 and A2, which change the same files; the wakes the move itself booked are cleared. */
async function held() {
  const a1 = await mk("Skip link", { diffFiles: FILES, assigneeAgentId: ctx.other.id });
  const a2 = await mk("Kanban tab fix", { diffFiles: FILES, assigneeAgentId: ctx.other.id });
  await approve(a1.id);
  await approve(a2.id);
  const b = await mk("Chat header name", { diffFiles: FILES });
  await ctx.scheduler.onTicketReview(b.id, null);
  expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
  expect((await row(b.id)).reviewHeldAt).not.toBeNull();
  await ctx.db.delete(wakes).where(eq(wakes.ticketId, b.id));
  return { a1, a2, b };
}

describe("a ticket held before review is not woken while it is held (BOS-3752)", () => {
  it("24 simulated hours of the stall, watchdog and re-check sweeps book no wake for the held author", async () => {
    const { b } = await held();
    for (let h = 1; h <= 24; h++) {
      offset = h * HOUR;
      await ctx.sweeps.run();
      await ctx.watchdog.run();
    }
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(await authorWakes(b.id)).toEqual([]);
  });

  it("each blocker's merge books no wake; the last one books exactly one 'unblocked', and no re-check on top of it", async () => {
    const { a1, a2, b } = await held();
    await merge(a1.id, "aaa1111");
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(await authorWakes(b.id)).toEqual([]);
    // Nor in the hours after it: the sweeps still book nothing for a ticket that waits on A2.
    for (let h = 1; h <= 6; h++) {
      offset = h * HOUR;
      await ctx.sweeps.run();
      await ctx.watchdog.run();
    }
    expect(await authorWakes(b.id)).toEqual([]);

    await merge(a2.id, "bbb2222");
    expect((await authorWakes(b.id)).map((w) => w.reason)).toEqual(["unblocked"]);
  });

  it("an owner message, a nudge and a review send-back still wake the held author", async () => {
    const { b } = await held();
    // Owner message on the ticket (the chat route): one "message" wake.
    expect((await ctx.req("POST", `/api/tickets/${b.id}/messages`, { text: "Please also check the Board" })).statusCode).toBe(201);
    expect((await authorWakes(b.id)).map((w) => w.reason)).toEqual(["message"]);
    // A nudge from a colleague.
    await ctx.scheduler.notify(ctx.dev.id, { ticketId: b.id, reason: "nudge", note: "Nudged by Other: how is this going?" });
    expect((await authorWakes(b.id)).map((w) => w.reason).sort()).toEqual(["message", "nudge"]);
    // A reviewer's send-back: the review service tells the author (reason "review").
    await ctx.review.sendBack(b.id, "Changes requested: the name is still cut at 360 px.", "Rex");
    expect((await authorWakes(b.id)).map((w) => w.reason)).toContain("review");
  });
});
