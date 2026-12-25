// DR-085 (BOS-3248): the hand-over kinds of the stuck-work ledger. Each test drives an injected clock past a stored start and
// checks the fault fires at the deadline with the named fixer, and not when the kind's own `met` is true. No kind has an
// exemption for a busy reviewer or an agent with a check booked of its own (criterion 1).
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, reviewRequests, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { APPROVE_MERGE } from "../src/services/decisions.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date("2026-12-01T14:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const rev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Reviewer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  await db.delete(wakes);
  const before = new Date(clock.getTime() - 24 * 3_600_000);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  /** A ticket whose last state change is a day before the injected clock (the column defaults to the real now). */
  const ticket = async (title: string, state: typeof tickets.$inferInsert.systemState, extra: Partial<typeof tickets.$inferInsert> = {}) => {
    const [t] = await db.insert(tickets).values({ companyId, projectId: project.id, title, systemState: state, assigneeAgentId: dev.id, stateChangedAt: before, ...extra }).returning();
    return t!;
  };
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;
  return { db, close, built, companyId, dev, rev, ceo: ceo!, projectId: project.id, advance, ticket, faultCards, ladderOf };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("blocked-until-passed (criterion 1)", () => {
  it("a Backlog ticket's re-check date passes and 30 minutes later nothing happened: one fault to its assignee, even with a booked check of its own", async () => {
    const t = await ctx.ticket("Gated work", "backlog", { blockedUntil: clock, monitorAt: new Date(clock.getTime() + 3_600_000), monitorNote: "re-check the gate" });
    await ctx.built.ledger.pass();
    ctx.advance(29);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.dev.id, status: "open" });
    expect(cards[0]!.question).toContain('"Gated work"');
    expect(cards[0]!.question).toContain("2026-12-01 14:00 UTC");
    const fw = await ctx.db.select().from(wakes).where(eq(wakes.reason, "fault"));
    expect(fw).toHaveLength(1);
    expect(fw[0]!).toMatchObject({ agentId: ctx.dev.id, ticketId: t.id });
    // Later passes raise nothing new.
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("a run on the ticket, a new date or a move meets it: no card", async () => {
    const a = await ctx.ticket("Ran", "blocked", { blockedUntil: clock });
    const b = await ctx.ticket("New date", "backlog", { blockedUntil: clock });
    const c = await ctx.ticket("Moved", "backlog", { blockedUntil: clock });
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: a.id, startedAt: clock, endedAt: clock, outcome: "done" });
    await ctx.db.update(tickets).set({ blockedUntil: new Date(clock.getTime() + 86_400_000) }).where(eq(tickets.id, b.id));
    await ctx.db.update(tickets).set({ systemState: "ready", stateChangedAt: clock }).where(eq(tickets.id, c.id));
    ctx.advance(25);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a ticket in Watching is met (a wait by design), and a paused assignee leaves nothing to chase", async () => {
    const w = await ctx.ticket("Watched", "backlog", { blockedUntil: clock });
    const p = await ctx.ticket("Paused owner", "backlog", { blockedUntil: clock });
    await ctx.built.ledger.pass();
    await ctx.db.update(tickets).set({ systemState: "watching" }).where(eq(tickets.id, w.id));
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    expect(p.id).toBeTruthy();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });
});

describe("review-no-verdict (criterion 1)", () => {
  async function asked() {
    const t = await ctx.ticket("Under review", "review");
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, status: "pending", createdAt: clock });
    await ctx.built.ledger.pass();
    return t;
  }

  it("2 hours with no verdict: one fault to the reviewer, even when the reviewer is busy on another ticket", async () => {
    const t = await asked();
    // Busy: the reviewer has a live run on another ticket. That is no excuse (B7).
    const other = await ctx.ticket("Other work", "in_progress", { assigneeAgentId: ctx.rev.id });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.rev.id, ticketId: other.id, startedAt: clock });
    ctx.advance(119);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.rev.id });
    expect(cards[0]!.question).toContain('"Under review"');
    expect(cards[0]!.question).toContain("Reviewer");
    const [w] = await ctx.db.select().from(wakes).where(eq(wakes.reason, "fault"));
    expect(w!).toMatchObject({ agentId: ctx.rev.id, ticketId: t.id });
  });

  it("the reviewer not acting for 30 more minutes moves it to the CEO", async () => {
    await asked();
    ctx.advance(120);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    ctx.advance(31);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("ceo");
  });

  it("a verdict, a ticket moved out of review, or a ticket still being checked meets it", async () => {
    const t = await asked();
    const checking = await ctx.ticket("Checking", "review", { checkHoldAt: clock });
    await ctx.db.insert(reviewRequests).values({ ticketId: checking.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, status: "pending", createdAt: clock });
    ctx.advance(60);
    await ctx.db.update(reviewRequests).set({ status: "approved", decidedAt: clock }).where(eq(reviewRequests.ticketId, t.id));
    ctx.advance(61);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("where the CEO ordered the reviews, a later slot is asked when the earlier one is decided, not before", async () => {
    const t = await ctx.ticket("Ordered", "review", { reviewOrder: ["code", "security"] });
    const [first] = await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, seq: 0, status: "pending", createdAt: clock }).returning();
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "security", reviewerAgentId: ctx.rev.id, round: 1, seq: 1, status: "pending", createdAt: clock });
    ctx.advance(110);
    await ctx.db.update(reviewRequests).set({ status: "approved", decidedAt: clock }).where(eq(reviewRequests.id, first!.id));
    await ctx.built.ledger.pass();
    // 130 minutes from the creation of the second slot, but only 20 from its ask.
    ctx.advance(20);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(100);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });
});

