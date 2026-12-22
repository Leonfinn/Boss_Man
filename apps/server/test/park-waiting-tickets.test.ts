// BOS-3890: the one-time pass that moves never-started tickets which only wait on a ticket link from Blocked to Backlog.
// Seeded the way the live board has them: an assigned ticket in Blocked with a "waits on" row and no run, branch or history
// of work. The cases that must stay in Blocked (started, dated, on an owner's card, a parent waiting on its sub-task) sit beside it.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, ticketDependencies, tickets } from "../src/db/schema.js";
import { parkNeverStartedWaiters, parkNeverStartedWaitersOnce } from "../src/services/park-waiting-tickets.js";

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
  const req = (method: "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const ticket = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id })).json() as { id: string };
    await db.update(tickets).set({ systemState: state, ...patch }).where(eq(tickets.id, t.id));
    return t;
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const history = async (id: string) => (await db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "state")))).map((r) => r.summary);
  /** A ticket that sits in Blocked waiting on `blocker`, the way create_ticket and the old waiting rule left it. */
  const waiter = async (blocker: { id: string }, patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = await ticket("blocked", patch);
    await built.work.addDependency(t.id, { ticketId: blocker.id });
    return t;
  };
  return { ...built, db, close, req, company, ceo, project, worker, ticket, row, history, waiter };
}

describe("the one-time pass for waiting tickets nobody started (BOS-3890)", () => {
  it("moves a never-started ticket that only waits on a ticket link to Backlog, keeps the link, and does it once", async () => {
    const c = (ctx = await setup());
    const blocker = await c.ticket("in_progress");
    const t = await c.waiter(blocker);
    const logs: string[] = [];
    expect(await parkNeverStartedWaiters(c.db, { log: (l) => logs.push(l) })).toEqual([t.id]);
    expect((await c.row(t.id)).systemState).toBe("backlog");
    expect(await c.history(t.id)).toEqual(["blocked -> backlog: Boss Man: work that has not started and only waits on another ticket waits in Backlog"]);
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, t.id))).map((d) => d.blockerTicketId)).toEqual([blocker.id]);
    expect(logs).toHaveLength(1);
    // A second pass finds nothing, and one put back in Blocked by hand is not moved again.
    expect(await parkNeverStartedWaiters(c.db)).toEqual([]);
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, t.id));
    expect(await parkNeverStartedWaiters(c.db)).toEqual([]);
    expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  it("leaves started work in Blocked: a branch, a move to In progress or review in its history", async () => {
    const c = (ctx = await setup());
    const blocker = await c.ticket("in_progress");
    const withBranch = await c.waiter(blocker, { branch: "bossman/example-branch" });
    const wasInProgress = await c.waiter(blocker);
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: wasInProgress.id, kind: "state", summary: "ready -> in_progress: Boss Man: started on the wake" });
    const wasInReview = await c.waiter(blocker);
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: wasInReview.id, kind: "state", summary: "in_progress -> review: Moved to review" });
    expect(await parkNeverStartedWaiters(c.db)).toEqual([]);
    for (const t of [withBranch, wasInProgress, wasInReview]) expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  it("leaves a ticket with any other hold: a date, an owner's card, or a sub-task it asked for", async () => {
    const c = (ctx = await setup());
    const blocker = await c.ticket("in_progress");
    const dated = await c.waiter(blocker, { blockedUntil: new Date(Date.now() + 86_400_000) });
    const onCard = await c.waiter(blocker);
    await c.decisions.raise({ companyId: c.company.id, agentId: c.ceo.id, question: "Which provider?", options: ["A", "B"], recommended: "A", blocksTicketId: onCard.id, triedFirst: "Compared both" });
    const parent = await c.ticket("blocked");
    const child = await c.ticket("backlog", { parentTicketId: parent.id });
    await c.work.addDependency(parent.id, { ticketId: child.id, until: "done" });
    const cardOnly = await c.ticket("in_progress");
    await c.decisions.raise({ companyId: c.company.id, agentId: c.ceo.id, question: "Ship it?", options: ["Yes", "No"], recommended: "Yes", blocksTicketId: cardOnly.id, triedFirst: "Read it" });
    expect(await parkNeverStartedWaiters(c.db)).toEqual([]);
    for (const t of [dated, onCard, parent, cardOnly]) expect((await c.row(t.id)).systemState).toBe("blocked");
  });

  it("runs once at start-up: a second start moves nothing, and the minute sweep never does it", async () => {
    const c = (ctx = await setup());
    const blocker = await c.ticket("in_progress");
    const first = await c.waiter(blocker);
    await c.sweeps.run();
    expect((await c.row(first.id)).systemState).toBe("blocked");
    expect(await parkNeverStartedWaitersOnce(c.db, () => {})).toEqual([first.id]);
    const later = await c.waiter(blocker);
    expect(await parkNeverStartedWaitersOnce(c.db, () => {})).toEqual([]);
    expect((await c.row(later.id)).systemState).toBe("blocked");
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/onPromote\([\s\S]*void parkNeverStartedWaitersOnce\(db,[\s\S]*leader\.onDemote/);
  });

  it("leaves a check ticket to its own pass (BOS-3886)", async () => {
    const c = (ctx = await setup());
    const build = await c.ticket("in_progress");
    const check = await c.waiter(build, { checksTicketId: build.id, checksCriterion: 2 });
    expect(await parkNeverStartedWaiters(c.db)).toEqual([]);
    expect((await c.row(check.id)).systemState).toBe("blocked");
  });
});
