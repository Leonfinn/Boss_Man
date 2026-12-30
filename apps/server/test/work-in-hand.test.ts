// BOS-4466: one count of work in hand. A ticket counts from its first start until it is merged or done, whatever its state or
// column; every start is checked against a per-agent and a per-company limit; three kept places are for the owner's or the CEO's
// urgent or live-fix marks and the unstarted root of a wait; only the owner sets the limits and each change is recorded.
// Each test below fails on the old code (the In progress count, `urgent` as a bypass, `wip_limits` unrecorded).
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { issueRunToken } from "../src/mcp.js";
import { activity, agents, features, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { moveTicket } from "../src/services/ticket-moves.js";
import { canStartNow, DEFAULT_IN_HAND_LIMITS, readInHandLimits, workInHandCount } from "../src/services/agent-wip.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await Promise.all((ctx?.clients ?? []).map((c) => c.close().catch(() => undefined)));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH" | "PUT" | "GET", url: string, payload?: unknown, headers: Record<string, string> = { cookie }) => built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Colleague" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: unknown[] = [];
  built.runners.connect(reg.runnerId, (m) => sent.push(m) > 0);
  const [manager] = await db.insert(agents).values({ companyId: company.id, name: "Boss", role: "manager", agentKind: "claude" } as never).returning();
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return { client: c, token };
  };
  const reply = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "") as string;
  /** A ticket for `who` (the worker by default), written straight to its state: a state that starts work sets the first-start time by trigger. */
  const ticket = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: worker.id })).json() as { id: string };
    await db.update(tickets).set({ systemState: state, ...patch }).where(eq(tickets.id, t.id));
    await db.delete(wakes).where(eq(wakes.ticketId, t.id));
    return t;
  };
  /** A ticket that was started, then moved to `state` (as parking it would). */
  const parked = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = await ticket("in_progress", patch.assigneeAgentId ? { assigneeAgentId: patch.assigneeAgentId } : {});
    await db.update(tickets).set({ systemState: state, ...patch }).where(eq(tickets.id, t.id));
    return t;
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const start = (id: string) => moveTicket(db, id, "in_progress", { internal: true, overLimit: true });
  const limits = (v: { agent: number; company: number; kept: number }) => db.insert(settings).values({ key: "work_in_hand_limits", value: v }).onConflictDoUpdate({ target: settings.key, set: { value: v } });
  const count = (agentId?: string) => workInHandCount(db, { companyId: company.id, ...(agentId ? { agentId } : {}) });
  /** The agent holds the default 4: one in progress, one blocked, one in Being checked, one put back in Backlog. */
  const four = async () => [await parked("in_progress"), await parked("blocked"), await parked("review", { checkHoldAt: new Date() }), await parked("backlog")];
  return { ...built, db, close, req, cookie, company, ceo, project, worker, other, manager: manager!, mcp, clients, reply, ticket, parked, row, start, limits, count, four, sent };
}

const HELD = /^Waiting: Engineer has 4 tickets in hand \(limit 4\): (\S+-\d+, ){3}\S+-\d+; this starts when enough of them are merged, done or cancelled\.$/;

// ---------------------------------------------------------------------------------------------------------------------------------
// Criterion 1: a start is refused at the limit, whatever column the held work sits in; the ticket stays in Ready with the reason.
describe("a start is refused when the agent's work in hand is at the limit", () => {
  it("counts in progress, blocked, being checked and put-back-in-Backlog work, and refuses the fifth start", async () => {
    const c = (ctx = await setup());
    await c.four();
    // Only one of the four is In progress, so the old "2 in progress" count would have let this start.
    const t = await c.ticket("ready");
    const r = await c.start(t.id);
    expect(r.held).toMatch(HELD);
    expect(r.ticket.systemState).toBe("ready");
    expect(r.ticket.wipHeldAt).not.toBeNull();
    expect(r.ticket.stateNote).toMatch(HELD);
    expect((await c.row(t.id)).firstStartedAt).toBeNull();
  });

  it("a ticket in Backlog is held the same way (it goes to Ready, never Blocked)", async () => {
    const c = (ctx = await setup());
    await c.four();
    const t = await c.ticket("backlog");
    const r = await c.start(t.id);
    expect(r.held).toMatch(HELD);
    expect(r.ticket.systemState).toBe("ready");
  });

  it("three in hand is under the limit: the fourth starts", async () => {
    const c = (ctx = await setup());
    await c.parked("blocked");
    await c.parked("review");
    await c.parked("backlog");
    const r = await c.start((await c.ticket("ready")).id);
    expect(r.held).toBeNull();
    expect(r.ticket.systemState).toBe("in_progress");
  });

  it.each([
    ["merged", { systemState: "review", mergedAt: new Date() }],
    ["done", { systemState: "done", outcome: "completed" }],
    ["cancelled", { systemState: "done", outcome: "cancelled" }],
  ] as const)("a ticket that is %s no longer counts", async (_name, patch) => {
    const c = (ctx = await setup());
    const [first] = await c.four();
    expect(await c.count(c.worker.id)).toBe(4);
    await c.db.update(tickets).set(patch).where(eq(tickets.id, first!.id));
    expect(await c.count(c.worker.id)).toBe(3);
    expect((await c.start((await c.ticket("ready")).id)).held).toBeNull();
  });

  it("a ticket assigned to the owner is the owner's own work and does not count", async () => {
    const c = (ctx = await setup());
    const [first] = await c.four();
    await c.db.update(tickets).set({ assignedToOwner: true }).where(eq(tickets.id, first!.id));
    expect(await c.count(c.worker.id)).toBe(3);
  });

  it("the wake and the sweep do not start it, and it starts by itself once one is merged", async () => {
    const c = (ctx = await setup());
    const [first] = await c.four();
    const t = await c.ticket("ready");
    expect(await canStartNow(c.db, await c.row(t.id))).toBe(false);
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned", note: "Please start." });
    await c.scheduler.tick();
    // The run is told why, and is not sent to work it cannot reach from this ticket's folder.
    const told = JSON.stringify(c.sent);
    expect(told).toContain("so it stays in Ready and starts by itself when there is room. (Not started.)");
    expect(told).not.toContain("landing work already in hand");
    await c.sweeps.run();
    await c.scheduler.tick();
    expect((await c.row(t.id)).systemState).toBe("ready");
    expect((await c.start(t.id)).held).toMatch(HELD);
    await c.db.update(tickets).set({ systemState: "done", mergedAt: new Date() }).where(eq(tickets.id, first!.id));
    // The refused run has ended (the agent carried on with other work); a new pass starts the ticket with nobody pressing anything.
    await c.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.agentId, c.worker.id));
    await c.db.delete(wakes); // wakes queued by the setup's own review moves are not what this test is about
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: t.id, reason: "assigned", note: "Please start." });
    await c.scheduler.tick();
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    expect((await c.row(t.id)).wipHeldAt).toBeNull();
  });

  it("work already started is never refused: back from review, or put back in Ready, it carries on over the limit", async () => {
    const c = (ctx = await setup());
    const [, , review] = await c.four();
    expect((await moveTicket(c.db, review!.id, "in_progress", { internal: true })).ticket.systemState).toBe("in_progress");
    const back = await c.parked("ready");
    expect((await c.start(back.id)).held).toBeNull();
  });

  it("the company limit stops ordinary starts 3 short of it", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 50, company: 5, kept: 2 });
    for (let i = 0; i < 3; i++) await c.parked("blocked", { assigneeAgentId: i % 2 ? c.other.id : c.worker.id });
    const r = await c.start((await c.ticket("ready")).id);
    expect(r.held).toBe("Waiting: the company has 3 tickets in hand (limit 5, with the last 2 places kept for work the owner or the CEO marks urgent, for a failing check on the main branch, a failed update or a leaked secret, and for tickets that started work is waiting on); this starts when enough of them are merged, done or cancelled.");
    expect(r.ticket.systemState).toBe("ready");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Criterion 2: the 3 kept places.
