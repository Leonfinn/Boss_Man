// BOS-3745: the PM (or the CEO) proposes a new milestone date with the roadmap tool's propose_date; the owner approves it
// on one card and Boss Man changes the date itself (or keeps the old one), recording it in the activity log and telling
// the agent that asked. While one proposal for a milestone is open, a second replaces it instead of adding a card.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq } from "drizzle-orm";
import { issueRunToken } from "../src/mcp.js";
import { activity, agents, decisions, milestones, wakes } from "../src/db/schema.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

// Worked out from the clock, so the dates never go stale.
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const OLD = day(30);
const PROPOSED = day(60);
const LATER = day(75);

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const built: TestApp = await makeApp();
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const { cookie } = await signIn(built);
  const req = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co", ceo: { name: "Chief", agentKind: "claude", model: "claude-opus-5-5" } })).json() as { company: { id: string }; ceo: { id: string } };
  const pm = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Pat - Product Manager", template: "product-manager" })).json() as { id: string };
  const engineer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Ed - Engineer", template: "engineer" })).json() as { id: string };
  const objective = (await req("POST", `/api/companies/${company.id}/objectives`, { title: "Ship it", priority: 1 })).json() as { id: string };
  const milestone = (await req("POST", `/api/objectives/${objective.id}/milestones`, { title: "Launch", targetDate: OLD })).json() as { id: string };
  return { ...built, cookie, base, req, company, ceo, pm, engineer, objective, milestone };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

async function agent(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.company.id, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}

const readTargetDate = async (id: string) => (await ctx.db.select({ targetDate: milestones.targetDate }).from(milestones).where(eq(milestones.id, id)))[0]!.targetDate;
const openCards = async () => (await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.company.id), eq(decisions.status, "open")))).filter((d) => (d.context as { type?: string }).type === "milestone_date");
const answer = (id: string, answerText: string) => ctx.req("POST", `/api/decisions/${id}/answer`, { answer: answerText });

