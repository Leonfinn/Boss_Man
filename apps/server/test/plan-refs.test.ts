// BOS-3953: a CEO plan line (a milestone's, or a ticket's) is read against the live cards and tickets it names.
//
// 7 Dec: the Roadmap said card ad04bd56 waited on the owner. It had been answered on 3 Dec. The plan was saved as typed and
// nothing looked at it again. These tests drive the real app and the MCP tools the CEO uses:
//   - save: a plan naming a closed card is refused (roadmap set_plan and update_ticket ceoPlan); an open card, a commit hash
//     that matches no card, and a done ticket (with a warning) are accepted;
//   - shown: the Roadmap and the ticket page add "Out of date: card <id> closed <date>" for a card closed since, and the
//     live state of each ticket the plan names;
//   - close: answering a card that a plan names wakes the CEO once; a card no plan names wakes no one.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { issueRunToken } from "../src/mcp.js";
import { decisions, milestones, tickets as ticketsTable, wakes, watchdogActions } from "../src/db/schema.js";
import { planRefs } from "../src/services/plan-refs.js";
import { closeCardBySystem } from "../src/services/card-validity.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";
import { daysFrom, daysFromToday, todayUtc } from "./helpers/today.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const built: TestApp = await makeApp();
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const { cookie } = await signIn(built);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co", ceo: { name: "Chief", agentKind: "claude", model: "claude-opus-5-5" } })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Brian" })).json() as { id: string };
  // A milestone that is Late for good: its date has passed with work left. The CEO manages it, so a plan is accepted.
  const objective = (await req("POST", `/api/companies/${company.id}/objectives`, { title: "Ship it", priority: 1 })).json() as { id: string };
  const milestone = (await req("POST", `/api/objectives/${objective.id}/milestones`, { title: "Ready for anyone to install", targetDate: daysFromToday(-5) })).json() as { id: string };
  await req("POST", `/api/projects/${project.id}/tickets`, { title: "Left to build", milestoneId: milestone.id, state: "in_progress" });
  await req("PATCH", `/api/milestones/${milestone.id}`, { ceoManagesRisk: true });
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Install guide", state: "ready" })).json() as { id: string };
  return { ...built, cookie, base, req, company, ceo, worker, project, milestone, ticket };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

