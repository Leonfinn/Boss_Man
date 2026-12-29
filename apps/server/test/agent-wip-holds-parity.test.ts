// BOS-5074 review: agentWipHolds is the bulk form of agentWipHold used by the Board and task page start check.
// Both must give the same answer for every start-limit rule (agent, company, urgent, queue exemptions, next up,
// and a previously started ticket held at its agent's limit after a failed check).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, agents, companies, projects, runs, settings, tickets } from "../src/db/schema.js";
import { agentWipHold, agentWipHolds, setStartHoldCounts } from "../src/services/agent-wip.js";

let ctx: Awaited<ReturnType<typeof setup>>;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  setStartHoldCounts(null);
  await ctx.close();
});

async function setup() {
  const { db, close } = await openPglite();
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [other] = await db.insert(companies).values({ name: `Other ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  const agent = async (role: "ceo" | "worker", name: string) => (await db.insert(agents).values({ companyId: co!.id, name, role, agentKind: "claude" } as never).returning())[0]!;
  const ceo = await agent("ceo", "CEO");
  const worker = await agent("worker", "Worker");
  const otherWorker = await agent("worker", "Other worker");
  let n = 0;
  const ticket = async (state: typeof tickets.$inferInsert["systemState"], patch: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: ++n, assigneeAgentId: worker.id, systemState: state, ...patch } as never).returning())[0]!;
  const note = async (ticketId: string, summary: string) => db.insert(activity).values({ companyId: co!.id, ticketId, kind: "state", summary });
  const setLimits = (value: { agent: number | null; company: number | null }) => db.insert(settings).values({ key: "wip_limits", value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  const counts = { merges: 0, quickChecks: 0, ownerWaiting: 0 };
  setStartHoldCounts(async () => ({ ...counts }));
  const parity = async (...rows: Array<typeof tickets.$inferSelect>) => {
    const bulk = await agentWipHolds(db, rows);
    for (const t of rows) expect(bulk.get(t.id) ?? null, `ticket ${t.id}`).toEqual((await agentWipHold(db, t)).hold);
    return bulk;
  };
  return { db, close, company: co!.id, otherCompany: other!.id, project: p!.id, ceo, worker, otherWorker, ticket, note, setLimits, counts, parity };
}

describe("agentWipHolds matches agentWipHold", () => {
  it("holds at the agent limit and lets an urgent ticket past", async () => {
    const c = ctx;
    await c.setLimits({ agent: 1, company: null });
    await c.ticket("in_progress");
    const plain = await c.ticket("ready");
    const urgent = await c.ticket("ready", { urgent: true });
    const bulk = await c.parity(plain, urgent);
    expect(bulk.get(plain.id)?.scope).toBe("agent");
    expect(bulk.get(urgent.id)).toBeNull();
  });

  it("holds at the company limit and lets an urgent ticket past", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: 1 });
    await c.ticket("in_progress");
    const plain = await c.ticket("ready", { assigneeAgentId: c.otherWorker.id });
    const urgent = await c.ticket("ready", { assigneeAgentId: c.otherWorker.id, urgent: true });
    const bulk = await c.parity(plain, urgent);
    expect(bulk.get(plain.id)?.scope).toBe("company");
    expect(bulk.get(urgent.id)).toBeNull();
  });

  it("matches the queue limits and their CEO, live-fix, urgent and no-code exemptions", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    await c.db.update(companies).set({ holdStartsMergesWaiting: 1, holdStartsQuickChecksQueued: 1, holdStartsOwnerWaiting: 1 }).where(eq(companies.id, c.company));
    c.counts.merges = 2;
    c.counts.quickChecks = 2;
    c.counts.ownerWaiting = 2;
    const plain = await c.ticket("ready");
    const urgent = await c.ticket("ready", { urgent: true });
    const liveFix = await c.ticket("ready", { fixesLive: "server freezes as memory climbs" });
    const byCeo = await c.ticket("ready", { assigneeAgentId: c.ceo.id });
    const noCode = await c.ticket("ready", { noCode: true });
    const bulk = await c.parity(plain, urgent, liveFix, byCeo, noCode);
    expect(bulk.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { merges: true, checks: true, owner: true } });
    expect(bulk.get(urgent.id)).toBeNull();
    expect(bulk.get(liveFix.id)).toBeNull();
    expect(bulk.get(byCeo.id)).toBeNull();
    // A no-code ticket skips the merge and check limits but still waits for the owner's items.
    expect(bulk.get(noCode.id)).toMatchObject({ scope: "queue", queueLimits: { merges: false, checks: false, owner: true } });

    // With only the check/merge queue over, a no-code ticket starts; with only the owner limit over, both are held.
    await c.db.update(companies).set({ holdStartsOwnerWaiting: null }).where(eq(companies.id, c.company));
    c.counts.ownerWaiting = 0;
    const bulkNoOwner = await c.parity(plain, noCode);
    expect(bulkNoOwner.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { merges: true, checks: true, owner: false } });
    expect(bulkNoOwner.get(noCode.id)).toBeNull();
    await c.db.update(companies).set({ holdStartsMergesWaiting: null, holdStartsQuickChecksQueued: null, holdStartsOwnerWaiting: 1 }).where(eq(companies.id, c.company));
    c.counts.merges = 0;
    c.counts.quickChecks = 0;
    c.counts.ownerWaiting = 2;
    const bulkOwner = await c.parity(plain, noCode);
    expect(bulkOwner.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { merges: false, checks: false, owner: true } });
    expect(bulkOwner.get(noCode.id)).toMatchObject({ scope: "queue", queueLimits: { merges: false, checks: false, owner: true } });
  });

  it("holds as Next up behind the agent's live run, and marks a second Next up the same way", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    const running = await c.ticket("in_progress");
    await c.db.insert(runs).values({ companyId: c.company, agentId: c.worker.id, ticketId: running.id, startedAt: new Date() });
    const nextUp = await c.ticket("ready", { nextUpAt: new Date() });
    const behind = await c.ticket("ready");
    const bulk = await c.parity(nextUp, behind);
    expect(bulk.get(nextUp.id)).toMatchObject({ scope: "next_up" });
    expect(bulk.get(nextUp.id)?.second ?? false).toBe(false);
    expect(bulk.get(behind.id)).toMatchObject({ scope: "next_up", second: true });
  });

  it("holds a previously started ticket only when it was sent back with wipHeldAt and the agent is full", async () => {
    const c = ctx;
    await c.setLimits({ agent: 1, company: null });
    await c.ticket("in_progress");
    const bounced = await c.ticket("ready", { wipHeldAt: new Date() });
    await c.note(bounced.id, "ready -> in_progress: started");
    const started = await c.ticket("ready");
    await c.note(started.id, "ready -> in_progress: started");
    const bulk = await c.parity(bounced, started);
    expect(bulk.get(bounced.id)?.scope).toBe("agent");
    expect(bulk.get(started.id)).toBeNull();
    // Room at the agent's limit clears it on both.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.systemState, "in_progress"));
    const room = await c.parity(bounced);
    expect(room.get(bounced.id)).toBeNull();
  });

});
