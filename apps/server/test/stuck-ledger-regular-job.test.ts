// BOS-3271 (DR-085, BOS-3263): "regular-job-not-started". A regular job the schedule reopened, with no run started on it by its
// act-by time, raises one fault: first to its assignee, then to the CEO. Injected clock; nothing sleeps.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, detectorTallies, expectations, runs, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { EXPECT_RULES, REGULAR_JOB_START_MIN } from "../src/services/stuck-ledger.js";

const KIND = "regular-job-not-started";
const T0 = new Date("2026-12-01T09:00:00Z");
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date(T0);
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  /** A finished regular job ("every 48 hours") whose next time is T0: the first sweep at T0 reopens it. */
  const [job] = await db
    .insert(tickets)
    .values({ companyId, projectId: project.id, title: "Spend check", systemState: "done", outcome: "completed", assigneeAgentId: dev.id, recurring: true, recurSchedule: { kind: "hours", every: 48 }, recurNextAt: new Date(T0) })
    .returning();
  await db.delete(wakes);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  // Only this detector's faults. A test sweep that runs while the reopened job waits also raises the "nothing is running"
  // card (idle_slots), which since BOS-3345 is a ledger fault too: it is another detector's card, not a regular-job one.
  const faultCards = () =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.context}->'fault'->>'kind' = ${KIND}`));
  const faultWakes = () => db.select().from(wakes).where(eq(wakes.reason, "fault"));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;
  const row = async () => (await db.select().from(tickets).where(eq(tickets.id, job!.id)))[0]!;
  return { db, close, built, companyId, dev, ceo: ceo!, job: job!, advance, faultCards, faultWakes, ladderOf, row };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("regular-job-not-started", () => {
  it("no run by its act-by time: one fault card to the assignee, folded on later passes, then the CEO once", async () => {
    await ctx.built.sweeps.run();
    expect((await ctx.row()).systemState).toBe("ready");
    const [exp] = await ctx.db.select().from(expectations).where(eq(expectations.kind, KIND));
    expect(exp!).toMatchObject({ subject: ctx.job.id, startedAt: T0, metAt: null, faultId: null });
    expect(exp!.dueAt.toISOString()).toBe(new Date(T0.getTime() + REGULAR_JOB_START_MIN * 60_000).toISOString());

    ctx.advance(REGULAR_JOB_START_MIN - 1);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.dev.id, status: "open" });
    expect(cards[0]!.question).toContain('"Spend check"');
    expect(cards[0]!.question).toContain("reopened at 09:00 UTC");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`${KIND}:${ctx.job.id}`);
    const fw = await ctx.faultWakes();
    expect(fw).toHaveLength(1);
    expect(fw[0]!).toMatchObject({ agentId: ctx.dev.id, ticketId: ctx.job.id });

    // Later passes find the same fault: still one card, one wake, tallied once.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.faultWakes()).toHaveLength(1);
    const [tally] = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, KIND));
    expect(tally!).toMatchObject({ checked: 1, found: 1, raised: 1 });

    // The assignee does not act within the act-by time: the card goes to the CEO, once.
    ctx.advance(EXPECT_RULES[KIND].actByMin);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect((await ctx.faultWakes()).filter((w) => w.agentId === ctx.ceo.id)).toHaveLength(1);
  });

  it("a run that starts on the job in time raises nothing, and the row is stamped met", async () => {
    await ctx.built.sweeps.run();
    ctx.advance(20);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.job.id, startedAt: clock });
    ctx.advance(REGULAR_JOB_START_MIN);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    const [exp] = await ctx.db.select().from(expectations).where(eq(expectations.kind, KIND));
    expect(exp!.metAt).not.toBeNull();
    const [tally] = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, KIND));
    expect(tally!).toMatchObject({ checked: 1, found: 0, raised: 0 });
  });

  it("the open card closes by itself once a run starts on the job", async () => {
    await ctx.built.sweeps.run();
    ctx.advance(REGULAR_JOB_START_MIN);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.job.id, startedAt: clock });
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, card!.id)))[0]!.status).toBe("withdrawn");
  });

  it("with the sweep's own write lost (a crash after the move), the reconcile starts the deadline from the history line", async () => {
    await ctx.built.sweeps.run();
    await ctx.db.delete(expectations);
    ctx.advance(REGULAR_JOB_START_MIN);
    await ctx.built.ledger.pass();
    const [exp] = await ctx.db.select().from(expectations).where(eq(expectations.kind, KIND));
    expect(exp!.startedAt.toISOString()).toBe(T0.toISOString());
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("the sweep's write and the reconcile are one row, and a second reopen is a second deadline", async () => {
    await ctx.built.sweeps.run();
    await ctx.built.ledger.pass();
    await ctx.built.ledger.pass();
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, KIND))).toHaveLength(1);
    // Done after a run, then due again 48 hours on: a new reopen time, a new row.
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.job.id, startedAt: clock, endedAt: clock, outcome: "done" });
    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, ctx.job.id));
    ctx.advance(48 * 60);
    await ctx.built.sweeps.run();
    expect((await ctx.row()).systemState).toBe("ready");
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, KIND))).toHaveLength(2);
  });

  it("is not a fault when the job was moved on, its schedule paused, or its company paused", async () => {
    for (const change of [{ systemState: "done" as const, outcome: "completed" }, { recurPaused: true }, { recurring: false }]) {
      await ctx.db.delete(expectations);
      await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed", recurPaused: false, recurring: true, recurNextAt: new Date(clock) }).where(eq(tickets.id, ctx.job.id));
      await ctx.built.sweeps.run();
      await ctx.db.update(tickets).set(change).where(eq(tickets.id, ctx.job.id));
      ctx.advance(REGULAR_JOB_START_MIN);
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards(), JSON.stringify(change)).toHaveLength(0);
    }
    await ctx.db.delete(expectations);
    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed", recurPaused: false, recurring: true, recurNextAt: new Date(clock) }).where(eq(tickets.id, ctx.job.id));
    await ctx.built.sweeps.run();
    await ctx.db.update(companies).set({ paused: true }).where(eq(companies.id, ctx.companyId));
    ctx.advance(REGULAR_JOB_START_MIN);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("an assignee who is paused is not the fixer: the CEO, who the sweep woke instead, gets the card", async () => {
    await ctx.built.sweeps.run();
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    ctx.advance(REGULAR_JOB_START_MIN);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    // No fixer named: the card starts on the CEO's rung and its wake goes to the CEO.
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect((await ctx.faultWakes()).map((w) => w.agentId)).toEqual([ctx.ceo.id]);
  });
});
