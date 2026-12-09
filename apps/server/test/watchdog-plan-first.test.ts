import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { decisions, runs, ticketDependencies, tickets, wakes, watchdogFlags } from "../src/db/schema.js";
import { WATCHDOG_REASON } from "../src/services/watchdog.js";

// BOS-4005: BOS-3485 (plan-first, no plan submitted yet) sat In progress for 4 days with no run and was never
// flagged because watchdog.ts treated `planFirst && !planApprovedAt` as `awaitingPlan: true` even when no
// plan card was open. A plan-first ticket only waits on an approver while an open plan card exists.

let ctx: Awaited<ReturnType<typeof setup>>;
let clock = new Date();
let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof boot> | undefined;

async function boot() {
  const built = await buildApp({
    db: shared.db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    now: () => clock,
  });
  return { built };
}

beforeAll(async () => {
  shared = await sharedDatabase();
});

afterAll(async () => {
  await (await app)?.built.app.close();
  await shared.close();
});

async function setup() {
  clock = new Date();
  await shared.reset();
  const { db } = shared;
  const { built } = await (app ??= boot());
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "Plan Watchdog Co" })).json() as { company: { id: string } };
  const companyId = co.company.id;
  const sm = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Scrum Master" })).json() as { id: string };
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ago = (minutes: number) => new Date(clock.getTime() - minutes * 60_000);
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db
      .insert(tickets)
      .values({
        companyId,
        projectId: project.id,
        title: "Fetch model prices automatically",
        systemState: "in_progress",
        assigneeAgentId: dev.id,
        stateChangedAt: ago(4 * 24 * 60),
        ...patch,
      })
      .returning())[0]!;
  const switchOn = async (extra: Record<string, unknown> = {}) => {
    const r = await req("PATCH", `/api/companies/${companyId}/watchdog`, { scrumMasterAgentId: sm.id, enabled: true, fixedSteps: false, ...extra });
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  const smWakes = () => db.select().from(wakes).where(and(eq(wakes.agentId, sm.id), eq(wakes.reason, WATCHDOG_REASON)));
  const flagsOf = (ticketId: string) => db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, ticketId), eq(watchdogFlags.status, "open")));
  return { ...built, db, req, companyId, sm, dev, project, advance, ago, ticket, switchOn, smWakes, flagsOf, now: () => clock };
}

beforeEach(async () => {
  ctx = await setup();
});

