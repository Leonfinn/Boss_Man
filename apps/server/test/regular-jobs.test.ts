// BOS-3263: regular jobs. A recurring ticket with a schedule reopens itself when it is done or parked and wakes its assignee;
// no agent books a re-check. Time is a moved clock handed to the app, so nothing here sleeps.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

const H = 3_600_000;
const T0 = new Date("2026-12-01T09:00:00.000Z");
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const clock = { at: new Date(T0) };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date(clock.at) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  await req("POST", `/api/companies/${company.id}/runner`);
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const ticket = async (title: string, assigneeAgentId?: string) => (await req("POST", `/api/projects/${project.id}/tickets`, { title, ...(assigneeAgentId ? { assigneeAgentId } : {}) })).json() as { id: string };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const wakesOf = () => db.select().from(wakes).where(eq(wakes.reason, "regular job due"));
  /** A recurring ticket with "every 48 hours", set at T0 and finished at once. */
  const jobDone = async (title = "Spend check") => {
    const t = await ticket(title, worker.id);
    const set = await req("PATCH", `/api/tickets/${t.id}`, { recurSchedule: { kind: "hours", every: 48 } });
    expect(set.statusCode).toBe(200);
    await db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    return t;
  };
  return { ...built, db, close, company, ceo, worker, mcp, clients, ticket, req, row, wakesOf, clock, jobDone };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe("a done regular job reopens by itself (criterion 2)", () => {
  it("every 48 hours: still done at 47 hours, Ready with its assignee woken at 48, and nothing booked", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    const set = await c.row(t.id);
    expect(set).toMatchObject({ recurring: true, recurPaused: false, recurSchedule: { kind: "hours", every: 48 } });
    expect(set.recurNextAt?.toISOString()).toBe(new Date(T0.getTime() + 48 * H).toISOString());

    c.clock.at = new Date(T0.getTime() + 47 * H);
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("done");
    expect(await c.wakesOf()).toHaveLength(0);

    c.clock.at = new Date(T0.getTime() + 48 * H + 60_000);
    await c.sweeps.run();
    const after = await c.row(t.id);
    expect(after.systemState).toBe("ready");
    expect(after.outcome).toBeNull();
    expect(after.stateNote).toContain("Regular job, due again (every 2 days)");
    expect(after.recurNextAt?.toISOString()).toBe(new Date(T0.getTime() + 96 * H).toISOString());
    const woken = await c.wakesOf();
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ agentId: c.worker.id, ticketId: t.id });
    // The agent booked no re-check: the ticket carries no monitor time.
    expect(after.monitorAt).toBeNull();

    // The same pass again changes nothing: the time was claimed.
    await c.sweeps.run();
    expect(await c.wakesOf()).toHaveLength(1);
  });

  it("a parked job (Blocked with a date) reopens and loses the date", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    await c.db.update(tickets).set({ systemState: "blocked", outcome: null, blockedUntil: new Date(T0.getTime() + 24 * H), blockedUntilReason: "waits" }).where(eq(tickets.id, t.id));
    c.clock.at = new Date(T0.getTime() + 49 * H);
    await c.sweeps.run();
    expect(await c.row(t.id)).toMatchObject({ systemState: "ready", blockedUntil: null, blockedUntilReason: null });
    expect(await c.wakesOf()).toHaveLength(1);
  });

  it("wakes the CEO when the job has no assignee", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Unowned job");
    await c.req("PATCH", `/api/tickets/${t.id}`, { recurSchedule: { kind: "hours", every: 1 } });
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    c.clock.at = new Date(T0.getTime() + 2 * H);
    await c.sweeps.run();
    expect((await c.wakesOf())[0]).toMatchObject({ agentId: c.ceo.id, ticketId: t.id });
  });
});

describe("restarts and missed times (criterion 3)", () => {
  it("the next time is a column, so a fresh sweep after a long gap reopens once, not once per missed time", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    // The server was down across the 48, 96 and 144 hour times; the first pass after it is at 150 hours.
    c.clock.at = new Date(T0.getTime() + 150 * H);
    await c.sweeps.run();
    expect(await c.wakesOf()).toHaveLength(1);
    expect((await c.row(t.id)).recurNextAt?.toISOString()).toBe(new Date(T0.getTime() + 192 * H).toISOString());
    // Done again, the very next pass still has nothing due: no catch-up for the other two.
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    await c.sweeps.run();
    expect(await c.wakesOf()).toHaveLength(1);
    expect((await c.row(t.id)).systemState).toBe("done");
  });

  it("a job still being worked when its time comes is not stacked: the slot passes and the next one is counted", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    await c.db.update(tickets).set({ systemState: "in_progress", outcome: null }).where(eq(tickets.id, t.id));
    c.clock.at = new Date(T0.getTime() + 49 * H);
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    expect(await c.wakesOf()).toHaveLength(0);
    expect((await c.row(t.id)).recurNextAt?.toISOString()).toBe(new Date(T0.getTime() + 96 * H).toISOString());
    // The skip is written on the ticket's history, so nobody has to guess why nothing reopened.
    const skips = await c.db.select().from(activity).where(eq(activity.ticketId, t.id));
    expect(skips.filter((a) => a.kind === "regular job skipped")).toHaveLength(1);
  });
});

