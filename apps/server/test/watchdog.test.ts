import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, agents, checkJobs, checkResults, companies, decisions, notifications, quotaSamples, reviewHolds, reviewRequests, runs, ticketDependencies, ticketMessages, ticketReviews, tickets, wakes, watchdogActions, watchdogFlags } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { REPORT_TITLE, REPORT_TITLE_2, reportCardQuestion } from "./helpers/report-card.js";
import { readWatchdogSettings } from "@boss-man/shared";
import { rewakeBlocked, WATCHDOG_ESCALATE_REASON, WATCHDOG_REASON, WATCHDOG_REWAKE_REASON } from "../src/services/watchdog.js";
import { REVIEW_REASON } from "../src/services/review-kinds.js";
import { openLongWatchChecks } from "../src/services/after-merge-check-tickets.js";

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];
const H = 3_600_000;

// One database and one app (listening) for the file, the database emptied before each test (BOS-686). Every
// test makes its own company, agents and project, and only reads within them. The app's clock is this
// variable, which each test sets afresh.
let clock = new Date();
let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof boot> | undefined;
async function boot() {
  const built = await buildApp({ db: shared.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  return { built, base: `127.0.0.1:${(built.app.server.address() as { port: number }).port}` };
}
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterAll(async () => {
  await (await app)?.built.app.close();
  await shared.close();
});

async function setup() {
  // The database stamps state changes with its own clock, so the test clock starts at the real time.
  clock = new Date();
  await shared.reset();
  const { db } = shared;
  const { built, base } = await (app ??= boot());
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const companyId = co.company.id;
  const sm = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Scrum Master" })).json() as { id: string };
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ago = (minutes: number) => new Date(clock.getTime() - minutes * 60_000);
  const ticket = async (patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId, projectId: project.id, title: "Add rate limiting", systemState: "in_progress", assigneeAgentId: dev.id, stateChangedAt: ago(10), ...patch }).returning())[0]!;
  // An in-progress ticket that a run moved there and then stalled: the long "no movement" rules apply, not the
  // idle-capacity one (BOS-659), which owns a ticket nothing has ever run since it moved. The run sits exactly at
  // the state change, so the whole age since then is unexplained and it is not "ended without moving".
  const stalled = async (patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = await ticket(patch);
    const at = t.stateChangedAt;
    await db.insert(runs).values({ companyId, agentId: dev.id, ticketId: t.id, startedAt: at, endedAt: at, outcome: "end_turn" });
    return t;
  };
  // Most tests here are about the Scrum Master's own hand-off and actions, so Boss Man's fixed steps (BOS-3448) are
  // off unless a test asks for them; the "fixed steps" block below covers them on.
  const switchOn = async (extra: Record<string, unknown> = {}) => {
    const r = await req("PATCH", `/api/companies/${companyId}/watchdog`, { scrumMasterAgentId: sm.id, enabled: true, fixedSteps: false, ...extra });
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  const smWakes = () => db.select().from(wakes).where(and(eq(wakes.agentId, sm.id), eq(wakes.reason, WATCHDOG_REASON))).orderBy(wakes.createdAt);
  return { ...built, db, base, req, companyId, sm, dev, ceo: ceo!, project, advance, ago, ticket, stalled, switchOn, smWakes, now: () => clock };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function client(agentId: string) {
  const token = await issueRunToken(ctx.db, { companyId: ctx.companyId, agentId, runId: randomUUID() });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://${ctx.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(c);
  return c;
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => !!(r as { isError?: boolean }).isError;
const call = async (args: Record<string, unknown>) => (await client(ctx.sm.id)).callTool({ name: "watchdog", arguments: args });
const actionId = (r: unknown) => /action ([0-9a-f-]{36})/.exec(textOf(r))![1]!;

describe("the ticket state clock and 'blocked until' (BOS-58, BOS-59 shape)", () => {
  it("stamps every state change, keeps an explicit stamp, and clears 'blocked until' when the ticket leaves blocked", async () => {
    const old = new Date("2026-01-01T00:00:00Z");
    const t = await ctx.ticket({ stateChangedAt: old });
    await ctx.db.update(tickets).set({ title: "Renamed" }).where(eq(tickets.id, t.id));
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.stateChangedAt).toEqual(old);
    // Any path that changes state, here a direct write like the scheduler's or the loop guards'.
    await ctx.db.update(tickets).set({ systemState: "blocked", blockedUntil: new Date("2026-12-01T00:00:00Z"), blockedUntilReason: "waiting on the deploy window" }).where(eq(tickets.id, t.id));
    const blocked = (await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(blocked.stateChangedAt.getTime()).toBeGreaterThan(old.getTime());
    expect(blocked.blockedUntilReason).toBe("waiting on the deploy window");
    await ctx.db.update(tickets).set({ systemState: "ready" }).where(eq(tickets.id, t.id));
    const freed = (await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(freed.blockedUntil).toBeNull();
    expect(freed.blockedUntilReason).toBeNull();
    // A ticket that isn't blocked can't hold one.
    const other = await ctx.ticket({ blockedUntil: new Date(), blockedUntilReason: "x" });
    expect(other.blockedUntil).toBeNull();
  });
});

describe("the watchdog sweep (BOS-58)", () => {
  it("is on by default (BOS-762), and the owner can switch it off and on again with or without a Scrum Master", async () => {
    // A new company starts with the watchdog on (DR-041) and nobody picked: Boss Man takes the fixed steps itself (BOS-5038).
    const st = await ctx.watchdog.status(ctx.companyId);
    expect(st.settings.enabled).toBe(true);
    expect(st.scrumMaster).toBeNull();
    // Editing limits on the default-on company works even before a Scrum Master is picked (BOS-762).
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { inProgressHours: 3 })).statusCode).toBe(200);
    // Picking a Scrum Master is allowed and is reported back.
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { scrumMasterAgentId: ctx.sm.id, enabled: true })).statusCode).toBe(200);
    expect((await ctx.watchdog.status(ctx.companyId)).scrumMaster?.id).toBe(ctx.sm.id);
    // The owner can switch it off, and past a pause it stays off.
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { enabled: false })).statusCode).toBe(200);
    expect((await ctx.watchdog.status(ctx.companyId)).settings.enabled).toBe(false);
    // Switching it back on needs nobody picked: Boss Man acts by itself then (BOS-5038).
    const r = await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { scrumMasterAgentId: null, enabled: true });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ settings: { enabled: true }, scrumMaster: null });
    const bad = await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { inProgressHours: -1 });
    expect(bad.statusCode).toBe(400);
  });

  it("a review ticket with an open hold is not flagged for no movement; once the hold is closed it is (BOS-1717)", async () => {
    await ctx.switchOn();
    const held = await ctx.ticket({ title: "Held on a waits-on hold", systemState: "review", stateChangedAt: ctx.ago(240) });
    const control = await ctx.ticket({ title: "Quiet, no hold", systemState: "review", stateChangedAt: ctx.ago(240) });
    const [hold] = await ctx.db.insert(reviewHolds).values({ ticketId: held.id, reason: "Waits on another ticket" }).returning();
    await ctx.watchdog.run();
    const flagged = async () => (await ctx.db.select().from(watchdogFlags)).map((f) => f.ticketId);
    expect(await flagged()).toEqual([control.id]);
    await ctx.db.update(reviewHolds).set({ status: "released", closedAt: ctx.ago(1) }).where(eq(reviewHolds.id, hold!.id));
    await ctx.watchdog.run();
    expect((await flagged()).sort()).toEqual([control.id, held.id].sort());
  });

  it("a review loop the CEO has taken up is not flagged again until a new send-back (BOS-3154)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Bounced often", systemState: "review", stateChangedAt: ctx.ago(240) });
    const bounce = (minsAgo: number) => ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Jane", verdict: "changes_requested", comments: [], fingerprints: [], createdAt: ctx.ago(minsAgo) });
    for (const m of [50, 45, 40, 35, 30]) await bounce(m);
    const loopFlags = async () => (await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, t.id), eq(watchdogFlags.rule, "review_loop"), eq(watchdogFlags.status, "open")))).length;
    await ctx.watchdog.run();
    expect(await loopFlags()).toBe(1);
    // The CEO took it up: an escalation on that flag.
    const [flag] = await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, t.id), eq(watchdogFlags.rule, "review_loop")));
    await ctx.db.insert(watchdogActions).values({ companyId: ctx.companyId, ticketId: t.id, flagId: flag!.id, kind: "escalate", reason: "loop", createdAt: ctx.ago(10) });
    await ctx.watchdog.run();
    expect(await loopFlags()).toBe(0);
    // A new send-back after the ruling is counted from scratch: one is not a loop.
    await bounce(5);
    await ctx.watchdog.run();
    expect(await loopFlags()).toBe(0);
    // Enough new real send-backs after the ruling make it a loop again.
    for (const m of [4, 3, 2]) await bounce(m);
    await ctx.watchdog.run();
    expect(await loopFlags()).toBe(1);
  });

  it("check time-outs and cancelled superseded runs are not send-backs (BOS-3154)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Slow check", systemState: "review", stateChangedAt: ctx.ago(240) });
    // Two real send-backs: below the threshold on their own.
    for (const m of [60, 55]) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Jane", verdict: "changes_requested", comments: [], fingerprints: [], createdAt: ctx.ago(m) });
    // Many check returns with no failing test: a time-out and a run GitHub cancelled as superseded.
    const rows = [50, 45, 40, 35, 30, 25].map((m, i) => ({
      companyId: ctx.companyId, projectId: t.projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: `c${i}`, tree: `t${i}`,
      state: i % 2 ? "cancelled" : "timed_out", reason: i % 2 ? "superseded by a newer run" : "check timed out, no failing test", queuedAt: ctx.ago(m), endedAt: ctx.ago(m - 1),
    }));
    await ctx.db.insert(checkJobs).values(rows);
    await ctx.watchdog.run();
    const open = await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, t.id), eq(watchdogFlags.rule, "review_loop"), eq(watchdogFlags.status, "open")));
    expect(open).toHaveLength(0);
  });

  it("a Scrum Master hired from the template, with nobody picked, is the one the next sweep wakes (BOS-3257)", async () => {
    // Nobody picked: no Scrum Master is woken; the ticket goes on a card for the CEO instead (BOS-5038). (Unassigned: a rule that needs a choice, BOS-3448.)
    await ctx.ticket({ title: "Fix login", assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    const sam = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Sam", template: "scrum-master" })).json() as { id: string };
    expect((await ctx.watchdog.status(ctx.companyId)).scrumMaster?.id).toBe(sam.id);
    ctx.advance(30);
    await ctx.watchdog.run();
    const wakeRows = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, sam.id), eq(wakes.reason, WATCHDOG_REASON)));
    expect(wakeRows).toHaveLength(1);
    expect(wakeRows[0]!.note).toContain('"Fix login"');
  });

  it("wakes the Scrum Master once per sweep with every due problem, and not at all when nothing trips", async () => {
    await ctx.switchOn();
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    const loose = await ctx.ticket({ title: "Design the filter bar", assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    const quiet = await ctx.ticket({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await ctx.ticket({ title: "Fresh", stateChangedAt: ctx.ago(5) });
    await ctx.watchdog.run();
    const [w, ...more] = await ctx.smWakes();
    expect(more).toHaveLength(0);
    expect(w!.ticketId).toBeNull();
    expect(w!.note).toContain('"Design the filter bar"');
    expect(w!.note).toContain("nobody is assigned");
    expect(w!.note).toContain('"Fix login"');
    expect(w!.note).toContain("no run for the set time");
    expect(w!.note).not.toContain("Fresh");
    // No model ran: the only thing it did was queue one wake.
    expect(await ctx.db.select().from(runs)).toHaveLength(0);
    const flags = await ctx.db.select().from(watchdogFlags);
    expect(flags.map((f) => f.ticketId).sort()).toEqual([loose.id, quiet.id].sort());
    expect((await ctx.watchdog.status(ctx.companyId)).openFlags).toBe(2);
    expect((await ctx.watchdog.status(ctx.companyId)).lastSweepAt).toEqual(ctx.now());

    // De-duplicated: the same problems aren't handed on again until their limit passes.
    ctx.advance(5);
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    ctx.advance(16);
    await ctx.watchdog.run();
    const second = await ctx.smWakes();
    expect(second).toHaveLength(2);
    expect(second[1]!.note).toContain("Design the filter bar");
    expect(second[1]!.note).not.toContain("Fix login");

    // A problem that clears closes its flag.
    await ctx.db.update(tickets).set({ assigneeAgentId: ctx.dev.id }).where(eq(tickets.id, loose.id));
    await ctx.watchdog.run();
    const [closed] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, loose.id));
    expect(closed!.status).toBe("closed");
  });

  it("does nothing while the company is paused, the maintenance hold is on, or the Scrum Master is paused", async () => {
    await ctx.switchOn();
    await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.db.update(companies).set({ paused: true }).where(eq(companies.id, ctx.companyId));
    await ctx.watchdog.run();
    await ctx.db.update(companies).set({ paused: false }).where(eq(companies.id, ctx.companyId));
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.sm.id));
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
  });

  it("rule 1: chases the holder, not the ticket it holds", async () => {
    await ctx.switchOn();
    const holder = await ctx.ticket({ title: "Pick a provider", stateChangedAt: ctx.ago(130) });
    const held = await ctx.ticket({ title: "Add checkout", systemState: "blocked", stateChangedAt: ctx.ago(1000) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: held.id, blockerTicketId: holder.id });
    await ctx.watchdog.run();
    const [w] = await ctx.smWakes();
    expect(w!.note).toContain("Pick a provider");
    expect(w!.note).toContain("holds up 1 other ticket");
    expect(w!.note).not.toContain("Add checkout");
  });

  it("rule 2: reminds the owner once about a decision blocking a ticket, and never wakes the Scrum Master for it", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags)).toHaveLength(0);
    ctx.advance(2);
    await ctx.watchdog.run();
    const told = () => ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waited%for your decision'`);
    expect(await told()).toHaveLength(1);
    ctx.advance(25 * 60);
    await ctx.watchdog.run();
    expect(await told()).toHaveLength(1);
    expect(await ctx.smWakes()).toHaveLength(0);
    const [f] = await ctx.db.select().from(watchdogFlags);
    expect(f).toMatchObject({ rule: "owner_decision_waiting", status: "open" });
  });

  it("rule 2: only an answer to the card being waited on stops the reminder, not another card or a message on the same ticket (BOS-175)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [waiting] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: waiting!.id });
    // At the hour mark the flag opens, holding the card it is waiting on.
    await ctx.watchdog.run();
    ctx.advance(2);
    await ctx.watchdog.run();
    const [flag] = await ctx.db.select().from(watchdogFlags);
    expect(flag).toMatchObject({ rule: "owner_decision_waiting", status: "open" });
    expect((flag!.detail as { decisionId?: string }).decisionId).toBe(waiting!.id);

    // The owner answers a different question on the same ticket, and writes to the ticket.
    const other = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", question: "Which logo?", options: ["A", "B"], recommendedOption: "A", context: { type: "question", ticketId: t.id, triedFirst: "Read the brand guide" }, raisedByAgentId: ctx.dev.id, createdAt: ctx.ago(1) })
      .returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: other[0]!.id });
    await ctx.decisions.answer(other[0]!.id, "A");
    await ctx.db.insert(ticketMessages).values({ companyId: ctx.companyId, ticketId: t.id, author: "owner", text: "Still thinking about the secrets.", delivery: "woken" });

    // The flag's reminder is due a day after it opened: the next sweep must still send it, because
    // neither the other card's answer nor the message settles the card being waited on.
    ctx.advance(24 * 60);
    await ctx.watchdog.run();
    const told = () => ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waited%for your decision'`);
    expect(await told()).toHaveLength(1);
    expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "owner_reminder"))).toHaveLength(1);
  });

  it("rule 2: a reminder about an open card updates the card's one Notifications row and adds no flag (BOS-3724)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [waiting] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: waiting!.id });
    // The card already has its one row in Notifications, which the owner read.
    expect(await ctx.notes.syncDecisions()).toBe(1);
    await ctx.db.update(notifications).set({ readAt: ctx.now() }).where(eq(notifications.decisionId, waiting!.id));
    await ctx.watchdog.run();
    ctx.advance(2);
    await ctx.watchdog.run();
    ctx.advance(24 * 60);
    await ctx.watchdog.run();
    // No separate "has waited ... for your decision" flag: the card's own row counts the reminder and is unread again.
    expect(await ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waited%for your decision'`)).toHaveLength(0);
    const rows = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, waiting!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ remindedCount: 1, readAt: null });
    expect(rows[0]!.remindedAt).not.toBeNull();
    expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "owner_reminder"))).toHaveLength(1);
    // Answering the card clears that same row, and nothing else is left open for it.
    await ctx.decisions.answer(waiting!.id, "Done");
    const [after] = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, waiting!.id));
    expect(after!.readAt).not.toBeNull();
    // A reminder after the answer touches nothing.
    expect(await ctx.notes.remindCard(waiting!.id)).toBe(false);
  });

  // BOS-3724: one card holding several tickets is still one reminder, not one per ticket.
  it("rule 2: one card holding three tickets counts one reminder (BOS-3724)", async () => {
    await ctx.switchOn();
    const [waiting] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Penpot export ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(600) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: waiting!.id });
    }
    expect(await ctx.notes.syncDecisions()).toBe(1);
    await ctx.db.update(notifications).set({ readAt: ctx.now() }).where(eq(notifications.decisionId, waiting!.id));
    await ctx.watchdog.run();
    ctx.advance(2);
    await ctx.watchdog.run();
    ctx.advance(24 * 60);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waited%for your decision'`)).toHaveLength(0);
    const rows = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, waiting!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ remindedCount: 1, readAt: null });
  });

  // BOS-3724: the "holding up N tickets" page is the card's own row, and answering the card clears it.
  it("urgent page: a decision holding up 3 tickets uses the card's one row, and answering clears it (BOS-3724)", async () => {
    await ctx.switchOn();
    const [big] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Pick a layout?", options: ["A", "B"], recommendedOption: "A", createdAt: ctx.ago(5) }).returning();
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Held ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: big!.id });
    }
    await ctx.watchdog.run();
    const thisCard = () => ctx.db.select().from(notifications).where(or(eq(notifications.decisionId, big!.id), like(notifications.title, "%holding up%")));
    const rows = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, big!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Your decision is holding up 3 tickets", readAt: null });
    expect(rows[0]!.body).toContain("Pick a layout?");
    expect(await thisCard()).toHaveLength(1);
    await ctx.decisions.answer(big!.id, "A");
    const [after] = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, big!.id));
    expect(after!.readAt).not.toBeNull();
    expect(await thisCard()).toHaveLength(1);
  });

  // BOS-4167: the holding-up page quotes a card's question at 140 characters: a real one-line report card (two pages,
  // over 300 characters) shows its page titles, never a raw or cut-off Markdown address.
  it("urgent page: a long report card holding up 3 tickets shows words, never half a link (BOS-4167)", async () => {
    await ctx.switchOn();
    const question = await reportCardQuestion(ctx.db, ctx.companyId, ctx.now());
    expect(question.length).toBeGreaterThan(300);
    const [big] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question, options: ["Got it"], recommendedOption: "Got it", createdAt: ctx.ago(5) }).returning();
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Held ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: big!.id });
    }
    await ctx.watchdog.run();
    const [row] = await ctx.db.select().from(notifications).where(eq(notifications.decisionId, big!.id));
    expect(row).toBeTruthy();
    expect(row!.title).toBe("Your decision is holding up 3 tickets");
    expect(row!.body).toContain(REPORT_TITLE);
    expect(row!.body).toContain(REPORT_TITLE_2);
    expect(row!.body).not.toMatch(/\]\(|#\/wiki\/|\[\[|\]\]/);
  });

  it("rule 2: does not remind the owner about a card they have answered (BOS-175)", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [waiting] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: waiting!.id });
    await ctx.watchdog.run();
    await ctx.decisions.answer(waiting!.id, "Done");
    ctx.advance(2);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waited%for your decision'`)).toHaveLength(0);
  });

  it("rule 3: stays quiet until 'blocked until' plus 2 h", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ systemState: "blocked", stateChangedAt: ctx.ago(2000), blockedUntil: new Date(ctx.now().getTime() + H), blockedUntilReason: "deploy window at noon" });
    await ctx.watchdog.run();
    ctx.advance(179);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    ctx.advance(1);
    await ctx.watchdog.run();
    const [w] = await ctx.smWakes();
    expect(w!.note).toContain("'blocked until' time has passed");
    expect((await ctx.db.select().from(watchdogFlags))[0]!.ticketId).toBe(t.id);
  });

  it("re-flags a review loop on each further send-back", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Bouncy", stateChangedAt: ctx.ago(5) });
    for (let i = 0; i < 3; i++) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested" });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    ctx.advance(5);
    await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested" });
    await ctx.watchdog.run();
    const all = await ctx.smWakes();
    expect(all).toHaveLength(2);
    expect(all[1]!.note).toContain("sent back 4 times");
  });
});