async function ceoClient() {
  const token = await issueRunToken(ctx.db, { companyId: ctx.company.id, agentId: ctx.ceo.id, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** How the server writes a closing day in a plan note ("3 Dec"), read from the same clock-derived date the test uses. */
const dayText = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;

/** A card the owner already answered two days ago: the shape the CEO's plan line named in the 7 Dec cock-up. */
async function closedCard(answeredAt = daysFrom(new Date(), -2)) {
  const [d] = await ctx.db
    .insert(decisions)
    .values({ companyId: ctx.company.id, kind: "question", question: "Publish the install guide?", options: ["Yes", "No"], recommendedOption: "Yes", raisedByAgentId: ctx.ceo.id, status: "answered", answer: "Yes", answeredAt })
    .returning();
  return d!;
}
async function openCard() {
  const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.company.id, kind: "question", question: "Which domain?", options: ["a", "b"], recommendedOption: "a", raisedByAgentId: ctx.ceo.id }).returning();
  return d!;
}

const setPlan = (c: Client, plan: string | null) => c.callTool({ name: "roadmap", arguments: { action: "set_plan", milestoneId: ctx.milestone.id, plan, reason: "Planning the milestone." } });
const planTicket = (c: Client, ceoPlan: string | null) =>
  c.callTool({ name: "update_ticket", arguments: { ticketId: ctx.ticket.id, ceoPlan, ...(ceoPlan ? { ceoPlanDeadline: new Date(Date.now() + 86_400_000).toISOString() } : {}), reason: "Planning the ticket." } });
const milestonePlan = async () => ((await ctx.req("GET", `/api/roadmap?today=${todayUtc()}`)).json()[0].objectives[0].milestones[0] as { ceoPlan: string | null }).ceoPlan;
const ticketPlan = async () => ((await ctx.req("GET", `/api/tickets/${ctx.ticket.id}`)).json() as { ceoPlan: string | null }).ceoPlan;

describe("planRefs reads the cards and tickets a plan names", () => {
  it("finds a full card id, an 8-character prefix and the company's BOS-n, and leaves other prefixes alone", () => {
    const id = "ad04bd56-1111-4222-8333-444455556666";
    expect(planRefs(`Waiting on card ${id}; also AD04BD56 and BOS-12, then BOS-12 again, but not XYZ-9.`, "BOS")).toEqual({ cards: [id, "ad04bd56"], tickets: [12] });
    expect(planRefs("No refs here, only words and 2026.", "BOS")).toEqual({ cards: [], tickets: [] });
  });
});

describe("a plan that names a closed card is refused on save (BOS-3953)", () => {
  it("roadmap set_plan refuses a card answered on an earlier day, by prefix or full id, and keeps the old plan", async () => {
    const c = await ceoClient();
    const d = await closedCard();
    for (const named of [d.id.slice(0, 8), d.id]) {
      const res = await setPlan(c, `Waiting on the owner to answer card ${named}.`);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/already answered or closed/);
      expect(textOf(res)).toMatch(/say so without the id/);
      expect(textOf(res)).toContain(d.id.slice(0, 8));
      expect(textOf(res)).toContain(dayText(d.answeredAt!));
    }
    expect(await milestonePlan()).toBeNull();
    await c.close();
  });

  it("update_ticket ceoPlan refuses it the same way, and writes nothing", async () => {
    const c = await ceoClient();
    const d = await closedCard();
    const res = await planTicket(c, `Needs the owner's yes on card ${d.id.slice(0, 8)} first.`);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/already answered or closed/);
    const [t] = await ctx.db.select({ plan: ticketsTable.ceoPlan }).from(ticketsTable).where(eq(ticketsTable.id, ctx.ticket.id));
    expect(t!.plan).toBeNull();
    await c.close();
  });

  it("a withdrawn card counts as closed too", async () => {
    const c = await ceoClient();
    const d = await openCard();
    const withdrawnAt = daysFrom(new Date(), -1);
    await ctx.db.update(decisions).set({ status: "withdrawn", answeredAt: withdrawnAt }).where(eq(decisions.id, d.id));
    const res = await setPlan(c, `Waiting on card ${d.id.slice(0, 8)}.`);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(dayText(withdrawnAt));
    await c.close();
  });

  it("a plan that says it was settled, without the id, is accepted", async () => {
    const c = await ceoClient();
    const d = await closedCard();
    const res = await setPlan(c, `The owner approved the install guide on ${dayText(d.answeredAt!)}; the last step is the docs link.`);
    expect(res.isError).not.toBe(true);
    expect(await milestonePlan()).toMatch(/^The owner approved/);
    await c.close();
  });

  it("an open card, and a commit hash that is no card at all, are accepted", async () => {
    const c = await ceoClient();
    const d = await openCard();
    const open = await setPlan(c, `Waiting on the owner's answer to card ${d.id.slice(0, 8)}.`);
    expect(open.isError).not.toBe(true);
    const sha = await setPlan(c, "Fixed on main at 4b7734ff; the rest follows.");
    expect(sha.isError).not.toBe(true);
    await c.close();
  });

  it("a done ticket is allowed with a warning", async () => {
    const c = await ceoClient();
    const done = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Old work", state: "done" })).json() as { id: string };
    const [row] = await ctx.db.select({ number: ticketsTable.number }).from(ticketsTable).where(eq(ticketsTable.id, done.id));
    const ref = ((await ctx.req("GET", `/api/tickets/${done.id}`)).json() as { ref: string }).ref;
    const res = await setPlan(c, `${ref} merged, so only the docs link is left.`);
    expect(row!.number).toBeGreaterThan(0);
    expect(res.isError).not.toBe(true);
    expect(textOf(res)).toContain(`Heads-up: ${ref} is already done`);
    await c.close();
  });
});

