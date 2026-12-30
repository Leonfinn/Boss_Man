import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { markStaleCards } from "../src/services/card-facts.js";

// BOS-5038: an open card whose ticket has moved on since the card was written says "may be out of date" and what changed.
// Every pass here is the real sweep (sweeps.run), and every card is read back through the route the Decisions page uses.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const statements: string[] = [];
  const { db, close } = await openPglite(undefined, { logQuery: (q) => statements.push(q) });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => (await built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) })).json();
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })) as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })) as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })) as { id: string };
  // Minutes from now, so the order of events never rests on how fast the test runs.
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  type State = "ready" | "in_progress" | "review" | "backlog" | "blocked" | "done";
  const ticket = async (title: string, state: State = "in_progress") => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })) as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: state, stateChangedAt: at(1) }).where(eq(tickets.id, t.id));
    return t;
  };
  /** The state trigger writes the history row from state_changed_at, as in real use. */
  const move = (id: string, state: State, minutes: number, more: Record<string, unknown> = {}) => db.update(tickets).set({ systemState: state, stateChangedAt: at(minutes), ...more }).where(eq(tickets.id, id));
  /** An open question about a ticket, written 10 minutes from now. */
  const card = async (ticketId: string, question: string, context: Record<string, unknown> = {}) => {
    const [d] = await db.insert(decisions).values({ companyId: company.id, kind: "question", question, options: ["Yes", "No"], recommendedOption: "Yes", tier: "owner", raisedByAgentId: worker.id, createdAt: at(10), context: { type: "question", ticketId, ...context } }).returning();
    return d!;
  };
  const shown = async (id: string) => {
    const queue = (await req("GET", "/api/decisions")) as Array<{ id: string; staleReason: string | null; staleAt: string | null }>;
    return queue.find((d) => d.id === id)!;
  };
  return { ...built, db, close, statements, req, company, project, worker, at, ticket, move, card, shown };
}