describe("the Scrum Master's actions (BOS-58)", () => {
  /** A ticket the watchdog has flagged and handed to the Scrum Master. */
  const handed = async (patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(130), ...patch });
    await ctx.watchdog.run();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    return t;
  };
  const undo = (r: unknown) => ctx.req("POST", `/api/watchdog-actions/${actionId(r)}/undo`, { reason: "Not needed after all." });

  it("has only reads, ticket_reply and the watchdog tool: it can't move, re-rate, reassign or close tickets", async () => {
    await ctx.switchOn();
    const tools = (await (await client(ctx.sm.id)).listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["board", "list_my_work", "network_guard_addresses", "open_attachment", "ticket_reply", "tickets", "watchdog", "whats_new", "wiki"]);
    for (const name of ["set_ticket_state", "update_ticket", "set_ticket_risk", "assign_ticket", "create_ticket", "nudge", "raise_decision", "schedule_check", "deploy", "review"]) expect(tools).not.toContain(name);
    const t = await ctx.ticket();
    const r = await (await client(ctx.sm.id)).callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "done", summary: "x" } });
    expect(isError(r)).toBe(true);
    const w = await (await client(ctx.sm.id)).callTool({ name: "wiki", arguments: { action: "write", title: "x", body: "y" } });
    expect(textOf(w)).toContain("only read");
    // Other agents keep their tools, and don't get the watchdog's.
    const devTools = (await (await client(ctx.dev.id)).listTools()).tools.map((x) => x.name);
    expect(devTools).toContain("set_ticket_state");
    expect(devTools).not.toContain("watchdog");
  });

  it("acts only on problems it was handed: a ticket the watchdog never flagged is refused", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket();
    const r = await call({ action: "nudge", ticketId: t.id, reason: "Just checking in on this one." });
    expect(textOf(r)).toContain("isn't among the problems");
    expect(await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.dev.id))).toHaveLength(0);
  });

  it("lists only flags it can act on (BOS-857): list, then nudge every listed flag works", async () => {
    await ctx.switchOn();
    const t = await handed();
    // Open flags the Scrum Master can't act on: never handed over, an owner's wait, and an escalated one.
    const never = await ctx.ticket();
    const owner = await ctx.ticket();
    const esc = await ctx.ticket();
    await ctx.db.insert(watchdogFlags).values([
      { companyId: ctx.companyId, ticketId: never.id, rule: "idle_agent" },
      { companyId: ctx.companyId, ticketId: owner.id, rule: "owner_decision_waiting", lastFlaggedAt: ctx.now() },
      { companyId: ctx.companyId, ticketId: esc.id, rule: "idle_agent", lastFlaggedAt: ctx.now(), escalatedAt: ctx.now() },
    ]);
    const listed = JSON.parse(textOf(await call({ action: "list" }))) as Array<{ flagId: string; ticketId: string }>;
    expect(listed.map((f) => f.ticketId)).toEqual([t.id]);
    for (const f of listed) {
      const r = await call({ action: "nudge", ticketId: f.ticketId, reason: "Listed, so it must be actionable." });
      expect(textOf(r)).toContain("Done and logged");
    }
    // Once actioned it is no longer offered.
    expect(textOf(await call({ action: "list" }))).toBe("No open flags.");
  });

  it("nudges with a logged reason, once per hand-off, and the owner's undo takes back a wake not yet delivered", async () => {
    await ctx.switchOn();
    const t = await handed();
    const r = await call({ action: "nudge", ticketId: t.id, reason: "No movement for 2 h; please pick it up or say why it's stuck." });
    expect(isError(r)).toBe(false);
    const [w] = await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.dev.id));
    expect(w!.note).toContain("please pick it up");
    expect(w!.note).toContain("<untrusted");
    const [a] = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "nudge"));
    expect(a).toMatchObject({ actorAgentId: ctx.sm.id, targetAgentId: ctx.dev.id, ticketId: t.id, undoable: true });
    expect(a!.actorRunId).toBeTruthy();
    expect((await ctx.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "watchdog"))))[0]!.summary).toContain("Scrum Master nudged Developer");
    // A reason is required, and a second nudge on the same hand-off is refused.
    expect(isError(await call({ action: "nudge", ticketId: t.id, reason: "" }))).toBe(true);
    expect(textOf(await call({ action: "nudge", ticketId: t.id, reason: "Nudging once more." }))).toContain("already used nudge");

    expect((await undo(r)).statusCode).toBe(200);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.id, w!.id)))[0]!.status).toBe("dropped");
    expect((await undo(r)).statusCode).toBe(409);
    // Undo isn't one of the Scrum Master's tools.
    expect(isError(await call({ action: "undo", actionId: actionId(r) }))).toBe(true);
  });

  it("refuses to undo a wake that was already delivered", async () => {
    await ctx.switchOn();
    const t = await handed();
    const r = await call({ action: "nudge", ticketId: t.id, reason: "Checking in after the stall alert." });
    await ctx.db.update(wakes).set({ status: "launched", runId: randomUUID() }).where(eq(wakes.agentId, ctx.dev.id));
    const u = await undo(r);
    expect(u.statusCode).toBe(409);
    expect(u.json().message).toContain("already delivered");
  });

  it("assigns only unassigned flagged tickets, to a colleague or the CEO, and undo unassigns while nobody changed it since", async () => {
    await ctx.switchOn();
    const t = await handed({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    const stale = await handed();
    expect(textOf(await call({ action: "assign", ticketId: stale.id, to: "ceo", reason: "x".repeat(10) }))).toContain("already assigned");
    expect(isError(await call({ action: "assign", ticketId: t.id, to: "Scrum Master", reason: "self assignment" }))).toBe(true);
    expect(isError(await call({ action: "assign", ticketId: t.id, to: "Wiki Maintainer", reason: "a standing job" }))).toBe(true);
    const r = await call({ action: "assign", ticketId: t.id, to: "ceo", reason: "No obvious role; handing to the CEO." });
    expect(isError(r)).toBe(false);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.assigneeAgentId).toBe(ctx.ceo.id);
    const u = await undo(r);
    expect(u.json().what).toBe("unassigned it again");
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.assigneeAgentId).toBeNull();
    // Once per hand-off, an undone one included.
    expect(textOf(await call({ action: "assign", ticketId: t.id, to: "Developer", reason: "It's code work." }))).toContain("already used assign");

    const other = await handed({ assigneeAgentId: null, stateChangedAt: ctx.ago(60), title: "Another" });
    const again = await call({ action: "assign", ticketId: other.id, to: "Developer", reason: "It's code work." });
    await ctx.db.update(tickets).set({ assigneeAgentId: ctx.ceo.id }).where(eq(tickets.id, other.id));
    expect((await undo(again)).json().message).toContain("changed since");
  });

  it("snoozes up to 48 h, refuses a third snooze in a row, and hands a twice-snoozed flag to the CEO", async () => {
    await ctx.switchOn();
    const t = await ctx.stalled({ title: "Slow burner", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    const [f] = await ctx.db.select().from(watchdogFlags);
    expect(isError(await call({ action: "snooze", flagId: f!.id, hours: 49, reason: "too long" }))).toBe(true);
    const s1 = await call({ action: "snooze", flagId: f!.id, hours: 4, reason: "Waiting on CI, it is fine." });
    expect(isError(s1)).toBe(false);
    // The first wake has run; a still-waiting one would just take the new list into its note.
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    ctx.advance(5 * 60);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(2);
    await call({ action: "snooze", flagId: f!.id, hours: 4, reason: "Still on CI, fine." });
    const third = await call({ action: "snooze", flagId: f!.id, hours: 4, reason: "Once more please." });
    expect(textOf(third)).toContain("snoozed twice in a row");
    ctx.advance(5 * 60);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(2);
    const [esc] = await ctx.db.select().from(wakes).where(eq(wakes.reason, WATCHDOG_ESCALATE_REASON));
    expect(esc).toMatchObject({ agentId: ctx.ceo.id, ticketId: t.id });
    expect(esc!.note).toContain("snoozed it twice in a row");
    expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "auto_escalate"))).toHaveLength(1);
    // Undoing a snooze clears it.
    const [snoozed] = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "snooze")).orderBy(watchdogActions.createdAt);
    expect((await ctx.req("POST", `/api/watchdog-actions/${snoozed!.id}/undo`)).json().what).toBe("cleared the snooze");
  });

  it("re-wakes only after a crashed or ended run and only once, raises an owner decision undo withdraws, and escalates to the CEO", async () => {
    await ctx.switchOn();
    const t = await handed({ stateChangedAt: ctx.ago(300) });
    expect(textOf(await call({ action: "rewake", ticketId: t.id, reason: "try again please" }))).toContain("its last run crashed");
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.ago(120), endedAt: ctx.ago(60), outcome: "error: Out of memory" });
    ctx.advance(130);
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"))).map((f) => f.rule)).toContain("run_crashed");
    expect(isError(await call({ action: "rewake", ticketId: t.id, reason: "The run ran out of memory; carry on." }))).toBe(false);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.dev.id)))[0]!.note).toContain("crashed");
    expect(textOf(await call({ action: "rewake", ticketId: t.id, reason: "And again." }))).toContain("already used rewake");

    // One action per problem: the decision needs a fresh hand-off.
    const handOff = async () => {
      ctx.advance(1);
      await ctx.db.update(watchdogFlags).set({ lastFlaggedAt: ctx.now() }).where(eq(watchdogFlags.ticketId, t.id));
    };
    expect(textOf(await call({ action: "raise_decision", ticketId: t.id, question: "Grant more memory to the runner?", options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "more memory lets the runner run the check without running out", triedFirst: "Re-woke the run; memory is a host setting agents can't change.", reason: "Only the owner can change the host." }))).toContain("one action per problem");
    await handOff();
    const ask = await call({ action: "raise_decision", ticketId: t.id, question: "Grant more memory to the runner?", options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "more memory lets the runner run the check without running out", triedFirst: "Re-woke the run; memory is a host setting agents can't change.", reason: "Only the owner can change the host." });
    expect(isError(ask)).toBe(false);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("blocked");
    await undo(ask);
    const [d] = await ctx.db.select().from(decisions).where(eq(decisions.question, "Grant more memory to the runner?"));
    expect(d!.status).toBe("withdrawn");
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("in_progress");
    expect((await ctx.db.select().from(activity).where(eq(activity.ticketId, t.id))).map((a) => a.summary)).toContain("blocked -> in_progress");

    await handOff();
    expect(isError(await call({ action: "escalate", ticketId: t.id, reason: "Crashed; needs a decision on approach." }))).toBe(false);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id)))[0]!.note).toContain("escalated");
    // Escalated: it's the CEO's now, so the Scrum Master's actions on it stop.
    expect(isError(await call({ action: "nudge", ticketId: t.id, reason: "One more nudge." }))).toBe(true);
  });

  it("hands an escalated ticket to the Scrum Master again once its limit passes with nobody acting, with fresh snoozes", async () => {
    await ctx.switchOn();
    const t = await handed();
    expect(isError(await call({ action: "escalate", ticketId: t.id, reason: "Needs the CEO." }))).toBe(false);
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.ceo.id));
    await ctx.db.update(watchdogFlags).set({ snoozeCount: 2 });
    // Still inside the limit: the CEO has it, nothing new goes out.
    ctx.advance(60);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    expect((await ctx.db.select().from(watchdogFlags))[0]!.escalatedAt).not.toBeNull();
    // Limit passed and the ticket is still stuck: it starts over.
    ctx.advance(70);
    await ctx.watchdog.run();
    const [f] = await ctx.db.select().from(watchdogFlags);
    expect(f).toMatchObject({ escalatedAt: null, snoozeCount: 0, status: "open" });
    expect(await ctx.smWakes()).toHaveLength(2);
  });

  it("an auto-escalation with no CEO doesn't hold back the rest of the list", async () => {
    await ctx.switchOn();
    const a = await ctx.ticket({ title: "Twice snoozed", stateChangedAt: ctx.ago(130) });
    const b = await ctx.ticket({ title: "Fresh one", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    await ctx.db.update(watchdogFlags).set({ snoozeCount: 2, dueAt: ctx.now() }).where(eq(watchdogFlags.ticketId, a.id));
    await ctx.db.update(watchdogFlags).set({ dueAt: ctx.now() }).where(eq(watchdogFlags.ticketId, b.id));
    await ctx.db.update(agents).set({ retiredAt: ctx.now() }).where(eq(agents.id, ctx.ceo.id));
    await ctx.watchdog.run();
    const wakesNow = await ctx.smWakes();
    expect(wakesNow).toHaveLength(2);
    expect(wakesNow[1]!.note).toContain("Fresh one");
  });

  it("doesn't re-flag a problem that cleared and came back until its limit has passed since the last hand-off", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ stateChangedAt: ctx.ago(300) });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.ago(120), endedAt: ctx.ago(60), outcome: "end_turn" });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    // Re-woken: a run starts (the flag clears), then ends without moving the ticket again.
    const [r] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.now() }).returning();
    ctx.advance(5);
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags))[0]!.status).toBe("closed");
    await ctx.db.update(runs).set({ endedAt: ctx.now(), outcome: "end_turn" }).where(eq(runs.id, r!.id));
    ctx.advance(50);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    ctx.advance(70);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(2);
  });

  it("only the Scrum Master can act, and only on its own company's tickets", async () => {
    await ctx.switchOn();
    const t = await handed();
    await expect(ctx.watchdog.nudge(ctx.companyId, ctx.dev.id, randomUUID(), { ticketId: t.id, reason: "not me" })).rejects.toThrow("Only the company's Scrum Master");
    const other = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const [foreign] = await ctx.db.insert(tickets).values({ companyId: other.company.id, projectId: (await ctx.req("POST", `/api/companies/${other.company.id}/projects`, { name: "P" })).json().id, title: "Theirs" }).returning();
    expect(textOf(await call({ action: "nudge", ticketId: foreign!.id, reason: "cross company" }))).toContain("No ticket with that ID");
  });
});

