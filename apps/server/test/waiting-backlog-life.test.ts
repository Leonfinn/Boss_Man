// BOS-3890: a ticket that waits in Backlog with its link must live the whole life Blocked used to give it: it starts when
// its last link is taken off, wakes nobody early, and no sweep or alert reads it as work that is free or stopped.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, projects, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { judge, type Facts } from "../src/services/priority-watch.js";
import { issueRunToken } from "../src/mcp.js";
import { DROP } from "../src/services/decisions.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const { app } = built;
  const s = await app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "DELETE", url: string, payload?: unknown) => app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  // A run of the CEO's: a chat run gets the owner-chat tools, any other the run tools.
  const caller = async (purpose?: "chat") => {
    const runId = randomUUID();
    if (purpose) await db.insert(runs).values({ id: runId, companyId: company.id, agentId: ceo.id, purpose });
    const token = await issueRunToken(db, { companyId: company.id, agentId: ceo.id, runId });
    const headers = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    return async (name: string, args: Record<string, unknown>) => {
      const res = await app.inject({ method: "POST", url: "/mcp", headers, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
      const result = /^data: (.*)$/m.exec(res.body);
      const parsed = (result ? JSON.parse(result[1]!) : res.json()).result;
      return { error: !!parsed.isError, text: parsed.content[0].text as string };
    };
  };
  const call = await caller();
  /** update_ticket that must succeed: a refused call would leave a ticket "staying put" for the wrong reason. */
  const update = async (args: Record<string, unknown>) => {
    const res = await call("update_ticket", { reason: "The wait changed", ...args });
    expect(res.error, res.text).toBe(false);
    return res;
  };
  /** An unassigned ticket to wait on. */
  const blocker = async () => (await built.work.createTicket(project.id, { title: "Add the sign-in page", state: "in_progress" })).id;
  const created = async (args: Record<string, unknown>) => {
    const res = await call("create_ticket", { project: "Customer app", title: "Add rate limiting", assignee: "Engineer", size: 2, ...args });
    expect(res.error, res.text).toBe(false);
    const found = /#\/tickets\/([0-9a-f-]{36})/.exec(res.text)?.[1];
    return found ?? (await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.title, "Add rate limiting")))[0]!.id;
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const woken = async (id: string) => (await db.select({ reason: wakes.reason }).from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.agentId, worker.id)))).map((w) => w.reason);
  return { ...built, db, close, req, call, caller, update, company, ceo, project, worker, blocker, created, row, woken };
}

