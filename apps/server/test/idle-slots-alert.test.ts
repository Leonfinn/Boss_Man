// BOS-2358: "nothing is running" alert. No non-chat work run for 15 minutes while a Ready or In-progress ticket of an
// unpaused agent waits raises one CEO card listing why each ticket isn't running; 30 minutes later, if still true, one
// owner notice; both close when a work run starts.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, projects, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { alertClearing, clearWhenOf } from "../src/services/alert-clearing.js";
import { busyAgentIds, setStartHoldCounts } from "../src/services/agent-wip.js";
import { idleSlotsGoneReason, idleSlotsSweep } from "../src/services/idle-slots-alert.js";
import { faultFoldKey, idleSlotsStretchKey, idleSlotsStretchOwnerKey, type DetectedFault } from "../src/services/stuck-ledger-detectors.js";
import { NO_PLAN_REASON } from "../src/services/wake-reasons.js";

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let companyId: string;
let projectId: string;
let ivyId: string;

const T0 = new Date("2026-11-19T12:00:00Z");
const at = (mins: number) => new Date(T0.getTime() + mins * 60_000);

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const [c] = await db.insert(companies).values({ name: "Co" }).returning();
  companyId = c!.id;
  const [p] = await db.insert(projects).values({ companyId, name: "App" }).returning();
  projectId = p!.id;
  await db.insert(agents).values({ companyId, name: "Boss", role: "ceo", agentKind: "claude" });
  const [ivy] = await db.insert(agents).values({ companyId, name: "Ivy", role: "worker", agentKind: "claude" }).returning();
  ivyId = ivy!.id;
});
afterEach(async () => {
  setStartHoldCounts(null);
  await close();
});

const addTicket = (title: string, extra: Partial<typeof tickets.$inferInsert> = {}) =>
  db.insert(tickets).values({ companyId, projectId, title, systemState: "ready", assigneeAgentId: ivyId, ...extra }).returning();

function sweep(now: Date, raised: Array<Record<string, unknown>>, holdReason?: () => Promise<string | null>) {
  return idleSlotsSweep(db, { fault: async (i) => void raised.push(i), holdReason, now: () => now });
}

