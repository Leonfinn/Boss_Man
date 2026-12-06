// BOS-3450 (design BOS-3438 9.4): schedule_check waitFor. Code wakes the agent when the named event is recorded; the time is a
// deadline that raises one ledger fault; a time-only check needs an `outside` reason.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, eventWaits, settings, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { CEO_BATCH_SETTING } from "../src/services/ceo-batch.js";
import { eventWaitsPass, EVENT_ARRIVED_REASON } from "../src/services/event-waits.js";
import { TIME_ONLY_REFUSAL } from "../src/mcp-tickets.js";
import { issueRunToken } from "../src/mcp.js";

const clients: Client[] = [];
let ctx: Awaited<ReturnType<typeof setup>>;
/** Set by the tests that step Boss Man's own clock (the server's `now`); null: the real time. */
let clock: Date | null = null;
const MASTER = { version: 1 as const, key: randomBytes(32) };
const appOptions = { master: MASTER, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock ?? new Date() };

async function setup() {
  const { db, close } = await openPglite();
  // BOS-3703: these tests are about the wake itself, so the CEO's batch window is off (ceo-batch.test.ts covers the window).
  await db.insert(settings).values({ key: CEO_BATCH_SETTING, value: { minutes: 0 } });
  const built = await buildApp({ db, ...appOptions });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const p = await built.work.createProject(co.company.id, "App");
  const { agents } = await import("../src/db/schema.js");
  const [peer] = await db.insert(agents).values({ companyId: co.company.id, name: "Morph", role: "worker", agentKind: "claude" }).returning();
  return { ...built, db, close, base, co, p, peer: peer! };
}

beforeEach(async () => {
  clock = null;
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
async function agent(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.co.company.id, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const working = async (title = "Waiting ticket", assigneeAgentId = ctx.co.ceo.id) => {
  const t = await ctx.work.createTicket(ctx.p.id, { title, assigneeAgentId });
  await ctx.work.updateTicket(t.id, { state: "in_progress" });
  // The agent's in-progress limit may leave a later ticket in ready; the wait only needs a ticket that is being worked.
  await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, t.id));
  return t;
};
const wait = (c: Client, ticketId: string, waitFor: Record<string, unknown>, extra: Record<string, unknown> = {}) => c.callTool({ name: "schedule_check", arguments: { ticketId, note: "Read Morph's answer", inMinutes: 120, waitFor, ...extra } });
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const waitsOf = (ticketId: string) => ctx.db.select().from(eventWaits).where(eq(eventWaits.ticketId, ticketId));
const wakesOf = (ticketId: string, reason: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.reason, reason)));
const faults = async () => ctx.db.select().from(decisions).where(sql`${decisions.context}->'fault'->>'kind' = 'event-wait-overdue'`);
const later = () => new Date(Date.now() + 5_000);
const reply = (ticketId: string, agentId: string) => ctx.db.insert(ticketMessages).values({ companyId: ctx.co.company.id, ticketId, author: "agent", agentId, text: "Here is my answer", createdAt: later() });

describe("schedule_check: time-only needs an outside reason", () => {
  it("refuses a time-only re-check with a hint naming waitFor, and accepts one that says what Boss Man cannot see", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    const refused = textOf(await me.callTool({ name: "schedule_check", arguments: { ticketId: t.id, note: "look again", inMinutes: 30 } }));
    expect(refused).toBe(TIME_ONLY_REFUSAL);
    expect(refused).toContain("waitFor");
    expect((await row(t.id)).monitorAt).toBeNull();

    const ok = textOf(await me.callTool({ name: "schedule_check", arguments: { ticketId: t.id, note: "read the sitemap", inMinutes: 30, outside: "the search engine's sitemap page" } }));
    expect(ok).toMatch(/check 1 of 5/);
    expect(ok).toContain("outside what Boss Man can see");
    expect((await row(t.id)).monitorAt).not.toBeNull();
    expect(await waitsOf(t.id)).toHaveLength(0);
    const [line] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "monitor")));
    expect(line!.summary).toContain("outside Boss Man: the search engine's sitemap page");
  });

  it("refuses waitFor together with outside, and maxChecks with waitFor", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    expect(textOf(await wait(me, t.id, { event: "reply", from: "Morph" }, { outside: "x" }))).toMatch(/not both/);
    expect(textOf(await wait(me, t.id, { event: "reply", from: "Morph" }, { maxChecks: 3 }))).toMatch(/maxChecks is for a time-only check/);
    expect(await waitsOf(t.id)).toHaveLength(0);
  });
});