describe("the hourly cap (BOS-58)", () => {
  it("pauses the watchdog for the hour, tells the owner once, refuses actions in that hour, and resumes by itself after it", async () => {
    await ctx.switchOn({ maxNudgesPerHour: 2 });
    const ts = [];
    for (const title of ["One", "Two", "Three"]) ts.push(await ctx.ticket({ title, stateChangedAt: ctx.ago(130) }));
    await ctx.watchdog.run();
    await call({ action: "nudge", ticketId: ts[0]!.id, reason: "first nudge here" });
    await call({ action: "nudge", ticketId: ts[1]!.id, reason: "second action" });
    const over = await call({ action: "nudge", ticketId: ts[2]!.id, reason: "third one trips it" });
    expect(textOf(over)).toContain("hourly limit");
    const st = await ctx.watchdog.status(ctx.companyId);
    // A breach pauses; it does not leave the watchdog switched off.
    expect(st.settings.enabled).toBe(true);
    expect(st.pausedUntil).not.toBeNull();
    expect(st.trippedReason).toContain("more than 2 actions");
    expect((await ctx.db.select().from(decisions)).filter((d) => d.question.includes("paused itself"))).toHaveLength(1);
    // BOS-1015: the Scrum Master is the problem, so the card starts at the CEO and is not the owner's.
    const [tripCard] = (await ctx.db.select().from(decisions)).filter((d) => d.question.includes("paused itself"));
    expect(tripCard).toMatchObject({ tier: "ceo" });
    expect((tripCard!.context as { ladder: { rung: string } }).ladder.rung).toBe("ceo");
    // The trip is the Page-level problem: the owner is paged straight away, once.
    const pages = (await ctx.db.select().from(notifications)).filter((n) => n.level === "page");
    expect(pages.map((n) => n.title)).toEqual(["The watchdog paused itself for an hour"]);
    // The cap still holds within the hour: actions and the sweep are refused, and nothing more is sent.
    expect(textOf(await call({ action: "nudge", ticketId: ts[2]!.id, reason: "after the trip" }))).toContain("paused");
    expect((await ctx.db.select().from(decisions)).filter((d) => d.question.includes("paused itself"))).toHaveLength(1);
    const wakesAtTrip = (await ctx.smWakes()).length;
    const sweptAtTrip = (await ctx.watchdog.status(ctx.companyId)).lastSweepAt ?? new Date(0);
    ctx.advance(30);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(wakesAtTrip);
    expect((await ctx.watchdog.status(ctx.companyId)).pausedUntil).not.toBeNull();
    // Once the hour is over the next sweep resumes it with no owner action, and the log is clear again.
    ctx.advance(31);
    await ctx.watchdog.run();
    const after = await ctx.watchdog.status(ctx.companyId);
    expect(after.trippedAt).toBeNull();
    expect(after.pausedUntil).toBeNull();
    expect(after.settings.enabled).toBe(true);
    expect(after.lastSweepAt!.getTime()).toBeGreaterThan(sweptAtTrip.getTime());
    expect(textOf(await call({ action: "nudge", ticketId: ts[2]!.id, reason: "next hour works" }))).not.toContain("paused");
  });

  it("a watchdog the owner switched off during a pause stays off after the hour", async () => {
    await ctx.switchOn({ maxNudgesPerHour: 1 });
    const ts = [await ctx.ticket({ title: "A", stateChangedAt: ctx.ago(130) }), await ctx.ticket({ title: "B", stateChangedAt: ctx.ago(130) })];
    await ctx.watchdog.run();
    await call({ action: "nudge", ticketId: ts[0]!.id, reason: "first nudge here" });
    await call({ action: "nudge", ticketId: ts[1]!.id, reason: "second trips it" });
    await ctx.watchdog.update(ctx.companyId, { enabled: false });
    ctx.advance(61);
    await ctx.watchdog.run();
    expect((await ctx.watchdog.status(ctx.companyId)).settings.enabled).toBe(false);
  });


  it("a log row without an \"after\" still counts toward the cap (BOS-166 hardening)", async () => {
    await ctx.switchOn({ maxNudgesPerHour: 1 });
    const ts = [await ctx.ticket({ title: "A", stateChangedAt: ctx.ago(130) })];
    // A real action written without the optional before/after columns must still be seen as spent.
    await ctx.db.insert(watchdogActions).values({ companyId: ctx.companyId, kind: "nudge", targetAgentId: ctx.dev.id, ticketId: ts[0]!.id, reason: "no detail" });
    const s = readWatchdogSettings((await ctx.db.select().from(companies).where(eq(companies.id, ctx.companyId)))[0]!.watchdog);
    await expect(ctx.watchdog.capOrFail(ctx.companyId, s)).rejects.toThrow(/hourly limit/);
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).not.toBeNull();
  });

  it("caps Scrum Master wakes per hour too", async () => {
    await ctx.switchOn({ maxSmRunsPerHour: 1, unassignedMinutes: 1 });
    await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    ctx.advance(2);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).not.toBeNull();
  });

  it("G6 (BOS-78): switching the watchdog off in Settings stops the next sweep acting on an already-flagged ticket, and switching it on resumes", async () => {
    await ctx.switchOn();
    const t = await ctx.stalled({ title: "Stuck for a while", stateChangedAt: ctx.ago(130) });
    // 1. On, with a due stuck ticket: the sweep acts (one wake, one open flag).
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id)))[0]!.status).toBe("open");
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    // 2. The owner switches it off, with the same call Settings makes.
    const off = await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { enabled: false });
    expect(off.statusCode).toBe(200);
    expect(off.json().settings.enabled).toBe(false);
    // 3. By the next sweep the flag's limit has passed, so it would be handed on again, but nothing happens.
    ctx.advance(130);
    const wakesBefore = (await ctx.db.select().from(wakes)).length;
    const activityBefore = (await ctx.db.select().from(activity)).length;
    const actionsBefore = (await ctx.db.select().from(watchdogActions)).length;
    const flagsBefore = await ctx.db.select().from(watchdogFlags);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    expect(await ctx.db.select().from(wakes)).toHaveLength(wakesBefore);
    expect(await ctx.db.select().from(activity)).toHaveLength(activityBefore);
    expect(await ctx.db.select().from(watchdogActions)).toHaveLength(actionsBefore);
    expect(await ctx.db.select().from(watchdogFlags)).toEqual(flagsBefore);
    // A nudge from the Scrum Master is refused too, and leaves no trace.
    expect(textOf(await call({ action: "nudge", ticketId: t.id, reason: "owner switched it off" }))).toContain("switched off");
    expect(await ctx.db.select().from(watchdogActions)).toHaveLength(actionsBefore);
    // 4. Switched back on, the next sweep acts again.
    expect((await ctx.switchOn()).settings.enabled).toBe(true);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(2);
    expect(isError(await call({ action: "nudge", ticketId: t.id, reason: "back on, chasing it" }))).toBe(false);
    expect(await ctx.db.select().from(watchdogActions).where(and(eq(watchdogActions.ticketId, t.id), eq(watchdogActions.kind, "nudge")))).toHaveLength(1);
  });
});

describe("BOS-4702: no re-wake for a ticket already in review, watching or done, or with a wake queued", () => {
  it("rewakeBlocked names the reason for each case and lets active work with no queued wake through", async () => {
    for (const state of ["review", "watching", "done"] as const) {
      const t = await ctx.ticket({ title: `In ${state}`, systemState: state });
      expect(await rewakeBlocked(ctx.db, t.id, ctx.dev.id)).toContain(state);
    }
    const t = await ctx.ticket({ title: "Working" });
    expect(await rewakeBlocked(ctx.db, t.id, ctx.dev.id)).toBeNull();
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, reason: WATCHDOG_REWAKE_REASON, status: "queued", createdAt: ctx.now() });
    expect(await rewakeBlocked(ctx.db, t.id, ctx.dev.id)).toContain("wake queued");
  });

  it("the Scrum Master's rewake refuses each case without creating a wake, spending an action or pausing", async () => {
    await ctx.switchOn();
    const handed = (ticketId: string) =>
      ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId, rule: "run_crashed", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { runOutcome: "error: boom" } });
    for (const state of ["review", "watching", "done"] as const) {
      const t = await ctx.ticket({ title: `No rewake ${state}`, systemState: state });
      await handed(t.id);
      await expect(ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: t.id, reason: "skip it" })).rejects.toThrow(/No re-wake was sent/);
    }
    const t = await ctx.ticket({ title: "Already queued" });
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, reason: "assigned", status: "queued", createdAt: ctx.now() });
    await handed(t.id);
    await expect(ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: t.id, reason: "skip it" })).rejects.toThrow(/already has a wake queued/);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, WATCHDOG_REWAKE_REASON))).toHaveLength(0);
    expect(await ctx.db.select().from(watchdogActions).where(inArray(watchdogActions.kind, ["rewake", "tripped"]))).toHaveLength(0);
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
  });

  it("twelve skipped re-wakes do not count towards the cap or pause the watchdog", async () => {
    await ctx.switchOn();
    const states = ["review", "watching", "done"] as const;
    for (let i = 0; i < 12; i++) {
      const t = await ctx.ticket({ title: `Skip ${i}`, systemState: states[i % states.length]! });
      await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "run_crashed", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: {} });
      await expect(ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: t.id, reason: "skip me" })).rejects.toThrow(/No re-wake was sent/);
    }
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, WATCHDOG_REWAKE_REASON))).toHaveLength(0);
    expect(await ctx.db.select().from(watchdogActions).where(inArray(watchdogActions.kind, ["rewake", "tripped"]))).toHaveLength(0);
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
  });

  it("twelve re-wakes whose wakes were dropped later do not count: a real re-wake still goes through and does not pause", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "To rewake" });
    for (let i = 0; i < 12; i++) {
      const [w] = await ctx.db
        .insert(wakes)
        .values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, reason: WATCHDOG_REWAKE_REASON, status: "dropped", statusReason: "the ticket is already in review, so there was nothing to do", createdAt: ctx.now() })
        .returning();
      await ctx.db.insert(watchdogActions).values({ companyId: ctx.companyId, kind: "rewake", ticketId: t.id, targetAgentId: ctx.dev.id, reason: "fixed step", after: { wakeIds: [w!.id], auto: true }, createdAt: ctx.now() });
    }
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "run_crashed", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: {} });
    await ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: t.id, reason: "a real one now" });
    const st = await ctx.watchdog.status(ctx.companyId);
    expect(st.trippedAt).toBeNull();
    expect((await ctx.db.select().from(wakes)).filter((w) => w.reason === WATCHDOG_REWAKE_REASON && w.status === "queued")).toHaveLength(1);
  });

  it("the cap still pauses the watchdog when more than 12 actions really reach someone in an hour", async () => {
    await ctx.switchOn();
    const ts = [];
    for (let i = 0; i < 13; i++) ts.push(await ctx.ticket({ title: `Live ${i}` }));
    for (const t of ts) await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "run_crashed", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: {} });
    for (let i = 0; i < 12; i++) await ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: ts[i]!.id, reason: "real action" });
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
    await expect(ctx.watchdog.rewake(ctx.companyId, ctx.sm.id, randomUUID(), { ticketId: ts[12]!.id, reason: "thirteenth trips it" })).rejects.toThrow(/hourly limit/);
    const st = await ctx.watchdog.status(ctx.companyId);
    expect(st.trippedAt).not.toBeNull();
    expect(st.trippedReason).toContain("more than 12 actions");
  });
});

describe("the read API and backtest (BOS-58)", () => {
  it("lists flags and actions for the activity view, and backtests the rules over history", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60), createdAt: ctx.ago(60) });
    await ctx.watchdog.run();
    const flags = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/flags?status=open`)).json();
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ ticketId: t.id, rule: "unassigned", ticketTitle: "Add rate limiting" });
    const acts = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/actions`)).json();
    // After 08:00 owner time the same sweep also sends the daily summary, so look for the wake rather than the first row.
    expect(acts.find((a: { kind: string }) => a.kind === "sweep_wake")).toMatchObject({ kind: "sweep_wake", actorName: "Boss Man" });
    const bt = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/backtest?days=1`)).json();
    expect(bt.flags.some((f: { ticketId: string; rule: string }) => f.ticketId === t.id && f.rule === "unassigned")).toBe(true);
    expect(bt.scrumMasterWakes).toBeGreaterThan(0);
    expect(bt.caveats.length).toBeGreaterThan(0);
  });

  it("the backtest counts one wake per sweep, however many flags the sweep hands over", async () => {
    await ctx.switchOn();
    for (let i = 0; i < 5; i++) await ctx.ticket({ title: `Loose ${i}`, assigneeAgentId: null, stateChangedAt: ctx.ago(60), createdAt: ctx.ago(60) });
    const bt = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/backtest?days=1`)).json();
    expect(bt.flags.length).toBeGreaterThanOrEqual(5);
    expect(bt.scrumMasterWakes).toBeLessThan(bt.flags.length);
    expect(bt.busiestHourWakes).toBeLessThanOrEqual(bt.scrumMasterWakes);
  });
});