describe("pause, resume and change (criterion 4)", () => {
  it("a paused schedule never reopens; resuming counts the next time from now, with no catch-up", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { recurPaused: true })).statusCode).toBe(200);
    c.clock.at = new Date(T0.getTime() + 200 * H);
    await c.sweeps.run();
    expect((await c.row(t.id)).systemState).toBe("done");
    expect(await c.wakesOf()).toHaveLength(0);

    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { recurPaused: false })).statusCode).toBe(200);
    const resumed = await c.row(t.id);
    expect(resumed.recurPaused).toBe(false);
    expect(resumed.recurNextAt?.toISOString()).toBe(new Date(c.clock.at.getTime() + 48 * H).toISOString());
    await c.sweeps.run();
    expect(await c.wakesOf()).toHaveLength(0);
  });

  it("changing the schedule restarts its clock; clearing the label clears the schedule; a bad schedule is refused", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    const changed = await c.req("PATCH", `/api/tickets/${t.id}`, { recurSchedule: { kind: "weekly", weekday: 1, time: "09:00" } });
    expect(changed.statusCode).toBe(200);
    const w = await c.row(t.id);
    expect(w.recurSchedule).toEqual({ kind: "weekly", weekday: 1, time: "09:00" });
    expect(w.recurNextAt!.getTime()).toBeGreaterThan(T0.getTime());
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { recurSchedule: { kind: "weekly", weekday: 9, time: "09:00" } })).statusCode).toBe(422);
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { recurring: false })).statusCode).toBe(200);
    expect(await c.row(t.id)).toMatchObject({ recurring: false, recurSchedule: null, recurNextAt: null, recurPaused: false });
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { recurPaused: true })).statusCode).toBe(422);
  });

  it("the CEO sets, pauses and clears it through update_ticket, and a bad schedule is refused", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Weekly digest", c.worker.id);
    const ceo = await c.mcp(c.ceo.id);
    const bad = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, recurSchedule: { kind: "monthly", day: 40, time: "09:00" }, reason: "regular job" } });
    expect(isError(bad)).toBe(true);
    expect(textOf(bad)).toContain("day");
    const ok = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, recurSchedule: { kind: "monthly", day: 1, time: "08:00" }, reason: "regular job" } });
    expect(isError(ok)).toBe(false);
    expect(await c.row(t.id)).toMatchObject({ recurring: true, recurSchedule: { kind: "monthly", day: 1, time: "08:00" }, recurPaused: false });
    const paused = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, recurPaused: true, reason: "holiday" } });
    expect(isError(paused)).toBe(false);
    expect((await c.row(t.id)).recurPaused).toBe(true);
    const cleared = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: t.id, recurSchedule: null, reason: "not needed" } });
    expect(isError(cleared)).toBe(false);
    expect(await c.row(t.id)).toMatchObject({ recurSchedule: null, recurNextAt: null, recurPaused: false });
  });
});

describe("a ticket marked Recurring before this change behaves as it did (criterion 5)", () => {
  it("a row with the label and no schedule is left alone by the sweep and still shows no schedule", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Old standing job", c.worker.id);
    // A row as it was before the change: the label only, the new columns at their defaults.
    await c.db.update(tickets).set({ recurring: true, systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    const before = await c.row(t.id);
    expect(before).toMatchObject({ recurSchedule: null, recurNextAt: null, recurPaused: false });
    c.clock.at = new Date(T0.getTime() + 1000 * H);
    await c.sweeps.run();
    expect(await c.row(t.id)).toMatchObject({ systemState: "done", recurring: true });
    expect(await c.wakesOf()).toHaveLength(0);
    // The board card for it carries no schedule fields.
    const card = (await c.req("GET", `/api/projects/${before.projectId}/board`)).json() as { columns: Array<{ tickets: Array<Record<string, unknown>> }> };
    const found = card.columns.flatMap((col) => col.tickets).find((x) => x.id === t.id);
    expect(found).toBeDefined();
    expect(found).not.toHaveProperty("recurSchedule");
  });

  it("the board card of a scheduled job carries its schedule, next time and pause state", async () => {
    const c = (ctx = await setup());
    const t = await c.jobDone();
    const projectId = (await c.row(t.id)).projectId;
    const card = (await c.req("GET", `/api/projects/${projectId}/board`)).json() as { columns: Array<{ tickets: Array<Record<string, unknown>> }> };
    const found = card.columns.flatMap((col) => col.tickets).find((x) => x.id === t.id);
    expect(found).toMatchObject({ recurSchedule: { kind: "hours", every: 48 }, recurNextAt: new Date(T0.getTime() + 48 * H).toISOString(), recurPaused: false });
  });
});
