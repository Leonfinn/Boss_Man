// BOS-4008: sweeps (missedWork, urgentIdle, idleSlots, readySlots) and canStartNow treat a plan-first ticket
// with no open plan card (unplanned or sent back with "Keep planning") as waiting on its assignee, while
// keeping tickets with an open plan card skipped.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { decisions, runs, tickets, wakes } from "../src/db/schema.js";
import { canStartNow } from "../src/services/agent-wip.js";
import { IDLE_SLOT_REASON, MISSED_REASON, URGENT_IDLE_REASON } from "../src/services/scheduler.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  const cookie = await signedInOwner(db);
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const hire = async (name: string) => (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
  const worker = await hire("Engineer");

  const makeTicket = async (title: string, set: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "ready", planFirst: true, lastActivityAt: new Date(Date.now() - HOUR), ...set }).where(eq(tickets.id, t.id));
    return t.id;
  };

  /** Inserts a plan decision without a ticket_dependencies row so the plan-card filter itself is exercised. */
  const addPlanCard = async (ticketId: string, opts: { status?: "open" | "answered" | "withdrawn"; type?: "permission" | "question"; answer?: string } = {}) => {
    const type = opts.type ?? "permission";
    const status = opts.status ?? "open";
    await db.insert(decisions).values({
      companyId: company.id,
      kind: type === "permission" ? "approval" : "question",
      question: "Approve plan?",
      options: ["Approve plan", "Keep planning"],
      recommendedOption: "Approve plan",
      tier: "owner",
      status,
      ...(opts.answer ? { answer: opts.answer, answeredAt: new Date(Date.now() - 2 * HOUR) } : {}),
      context:
        type === "permission"
          ? { type: "permission", plan: true, ticketId, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() }
          : { type: "question", plan: true, ticketId },
    });
  };

  const ticketRow = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const wakesFor = (ticketId: string, reason: string) => db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.reason, reason)));
  return { ...built, db, close, company, project, worker, hire, makeTicket, addPlanCard, ticketRow, wakesFor };
}

