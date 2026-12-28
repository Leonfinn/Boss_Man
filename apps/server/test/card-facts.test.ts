import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs, tickets, wakes } from "../src/db/schema.js";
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
  const { db, close } = await openPglite();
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
  return { ...built, db, close, req, company, project, worker, at, ticket, move, card, shown };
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
