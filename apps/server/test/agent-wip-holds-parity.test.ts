// BOS-5074 review: agentWipHolds is the bulk form of agentWipHold used by the Board and task page start check.
// Both must give the same answer for every start-limit rule (work in hand and its kept places, agent, company, urgent,
// queue exemptions, next up, and a previously started ticket held at its agent's limit after a failed check).
// anyCandidateStartOpen (BOS-4594, the idle-agents prompt) is the third copy of the rule.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { agents, companies, projects, runs, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { agentWipHold, agentWipHolds, anyCandidateStartOpen, setStartHoldCounts } from "../src/services/agent-wip.js";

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
  const save = (key: string, value: unknown) => db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  const setLimits = (value: { agent: number | null; company: number | null }) => save("wip_limits", value);
  const inHandLimits = (value: { agent: number; company: number; kept: number }) => save("work_in_hand_limits", value);
  const waitsOn = (blockedTicketId: string, blockerTicketId: string) => db.insert(ticketDependencies).values({ blockedTicketId, blockerTicketId, until: "done" });
  const open = (...rows: Array<typeof tickets.$inferSelect>) => anyCandidateStartOpen(db, co!.id, rows, new Date());
  const counts = { merges: 0, quickChecks: 0, ownerWaiting: 0 };
  setStartHoldCounts(async () => ({ ...counts }));
  const parity = async (...rows: Array<typeof tickets.$inferSelect>) => {
    const bulk = await agentWipHolds(db, rows);
    for (const t of rows) expect(bulk.get(t.id) ?? null, `ticket ${t.id}`).toEqual((await agentWipHold(db, t)).hold);
    return bulk;
  };
  /** An urgent mark the owner made, as the database keeps it. An agent's own mark is `{ urgent: true }` alone. */
  const marked = () => ({ urgent: true, keptMarkBy: "owner", keptMarkAt: new Date() });
  return { db, close, company: co!.id, otherCompany: other!.id, project: p!.id, ceo, worker, otherWorker, ticket, setLimits, inHandLimits, waitsOn, open, marked, counts, parity };
}