describe("back-off for repeat flags and scheduled checks (BOS-121)", () => {
  const MIN = 60_000;
  /** Sweeps every 5 minutes for the given time; returns the minutes (from the first sweep) at which the Scrum Master was woken. */
  const sweepFor = async (minutes: number) => {
    const woken: number[] = [];
    let seen = (await ctx.smWakes()).length;
    for (let m = 0; m <= minutes; m += 5) {
      await ctx.watchdog.run();
      const n = (await ctx.smWakes()).length;
      if (n > seen) woken.push(m);
      seen = n;
      await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
      ctx.advance(5);
    }
    return woken;
  };

  it("a ticket stuck for hours is handed on after the limit, then twice that, then four times, not every limit", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    await ctx.stalled({ stateChangedAt: ctx.ago(60) });
    // Without back-off this would be woken at 0, 60, 120, 180 and 240.
    expect(await sweepFor(300)).toEqual([0, 60, 180]);
  });

  it("starts over when the ticket gets a comment between hand-offs", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    ctx.advance(30);
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, ticketId: t.id, kind: "message", summary: "Replied: still waiting", at: ctx.now() });
    ctx.advance(30);
    // Second hand-off at 60 minutes; the comment means the third waits one limit again, not two.
    expect((await sweepFor(90)).map((m) => m + 60)).toEqual([60, 120]);
  });

  it("still gives a flag to the CEO after two snoozes, however far the back-off has gone", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    await ctx.db.update(watchdogFlags).set({ snoozeCount: 2, backoffSteps: 5, dueAt: ctx.now() }).where(eq(watchdogFlags.ticketId, t.id));
    await ctx.watchdog.run();
    const [f] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(f!.escalatedAt).not.toBeNull();
  });

  it("never flags a ticket whose assignee has a check scheduled for later, and flags it again once there is none", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(600), monitorAt: new Date(ctx.now().getTime() + 2 * H), monitorNote: "CI" });
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags)).toHaveLength(0);
    expect(await ctx.smWakes()).toHaveLength(0);
    await ctx.db.update(tickets).set({ monitorAt: null }).where(eq(tickets.id, t.id));
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags)).map((f) => f.rule)).toEqual(["stale_in_progress"]);
  });

  // BOS-1907 criterion 6 and 7: a merged ticket in Blocked is quiet until its watch ends, then the usual hand-off follows
  // (the assignee first); the watchdog never opens an owner flag for it. An existing row with no watch recorded gets 14 days from go-live.
  // DR-080 step B: the state decides. A merged ticket in Watching is never flagged, however old; the same merged ticket left
  // in Blocked is an ordinary Blocked ticket (no derived "in its watch" exemption), so the usual limit flags it.
  it("a merged ticket in Watching is never flagged; the same ticket in Blocked is flagged like any other", async () => {
    await ctx.switchOn();
    const days = (n: number) => new Date(ctx.now().getTime() + n * 24 * H);
    const base = { stateChangedAt: ctx.ago(60 * 24 * 20), mergeCommit: "a".repeat(40), mergedAt: days(-20), liveAt: days(-20) };
    const watching = await ctx.ticket({ ...base, systemState: "watching" as const, title: "Watching, past its date", watchingFor: "a week of real use", watchUntil: days(-1) });
    const blocked = await ctx.ticket({ ...base, systemState: "blocked" as const, title: "Merged but left in Blocked" });
    await ctx.watchdog.run();
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"));
    const flagged = new Set(flags.map((f) => f.ticketId));
    expect(flagged.has(watching.id)).toBe(false);
    expect(flagged.has(blocked.id)).toBe(true);
    expect(flags.some((f) => f.rule === "owner_decision_waiting")).toBe(false);
  });

  // BOS-3104: a check ticket (checksTicketId) has no merge of its own. Boss Man opens them in Blocked with no date
  // (BOS-3016), and they went "Looks stuck" after the normal Blocked limit while the lane said "Nothing is stuck". Its
  // watch runs from its build's go-live (the build closed and done, as at go-live), or to its own date when it has one.
  it("a check ticket in Watching is never flagged, at any age; one in Blocked behind an unmerged build is", async () => {
    await ctx.switchOn();
    const days = (n: number) => new Date(ctx.now().getTime() + n * 24 * H);
    const build = (liveDaysAgo: number) => ctx.ticket({ title: `Build live ${liveDaysAgo} days ago`, systemState: "done", mergeCommit: "b".repeat(40), mergedAt: days(-liveDaysAgo), liveAt: days(-liveDaysAgo) });
    const check = async (b: { id: string }, patch: Partial<typeof tickets.$inferInsert> = {}) => ctx.ticket({ title: "Watch for criterion 4", systemState: "watching", stateChangedAt: ctx.ago(60 * 24 * 5), checksTicketId: b.id, checksCriterion: 4, ...patch });
    const fresh = await check(await build(1));
    const ownDate = await check(await build(20), { stateChangedAt: ctx.ago(60 * 48), watchingFor: "the next runner update", watchTrigger: "runner_update", watchUntil: days(5) });
    const ended = await check(await build(20));
    const unmerged = await check(await ctx.ticket({ title: "Build not merged", systemState: "review" }), { systemState: "blocked" });
    await ctx.watchdog.run();
    const flagged = new Set((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"))).map((f) => f.ticketId));
    expect(flagged.has(fresh.id)).toBe(false);
    expect(flagged.has(ownDate.id)).toBe(false);
    expect(flagged.has(ended.id)).toBe(false);
    expect(flagged.has(unmerged.id)).toBe(true);
  });

  // BOS-3104 through the BOS-3016 path itself: a watch criterion set on a merged, live build opens a check ticket with
  // no date of its own (BOS-3027 to 3033). Since DR-080 (BOS-3108) it opens in Watching, which the watchdog never
  // flags: the watch end sweep closes it instead (event-check-end), so it stays quiet after the watch has ended too.
  it("a check ticket opened by Boss Man after merge (BOS-3016) opens in Watching and the watchdog leaves it alone", async () => {
    await ctx.switchOn();
    const days = (n: number) => new Date(ctx.now().getTime() + n * 24 * H);
    const watch = { text: "Over 3 days live, no main CI run is cancelled for a higher priority waiting request", after: "merge" as const };
    const build = await ctx.ticket({ title: "Build with a watch", systemState: "blocked", mergeCommit: "c".repeat(40), mergedAt: days(-2), liveAt: days(-2), acceptanceCriteria: ["Unit test", watch], stateNote: "1 pass" });
    const [made] = await openLongWatchChecks(ctx.db, ctx.work, build.id, { byAgentId: null });
    expect(made).toBeDefined();
    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, build.id));
    const [check] = await ctx.db.select().from(tickets).where(eq(tickets.id, made!.id));
    expect([check!.systemState, check!.watchUntil, check!.mergeCommit]).toEqual(["watching", null, null]);
    await ctx.db.update(tickets).set({ stateChangedAt: ctx.ago(60 * 24 * 2), lastActivityAt: ctx.ago(60 * 24 * 2) }).where(eq(tickets.id, check!.id));
    const openOn = async () => (await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.status, "open"), eq(watchdogFlags.ticketId, check!.id)))).map((f) => f.rule);
    await ctx.watchdog.run();
    expect(await openOn()).toEqual([]);
    await ctx.db.update(tickets).set({ mergedAt: days(-15), liveAt: days(-15) }).where(eq(tickets.id, build.id));
    await ctx.watchdog.run();
    expect(await openOn()).toEqual([]);
  });

  // DR-080 step B: Blocked with its own date still trips blocked_until_passed; a Watching ticket has no such date and is skipped.
  it("a Blocked ticket's own date is flagged once it has passed; a Watching ticket never is", async () => {
    await ctx.switchOn();
    const days = (n: number) => new Date(ctx.now().getTime() + n * 24 * H);
    const base = { stateChangedAt: ctx.ago(60 * 24 * 2), liveAt: days(-2), watchingFor: "a week of real use", watchUntil: days(10) };
    const passed = await ctx.ticket({ ...base, systemState: "blocked" as const, title: "Date passed", blockedUntil: days(-1), blockedUntilReason: "waiting for the check" });
    const ahead = await ctx.ticket({ ...base, systemState: "blocked" as const, title: "Date ahead", blockedUntil: days(1), blockedUntilReason: "waiting for the check" });
    const watching = await ctx.ticket({ ...base, systemState: "watching" as const, title: "Watching", mergeCommit: "a".repeat(40), mergedAt: days(-2) });
    await ctx.watchdog.run();
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"));
    expect(flags.filter((f) => f.ticketId === passed.id).map((f) => f.rule)).toEqual(["blocked_until_passed"]);
    expect(flags.some((f) => f.ticketId === ahead.id)).toBe(false);
    expect(flags.some((f) => f.ticketId === watching.id)).toBe(false);
  });

  it("the backtest gives an idle ticket at most two hand-offs in four hours", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(230), createdAt: ctx.ago(230) });
    const bt = await ctx.watchdog.backtest(ctx.companyId, 1);
    const flags = bt.flags.filter((f) => f.ticketId === t.id);
    expect(flags).toHaveLength(1);
    // Hand-offs at 1 h and 2 h idle; the next would be at 4 h.
    expect(flags[0]!.handOffs).toBe(2);
    expect(bt.scrumMasterWakes).toBe(2);
  });

  it("BOS-1167: no review_loop flag while a review hold is open; after it ends only later send-backs count", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Held on purpose", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(600) });
    for (const mins of [500, 400, 300, 200]) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(mins) });
    const [hold] = await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "Hold until 18 Nov", releaseAt: ctx.ago(-1000) }).returning();
    await ctx.watchdog.run();
    const loops = async () => (await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, t.id), eq(watchdogFlags.rule, "review_loop"), eq(watchdogFlags.status, "open")))).length;
    expect(await loops()).toBe(0);
    // The hold ends: the four send-backs before it no longer count.
    await ctx.db.update(reviewHolds).set({ status: "released", closedAt: ctx.ago(60) }).where(eq(reviewHolds.id, hold!.id));
    await ctx.watchdog.run();
    expect(await loops()).toBe(0);
    // Send-backs after the hold count again.
    for (const mins of [50, 40, 30]) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(mins) });
    await ctx.watchdog.run();
    expect(await loops()).toBe(1);
  });

  it("BOS-1199: the backtest replays review holds like the live rule", async () => {
    await ctx.switchOn();
    const mk = async (title: string) => {
      const t = await ctx.ticket({ title, stateChangedAt: ctx.ago(30), createdAt: ctx.ago(600) });
      for (const mins of [500, 400, 300, 200]) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(mins) });
      return t;
    };
    const held = await mk("Held all along");
    await ctx.db.insert(reviewHolds).values({ ticketId: held.id, reason: "hold", createdAt: ctx.ago(550) });
    const released = await mk("Released later");
    await ctx.db.insert(reviewHolds).values({ ticketId: released.id, reason: "hold", status: "released", createdAt: ctx.ago(550), closedAt: ctx.ago(60) });
    const bouncing = await mk("Never held");
    for (const mins of [50, 40, 30]) await ctx.db.insert(ticketReviews).values({ ticketId: released.id, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(mins) });
    const bt = await ctx.watchdog.backtest(ctx.companyId, 1);
    const loops = (id: string) => bt.flags.filter((f) => f.ticketId === id && f.rule === "review_loop");
    expect(loops(held.id)).toHaveLength(0);
    // Flags only on the send-backs after the release, not the four before it.
    expect(loops(released.id)).toHaveLength(1);
    expect(new Date(loops(released.id)[0]!.firstAt).getTime()).toBeGreaterThanOrEqual(ctx.ago(50).getTime());
    expect(loops(bouncing.id)).toHaveLength(1);
  });

  // QA gap tests for BOS-1167 (BOS-1200). Every time is ctx.ago(): the test clock, never a separate "now".
  describe("review_loop and review holds (BOS-1167, QA)", () => {
    const sendBacks = async (ticketId: string, minsAgo: number[]) => {
      for (const m of minsAgo) await ctx.db.insert(ticketReviews).values({ ticketId, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(m) });
    };
    const loops = async (ticketId: string) => (await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, ticketId), eq(watchdogFlags.rule, "review_loop"), eq(watchdogFlags.status, "open")))).length;

    it("a bouncing ticket that never had a hold is still flagged", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ title: "Bouncy, never held", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(600) });
      await sendBacks(t.id, [500, 400, 300, 200]);
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(1);
    });

    it("a hold that was cancelled (pass withdrawn) ends like a released one: earlier send-backs stop counting", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ title: "Hold cancelled", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(600) });
      await sendBacks(t.id, [500, 400, 300, 200]);
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "Hold", status: "cancelled", closedAt: ctx.ago(100) });
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(0);
      await sendBacks(t.id, [50, 40, 30]);
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(1);
    });

    it("a send-back at the very moment the hold ended does not count; one a minute later does", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ title: "Edge of the hold", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(600) });
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "Hold", status: "released", closedAt: ctx.ago(100) });
      await sendBacks(t.id, [100, 100, 100, 100]);
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(0);
      await sendBacks(t.id, [99, 98, 97, 96]);
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(1);
    });

    it("two holds in a row: only send-backs after the LAST one count", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ title: "Held twice", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(900) });
      await sendBacks(t.id, [800, 790]);
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "First", status: "released", closedAt: ctx.ago(700) });
      // Four send-backs between the two holds: they would flag if the first hold's end were used.
      await sendBacks(t.id, [600, 590, 580, 570]);
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "Second", status: "released", closedAt: ctx.ago(300) });
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(0);
      await sendBacks(t.id, [50, 40, 30]);
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(1);
    });

    it("an open second hold silences the flag even when send-backs follow the first hold", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ title: "Re-held", stateChangedAt: ctx.ago(30), createdAt: ctx.ago(900) });
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "First", status: "released", closedAt: ctx.ago(700) });
      await sendBacks(t.id, [600, 590, 580, 570]);
      await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "Second", status: "open" });
      await ctx.watchdog.run();
      expect(await loops(t.id)).toBe(0);
    });
  });

  it("the backtest hands a review loop off again in the sweep where it is sent back once more", async () => {
    await ctx.switchOn({ reviewHours: 6 });
    const t = await ctx.ticket({ title: "Bouncy", stateChangedAt: ctx.ago(230), createdAt: ctx.ago(230) });
    for (const mins of [200, 190, 180, 100]) await ctx.db.insert(ticketReviews).values({ ticketId: t.id, reviewer: "Senior Developer", verdict: "changes_requested", createdAt: ctx.ago(mins) });
    const bt = await ctx.watchdog.backtest(ctx.companyId, 1);
    const loop = bt.flags.filter((f) => f.ticketId === t.id && f.rule === "review_loop");
    expect(loop).toHaveLength(1);
    // Handed off when it first tripped (third send-back) and again at the fourth, long before the review limit ran out.
    expect(loop[0]!.handOffs).toBe(2);
  });

  it("the backtest reads scheduled checks back from the activity log", async () => {
    await ctx.switchOn({ inProgressHours: 1 });
    const checked = await ctx.ticket({ title: "Waiting on CI", stateChangedAt: ctx.ago(600), createdAt: ctx.ago(600) });
    const plain = await ctx.ticket({ title: "Forgotten", stateChangedAt: ctx.ago(600), createdAt: ctx.ago(600) });
    const until = ctx.ago(60);
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, ticketId: checked.id, agentId: ctx.dev.id, kind: "monitor", summary: `Developer scheduled a check for ${until.toISOString()}: CI`, at: ctx.ago(590) });
    const bt = await ctx.watchdog.backtest(ctx.companyId, 1);
    const first = (id: string) => new Date(bt.flags.find((f) => f.ticketId === id)!.firstAt).getTime();
    expect(first(plain.id)).toBeLessThan(ctx.ago(400).getTime());
    // Quiet while the check was pending; flagged only after it ran out.
    expect(first(checked.id)).toBeGreaterThanOrEqual(until.getTime());
  });
});