describe("schedule_check waitFor", () => {
  it("books a stored wait, with the time as its deadline, and wakes the agent once when the reply is recorded", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    const bookedAfter = Date.now();
    const said = textOf(await wait(me, t.id, { event: "reply", from: "morph" }));
    expect(said).toContain("a reply from Morph on this ticket");
    expect(said).toContain("deadline");
    const [w] = await waitsOf(t.id);
    expect(w).toMatchObject({ event: "reply", agentId: ctx.co.ceo.id, closedAt: null });
    expect(w!.deadlineAt.getTime() - bookedAfter).toBeGreaterThan(100 * 60_000);
    // monitorAt carries the deadline, so the idle and watchdog readers still see "a check is booked".
    expect((await row(t.id)).monitorAt!.getTime()).toBe(w!.deadlineAt.getTime());

    await ctx.scheduler.slow();
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);

    await reply(t.id, ctx.peer.id);
    await ctx.scheduler.slow();
    const woke = await wakesOf(t.id, EVENT_ARRIVED_REASON);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.agentId).toBe(ctx.co.ceo.id);
    expect(woke[0]!.note).toContain("a reply from Morph on this ticket");
    expect((await waitsOf(t.id))[0]!.closedReason).toMatch(/^event: /);
    expect((await row(t.id)).monitorAt).toBeNull();

    // Once only: later passes, and the ledger, neither wake nor raise anything for it.
    await ctx.scheduler.slow();
    await ctx.ledger.pass();
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(1);
    expect(await wakesOf(t.id, "check due")).toHaveLength(0);
    expect(await faults()).toHaveLength(0);
  });

  it("ignores a reply from someone else and one older than the wait", async () => {
    const t = await working();
    await ctx.db.insert(ticketMessages).values({ companyId: ctx.co.company.id, ticketId: t.id, author: "agent", agentId: ctx.peer.id, text: "old", createdAt: new Date(Date.now() - 60_000) });
    const me = await agent(ctx.co.ceo.id);
    await wait(me, t.id, { event: "reply", from: "Morph" });
    await ctx.db.insert(ticketMessages).values({ companyId: ctx.co.company.id, ticketId: t.id, author: "owner", text: "owner says hi", createdAt: later() });
    await ctx.scheduler.slow();
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);
    expect((await waitsOf(t.id))[0]!.closedAt).toBeNull();
  });

  it("at the deadline nobody is woken to look: the ledger raises one fault, once, and a late event still ends the wait", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    await wait(me, t.id, { event: "reply", from: "Morph" });
    const past = new Date(Date.now() - 1000);
    await ctx.db.update(eventWaits).set({ deadlineAt: past }).where(eq(eventWaits.ticketId, t.id));
    await ctx.db.update(tickets).set({ monitorAt: past }).where(eq(tickets.id, t.id));

    await ctx.scheduler.slow();
    expect(await wakesOf(t.id, "check due")).toHaveLength(0);
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);
    expect((await row(t.id)).monitorAt).toBeNull();
    expect((await waitsOf(t.id))[0]!.closedAt).toBeNull();

    await ctx.ledger.pass();
    const raised = await faults();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.question).toContain("Waiting ticket");
    // Never again on a clock: more passes (slow and ledger) add no second fault and no re-check wake.
    await ctx.scheduler.slow();
    await ctx.ledger.pass();
    await ctx.ledger.pass();
    expect(await faults()).toHaveLength(1);
    expect(await wakesOf(t.id, "check due")).toHaveLength(0);

    // The event arriving late still wakes the agent and ends the wait.
    await reply(t.id, ctx.peer.id);
    await ctx.scheduler.slow();
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(1);
  });

  it("is replaced by a new booking and ended by clear_check", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    await wait(me, t.id, { event: "reply", from: "Morph" });
    await wait(me, t.id, { event: "state_change", ticketId: t.id, state: "review" });
    const ws = await waitsOf(t.id);
    expect(ws).toHaveLength(2);
    expect(ws.filter((w) => !w.closedAt).map((w) => w.event)).toEqual(["state_change"]);
    expect(ws.find((w) => w.event === "reply")!.closedReason).toBe("replaced by a new check");
    // A time-only booking replaces it too.
    await me.callTool({ name: "schedule_check", arguments: { ticketId: t.id, note: "x", inMinutes: 30, outside: "a web page" } });
    expect((await waitsOf(t.id)).filter((w) => !w.closedAt)).toHaveLength(0);
    await wait(me, t.id, { event: "reply", from: "Morph" });
    await me.callTool({ name: "clear_check", arguments: { ticketId: t.id } });
    expect((await waitsOf(t.id)).filter((w) => !w.closedAt)).toHaveLength(0);
    expect((await row(t.id)).monitorAt).toBeNull();
  });

  it("refuses a wait that cannot work: an unknown colleague, a merged ticket, an answered card, a foreign id", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    expect(textOf(await wait(me, t.id, { event: "reply", from: "Nobody" }))).toMatch(/No colleague named "Nobody"/);
    expect(textOf(await wait(me, t.id, { event: "reply" }))).toMatch(/needs `from`/);
    expect(textOf(await wait(me, t.id, { event: "state_change", state: "in_progress" }))).toMatch(/already in in_progress/);
    await ctx.db.update(tickets).set({ mergedAt: new Date(), mergeCommit: "abc" }).where(eq(tickets.id, t.id));
    expect(textOf(await wait(me, t.id, { event: "merge" }))).toMatch(/already merged/);
    expect(textOf(await wait(me, t.id, { event: "merge", ticketId: randomUUID() }))).toMatch(/No ticket with that ID in your company/);
    expect(textOf(await wait(me, t.id, { event: "card_answered", decisionId: randomUUID() }))).toMatch(/No card with that ID/);
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.co.company.id, kind: "approval", question: "Q?", recommendedOption: "yes", status: "answered", answer: "yes" }).returning();
    expect(textOf(await wait(me, t.id, { event: "card_answered", decisionId: d!.id }))).toMatch(/already answered/);
    expect(await waitsOf(t.id)).toHaveLength(0);
  });
});

