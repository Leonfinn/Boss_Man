// DR-085 (BOS-3430): the supply check of the stuck-work ledger. Ready running dry while builders wait (any model, any hour) raises one
// "ready-supply-low" fault whose fixer is the product manager, and the CEO hears of it once, 30 minutes on, if it is still open.
// Injected clock. The first test is the 3 Dec 2026 state: 5 builders (3 with their work waiting in Review, 2 idle), nothing
// startable in Ready, one ticket parked in Backlog; today's code raised nothing at all there.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, expectations, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { BUILDER_TEMPLATES, readIdleBuilders, readSupply } from "../src/services/stuck-ledger-supply.js";
import { registerMergeLineExport } from "../src/mcp-merge-line.js";

let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date("2026-12-01T14:00:00Z"); // a Tuesday afternoon
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const hire = async (name: string, template: string, extra: Partial<typeof agents.$inferInsert> = {}) => {
    const a = (await req("POST", `/api/companies/${companyId}/agents`, { name })).json() as { id: string };
    await db.update(agents).set({ template, role: "worker", ...extra }).where(eq(agents.id, a.id));
    return a;
  };
  await db.delete(wakes);
  const before = new Date(clock.getTime() - 24 * 3_600_000);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ticket = async (title: string, state: typeof tickets.$inferInsert.systemState, assigneeAgentId: string | null, extra: Partial<typeof tickets.$inferInsert> = {}) => {
    const [t] = await db.insert(tickets).values({ companyId, projectId: project.id, title, systemState: state, assigneeAgentId, stateChangedAt: before, lastActivityAt: before, ...extra }).returning();
    return t!;
  };
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const faultWakes = (agentId: string) => db.select().from(wakes).where(and(eq(wakes.agentId, agentId), eq(wakes.reason, "fault")));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;
  const statusOf = async (id: string) => (await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.status;
  return { db, close, built, companyId, ceo: ceo!, hire, advance, ticket, faultCards, faultWakes, ladderOf, statusOf };
}