describe("agentWipHolds matches agentWipHold", () => {
  it("holds at the agent limit and lets the owner's urgent ticket past, not an agent's", async () => {
    const c = ctx;
    await c.setLimits({ agent: 1, company: null });
    await c.ticket("in_progress");
    const plain = await c.ticket("ready");
    const urgent = await c.ticket("ready", c.marked());
    const ownMark = await c.ticket("ready", { urgent: true });
    const bulk = await c.parity(plain, urgent, ownMark);
    expect(bulk.get(plain.id)?.scope).toBe("agent");
    expect(bulk.get(ownMark.id)?.scope).toBe("agent");
    expect(bulk.get(urgent.id)).toBeNull();
  });

  it("holds at the company limit and lets the owner's urgent ticket past", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: 1 });
    await c.ticket("in_progress");
    const plain = await c.ticket("ready", { assigneeAgentId: c.otherWorker.id });
    const urgent = await c.ticket("ready", { assigneeAgentId: c.otherWorker.id, ...c.marked() });
    const bulk = await c.parity(plain, urgent);
    expect(bulk.get(plain.id)?.scope).toBe("company");
    expect(bulk.get(urgent.id)).toBeNull();
  });

  it("holds at the agent's work-in-hand limit, whatever the column, and lets a kept start be its fifth", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    await c.inHandLimits({ agent: 2, company: 40, kept: 3 });
    const waiter = await c.ticket("blocked", { firstStartedAt: new Date() });
    await c.ticket("review");
    const plain = await c.ticket("ready");
    const ownMark = await c.ticket("ready", { urgent: true });
    const urgent = await c.ticket("ready", c.marked());
    const root = await c.ticket("backlog");
    await c.waitsOn(waiter.id, root.id);
    const bulk = await c.parity(plain, ownMark, urgent, root);
    expect(bulk.get(plain.id)).toMatchObject({ scope: "in_hand", inHandFull: "agent", limit: 2 });
    expect(bulk.get(ownMark.id)).toMatchObject({ scope: "in_hand", inHandFull: "agent" });
    expect(bulk.get(urgent.id)).toBeNull();
    expect(bulk.get(root.id)).toBeNull();
  });

  it("keeps the company's last places for kept starts, until those are taken too", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    await c.inHandLimits({ agent: 4, company: 3, kept: 1 });
    await c.ticket("in_progress", { assigneeAgentId: c.otherWorker.id });
    await c.ticket("review", { assigneeAgentId: c.otherWorker.id });
    const plain = await c.ticket("ready");
    const urgent = await c.ticket("ready", c.marked());
    const room = await c.parity(plain, urgent);
    expect(room.get(plain.id)).toMatchObject({ scope: "in_hand", inHandFull: "company", limit: 2 });
    expect(room.get(urgent.id)).toBeNull();
    await c.ticket("in_progress", { assigneeAgentId: c.otherWorker.id, keptPlace: true });
    const full = await c.parity(plain, urgent);
    expect(full.get(urgent.id)).toMatchObject({ scope: "in_hand", inHandFull: "company" });
  });

  it("matches the queue limits and their CEO, live-fix, urgent and no-code exemptions", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    await c.db.update(companies).set({ holdStartsQuickChecksQueued: 1, holdStartsOwnerWaiting: 1 }).where(eq(companies.id, c.company));
    c.counts.quickChecks = 2;
    c.counts.ownerWaiting = 2;
    const plain = await c.ticket("ready");
    const urgent = await c.ticket("ready", c.marked());
    const liveFix = await c.ticket("ready", { fixesLive: "server freezes as memory climbs", keptMarkBy: "owner", keptMarkAt: new Date() });
    const byCeo = await c.ticket("ready", { assigneeAgentId: c.ceo.id });
    const noCode = await c.ticket("ready", { noCode: true });
    const bulk = await c.parity(plain, urgent, liveFix, byCeo, noCode);
    expect(bulk.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { checks: true, owner: true } });
    expect(bulk.get(urgent.id)).toBeNull();
    expect(bulk.get(liveFix.id)).toBeNull();
    expect(bulk.get(byCeo.id)).toBeNull();
    // A no-code ticket skips the check limit but still waits for the owner's items.
    expect(bulk.get(noCode.id)).toMatchObject({ scope: "queue", queueLimits: { checks: false, owner: true } });

    // With only the check queue over, a no-code ticket starts; with only the owner limit over, both are held.
    await c.db.update(companies).set({ holdStartsOwnerWaiting: null }).where(eq(companies.id, c.company));
    c.counts.ownerWaiting = 0;
    const bulkNoOwner = await c.parity(plain, noCode);
    expect(bulkNoOwner.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { checks: true, owner: false } });
    expect(bulkNoOwner.get(noCode.id)).toBeNull();
    await c.db.update(companies).set({ holdStartsQuickChecksQueued: null, holdStartsOwnerWaiting: 1 }).where(eq(companies.id, c.company));
    c.counts.quickChecks = 0;
    c.counts.ownerWaiting = 2;
    const bulkOwner = await c.parity(plain, noCode);
    expect(bulkOwner.get(plain.id)).toMatchObject({ scope: "queue", queueLimits: { checks: false, owner: true } });
    expect(bulkOwner.get(noCode.id)).toMatchObject({ scope: "queue", queueLimits: { checks: false, owner: true } });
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
    const bounced = await c.ticket("ready", { wipHeldAt: new Date(), firstStartedAt: new Date() });
    const started = await c.ticket("ready", { firstStartedAt: new Date() });
    const bulk = await c.parity(bounced, started);
    expect(bulk.get(bounced.id)?.scope).toBe("agent");
    expect(bulk.get(started.id)).toBeNull();
    // Room at the agent's limit clears it on both.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.systemState, "in_progress"));
    const room = await c.parity(bounced);
    expect(room.get(bounced.id)).toBeNull();
  });
});

describe("anyCandidateStartOpen follows the same limits", () => {
  const unassigned = { assigneeAgentId: null };

  it("counts work in hand: only a kept or already started candidate is open when the company is full", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: null });
    await c.inHandLimits({ agent: 4, company: 3, kept: 1 });
    const plain = await c.ticket("ready", unassigned);
    expect(await c.open(plain)).toBe(true);
    const waiter = await c.ticket("blocked", { firstStartedAt: new Date() });
    await c.ticket("review");
    const ownMark = await c.ticket("ready", { ...unassigned, urgent: true });
    expect(await c.open(plain, ownMark)).toBe(false);
    expect(await c.open(await c.ticket("ready", { ...unassigned, ...c.marked() }))).toBe(true);
    expect(await c.open(await c.ticket("ready", { ...unassigned, firstStartedAt: new Date(), systemState: "backlog" }))).toBe(true);
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.systemState, "backlog"));
    const root = await c.ticket("backlog", unassigned);
    await c.waitsOn(waiter.id, root.id);
    expect(await c.open(plain, root)).toBe(true);
  });

  it("applies the in-progress limit and the queue limits, which a kept mark passes", async () => {
    const c = ctx;
    await c.setLimits({ agent: null, company: 1 });
    await c.ticket("in_progress");
    const plain = await c.ticket("ready", unassigned);
    const urgent = await c.ticket("ready", { ...unassigned, ...c.marked() });
    expect(await c.open(plain)).toBe(false);
    expect(await c.open(urgent)).toBe(true);
    await c.setLimits({ agent: null, company: null });
    await c.db.update(companies).set({ holdStartsQuickChecksQueued: 1 }).where(eq(companies.id, c.company));
    c.counts.quickChecks = 1;
    const noCode = await c.ticket("ready", { ...unassigned, noCode: true });
    expect(await c.open(plain)).toBe(false);
    expect(await c.open(noCode)).toBe(true);
    expect(await c.open(urgent)).toBe(true);
    c.counts.quickChecks = 0;
    expect(await c.open(plain)).toBe(true);
  });
});
