// BOS-4062: a failed quick check (or GitHub CI before review) sends a held ticket back to its agent. When that agent already holds
// its limit of in-progress tickets (two by default), the ticket goes to Ready, held, with the failing step in its note, and nobody is
// woken then; the idle-slot sweep wakes the agent once the limit has room, carrying the step. With room it goes to In progress and
// the agent is woken as before. Rows are inserted straight into the tables, as check-hold.test.ts does, and the sweep half uses the
// whole app as next-up.test.ts does.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, companies, projects, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { agentWipHold } from "../src/services/agent-wip.js";
import { checkHoldService } from "../src/services/check-hold.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

async function setup() {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "Dylan", role: "worker", agentKind: "claude" } as never).returning();
  let n = 0;
  const ticket = async (state: "in_progress" | "review" | "ready", patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: a!.id, systemState: state, ...patch } as never).returning())[0]!;
  const woken: Array<{ agentId: string; ticketId: string; note: string }> = [];
  const hold = checkHoldService(db, { openReviews: async () => undefined, wake: async (agentId, w) => void woken.push({ agentId, ticketId: w.ticketId, note: w.note }) });
  /** A ticket in Being checked whose quick check has failed with `reason`. */
  const failedHeld = async (patch: Partial<typeof tickets.$inferInsert> = {}, reason = "tests failed in apps/server") => {
    const t = await ticket("review", { checkHoldAt: new Date(), ...patch });
    const [j] = await db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: `tree-${Math.random()}`, state: "failed", reason }).returning();
    return { t, job: j! };
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  return { db, co: co!.id, agent: a!.id, ticket, hold, woken, failedHeld, row };
}

describe("a failed quick check sends the ticket back (BOS-4062)", () => {
  it("goes to Ready, held, with the failing step in its note, and wakes nobody, when the agent already has 2 in progress", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    const after = await s.row(t.id);
    expect(after).toMatchObject({ systemState: "ready", checkHoldAt: null });
    expect(after.wipHeldAt).not.toBeNull();
    expect(after.stateNote).toContain("tests failed in apps/server");
    expect(after.stateNote).toContain("Ready");
    expect(s.woken).toEqual([]);
  });

  it("goes to In progress and wakes the agent when they have room: today's behaviour", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    expect(await s.row(t.id)).toMatchObject({ systemState: "in_progress", checkHoldAt: null, wipHeldAt: null });
    expect(s.woken).toHaveLength(1);
    expect(s.woken[0]).toMatchObject({ agentId: s.agent, ticketId: t.id });
    expect(s.woken[0]!.note).toContain("tests failed in apps/server");
  });

  it("a ticket already counts out of the limit while it waits on a ticket it needs, so room is read the same way as the start hold", async () => {
    const s = await setup();
    // Merged tickets (waiting only for their after-merge check) don't count toward the limit (cantMoveSql), so 2 of them leave room.
    await s.ticket("in_progress", { mergedAt: new Date() });
    await s.ticket("in_progress", { mergedAt: new Date() });
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("in_progress");
  });

  it("an urgent ticket goes to In progress even over the limit, as an urgent start does", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    // BOS-4466: the owner's or the CEO's mark (stamped) passes the limit; the agent's own does not (next test).
    const { t, job } = await s.failedHeld({ urgent: true, keptMarkBy: "ceo", keptMarkAt: new Date() });
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("in_progress");
    expect(s.woken).toHaveLength(1);
  });

  it("an urgent mark nobody stamped (an agent's own) does not go over the limit", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld({ urgent: true });
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("ready");
  });

  it("with the owner's limit set to No limit, nothing is held", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "wip_limits", value: { agent: null, company: null } } as never);
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("in_progress");
  });

  it("with the owner's limit set to 1, one ticket in progress is enough to hold it", async () => {
    const s = await setup();
    await s.db.insert(settings).values({ key: "wip_limits", value: { agent: 1, company: null } } as never);
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("ready");
  });

  it("a restart between the check's end and the settle changes nothing: the sweep makes the same choice", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const { t } = await s.failedHeld();
    const fresh = checkHoldService(s.db, { openReviews: async () => undefined, wake: async () => undefined });
    expect(await fresh.sweep()).toEqual({ released: 0, bounced: 1 });
    expect((await s.row(t.id)).systemState).toBe("ready");
  });

  it("a ticket that is not in Being checked any more is left alone", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const { t, job } = await s.failedHeld();
    await s.db.update(tickets).set({ systemState: "in_progress", checkHoldAt: null }).where(eq(tickets.id, t.id));
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("in_progress");
  });

  it("GitHub's CI failing after a passed quick check is held the same way", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const t = await s.ticket("review", { checkHoldAt: new Date() });
    await s.db.insert(checkJobs).values({ companyId: s.co, projectId: (await s.row(t.id)).projectId, ticketId: t.id, kind: "pre_review", scope: "quick", commit: "headcommit1", tree: "t1", state: "passed" });
    const ci = checkHoldService(s.db, { openReviews: async () => undefined, wake: async (agentId, w) => void s.woken.push({ agentId, ticketId: w.ticketId, note: w.note }), ci: async () => ({ state: "failed", detail: "build (ubuntu)" }) as never });
    await ci.settle(t.id);
    const after = await s.row(t.id);
    expect(after.systemState).toBe("ready");
    expect(after.stateNote).toContain("build (ubuntu)");
    expect(s.woken).toEqual([]);
  });
});

