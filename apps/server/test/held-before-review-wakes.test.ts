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
import { companies, eventWaits, ticketDependencies, tickets, wakes, watchdogFlags } from "../src/db/schema.js";
import { setStartHoldCounts } from "../src/services/agent-wip.js";
import { EVENT_ARRIVED_REASON } from "../src/services/event-waits.js";
import { lineEvent } from "../src/services/merge-line.js";
import { MISSED_REASON } from "../src/services/scheduler.js";
import { ownerActed } from "../src/services/stale-requests.js";
import { WATCHDOG_REWAKE_REASON } from "../src/services/watchdog.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

/** The retired re-read wake's reason (BOS-3682 books none; a copy queued from before must still be dropped while held). */
const STALE_REASON = "checking an old card";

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
  // BOS-4470: only a real clash holds; here every shared file really clashes (the stand-in runner's trial merge).
  const trial = await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, co, dev, other, project, req, trial };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  setStartHoldCounts(null);
  await ctx.app.close();
  await ctx.close();
});

const FILES = ["apps/web/src/styles.css", "apps/web/src/pages/Board.tsx"];
// Dated by the test's clock: the column defaults are the real date, which is after it, so no time limit was ever reached (BOS-4884).
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", createdAt: clock(), stateChangedAt: clock(), lastActivityAt: clock(), ...over }).returning())[0]!;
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
  // BOS-4884: one pass just past each limit a sweep or the watchdog acts on, not one for each of 24 hours. A pass costs about
  // 0.25 CPU-s and the hours between limits wrote nothing, so 24 of them only ran out of time on a busy runner.
  const PAST_EACH_LIMIT = [
    1, // missed work and idle slots (30 min), the watchdog's idle agent and unassigned limits
    3, // stale review (2 h)
    5, // a missed-work repeat and the re-merge place (4 h)
    9, // stale blocked (8 h)
    22, // the watchdog's daily summary (08:00)
    25, // stale blocker, and the once-a-day repeats (24 h)
  ];
  it("over a simulated day of the stall, watchdog and re-check sweeps, no wake is booked for the held author and no alert raised", async () => {
    const { b } = await held();
    for (const h of PAST_EACH_LIMIT) {
      offset = h * HOUR;
      expect((await ctx.sweeps.run()).failedSteps, `sweep steps at hour ${h}`).toEqual([]);
      await ctx.watchdog.run();
      expect(await authorWakes(b.id), `wakes after hour ${h}`).toEqual([]);
      // Nor is it called stalled: the watchdog is where the review limit is reached, and it knows the ticket is held.
      expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, b.id))).map((f) => f.rule), `alerts after hour ${h}`).toEqual([]);
    }
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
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