/** The 3 Dec state: Florence plans; Ann, Bob and Cat wait on merges (their only ticket is in Review); Dan is idle; one ticket parked in Backlog. */
async function dryReady() {
  const florence = await ctx.hire("Florence", "product-manager");
  const builders = [];
  for (const name of ["Ann", "Bob", "Cat"]) {
    const a = await ctx.hire(name, "engineer");
    await ctx.ticket(`${name}'s finished work`, "review", a.id);
    builders.push(a);
  }
  const dan = await ctx.hire("Dan", "senior-dev");
  await ctx.ticket("Parked for later", "backlog", dan.id, { stateNote: "Parked on purpose until the design is agreed" });
  // A background builder (an infinite model) idle too: it counts like any other (any model, any hour). A reviewer is no builder.
  await ctx.hire("Basil", "engineer", { model: "infinite:small:vision" });
  await ctx.hire("Jane", "security-reviewer");
  return { florence, builders, dan };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("ready-supply-low (criteria 1 and 2)", () => {
  it("4 builders waiting and nothing startable in Ready for 10 minutes: one card, fixer Florence, one wake to her and none to the CEO", async () => {
    const { florence } = await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(9);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: florence.id });
    expect((cards[0]!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault");
    const l = await ctx.ladderOf(cards[0]!.id);
    expect(l.rung).toBe("fixer");
    expect(l.fixerAgentId).toBe(florence.id);
    // The words carry the gap: 5 builders (Basil on a background model counts; Jane, a reviewer, does not), none of Ready startable.
    expect(cards[0]!.question).toContain("5 builders (Ann, Basil, Bob, Cat, Dan) have nothing to start");
    expect(cards[0]!.question).toContain("only 0 Ready tickets nobody is on could start now");
    expect(cards[0]!.question).toContain("Add or release at least 5 startable tickets to Ready");
    expect(await ctx.faultWakes(florence.id)).toHaveLength(1);
    expect(await ctx.faultWakes(ctx.ceo.id)).toHaveLength(0);
    // Later passes fold into the open card: no second card, no second wake.
    for (let i = 0; i < 5; i++) {
      ctx.advance(1);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.faultWakes(florence.id)).toHaveLength(1);
  });

  it("still open after 30 minutes: the CEO is woken once, not on every sweep", async () => {
    const { florence } = await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    // Florence's run starts (the card's wake is received) but Ready stays dry.
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: florence.id, startedAt: clock, endedAt: new Date(clock.getTime() + 60_000), outcome: "end_turn" });
    ctx.advance(29);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("fixer");
    expect(await ctx.faultWakes(ctx.ceo.id)).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("ceo");
    expect(await ctx.faultWakes(ctx.ceo.id)).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      ctx.advance(5);
      await ctx.built.ledger.pass();
      await ctx.built.alerts.sweep();
    }
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.faultWakes(ctx.ceo.id)).toHaveLength(1);
    expect(await ctx.faultWakes(florence.id)).toHaveLength(1);
  });

  it("the card clears once Ready holds as many startable tickets as builders wait, and not before", async () => {
    await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    for (const title of ["One", "Two", "Three", "Four"]) await ctx.ticket(title, "ready", null);
    await ctx.built.alerts.sweep();
    expect(await ctx.statusOf(card!.id)).toBe("open");
    await ctx.ticket("Five", "ready", null);
    await ctx.built.alerts.sweep();
    expect(await ctx.statusOf(card!.id)).toBe("withdrawn");
    // A new empty spell later is a new episode: a new row, and after 10 minutes a new card.
    await ctx.db.delete(tickets).where(and(eq(tickets.companyId, ctx.companyId), eq(tickets.systemState, "ready")));
    ctx.advance(1);
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
  });

  it("a gap that closes before 10 minutes raises nothing, and one that returns starts its 10 minutes again", async () => {
    await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(6);
    for (const title of ["One", "Two", "Three", "Four", "Five"]) await ctx.ticket(title, "ready", null);
    await ctx.built.ledger.pass();
    // The row of the first gap is stamped met, so the second gap does not borrow its 6 minutes.
    expect((await ctx.db.select().from(expectations).where(eq(expectations.kind, "ready-supply-low")))[0]!.metAt).not.toBeNull();
    await ctx.db.delete(tickets).where(and(eq(tickets.companyId, ctx.companyId), eq(tickets.systemState, "ready")));
    ctx.advance(1);
    await ctx.built.ledger.pass();
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("the planner answers the card while the gap remains: over 2 hours no new entry and nobody is woken; a newly idle builder starts a new entry", async () => {
    const { florence } = await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    expect(await ctx.faultWakes(florence.id)).toHaveLength(1);
    // Florence answers "none fits" (the card is answered, so its key no longer holds a new raise) and Ready stays dry.
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: clock }).where(eq(decisions.id, card!.id));
    const rows = () => ctx.db.select().from(expectations).where(eq(expectations.kind, "ready-supply-low"));
    for (let i = 0; i < 24; i++) {
      ctx.advance(5);
      await ctx.built.ledger.pass();
      await ctx.built.alerts.sweep();
    }
    expect(await rows()).toHaveLength(1);
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await ctx.faultWakes(florence.id)).toHaveLength(1);
    expect(await ctx.faultWakes(ctx.ceo.id)).toHaveLength(0);
    // A builder who was not waiting before is idle now: new information, so a new entry, and after 10 minutes a new card.
    await ctx.hire("Eve", "engineer");
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect(await rows()).toHaveLength(2);
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(2);
    const fresh = cards.find((c) => c.status === "open")!;
    expect(fresh.question).toContain("Eve");
    expect(fresh.forAgentId).toBe(florence.id);
  });

  it("an answered card's gap that closes and reopens is a new episode", async () => {
    await dryReady();
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: clock }).where(eq(decisions.id, card!.id));
    for (const title of ["One", "Two", "Three", "Four", "Five"]) await ctx.ticket(title, "ready", null);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    await ctx.db.delete(tickets).where(and(eq(tickets.companyId, ctx.companyId), eq(tickets.systemState, "ready")));
    ctx.advance(1);
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(2);
  });

  it("with no product manager the card goes to the CEO; the owner is never asked", async () => {
    const { florence } = await dryReady();
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, florence.id));
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    // Hours later it is still the CEO's card, never the owner's.
    ctx.advance(300);
    await ctx.built.alerts.sweep();
    expect((cards[0]!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault");
    expect((await ctx.faultCards()).every((c) => (c.context as { decisionsKind: string }).decisionsKind === "alert:fault")).toBe(true);
  });

  it("raises nothing when nobody waits, or when Ready already holds enough", async () => {
    await ctx.hire("Florence", "product-manager");
    const ann = await ctx.hire("Ann", "engineer");
    const bob = await ctx.hire("Bob", "engineer");
    // Other kinds have their own faults for work that waits to start; only this kind's card counts here.
    const supplyCards = async () => (await ctx.faultCards()).filter((c) => c.question.includes("Ready is running low"));
    // Ann and Bob are in the middle of their work: nobody waits.
    await ctx.ticket("Ann's work", "in_progress", ann.id);
    await ctx.ticket("Bob's work", "in_progress", bob.id);
    await ctx.built.ledger.pass();
    ctx.advance(60);
    await ctx.built.ledger.pass();
    expect(await supplyCards()).toHaveLength(0);
    // Ann finishes (her ticket goes to Review) and one unassigned Ready ticket waits for her: supply meets demand.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.assigneeAgentId, ann.id));
    await ctx.ticket("Next for Ann", "ready", null);
    expect(await readSupply(ctx.db, ctx.companyId, clock)).toMatchObject({ demand: ["Ann"], supply: 1 });
    ctx.advance(1);
    await ctx.built.ledger.pass();
    ctx.advance(60);
    await ctx.built.ledger.pass();
    expect(await supplyCards()).toHaveLength(0);
  });
});