describe("hardening from the adversarial review (BOS-74, BOS-75)", () => {
  const handed = async (patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = await ctx.stalled({ stateChangedAt: ctx.ago(130), ...patch });
    await ctx.watchdog.run();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
    return t;
  };

  it("F1: a busy board is one run per sweep, lists every problem, and does not trip the cap", async () => {
    await ctx.switchOn();
    for (let i = 0; i < 40; i++) await ctx.ticket({ title: `Loose ${i}`, assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    for (let i = 0; i < 6; i++) {
      await ctx.watchdog.run();
      await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.agentId, ctx.sm.id));
      ctx.advance(5);
    }
    const ws = await ctx.smWakes();
    // Sweeps at 0, 5, 10, 15, 20 and 25 minutes: one wake with all 40, then the next one when the 15-minute limit passes.
    expect(ws).toHaveLength(2);
    expect(ws[0]!.note).toContain("40 ticket problems");
    expect(ws[0]!.note).toContain('"Loose 39"');
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
  });

  it("F1: when the cap does trip, the owner is told how many problems were due and from which rule", async () => {
    await ctx.switchOn({ maxSmRunsPerHour: 1, unassignedMinutes: 1 });
    for (let i = 0; i < 3; i++) await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    ctx.advance(2);
    await ctx.watchdog.run();
    expect((await ctx.watchdog.status(ctx.companyId)).trippedReason).toContain("3 problems were due: 3 nobody is assigned");
  });

  it("F1: the backtest counts a sweep as one wake and reports when the cap would trip", async () => {
    for (let i = 0; i < 40; i++) await ctx.ticket({ title: `Loose ${i}`, assigneeAgentId: null, stateChangedAt: ctx.ago(120), createdAt: ctx.ago(120) });
    const quiet = await ctx.watchdog.backtest(ctx.companyId, 1);
    expect(quiet.wouldTripCap).toBe(false);
    expect(quiet.tripAt).toBeNull();
    await ctx.watchdog.update(ctx.companyId, { maxSmRunsPerHour: 1, unassignedMinutes: 15 });
    const tight = await ctx.watchdog.backtest(ctx.companyId, 1);
    expect(tight.wouldTripCap).toBe(true);
    expect(tight.tripAt).not.toBeNull();
  });

  it("F3: a stuck ticket with a queued wake is flagged when its assignee is paused, and not when the wake will happen", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ stateChangedAt: ctx.ago(600) });
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, reason: "message", status: "queued", priority: 2, causationDepth: 0 });
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags)).toHaveLength(0);
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    await ctx.db.update(wakes).set({ statusReason: "agent paused" }).where(eq(wakes.agentId, ctx.dev.id));
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags)).map((f) => f.rule)).toEqual(["idle_agent"]);
  });

  describe("work held by the subscription usage limit (BOS-450)", () => {
    const QUOTA = "subscription seven_day window nearly used up";
    const held = async (ticketId: string, minutes: number, extra: Partial<typeof wakes.$inferInsert> = {}) =>
      (await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId, reason: "message", status: "deferred", statusReason: QUOTA, priority: 2, causationDepth: 0, createdAt: ctx.ago(minutes), ...extra }).returning())[0]!;
    const alerts = () => ctx.db.select().from(decisions).where(sql`${decisions.context}->'ladder'->>'kind' = 'quota_held'`);
    const account = async (name: string) => (await ctx.req("POST", "/api/funding-sources", { name, kind: "subscription", provider: "anthropic" })).json() as { id: string };

    it("a quota-held wake is not a plan: the stall rule still flags the ticket", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ stateChangedAt: ctx.ago(600) });
      await held(t.id, 5);
      await ctx.watchdog.run();
      expect((await ctx.db.select().from(watchdogFlags)).map((f) => f.rule)).toEqual(["idle_agent"]);
    });

    it("one alert to the CEO once a wake has been held an hour, naming agent, ticket, window and held time; none before", async () => {
      await ctx.switchOn();
      const fs = await account("Claude Max");
      await ctx.db.update(agents).set({ fundingSourceId: fs.id }).where(eq(agents.id, ctx.dev.id));
      const t = await ctx.ticket({ stateChangedAt: ctx.ago(600) });
      const w = await held(t.id, 59);
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(0);
      ctx.advance(2);
      await ctx.watchdog.run();
      const list = await alerts();
      expect(list).toHaveLength(1);
      expect((list[0]!.context as { ladder: { groupBy: string } }).ladder.groupBy).toBe(`quota-held:${ctx.companyId}:${fs.id}:seven_day`);
      expect(list[0]!.question).toContain("Developer");
      expect(list[0]!.question).toContain("Add rate limiting");
      expect(list[0]!.question).toContain("seven_day");
      expect(list[0]!.question).toContain("held 61 minutes");
      expect(list[0]!.question).toContain("No other account is set up");
      expect((await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "quota_held_alert")))).toHaveLength(1);
    });

    it("an urgent ticket's wake alerts after 30 minutes", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ urgent: true });
      await held(t.id, 31);
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(1);
    });

    it("a merge wake is not exempt", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket({ systemState: "review" });
      await held(t.id, 90, { reason: "merge shepherd" });
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(1);
    });

    it("a wake behind a paused agent raises no quota alert", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket();
      await held(t.id, 120, { statusReason: "agent paused" });
      await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(0);
    });

    it("the next tick does not alert again, even after the card is answered", async () => {
      await ctx.switchOn();
      const t = await ctx.ticket();
      await held(t.id, 90);
      await ctx.watchdog.run();
      ctx.advance(10);
      await ctx.watchdog.run();
      ctx.advance(10);
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(1);
      await ctx.db.update(decisions).set({ status: "answered", dedupeKey: null }).where(sql`${decisions.context}->'ladder'->>'kind' = 'quota_held'`);
      ctx.advance(10);
      await ctx.watchdog.run();
      expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "quota_held_alert"))).toHaveLength(1);
      expect(await ctx.db.select().from(decisions).where(like(decisions.question, "%usage limit%"))).toHaveLength(1);
    });

    it("with 10 wakes held by one account limit, exactly one card lists all 10 (BOS-1425)", async () => {
      await ctx.switchOn();
      const fs = await account("Claude Max");
      await ctx.db.update(agents).set({ fundingSourceId: fs.id }).where(eq(agents.id, ctx.dev.id));
      await ctx.db.insert(quotaSamples).values({ fundingSourceId: fs.id, window: "seven_day", utilization: 1, resetsAt: new Date(ctx.now().getTime() + 20 * H), observedAt: ctx.now() });
      for (let i = 0; i < 10; i++) await held((await ctx.ticket({ title: `Held ${i}` })).id, 90);
      await ctx.watchdog.run();
      const list = await alerts();
      expect(list).toHaveLength(1);
      expect(list[0]!.question).toMatch(/10 wake/);
      for (let i = 0; i < 10; i++) expect(list[0]!.question).toContain(`Held ${i}`);
      expect(list[0]!.question).toContain("resets");
      expect((list[0]!.context as { ladder: { kind: string } }).ladder.kind).toBe("quota_held");
    });

    it("answering it doesn't bring back a card for the same wakes in the same limit window (BOS-1425)", async () => {
      await ctx.switchOn();
      const fs = await account("Claude Max");
      await ctx.db.update(agents).set({ fundingSourceId: fs.id }).where(eq(agents.id, ctx.dev.id));
      await ctx.db.insert(quotaSamples).values({ fundingSourceId: fs.id, window: "seven_day", utilization: 1, resetsAt: new Date(ctx.now().getTime() + 20 * H), observedAt: ctx.now() });
      await held((await ctx.ticket({ title: "Held A" })).id, 90);
      await held((await ctx.ticket({ title: "Held B" })).id, 90);
      await ctx.watchdog.run();
      expect(await alerts()).toHaveLength(1);
      await ctx.db.update(decisions).set({ status: "answered", dedupeKey: null }).where(sql`${decisions.context}->'ladder'->>'kind' = 'quota_held'`);
      for (let i = 0; i < 3; i++) {
        ctx.advance(30);
        await ctx.watchdog.run();
      }
      expect((await alerts()).filter((d) => d.status === "open")).toHaveLength(0);
      expect(await alerts()).toHaveLength(1);
    });

    it("a different account or limit window gets its own card (BOS-1425)", async () => {
      await ctx.switchOn();
      const fs = await account("Claude Max");
      const other = await account("Claude Team");
      await ctx.db.update(agents).set({ fundingSourceId: fs.id }).where(eq(agents.id, ctx.dev.id));
      await ctx.db.update(agents).set({ fundingSourceId: other.id }).where(eq(agents.id, ctx.sm.id));
      await held((await ctx.ticket({ title: "On Max" })).id, 90);
      await held((await ctx.ticket({ title: "On Team" })).id, 90, { agentId: ctx.sm.id });
      await held((await ctx.ticket({ title: "Max five hour" })).id, 90, { statusReason: "subscription five_hour window nearly used up" });
      await ctx.watchdog.run();
      const list = await alerts();
      expect(list).toHaveLength(3);
      const keys = list.map((d) => (d.context as { ladder: { groupBy: string } }).ladder.groupBy).sort();
      expect(keys).toEqual([`quota-held:${ctx.companyId}:${fs.id}:five_hour`, `quota-held:${ctx.companyId}:${fs.id}:seven_day`, `quota-held:${ctx.companyId}:${other.id}:seven_day`].sort());
    });
  });

  it("F4: one action per problem, whichever kind: a snooze closes the nudge, and a nudge closes the snooze", async () => {
    await ctx.switchOn();
    const a = await handed();
    const [fa] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, a.id));
    expect(isError(await call({ action: "snooze", flagId: fa!.id, hours: 2, reason: "Waiting on CI, fine." }))).toBe(false);
    expect(textOf(await call({ action: "nudge", ticketId: a.id, reason: "Nudging as well." }))).toContain("one action per problem");
    expect(textOf(await call({ action: "escalate", ticketId: a.id, reason: "And escalating too." }))).toContain("one action per problem");
    const b = await handed({ title: "Other" });
    const [fb] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, b.id));
    expect(isError(await call({ action: "nudge", ticketId: b.id, reason: "Please pick it up." }))).toBe(false);
    expect(textOf(await call({ action: "snooze", flagId: fb!.id, hours: 2, reason: "Snoozing after the nudge." }))).toContain("one action per problem");
    expect(await ctx.db.select().from(watchdogActions).where(inArray(watchdogActions.kind, ["nudge", "snooze", "escalate"]))).toHaveLength(2);
  });

  it("F5: a pile of tickets waiting on the owner is one notification, not one each", async () => {
    await ctx.switchOn();
    for (let i = 0; i < 25; i++) {
      const t = await ctx.ticket({ title: `Wait ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(600) });
      const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: `Q${i}?`, options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    }
    ctx.advance(2);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waiting for your decision'`)).toHaveLength(1);
    expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "owner_reminder"))).toHaveLength(25);
    // And not again for the same tickets.
    ctx.advance(25 * 60);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(notifications).where(sql`${notifications.title} like '%waiting for your decision'`)).toHaveLength(1);
  });

  it("F6: a dropped sweep wake leaves the flags due and is not counted toward the cap", async () => {
    await ctx.switchOn({ maxSmRunsPerHour: 1 });
    const t = await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    const real = ctx.scheduler.notify.bind(ctx.scheduler);
    const spy = vi.spyOn(ctx.scheduler, "notify").mockImplementationOnce(async (agentId, input) => ({ ...(await real(agentId, input)), status: "dropped", statusReason: "company paused" }) as Awaited<ReturnType<typeof real>>);
    await ctx.watchdog.run();
    spy.mockRestore();
    const [f] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(f!.lastFlaggedAt).toBeNull();
    expect(f!.dueAt.getTime()).toBeLessThan(ctx.now().getTime() + 20 * 60_000);
    ctx.advance(16);
    await ctx.watchdog.run();
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id)))[0]!.lastFlaggedAt).not.toBeNull();
  });

  it("escalate takes only the flag it was given, and the owner can undo an automatic escalation", async () => {
    await ctx.switchOn();
    const t = await handed({ stateChangedAt: ctx.ago(600) });
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "review_loop", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { bounces: 5 } });
    const [stale] = await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.ticketId, t.id), eq(watchdogFlags.rule, "stale_in_progress")));
    expect(isError(await call({ action: "escalate", ticketId: t.id, reason: "Stuck for ten hours." }))).toBe(false);
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(flags.filter((f) => f.escalatedAt)).toHaveLength(1);

    const auto = await handed({ title: "Twice snoozed" });
    await ctx.db.update(watchdogFlags).set({ snoozeCount: 2, dueAt: ctx.now() }).where(eq(watchdogFlags.ticketId, auto.id));
    await ctx.watchdog.run();
    const [act] = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "auto_escalate"));
    const r = await ctx.req("POST", `/api/watchdog-actions/${act!.id}/undo`);
    expect(r.statusCode).toBe(200);
    expect(stale).toBeTruthy();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, auto.id)))[0]).toMatchObject({ escalatedAt: null, snoozeCount: 0 });
  });
  const undo = (r: unknown) => ctx.req("POST", `/api/watchdog-actions/${actionId(r)}/undo`, { reason: "Not needed after all." });

  it("a trip on the nudge cap during the sweep ends the sweep: no Scrum Master wake after the watchdog pauses itself", async () => {
    await ctx.switchOn({ maxNudgesPerHour: 1 });
    const a = await handed({ title: "Twice snoozed" });
    await ctx.switchOn({ maxNudgesPerHour: 1 });
    // An action that genuinely reached someone: a nudge that never delivered (no `delivered`) isn't counted, so neither is this one.
    await ctx.db.insert(watchdogActions).values({ companyId: ctx.companyId, kind: "nudge", ticketId: a.id, reason: "used the hour's allowance", after: { delivered: true } });
    await ctx.ticket({ title: "Another due one", stateChangedAt: ctx.ago(130) });
    await ctx.db.update(watchdogFlags).set({ snoozeCount: 2, dueAt: ctx.now() }).where(eq(watchdogFlags.ticketId, a.id));
    const before = (await ctx.smWakes()).length;
    await ctx.watchdog.run();
    expect((await ctx.watchdog.status(ctx.companyId)).pausedUntil).not.toBeNull();
    expect(await ctx.smWakes()).toHaveLength(before);
  });

  it("refuses a two-button Scrum Master card that has no recommendedWhy (BOS-3852/BOS-3855)", async () => {
    await ctx.switchOn();
    const t = await handed({ stateChangedAt: ctx.ago(300) });
    await ctx.db.update(watchdogFlags).set({ lastFlaggedAt: ctx.now() }).where(eq(watchdogFlags.ticketId, t.id));
    const refused = await call({ action: "raise_decision", ticketId: t.id, question: "Grant more memory?", options: ["Yes", "No"], recommended: "Yes", triedFirst: "Looked at it; it is a host setting.", reason: "Only the owner can change the host." });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain("recommendedWhy");
  });

  it("refuses a Scrum Master card the owner already answered on another ticket, quoting it; stillNeeded lets it through (BOS-1591)", async () => {
    await ctx.switchOn();
    const t = await handed({ stateChangedAt: ctx.ago(300) });
    const home = await ctx.ticket({ title: "Raise the memory limit" });
    const [earlier] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Is more memory granted to the runner?", options: ["Granted", "No"], recommendedOption: "Granted", status: "answered", answer: "Granted", answeredAt: new Date(), context: { type: "question", ticketId: home.id } } as never).returning();
    await ctx.db.update(watchdogFlags).set({ lastFlaggedAt: ctx.now() }).where(eq(watchdogFlags.ticketId, t.id));
    const args = { action: "raise_decision", ticketId: t.id, question: "Is more memory granted to the runner now?", options: ["Granted", "No"], recommended: "Granted", recommendedWhy: "more memory lets the runner run the check without running out", triedFirst: "Looked at it; it is a host setting.", reason: "Only the owner can change the host." };
    const refused = await call(args);
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toContain(earlier!.id);
    expect(isError(await call({ ...args, stillNeeded: "The limit was reset by a host update." }))).toBe(false);
  });

  it("undoing a raised decision still puts the ticket back when its old column is full", async () => {
    await ctx.switchOn();
    const t = await handed({ stateChangedAt: ctx.ago(300) });
    await ctx.db.update(watchdogFlags).set({ lastFlaggedAt: ctx.now() }).where(eq(watchdogFlags.ticketId, t.id));
    const ask = await call({ action: "raise_decision", ticketId: t.id, question: "Grant more memory?", options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "more memory lets the runner run the check without running out", triedFirst: "Looked at it; it is a host setting.", reason: "Only the owner can change the host." });
    expect(isError(ask)).toBe(false);
    const { workflowColumns } = await import("../src/db/schema.js");
    const [col] = await ctx.db.select().from(workflowColumns).where(and(eq(workflowColumns.projectId, ctx.project.id), eq(workflowColumns.systemState, "in_progress")));
    await ctx.ticket({ title: "Fills the column", columnId: col!.id });
    await ctx.db.update(workflowColumns).set({ wipLimit: 1 }).where(eq(workflowColumns.id, col!.id));
    expect((await undo(ask)).statusCode).toBe(200);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("in_progress");
  });
});