describe("signed-off-not-in-review (criterion 1)", () => {
  async function signOff(t: { id: string }) {
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "approval", question: "Approve it?", recommendedOption: APPROVE_MERGE, status: "answered", answer: APPROVE_MERGE, answeredAt: clock, context: { type: "risk_review", ticketId: t.id, signedOff: { head: "abc", risk: "medium", at: clock.toISOString() } } });
  }

  it("the owner signs off a ticket that is not in review: after 10 minutes one fault to its assignee that may reach the owner", async () => {
    const t = await ctx.ticket("Signed but moved", "in_progress");
    await signOff(t);
    await ctx.built.ledger.pass();
    ctx.advance(9);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.dev.id });
    expect((cards[0]!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault_owner");
    expect(cards[0]!.question).toContain("signed off");
  });

  it("a ticket in review (or merged) meets it", async () => {
    const t = await ctx.ticket("Waiting to land", "review");
    const m = await ctx.ticket("Landed", "blocked", { mergeCommit: "abc1234", mergedAt: new Date(clock.getTime() + 60_000) });
    await signOff(t);
    await signOff(m);
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });
});

describe("backwards-move (criterion 1)", () => {
  async function movedBack(opts: { passed?: boolean; summary?: string } = {}) {
    const t = await ctx.ticket("Finished work", "in_progress");
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, status: opts.passed === false ? "pending" : "approved", createdAt: new Date(clock.getTime() - 3_600_000), decidedAt: new Date(clock.getTime() - 1_800_000) });
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, kind: "state", summary: opts.summary ?? "review -> in_progress", at: clock });
    return t;
  }

  it("finished work moved out of review with no waits-on: one fault to the CEO", async () => {
    await movedBack();
    await ctx.built.ledger.pass();
    ctx.advance(4);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.question).toContain("review -> in_progress");
  });

  it("the same ticket moved out of review by an agent or a person with no waits-on link still raises the fault", async () => {
    const byAgent = await ctx.ticket("Agent sent it back", "review");
    const byPerson = await ctx.ticket("Person sent it back", "review");
    for (const t of [byAgent, byPerson]) {
      await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, status: "approved", createdAt: new Date(clock.getTime() - 3_600_000), decidedAt: new Date(clock.getTime() - 1_800_000) });
    }
    await ctx.built.work.updateTicket(byAgent.id, { state: "in_progress", byAgentId: ctx.dev.id });
    await ctx.built.work.updateTicket(byPerson.id, { state: "in_progress" });
    await ctx.built.ledger.pass();
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(2);
    const questions = cards.map((c) => c.question).join("\n");
    expect(questions).toContain('"Agent sent it back"');
    expect(questions).toContain('"Person sent it back"');
  });

  it("Boss Man's own send-back is skipped by its recorded mark, not by the summary wording", async () => {
    const t = await ctx.ticket("Sent back by the gate", "review");
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ctx.rev.id, round: 1, status: "approved", createdAt: new Date(clock.getTime() - 3_600_000), decidedAt: new Date(clock.getTime() - 1_800_000) });
    await ctx.built.work.updateTicket(t.id, { state: "in_progress", overLimit: true, internal: true, moveReason: "Boss Man sent this back: merge conflicts", moveDetail: { source: "boss-man-send-back", reason: "merge conflicts" } });
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a waits-on link, a return to review, Boss Man's own move or an unfinished round raises nothing", async () => {
    const a = await movedBack();
    const blocker = await ctx.ticket("Blocker", "in_progress");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: a.id, blockerTicketId: blocker.id, until: "merged" });
    const b = await movedBack();
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, b.id));
    await movedBack({ summary: "review -> in_progress: Boss Man: sent back, the check failed" });
    await movedBack({ passed: false });
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });
});