describe("what counts as supply and as demand", () => {
  it("only a Ready ticket nobody is on, with no open blocker and not parked, is supply", async () => {
    const dan = await ctx.hire("Dan", "engineer");
    await ctx.ticket("Dan's finished work", "review", dan.id);
    const blocker = await ctx.ticket("Unfinished", "in_progress", null);
    const waiting = await ctx.ticket("Waits on the unfinished", "ready", null);
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerTicketId: blocker.id });
    expect(await readSupply(ctx.db, ctx.companyId, clock)).toMatchObject({ supply: 0 });
    await ctx.ticket("Parked", "ready", null, { stateNote: "Parked until the design is agreed" });
    expect(await readSupply(ctx.db, ctx.companyId, clock)).toMatchObject({ supply: 0 });
    await ctx.ticket("Somebody else's", "ready", (await ctx.hire("Eve", "engineer")).id);
    await ctx.ticket("In Backlog", "backlog", null);
    expect(await readSupply(ctx.db, ctx.companyId, clock)).toMatchObject({ demand: ["Dan"], supply: 0 });
    await ctx.ticket("Free to start", "ready", null);
    expect(await readSupply(ctx.db, ctx.companyId, clock)).toMatchObject({ demand: ["Dan"], supply: 1 });
  });

  it("a builder on a background model is demand, with no hours set at any hour; one outside the hours the owner set, a paused one or a non-builder template is not", async () => {
    await ctx.hire("Night", "engineer", { workingHours: { days: [0, 1, 2, 3, 4, 5, 6], start: "20:00", end: "22:00", timeZone: "UTC" } });
    await ctx.hire("Day", "engineer", { workingHours: { days: [0, 1, 2, 3, 4, 5, 6], start: "08:00", end: "18:00", timeZone: "UTC" } });
    await ctx.hire("Basil", "engineer", { model: "infinite:small:vision" });
    await ctx.hire("Pat", "engineer", { paused: true });
    await ctx.hire("Wren", "writer");
    // At 14:00 "Night" (works 20:00-22:00) is outside the hours the owner set; Basil has none set, so counts.
    expect((await readSupply(ctx.db, ctx.companyId, clock)).demand).toEqual(["Basil", "Day"]);
    // At 03:00 only the one with no hours set counts, whatever its model.
    expect((await readSupply(ctx.db, ctx.companyId, new Date("2026-12-02T03:00:00Z"))).demand).toEqual(["Basil"]);
    expect((await readSupply(ctx.db, ctx.companyId, new Date("2026-12-02T21:00:00Z"))).demand).toEqual(["Basil", "Night"]);
    expect(BUILDER_TEMPLATES).toEqual(["engineer", "senior-dev", "senior-infra"]);
  });

  it("a builder with a live run, a review owed or work they can move is busy; one whose only ticket waits on a card or a booked check is not", async () => {
    const live = await ctx.hire("Live", "engineer");
    const t = await ctx.ticket("Live work", "in_progress", live.id);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: live.id, ticketId: t.id, startedAt: clock });
    const parked = await ctx.hire("Parked", "engineer");
    await ctx.ticket("Waiting on a check", "in_progress", parked.id, { monitorAt: new Date(clock.getTime() + 600_000) });
    const moving = await ctx.hire("Moving", "senior-infra");
    await ctx.ticket("Moving", "in_progress", moving.id);
    expect((await readSupply(ctx.db, ctx.companyId, clock)).demand).toEqual(["Parked"]);
  });
});

