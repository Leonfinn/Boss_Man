// DR-085 (BOS-3245): the stuck-work ledger core. A deadline from a stored event time, one fault card per key on the alert
// ladder, the delivering wake's receipt, the act-by climb, and the owner only for an urgent ticket. Injected clock throughout.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, detectorTallies, expectations, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { recordFaultPlan } from "../src/services/stuck-ledger.js";
import { HOLD_REASON, WRAPUP_HOLD_REASON } from "../src/services/maintenance.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function build(db: Db) {
  return buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
}

async function setup() {
  clock = new Date("2026-12-01T14:00:00Z");
  const { db, close } = await openPglite();
  let built = await build(db);
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const [blocker] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Add the export button", systemState: "review", assigneeAgentId: ceo!.id }).returning();
  const [waiting] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Export the designs", systemState: "blocked", assigneeAgentId: dev.id }).returning();
  await db.insert(ticketDependencies).values({ blockedTicketId: waiting!.id, blockerTicketId: blocker!.id, until: "merged" });
  await db.delete(wakes);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  /** The blocker merges now, and the scheduler hears of it (the event-time write). */
  const merge = async (opts: { event?: boolean } = {}) => {
    await db.update(tickets).set({ mergedAt: clock, mergeCommit: "abc1234" }).where(eq(tickets.id, blocker!.id));
    if (opts.event !== false) await built.scheduler.onTicketMerged(blocker!.id);
  };
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const faultWakes = () => db.select().from(wakes).where(eq(wakes.reason, "fault"));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder; items?: unknown[] }).ladder;
  const restart = async () => {
    await built.app.close();
    built = await build(db);
  };
  return { db, close, get built() { return built; }, restart, companyId, dev, ceo: ceo!, blocker: blocker!, waiting: waiting!, advance, merge, faultCards, faultWakes, ladderOf };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("blocker-done-not-moved (criterion 1)", () => {
  it("a blocker merges and the waiting ticket gets no run for 30 minutes: exactly one fault card, to its assignee, naming the blocker", async () => {
    await ctx.merge();
    // Boss Man's own release (Ready + an "unblocked" wake) is not a run, so it does not meet the deadline.
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, ctx.waiting.id)))[0]!.systemState).toBe("ready");
    ctx.advance(29);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.dev.id, status: "open" });
    expect(cards[0]!.question).toContain('"Add the export button"');
    expect(cards[0]!.question).toContain("merged at 14:00 UTC");
    const fw = await ctx.faultWakes();
    expect(fw).toHaveLength(1);
    expect(fw[0]!).toMatchObject({ agentId: ctx.dev.id, ticketId: ctx.waiting.id, status: "queued" });
    expect(fw[0]!.note).toContain(cards[0]!.id);
    // Later passes raise nothing new.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.faultWakes()).toHaveLength(1);
  });

  it("a run on the waiting ticket before the deadline meets it: no card, and the row is stamped met", async () => {
    await ctx.merge();
    ctx.advance(20);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.waiting.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(expectations);
    expect(row!.metAt).not.toBeNull();
  });

  it("the fixer's run on the ticket closes the open card by itself (the closer re-runs the rule)", async () => {
    await ctx.merge();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.waiting.id, startedAt: clock });
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, card!.id)))[0]!.status).toBe("withdrawn");
  });
});