describe("each event, read from stored rows only (no memory: a fresh pass finds it after a restart)", () => {
  async function book(waitFor: Record<string, unknown>, ticketId: string) {
    const me = await agent(ctx.co.ceo.id);
    const out = textOf(await wait(me, ticketId, waitFor));
    expect(out).toContain("deadline");
  }
  const calls: Array<{ agentId: string; reason: string }> = [];
  const fakeWake = async (agentId: string, input: { reason: string }) => {
    calls.push({ agentId, reason: input.reason });
    return { outcome: "queued" };
  };

  it("state change (optionally to a state), merge, check result and card answered", async () => {
    calls.length = 0;
    const t = await working("Mine");
    const other = await ctx.work.createTicket(ctx.p.id, { title: "Other", assigneeAgentId: ctx.peer.id });
    await ctx.work.updateTicket(other.id, { state: "in_progress" });
    const [card] = await ctx.db.insert(decisions).values({ companyId: ctx.co.company.id, kind: "approval", question: "Q?", recommendedOption: "yes" }).returning();

    // Four waits on four tickets of mine, each for a different event.
    const t2 = await working("Mine 2");
    const t3 = await working("Mine 3");
    const t4 = await working("Mine 4");
    await book({ event: "state_change", ticketId: other.id, state: "review" }, t.id);
    await book({ event: "merge", ticketId: other.id }, t2.id);
    await book({ event: "check_result", ticketId: other.id }, t3.id);
    await book({ event: "card_answered", decisionId: card!.id }, t4.id);
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(0);

    // The state moves, but not to the one asked for: still waiting. Then it does.
    await ctx.db.update(tickets).set({ systemState: "blocked", stateChangedAt: later() }).where(eq(tickets.id, other.id));
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(0);
    await ctx.db.update(tickets).set({ systemState: "review", stateChangedAt: later() }).where(eq(tickets.id, other.id));
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(1);

    await ctx.db.update(tickets).set({ mergedAt: later(), mergeCommit: "c0ffee" }).where(eq(tickets.id, other.id));
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(1);

    // A cancelled check is not a result; a passed one is.
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.p.id, ticketId: other.id, kind: "branch", commit: "c0ffee", tree: "t", state: "cancelled", endedAt: later() });
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(0);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.p.id, ticketId: other.id, kind: "branch", commit: "c0ffee", tree: "t2", state: "passed", endedAt: later() });
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(1);

    await ctx.db.update(decisions).set({ status: "answered", answer: "yes", answeredAt: later() }).where(eq(decisions.id, card!.id));
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(1);

    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((c) => c.reason))).toEqual(new Set([EVENT_ARRIVED_REASON]));
    expect(await ctx.db.select().from(eventWaits).where(isNull(eventWaits.closedAt))).toHaveLength(0);
  });

  it("closes a wait whose ticket moved to done or was reassigned, without waking anyone", async () => {
    calls.length = 0;
    const t = await working();
    await book({ event: "reply", from: "Morph" }, t.id);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    await reply(t.id, ctx.peer.id);
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await waitsOf(t.id))[0]!.closedReason).toMatch(/no longer theirs/);
  });

  it("reopens the wait when the wake was dropped, so the next pass tries again", async () => {
    const t = await working();
    await book({ event: "reply", from: "Morph" }, t.id);
    await reply(t.id, ctx.peer.id);
    expect(await eventWaitsPass(ctx.db, new Date(), async () => ({ outcome: "dropped" }))).toBe(0);
    expect((await waitsOf(t.id))[0]!.closedAt).toBeNull();
    expect(await eventWaitsPass(ctx.db, new Date(), fakeWake)).toBe(1);
  });
});