describe("open cards whose facts have changed (BOS-5038)", () => {
  it("marks the changed card with what changed, leaves the unchanged one alone, and wakes nobody", async () => {
    const c = (ctx = await setup());
    const [moved, same] = [await c.ticket("Fix the footer"), await c.ticket("Fix the header")];
    const [a, b] = [await c.card(moved.id, "Should the footer be blue?"), await c.card(same.id, "Should the header be blue?")];
    await c.sweeps.run();
    expect((await c.shown(a.id)).staleReason).toBeNull();
    const before = (await c.db.select().from(wakes)).length;
    await c.move(moved.id, "review", 20);
    await c.sweeps.run();
    const marked = await c.shown(a.id);
    expect(marked.staleReason).toMatch(/"Fix the footer" is now in review\.$/);
    expect(marked.staleAt).not.toBeNull();
    expect(await c.shown(b.id)).toMatchObject({ staleReason: null, staleAt: null });
    expect((await c.db.select().from(wakes)).length).toBe(before);
  });

  it("takes the mark off when the ticket is back where it was, and keeps the first time while it stands", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the footer");
    const d = await c.card(t.id, "Should the footer be blue?");
    await c.move(t.id, "review", 20);
    await c.sweeps.run();
    const first = (await c.shown(d.id)).staleAt;
    await c.move(t.id, "backlog", 30);
    await c.sweeps.run();
    expect(await c.shown(d.id)).toMatchObject({ staleAt: first, staleReason: expect.stringMatching(/was moved to Backlog\.$/) });
    await c.move(t.id, "in_progress", 40);
    await c.sweeps.run();
    expect(await c.shown(d.id)).toMatchObject({ staleReason: null, staleAt: null });
  });

  it("does not mark a ticket that started work or waits on its own card", async () => {
    const c = (ctx = await setup());
    const [started, waiting] = [await c.ticket("Start me", "ready"), await c.ticket("Hold me")];
    const [a, b] = [await c.card(started.id, "Start with the menu?"), await c.card(waiting.id, "Which one first?")];
    await c.move(started.id, "in_progress", 20);
    await c.move(waiting.id, "blocked", 20);
    await c.sweeps.run();
    expect((await c.shown(a.id)).staleReason).toBeNull();
    expect((await c.shown(b.id)).staleReason).toBeNull();
  });

  it("counts from the end of the run that raised the card, and says nothing while that run goes on", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the footer");
    const d = await c.card(t.id, "Should the footer be blue?");
    const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: t.id, status: "running", startedAt: c.at(5) } as typeof runs.$inferInsert).returning();
    // The agent raises the card, then moves its own ticket to review in the same run.
    await c.move(t.id, "review", 12);
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toBeNull();
    await c.db.update(runs).set({ status: "ended", endedAt: c.at(15) } as Partial<typeof runs.$inferInsert>).where(eq(runs.id, run!.id));
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toBeNull();
    // Sent back after the run: that is news to the card.
    await c.move(t.id, "in_progress", 20);
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toMatch(/is now in progress\.$/);
  });

  it("words a ticket taken out of Backlog by where it is now: Ready is not in progress", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the footer", "backlog");
    const d = await c.card(t.id, "Should the footer be blue?");
    await c.move(t.id, "ready", 20);
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toMatch(/"Fix the footer" was moved to Ready\.$/);
    await c.move(t.id, "in_progress", 30);
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toMatch(/"Fix the footer" is now in progress\.$/);
  });

  it("finds the run that raised the card however many days it lasted, live or over", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the footer");
    const d = await c.card(t.id, "Should the footer be blue?");
    const DAY = 24 * 60;
    const [old] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: t.id, status: "running", startedAt: c.at(-2 * DAY) } as typeof runs.$inferInsert).returning();
    await c.move(t.id, "review", 12);
    // Still going: however long ago it started, the card waits for it. The card pass alone, since the full sweep would end a run this old.
    await markStaleCards(c.db);
    expect((await c.shown(d.id)).staleReason).toBeNull();
    // Over: the move it made before it ended is still its own work, not news to its card.
    await c.db.update(runs).set({ status: "ended", endedAt: c.at(15) } as Partial<typeof runs.$inferInsert>).where(eq(runs.id, old!.id));
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toBeNull();
    await c.move(t.id, "backlog", 20);
    await c.sweeps.run();
    expect((await c.shown(d.id)).staleReason).toMatch(/was moved to Backlog\.$/);
  });

  it("makes the same number of reads however many cards are open, raw statements included, and still judges each card by itself", async () => {
    const c = (ctx = await setup());
    // One of each kind of card that needs a read of its own: a plain question, one that only holds its ticket up, and a permission card whose run is over.
    const [over] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, status: "ended", startedAt: c.at(-60), endedAt: c.at(-50) } as typeof runs.$inferInsert).returning();
    const batch = async (n: number) => {
      const t = await c.ticket(`Named ${n}`);
      const held = await c.ticket(`Held ${n}`);
      const asked = await c.ticket(`Asked ${n}`);
      const named = await c.card(t.id, `Question ${n}?`);
      const holds = await c.card(held.id, `Holding ${n}?`, { ticketId: undefined });
      await c.db.insert(ticketDependencies).values({ blockedTicketId: held.id, blockerDecisionId: holds.id });
      const permission = await c.card(asked.id, `May I ${n}?`, { type: "permission", runId: over!.id });
      return { t, held, asked, cards: [named, holds, permission] };
    };
    const pass = async () => {
      c.statements.length = 0;
      const wrote = await markStaleCards(c.db);
      return { wrote, statements: c.statements.length };
    };
    const first = await batch(0);
    const one = await pass();
    expect(one.wrote).toBe(0);
    expect(one.statements).toBeGreaterThan(0);
    const rest = [];
    for (let n = 1; n <= 6; n++) rest.push(await batch(n));
    expect(await pass()).toEqual(one);

    // Only the tickets that moved mark their own cards.
    for (const id of [first.held.id, rest[2]!.t.id, rest[4]!.asked.id]) await c.move(id, "review", 20);
    expect((await pass()).wrote).toBe(3);
    const marked = (await c.db.select().from(decisions)).filter((d) => d.staleReason).map((d) => d.id).sort();
    expect(marked).toEqual([first.cards[1]!.id, rest[2]!.cards[0]!.id, rest[4]!.cards[2]!.id].sort());
    expect(await pass()).toEqual(one);
  });

  it("checks the other cards when one card's stored details can't be read", async () => {
    const c = (ctx = await setup());
    const [t, other] = [await c.ticket("Fix the footer"), await c.ticket("Fix the header")];
    const broken = await c.card(t.id, "Broken?", { items: "not a list" });
    const good = await c.card(other.id, "Should the header be blue?");
    await c.move(t.id, "review", 20);
    await c.move(other.id, "review", 20);
    const logged: string[] = [];
    expect(await markStaleCards(c.db, { log: (line) => logged.push(line) })).toBe(1);
    expect((await c.shown(good.id)).staleReason).toMatch(/is now in review\.$/);
    expect(logged).toEqual([expect.stringContaining(broken.id)]);
  });

  it("marks a card the team still holds, on the page's team list too", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the footer");
    const d = await c.card(t.id, "The footer job keeps failing.", { ladder: { rung: "ceo", since: new Date().toISOString(), ticketId: t.id } });
    await c.move(t.id, "review", 20);
    await c.sweeps.run();
    const team = (await c.req("GET", "/api/decisions/with-team")) as Array<{ id: string; staleReason: string | null }>;
    expect(team.find((x) => x.id === d.id)?.staleReason).toMatch(/is now in review\.$/);
  });
});
