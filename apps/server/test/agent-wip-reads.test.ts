// BOS-2750: the small database-backed reads behind the WIP limit (agent-wip.ts): countWip, wasStarted and
// startHoldExempt. Tested against the in-memory database with rows inserted straight into the tables, as
// test/check-hold.test.ts does (no buildApp).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, projects, tickets } from "../src/db/schema.js";
import { countWip, startHoldExempt, wasStarted } from "../src/services/agent-wip.js";

let ctx: Awaited<ReturnType<typeof setup>>;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.close();
});

async function setup() {
  const { db, close } = await openPglite();
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const agent = async (role: "ceo" | "manager" | "worker", name: string) => (await db.insert(agents).values({ companyId: co!.id, name, role, agentKind: "claude" } as never).returning())[0]!;
  const worker = await agent("worker", "Worker");
  let n = 0;
  const ticket = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: worker.id, systemState: state, ...patch } as never).returning())[0]!;
  const note = async (ticketId: string, kind: string, summary: string) => db.insert(activity).values({ companyId: co!.id, ticketId, kind, summary });
  return { db, close, company: co!.id, project: p!.id, worker, agent, ticket, note };
}

describe("countWip", () => {
  it("counts the tickets matching a where, and leaves one out with exceptId", async () => {
    const { db, ticket } = ctx;
    const first = await ticket("in_progress");
    await ticket("in_progress");
    await ticket("ready");
    const inProgress = eq(tickets.systemState, "in_progress");
    expect(await countWip(db, inProgress)).toBe(2);
    expect(await countWip(db, inProgress, first.id)).toBe(1);
  });

  it("counts every ticket when where is undefined, and none when nothing matches", async () => {
    const { db, ticket } = ctx;
    await ticket("in_progress");
    await ticket("ready");
    await ticket("review");
    expect(await countWip(db, undefined)).toBe(3);
    expect(await countWip(db, eq(tickets.systemState, "blocked"))).toBe(0);
  });
});

describe("wasStarted", () => {
  // BOS-4466: "started" is the first-start time a database trigger sets, not a line in the history, and no column move undoes it.
  it("is true for a ticket that reached In progress and was then put back in Ready", async () => {
    const { db, ticket } = ctx;
    const t = await ticket("in_progress");
    await db.update(tickets).set({ systemState: "ready" }).where(eq(tickets.id, t.id));
    expect(await wasStarted(db, t.id)).toBe(true);
  });

  it("is true for a ticket that went straight to Review, and for a merged one", async () => {
    const { db, ticket } = ctx;
    expect(await wasStarted(db, (await ticket("review")).id)).toBe(true);
    const merged = await ticket("ready", { mergedAt: new Date() });
    expect(await wasStarted(db, merged.id)).toBe(true);
  });

  it("is false for a ticket that only sat in Backlog, Ready or Blocked, whatever the history says", async () => {
    const { db, ticket, note } = ctx;
    const t = await ticket("backlog");
    await note(t.id, "state", "backlog -> ready: assigned");
    await note(t.id, "state", "ready -> in_progress: a history line alone starts nothing");
    await db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, t.id));
    expect(await wasStarted(db, t.id)).toBe(false);
  });

  it("starts again after done: a reopened ticket is new work", async () => {
    const { db, ticket } = ctx;
    const t = await ticket("in_progress");
    await db.update(tickets).set({ systemState: "done", outcome: "cancelled" }).where(eq(tickets.id, t.id));
    expect((await db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.firstStartedAt).toBeNull();
    await db.update(tickets).set({ systemState: "ready", outcome: null }).where(eq(tickets.id, t.id));
    expect(await wasStarted(db, t.id)).toBe(false);
  });
});

describe("startHoldExempt", () => {
  it("passes an urgent ticket and one that fixes a live problem when the owner or the CEO marked it", async () => {
    const { db, worker } = ctx;
    expect(await startHoldExempt(db, { urgent: true, fixesLive: null, assigneeAgentId: worker.id, keptMarkBy: "owner" })).toBe(true);
    expect(await startHoldExempt(db, { urgent: false, fixesLive: "server freezes", assigneeAgentId: worker.id, keptMarkBy: "ceo" })).toBe(true);
  });

  it("does not pass an urgent or live-fix mark an agent wrote (BOS-4466)", async () => {
    const { db, worker } = ctx;
    expect(await startHoldExempt(db, { urgent: true, fixesLive: null, assigneeAgentId: worker.id, keptMarkBy: null })).toBe(false);
    expect(await startHoldExempt(db, { urgent: false, fixesLive: "server freezes", assigneeAgentId: worker.id, keptMarkBy: null })).toBe(false);
    // A kept mark with no urgent or live-fix mark left rests on nothing.
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: worker.id, keptMarkBy: "owner" })).toBe(false);
  });

  it("does not pass blank fixesLive text, and needs no assignee", async () => {
    const { db } = ctx;
    expect(await startHoldExempt(db, { urgent: false, fixesLive: "   ", assigneeAgentId: null, keptMarkBy: "owner" })).toBe(false);
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: null, keptMarkBy: null })).toBe(false);
  });

  it("passes a ticket assigned to the CEO and not one assigned to anyone else", async () => {
    const { db, worker, agent } = ctx;
    const ceo = await agent("ceo", "The CEO");
    const manager = await agent("manager", "A manager");
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: ceo.id, keptMarkBy: null })).toBe(true);
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: worker.id, keptMarkBy: null })).toBe(false);
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: manager.id, keptMarkBy: null })).toBe(false);
  });

  it("does not pass an assignee id with no agent row", async () => {
    const { db } = ctx;
    expect(await startHoldExempt(db, { urgent: false, fixesLive: null, assigneeAgentId: "00000000-0000-0000-0000-000000000000", keptMarkBy: null })).toBe(false);
  });
});