// BOS-3957: BOS-3898 could not measure idle hours or a card's close time because no record kept them. Each card now records
// when the gap closed, each idle builder's idle start (their last run end, not the pass that noticed), and how many of that
// builder's own tickets were in Review; the Data & Analytics agent reads it back through the merge_line_records
// "supply_cards" export, so this test calls that registered tool and reads the columns back.
describe("BOS-3957: cards record close time, idle starts and per-builder own-Review counts", () => {
  const supplyRows = () => ctx.db.select().from(expectations).where(and(eq(expectations.companyId, ctx.companyId), eq(expectations.kind, "ready-supply-low")));

  /** Call the real merge_line_records tool's "supply_cards" export, capturing the handler a fake server registers. */
  async function supplyExport() {
    let handler: ((args: { since: string; what?: string }) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    const fake = { registerTool: (_name: string, _def: unknown, h: typeof handler) => void (handler = h) };
    registerMergeLineExport(fake as never, ctx.db, { companyId: ctx.companyId } as never);
    const out = await handler!({ since: "2026-01-01T00:00:00.000Z", what: "supply_cards" });
    return JSON.parse(out.content[0]!.text) as { note: string; rows: Array<Record<string, string | number | null>> };
  }

  it("records each idle builder's own-Review count and real idle start, and the gap's close time, through the export", async () => {
    // Two builders idle, each with their own finished work waiting in Review (Ann two, Bob one). Their last runs ended at
    // different times, so a real per-builder idle start differs from the pass that notices the gap.
    const ann = await ctx.hire("Ann", "engineer");
    const bob = await ctx.hire("Bob", "engineer");
    await ctx.ticket("Ann one", "review", ann.id);
    await ctx.ticket("Ann two", "review", ann.id);
    await ctx.ticket("Bob one", "review", bob.id);
    await ctx.hire("Florence", "product-manager");
    const annLastRunEnd = new Date(clock.getTime() - 90 * 60_000);
    const bobLastRunEnd = new Date(clock.getTime() - 20 * 60_000);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ann.id, startedAt: new Date(annLastRunEnd.getTime() - 60_000), endedAt: annLastRunEnd, outcome: "end_turn" });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: bob.id, startedAt: new Date(bobLastRunEnd.getTime() - 60_000), endedAt: bobLastRunEnd, outcome: "end_turn" });

    // The pass that first sees the gap records the builders, their real idle start and their own-Review counts.
    await ctx.built.ledger.pass();
    const raisedAt = clock.toISOString();
    const [row] = await supplyRows();
    const ref = row!.subjectRef as { demand: string[]; builders: Array<{ name: string; idleSince: string; ownInReview: number }> };
    expect(ref.demand.sort()).toEqual(["Ann", "Bob"]);
    const byName = (n: string) => ref.builders.find((b) => b.name === n)!;
    expect(byName("Ann")).toMatchObject({ idleSince: annLastRunEnd.toISOString(), ownInReview: 2 });
    expect(byName("Bob")).toMatchObject({ idleSince: bobLastRunEnd.toISOString(), ownInReview: 1 });
    // readIdleBuilders is the same reading, computed now.
    expect(await readIdleBuilders(ctx.db, ctx.companyId, clock)).toEqual([
      { name: "Ann", idleSince: annLastRunEnd.toISOString(), ownInReview: 2 },
      { name: "Bob", idleSince: bobLastRunEnd.toISOString(), ownInReview: 1 },
    ]);

    // 10 minutes on the card is up. Five startable tickets close the gap; the next pass stamps the row's close time.
    ctx.advance(10);
    await ctx.built.ledger.pass();
    for (const title of ["One", "Two", "Three", "Four", "Five"]) await ctx.ticket(title, "ready", null);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const closedAt = clock.toISOString();
    const [after] = await supplyRows();
    expect(after!.metAt?.toISOString()).toBe(closedAt);

    // The Data & Analytics agent reads it back through the real export tool: close time, each real idle start, each count.
    const { rows } = await supplyExport();
    const [card] = rows.filter((r) => r.card_id === after!.id);
    expect(card!.raised).toBe(raisedAt);
    expect(card!.closed).toBe(closedAt);
    expect(card!.outcome).toBe("closed");
    expect(card!.demand_count).toBe(2);
    expect(card!.builders).toContain(`Ann = ${annLastRunEnd.toISOString()} (own 2 in Review)`);
    expect(card!.builders).toContain(`Bob = ${bobLastRunEnd.toISOString()} (own 1 in Review)`);
  });

  it("marks the card's own close (answered or withdrawn) through the same export, joined from decisions", async () => {
    await ctx.hire("Ann", "engineer");
    await ctx.hire("Florence", "product-manager");
    await ctx.built.ledger.pass();
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    // The product manager answers the card: decisions.answeredAt is its close.
    const answeredAt = new Date(clock.getTime() + 5 * 60_000);    await ctx.db.update(decisions).set({ status: "answered", answeredAt }).where(eq(decisions.id, card!.id));

    const { rows } = await supplyExport();
    const [row] = rows;
    expect(row!.card_closed).toBe(answeredAt.toISOString());
    expect(row!.outcome).toBe("answered");
  });
});