describe("a plan is shown against what it names (BOS-3953)", () => {
  it("the Roadmap and the ticket page mark a plan whose card closed since it was written", async () => {
    const d = await openCard();
    const plan = `Waiting on the owner's answer to card ${d.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    await ctx.db.update(ticketsTable).set({ ceoPlan: plan }).where(eq(ticketsTable.id, ctx.ticket.id));
    // Control: while the card is open, both show the plan as written.
    expect(await milestonePlan()).toBe(plan);
    expect(await ticketPlan()).toBe(plan);
    const closedAt = daysFrom(new Date(), -3);
    await ctx.db.update(decisions).set({ status: "answered", answer: "Yes", answeredAt: closedAt }).where(eq(decisions.id, d.id));
    const out = `Out of date: card ${d.id.slice(0, 8)} closed ${dayText(closedAt)}.`;
    expect(await milestonePlan()).toBe(`${plan} (${out})`);
    expect(await ticketPlan()).toBe(`${plan} (${out})`);
    // Nothing was stored: the row still holds the plan as written.
    const [m] = await ctx.db.select({ plan: milestones.ceoPlan }).from(milestones).where(eq(milestones.id, ctx.milestone.id));
    expect(m!.plan).toBe(plan);
  });

  it("each ticket a plan names shows its live state beside it", async () => {
    const ref = ((await ctx.req("GET", `/api/tickets/${ctx.ticket.id}`)).json() as { ref: string }).ref;
    await ctx.db.update(milestones).set({ ceoPlan: `Starts once ${ref} is done.` }).where(eq(milestones.id, ctx.milestone.id));
    expect(await milestonePlan()).toBe(`Starts once ${ref} is done. (Now: ${ref} ready.)`);
    await ctx.db.update(ticketsTable).set({ systemState: "in_progress" }).where(eq(ticketsTable.id, ctx.ticket.id));
    expect(await milestonePlan()).toBe(`Starts once ${ref} is done. (Now: ${ref} in progress.)`);
    await ctx.db.update(ticketsTable).set({ systemState: "backlog" }).where(eq(ticketsTable.id, ctx.ticket.id));
    expect(await milestonePlan()).toBe(`Starts once ${ref} is done. (Now: ${ref} in the backlog.)`);
  });

  it("a cancelled ticket a plan names reads cancelled, not done", async () => {
    await ctx.db.update(ticketsTable).set({ systemState: "done", outcome: "cancelled" }).where(eq(ticketsTable.id, ctx.ticket.id));
    const ref = ((await ctx.req("GET", `/api/tickets/${ctx.ticket.id}`)).json() as { ref: string }).ref;
    await ctx.db.update(milestones).set({ ceoPlan: `Needs ${ref} first.` }).where(eq(milestones.id, ctx.milestone.id));
    expect(await milestonePlan()).toBe(`Needs ${ref} first. (Now: ${ref} cancelled.)`);
    const c = await ceoClient();
    const res = await setPlan(c, `Needs ${ref} first.`);
    expect(res.isError).not.toBe(true);
    expect(textOf(res)).toContain(`${ref} is already cancelled`);
    await c.close();
  });
});

describe("a card named in a plan closing wakes the CEO once (BOS-3953)", () => {
  const ceoWakes = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.ceo.id), eq(wakes.reason, "decision answered")));
  const raise = (question: string) =>
    ctx.decisions.raise({ companyId: ctx.company.id, agentId: ctx.worker.id, question, options: ["Yes", "No"], recommended: "Yes", blocksTicketId: ctx.ticket.id, triedFirst: "Looked at both and could not choose", ceoFirst: true });

  it("tells the CEO which plans name the card, and what the answer was", async () => {
    const d = await raise("Publish the guide?");
    const plan = `Waiting on card ${d.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    await ctx.db.update(ticketsTable).set({ ceoPlan: plan, ceoPlanDeadline: new Date(Date.now() + 86_400_000) }).where(eq(ticketsTable.id, ctx.ticket.id));
    expect(await ceoWakes()).toEqual([]);
    await ctx.decisions.answer(d.id, "Yes", { note: "Looks right.", settledBy: { agentId: ctx.ceo.id } });
    const woken = await ceoWakes();
    expect(woken).toHaveLength(1);
    const note = woken[0]!.note ?? "";
    expect(note).toContain(`Your plan for the milestone "Ready for anyone to install" names card ${d.id.slice(0, 8)}, which just closed (answered: Yes)`);
    expect(note).toContain(`"Install guide" names card ${d.id.slice(0, 8)}`);
    expect(note).toMatch(/Rewrite or clear/);
    // Once: answering the same card again (a double tap, a retry) closes nothing, so it tells the CEO nothing more.
    await ctx.decisions.answer(d.id, "Yes", { note: "Again.", settledBy: { agentId: ctx.ceo.id } }).catch(() => null);
    expect(await ceoWakes()).toHaveLength(1);
  });

  it("a card its author withdraws wakes the CEO once, saying how it closed", async () => {
    const d = await raise("Publish the guide?");
    const plan = `Waiting on card ${d.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    expect(await ctx.decisions.withdraw(d.id, { agentId: ctx.worker.id }, "No longer needed")).not.toBeNull();
    const woken = await ceoWakes();
    expect(woken).toHaveLength(1);
    const note = woken[0]!.note ?? "";
    expect(note).toContain(`names card ${d.id.slice(0, 8)}, which just closed (withdrawn: No longer needed)`);
    expect(note).toContain(`the milestone "Ready for anyone to install"`);
    // Withdrawing it again closes nothing, so there is no second wake.
    expect(await ctx.decisions.withdraw(d.id, { agentId: ctx.worker.id }, "Again")).toBeNull();
    expect(await ceoWakes()).toHaveLength(1);
  });

  it("answering an ExitPlanMode plan card named in a plan wakes the CEO once", async () => {
    const [d] = await ctx.db
      .insert(decisions)
      .values({
        companyId: ctx.company.id,
        kind: "approval",
        question: "Approve Brian's plan for \"Install guide\"?",
        options: ["Approve plan", "Keep planning"],
        recommendedOption: "Approve plan",
        raisedByAgentId: ctx.worker.id,
        context: { type: "permission", runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID(), plan: true, ticketId: ctx.ticket.id, planText: "Write the install guide." },
      })
      .returning();
    const plan = `Waiting on plan card ${d!.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    await ctx.decisions.answer(d!.id, "Keep planning", { note: "Not yet." });
    const woken = await ceoWakes();
    expect(woken).toHaveLength(1);
    expect(woken[0]!.note ?? "").toContain(`names card ${d!.id.slice(0, 8)}, which just closed (answered: Keep planning)`);
  });

  it("undoing a watchdog question withdraws the card and wakes the CEO once, with a closing date", async () => {
    const d = await openCard();
    const plan = `Waiting on card ${d.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    const [a] = await ctx.db
      .insert(watchdogActions)
      .values({ companyId: ctx.company.id, kind: "raise_decision", ticketId: ctx.ticket.id, actorAgentId: ctx.worker.id, reason: "Only the owner can decide.", before: { state: "ready" }, after: { decisionId: d.id }, undoable: true })
      .returning();
    const undone = await ctx.watchdog.undo(ctx.company.id, a!.id, { reason: "Not needed after all." });
    expect(undone.what).toBe("withdrew the decision");
    const [row] = await ctx.db.select().from(decisions).where(eq(decisions.id, d.id));
    expect(row!.status).toBe("withdrawn");
    expect(row!.answeredAt).toBeInstanceOf(Date);
    const woken = await ceoWakes();
    expect(woken).toHaveLength(1);
    expect(woken[0]!.note ?? "").toContain(`names card ${d.id.slice(0, 8)}, which just closed (withdrawn: Not needed after all.)`);
  });

  it("a card Boss Man closes itself wakes the CEO once, saying Boss Man closed it", async () => {
    const d = await openCard();
    const plan = `Waiting on card ${d.id.slice(0, 8)}.`;
    await ctx.db.update(milestones).set({ ceoPlan: plan }).where(eq(milestones.id, ctx.milestone.id));
    const card = { id: d.id, companyId: ctx.company.id, question: d.question };
    expect(await closeCardBySystem(ctx.db, card, "Its ticket is finished", { now: () => new Date() })).toBe(true);
    const woken = await ceoWakes();
    expect(woken).toHaveLength(1);
    const note = woken[0]!.note ?? "";
    expect(note).toContain(`names card ${d.id.slice(0, 8)}, which just closed (closed by Boss Man: Its ticket is finished)`);
    expect(note).toContain(`the milestone "Ready for anyone to install"`);
    // Closing it again finds nothing open, so there is no second wake.
    expect(await closeCardBySystem(ctx.db, card, "Again", { now: () => new Date() })).toBe(false);
    expect(await ceoWakes()).toHaveLength(1);
  });

  it("the looks-stuck plan card shows the live Out of date note after its 300-character cut", async () => {
    const d = await openCard();
    const body = "Review the rollout checklist and verify the install guide steps against the latest build. ".repeat(4);
    const plan = `${body}card ${d.id.slice(0, 8)}.`;
    expect(body.length).toBeGreaterThan(300);
    const closedAt = daysFrom(new Date(), -2);
    await ctx.db.update(decisions).set({ status: "answered", answer: "Yes", answeredAt: closedAt }).where(eq(decisions.id, d.id));
    await ctx.db.update(ticketsTable).set({ systemState: "review", ceoPlan: plan, ceoPlanDeadline: daysFrom(new Date(), -1), ceoPlanAlertedAt: null }).where(eq(ticketsTable.id, ctx.ticket.id));
    await ctx.sweeps.run();
    const card = (await ctx.db.select().from(decisions).where(eq(decisions.companyId, ctx.company.id))).find((x) => x.question.includes(`The plan for "Install guide"`));
    expect(card).toBeTruthy();
    const live = `(Out of date: card ${d.id.slice(0, 8)} closed ${dayText(closedAt)}.)`;
    expect(card!.question).toContain(`The plan was: ${plan.slice(0, 300)} ${live}`);
  });

  it("wakes no one when no plan names the card", async () => {
    const named = await openCard();
    await ctx.db.update(milestones).set({ ceoPlan: `Waiting on card ${named.id.slice(0, 8)}.` }).where(eq(milestones.id, ctx.milestone.id));
    const other = await raise("Another question?");
    await ctx.decisions.answer(other.id, "Yes", { note: "Fine.", settledBy: { agentId: ctx.ceo.id } });
    expect((await ceoWakes()).filter((w) => (w.note ?? "").includes("Rewrite or clear"))).toEqual([]);
  });
});
