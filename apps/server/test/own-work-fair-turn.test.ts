// BOS-4706: an agent who also reviews must get a fair turn at its own queued work.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, reviewRequests, runs, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { REVIEW_REASON } from "../src/services/scheduler.js";
import { FAIR_TURN_REVIEWS_IN_A_ROW, FAIR_TURN_WAIT_MS, fairTurnDue, isOwnWorkWake, OWN_WORK_FAIR_TURN } from "../src/services/wake-classes.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const HOUR = 3_600_000;
const MIN = 60_000;

async function setup(limits: Record<string, unknown> = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, ...limits }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  const agent = async (name: string, set: Partial<typeof agents.$inferInsert> = {}) => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
    if (Object.keys(set).length) await db.update(agents).set(set).where(eq(agents.id, a.id));
    return a;
  };
  const ticket = async (title: string, set: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    if (Object.keys(set).length) await db.update(tickets).set(set).where(eq(tickets.id, t.id));
    return t.id;
  };
  return { ...built, db, close, req, company, project, commands, agent, ticket };
}

async function queuedWork(workerId: string, ticketId: string, reason: string, createdAt: Date, priority = 2, ticketRef = "assigned") {
  await ctx!.db.update(tickets).set({ assigneeAgentId: workerId, systemState: "ready" }).where(eq(tickets.id, ticketId));
  const [w] = await ctx!.db
    .insert(wakes)
    .values({ companyId: ctx!.company.id, agentId: workerId, ticketId, reason, priority, status: "queued", note: `work ${ticketRef}`, createdAt })
    .returning();
  return w!;
}

async function queuedReview(workerId: string, authorId: string, ticketId: string, createdAt: Date) {
  await ctx!.db.update(tickets).set({ assigneeAgentId: authorId, systemState: "review" }).where(eq(tickets.id, ticketId));
  await ctx!.db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: workerId, round: 1 });
  const [w] = await ctx!.db
    .insert(wakes)
    .values({ companyId: ctx!.company.id, agentId: workerId, reason: REVIEW_REASON, priority: 3, status: "queued", ticketId, note: `- ${ticketId} "To review": ready`, createdAt })
    .returning();
  return w!;
}