describe("BOS-4005: plan-first tickets in progress without an open plan card", () => {
  it("flags an In progress plan-first ticket with no run for over a day to the Scrum Master even when its assignee holds another In progress ticket", async () => {
    await ctx.switchOn();
    // Assignee already holds another In progress ticket (kept quiet by a booked check).
    await ctx.ticket({ title: "Other in-progress work", stateChangedAt: ctx.ago(30), monitorAt: ctx.ago(-60) });
    // Exact BOS-3485 state: planFirst true, no plan written yet, no live run, idle for 4 days.
    const t = await ctx.ticket({ planFirst: true, plan: null, planApprovedAt: null, stateChangedAt: ctx.ago(4 * 24 * 60) });

    await ctx.watchdog.run();

    const flags = await ctx.flagsOf(t.id);
    expect(flags.map((f) => f.rule)).toEqual(["idle_agent"]);
    const ws = await ctx.smWakes();
    expect(ws).toHaveLength(1);
    expect(ws[0]!.note).toContain('"Fetch model prices automatically"');
  });

  it("flags stale_in_progress on an unplanned plan-first ticket whose pickup run straddled the move, even with another In progress ticket", async () => {
    await ctx.switchOn();
    await ctx.ticket({ title: "Other in-progress work", stateChangedAt: ctx.ago(30), monitorAt: ctx.ago(-60) });
    const at = ctx.ago(26 * 60);
    const t = await ctx.ticket({ planFirst: true, plan: null, planApprovedAt: null, stateChangedAt: at });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: at, endedAt: at, outcome: "end_turn" });

    await ctx.watchdog.run();

    const flags = await ctx.flagsOf(t.id);
    expect(flags.map((f) => f.rule)).toEqual(["stale_in_progress"]);
    const ws = await ctx.smWakes();
    expect(ws).toHaveLength(1);
    expect(ws[0]!.note).toContain("no movement in progress");
  });

  it("with fixedSteps on (live default), flags run_ended_unmoved straight to the Scrum Master when the assignee ran without submitting a plan", async () => {
    await ctx.switchOn({ fixedSteps: true });
    await ctx.ticket({ title: "Other in-progress work", stateChangedAt: ctx.ago(30), monitorAt: ctx.ago(-60) });
    // Mirrors Zebedee's 3 Dec run: ticket moved In progress, agent ran, replied without ExitPlanMode, and left it unmoved for > 1 day.
    const t = await ctx.ticket({ planFirst: true, plan: null, planApprovedAt: null, stateChangedAt: ctx.ago(4 * 24 * 60) });
    await ctx.db.insert(runs).values({
      companyId: ctx.companyId,
      agentId: ctx.dev.id,
      ticketId: t.id,
      startedAt: ctx.ago(4 * 24 * 60 - 5),
      endedAt: ctx.ago(4 * 24 * 60 - 15),
      outcome: "end_turn",
    });

    await ctx.watchdog.run();

    const flags = await ctx.flagsOf(t.id);
    expect(flags.map((f) => f.rule)).toEqual(["run_ended_unmoved"]);
    const ws = await ctx.smWakes();
    expect(ws).toHaveLength(1);
    expect(ws[0]!.note).toContain("ended without moving it");
  });

  it("flags a plan-first ticket whose plan was sent back with Keep planning (plan text kept, no open plan card)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ planFirst: true, plan: "First draft plan", planApprovedAt: null, stateChangedAt: ctx.ago(30 * 60) });
    await ctx.db.insert(decisions).values({
      companyId: ctx.companyId,
      kind: "approval",
      status: "answered",
      answer: "Keep planning",
      answeredAt: ctx.ago(26 * 60),
      question: "Approve plan?",
      options: ["Approve plan", "Keep planning"],
      recommendedOption: "Approve plan",
      tier: "ceo",
      context: { type: "permission", plan: true, ticketId: t.id, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() },
    });

    await ctx.watchdog.run();

    expect((await ctx.flagsOf(t.id)).map((f) => f.rule)).toEqual(["idle_agent"]);
    expect(await ctx.smWakes()).toHaveLength(1);
  });

  it("keeps quiet when an open plan card (ExitPlanMode or submit_plan) is actually waiting on the approver", async () => {
    await ctx.switchOn();
    const exitPlan = await ctx.ticket({ title: "Waiting on ExitPlanMode card", planFirst: true, plan: "Draft A", planApprovedAt: null, stateChangedAt: ctx.ago(48 * 60) });
    await ctx.db.insert(decisions).values({
      companyId: ctx.companyId,
      kind: "approval",
      status: "open",
      question: "Approve Draft A?",
      options: ["Approve plan", "Keep planning"],
      recommendedOption: "Approve plan",
      tier: "ceo",
      context: { type: "permission", plan: true, ticketId: exitPlan.id, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() },
    });
    const submitPlan = await ctx.ticket({ title: "Waiting on submit_plan card", planFirst: true, plan: "Draft B", planApprovedAt: null, stateChangedAt: ctx.ago(48 * 60) });
    await ctx.db.insert(decisions).values({
      companyId: ctx.companyId,
      kind: "question",
      status: "open",
      question: "Plan for Draft B: approve it?",
      options: ["Approve plan", "Keep planning"],
      recommendedOption: "Approve plan",
      tier: "ceo",
      context: { type: "question", plan: true, ticketId: submitPlan.id },
    });

    await ctx.watchdog.run();

    expect(await ctx.flagsOf(exitPlan.id)).toHaveLength(0);
    expect(await ctx.flagsOf(submitPlan.id)).toHaveLength(0);
    expect(await ctx.smWakes()).toHaveLength(0);
  });

  it("keeps snoozed, blocker-held, decision-held, and scheduled cases quiet as before", async () => {
    await ctx.switchOn();
    // 1. Held by an unfinished blocker ticket (kept quiet by a booked check of its own).
    const blocker = await ctx.ticket({ title: "Upstream blocker", stateChangedAt: ctx.ago(30), monitorAt: ctx.ago(-60) });
    const heldByTicket = await ctx.ticket({ title: "Held by blocker", planFirst: true, stateChangedAt: ctx.ago(48 * 60) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: heldByTicket.id, blockerTicketId: blocker.id });

    // 2. Held by an open decision younger than ownerDecisionHours (8h).
    const heldByDecision = await ctx.ticket({ title: "Held by decision", planFirst: true, stateChangedAt: ctx.ago(48 * 60) });
    const [d] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", status: "open", question: "Confirm scope?", options: ["Yes", "No"], recommendedOption: "Yes", createdAt: ctx.ago(60), context: { type: "question", ticketId: heldByDecision.id } })
      .returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: heldByDecision.id, blockerDecisionId: d!.id });

    // 3. Scheduled check in the future.
    const scheduled = await ctx.ticket({ title: "Scheduled check", planFirst: true, stateChangedAt: ctx.ago(48 * 60), monitorAt: ctx.ago(-120) });

    // 4. Snoozed flag: first sweep flags stale_in_progress (2h limit), Scrum Master snoozes it for 4h;
    // past the 2h dueAt (at 3h) it stays quiet because of the snooze, then wakes again once the 4h snooze ends.
    const snoozeAt = ctx.ago(48 * 60);
    const snoozable = await ctx.ticket({ title: "To snooze", planFirst: true, stateChangedAt: snoozeAt });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: snoozable.id, startedAt: snoozeAt, endedAt: snoozeAt, outcome: "end_turn" });

    await ctx.watchdog.run();

    expect(await ctx.flagsOf(heldByTicket.id)).toHaveLength(0);
    expect(await ctx.flagsOf(heldByDecision.id)).toHaveLength(0);
    expect(await ctx.flagsOf(scheduled.id)).toHaveLength(0);
    const [flag] = await ctx.flagsOf(snoozable.id);
    expect(flag?.rule).toBe("stale_in_progress");
    expect(await ctx.smWakes()).toHaveLength(1);

    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    await ctx.watchdog.snooze(ctx.companyId, ctx.sm.id, randomUUID(), { flagId: flag!.id, hours: 4, reason: "Assignee finishes current ticket first." });

    // 3 hours later (past the 2-hour rule limit, still inside the 4-hour snooze): stays quiet.
    ctx.advance(180);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);

    // 2 more hours later (5 hours total, past the 4-hour snooze): wakes the Scrum Master again.
    ctx.advance(120);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(2);
  });

  it("backtest matches live sweep: flags unplanned plan-first tickets and stays quiet while a plan card is open", async () => {
    await ctx.switchOn();
    const unplanned = await ctx.ticket({ title: "Unplanned", planFirst: true, plan: null, planApprovedAt: null, stateChangedAt: ctx.ago(6 * 60), createdAt: ctx.ago(6 * 60) });
    const withCard = await ctx.ticket({ title: "With open card", planFirst: true, plan: "Draft", planApprovedAt: null, stateChangedAt: ctx.ago(6 * 60), createdAt: ctx.ago(6 * 60) });
    await ctx.db.insert(decisions).values({
      companyId: ctx.companyId,
      kind: "approval",
      status: "open",
      question: "Approve Draft?",
      options: ["Approve plan", "Keep planning"],
      recommendedOption: "Approve plan",
      tier: "ceo",
      createdAt: ctx.ago(6 * 60),
      context: { type: "permission", plan: true, ticketId: withCard.id, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() },
    });

    const report = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/backtest?days=1`)).json() as { flags: Array<{ ticketId: string; rule: string }> };
    expect(report.flags.some((f) => f.ticketId === unplanned.id)).toBe(true);
    expect(report.flags.some((f) => f.ticketId === withCard.id)).toBe(false);
  });
});