describe("plan-first tickets without an open plan card wake their assignee (BOS-4008)", () => {
  it("missedWork wakes unplanned and Keep-planning tickets, while skipping open ExitPlanMode and submit_plan cards", async () => {
    const c = (ctx = await setup());
    const [a1, a2, a3, a4, a5] = await Promise.all([c.hire("A1"), c.hire("A2"), c.hire("A3"), c.hire("A4"), c.hire("A5")]);

    const unplannedReady = await c.makeTicket("Unplanned ready", { assigneeAgentId: a1.id, systemState: "ready", plan: null });
    const unplannedInProgress = await c.makeTicket("Unplanned in progress", { assigneeAgentId: a2.id, systemState: "in_progress", plan: null });
    const keepPlanning = await c.makeTicket("Sent back to keep planning", { assigneeAgentId: a3.id, systemState: "in_progress", plan: "Draft 1" });
    await c.addPlanCard(keepPlanning, { status: "answered", answer: "Keep planning" });

    const openExitPlan = await c.makeTicket("Open ExitPlanMode card", { assigneeAgentId: a4.id, systemState: "in_progress", plan: "Draft 2" });
    await c.addPlanCard(openExitPlan, { status: "open", type: "permission" });

    const openSubmitPlan = await c.makeTicket("Open submit_plan card", { assigneeAgentId: a5.id, systemState: "ready", plan: "Draft 3" });
    await c.addPlanCard(openSubmitPlan, { status: "open", type: "question" });

    expect(await c.sweeps.run()).toMatchObject({ missedWork: { woken: 3, gaveUp: 0 } });
    expect(await c.wakesFor(unplannedReady, MISSED_REASON)).toHaveLength(1);
    expect(await c.wakesFor(unplannedInProgress, MISSED_REASON)).toHaveLength(1);
    expect(await c.wakesFor(keepPlanning, MISSED_REASON)).toHaveLength(1);
    expect(await c.wakesFor(openExitPlan, MISSED_REASON)).toHaveLength(0);
    expect(await c.wakesFor(openSubmitPlan, MISSED_REASON)).toHaveLength(0);
  });

  it("urgentIdle wakes urgent unplanned and Keep-planning in-progress tickets, while skipping open plan cards", async () => {
    const c = (ctx = await setup());
    const [a1, a2, a3, a4] = await Promise.all([c.hire("U1"), c.hire("U2"), c.hire("U3"), c.hire("U4")]);
    const quiet = new Date(Date.now() - 5 * MIN);

    const unplanned = await c.makeTicket("Urgent unplanned", { assigneeAgentId: a1.id, systemState: "in_progress", urgent: true, lastActivityAt: quiet });
    const keepPlanning = await c.makeTicket("Urgent keep planning", { assigneeAgentId: a2.id, systemState: "in_progress", urgent: true, plan: "Draft 1", lastActivityAt: quiet });
    await c.addPlanCard(keepPlanning, { status: "answered", answer: "Keep planning" });

    const openPerm = await c.makeTicket("Urgent open perm plan", { assigneeAgentId: a3.id, systemState: "in_progress", urgent: true, plan: "Draft 2", lastActivityAt: quiet });
    await c.addPlanCard(openPerm, { status: "open", type: "permission" });

    const openQuestion = await c.makeTicket("Urgent open question plan", { assigneeAgentId: a4.id, systemState: "in_progress", urgent: true, plan: "Draft 3", lastActivityAt: quiet });
    await c.addPlanCard(openQuestion, { status: "open", type: "question" });

    expect(await c.sweeps.run()).toMatchObject({ urgentIdle: { woken: 2 }, missedWork: { woken: 0 } });
    expect(await c.wakesFor(unplanned, URGENT_IDLE_REASON)).toHaveLength(1);
    expect(await c.wakesFor(keepPlanning, URGENT_IDLE_REASON)).toHaveLength(1);
    expect(await c.wakesFor(openPerm, URGENT_IDLE_REASON)).toHaveLength(0);
    expect(await c.wakesFor(openQuestion, URGENT_IDLE_REASON)).toHaveLength(0);
  });

  it("idleSlots wakes unplanned and Keep-planning in-progress tickets into free slots, while skipping open plan cards", async () => {
    const c = (ctx = await setup());
    const [a1, a2, a3] = await Promise.all([c.hire("I1"), c.hire("I2"), c.hire("I3")]);
    const quiet = new Date(Date.now() - 15 * MIN);

    const unplanned = await c.makeTicket("Idle unplanned", { assigneeAgentId: a1.id, systemState: "in_progress", lastActivityAt: quiet });
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: a1.id, ticketId: unplanned, startedAt: new Date(Date.now() - 25 * MIN), lastEventAt: quiet, endedAt: quiet, outcome: "end_turn" });

    const keepPlanning = await c.makeTicket("Idle keep planning", { assigneeAgentId: a2.id, systemState: "in_progress", plan: "Draft 1", lastActivityAt: quiet });
    await c.addPlanCard(keepPlanning, { status: "answered", answer: "Keep planning" });
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: a2.id, ticketId: keepPlanning, startedAt: new Date(Date.now() - 25 * MIN), lastEventAt: quiet, endedAt: quiet, outcome: "end_turn" });

    const openPlan = await c.makeTicket("Idle open plan", { assigneeAgentId: a3.id, systemState: "in_progress", plan: "Draft 2", lastActivityAt: quiet });
    await c.addPlanCard(openPlan, { status: "open", type: "permission" });
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: a3.id, ticketId: openPlan, startedAt: new Date(Date.now() - 25 * MIN), lastEventAt: quiet, endedAt: quiet, outcome: "end_turn" });

    expect(await c.sweeps.run()).toMatchObject({ idleSlots: { woken: 2, ready: 0 }, missedWork: { woken: 0 } });
    expect(await c.wakesFor(unplanned, IDLE_SLOT_REASON)).toHaveLength(1);
    expect(await c.wakesFor(keepPlanning, IDLE_SLOT_REASON)).toHaveLength(1);
    expect(await c.wakesFor(openPlan, IDLE_SLOT_REASON)).toHaveLength(0);
  });

  it("readySlots wakes unplanned and Keep-planning ready tickets, skips open plan cards, and respects an in-progress Keep-planning ticket", async () => {
    const c = (ctx = await setup());
    const [a1, a2, a3, a4] = await Promise.all([c.hire("R1"), c.hire("R2"), c.hire("R3"), c.hire("R4")]);
    const quiet = new Date(Date.now() - 15 * MIN);

    const unplanned = await c.makeTicket("Ready unplanned", { assigneeAgentId: a1.id, systemState: "ready", lastActivityAt: quiet });
    const keepPlanning = await c.makeTicket("Ready keep planning", { assigneeAgentId: a2.id, systemState: "ready", plan: "Draft 1", lastActivityAt: quiet });
    await c.addPlanCard(keepPlanning, { status: "answered", answer: "Keep planning" });

    const openPlan = await c.makeTicket("Ready open plan", { assigneeAgentId: a3.id, systemState: "ready", plan: "Draft 2", lastActivityAt: quiet });
    await c.addPlanCard(openPlan, { status: "open", type: "question" });

    // Agent a4 already has a fresh in-progress Keep-planning ticket: readySlots must not pull a4 onto another Ready ticket.
    const revising = await c.makeTicket("Revising plan", { assigneeAgentId: a4.id, systemState: "in_progress", plan: "Draft 3", lastActivityAt: new Date() });
    await c.addPlanCard(revising, { status: "answered", answer: "Keep planning" });
    const otherReady = await c.makeTicket("Second ready", { assigneeAgentId: a4.id, systemState: "ready", planFirst: false, lastActivityAt: quiet });

    expect(await c.sweeps.run()).toMatchObject({ idleSlots: { woken: 0, ready: 2 }, missedWork: { woken: 0 } });
    expect(await c.wakesFor(unplanned, IDLE_SLOT_REASON)).toHaveLength(1);
    expect(await c.wakesFor(keepPlanning, IDLE_SLOT_REASON)).toHaveLength(1);
    expect(await c.wakesFor(openPlan, IDLE_SLOT_REASON)).toHaveLength(0);
    expect(await c.wakesFor(otherReady, IDLE_SLOT_REASON)).toHaveLength(0);
  });

  it("canStartNow allows unplanned and Keep-planning ready tickets, and refuses open plan cards (not non-plan or other-ticket cards)", async () => {
    const c = (ctx = await setup());
    const [a1, a2, a3, a4, a5] = await Promise.all([c.hire("C1"), c.hire("C2"), c.hire("C3"), c.hire("C4"), c.hire("C5")]);

    const unplanned = await c.makeTicket("CanStart unplanned", { assigneeAgentId: a1.id, systemState: "ready" });
    const keepPlanning = await c.makeTicket("CanStart keep planning", { assigneeAgentId: a2.id, systemState: "ready", plan: "Draft 1" });
    await c.addPlanCard(keepPlanning, { status: "answered", answer: "Keep planning" });

    const openPerm = await c.makeTicket("CanStart open perm", { assigneeAgentId: a3.id, systemState: "ready", plan: "Draft 2" });
    await c.addPlanCard(openPerm, { status: "open", type: "permission" });

    const openQuestion = await c.makeTicket("CanStart open question", { assigneeAgentId: a4.id, systemState: "ready", plan: "Draft 3" });
    await c.addPlanCard(openQuestion, { status: "open", type: "question" });

    // An open non-plan permission card on this ticket (without a dependency) and an open plan card on another ticket do not block it.
    const unrelatedCard = await c.makeTicket("CanStart non-plan card", { assigneeAgentId: a5.id, systemState: "ready" });
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "approval",
      question: "Run npm test?",
      options: ["Allow once", "Deny"],
      recommendedOption: "Allow once",
      tier: "owner",
      status: "open",
      context: { type: "permission", ticketId: unrelatedCard, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() },
    });

    expect(await canStartNow(c.db, await c.ticketRow(unplanned))).toBe(true);
    expect(await canStartNow(c.db, await c.ticketRow(keepPlanning))).toBe(true);
    expect(await canStartNow(c.db, await c.ticketRow(openPerm))).toBe(false);
    expect(await canStartNow(c.db, await c.ticketRow(openQuestion))).toBe(false);
    expect(await canStartNow(c.db, await c.ticketRow(unrelatedCard))).toBe(true);
  });
});