const MIN = 60_000;
/** Steps Boss Man's clock by `minutes` in 10-minute passes, running the slow pass and the ledger pass each time, as the server does. */
async function passesFor(minutes: number) {
  for (let m = 0; m < minutes; m += 10) {
    clock = new Date(clock!.getTime() + 10 * MIN);
    await ctx.scheduler.slow();
    await ctx.ledger.pass();
  }
}

describe("over time and across a restart (criteria 1, 2 and 4)", () => {
  it("the event comes first: the agent is woken then, and nothing wakes it at the booked time", async () => {
    clock = new Date();
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    await wait(me, t.id, { event: "reply", from: "Morph" }, { inMinutes: 120 });
    await passesFor(30);
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);
    await ctx.db.insert(ticketMessages).values({ companyId: ctx.co.company.id, ticketId: t.id, author: "agent", agentId: ctx.peer.id, text: "answer", createdAt: new Date(clock.getTime() + MIN) });
    await passesFor(10);
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(1);
    // Past the booked 120 minutes, and on to 6 hours: no timed wake, no fault.
    await passesFor(6 * 60);
    expect(await wakesOf(t.id, "check due")).toHaveLength(0);
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(1);
    expect(await faults()).toHaveLength(0);
  });

  it("the deadline passes with the event missing: one fault to the waiting agent, then no further wake over 6 hours of passes", async () => {
    clock = new Date();
    const t = await working("Waits on Morph", ctx.peer.id);
    const me = await agent(ctx.peer.id);
    expect(textOf(await wait(me, t.id, { event: "reply", from: "owner" }, { inMinutes: 60 }))).toContain("a reply from owner");
    await passesFor(6 * 60);
    expect(await faults()).toHaveLength(1);
    // The waiting agent is told once (the fault wake), and never woken on a clock for the wait.
    expect((await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, ctx.peer.id), eq(wakes.reason, "fault")))).length).toBe(1);
    expect(await wakesOf(t.id, "check due")).toHaveLength(0);
    expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);
    const wakeCount = (await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).length;
    await passesFor(6 * 60);
    expect((await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, ctx.peer.id)))).length).toBeLessThanOrEqual(wakeCount);
    expect(await faults()).toHaveLength(1);
  });

  it("a wait booked before a server restart still wakes on its event after it", async () => {
    const t = await working();
    const me = await agent(ctx.co.ceo.id);
    await wait(me, t.id, { event: "reply", from: "Morph" });
    // The server stops: its app and every connection go. The database (the stored wait) stays.
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await ctx.app.close();
    const restarted = await buildApp({ db: ctx.db, ...appOptions });
    try {
      expect((await waitsOf(t.id)).filter((w) => !w.closedAt)).toHaveLength(1);
      await restarted.scheduler.slow();
      expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(0);
      await reply(t.id, ctx.peer.id);
      await restarted.scheduler.slow();
      expect(await wakesOf(t.id, EVENT_ARRIVED_REASON)).toHaveLength(1);
    } finally {
      await restarted.app.close();
    }
  });
});