describe("nothing is running alert", () => {
  it("waits 15 minutes, raises one CEO card listing why each ticket waits, then the owner notice 30 minutes later", async () => {
    await addTicket("Plan me", { planFirst: true });
    const [dep] = await addTicket("Parked", { systemState: "in_progress" });
    await db.insert(wakes).values({ companyId, agentId: ivyId, ticketId: dep!.id, reason: "refresh", status: "deferred", statusReason: "quiet hours", notBefore: at(240) });
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(at(0), raised).run()).raised).toBe(0); // clock starts
    expect((await sweep(at(14), raised).run()).raised).toBe(0);
    expect((await sweep(at(15), raised).run()).raised).toBe(1);
    // BOS-3345: the card is raised through the ledger, keyed by the stretch (its clock's start), to the CEO (no toOwner).
    expect(raised[0]).toMatchObject({ kind: "idle-slots", key: idleSlotsStretchKey(companyId, at(0).toISOString()), why: "nothing running while work waits is the CEO's to settle first", clearWhen: { kind: "idleSlotsGone", companyId } });
    expect(raised[0]!.toOwner).toBeUndefined();
    const q = String(raised[0]!.evidence);
    expect(q).toContain("Plan me");
    expect(q).toContain("its plan is not approved");
    expect(q).toContain("Parked");
    expect(q).toContain("deferred until 16:00 UTC (quiet hours)");
    expect(clearWhenOf({ clearWhen: [raised[0]!.clearWhen] })).toHaveLength(1);
    // The raise stands in for the ledger's card: an open fault card with the key stops repeats. Its time is when the CEO was told:
    // the owner's notice goes 30 minutes after it (BOS-3397).
    await db.insert(decisions).values({ companyId, kind: "question", question: "q", options: ["Got it"], recommendedOption: "Got it", status: "open", dedupeKey: faultFoldKey(companyId, idleSlotsStretchKey(companyId, at(0).toISOString())), createdAt: at(15) });
    expect((await sweep(at(44), raised).run()).raised).toBe(0);
    expect((await sweep(at(45), raised).run()).raised).toBe(1);
    expect(raised[1]).toMatchObject({ kind: "idle-slots", key: idleSlotsStretchOwnerKey(companyId, at(0).toISOString()), toOwner: true, why: "still nothing running after the CEO was told, so the owner should know" });
    await db.insert(decisions).values({ companyId, kind: "question", question: "q", options: ["Got it"], recommendedOption: "Got it", status: "open", dedupeKey: faultFoldKey(companyId, idleSlotsStretchOwnerKey(companyId, at(0).toISOString())) });
    expect((await sweep(at(60), raised).run()).raised).toBe(0);
    expect(raised).toHaveLength(2);
  });

  it("says nothing without open work, or while a work run is live, and restarts the quarter hour when the condition breaks", async () => {
    const raised: Array<Record<string, unknown>> = [];
    expect((await sweep(at(0), raised).run()).raised).toBe(0);
    expect((await sweep(at(30), raised).run()).raised).toBe(0); // no ticket: nothing waits
    const [t] = await addTicket("Next");
    await sweep(at(31), raised).run(); // clock starts
    const [run] = await db.insert(runs).values({ companyId, agentId: ivyId, ticketId: t!.id }).returning();
    await sweep(at(40), raised).run(); // a live work run: clock cleared
    expect(await db.select().from(settings)).toHaveLength(0);
    await db.update(runs).set({ endedAt: at(41), outcome: "error: SSE read timed out" }).where(eq(runs.id, run!.id));
    await sweep(at(42), raised).run();
    expect((await sweep(at(56), raised).run()).raised).toBe(0);
    expect((await sweep(at(57), raised).run()).raised).toBe(1);
    expect(String(raised[0]!.evidence)).toContain("last run errored at 12:41 UTC");
  });

  it("the 23 Nov shape: 0 runs, 2 Ready, 1 In-progress whose last run errored, every agent holding a future wake", async () => {
    const [jo] = await db.insert(agents).values({ companyId, name: "Jo", role: "worker", agentKind: "claude" }).returning();
    await addTicket("Ready one");
    await addTicket("Ready two", { assigneeAgentId: jo!.id });
    const [crashed] = await addTicket("Crashed", { systemState: "in_progress" });
    await db.insert(runs).values({ companyId, agentId: ivyId, ticketId: crashed!.id, startedAt: at(-60), endedAt: at(-50), outcome: "error: SSE read timed out" });
    for (const agentId of [ivyId, jo!.id]) await db.insert(wakes).values({ companyId, agentId, reason: "refresh", status: "deferred", notBefore: at(300) });
    const raised: Array<Record<string, unknown>> = [];
    await sweep(at(0), raised).run();
    expect((await sweep(at(15), raised).run()).raised).toBe(1);
    const q = String(raised[0]!.evidence);
    for (const title of ["Ready one", "Ready two", "Crashed"]) expect(q).toContain(title);
    expect(q.match(/deferred until 17:00 UTC/g)).toHaveLength(3);
  });

  it("raises nothing while every waiting ticket's only wake waits for an AI account to be connected (BOS-5187)", async () => {
    await addTicket("First task before a plan is connected");
    await db.insert(wakes).values({ companyId, agentId: ivyId, reason: "assigned", status: "queued", statusReason: NO_PLAN_REASON });
    const raised: Array<Record<string, unknown>> = [];
    for (const m of [0, 15, 45, 90]) expect((await sweep(at(m), raised).run()).raised).toBe(0);
    expect(raised).toHaveLength(0);
    expect(await db.select().from(settings)).toHaveLength(0);
  });

  // BOS-3714 (criterion 3): 83 cards out of 83 on 2-5 Dec came from known causes, nearly every update's drain among them.
  it("raises nothing while an update hold stops runs, and starts the quarter hour afresh when the hold lifts", async () => {
    await addTicket("Next");
    const raised: Array<Record<string, unknown>> = [];
    const held = async () => "an update hold since 11:00 UTC";
    for (const m of [0, 15, 45, 90]) expect((await sweep(at(m), raised, held).run()).raised).toBe(0);
    expect(await db.select().from(settings)).toHaveLength(0);
    await sweep(at(91), raised).run(); // hold lifted: clock starts
    expect((await sweep(at(105), raised).run()).raised).toBe(0);
    expect((await sweep(at(106), raised).run()).raised).toBe(1);
  });

  // BOS-4284 (seen 13 Dec, BOS-4283): Boss Man's own new-starts hold (BOS-1489) keeps a Ready ticket in Ready on purpose while the
  // merge queue is over its limit, so it is not waiting for work: the "no work run" finding must not raise a card the CEO can't fix.
  it("raises nothing while the only Ready ticket is held by the new-starts hold, and raises again once the line is shorter", async () => {
    // BOS-4466: the merges-waiting brake is no longer read; the quick-check brake is the same kind of start hold.
    await db.update(companies).set({ holdStartsQuickChecksQueued: 27 }).where(eq(companies.id, companyId));
    let quickChecks = 29;
    setStartHoldCounts(async () => ({ merges: 0, quickChecks }));
    await addTicket("Held by the line");
    const raised: Array<Record<string, unknown>> = [];
    for (const m of [0, 15, 45, 90]) expect((await sweep(at(m), raised).run()).raised).toBe(0);
    expect(raised).toHaveLength(0);
    expect(await db.select().from(settings)).toHaveLength(0);
    // The line is shorter: the ticket is no longer held, so a genuinely idle company still gets its card (control).
    quickChecks = 20;
    await sweep(at(91), raised).run(); // clock starts
    expect((await sweep(at(106), raised).run()).raised).toBe(1);
    expect(String(raised[0]!.evidence)).toContain("Held by the line");
  });

  it("raises nothing when every waiting ticket's agent waits for a used-up account; another agent's ticket still counts", async () => {
    await addTicket("Ivy's");
    await db.insert(wakes).values({ companyId, agentId: ivyId, reason: "refresh", status: "deferred", statusReason: "subscription used up: waiting for Claude Max to reset at Sat 6 Dec 14:00 UTC", notBefore: at(300) });
    const raised: Array<Record<string, unknown>> = [];
    for (const m of [0, 15, 60]) expect((await sweep(at(m), raised).run()).raised).toBe(0);
    const [jo] = await db.insert(agents).values({ companyId, name: "Jo", role: "worker", agentKind: "claude" }).returning();
    await addTicket("Jo's", { assigneeAgentId: jo!.id });
    await sweep(at(61), raised).run();
    expect((await sweep(at(76), raised).run()).raised).toBe(1);
    expect(String(raised[0]!.evidence)).toContain("Jo's");
  });

  it("does not count an owner chat run as work", async () => {
    await addTicket("Next");
    await db.insert(runs).values({ companyId, agentId: ivyId, purpose: "chat" });
    expect(await idleSlotsGoneReason(db, companyId, at(0))).toBeNull();
  });

  it("names a blocked ticket and a booked check", async () => {
    const [a] = await addTicket("Blocker", { systemState: "in_progress" });
    await addTicket("Checked", { systemState: "in_progress", monitorAt: at(90) });
    const [b] = await addTicket("Waiting");
    await db.insert(ticketDependencies).values({ blockedTicketId: b!.id, blockerTicketId: a!.id, until: "merged" });
    const raised: Array<Record<string, unknown>> = [];
    await sweep(at(0), raised).run();
    await sweep(at(15), raised).run();
    const q = String(raised[0]!.evidence);
    expect(q).toContain("blocked on an unfinished ticket");
    expect(q).toContain("check booked for 13:30 UTC");
  });

  it("busyAgentIds ignores a deferred wake that is not due, and counts a due one and a queued one", async () => {
    await db.insert(wakes).values({ companyId, agentId: ivyId, reason: "refresh", status: "deferred", notBefore: at(120) });
    expect([...(await busyAgentIds(db, at(0)))]).not.toContain(ivyId);
    expect([...(await busyAgentIds(db, at(121)))]).toContain(ivyId);
    await db.insert(wakes).values({ companyId, agentId: ivyId, reason: "x", status: "queued" });
    expect([...(await busyAgentIds(db, at(0)))]).toContain(ivyId);
  });
});