describe("open issues and the timeline (BOS-199)", () => {
  it("lists the open warnings the badge counts, and settles a finished ticket with a plain note", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Merged one", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    const res = await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/issues`);
    expect(res.statusCode).toBe(200);
    const issues = res.json() as Array<{ ticketId: string; warning: string; holder: string; done: unknown[]; nextText: string }>;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ ticketId: t.id, holder: "scrum_master" });
    expect(issues[0]!.warning).toContain("no run for the set time");
    expect(issues[0]!.nextText).toBe("Checks again");
    expect((await ctx.watchdog.status(ctx.companyId)).openFlags).toBe(issues.length);

    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed", mergeCommit: "abc123" }).where(eq(tickets.id, t.id));
    const after = await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/issues`);
    expect(after.json()).toEqual([]);
    expect((await ctx.watchdog.status(ctx.companyId)).openFlags).toBe(0);
    const [flag] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(flag!.status).toBe("closed");
    const [settled] = await ctx.db.select().from(watchdogActions).where(and(eq(watchdogActions.ticketId, t.id), eq(watchdogActions.kind, "alert_resolved")));
    expect(settled!.reason).toContain("merged");
    expect(settled!.reason).toContain("Settled:");
  });

  it("settles an open alert whose ticket finished, and its warning text has no dangling comma", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Quiet developer", stateChangedAt: ctx.ago(1) });
    const question = 'Zippy has sent nothing for 5 minutes while working on "Quiet developer". It may be stuck, or busy with a long command.';
    expect(await ctx.alerts.raise({ companyId: ctx.companyId, question, ticketId: t.id, options: ["Keep waiting", "Cancel run"], recommended: "Keep waiting", from: "scrum_master", duty: true })).not.toBeNull();
    const before = await ctx.watchdog.issues(ctx.companyId);
    const issue = before.find((x) => x.ticketId === t.id)!;
    expect(issue.warning).toBe(question.split(". ")[0] + ".");
    expect(issue.warning.endsWith(",")).toBe(false);
    expect(issue.holder).toBe("scrum_master");

    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed", mergeCommit: "def456" }).where(eq(tickets.id, t.id));
    const after = await ctx.watchdog.issues(ctx.companyId);
    expect(after.some((x) => x.ticketId === t.id)).toBe(false);
    const alert = (await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->'ladder' is not null`)))[0]!;
    expect(alert.status).toBe("answered");
  });

  it("keeps a stuck ticket open when a run or activity happened after the warning", async () => {
    await ctx.switchOn();
    const t = await ctx.ticket({ title: "Still stuck", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    const flagged = (await ctx.watchdog.issues(ctx.companyId)).find((x) => x.ticketId === t.id);
    expect(flagged).toBeTruthy();
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.now() });
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, kind: "message", summary: "Woke and kept working", at: ctx.now() });
    const after = await ctx.watchdog.issues(ctx.companyId);
    expect(after.some((x) => x.ticketId === t.id)).toBe(true);
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id)))[0]!.status).toBe("open");
  });

  it("does not auto-answer an owner-rung alert on a live ticket", async () => {
    const t = await ctx.ticket({ title: "Owner is deciding", stateChangedAt: ctx.ago(1) });
    const ladder = { rung: "owner", since: ctx.now().toISOString(), minutes: 5, ticketId: t.id, about: [], hops: [] };
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "The deploy is stuck. Keep waiting?", options: ["Keep waiting"], recommendedOption: "Keep waiting", context: { type: "alert", ladder } }).returning();
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.now() });
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, kind: "message", summary: "A nudge reached the ticket", at: ctx.now() });
    const issues = await ctx.watchdog.issues(ctx.companyId);
    expect(issues.some((x) => x.ticketId === t.id && x.holder === "owner")).toBe(true);
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");
  });

  it("leaves plan and permission hand-overs on the ladder alone", async () => {
    const t = await ctx.ticket({ title: "Needs approval", stateChangedAt: ctx.ago(1) });
    const ladder = { rung: "ceo", since: ctx.now().toISOString(), minutes: 5, ticketId: t.id, about: [], hops: [] };
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "permission", question: "Allow this command?", options: ["Allow"], recommendedOption: "Allow", context: { type: "permission", runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID(), ladder } }).returning();
    expect(await ctx.watchdog.issues(ctx.companyId)).toEqual([]);
    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, t.id));
    expect((await ctx.watchdog.status(ctx.companyId)).openFlags).toBe(0);
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");
  });

  it("labels each timeline entry with its issue, its open or settled state, and a repeat warning on the same ticket", async () => {
    // Pin the clock to midday UTC of its own day: "today" needs the warning and the clock on one date, and a run
    // that crosses 00:00 UTC (BOS-1788) put the warning a minute before midnight, on yesterday.
    const midday = new Date(clock); midday.setUTCHours(12, 0, 0, 0);
    ctx.advance((midday.getTime() - clock.getTime()) / 60_000);
    const t = await ctx.ticket({ title: "Two warnings", stateChangedAt: ctx.ago(1) });
    const opened = ctx.now();
    const [first] = await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "stale_in_progress", status: "closed", openedAt: new Date(opened.getTime() - 60_000), closedAt: opened, dueAt: opened }).returning();
    const [second] = await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "review_loop", status: "open", openedAt: opened, dueAt: opened }).returning();
    await ctx.db.insert(watchdogActions).values([
      { companyId: ctx.companyId, kind: "nudge", ticketId: t.id, flagId: first!.id, reason: "first warning action", createdAt: new Date(opened.getTime() - 30_000) },
      { companyId: ctx.companyId, kind: "nudge", ticketId: t.id, flagId: second!.id, reason: "second warning action", createdAt: opened },
    ]);
    const rows = await ctx.watchdog.actions(ctx.companyId, { ticketId: t.id });
    const a = rows.find((r) => r.reason === "first warning action")!;
    const b = rows.find((r) => r.reason === "second warning action")!;
    expect(a.issueStatus).toBe("settled");
    expect(b.issueStatus).toBe("open");
    expect(a.issueLabel).toMatch(/1st warning on .* today/);
    expect(b.issueLabel).toMatch(/2nd warning on .* today/);
  });
});

describe("record-only mode (BOS-166)", () => {
  const records = () => ctx.db.select().from(watchdogActions).where(inArray(watchdogActions.kind, ["record_sweep_wake", "record_owner_reminder", "record_auto_escalate", "record_urgent_page"]));
  const ownerNotes = () => ctx.db.select().from(notifications);

  it("opens and closes flags and writes one 'would have' row per hand-off, and reaches nobody", async () => {
    await ctx.switchOn({ recordOnly: true });
    const loose = await ctx.ticket({ title: "Design the filter bar", assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    const quiet = await ctx.ticket({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    // No wake for the Scrum Master, no owner notice, no run.
    expect(await ctx.smWakes()).toHaveLength(0);
    expect(await ownerNotes()).toHaveLength(0);
    expect(await ctx.db.select().from(runs)).toHaveLength(0);
    // The flags are real, and one rehearsal row names both problems.
    const flags = await ctx.db.select().from(watchdogFlags);
    expect(flags.map((f) => f.ticketId).sort()).toEqual([loose.id, quiet.id].sort());
    const rows = await records();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("record_sweep_wake");
    expect(rows[0]!.after).toMatchObject({ recorded: true });
    const said = async (id: string) => (await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.companyId), eq(activity.kind, "watchdog")))).find((a) => a.summary.includes(id));
    expect((await ctx.db.select().from(activity).where(eq(activity.kind, "watchdog"))).some((a) => a.summary.includes("would have woken") && a.summary.includes("2 problems") && a.summary.includes("Nothing was sent"))).toBe(true);
    expect(rows[0]!.targetAgentId).toBe(ctx.sm.id);
    // Read back by the activity view with its "not sent" mark.
    const listed = await ctx.watchdog.actions(ctx.companyId, { limit: 20 });
    expect(listed.filter((a) => a.recorded)).toHaveLength(1);
    // Its one entry didn't spend the one-a-hand-off rule for a real action later.
    ctx.advance(16);
    await ctx.watchdog.run();
    expect(await records()).toHaveLength(2);

    // A rehearsal that clears closes its flag and hands nothing on.
    await ctx.db.update(tickets).set({ assigneeAgentId: ctx.dev.id }).where(eq(tickets.id, loose.id));
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, loose.id)))[0]!.status).toBe("closed");
    expect(await ctx.smWakes()).toHaveLength(0);
  });

  it("records the owner reminder, the auto-escalation and the page it would have sent, and spends nothing", async () => {
    await ctx.switchOn({ recordOnly: true, maxNudgesPerHour: 1, maxSmRunsPerHour: 1 });
    // An owner decision holding a ticket: the reminder it would have sent.
    const waiting = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(479) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerDecisionId: d!.id });
    // A decision holding several tickets: the urgent page.
    // One decision holding three tickets (a decision counts the tickets it blocks).
    const [big] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Pick a layout?", options: ["A", "B"], recommendedOption: "A", createdAt: ctx.ago(5) }).returning();
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Held ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: big!.id });
    }
    // A flag snoozed twice: the auto-escalation to the CEO. It never had a run, so the idle rule owns it.
    const snoozed = await ctx.ticket({ title: "Twice snoozed", stateChangedAt: ctx.ago(600) });
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: snoozed.id, rule: "idle_agent", dueAt: ctx.now(), snoozeCount: 2, detail: { idleMs: 600 * 60_000 } });
    ctx.advance(2);
    await ctx.watchdog.run();
    ctx.advance(2);
    await ctx.watchdog.run();
    expect(await ownerNotes()).toHaveLength(0);
    expect(await ctx.smWakes()).toHaveLength(0);
    const kinds = (await records()).map((r) => r.kind);
    expect(kinds).toContain("record_auto_escalate");
    expect(kinds).toContain("record_urgent_page");
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
    // The card is free: nothing was sent, so the one action per hour it allowed is still there when it goes live.
    await ctx.watchdog.update(ctx.companyId, { recordOnly: false });
    await ctx.watchdog.capOrFail(ctx.companyId, readWatchdogSettings((await ctx.db.select().from(companies).where(eq(companies.id, ctx.companyId)))[0]!.watchdog));
    expect((await ctx.watchdog.status(ctx.companyId)).trippedAt).toBeNull();
  });

  it("the daily summary reports the rehearsals as not sent", async () => {
    await ctx.switchOn({ recordOnly: true });
    await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    expect(await ctx.watchdog.dailySummary(ctx.companyId, true)).toBe(false);
    expect(await ownerNotes()).toHaveLength(0);
    const [row] = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "daily_summary"));
    expect((await ctx.db.select().from(activity).where(eq(activity.kind, "watchdog"))).some((a) => a.summary.includes("instead of sending it"))).toBe(true);
    expect(row!.after).toMatchObject({ body: expect.stringContaining("Would have done (not sent): 1 Scrum Master wakes") });
    expect((row!.after as { body: string }).body).toContain("Record only: the watchdog is rehearsing");
  });

  it("records the owner reminder once per flag, not on every due cycle", async () => {
    await ctx.switchOn({ recordOnly: true, ownerDecisionHours: 1 });
    const waiting = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(119) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerDecisionId: d!.id });
    await ctx.watchdog.run();
    // Live mode reminds once per flag for all time; the flag's next due cycle must not record another.
    for (let i = 0; i < 3; i++) {
      await ctx.db.update(watchdogFlags).set({ dueAt: ctx.ago(1) }).where(eq(watchdogFlags.status, "open"));
      ctx.advance(2);
      await ctx.watchdog.run();
    }
    expect((await records()).filter((r) => r.kind === "record_owner_reminder")).toHaveLength(1);
    expect(await ownerNotes()).toHaveLength(0);
  });

  it("records the page it would have sent once per decision, not on every sweep", async () => {
    await ctx.switchOn({ recordOnly: true });
    const [big] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Pick a layout?", options: ["A", "B"], recommendedOption: "A", createdAt: ctx.ago(5) }).returning();
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Held ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: big!.id });
    }
    await ctx.watchdog.run();
    await ctx.watchdog.run();
    await ctx.watchdog.run();
    // A decision holding 3+ tickets is paged once, so a rehearsal records it once however often it sweeps.
    expect((await records()).filter((r) => r.kind === "record_urgent_page")).toHaveLength(1);
    expect(await ownerNotes()).toHaveLength(0);
  });

  // BOS-3474: an after-merge check card on a merged ticket paged "one decision holds 20 tickets" because the walk
  // went on down the tickets waiting "until merged" on it. They wait for the merge, which has happened.
  const heldBy = async (holderPatch: Partial<typeof tickets.$inferInsert>) => {
    const holder = await ctx.ticket({ title: "Build", ...holderPatch });
    const [card] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Is the build live?", options: ["Yes", "No"], recommendedOption: "Yes", createdAt: ctx.ago(5) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: holder.id, blockerDecisionId: card!.id });
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket({ title: `Waits ${i}`, systemState: "blocked", stateChangedAt: ctx.ago(5) });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: holder.id, until: "merged" });
    }
  };

  it("does not page that a card holds the tickets waiting on a merged ticket", async () => {
    await ctx.switchOn({ recordOnly: true });
    await heldBy({ systemState: "watching", mergeCommit: "abc1234" });
    await ctx.watchdog.run();
    expect((await records()).filter((r) => r.kind === "record_urgent_page")).toHaveLength(0);
  });

  it("still pages for the tickets waiting on an unmerged ticket the card holds", async () => {
    await ctx.switchOn({ recordOnly: true });
    await heldBy({ systemState: "blocked" });
    await ctx.watchdog.run();
    expect((await records()).filter((r) => r.kind === "record_urgent_page")).toHaveLength(1);
  });

  it("switches to full action on the next sweep when record-only is turned off, and its caps are unchanged", async () => {
    await ctx.switchOn({ recordOnly: true });
    await ctx.ticket({ assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    await ctx.watchdog.update(ctx.companyId, { recordOnly: false });
    // The rehearsal put the flag back on its normal schedule; let that pass, then it wakes for real.
    ctx.advance(16);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
    expect((await records()).length).toBe(1);
    // The normal off switch still stops it.
    await ctx.watchdog.update(ctx.companyId, { enabled: false });
    await ctx.db.update(watchdogFlags).set({ dueAt: ctx.ago(600) }).where(eq(watchdogFlags.status, "open"));
    ctx.advance(21);
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(1);
  });

  it("refuses Scrum Master actions, keeps the alert ladder still, and says so", async () => {
    await ctx.switchOn({ recordOnly: true });
    expect(await ctx.watchdog.recordOnly(ctx.companyId)).toBe(true);
    const [f] = await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: (await ctx.ticket({ stateChangedAt: ctx.ago(600) })).id, rule: "stale_in_progress", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { idleMs: 600 * 60_000 } }).returning();
    const r = await call({ action: "snooze", flagId: f!.id, hours: 2, reason: "Rehearsing." });
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toContain("record-only mode");
    // The owner's switch turns it back off like any other setting.
    await ctx.watchdog.update(ctx.companyId, { recordOnly: false });
    expect(await ctx.watchdog.recordOnly(ctx.companyId)).toBe(false);
  });
});

describe("the owner's watchdog changes leave activity lines (BOS-2150)", () => {
  const lines = async () =>
    (await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.companyId), eq(activity.kind, "settings")))).map((a) => a.summary).sort();
  const patch = async (b: Record<string, unknown>) => expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, b)).statusCode).toBe(200);

  it("records each change once, and nothing for a save that changes nothing or is refused", async () => {
    await ctx.db.update(companies).set({ watchdog: { ...readWatchdogSettings(null), enabled: false } }).where(eq(companies.id, ctx.companyId));
    // Refused (a limit out of range): no line.
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { enabled: true, inProgressHours: -1 })).statusCode).toBe(400);
    expect(await lines()).toEqual([]);

    await patch({ scrumMasterAgentId: ctx.sm.id, enabled: true });
    expect(await lines()).toEqual(["Owner set the Scrum Master to Scrum Master", "Owner switched the watchdog on"]);

    // The same values again: nothing new.
    await patch({ scrumMasterAgentId: ctx.sm.id, enabled: true, recordOnly: false });
    expect(await lines()).toHaveLength(2);

    // Changing one field leaves every other stored setting as it was.
    const stored = async () => (await ctx.db.select({ watchdog: companies.watchdog }).from(companies).where(eq(companies.id, ctx.companyId)))[0]!.watchdog;
    const before = await stored();
    await patch({ inProgressHours: 3 });
    expect(await stored()).toEqual({ ...readWatchdogSettings(before), inProgressHours: 3 });

    await ctx.db.delete(activity).where(eq(activity.companyId, ctx.companyId));
    await patch({ recordOnly: true, reviewHours: 5, blockedHours: 9, progressContract: false });
    expect(await lines()).toEqual(["Owner changed the watchdog limits", "Owner switched the progress contract off", "Owner switched the watchdog's record-only mode on"]);
    const [lim] = await ctx.db.select().from(activity).where(and(eq(activity.companyId, ctx.companyId), eq(activity.summary, "Owner changed the watchdog limits")));
    expect(lim!.detail).toEqual({ reviewHours: { from: 2, to: 5 }, blockedHours: { from: 8, to: 9 } });

    await ctx.db.delete(activity).where(eq(activity.companyId, ctx.companyId));
    await patch({ scrumMasterAgentId: ctx.dev.id });
    await patch({ enabled: false });
    expect(await lines()).toEqual(["Owner set the Scrum Master to Developer", "Owner switched the watchdog off"]);

    await ctx.db.delete(activity).where(eq(activity.companyId, ctx.companyId));
    await patch({ scrumMasterAgentId: null });
    expect(await lines()).toEqual(["Owner removed the Scrum Master"]);
  });
});