describe("roadmap propose_date (BOS-3745)", () => {
  it("a product manager raises one owner card showing the milestone, its old and new dates and the reason", async () => {
    const c = await agent(ctx.pm.id);
    const res = await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "The team is behind by a month." } });
    expect(res.isError).not.toBe(true);
    expect(textOf(res)).toMatch(/card/);
    const cards = await openCards();
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.kind).toBe("approval");
    expect(card.tier).toBe("owner");
    expect(card.raisedByAgentId).toBe(ctx.pm.id);
    expect(card.options).toEqual(["Approve", "Keep the old date"]);
    expect(card.question).toContain("Launch");
    expect(card.question).toContain(OLD);
    expect(card.question).toContain(PROPOSED);
    expect(card.question).toContain("The team is behind by a month.");
    // Nothing has changed yet.
    expect(await readTargetDate(ctx.milestone.id)).toBe(OLD);
    await c.close();
  });

  it("the CEO can propose a date too", async () => {
    const c = await agent(ctx.ceo.id);
    const res = await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Owner asked to push it." } });
    expect(res.isError).not.toBe(true);
    expect(await openCards()).toHaveLength(1);
    await c.close();
  });

  it("a worker (not the CEO or a product manager) is refused", async () => {
    const c = await agent(ctx.engineer.id);
    const res = await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Moving it." } });
    expect(isError(res)).toBe(true);
    expect(await openCards()).toHaveLength(0);
    await c.close();
  });

  it("a manager who is not a product manager is refused too (only the CEO and product managers)", async () => {
    await ctx.db.update(agents).set({ role: "manager" }).where(eq(agents.id, ctx.engineer.id));
    const c = await agent(ctx.engineer.id);
    const res = await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Moving it." } });
    expect(isError(res)).toBe(true);
    expect(await openCards()).toHaveLength(0);
    await c.close();
  });

  it("Approve changes the date itself, records it in the activity log and wakes the proposer", async () => {
    const c = await agent(ctx.pm.id);
    await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Behind by a month." } });
    const [card] = await openCards();
    expect((await answer(card!.id, "Approve")).statusCode).toBe(200);
    expect(await readTargetDate(ctx.milestone.id)).toBe(PROPOSED);
    const logged = await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.company.id), eq(activity.kind, "roadmap")));
    expect(logged.some((r) => r.summary.includes(PROPOSED) && r.summary.includes("Launch"))).toBe(true);
    // The proposer is told: a wake for them says the date moved, and Boss Man made the change.
    const told = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.pm.id), eq(wakes.reason, "milestone date answered")));
    expect(told).toHaveLength(1);
    expect(told[0]!.note).toContain(PROPOSED);
    expect(told[0]!.note).toMatch(/Boss Man changed it/);
    expect(await openCards()).toHaveLength(0);
    await c.close();
  });

  it("Keep the old date leaves the date unchanged and tells the proposer", async () => {
    const c = await agent(ctx.pm.id);
    await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Behind by a month." } });
    const [card] = await openCards();
    expect((await answer(card!.id, "Keep the old date")).statusCode).toBe(200);
    expect(await readTargetDate(ctx.milestone.id)).toBe(OLD);
    const logged = await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.company.id), eq(activity.kind, "roadmap")));
    expect(logged.some((r) => r.summary.includes("kept the old date"))).toBe(true);
    expect(logged.some((r) => r.summary.includes("not applied"))).toBe(true);
    const told = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.pm.id), eq(wakes.reason, "milestone date answered")));
    expect(told).toHaveLength(1);
    expect(told[0]!.note).toMatch(/kept the old date/);
    await c.close();
  });

  /** Proposes PROPOSED as the PM and gives back the open card's id. */
  async function propose() {
    const c = await agent(ctx.pm.id);
    await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "Behind by a month." } });
    await c.close();
    return (await openCards())[0]!.id;
  }
  const toldPm = async () => (await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.pm.id), eq(wakes.reason, "milestone date answered")))).map((w) => w.note ?? "");
  const cardStatus = async (id: string) => (await ctx.db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, id)))[0]!.status;
  const roadmapLog = async () => (await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.company.id), eq(activity.kind, "roadmap")))).map((r) => r.summary);

  it("Approve on a card whose date the owner has since changed keeps the owner's date, closes the card and tells both", async () => {
    const id = await propose();
    expect((await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { targetDate: LATER })).statusCode).toBe(200);
    const res = await answer(id, "Approve");
    expect(res.statusCode).toBe(422);
    const { message } = res.json() as { message: string };
    expect(message).toContain("Nothing was changed");
    expect(message).toContain(`it is now ${LATER}, not ${OLD}`);
    expect(await readTargetDate(ctx.milestone.id)).toBe(LATER);
    expect(await cardStatus(id)).toBe("withdrawn");
    expect((await roadmapLog()).some((s) => s.includes("approved"))).toBe(false);
    const told = await toldPm();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`it is now ${LATER}`);
    expect(told[0]).toMatch(/not applied.*propose a date again/);
    // The PM can propose again from the current date.
    const again = await propose();
    expect((await answer(again, "Approve")).statusCode).toBe(200);
    expect(await readTargetDate(ctx.milestone.id)).toBe(PROPOSED);
  });

  it("Approve after the owner cleared the date leaves it cleared", async () => {
    const id = await propose();
    await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { targetDate: null });
    expect((await answer(id, "Approve")).statusCode).toBe(422);
    expect(await readTargetDate(ctx.milestone.id)).toBeNull();
    expect(await cardStatus(id)).toBe("withdrawn");
  });

  it("Approve sets the first date of a milestone that had none", async () => {
    await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { targetDate: null });
    expect((await answer(await propose(), "Approve")).statusCode).toBe(200);
    expect(await readTargetDate(ctx.milestone.id)).toBe(PROPOSED);
  });

  it("Approve when the owner already set the proposed date by hand is simply taken", async () => {
    const id = await propose();
    await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { targetDate: PROPOSED });
    expect((await answer(id, "Approve")).statusCode).toBe(200);
    expect(await cardStatus(id)).toBe("answered");
    expect((await roadmapLog()).some((s) => s.includes("already its date"))).toBe(true);
  });

  it("Keep the old date on a card whose date has since changed reports the current date", async () => {
    const id = await propose();
    await ctx.req("PATCH", `/api/milestones/${ctx.milestone.id}`, { targetDate: LATER });
    expect((await answer(id, "Keep the old date")).statusCode).toBe(200);
    expect(await readTargetDate(ctx.milestone.id)).toBe(LATER);
    const [note] = await toldPm();
    expect(note).toContain(`is now ${LATER}`);
    expect(note).not.toContain("it stays");
    expect((await roadmapLog()).some((s) => s.includes(`now ${LATER}`))).toBe(true);
  });

  it("Approve on a deleted milestone closes the card with the reason", async () => {
    const id = await propose();
    await ctx.req("DELETE", `/api/milestones/${ctx.milestone.id}`);
    const res = await answer(id, "Approve");
    expect(res.statusCode).toBe(422);
    expect((res.json() as { message: string }).message).toContain("has been deleted");
    expect(await cardStatus(id)).toBe("withdrawn");
    expect((await toldPm())[0]).toContain("has been deleted");
  });

  it("a second proposal for the same milestone replaces the open card instead of adding one", async () => {
    const c = await agent(ctx.pm.id);
    await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: PROPOSED, reason: "First date." } });
    const [first] = await openCards();
    await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: LATER, reason: "A later date." } });
    const open = await openCards();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first!.id);
    expect(open[0]!.question).toContain(LATER);
    const [old] = await ctx.db.select().from(decisions).where(eq(decisions.id, first!.id));
    expect(old!.status).toBe("withdrawn");
    await c.close();
  });

  it("the roadmap tool's schema and description name propose_date, so the PM finds it", async () => {
    const c = await agent(ctx.pm.id);
    const tools = await c.listTools();
    const roadmap = tools.tools.find((t) => t.name === "roadmap")!;
    const action = (roadmap.inputSchema as { properties?: { action?: { enum?: string[] } } }).properties?.action?.enum ?? [];
    expect(action).toContain("propose_date");
    expect(roadmap.description).toContain("propose_date");
    expect(roadmap.description).toMatch(/never ask the owner to edit dates by hand/i);
    await c.close();
  });

  it("a proposal with the date it already has is refused", async () => {
    const c = await agent(ctx.pm.id);
    const res = await c.callTool({ name: "roadmap", arguments: { action: "propose_date", milestoneId: ctx.milestone.id, targetDate: OLD, reason: "Same." } });
    expect(isError(res)).toBe(true);
    expect(await openCards()).toHaveLength(0);
    await c.close();
  });
});