describe("the kept places", () => {
  it("an urgent ticket the owner marked starts as the agent's fifth, and a second one is refused", async () => {
    const c = (ctx = await setup());
    await c.four();
    const t = await c.ticket("ready");
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true })).statusCode).toBe(200);
    expect((await c.row(t.id)).keptMarkBy).toBe("owner");
    const r = await c.start(t.id);
    expect(r.held).toBeNull();
    expect(r.ticket.systemState).toBe("in_progress");
    expect(r.urgentOver).toBe(true);
    const next = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${next.id}`, { urgent: true });
    expect((await c.start(next.id)).held).toMatch(/^Waiting: Engineer has 5 tickets in hand \(limit 4, plus one kept place, which is taken\): (\S+-\d+, ){4}\S+-\d+; this starts when the kept place is free again, or when enough of them are merged, done or cancelled\.$/);
  });

  it("an urgent mark and a live-fix mark from the CEO's tools take a kept place", async () => {
    const c = (ctx = await setup());
    await c.four();
    const ceo = (await c.mcp(c.ceo.id)).client;
    const a = await c.ticket("ready");
    const outA = c.reply(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: a.id, urgent: true, reason: "owner asked" } }));
    expect(outA).toContain("updated");
    expect((await c.row(a.id)).keptMarkBy).toBe("ceo");
    expect((await c.start(a.id)).held).toBeNull();
    // The second one: a live fix, by the CEO.
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await c.db.update(tickets).set({ systemState: "done", mergedAt: new Date() }).where(eq(tickets.id, a.id)); // frees the fifth place
    const b = await c.ticket("ready");
    c.reply(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: b.id, fixesLive: "server freezes as memory climbs", reason: "live fault" } }));
    expect((await c.row(b.id)).keptMarkBy).toBe("ceo");
    expect((await c.start(b.id)).held).toBeNull();
  });

  it("an agent's own live-fix mark and a manager's urgent mark take no kept place; an agent's note never takes the owner's away", async () => {
    const c = (ctx = await setup());
    await c.four();
    // The assignee marks its own ticket as fixing a live fault, through its own tool.
    const own = await c.ticket("ready");
    const mine = (await c.mcp(c.worker.id)).client;
    c.reply(await mine.callTool({ name: "set_ticket_state", arguments: { ticketId: own.id, state: "ready", fixesLive: "checkout is down", summary: "this one is urgent" } }));
    expect((await c.row(own.id)).fixesLive).toBe("checkout is down");
    expect((await c.row(own.id)).keptMarkBy).toBeNull();
    expect((await c.start(own.id)).held).toMatch(HELD);
    // A manager marks a ticket urgent (allowed for the quota hold, no kept place).
    const byManager = await c.ticket("ready");
    await c.work.updateTicket(byManager.id, { byAgentId: c.manager.id, urgent: true });
    expect((await c.row(byManager.id)).urgent).toBe(true);
    expect((await c.row(byManager.id)).keptMarkBy).toBeNull();
    expect((await c.start(byManager.id)).held).toMatch(HELD);
    // The owner's only mark is a live-fix text and an agent removes it: nothing is left to rest a kept place on.
    const removed = await c.ticket("ready");
    await c.work.updateTicket(removed.id, { markedByOwner: true, fixesLive: "sign-in is down" });
    expect((await c.row(removed.id)).keptMarkBy).toBe("owner");
    await c.work.updateTicket(removed.id, { byAgentId: c.worker.id, fixesLive: "" });
    expect((await c.row(removed.id)).keptMarkBy).toBeNull();
    expect((await c.start(removed.id)).held).toMatch(HELD);
    // The owner marks it urgent, then an agent writes a live-fix text on it: the owner's mark stands.
    const noted = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${noted.id}`, { urgent: true });
    await c.work.updateTicket(noted.id, { byAgentId: c.worker.id, fixesLive: "checkout is down for everyone" });
    expect(await c.row(noted.id)).toMatchObject({ urgent: true, keptMarkBy: "owner" });
    expect((await c.start(noted.id)).held).toBeNull();
    expect((await c.row(noted.id)).keptPlace).toBe(true);
    // The place is given back when the ticket is done.
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, noted.id));
    expect((await c.row(noted.id)).keptPlace).toBe(false);
  });

  it("clearing the mark clears the kept mark, and a kept mark with nothing to rest on passes nothing", async () => {
    const c = (ctx = await setup());
    await c.four();
    const t = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
    expect((await c.row(t.id)).keptMarkBy).toBe("owner");
    await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: false });
    expect(await c.row(t.id)).toMatchObject({ urgent: false, keptMarkBy: null, keptMarkAt: null });
    // A write that only sets the column by hand, with no mark behind it, is cleared by the database.
    await c.db.update(tickets).set({ keptMarkBy: "owner", keptMarkAt: new Date() }).where(eq(tickets.id, t.id));
    expect((await c.row(t.id)).keptMarkBy).toBeNull();
    expect((await c.start(t.id)).held).toMatch(HELD);
  });

  it("a write with no stamp that takes away or changes what the mark rests on loses it in the database; one that only adds keeps it", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
    // Some writer that forgot the helper adds a live-fix text, then takes urgent off and puts it back.
    await c.db.update(tickets).set({ fixesLive: "a new claim" }).where(eq(tickets.id, t.id));
    expect(await c.row(t.id)).toMatchObject({ urgent: true, keptMarkBy: "owner" });
    await c.db.update(tickets).set({ urgent: false }).where(eq(tickets.id, t.id));
    await c.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, t.id));
    expect(await c.row(t.id)).toMatchObject({ urgent: true, keptMarkBy: null });
    const live = await c.ticket("ready");
    await c.work.updateTicket(live.id, { markedByOwner: true, fixesLive: "sign-in is down" });
    await c.db.update(tickets).set({ fixesLive: "another claim" }).where(eq(tickets.id, live.id));
    expect(await c.row(live.id)).toMatchObject({ keptMarkBy: null });
  });

  it("a mark switched on and then off leaves nothing behind, whoever set it and whatever an agent added", async () => {
    const c = (ctx = await setup());
    await c.four();
    const owners = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${owners.id}`, { urgent: true });
    await c.work.updateTicket(owners.id, { byAgentId: c.worker.id, fixesLive: "checkout is down" });
    await c.req("PATCH", `/api/tickets/${owners.id}`, { urgent: false });
    expect(await c.row(owners.id)).toMatchObject({ keptMarkBy: null, keptMarkAt: null });
    expect((await c.start(owners.id)).held).toMatch(HELD);
    const ceo = (await c.mcp(c.ceo.id)).client;
    const t = await c.ticket("ready");
    const update = async (patch: Record<string, unknown>) => c.reply(await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, reason: "owner asked", ...patch } }));
    for (const [on, off] of [[{ urgent: true }, { urgent: false }], [{ fixesLive: "sign-in is down" }, { fixesLive: "" }]] as const) {
      await update(on);
      expect((await c.row(t.id)).keptMarkBy, JSON.stringify(on)).toBe("ceo");
      await update(off);
      expect((await c.row(t.id)).keptMarkBy, JSON.stringify(off)).toBeNull();
    }
    expect((await c.start(t.id)).held).toMatch(HELD);
  });

  it("a ticket an agent files in the owner's Priority 1 feature carries the owner's mark", async () => {
    const c = (ctx = await setup());
    await c.four();
    const [f] = await c.db.insert(features).values({ companyId: c.company.id, title: "Sign-in" }).returning();
    expect((await c.req("PUT", `/api/features/${f!.id}/priority-one`, { on: true })).statusCode).toBe(200);
    const made = await c.work.createTicket(c.project.id, { title: "Part of it", assigneeAgentId: c.worker.id, featureId: f!.id, createdByAgentId: c.worker.id, state: "ready" });
    expect(await c.row(made.id)).toMatchObject({ urgent: true, keptMarkBy: "owner" });
    expect((await c.start(made.id)).held).toBeNull();
  });

  it("a company already over its limit (switch-on day) still gives the kept places, and pauses every other start", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 50, company: 5, kept: 2 });
    for (let i = 0; i < 7; i++) await c.parked("blocked");
    const marked = async () => {
      const t = await c.ticket("ready");
      await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
      return t;
    };
    expect((await c.start((await c.ticket("ready")).id)).held).toMatch(/the company has 7 tickets in hand \(limit 5, with the last 2 places kept/);
    for (const t of [await marked(), await marked()]) {
      expect((await c.start(t.id)).held).toBeNull();
      expect((await c.row(t.id)).keptPlace).toBe(true);
    }
    expect((await c.start((await marked()).id)).held).toMatch(/the company has 9 tickets in hand \(limit 5, and all 2 kept places are taken\); this starts when a kept place is free again, or when enough of them are merged, done or cancelled\./);
  });

  it("with 60 in hand against 40, one kept start of each kind goes through, the fourth is refused and an ordinary start waits", async () => {
    const c = (ctx = await setup());
    const parked = [];
    for (let i = 0; i < 60; i++) parked.push(await c.parked("blocked", { assigneeAgentId: c.other.id }));
    const owners = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${owners.id}`, { urgent: true });
    const ceos = await c.ticket("ready");
    await (await c.mcp(c.ceo.id)).client.callTool({ name: "update_ticket", arguments: { ticketId: ceos.id, urgent: true, reason: "owner asked" } });
    const root = await c.ticket("ready");
    await c.db.insert(ticketDependencies).values({ blockedTicketId: parked[0]!.id, blockerTicketId: root.id, until: "done" });
    const mainRed = await c.work.createTicket(c.project.id, { title: "Main CI is red", assigneeAgentId: c.worker.id, urgent: true, keptBySystem: true, state: "ready" });
    expect((await c.start((await c.ticket("ready")).id)).held).toMatch(/the company has 60 tickets in hand \(limit 40, with the last 3 places kept/);
    for (const t of [owners, ceos, root]) {
      expect((await c.start(t.id)).held).toBeNull();
      expect((await c.row(t.id)).keptPlace).toBe(true);
      await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, t.id));
    }
    expect((await c.start(mainRed.id)).held).toMatch(/the company has 63 tickets in hand \(limit 40, and all 3 kept places are taken\)/);
    // Clearing a mark after the start does not give its place back.
    await c.req("PATCH", `/api/tickets/${owners.id}`, { urgent: false });
    expect(await c.row(owners.id)).toMatchObject({ keptMarkBy: null, keptPlace: true });
    expect((await c.start(mainRed.id)).held).toMatch(/all 3 kept places are taken/);
    // A merge frees a kept place, and the fourth goes through.
    await c.db.update(tickets).set({ mergedAt: new Date() }).where(eq(tickets.id, owners.id));
    expect((await c.start(mainRed.id)).held).toBeNull();
  });

  it("an agent cannot get round it with its own tool: Ready to Blocked to In progress is held, and Ready straight to Review is refused", async () => {
    const c = (ctx = await setup());
    await c.four();
    const mine = (await c.mcp(c.worker.id)).client;
    const t = await c.ticket("ready");
    const move = async (args: Record<string, unknown>) => c.reply(await mine.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, ...args } }));
    await move({ state: "blocked", summary: "waiting on a date", blocked_until: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await c.row(t.id)).systemState).toBe("blocked");
    expect(await move({ state: "in_progress" })).toContain("did not start: Waiting: Engineer has 4 tickets in hand (limit 4)");
    expect(await c.row(t.id)).toMatchObject({ systemState: "ready", firstStartedAt: null });
    expect(await move({ state: "review", summary: "finished" })).toContain("Engineer has 4 tickets in hand (limit 4)");
    expect(await c.row(t.id)).toMatchObject({ systemState: "ready", firstStartedAt: null });
  });

  it("a ticket with no assignee is held by the company's limit", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 50, company: 2, kept: 0 });
    for (let i = 0; i < 2; i++) await c.parked("blocked");
    const t = await c.ticket("ready", { assigneeAgentId: null });
    expect((await c.start(t.id)).held).toMatch(/the company has 2 tickets in hand \(limit 2\)/);
    expect((await c.row(t.id)).systemState).toBe("ready");
  });

  it("the update keeps the mark of open tickets marked before it: the owner's, the CEO's and Boss Man's, never an agent's or a manager's", async () => {
    const c = (ctx = await setup());
    const ceo = (await c.mcp(c.ceo.id)).client;
    const mine = (await c.mcp(c.worker.id)).client;
    const boss = (await c.mcp(c.manager.id)).client;
    const owners = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${owners.id}`, { urgent: true });
    const ceoUrgent = await c.ticket("ready");
    await ceo.callTool({ name: "update_ticket", arguments: { ticketId: ceoUrgent.id, urgent: true, reason: "owner asked" } });
    const ceoLive = await c.ticket("ready");
    await ceo.callTool({ name: "update_ticket", arguments: { ticketId: ceoLive.id, fixesLive: "login is down", reason: "live fault" } });
    // Before this update no ticket carried the mark: Boss Man's history line is what says it opened one for main failing.
    const system = await c.work.createTicket(c.project.id, { title: "Main CI is red", assigneeAgentId: c.worker.id, urgent: true, state: "ready" });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: system.id, kind: "main_ci_failure", summary: "Opened for a failing step on main" });
    const otherOwn = await c.work.createTicket(c.project.id, { title: "Leaked secret", assigneeAgentId: c.worker.id, urgent: true, state: "ready" });
    const ownLive = await c.ticket("ready");
    await mine.callTool({ name: "set_ticket_state", arguments: { ticketId: ownLive.id, state: "ready", fixesLive: "checkout is down", summary: "this one is urgent" } });
    const managers = await c.ticket("ready");
    await boss.callTool({ name: "update_ticket", arguments: { ticketId: managers.id, urgent: true, reason: "needed soon" } });
    expect((await c.row(managers.id)).urgent).toBe(true);
    const drizzle = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
    const sqlText = readFileSync(join(drizzle, readdirSync(drizzle).find((f) => f.endsWith("_work_in_hand.sql"))!), "utf8");
    const backfill = sqlText.slice(sqlText.indexOf("-- Marks made before this update"), sqlText.indexOf("CREATE FUNCTION"));
    expect(backfill).toContain("UPDATE \"tickets\" k SET");
    await c.db.execute(sql.raw("UPDATE tickets SET kept_mark_by = NULL, kept_mark_at = NULL"));
    await c.db.execute(sql.raw(backfill));
    const by = async (id: string) => (await c.row(id)).keptMarkBy;
    expect([await by(owners.id), await by(ceoUrgent.id), await by(ceoLive.id), await by(system.id), await by(otherOwn.id), await by(ownLive.id), await by(managers.id)]).toEqual(["owner", "ceo", "ceo", "system", null, null, null]);
  });

  describe("the unstarted root of a wait", () => {
    const waits = async (c: Awaited<ReturnType<typeof setup>>, root: { id: string }, waiter: { id: string }) =>
      c.db.insert(ticketDependencies).values({ blockedTicketId: waiter.id, blockerTicketId: root.id, until: "done" });

    it("may start as the agent's fifth, and only one", async () => {
      const c = (ctx = await setup());
      const [, blocked] = await c.four();
      const root = await c.ticket("ready");
      await waits(c, root, blocked!);
      const r = await c.start(root.id);
      expect(r.held).toBeNull();
      expect(r.ticket.systemState).toBe("in_progress");
      // The agent is now at 5: a second root is the sixth.
      const second = await c.ticket("ready");
      await waits(c, second, blocked!);
      expect((await c.start(second.id)).held).toMatch(/has 5 tickets in hand \(limit 4, plus one kept place/);
    });

    it("is the root through a chain: started work waits on a ticket that waits on it", async () => {
      const c = (ctx = await setup());
      const [, blocked] = await c.four();
      const root = await c.ticket("ready");
      const middle = await c.ticket("backlog", { assigneeAgentId: c.other.id });
      await waits(c, middle, blocked!);
      await waits(c, root, middle);
      expect((await c.start(root.id)).held).toBeNull();
    });

    it("does not pass the in-progress limit", async () => {
      const c = (ctx = await setup());
      await c.parked("in_progress");
      await c.parked("in_progress");
      const blocked = await c.parked("blocked");
      await c.parked("blocked");
      const root = await c.ticket("ready");
      await waits(c, root, blocked);
      expect((await c.start(root.id)).held).toMatch(/at the limit of 2 in-progress tickets/);
    });

    it("is not a root when it waits on something itself", async () => {
      const c = (ctx = await setup());
      const [, blocked] = await c.four();
      const root = await c.ticket("ready");
      const below = await c.ticket("ready", { assigneeAgentId: c.other.id });
      await waits(c, root, blocked!);
      await waits(c, below, root); // root itself waits on `below`, which is not done
      expect((await c.start(root.id)).held).toMatch(HELD);
    });

    it("is not a root once the ticket that waited on it has finished, or when nothing started waits on it", async () => {
      const c = (ctx = await setup());
      const [, blocked] = await c.four();
      const root = await c.ticket("ready");
      await waits(c, root, blocked!);
      await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, blocked!.id));
      // The four are three now, so make it four again to test the refusal itself.
      await c.parked("blocked");
      expect(await c.count(c.worker.id)).toBe(4);
      expect((await c.start(root.id)).held).toMatch(HELD);
      // A waiter that never started does not make a root either.
      const idle = await c.ticket("backlog");
      const root2 = await c.ticket("ready");
      await waits(c, root2, idle);
      expect((await c.start(root2.id)).held).toMatch(HELD);
    });

    it("a ticket that has been started before is never the 'unstarted root'", async () => {
      const c = (ctx = await setup());
      const [, blocked] = await c.four();
      const root = await c.parked("ready"); // already started once: finishing work, never held at all
      await waits(c, root, blocked!);
      expect((await c.start(root.id)).held).toBeNull();
    });
  });

  it("the company stops ordinary starts at 3 short of its limit, kept starts at the limit, and a kept start past it waits", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 50, company: 5, kept: 2 });
    for (let i = 0; i < 3; i++) await c.parked("blocked");
    const marked = async () => {
      const t = await c.ticket("ready");
      await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
      return t;
    };
    const plain = await c.ticket("ready");
    expect((await c.start(plain.id)).held).toMatch(/the company has 3 tickets in hand \(limit 5, with the last 2 places kept/);
    const k1 = await marked();
    expect((await c.start(k1.id)).held).toBeNull(); // 4th, a kept place
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, k1.id));
    const k2 = await marked();
    expect((await c.start(k2.id)).held).toBeNull(); // 5th, the last kept place
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, k2.id));
    const k3 = await marked();
    const r = await c.start(k3.id);
    expect(r.held).toMatch(/the company has 5 tickets in hand \(limit 5, and all 2 kept places are taken\)/);
    expect(r.ticket.systemState).toBe("ready");
  });

  it("an agent going past its own limit uses one of the company's kept places, even while the company has room", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 4, company: 40, kept: 1 });
    await c.four();
    for (let i = 0; i < 4; i++) await c.parked("blocked", { assigneeAgentId: c.other.id });
    const marked = async (assigneeAgentId: string) => {
      const t = await c.ticket("ready", { assigneeAgentId });
      await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
      return t;
    };
    expect((await c.start((await marked(c.worker.id)).id)).held).toBeNull();
    const second = await marked(c.other.id);
    expect((await c.start(second.id)).held).toMatch(/^Waiting: Colleague has 4 tickets in hand \(limit 4, and the company's one kept place is taken\): (\S+-\d+, ){3}\S+-\d+; this starts when the kept place is free again, or when enough of them are merged, done or cancelled\.$/);
    // With no kept places there is none to take, and none to name.
    await c.limits({ agent: 4, company: 40, kept: 0 });
    expect((await c.start(second.id)).held).toMatch(/^Waiting: Colleague has 4 tickets in hand \(limit 4\): (\S+-\d+, ){3}\S+-\d+; this starts when enough of them are merged/);
  });

  it("with one ticket in hand, the note says the company's kept places coming free also starts it", async () => {
    const c = (ctx = await setup());
    await c.parked("blocked");
    const takePlace = () => c.parked("blocked", { assigneeAgentId: c.other.id, keptPlace: true });
    await takePlace();
    const t = await c.ticket("ready");
    await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
    await c.limits({ agent: 1, company: 40, kept: 1 });
    expect((await c.start(t.id)).held).toMatch(/^Waiting: Engineer has 1 ticket in hand \(limit 1, and the company's one kept place is taken\): \S+-\d+; this starts when the kept place is free again, or when that ticket is merged, done or cancelled\.$/);
    await takePlace();
    await takePlace();
    await c.limits({ agent: 1, company: 40, kept: 3 });
    expect((await c.start(t.id)).held).toMatch(/^Waiting: Engineer has 1 ticket in hand \(limit 1, and all 3 of the company's kept places are taken\): \S+-\d+; this starts when a kept place is free again, or when that ticket is merged, done or cancelled\.$/);
  });

  it("two starts at the same moment do not both take the last place", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 4, company: 5, kept: 1 });
    for (let i = 0; i < 3; i++) await c.parked("blocked");
    const a = await c.ticket("ready");
    const b = await c.ticket("ready", { assigneeAgentId: c.other.id });
    const results = await Promise.all([c.start(a.id), c.start(b.id)]);
    expect(results.filter((r) => r.held)).toHaveLength(1);
    expect(await c.count()).toBe(4);
  });

  it("two starts at the same moment do not both take the agent's last place", async () => {
    const c = (ctx = await setup());
    for (let i = 0; i < 3; i++) await c.parked("blocked");
    const a = await c.ticket("ready");
    const b = await c.ticket("ready");
    const results = await Promise.all([c.start(a.id), c.start(b.id)]);
    expect(results.filter((r) => r.held)).toHaveLength(1);
    expect(await c.count(c.worker.id)).toBe(4);
  });

  it("two marked tickets started at the same moment do not both take the last kept place", async () => {
    const c = (ctx = await setup());
    await c.limits({ agent: 4, company: 40, kept: 1 });
    await c.four();
    for (let i = 0; i < 4; i++) await c.parked("blocked", { assigneeAgentId: c.other.id });
    const marked = async (assigneeAgentId: string) => {
      const t = await c.ticket("ready", { assigneeAgentId });
      await c.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
      return t;
    };
    const a = await marked(c.worker.id);
    const b = await marked(c.other.id);
    const results = await Promise.all([c.start(a.id), c.start(b.id)]);
    expect(results.filter((r) => r.held)).toHaveLength(1);
    expect(await c.count()).toBe(9);
  });

  it("the ticket Boss Man opens because main is failing takes a kept place; its other urgent tickets do not", async () => {
    const c = (ctx = await setup());
    await c.four();
    const other = await c.work.createTicket(c.project.id, { title: "Main CI is red", assigneeAgentId: c.worker.id, urgent: true, state: "ready" });
    expect((await c.row(other.id)).keptMarkBy).toBeNull();
    expect((await c.start(other.id)).held).toMatch(HELD);
    const made = await c.work.createTicket(c.project.id, { title: "Main CI is red", assigneeAgentId: c.worker.id, urgent: true, keptBySystem: true, state: "ready" });
    expect((await c.row(made.id)).keptMarkBy).toBe("system");
    expect((await c.start(made.id)).held).toBeNull();
  });

  it("an agent cannot get Boss Man's own mark, by a tool argument or as the ticket's maker", async () => {
    const c = (ctx = await setup());
    const asMaker = await c.work.createTicket(c.project.id, { title: "Main CI is red", assigneeAgentId: c.worker.id, urgent: true, keptBySystem: true, createdByAgentId: c.worker.id, state: "ready" });
    expect((await c.row(asMaker.id)).keptMarkBy).toBeNull();
    const mine = (await c.mcp(c.worker.id)).client;
    await mine.callTool({ name: "create_ticket", arguments: { title: "Fix billing", description: "It is down.", size: 1, fixesLive: "billing is down", keptBySystem: true, keptMarkBy: "system", project: "Customer app" } });
    const made = await c.db.select().from(tickets).where(eq(tickets.title, "Fix billing"));
    expect(made.map((t) => t.keptMarkBy)).not.toContain("system");
  });

  it("an agent creating a ticket with its own live-fix text takes no kept place; the CEO creating one does", async () => {
    const c = (ctx = await setup());
    await c.four();
    const mine = (await c.mcp(c.worker.id)).client;
    const out = c.reply(await mine.callTool({ name: "create_ticket", arguments: { title: "Fix checkout", description: "It is down.", size: 1, fixesLive: "checkout is down", project: "Customer app" } }));
    const id = /([0-9a-f]{8}-[0-9a-f-]{27})/.exec(out)?.[1];
    expect(id, out).toBeTruthy();
    expect((await c.row(id!)).keptMarkBy).toBeNull();
    const ceo = (await c.mcp(c.ceo.id)).client;
    const out2 = c.reply(await ceo.callTool({ name: "create_ticket", arguments: { title: "Fix login", description: "It is down.", assignee: "Engineer", size: 1, fixesLive: "login is down", project: "Customer app" } }));
    const id2 = /([0-9a-f]{8}-[0-9a-f-]{27})/.exec(out2)?.[1];
    expect(id2, out2).toBeTruthy();
    expect((await c.row(id2!)).keptMarkBy).toBe("ceo");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The twelve ways round (design section 3): none of them lowers the count.
describe("the ways round the old limit leave the count where it was", () => {
  it("move to Blocked, held before review, wait in Review, put back to Backlog, a plan waiting, a no-code ticket", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("in_progress", { noCode: true });
    const before = await c.count(c.worker.id);
    for (const state of ["blocked", "review", "backlog", "ready", "in_progress", "review"] as const) {
      await moveTicket(c.db, t.id, state, { internal: true, overLimit: true, ...(state === "review" ? { fields: { checkHoldAt: new Date() } } : {}) });
      expect(await c.count(c.worker.id), `after a move to ${state}`).toBe(before);
    }
    // Passed, held, "Being checked" and the merge queue are states of review: they count until the merge.
    await c.db.update(tickets).set({ pullRequestNote: "waits for BOS-1", planFirst: true, plan: "a plan", planApprovedAt: null }).where(eq(tickets.id, t.id));
    expect(await c.count(c.worker.id)).toBe(before);
  });

  it("an urgent or live-fix mark the agent wrote itself", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("in_progress");
    const before = await c.count(c.worker.id);
    await c.work.updateTicket(t.id, { byAgentId: c.worker.id, fixesLive: "everything is down" });
    expect(await c.count(c.worker.id)).toBe(before);
    expect((await c.row(t.id)).keptMarkBy).toBeNull();
  });

  it("assign it to the CEO, or hand it to another agent: it counts for whoever holds it, and for the company throughout", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("in_progress");
    await c.parked("blocked");
    const company = await c.count();
    await c.work.updateTicket(t.id, { assigneeAgentId: c.ceo.id });
    expect(await c.count(c.ceo.id)).toBe(1);
    expect(await c.count()).toBe(company);
    await c.work.updateTicket(t.id, { assigneeAgentId: c.other.id });
    expect(await c.count(c.other.id)).toBe(1);
    expect(await c.count()).toBe(company);
  });

  it("split it into sub-tasks: each sub-task counts and the parent still counts", async () => {
    const c = (ctx = await setup());
    const parent = await c.ticket("in_progress");
    const before = await c.count(c.worker.id);
    const kid = await c.work.createTicket(c.project.id, { title: "Part one", assigneeAgentId: c.worker.id, parentTicketId: parent.id, state: "in_progress" });
    expect((await c.row(kid.id)).firstStartedAt).not.toBeNull();
    // The parent waits on its sub-task, so it goes to Blocked: it still counts, beside the sub-task.
    expect((await c.row(parent.id)).systemState).toBe("blocked");
    expect(await c.count(c.worker.id)).toBe(before + 1);
  });

  it("cancel it and open a copy: the copy starts from nothing and waits its turn", async () => {
    const c = (ctx = await setup());
    await c.four();
    const copy = await c.ticket("ready");
    expect((await c.row(copy.id)).firstStartedAt).toBeNull();
    expect((await c.start(copy.id)).held).toMatch(HELD);
    // Cancelling one frees a place (the daily record lists cancels); the copy then takes it, so the count is the same four.
    const [first] = await c.db.select().from(tickets).where(and(eq(tickets.assigneeAgentId, c.worker.id), eq(tickets.systemState, "in_progress"))).limit(1);
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, first!.id));
    expect((await c.start(copy.id)).held).toBeNull();
    expect(await c.count(c.worker.id)).toBe(4);
  });

  it("a ticket put back after done starts again: cancelling and reopening the same ticket is not a way round", async () => {
    const c = (ctx = await setup());
    const [first] = await c.four();
    await c.db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, first!.id));
    // Three in hand; the reopened ticket is new work, counted from its next start, and held when the agent is full again.
    await c.parked("blocked");
    await c.db.update(tickets).set({ systemState: "ready", outcome: null }).where(eq(tickets.id, first!.id));
    expect((await c.row(first!.id)).firstStartedAt).toBeNull();
    expect((await c.start(first!.id)).held).toMatch(HELD);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Criterion 3: only the owner sets the limits, and each change is recorded.
describe("the limits are the owner's", () => {
  it("start at 4 per agent, 40 for the company and 3 kept places", async () => {
    const c = (ctx = await setup());
    expect(await readInHandLimits(c.db)).toEqual({ agent: 4, company: 40, kept: 3 });
    expect(DEFAULT_IN_HAND_LIMITS).toEqual({ agent: 4, company: 40, kept: 3 });
    expect((await c.req("GET", "/api/work-in-hand-limits")).json()).toMatchObject({ agent: 4, company: 40, kept: 3 });
  });

  it("an agent's run token is refused, and so is a request with no session", async () => {
    const c = (ctx = await setup());
    const { token } = await c.mcp(c.ceo.id);
    for (const headers of [{ authorization: `Bearer ${token}` }, {} as Record<string, string>]) {
      const r = await c.req("PUT", "/api/work-in-hand-limits", { agent: 50, company: 1000, kept: 3 }, headers);
      expect([401, 403]).toContain(r.statusCode);
    }
    expect(await readInHandLimits(c.db)).toEqual({ agent: 4, company: 40, kept: 3 });
    expect(await c.db.select().from(settings).where(eq(settings.key, "work_in_hand_limits"))).toHaveLength(0);
  });

  it("an owner change is saved, the new limit applies at once, and each change leaves a line with before and after", async () => {
    const c = (ctx = await setup());
    await c.four();
    const t = await c.ticket("ready");
    expect((await c.start(t.id)).held).toMatch(HELD);
    const put = await c.req("PUT", "/api/work-in-hand-limits", { agent: 6, company: 40, kept: 3 });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ agent: 6, company: 40, kept: 3 });
    expect((await c.start(t.id)).held).toBeNull();
    const lines = await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "settings")));
    const line = lines.find((l) => l.summary.startsWith("Owner changed the limits on work in hand"));
    expect(line?.summary).toBe("Owner changed the limits on work in hand: per agent 4 -> 6");
    expect(line?.detail).toEqual({ before: { agent: 4, company: 40, kept: 3 }, after: { agent: 6, company: 40, kept: 3 } });
    // Saving the same numbers again changes nothing and writes no second line.
    await c.req("PUT", "/api/work-in-hand-limits", { agent: 6, company: 40, kept: 3 });
    expect((await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "settings")))).filter((l) => l.summary.startsWith("Owner changed the limits on work in hand"))).toHaveLength(1);
  });

  it("refuses a limit that does not fit: kept above the company, a per-agent limit below the in-progress limit, no limit at all", async () => {
    const c = (ctx = await setup());
    const full = await c.req("PUT", "/api/work-in-hand-limits", { agent: 4, company: 3, kept: 3 });
    expect([full.statusCode, full.json().message]).toEqual([400, "The company's limit must be more than its 3 kept places, or no ordinary ticket could start."]);
    const one = await c.req("PUT", "/api/work-in-hand-limits", { agent: 4, company: 1, kept: 1 });
    expect([one.statusCode, one.json().message]).toEqual([400, "The company's limit must be more than its one kept place, or no ordinary ticket could start."]);
    for (const bad of [{ agent: 4, company: 10, kept: 11 },{ agent: 1, company: 40, kept: 3 }, { agent: null, company: 40, kept: 3 }, { agent: 4, company: 40 }, { agent: 4, company: 40, kept: 3, extra: 1 }]) {
      expect((await c.req("PUT", "/api/work-in-hand-limits", bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(await c.db.select().from(settings).where(eq(settings.key, "work_in_hand_limits"))).toHaveLength(0);
  });

  it("with nothing saved, the limit per agent is never below an in-progress limit the owner had raised", async () => {
    const c = (ctx = await setup());
    expect((await c.req("PUT", "/api/wip-limits", { agent: 6, company: null })).statusCode).toBe(200);
    expect(await readInHandLimits(c.db)).toEqual({ agent: 6, company: 40, kept: 3 });
  });

  it("a bad stored value never loosens the limit: the defaults apply", async () => {
    const c = (ctx = await setup());
    for (const value of [{ agent: 0, company: 40, kept: 3 }, { agent: 4, company: 3, kept: 5 }, { agent: "9", company: 40, kept: 3 }, [], "no limit"]) {
      await c.db.insert(settings).values({ key: "work_in_hand_limits", value: value as never }).onConflictDoUpdate({ target: settings.key, set: { value: value as never } });
      expect(await readInHandLimits(c.db)).toEqual({ agent: 4, company: 40, kept: 3 });
    }
  });

  it("the in-progress limit's change is recorded too", async () => {
    const c = (ctx = await setup());
    expect((await c.req("PUT", "/api/wip-limits", { agent: 3, company: null })).statusCode).toBe(200);
    const lines = (await c.db.select().from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "settings")))).map((l) => l.summary);
    expect(lines).toContain("Owner changed the limits on tickets in progress: in progress per agent 2 -> 3");
  });

  it("no agent tool, runner route or other file writes the limit: the only writer is the owner's route", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".ts")) files.push(join(dir, e.name));
      }
    };
    walk(src);
    const mentions = files.filter((f) => /work_in_hand_limits|WORK_IN_HAND_KEY/.test(readFileSync(f, "utf8"))).map((f) => f.slice(src.length + 1)).sort();
    // agent-wip.ts defines the key and reads it; the owner's route writes it; company-settings-read.ts only reads it through readInHandLimits.
    expect(mentions).toEqual(["routes/settings-limits.ts", "services/agent-wip.ts"]);
    const writes = files.filter((f) => /\.insert\(settings\)[^;]*WORK_IN_HAND_KEY|WORK_IN_HAND_KEY[^;]*\.onConflictDoUpdate/.test(readFileSync(f, "utf8"))).map((f) => f.slice(src.length + 1));
    expect(writes).toEqual(["routes/settings-limits.ts"]);
  });

  it("the CEO can read the limits (company_settings) but the tool has no way to write them", async () => {
    const c = (ctx = await setup());
    const ceo = (await c.mcp(c.ceo.id)).client;
    const out = c.reply(await ceo.callTool({ name: "company_settings", arguments: { action: "read" } }));
    expect(out).toContain("Work in hand limits (set by the owner only)");
    expect(out).not.toContain("whileMergesWait");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The database part: the first-start time is the trigger's, never the caller's.
describe("the first-start time", () => {
  it("is set when a ticket first reaches In progress or goes straight to Review, whichever write does it, and never moves", async () => {
    const c = (ctx = await setup());
    const a = await c.ticket("ready");
    expect((await c.row(a.id)).firstStartedAt).toBeNull();
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    const first = (await c.row(a.id)).firstStartedAt;
    expect(first).not.toBeNull();
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await c.db.update(tickets).set({ systemState: "backlog" }).where(eq(tickets.id, a.id));
    expect((await c.row(a.id)).firstStartedAt).toEqual(first);
    const b = await c.ticket("review");
    expect((await c.row(b.id)).firstStartedAt).not.toBeNull();
    for (const state of ["blocked", "backlog", "ready"] as const) expect((await c.row((await c.ticket(state)).id)).firstStartedAt, state).toBeNull();
  });

  it("is set on insert, so a ticket created in progress counts at once", async () => {
    const c = (ctx = await setup());
    const made = await c.work.createTicket(c.project.id, { title: "Straight in", assigneeAgentId: c.worker.id, state: "in_progress" });
    expect((await c.row(made.id)).firstStartedAt).not.toBeNull();
  });

  it("the backfill finds the first start in the history, and a ticket now in review or progress with no such line from its last change", async () => {
    const c = (ctx = await setup());
    const withLine = await c.ticket("ready");
    const at1 = new Date(Date.now() - 60 * 86_400_000);
    const at2 = new Date(Date.now() - 30 * 86_400_000);
    await c.db.insert(activity).values([
      { companyId: c.company.id, ticketId: withLine.id, kind: "state", summary: "ready -> in_progress: Boss Man: started", at: at2 },
      { companyId: c.company.id, ticketId: withLine.id, kind: "state", summary: "backlog -> in_progress", at: at1 },
    ]);
    // The statement the migration runs, on rows as they were before it (the column empty).
    const drizzle = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
    const sqlText = readFileSync(join(drizzle, readdirSync(drizzle).find((f) => f.endsWith("_work_in_hand.sql"))!), "utf8");
    const backfill = sqlText.slice(sqlText.lastIndexOf("UPDATE \"tickets\" t SET"));
    expect(backfill).toContain("FROM \"tickets\" t2 LEFT JOIN");
    const noLine = await c.parked("review");
    const blockedNoLine = await c.ticket("blocked");
    const done = await c.parked("done");
    await c.db.execute(sql.raw("UPDATE tickets SET first_started_at = NULL"));
    await c.db.execute(sql.raw(backfill));
    expect((await c.row(withLine.id)).firstStartedAt).toEqual(at1);
    expect((await c.row(noLine.id)).firstStartedAt).not.toBeNull();
    expect((await c.row(blockedNoLine.id)).firstStartedAt).toBeNull();
    expect((await c.row(done.id)).firstStartedAt).toBeNull();
  });

  it("the backfill also covers tickets that went straight to review, left progress/review or were overlap-held, ignores pre-done starts and note text", async () => {
    const c = (ctx = await setup());
    const t1 = new Date(Date.now() - 80 * 86_400_000);
    const t2 = new Date(Date.now() - 60 * 86_400_000);
    const t3 = new Date(Date.now() - 40 * 86_400_000);
    const t4 = new Date(Date.now() - 20 * 86_400_000);
    const straightToReview = await c.ticket("blocked");
    const createdInProgress = await c.ticket("blocked");
    const overlapHeld = await c.ticket("blocked");
    const reopenedUnstarted = await c.ticket("ready");
    const reopenedRestarted = await c.ticket("blocked");
    const noteOnly = await c.ticket("blocked");
    await c.db.insert(activity).values([
      { companyId: c.company.id, ticketId: straightToReview.id, kind: "state", summary: "ready -> review: straight to review", at: t1 },
      { companyId: c.company.id, ticketId: straightToReview.id, kind: "state", summary: "review -> blocked: held before review", at: t2 },
      { companyId: c.company.id, ticketId: createdInProgress.id, kind: "state", summary: "in_progress -> blocked: waiting on a sub-task", at: t2 },
      { companyId: c.company.id, ticketId: overlapHeld.id, kind: "overlap_hold", summary: "Held before review", at: t1 },
      { companyId: c.company.id, ticketId: reopenedUnstarted.id, kind: "state", summary: "ready -> in_progress", at: t1 },
      { companyId: c.company.id, ticketId: reopenedUnstarted.id, kind: "state", summary: "in_progress -> done: cancelled", at: t2 },
      { companyId: c.company.id, ticketId: reopenedUnstarted.id, kind: "state", summary: "done -> ready: reopened", at: t3 },
      { companyId: c.company.id, ticketId: reopenedRestarted.id, kind: "state", summary: "ready -> in_progress", at: t1 },
      { companyId: c.company.id, ticketId: reopenedRestarted.id, kind: "state", summary: "in_progress -> done: cancelled", at: t2 },
      { companyId: c.company.id, ticketId: reopenedRestarted.id, kind: "state", summary: "done -> ready: reopened", at: t3 },
      { companyId: c.company.id, ticketId: reopenedRestarted.id, kind: "state", summary: "ready -> review: restarted", at: t4 },
      { companyId: c.company.id, ticketId: noteOnly.id, kind: "state", summary: "backlog -> blocked: note mentions ready -> in_progress", at: t1 },
    ]);
    const drizzle = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
    const sqlText = readFileSync(join(drizzle, readdirSync(drizzle).find((f) => f.endsWith("_work_in_hand.sql"))!), "utf8");
    const backfill = sqlText.slice(sqlText.lastIndexOf("UPDATE \"tickets\" t SET"));
    await c.db.execute(sql.raw("UPDATE tickets SET first_started_at = NULL"));
    await c.db.execute(sql.raw(backfill));
    expect((await c.row(straightToReview.id)).firstStartedAt).toEqual(t1);
    expect((await c.row(createdInProgress.id)).firstStartedAt).toEqual(t2);
    expect((await c.row(overlapHeld.id)).firstStartedAt).toEqual(t1);
    expect((await c.row(reopenedUnstarted.id)).firstStartedAt).toBeNull();
    expect((await c.row(reopenedRestarted.id)).firstStartedAt).toEqual(t4);
    expect((await c.row(noteOnly.id)).firstStartedAt).toBeNull();
  });
});