const statusOf = async (wakeId: string) => (await ctx!.db.select().from(wakes).where(eq(wakes.id, wakeId)))[0]!.status;
const launchedTicket = async () => {
  const runId = ctx!.commands[0]!.runId;
  const [run] = await ctx!.db.select().from(runs).where(eq(runs.id, runId));
  return run!.ticketId;
};
const lastLaunch = async () => {
  const runId = ctx!.commands[ctx!.commands.length - 1]!.runId;
  const [run] = await ctx!.db.select().from(runs).where(eq(runs.id, runId));
  return run!;
};
const endRunRow = async (runId: string) => {
  await ctx!.db.update(runs).set({ endedAt: new Date(), outcome: "end_turn" }).where(eq(runs.id, runId));
};
async function activeRun(agentId: string) {
  await ctx!.db.insert(runs).values({ companyId: ctx!.company.id, agentId, startedAt: new Date(Date.now() - MIN) });
}
async function otherCompany() {
  const { company } = (await ctx!.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
  const project = (await ctx!.req("POST", `/api/companies/${company.id}/projects`, { name: "Other app" })).json() as { id: string };
  const agent = (await ctx!.req("POST", `/api/companies/${company.id}/agents`, { name: "Outsider" })).json() as { id: string };
  const ticket = (await ctx!.req("POST", `/api/projects/${project.id}/tickets`, { title: "Other work" })).json() as { id: string };
  return { companyId: company.id, agentId: agent.id, ticketId: ticket.id };
}

async function reviewRun(agentId: string, startedAt: Date, origin: string | null = REVIEW_REASON) {
  await ctx!.db.insert(runs).values({ companyId: ctx!.company.id, agentId, startedAt, endedAt: new Date(startedAt.getTime() + 60_000), outcome: "end_turn", origin });
}

describe("own work's fair turn (BOS-4706)", () => {
  it("gives the next run to an own-work wake that has waited 2 hours instead of a new review request", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(ctx.commands).toHaveLength(1);
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("keeps reviews first when the work has waited less than the set wait and no reviews have run in a row", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 30 * MIN));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(ctx.commands).toHaveLength(1);
    expect(await launchedTicket()).toBe(review.ticketId);
    expect(await statusOf(work.id)).toBe("queued");
  });

  it("gives the next run to the oldest own-work wake after 3 review runs in a row", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 5 * MIN));
    for (let i = 1; i <= FAIR_TURN_REVIEWS_IN_A_ROW; i++) await reviewRun(worker.id, new Date(Date.now() - i * 10 * MIN));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(ctx.commands).toHaveLength(1);
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("keeps reviews first after only 2 reviews in a row", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 5 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 30 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 20 * MIN));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(review.ticketId);
    expect(await statusOf(work.id)).toBe("queued");
  });

  it("keeps reviews first when a work run breaks the row of reviews", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 5 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 40 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 30 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 20 * MIN));
    await reviewRun(worker.id, new Date(Date.now() - 5 * MIN), "assigned");
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(review.ticketId);
    expect(await statusOf(work.id)).toBe("queued");
  });

  it("does not overtake an urgent or fixes-live review request", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const urgentReview = await queuedReview(worker.id, author.id, await ctx.ticket("Urgent review"), new Date(Date.now() - MIN));
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, urgentReview.ticketId!));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(urgentReview.ticketId);

    await ctx.db.delete(runs);
    ctx.commands.length = 0;
    const liveReview = await queuedReview(worker.id, author.id, await ctx.ticket("Live review"), new Date(Date.now() - MIN));
    await ctx.db.update(tickets).set({ fixesLive: "the server freezes" }).where(eq(tickets.id, liveReview.ticketId!));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(liveReview.ticketId);
    expect(await statusOf(work.id)).toBe("queued");
  });

  it("is switched off by one constant and recognises only own-ticket work wakes", () => {
    expect(OWN_WORK_FAIR_TURN).toBe(true);
    expect(fairTurnDue(FAIR_TURN_WAIT_MS - 1, 0)).toBe(false);
    expect(fairTurnDue(FAIR_TURN_WAIT_MS, 0)).toBe(true);
    expect(fairTurnDue(0, FAIR_TURN_REVIEWS_IN_A_ROW - 1)).toBe(false);
    expect(fairTurnDue(0, FAIR_TURN_REVIEWS_IN_A_ROW)).toBe(true);
    expect(isOwnWorkWake({ agentId: "a", ticketId: "t", reason: "assigned" }, "a")).toBe(true);
    expect(isOwnWorkWake({ agentId: "a", ticketId: "t", reason: "review" }, "a")).toBe(true);
    expect(isOwnWorkWake({ agentId: "a", ticketId: "t", reason: "resume" }, "a")).toBe(true);
    expect(isOwnWorkWake({ agentId: "a", ticketId: "t", reason: REVIEW_REASON }, "a")).toBe(false);
    expect(isOwnWorkWake({ agentId: "a", ticketId: "t", reason: "assigned" }, "b")).toBe(false);
  });

  it("shows the assignee its queued work wakes in list_my_work", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    await ctx.db.update(wakes).set({ statusReason: "at a concurrency limit: this agent is busy" }).where(eq(wakes.id, work.id));
    await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
    const token = await issueRunToken(ctx.db, { companyId: ctx.company.id, agentId: worker.id, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const res = (await c.callTool({ name: "list_my_work", arguments: {} })) as { content: Array<{ text: string }> };
    const listed = JSON.parse(res.content[0]!.text) as Array<{ id: string; queuedWakes?: Array<{ reason: string; status: string; held: string | null }> }>;
    const mine = listed.find((t) => t.id === work.ticketId!);
    expect(mine?.queuedWakes).toEqual([
      expect.objectContaining({ reason: "assigned", status: "queued", held: "at a concurrency limit: this agent is busy", queuedAt: work.createdAt.toISOString() }),
    ]);
    await c.close();
  });

  it("keeps the fair turn when another agent's decision wake sits between the review and the work, in the same or another company", async () => {
    for (const crossCompany of [false, true]) {
      ctx = await setup();
      const worker = await ctx.agent("Dougal");
      const author = await ctx.agent("Author");
      const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
      const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
      let companyId = ctx.company.id;
      let otherAgent: string;
      let otherTicket: string;
      if (crossCompany) {
        const other = await otherCompany();
        companyId = other.companyId;
        otherAgent = other.agentId;
        otherTicket = other.ticketId;
      } else {
        otherAgent = (await ctx.agent("Someone")).id;
        otherTicket = await ctx.ticket("Their work");
        await ctx.db.update(tickets).set({ assigneeAgentId: otherAgent }).where(eq(tickets.id, otherTicket));
      }
      await ctx.db.insert(wakes).values({ companyId, agentId: otherAgent, ticketId: otherTicket, reason: "decision", priority: 3, status: "queued", note: "other decision", createdAt: new Date(Date.now() - 30_000) });
      await ctx.scheduler.tickOnce();
      expect(ctx.commands[0]).toBeDefined();
      expect(await launchedTicket()).toBe(work.ticketId);
      expect(await statusOf(review.id)).toBe("queued");
      await ctx.app.close();
      await ctx.close();
      ctx = undefined;
    }
  });

  it("keeps the fair turn when another busy agent has older work wakes queued", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const other = await ctx.agent("Someone");
    await activeRun(other.id);
    await queuedWork(other.id, await ctx.ticket("Their older fix"), "assigned", new Date(Date.now() - 4 * HOUR));
    await queuedWork(other.id, await ctx.ticket("Their newer fix"), "assigned", new Date(Date.now() - 3 * HOUR));
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("promotes the check-result wake with the work so a held assigned wake does not spend the turn", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const resultTicket = await ctx.ticket("Still in progress");
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, resultTicket));
    const result = (
      await ctx.db
        .insert(wakes)
        .values({ companyId: ctx.company.id, agentId: worker.id, ticketId: resultTicket, reason: "check_result", priority: 3, status: "queued", note: "check result", createdAt: new Date(Date.now() - 90 * MIN) })
        .returning()
    )[0]!;
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(resultTicket);
    expect(await statusOf(work.id)).toBe("queued");
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("lets promoted work use the slot kept for the review when the company is one run below its limit", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    for (let i = 0; i < 3; i++) await activeRun((await ctx.agent(`Busy ${i}`)).id);
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("counts an own resume as own work, keeps it ahead of older work, and lets it go ahead of a review once it is due", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const resumeTicket = await ctx.ticket("Cut-off work");
    await queuedWork(worker.id, await ctx.ticket("Older fresh work"), "assigned", new Date(Date.now() - 3 * HOUR));
    const resume = await queuedWork(worker.id, resumeTicket, "resume", new Date(Date.now() - 2 * HOUR), 3);
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(resumeTicket);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("promotes a second own work wake when the oldest is held by a ticket cost cap", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const capped = await queuedWork(worker.id, await ctx.ticket("Capped work"), "assigned", new Date(Date.now() - 3 * HOUR));
    await ctx.db.update(tickets).set({ costCapMicros: 0 }).where(eq(tickets.id, capped.ticketId!));
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("keeps a review first when the only own work is a young check result", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const resultTicket = await ctx.ticket("Still in progress");
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, resultTicket));
    const result = (
      await ctx.db
        .insert(wakes)
        .values({ companyId: ctx.company.id, agentId: worker.id, ticketId: resultTicket, reason: "check_result", priority: 3, status: "queued", note: "check result", createdAt: new Date(Date.now() - MIN) })
        .returning()
    )[0]!;
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - 10 * MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(review.ticketId);
    expect(await statusOf(result.id)).toBe("queued");
  });

  it("keeps a young own resume ahead of older work and a review after a restart", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const resumeTicket = await ctx.ticket("Cut-off work");
    const work = await queuedWork(worker.id, await ctx.ticket("Fresh work"), "assigned", new Date(Date.now() - 2 * HOUR));
    const resume = await queuedWork(worker.id, resumeTicket, "resume", new Date(Date.now() - MIN), 3);
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(resumeTicket);
    expect(await statusOf(work.id)).toBe("queued");
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("keeps an urgent own ticket ahead of older ordinary work in the fair turn", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const urgentTicket = await ctx.ticket("Urgent fix");
    await queuedWork(worker.id, urgentTicket, "assigned", new Date(Date.now() - 3 * HOUR));
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, urgentTicket));
    const ordinary = await queuedWork(worker.id, await ctx.ticket("Older ordinary fix"), "assigned", new Date(Date.now() - 4 * HOUR));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(urgentTicket);
    expect(await statusOf(ordinary.id)).toBe("queued");
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("keeps the owner's answer ahead of older work when the fair turn is due by wait", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const answerTicket = await ctx.ticket("Ticket with a card");
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, answerTicket));
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: answerTicket, reason: "decision answered", priority: 3, status: "queued", note: "The owner answered.", createdAt: new Date(Date.now() - 61 * MIN) });
    const work = await queuedWork(worker.id, await ctx.ticket("Older assigned work"), "assigned", new Date(Date.now() - 65 * MIN));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - 5 * MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(answerTicket);
    expect(await statusOf(work.id)).toBe("queued");
    expect(await statusOf(review.id)).toBe("queued");
  });

  it.each([
    ["the owner's Run now", "woken by owner", 4, false],
    ["the owner's card answer", "decision answered", 3, false],
    ["an urgent own ticket", "assigned", 2, true],
  ])("keeps %s ahead of older ordinary work once a turn is due after reviews in a row", async (_name, reason, priority, urgent) => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const ownerTicket = await ctx.ticket("Owner wake");
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress", urgent }).where(eq(tickets.id, ownerTicket));
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: ownerTicket, reason, priority, status: "queued", note: reason, createdAt: new Date(Date.now() - MIN) });
    const ordinary = await queuedWork(worker.id, await ctx.ticket("Older ordinary work"), "assigned", new Date(Date.now() - 10 * MIN));
    for (let i = 1; i <= FAIR_TURN_REVIEWS_IN_A_ROW; i++) await reviewRun(worker.id, new Date(Date.now() - i * 10 * MIN));
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(ownerTicket);
    expect(await statusOf(ordinary.id)).toBe("queued");
    expect(await statusOf(review.id)).toBe("queued");
  });

  it("does not let an agent with no review queued pass another agent's review", async () => {
    ctx = await setup({ company: 1 });
    const builder = await ctx.agent("Builder");
    const reviewer = await ctx.agent("Reviewer");
    const author = await ctx.agent("Author");
    const work = await queuedWork(builder.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 2 * HOUR));
    const review = await queuedReview(reviewer.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - 30 * MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(review.ticketId);
    expect(await statusOf(work.id)).toBe("queued");
  });

  it("gives the waiting work its turn in a steady stream of new reviews", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const workTicket = await ctx.ticket("Own fix");
    const work = await queuedWork(worker.id, workTicket, "assigned", new Date(Date.now() - (FAIR_TURN_WAIT_MS - 2 * MIN)));
    for (let round = 1; round <= 4; round++) {
      const review = await queuedReview(worker.id, author.id, await ctx.ticket(`Review ${round}`), new Date(Date.now() - MIN));
      await ctx.scheduler.tickOnce();
      const run = await lastLaunch();
      expect(run.ticketId).toBe(round < 4 ? review.ticketId : workTicket);
      await endRunRow(run.id);
    }
    expect(await statusOf(work.id)).toBe("launched");
  });

  it("does not count a chat run among the review runs in a row", async () => {
    ctx = await setup();
    const worker = await ctx.agent("Dougal");
    const author = await ctx.agent("Author");
    const work = await queuedWork(worker.id, await ctx.ticket("Own fix"), "assigned", new Date(Date.now() - 5 * MIN));
    for (let i = 1; i <= FAIR_TURN_REVIEWS_IN_A_ROW; i++) await reviewRun(worker.id, new Date(Date.now() - i * 10 * MIN));
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: worker.id, startedAt: new Date(Date.now() - 5 * MIN), endedAt: new Date(Date.now() - 4 * MIN), outcome: "end_turn", origin: "owner_chat", purpose: "chat" });
    const review = await queuedReview(worker.id, author.id, await ctx.ticket("Review me"), new Date(Date.now() - MIN));
    await ctx.scheduler.tickOnce();
    expect(await launchedTicket()).toBe(work.ticketId);
    expect(await statusOf(review.id)).toBe("queued");
  });
});