describe("a waiting Backlog ticket whose links are taken off (BOS-3890)", () => {
  it("starts and wakes its assignee once when update_ticket removes the last one, and reports the new version", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const id = await c.created({ waitsOn: [first] });
    expect((await c.row(id)).systemState).toBe("backlog");
    expect(await c.woken(id)).toEqual([]);
    const res = await c.update({ ticketId: id, waitsOn: { remove: [first] } });
    const after = await c.row(id);
    expect(after.systemState).toBe("ready");
    expect(await c.woken(id)).toEqual(["unblocked"]);
    expect(res.text).toContain(`(version ${after.version})`);
  });

  it("stays put while another link is open, and when one link is swapped for another", async () => {
    const c = (ctx = await setup());
    const [first, second, third] = [await c.blocker(), await c.blocker(), await c.blocker()];
    const id = await c.created({ waitsOn: [first, second] });
    await c.update({ ticketId: id, waitsOn: { remove: [first] } });
    expect((await c.row(id)).systemState).toBe("backlog");
    await c.update({ ticketId: id, waitsOn: { remove: [second], add: [third] } });
    expect((await c.row(id)).systemState).toBe("backlog");
    expect(await c.woken(id)).toEqual([]);
  });

  it("leaves a Backlog ticket that was parked on purpose, or waited on nothing open, where it is", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const parked = await c.created({ waitsOn: [first] });
    await c.db.update(tickets).set({ blockedUntil: new Date(Date.now() + 86_400_000) }).where(eq(tickets.id, parked));
    await c.update({ ticketId: parked, waitsOn: { remove: [first] } });
    expect((await c.row(parked)).systemState).toBe("backlog");
    // A finished blocker's link is not a wait, so taking it off an ordinary Backlog ticket starts nothing.
    const done = await c.blocker();
    const idle = await c.work.createTicket(c.project.id, { title: "Tidy the logs", assigneeAgentId: c.worker.id, state: "backlog" });
    await c.work.addDependency(idle.id, { ticketId: done });
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, done));
    await c.update({ ticketId: idle.id, waitsOn: { remove: [done] } });
    expect((await c.row(idle.id)).systemState).toBe("backlog");
  });

  it("starts when the owner removes the link on the Roadmap", async () => {
    const c = (ctx = await setup());
    const id = await c.created({ waitsOn: [await c.blocker()] });
    const [dep] = await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id));
    const res = await c.req("DELETE", `/api/dependencies/${dep!.id}`);
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect((await c.row(id)).systemState).toBe("ready");
    expect(await c.woken(id)).toEqual(["unblocked"]);
  });

  it("starts when a stale-blocker card is answered by dropping the wait", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const id = await c.created({ waitsOn: [first] });
    const [dep] = await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id));
    const [card] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "stale_blocker", question: "Still wait?", options: [DROP], recommendedOption: DROP, context: { type: "stale_blocker", dependencyId: dep!.id, blockedTicketId: id, blockerTicketId: first, blockerEngagementId: null } })
      .returning();
    const res = await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: DROP });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect((await c.row(id)).systemState).toBe("ready");
    expect(await c.woken(id)).toEqual(["unblocked"]);
  });

  it("starts an unstarted parent when its sub-task is moved elsewhere", async () => {
    const c = (ctx = await setup());
    const parent = await c.work.createTicket(c.project.id, { title: "Ship accounts", assigneeAgentId: c.worker.id, state: "backlog" });
    const child = await c.work.createTicket(c.project.id, { title: "Write the form", parentTicketId: parent.id });
    expect((await c.row(parent.id)).systemState).toBe("backlog");
    await c.work.updateTicket(child.id, { parentTicketId: null });
    expect((await c.row(parent.id)).systemState).toBe("ready");
  });

  it("starts an unstarted build when its check ticket, which it waited on, is moved under it", async () => {
    const c = (ctx = await setup());
    await c.db.update(projects).set({ repoUrl: "https://example.com/app.git" }).where(eq(projects.id, c.project.id));
    const build = await c.work.createTicket(c.project.id, { title: "Ship accounts", assigneeAgentId: c.worker.id, state: "backlog" });
    const check = await c.work.createTicket(c.project.id, { title: "Check accounts live", state: "backlog" });
    await c.db.update(tickets).set({ checksTicketId: build.id }).where(eq(tickets.id, check.id));
    await c.work.addDependency(build.id, { ticketId: check.id });
    await c.work.updateTicket(check.id, { parentTicketId: build.id });
    expect((await c.row(build.id)).systemState).toBe("ready");
  });
});

describe("wakes and alerts for a waiting Backlog ticket (BOS-3890)", () => {
  it("wakes nobody early when the owner's chat creates one", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const chat = await c.caller("chat");
    const res = await chat("create_ticket", { project: "Customer app", title: "Add export", assignee: "Engineer", size: 2, waitsOn: [first] });
    expect(res.error, res.text).toBe(false);
    const [t] = await c.db.select().from(tickets).where(eq(tickets.title, "Add export"));
    expect(t!.systemState).toBe("backlog");
    expect(await c.woken(t!.id)).toEqual([]);
  });

  it("wakes nobody early when one update_ticket call reassigns it and adds the link", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const t = await c.work.createTicket(c.project.id, { title: "Add export", state: "backlog" });
    await c.update({ ticketId: t.id, assignee: "Engineer", waitsOn: { add: [first] } });
    expect(await c.woken(t.id)).toEqual([]);
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "assigned")))).toHaveLength(1);
  });

  it("does not count naming the current assignee as a reassignment when a link is added", async () => {
    const c = (ctx = await setup());
    const first = await c.blocker();
    const t = await c.work.createTicket(c.project.id, { title: "Add export", assigneeAgentId: c.worker.id, state: "in_progress" });
    await c.db.delete(wakes).where(eq(wakes.ticketId, t.id));
    await c.update({ ticketId: t.id, assignee: "Engineer", waitsOn: { add: [first] } });
    expect(await c.woken(t.id)).toEqual([]);
  });

  it("is not read by the urgent-ticket watch as stopped", () => {
    const now = new Date();
    const facts: Facts = { state: "backlog", lastActiveAt: now, liveRuns: [], queuedWakes: 0, deferredWakes: [], checkJobs: [], pendingReviews: 0, openCards: 0, openWaitsOn: 1, bookedUntil: null, line: null, seatsFree: true, taken: null, capacity: null, lastRun: null, movedBack: null, left: null };
    expect(judge(facts, now)).toEqual({ underWay: ["waiting on 1 open blocker"], alarms: [] });
  });
});