describe("restart safety (criterion 2)", () => {
  it("the service restarts between the start and the due time, and the fault is still raised on time", async () => {
    await ctx.merge();
    ctx.advance(10);
    await ctx.restart();
    ctx.advance(20);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("with no event-time write at all (a crash right after the merge), the reconcile alone starts and raises it", async () => {
    await ctx.merge({ event: false });
    await ctx.restart();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [row] = await ctx.db.select().from(expectations);
    expect(row!.startedAt.toISOString()).toBe("2026-12-01T14:00:00.000Z");
    expect(await ctx.faultCards()).toHaveLength(1);
  });
});

describe("one card per key (criterion 3)", () => {
  it("a second raise with the same key adds evidence and a count to the open card and starts no new wake", async () => {
    const raise = (evidence: string) => ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: `blocker-done-not-moved:${ctx.waiting.id}`, ticketId: ctx.waiting.id, evidence, fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    const first = await raise("First blocker merged; no run since.");
    const before = (await ctx.db.select().from(wakes)).length;
    const second = await raise("Second blocker merged; no run since.");
    expect(second!.id).toBe(first!.id);
    expect(await ctx.faultCards()).toHaveLength(1);
    const [card] = await ctx.faultCards();
    expect(((card!.context as { items: unknown[] }).items)).toHaveLength(2);
    expect(card!.question).toContain("found 2 times");
    expect((await ctx.db.select().from(wakes)).length).toBe(before);
  });
});

describe("receipts and climbs (criterion 4)", () => {
  async function raised() {
    await ctx.merge();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    return card!;
  }

  it("a delivering wake held (other than by an update hold) climbs to the CEO in the same pass", async () => {
    const card = await raised();
    const [w] = await ctx.faultWakes();
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: "budget check failed" }).where(eq(wakes.id, w!.id));
    await ctx.built.ledger.pass();
    const l = await ctx.ladderOf(card.id);
    expect(l.rung).toBe("ceo");
    expect(l.hops.at(-1)!.why).toContain("held (budget check failed)");
    const ceoWakes = (await ctx.faultWakes()).filter((x) => x.agentId === ctx.ceo.id);
    expect(ceoWakes).toHaveLength(1);
  });

  it("BOS-3363: a wake an update hold keeps queued is not a failed delivery; it gets its 10 minutes once the hold lifts", async () => {
    const card = await raised();
    const [w] = await ctx.faultWakes();
    // What scheduler.ts writes on a wake a runner update (or a wrap-up) holds.
    await ctx.db.update(wakes).set({ status: "queued", statusReason: HOLD_REASON }).where(eq(wakes.id, w!.id));
    for (let i = 0; i < 4; i++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
      expect((await ctx.ladderOf(card.id)).rung).toBe("fixer");
    }
    await ctx.db.update(wakes).set({ statusReason: WRAPUP_HOLD_REASON }).where(eq(wakes.id, w!.id));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card.id)).rung).toBe("fixer");
    // The hold lifts; the wake still sits queued (its agent busy, say): the usual 10 minutes, counted from the lift.
    await ctx.db.update(wakes).set({ statusReason: null }).where(eq(wakes.id, w!.id));
    ctx.advance(9);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card.id)).rung).toBe("fixer");
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
  });

  it("a dropped wake climbs at once", async () => {
    const card = await raised();
    const [w] = await ctx.faultWakes();
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.id, w!.id));
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
  });

  it("a refused fixer (paused) is skipped at the raise: the card goes straight to the CEO", async () => {
    // Raised directly: the blocker rule itself counts a paused assignee as met (nothing to chase), but another rule's fixer
    // may be paused when its card is placed.
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    const card = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-paused", ticketId: ctx.waiting.id, evidence: "Stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    expect(card!.rung).toBe("ceo");
    expect((await ctx.ladderOf(card!.id)).hops[0]!.why).toContain("Developer is paused");
    expect((await ctx.faultWakes()).map((w) => w.agentId)).toEqual([ctx.ceo.id]);
  });

  it("a run that never started climbs at once; a queued wake climbs after 10 minutes", async () => {
    const card = await raised();
    const [w] = await ctx.faultWakes();
    const [r] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "lost: never started" }).returning();
    await ctx.db.update(wakes).set({ status: "launched", runId: r!.id }).where(eq(wakes.id, w!.id));
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");

    // A second card: its wake just sits queued.
    const [t2] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Other", systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    const c2 = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-queued", ticketId: t2!.id, evidence: "Stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    ctx.advance(9);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("fixer");
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("ceo");
  });

  it("not acted on by actBy: climbs once to the CEO, parks there, and never reaches the owner", async () => {
    const card = await raised();
    ctx.advance(31);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
    const ceoWakes = async () => (await ctx.faultWakes()).filter((x) => x.agentId === ctx.ceo.id).length;
    expect(await ceoWakes()).toBe(1);
    for (let i = 0; i < 6; i++) {
      ctx.advance(30);
      await ctx.built.alerts.sweep();
      await ctx.built.ledger.pass();
    }
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
    expect(await ceoWakes()).toBe(1);
  });

  it("an urgent ticket (blocksOwner) reaches the owner, through the CEO", async () => {
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, ctx.waiting.id));
    const card = await raised();
    expect((card.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault_owner");
    ctx.advance(31);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
    ctx.advance(31);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card.id)).rung).toBe("owner");
  });

  it("a plan with a time from the fixer becomes the new deadline", async () => {
    const card = await raised();
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, decisionId: card.id, plan: "x", by: new Date(clock.getTime() + 3_600_000), now: clock })).toContain("Only the agent");
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, agentId: ctx.dev.id, decisionId: card.id, plan: "x", by: new Date(clock.getTime() + 25 * 3_600_000), now: clock })).toContain("within 24 hours");
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, agentId: ctx.dev.id, decisionId: card.id, plan: "Starting after the review I'm on", by: new Date(clock.getTime() + 2 * 3_600_000), now: clock })).toBeNull();
    ctx.advance(60);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card.id)).rung).toBe("fixer");
    ctx.advance(61);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card.id)).rung).toBe("ceo");
  });
});

describe("update-wait-overdue (the adapter)", () => {
  it("a wait past its expected end raises once, to the CEO when there is no infra engineer, and closes when the wait ends", async () => {
    const since = clock.toISOString();
    await ctx.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since, forUpdate: "none" } });
    ctx.advance(29);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.question).toContain("agents to wrap up their work");
    // BOS-3363: a fault about the update itself wakes under "update fault", the one fault reason an update hold passes.
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id))).map((w) => w.reason)).toEqual(["update fault"]);
    expect(await ctx.faultWakes()).toHaveLength(0);
    await ctx.db.delete(settings).where(eq(settings.key, "maintenance"));
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("withdrawn");
  });
});

describe("tallies and server_status (criterion 5)", () => {
  it("server_status shows the open fault (key, fixer, since, next climb) and the day's tallies", async () => {
    await ctx.merge();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const status = (await ctx.built.serverStatus.status(ctx.companyId)) as { faults: { open: Array<Record<string, unknown>>; tallies: Array<Record<string, unknown>> } };
    expect(status.faults.open).toHaveLength(1);
    expect(status.faults.open[0]!).toMatchObject({ key: `blocker-done-not-moved:${ctx.waiting.id}`, fixer: "Developer", rung: "fixer", nextClimbAt: "2026-12-01T15:00:00.000Z" });
    const [t] = await ctx.db.select().from(detectorTallies);
    expect(t).toMatchObject({ kind: "blocker-done-not-moved", day: "2026-12-01", checked: 1, found: 1, raised: 1 });
  });

  it("the CEO's \"Not a fault\" is counted once in closed_not_fault", async () => {
    await ctx.merge();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    await ctx.db.update(decisions).set({ status: "answered", answer: "Not a fault", answeredAt: clock }).where(eq(decisions.id, card!.id));
    await ctx.built.ledger.pass();
    await ctx.built.ledger.pass();
    const [t] = await ctx.db.select().from(detectorTallies);
    expect(t!.closedNotFault).toBe(1);
  });
});