describe("nothing is running alert through the real ladder and closer", () => {
  it("raises a CEO-tier card that stays out of the owner's queue, and closes it once a work run starts", async () => {
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
    try {
      const [t] = await addTicket("Next");
      // BOS-3345: through the ledger's raiseDetected, as app.ts wires it.
      const fault = (f: DetectedFault) => built.ledger.raiseDetected(f);
      await idleSlotsSweep(db, { fault, now: () => at(0) }).run();
      expect((await idleSlotsSweep(db, { fault, now: () => at(15) }).run()).raised).toBe(1);
      const cards = await db.select().from(decisions).where(eq(decisions.dedupeKey, faultFoldKey(companyId, idleSlotsStretchKey(companyId, at(0).toISOString()))));
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ tier: "ceo", status: "open" });
      // A fault card stops with the CEO (kind "fault"); the owner's notice is the separate fault_owner card below.
      expect((cards[0]!.context as { ladder: { kind: string; topRung: string } }).ladder).toMatchObject({ kind: "fault", topRung: "ceo" });
      expect((await idleSlotsSweep(db, { fault, now: () => at(16) }).run()).raised).toBe(0);
      expect(await db.select().from(decisions).where(eq(decisions.dedupeKey, faultFoldKey(companyId, idleSlotsStretchKey(companyId, at(0).toISOString()))))).toHaveLength(1);
      expect(await db.select().from(decisions).where(and(eq(decisions.tier, "owner"), eq(decisions.status, "open")))).toHaveLength(0);
      const closer = alertClearing(db, { isConnected: () => false, hasRoom: async () => true, now: () => at(16) });
      expect(await closer.check()).toBe(0);
      await db.insert(runs).values({ companyId, agentId: ivyId, ticketId: t!.id });
      expect(await closer.check()).toBe(1);
      expect((await db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).not.toBe("open");
    } finally {
      await built.app.close();
    }
  });
});