describe("a held bounce keeps waiting for room (BOS-4062)", () => {
  it("agentWipHold holds a started ticket in Ready that has wipHeldAt, only while the agent is at its limit", async () => {
    const s = await setup();
    const a = await s.ticket("in_progress");
    await s.ticket("in_progress");
    // BOS-4466: "started" is the first-start time (a ticket put back in Ready keeps it), not a history line.
    const held = await s.ticket("ready", { wipHeldAt: new Date(), firstStartedAt: new Date() });
    expect((await agentWipHold(s.db, await s.row(held.id))).hold).toMatchObject({ scope: "agent", limit: 2 });
    await s.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    expect((await agentWipHold(s.db, await s.row(held.id))).hold).toBeNull();
  });

  // Infra review of BOS-4062: the agent is running one of its 2 tickets. The other is parked behind that run, which the start
  // count (agentWipCount, BOS-1908) leaves out, so counting through it read 1 and the third ticket joined them in In progress.
  it("an agent with a live run on one of its 2 in-progress tickets still holds 2: a failed check goes to Ready", async () => {
    const s = await setup();
    const running = await s.ticket("in_progress");
    await s.ticket("in_progress");
    await s.db.insert(runs).values({ id: randomUUID(), companyId: s.co, agentId: s.agent, ticketId: running.id, model: "m", startedAt: new Date() });
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    const after = await s.row(t.id);
    expect(after).toMatchObject({ systemState: "ready", checkHoldAt: null });
    expect(after.wipHeldAt).not.toBeNull();
    expect(s.woken).toEqual([]);
  });

  it("a live run on a ticket that is not in progress (a chat, or one waiting in Ready) changes nothing either way", async () => {
    const s = await setup();
    const waiting = await s.ticket("ready");
    await s.ticket("in_progress");
    await s.db.insert(runs).values({ id: randomUUID(), companyId: s.co, agentId: s.agent, ticketId: waiting.id, model: "m", startedAt: new Date() });
    const { t, job } = await s.failedHeld();
    await s.hold.onEnded(job);
    expect((await s.row(t.id)).systemState).toBe("in_progress");
  });

  it("agentWipHold keeps a held Ready bounce held while the agent runs one of its 2 in-progress tickets", async () => {
    const s = await setup();
    const running = await s.ticket("in_progress");
    await s.ticket("in_progress");
    await s.db.insert(runs).values({ id: randomUUID(), companyId: s.co, agentId: s.agent, ticketId: running.id, model: "m", startedAt: new Date() });
    const held = await s.ticket("ready", { wipHeldAt: new Date(), firstStartedAt: new Date() });
    expect((await agentWipHold(s.db, await s.row(held.id))).hold).toMatchObject({ scope: "agent", limit: 2 });
    // The run ends and one of the two moves to review: now there is room.
    await s.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, running.id));
    expect((await agentWipHold(s.db, await s.row(held.id))).hold).toBeNull();
  });

  it("a started ticket in Ready without wipHeldAt is still never held (a review fix or an owner reply starts at once)", async () => {
    const s = await setup();
    await s.ticket("in_progress");
    await s.ticket("in_progress");
    const t = await s.ticket("ready", { firstStartedAt: new Date() });
    expect((await agentWipHold(s.db, await s.row(t.id))).hold).toBeNull();
  });
});

// The sweep half: the whole app, so the idle-slot sweep that wakes held tickets is the real one.
let app: Awaited<ReturnType<typeof appSetup>> | undefined;
afterEach(async () => {
  await app?.app.close();
  await app?.close();
  app = undefined;
});

async function appSetup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "GET", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const ticket = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: worker.id })).json() as { id: string };
    await db.update(tickets).set({ systemState: state, ...patch }).where(eq(tickets.id, t.id));
    await db.delete(wakes).where(eq(wakes.ticketId, t.id));
    return t;
  };
  return { ...built, db, close, company, worker, ticket };
}

describe("the idle-slot sweep wakes the agent when there is room (BOS-4062)", () => {
  it("does not wake while the agent holds 2, then wakes once with the failing step when one leaves progress", async () => {
    const c = (app = await appSetup());
    const one = await c.ticket("in_progress");
    await c.ticket("in_progress");
    const t = await c.ticket("ready", { firstStartedAt: new Date(Date.now() - 60 * 60_000), wipHeldAt: new Date(Date.now() - 5 * 60_000), stateNote: "The quick check of headcomm failed: tests failed in apps/server It is waiting in Ready because Engineer is at the limit of 2" });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "state", summary: "in_progress -> review" } as never);
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "state", summary: "ready -> in_progress" } as never);
    const wakesFor = () => c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id)));

    await c.sweeps.run();
    expect(await wakesFor()).toEqual([]);

    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, one.id));
    await c.sweeps.run();
    const woke = await wakesFor();
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note).toContain("tests failed in apps/server");
    expect(woke[0]!.note).toContain("Your WIP limit has room again");
  });
});