// BOS-3448 (BOS-3438 design 9.3): 9 of the 12 rules have one fixed step. Boss Man takes it itself, once per open flag, and
// writes it on the flag; the Scrum Master is woken only for a choice. Each test here fails on the old sweep, which woke him.
describe("Boss Man takes the fixed step itself (BOS-3448)", () => {
  const rewakes = (agentId: string) => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, agentId), eq(wakes.reason, WATCHDOG_REWAKE_REASON)));
  const autoRows = () => ctx.db.select().from(watchdogActions).where(sql`${watchdogActions.after}->>'auto' = 'true'`);
  /** Sweeps every 15 minutes for this long; before each, every wake not for the Scrum Master has been picked up and changed nothing. */
  // BOS-3762: was every 5 minutes (the live interval), 72 sweeps for 6 h and about 2.5 s a test. The flag and step logic
  // reads stored times, never a count of sweeps, so 24 sweeps over the same 6 h still pass each hand-off back-off point
  // (1, 2 and 4 h after the flag); a second step or a Scrum Master wake on any of them still fails the test.
  const stillStuck = async (minutes: number) => {
    for (let m = 0; m < minutes; m += 15) {
      await ctx.db.update(wakes).set({ status: "launched" }).where(and(sql`${wakes.agentId} <> ${ctx.sm.id}`, eq(wakes.status, "queued")));
      ctx.advance(15);
      await ctx.watchdog.run();
    }
  };

  it("nudges a stalled assignee once with no Scrum Master run, written on the flag with its wake", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const t = await ctx.stalled({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    const [w, ...more] = await rewakes(ctx.dev.id);
    expect(more).toHaveLength(0);
    expect(w).toMatchObject({ ticketId: t.id });
    expect(w!.note).toContain("no movement in progress");
    // Written on the flag: who, what and the wake, by Boss Man (no actor), undoable like the Scrum Master's own.
    const [flag] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(flag!.rule).toBe("stale_in_progress");
    const [a, ...others] = await autoRows();
    expect(others).toHaveLength(0);
    expect(a).toMatchObject({ kind: "nudge", flagId: flag!.id, actorAgentId: null, actorRunId: null, targetAgentId: ctx.dev.id, undoable: true });
    expect(a!.after).toMatchObject({ wakeIds: [w!.id], auto: true });

    // The run it started changed nothing and the flag stays open for 6 h of sweeps: no second step, never the Scrum Master.
    await stillStuck(6 * 60);
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.id, flag!.id)))[0]!.status).toBe("open");
    expect(await rewakes(ctx.dev.id)).toHaveLength(1);
    expect(await ctx.smWakes()).toHaveLength(0);
    expect(await autoRows()).toHaveLength(1);
  });

  /** BOS-4304: a ticket parked until tomorrow whose reason names another ticket by reference; that ticket was marked done 30 minutes ago. Nothing links the two. */
  const parkedOnDone = async (title: string, state: "blocked" | "backlog") => {
    const [co] = await ctx.db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, ctx.companyId));
    const other = await ctx.ticket({ title: "The other ticket", systemState: "done", stateChangedAt: ctx.ago(30) });
    const parked = await ctx.ticket({ title, systemState: state, stateChangedAt: ctx.ago(600), blockedUntil: new Date(ctx.now().getTime() + 24 * H), blockedUntilReason: `Re-check once ${co!.prefix}-${other.number} is dealt with` });
    return { other, parked, ref: `${co!.prefix}-${other.number}` };
  };

  // One fixture per fixed-step rule: what makes the flag, who the step reaches, and the action kind written on the flag.
  type Case = { rule: string; make: () => Promise<unknown>; target: () => string; reason: string; kind: string };
  const reviewerOf = { id: "" };
  const cases: Case[] = [
    {
      rule: "run_crashed",
      make: async () => {
        const t = await ctx.ticket({ title: "Crashed", stateChangedAt: ctx.ago(300) });
        await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.ago(200), endedAt: ctx.ago(120), outcome: "error: Out of memory" });
      },
      target: () => ctx.dev.id,
      reason: WATCHDOG_REWAKE_REASON,
      kind: "rewake",
    },
    { rule: "idle_agent", make: () => ctx.ticket({ title: "Never ran", stateChangedAt: ctx.ago(130) }), target: () => ctx.dev.id, reason: WATCHDOG_REWAKE_REASON, kind: "rewake" },
    {
      rule: "unstarted",
      make: async () => {
        const blocker = await ctx.ticket({ title: "Blocker", systemState: "done", stateChangedAt: ctx.ago(30) });
        const t = await ctx.ticket({ title: "Was blocked", systemState: "ready", stateChangedAt: ctx.ago(30) });
        await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerTicketId: blocker.id });
      },
      target: () => ctx.dev.id,
      reason: WATCHDOG_REWAKE_REASON,
      kind: "rewake",
    },
    { rule: "stale_in_progress", make: () => ctx.stalled({ title: "Stalled", stateChangedAt: ctx.ago(130) }), target: () => ctx.dev.id, reason: WATCHDOG_REWAKE_REASON, kind: "nudge" },
    { rule: "stale_blocked", make: () => ctx.ticket({ title: "Blocked long", systemState: "blocked", stateChangedAt: ctx.ago(600) }), target: () => ctx.dev.id, reason: WATCHDOG_REWAKE_REASON, kind: "nudge" },
    {
      rule: "blocked_until_passed",
      make: () => ctx.ticket({ title: "Date passed", systemState: "blocked", stateChangedAt: ctx.ago(2000), blockedUntil: ctx.ago(150), blockedUntilReason: "deploy window" }),
      target: () => ctx.dev.id,
      reason: WATCHDOG_REWAKE_REASON,
      kind: "nudge",
    },
    {
      // BOS-4304: parked until tomorrow, naming a ticket that has since been marked done, with no link between them.
      rule: "wait_already_ended",
      make: () => parkedOnDone("Parked on the other ticket", "blocked"),
      target: () => ctx.dev.id,
      reason: WATCHDOG_REWAKE_REASON,
      kind: "rewake",
    },
    {
      rule: "stale_review",
      make: async () => {
        reviewerOf.id = ((await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Reviewer" })).json() as { id: string }).id;
        const t = await ctx.ticket({ title: "Quiet review", systemState: "review", stateChangedAt: ctx.ago(240) });
        await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: reviewerOf.id, round: 1, createdAt: ctx.ago(240) });
      },
      target: () => reviewerOf.id,
      reason: REVIEW_REASON,
      kind: "chase_review",
    },
    {
      rule: "check_line_backed_up",
      make: async () => {
        const t = await ctx.ticket({ title: "Being checked", systemState: "review", stateChangedAt: ctx.ago(240) });
        await ctx.db.insert(checkJobs).values({ companyId: ctx.companyId, projectId: ctx.project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "aaa", tree: "t", state: "queued", queuedAt: ctx.ago(200) });
      },
      target: () => ctx.ceo.id,
      reason: WATCHDOG_ESCALATE_REASON,
      kind: "nudge",
    },
  ];
  for (const c of cases)
    it(`${c.rule}: takes its step once when the flag opens, writes it on the flag, never wakes the Scrum Master over 6 h of sweeps`, async () => {
      await ctx.switchOn({ fixedSteps: true });
      await c.make();
      await ctx.watchdog.run();
      const [flag, ...otherFlags] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"));
      expect(otherFlags).toHaveLength(0);
      expect(flag!.rule).toBe(c.rule);
      const reached = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, c.target()), eq(wakes.reason, c.reason)));
      expect(await reached()).toHaveLength(1);
      const [a] = await autoRows();
      expect(a).toMatchObject({ kind: c.kind, flagId: flag!.id, actorAgentId: null, targetAgentId: c.target() });
      await stillStuck(6 * 60);
      expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.id, flag!.id)))[0]!.status).toBe("open");
      expect(await reached()).toHaveLength(1);
      expect(await autoRows()).toHaveLength(1);
      expect(await ctx.smWakes()).toHaveLength(0);
    });

  // BOS-4304: the wake says what ended, on Backlog as well as Blocked (Backlog had no rule at all before).
  for (const state of ["blocked", "backlog"] as const)
    it(`wait_already_ended (${state}): the assignee is told which ticket ended, and a link or a fresh note takes it away`, async () => {
      await ctx.switchOn({ fixedSteps: true });
      const { parked, ref } = await parkedOnDone("Parked", state);
      await ctx.watchdog.run();
      const [w, ...more] = await rewakes(ctx.dev.id);
      expect(more).toHaveLength(0);
      expect(w).toMatchObject({ ticketId: parked.id });
      expect(w!.note).toContain(`${ref} has been marked done`);
      expect(w!.note).toContain("only a deadline");
      expect(await ctx.smWakes()).toHaveLength(0);
      // The Scrum Master's log lists the step with the ticket and what ended.
      const [step] = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.ticketId, parked.id));
      expect(step).toMatchObject({ kind: "rewake", actorAgentId: null, targetAgentId: ctx.dev.id });
      const lines = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, parked.id), eq(activity.kind, "watchdog")));
      expect(lines.map((l) => l.summary).join("\n")).toContain(`${ref} has been marked done`);
      // The assignee re-parks it with a note written after the other ticket ended: the flag clears.
      await ctx.db.update(tickets).set({ stateNote: `Checked ${ref}; still waiting for the vendor.`, stateNoteAt: ctx.now() }).where(eq(tickets.id, parked.id));
      ctx.advance(15);
      await ctx.watchdog.run();
      expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, parked.id)))[0]!.status).not.toBe("open");
    });

  it("wait_already_ended: a wait that is linked is left to the release notice, and an open hold is left alone", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const { other, parked } = await parkedOnDone("Linked", "blocked");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: parked.id, blockerTicketId: other.id });
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, parked.id))).map((f) => f.rule)).not.toContain("wait_already_ended");
    expect(await rewakes(ctx.dev.id)).toHaveLength(0);
  });

  it("wait_already_ended: a question card on the ticket answered after it was parked wakes the assignee; one answered before does not", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const parked = await ctx.ticket({ title: "Parked on a card", systemState: "blocked", stateChangedAt: ctx.ago(600), blockedUntil: new Date(ctx.now().getTime() + 24 * H), blockedUntilReason: "Waiting for the owner's reply" });
    const card = (answeredAt: Date) =>
      ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", status: "answered", answer: "A", answeredAt, createdAt: ctx.ago(700), context: { type: "question", ticketId: parked.id } }).returning();
    const [before] = await card(ctx.ago(650));
    await ctx.watchdog.run();
    expect(await rewakes(ctx.dev.id)).toHaveLength(0);
    await ctx.db.delete(decisions).where(eq(decisions.id, before!.id));
    await card(ctx.ago(20));
    await ctx.watchdog.run();
    const [w, ...more] = await rewakes(ctx.dev.id);
    expect(more).toHaveLength(0);
    expect(w).toMatchObject({ ticketId: parked.id });
    expect(w!.note).toContain("a question card on it was answered");
  });

  it("wait_already_ended: a card answered while the assignee's answer wake is still queued gets no second wake", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const parked = await ctx.ticket({ title: "Parked on a linked card", systemState: "blocked", stateChangedAt: ctx.ago(600), blockedUntil: new Date(ctx.now().getTime() + 24 * H), blockedUntilReason: "Waiting for the owner's reply" });
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", status: "answered", answer: "A", answeredAt: ctx.ago(20), createdAt: ctx.ago(700), context: { type: "question", ticketId: parked.id } });
    // The answer wake the card sent (decisions.ts) is queued: the assignee has not picked it up yet.
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: parked.id, reason: "decision answered", status: "queued", priority: 2, causationDepth: 0 });
    await ctx.watchdog.run();
    expect(await rewakes(ctx.dev.id)).toHaveLength(0);
    expect((await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, parked.id))).map((f) => f.rule)).not.toContain("wait_already_ended");
  });

  it("owner_decision_waiting: nothing for anyone but the owner's one reminder", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const t = await ctx.ticket({ title: "Penpot export", systemState: "blocked", stateChangedAt: ctx.ago(600) });
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", createdAt: ctx.ago(500) }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: t.id, blockerDecisionId: d!.id });
    await stillStuck(60);
    expect((await ctx.db.select().from(watchdogFlags)).map((f) => f.rule)).toEqual(["owner_decision_waiting"]);
    expect(await autoRows()).toHaveLength(0);
    expect(await ctx.smWakes()).toHaveLength(0);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.dev.id))).toHaveLength(0);
  });

  it("a flag that clears and opens again gets its step once more", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const t = await ctx.stalled({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await ctx.watchdog.run();
    expect(await autoRows()).toHaveLength(1);
    // While the step's wake waits to be picked up it is a plan, so the flag clears.
    ctx.advance(5);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"))).toHaveLength(0);
    // The wake came to nothing and the ticket is still stuck: a new flag, and a new step once it is due.
    await stillStuck(6 * 60);
    const flags = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(flags.filter((f) => f.status === "closed")).toHaveLength(1);
    expect(flags.filter((f) => f.status === "open")).toHaveLength(1);
    const rows = await autoRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.flagId)).size).toBe(2);
    expect(await ctx.smWakes()).toHaveLength(0);
  });

  it("the three rules that need a choice still wake the Scrum Master, and so does a step that can't be taken", async () => {
    await ctx.switchOn({ fixedSteps: true });
    await ctx.ticket({ title: "Design the filter bar", assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
    const ended = await ctx.ticket({ title: "Ended unmoved", stateChangedAt: ctx.ago(300) });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ended.id, startedAt: ctx.ago(200), endedAt: ctx.ago(60), outcome: "end_turn" });
    const loop = await ctx.ticket({ title: "Bounced often", systemState: "review", stateChangedAt: ctx.ago(60) });
    for (const m of [50, 45, 40]) await ctx.db.insert(ticketReviews).values({ ticketId: loop.id, reviewer: "Jane", verdict: "changes_requested", comments: [], fingerprints: [], createdAt: ctx.ago(m) });
    // Stale in review with no pending reviewer: there is nobody to chase.
    await ctx.ticket({ title: "Quiet review", systemState: "review", stateChangedAt: ctx.ago(240) });
    await ctx.watchdog.run();
    expect((await ctx.db.select().from(watchdogFlags)).map((f) => f.rule).sort()).toEqual(["review_loop", "run_ended_unmoved", "stale_review", "unassigned"]);
    const [w, ...more] = await ctx.smWakes();
    expect(more).toHaveLength(0);
    expect(w!.note).toContain('"Design the filter bar"');
    expect(w!.note).toContain("nobody is assigned");
    expect(w!.note).toContain('"Ended unmoved"');
    expect(w!.note).toContain("ended without moving it");
    expect(w!.note).toContain('"Bounced often"');
    expect(w!.note).toContain("keeps bouncing");
    expect(w!.note).toContain('"Quiet review"');
    expect(w!.note).toContain("Suggested: chase_review");
    expect(await autoRows()).toHaveLength(0);
  });

  it("chases a pending reviewer itself, and the owner can undo it like the Scrum Master's chase", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const reviewer = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Reviewer" })).json() as { id: string };
    const t = await ctx.ticket({ title: "Quiet review", systemState: "review", stateChangedAt: ctx.ago(240) });
    await ctx.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: reviewer.id, round: 1, createdAt: ctx.ago(240) });
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    const chased = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, reviewer.id), eq(wakes.reason, REVIEW_REASON)));
    expect(chased).toHaveLength(1);
    expect(chased[0]!.note).toContain("Boss Man's watchdog is chasing your code review");
    const [a] = await autoRows();
    expect(a).toMatchObject({ kind: "chase_review", ticketId: t.id, actorAgentId: null, targetAgentId: reviewer.id });
    expect((await ctx.req("POST", `/api/watchdog-actions/${a!.id}/undo`, { reason: "Not needed after all." })).statusCode).toBe(200);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.id, chased[0]!.id)))[0]!.status).not.toBe("queued");
  });

  it("tells the CEO once, in one note, when quick checks have waited long in the check line", async () => {
    await ctx.switchOn({ fixedSteps: true });
    for (const title of ["Checked one", "Checked two"]) {
      const t = await ctx.ticket({ title, systemState: "review", stateChangedAt: ctx.ago(240) });
      await ctx.db.insert(checkJobs).values({ companyId: ctx.companyId, projectId: ctx.project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "aaa", tree: "t", state: "queued", queuedAt: ctx.ago(200) });
    }
    const told = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.ceo.id), eq(wakes.reason, WATCHDOG_ESCALATE_REASON), like(wakes.note, "%check line%")));
    await ctx.watchdog.run();
    expect(await ctx.smWakes()).toHaveLength(0);
    const [w, ...more] = await told();
    expect(more).toHaveLength(0);
    expect(w!.note).toContain('"Checked one"');
    expect(w!.note).toContain('"Checked two"');
    // One note is one action against the hourly cap, with both flags on it.
    const [a, ...others] = await autoRows();
    expect(others).toHaveLength(0);
    expect((a!.after as { flagIds: string[] }).flagIds).toHaveLength(2);
    ctx.advance(5);
    await ctx.watchdog.run();
    expect(await told()).toHaveLength(1);
  });

  // BOS-3740 (BOS-2416 regression, 5 Dec): BOS-3685 and BOS-3692 were "Being checked" (their quick check waited in the line), and the
  // Scrum Master chased a reviewer that did not exist and escalated "in review ~3.8h idle, no pending reviewer" to the CEO.
  const quickJob = (ticketId: string, v: { commit?: string; state: string; queuedAt: Date; endedAt?: Date }) =>
    ctx.db.insert(checkJobs).values({ companyId: ctx.companyId, projectId: ctx.project.id, ticketId, kind: "pre_review", scope: "quick", commit: v.commit ?? "aaa", tree: "t", state: v.state, queuedAt: v.queuedAt, endedAt: v.endedAt ?? null });

  it("BOS-3740: a ticket held as Being checked raises no review flag, whatever its check jobs look like", async () => {
    await ctx.switchOn({ fixedSteps: true });
    // No live job in the list at all (a pass waiting on GitHub's CI before review): still held, still no reviewer to chase.
    const ci = await ctx.ticket({ title: "Waits on GitHub CI", systemState: "review", stateChangedAt: ctx.ago(300), checkHoldAt: ctx.ago(299) });
    await quickJob(ci.id, { state: "passed", queuedAt: ctx.ago(290), endedAt: ctx.ago(280) });
    // A newer request on another commit was cancelled and the older one still waits: the newest-head filter drops the waiting one.
    const swapped = await ctx.ticket({ title: "Newer request cancelled", systemState: "review", stateChangedAt: ctx.ago(300), checkHoldAt: ctx.ago(299) });
    await quickJob(swapped.id, { commit: "old", state: "queued", queuedAt: ctx.ago(250) });
    await quickJob(swapped.id, { commit: "new", state: "cancelled", queuedAt: ctx.ago(200), endedAt: ctx.ago(190) });
    // Not held and its check passed long ago, no review open: that is a real stale review.
    const real = await ctx.ticket({ title: "Check passed, nobody reviewing", systemState: "review", stateChangedAt: ctx.ago(300) });
    await quickJob(real.id, { state: "passed", queuedAt: ctx.ago(290), endedAt: ctx.ago(280) });
    await ctx.watchdog.run();
    const open = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"));
    expect(open.map((f) => `${f.ticketId}:${f.rule}`)).toEqual([`${real.id}:stale_review`]);
  });

  it("BOS-3740: the Scrum Master's chase_review and escalate are refused for a ticket that is Being checked", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const t = await ctx.ticket({ title: "Checking", systemState: "review", stateChangedAt: ctx.ago(230), checkHoldAt: ctx.ago(229) });
    await quickJob(t.id, { state: "queued", queuedAt: ctx.ago(229) });
    // A flag handed to the Scrum Master before the ticket was held (or by a rule that reads the jobs differently).
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: t.id, rule: "stale_review", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { idleMs: 230 * 60_000 } });
    const chase = await call({ action: "chase_review", ticketId: t.id, reason: "In review 3.8h with no movement." });
    expect(isError(chase)).toBe(true);
    expect(textOf(chase)).toContain("Being checked");
    expect(textOf(chase)).not.toContain("no pending reviewer");
    const escalate = await call({ action: "escalate", ticketId: t.id, reason: "In review 3.8h, no reviewer found." });
    expect(isError(escalate)).toBe(true);
    expect(textOf(escalate)).toContain("Being checked");
    // Nobody was woken and nothing was logged against the hourly cap or the CEO's alerts.
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.ceo.id), eq(wakes.reason, WATCHDOG_ESCALATE_REASON)))).toHaveLength(0);
    expect(await ctx.db.select().from(watchdogActions).where(inArray(watchdogActions.kind, ["chase_review", "escalate"]))).toHaveLength(0);
    // Snoozing it is still open to the Scrum Master.
    const [flag] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.ticketId, t.id));
    expect(isError(await call({ action: "snooze", flagId: flag!.id, hours: 4, reason: "Being checked: reviews open when the quick check passes." }))).toBe(false);
  });

  it("BOS-4231: for a held ticket whose quick check passed, the refusal names the git host or the fix, not the quick check", async () => {
    await ctx.switchOn({ fixedSteps: true });
    const push = await ctx.ticket({ title: "Push refused", systemState: "review", stateChangedAt: ctx.ago(230), checkHoldAt: ctx.ago(229) });
    await quickJob(push.id, { state: "passed", queuedAt: ctx.ago(229), endedAt: ctx.ago(229) });
    await ctx.db.insert(checkResults).values({ companyId: ctx.companyId, ticketId: push.id, sha: "aaa", kind: "ci_preflight_deferred", passed: false, detail: `${ctx.dev.id}||push|${ctx.ago(200).getTime()}|GitHub refused the push` });
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: push.id, rule: "stale_review", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { idleMs: 230 * 60_000 } });
    const chase = await call({ action: "chase_review", ticketId: push.id, reason: "In review 3.8h with no movement." });
    expect(isError(chase)).toBe(true);
    expect(textOf(chase)).toContain("GitHub refused Boss Man's push or could not be reached");
    expect(textOf(chase)).not.toContain("quick check is");

    const fix = await ctx.ticket({ title: "Waits on fix", systemState: "review", stateChangedAt: ctx.ago(230), checkHoldAt: ctx.ago(229) });
    await quickJob(fix.id, { state: "passed", queuedAt: ctx.ago(229), endedAt: ctx.ago(229) });
    await ctx.db.insert(checkResults).values({ companyId: ctx.companyId, ticketId: fix.id, sha: "aaa", kind: "ci_preflight_deferred", passed: false, detail: `${ctx.dev.id}||fix|${ctx.ago(200).getTime()}|Waits on BOS-4230, which fixes the merge check: x` });
    await ctx.db.insert(watchdogFlags).values({ companyId: ctx.companyId, ticketId: fix.id, rule: "stale_review", dueAt: ctx.now(), lastFlaggedAt: ctx.now(), detail: { idleMs: 230 * 60_000 } });
    const chaseFix = await call({ action: "chase_review", ticketId: fix.id, reason: "In review 3.8h with no movement." });
    expect(isError(chaseFix)).toBe(true);
    expect(textOf(chaseFix)).toContain("waits on BOS-4230");
    expect(textOf(chaseFix)).not.toContain("quick check is");
  });

  // BOS-5038: nobody picked as Scrum Master. On main the sweep returned before the fixed steps, so none of these did anything.
  const unpicked = (extra: Record<string, unknown> = {}) => ctx.req("PATCH", `/api/companies/${ctx.companyId}/watchdog`, { scrumMasterAgentId: null, enabled: true, fixedSteps: true, ...extra });
  const ruleCards = async () => (await ctx.db.select().from(decisions).where(sql`${decisions.context} ? 'ruleCard'`).orderBy(decisions.createdAt)).map((d) => ({ ...d, on: (d.context as { ruleCard: { rule: string; flagIds: string[]; ticketIds: string[] } }).ruleCard }));
  const loose = (title: string) => ctx.ticket({ title, assigneeAgentId: null, stateChangedAt: ctx.ago(60) });
  const endedUnmoved = async (title: string) => {
    const t = await ctx.ticket({ title, stateChangedAt: ctx.ago(300) });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: ctx.ago(200), endedAt: ctx.ago(60), outcome: "end_turn" });
    return t;
  };
  const sendBack = (ticketId: string, minsAgo: number) => ctx.db.insert(ticketReviews).values({ ticketId, reviewer: "Jane", verdict: "changes_requested", comments: [], fingerprints: [], createdAt: ctx.ago(minsAgo) });
  const looping = async (title: string) => {
    const t = await ctx.ticket({ title, systemState: "review", stateChangedAt: ctx.ago(60) });
    for (const m of [50, 45, 40]) await sendBack(t.id, m);
    return t;
  };

  for (const c of cases)
    it(`${c.rule}, nobody picked: the same step as with a Scrum Master, once, with no agent run and no card (BOS-5038)`, async () => {
      expect((await unpicked()).statusCode).toBe(200);
      await c.make();
      await ctx.watchdog.run();
      const reached = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, c.target()), eq(wakes.reason, c.reason)));
      expect(await reached()).toHaveLength(1);
      const [flag] = await ctx.db.select().from(watchdogFlags).where(eq(watchdogFlags.status, "open"));
      expect(await autoRows()).toEqual([expect.objectContaining({ kind: c.kind, flagId: flag!.id, actorAgentId: null, targetAgentId: c.target() })]);
      await stillStuck(2 * 60);
      expect(await reached()).toHaveLength(1);
      expect(await ruleCards()).toHaveLength(0);
      expect(await ctx.smWakes()).toHaveLength(0);
    });

  it("nobody picked: each rule that needs a choice raises one card listing its tickets, and so does a step that can't be taken (BOS-5038)", async () => {
    await unpicked();
    const [a, b] = [await loose("Design the filter bar"), await loose("Write the guide")];
    const [e1, e2] = [await endedUnmoved("Ended one"), await endedUnmoved("Ended two")];
    const [l1, l2] = [await looping("Bounced one"), await looping("Bounced two")];
    // In review with no reviewer to chase: the step can't be taken.
    const quiet = await ctx.ticket({ title: "Quiet review", systemState: "review", stateChangedAt: ctx.ago(240) });
    await ctx.watchdog.run();
    const cards = await ruleCards();
    const listed = Object.fromEntries(cards.map((x) => [x.on.rule, [...x.on.ticketIds].sort()]));
    expect(cards).toHaveLength(4);
    expect(listed).toEqual({ unassigned: [a.id, b.id].sort(), run_ended_unmoved: [e1.id, e2.id].sort(), review_loop: [l1.id, l2.id].sort(), stale_review: [quiet.id] });
    const unassigned = cards.find((x) => x.on.rule === "unassigned")!;
    expect(unassigned.question).toMatch(/^2 tickets have nobody assigned\./);
    expect(unassigned.question).toContain('"Design the filter bar"');
    expect(unassigned.question).toContain('"Write the guide"');
    // Each is with the CEO, never the owner, and the settings page says so.
    for (const card of cards) expect((card.context as { ladder: { rung: string } }).ladder.rung).toBe("ceo");
    expect(await ctx.smWakes()).toHaveLength(0);
    const issues = await ctx.watchdog.issues(ctx.companyId);
    expect(new Set(issues.map((i) => i.holder))).toEqual(new Set(["ceo"]));
    expect(issues.find((i) => i.ticketId === a.id)!.done[0]!.label).toBe("Listed the stuck tickets on a card for the CEO");
  });

  it("nobody picked: an open card takes in new tickets, drops those that moved on, and closes when none is left (BOS-5038)", async () => {
    await unpicked();
    const a = await loose("First");
    await ctx.watchdog.run();
    const b = await loose("Second");
    ctx.advance(5);
    await ctx.watchdog.run();
    let [card, ...more] = await ruleCards();
    expect(more).toHaveLength(0);
    expect([...card!.on.ticketIds].sort()).toEqual([a.id, b.id].sort());
    expect(card!.question).toMatch(/^2 tickets have/);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, a.id));
    ctx.advance(5);
    await ctx.watchdog.run();
    [card] = await ruleCards();
    expect(card!.status).toBe("open");
    expect(card!.on.ticketIds).toEqual([b.id]);
    expect(card!.question).toMatch(/^1 ticket has/);
    expect(card!.question).not.toContain('"First"');
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, b.id));
    ctx.advance(5);
    await ctx.watchdog.run();
    await ctx.sweeps.run();
    [card, ...more] = await ruleCards();
    expect(more).toHaveLength(0);
    expect(card!.status).not.toBe("open");
  });

  it("nobody picked: a first pass over many old flags takes 10 steps, and later passes raise no second card and never pause the watchdog (BOS-5038)", async () => {
    await unpicked();
    for (let i = 0; i < 25; i++) await ctx.stalled({ title: `Stalled ${i}`, stateChangedAt: ctx.ago(200 + i) });
    for (let i = 0; i < 40; i++) await loose(`Loose ${i}`);
    await ctx.watchdog.run();
    expect(await autoRows()).toHaveLength(10);
    const [card, ...more] = await ruleCards();
    expect(more).toHaveLength(0);
    expect(card!.on.ticketIds).toHaveLength(40);
    expect(card!.question).toContain("10 more are not listed here");
    const first = card!.question;
    ctx.advance(5);
    await ctx.watchdog.run();
    // The hourly limit (12) leaves room for 2 more; reaching it holds the rest instead of pausing the watchdog.
    expect(await autoRows()).toHaveLength(12);
    ctx.advance(5);
    await ctx.watchdog.run();
    expect(await autoRows()).toHaveLength(12);
    expect(await ruleCards()).toHaveLength(1);
    expect((await ruleCards())[0]!.question).toBe(first);
    expect((await ctx.watchdog.status(ctx.companyId)).pausedUntil).toBeNull();
    // An hour on, the rest follow, still at most 10 a pass.
    ctx.advance(60);
    await ctx.watchdog.run();
    expect((await autoRows()).length).toBeLessThanOrEqual(22);
    expect((await autoRows()).length).toBeGreaterThan(12);
  });

  it("a Scrum Master picked: every fixed step in the pass, one wake for the rest, and no card, as before (BOS-5038)", async () => {
    await ctx.switchOn({ fixedSteps: true });
    for (let i = 0; i < 12; i++) await ctx.stalled({ title: `Stalled ${i}`, stateChangedAt: ctx.ago(200) });
    await loose("Design the filter bar");
    await endedUnmoved("Ended unmoved");
    await looping("Bounced often");
    await ctx.watchdog.run();
    expect(await autoRows()).toHaveLength(12);
    const [w, ...more] = await ctx.smWakes();
    expect(more).toHaveLength(0);
    for (const title of ["Design the filter bar", "Ended unmoved", "Bounced often"]) expect(w!.note).toContain(`"${title}"`);
    expect(await ruleCards()).toHaveLength(0);
  });

  it("nobody picked: answering the review-loop card settles its send-backs, and new ones raise a card again (BOS-5038)", async () => {
    await unpicked();
    // In review with nobody to chase, the ticket also gets a "no movement in review" card; only the send-backs matter here.
    const loopCards = async () => (await ruleCards()).filter((c) => c.on.rule === "review_loop");
    const t = await looping("Bounced often");
    await ctx.watchdog.run();
    const [card] = await loopCards();
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: ctx.now() }).where(eq(decisions.id, card!.id));
    ctx.advance(90);
    await ctx.watchdog.run();
    expect(await ctx.db.select().from(watchdogFlags).where(and(eq(watchdogFlags.rule, "review_loop"), eq(watchdogFlags.status, "open")))).toHaveLength(0);
    expect(await loopCards()).toHaveLength(1);
    for (const m of [40, 30, 20]) await sendBack(t.id, m);
    ctx.advance(24 * 60);
    await ctx.watchdog.run();
    expect(await loopCards()).toHaveLength(2);
  });

  it("nobody picked, fixed steps off: every rule goes on its own card; record only raises none (BOS-5038)", async () => {
    await unpicked({ fixedSteps: false, recordOnly: true });
    await ctx.stalled({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await loose("Design the filter bar");
    await ctx.watchdog.run();
    expect(await ruleCards()).toHaveLength(0);
    expect(await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "record_rule_card"))).toHaveLength(2);
    await unpicked({ fixedSteps: false, recordOnly: false });
    ctx.advance(24 * 60);
    await ctx.watchdog.run();
    expect((await ruleCards()).map((c) => c.on.rule).sort()).toEqual(["stale_in_progress", "unassigned"]);
    expect(await rewakes(ctx.dev.id)).toHaveLength(0);
  });

  it("a paused Scrum Master: nothing is taken and no card is raised, as before (BOS-5038)", async () => {
    await ctx.switchOn({ fixedSteps: true });
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.sm.id));
    await ctx.stalled({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await loose("Design the filter bar");
    await ctx.watchdog.run();
    expect(await autoRows()).toHaveLength(0);
    expect(await ruleCards()).toHaveLength(0);
  });

  it("in record-only mode writes the step down and reaches nobody", async () => {
    await ctx.stalled({ title: "Fix login", stateChangedAt: ctx.ago(130) });
    await ctx.switchOn({ fixedSteps: true, recordOnly: true });
    await ctx.watchdog.run();
    expect(await rewakes(ctx.dev.id)).toHaveLength(0);
    expect(await ctx.smWakes()).toHaveLength(0);
    const rows = await ctx.db.select().from(watchdogActions).where(eq(watchdogActions.kind, "record_auto_step"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after).toMatchObject({ recorded: true, auto: true, step: "nudge" });
  });

  it("the backtest counts a fixed step as no Scrum Master wake", async () => {
    for (let i = 0; i < 3; i++) await ctx.stalled({ title: `Stalled ${i}`, stateChangedAt: ctx.ago(200), createdAt: ctx.ago(200) });
    await ctx.switchOn({ fixedSteps: true });
    const on = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/backtest?days=1`)).json();
    await ctx.switchOn({ fixedSteps: false });
    const off = (await ctx.req("GET", `/api/companies/${ctx.companyId}/watchdog/backtest?days=1`)).json();
    expect(off.flags.length).toBeGreaterThanOrEqual(3);
    expect(off.scrumMasterWakes).toBeGreaterThan(0);
    expect(on.scrumMasterWakes).toBe(0);
  });
});