describe("wake paths that previously bypassed holds (BOS-4177)", () => {
  const staleWakes = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, STALE_REASON)));
  // BOS-3682: an upstream action marks a plain waiter's note ("after this was written, …") and wakes nobody.
  const markedNotWoken = async (id: string) => {
    expect(await staleWakes(id)).toEqual([]);
    expect((await row(id)).stateNoteStaleAt).toBeInstanceOf(Date);
  };

  it("transitive merge/done behind an urgent yieldTo or manual blocker does not wake the held-before-review ticket", async () => {
    // Shape seen 9-10 Dec (BOS-4010 -> BOS-3889 -> BOS-4026/3475; BOS-4073 -> BOS-3603 -> BOS-3708):
    // A is approved and B is held before review behind A; then urgent U makes A yield (yieldTo: true). BOS-4383 releases a
    // hold whose blocker is itself blocked (A now waits on U) on the next sweep; this test only checks the wake path.
    const a = await mk("Approved A", { diffFiles: FILES, assigneeAgentId: ctx.other.id, stateNote: "Approved and waiting to merge." });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: FILES });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const u = await mk("Urgent U", { diffFiles: FILES, urgent: true, assigneeAgentId: ctx.other.id });
    await ctx.scheduler.onTicketReview(u.id, null);
    await ctx.db.delete(wakes);

    // U merges, then closes: neither A (yielded to U) nor B (held behind A) gets a stale-note wake.
    await merge(u.id, "uuu1111");
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, u.id));
    await ctx.scheduler.onTicketDone(u.id);
    expect(await staleWakes(a.id)).toEqual([]);
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();

    // Also when A has a manual waits-on link to X and B is held behind A: X merging still marks plain waiter A's note,
    // but must not propagate across the overlap hold to B.
    const x = await mk("Manual upstream X", { systemState: "review", assigneeAgentId: ctx.other.id });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: a.id, blockerTicketId: x.id, until: "merged" });
    await merge(x.id, "xxx1111");
    await markedNotWoken(a.id);
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();
  });

  it("owner chat, card answer and deploy on a blocker do not mark stale or wake a ticket held before review behind it", async () => {
    const { a1, b } = await held();
    // Plain manual waiter on a1 still gets flagged when the owner writes on a1.
    const plain = await mk("Plain waiter", { systemState: "blocked", stateNote: "Waits on a1's design." });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: plain.id, blockerTicketId: a1.id, until: "merged" });

    // Owner writes on a1 (ticket-chat.ts -> ownerActed without skipOverlapHeld).
    expect((await ctx.req("POST", `/api/tickets/${a1.id}/messages`, { text: "Please double-check the label" })).statusCode).toBe(201);
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();
    await markedNotWoken(plain.id);

    // Owner answers a decision card on a1 (decisions.ts -> ownerActed, like BOS-3609's Claude Max card).
    const card = await ctx.decisions.raise({ companyId: ctx.co.company.id, agentId: ctx.other.id, question: "Is a1 live on the page?", options: ["Yes", "No"], recommended: "Yes", blocksTicketId: a1.id, triedFirst: "Checked the page" });
    await ctx.decisions.answer(card.id, "Yes");
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();

    // Deploy event on a1 (deploys.ts -> ownerActed without skipOverlapHeld).
    await ownerActed(ctx.db, { companyId: ctx.co.company.id, ticketIds: [a1.id], reason: "the deploy of v1 went live", now: clock() });
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();
  });

  it("closing an already-merged blocker does not mark a dependent that only waited until merged, but still marks until-done", async () => {
    const p = await mk("Prereq P", { systemState: "review", assigneeAgentId: ctx.other.id });
    const waitMerged = await mk("Waited until merged", { systemState: "review", stateNote: "Approved and merging." });
    const waitDone = await mk("Waited until done", { systemState: "blocked", stateNote: "Needs P to finish its watch." });
    await ctx.db.insert(ticketDependencies).values([
      { blockedTicketId: waitMerged.id, blockerTicketId: p.id, until: "merged" },
      { blockedTicketId: waitDone.id, blockerTicketId: p.id, until: "done" },
    ]);

    // P merges first; both clear their stale marks as their authors update notes.
    await merge(p.id, "ppp1111");
    await ctx.db.update(tickets).set({ stateNoteStaleAt: null, stateNoteStaleReason: null }).where(eq(tickets.id, waitMerged.id));
    await ctx.db.update(tickets).set({ stateNoteStaleAt: null, stateNoteStaleReason: null }).where(eq(tickets.id, waitDone.id));
    await ctx.db.delete(wakes);

    // Later P closes after its watch (onTicketDone): waitMerged was already satisfied at merge; waitDone still cares.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, p.id));
    await ctx.scheduler.onTicketDone(p.id);
    expect(await staleWakes(waitMerged.id)).toEqual([]);
    expect((await row(waitMerged.id)).stateNoteStaleAt).toBeNull();
    await markedNotWoken(waitDone.id);
  });

  it("missedWork skips a Ready ticket held by a queued-checks start hold, and wakes it once the queue drains (BOS-3907 shape)", async () => {
    await ctx.db.update(companies).set({ holdStartsQuickChecksQueued: 2 }).where(eq(companies.id, ctx.co.company.id));
    let checksQueued = 5;
    setStartHoldCounts(async () => ({ merges: 0, quickChecks: checksQueued }));

    const ready = await mk("Held in Ready by check queue", { systemState: "ready", lastActivityAt: new Date(T0 - 2 * HOUR) });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0 } });
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, ready.id), eq(wakes.reason, MISSED_REASON)))).toEqual([]);

    // Once the check queue drops under the limit, missedWork wakes it again.
    checksQueued = 0;
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1 } });
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, ready.id), eq(wakes.reason, MISSED_REASON)))).toHaveLength(1);
  });

  it("overlapHold closes pre-hold event waits and scheduled checks so holding before review fires neither 'event arrived' nor 'check due'", async () => {
    const a = await mk("Approved A", { diffFiles: FILES, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Has pre-hold wait", { diffFiles: FILES, monitorAt: new Date(T0 - 60_000), monitorNote: "Check review progress", monitorOutside: "the search engine sitemap" });
    await ctx.db.insert(eventWaits).values({
      companyId: ctx.co.company.id,
      ticketId: b.id,
      agentId: ctx.dev.id,
      event: "state_change",
      spec: {},
      note: "Wait for review to move",
      since: new Date(T0 - 5 * 60_000),
      deadlineAt: new Date(T0 + HOUR),
    });

    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    await ctx.db.delete(wakes).where(eq(wakes.ticketId, b.id));

    // Slow pass runs eventWaitsPass and monitorDue: neither fires while held.
    await ctx.scheduler.slow();
    expect(await authorWakes(b.id)).toEqual([]);
    const [wait] = await ctx.db.select().from(eventWaits).where(eq(eventWaits.ticketId, b.id));
    expect(wait!.closedAt).toBeInstanceOf(Date);
    expect((await row(b.id)).monitorAt).toBeNull();
    // BOS-4173: the cleared check's outside line goes with it, so a later check can't carry it.
    expect((await row(b.id)).monitorOutside).toBeNull();
  });

  it("scheduler drops stale system wakes queued for a ticket now held before review (an old card re-check too, BOS-3682), while keeping a nudge", async () => {
    const { b } = await held();
    const dropReasons = [WATCHDOG_REWAKE_REASON, MISSED_REASON, "unblocked", EVENT_ARRIVED_REASON, "check due", STALE_REASON];
    const ids: string[] = [];
    for (const reason of dropReasons) {
      const [w] = await ctx.db
        .insert(wakes)
        .values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: b.id, reason, note: "Stale system wake", createdAt: clock() })
        .returning();
      ids.push(w!.id);
    }

    await ctx.scheduler.tick();

    const droppedRows = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, b.id));
    const droppedById = new Map(droppedRows.map((r) => [r.id, r]));
    for (const id of ids) {
      expect(droppedById.get(id)!.status, `wake ${droppedById.get(id)!.reason}`).toBe("dropped");
      expect(droppedById.get(id)!.statusReason).toContain("held before review");
    }

    // A colleague nudge must NOT be dropped. (BOS-3682: no card re-check wake is booked any more, so none is kept.)
    const [nudge] = await ctx.db
      .insert(wakes)
      .values({ companyId: ctx.co.company.id, agentId: ctx.dev.id, ticketId: b.id, reason: "nudge", note: "Nudged by Other", createdAt: new Date(T0 + 2000) })
      .returning();

    await ctx.scheduler.tick();

    const keptRows = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, b.id));
    const keptById = new Map(keptRows.map((r) => [r.id, r]));
    expect(keptById.get(nudge!.id)!.status).not.toBe("dropped");
  });
});
