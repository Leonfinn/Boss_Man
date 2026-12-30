// DR-085 (BOS-3245): the stuck-work ledger core. A deadline from a stored event time, one fault card per key on the alert
// ladder, the delivering wake's receipt, the act-by climb, and the owner only for an urgent ticket. Injected clock throughout.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { issueRunToken } from "../src/mcp.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, detectorTallies, expectations, features, runs, settings, stuckCounts, ticketDependencies, ticketMessages, tickets, wakes, watchdogActions } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { READBACK_MAX_MS, recordFaultPlan, startForFeatures, startReadback } from "../src/services/stuck-ledger.js";
import { MAX_GROUPED_QUESTION_CHARS } from "../src/services/fault-match.js";
import { openLineFaults } from "../src/services/line-faults.js";
import { HOLD_REASON, WRAPUP_HOLD_REASON } from "../src/services/maintenance.js";
import { submitReply } from "../src/services/host-fact-gate.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
  // A real MCP agent connection, so a test can drive set_ticket_state (the readback wiring lives there, not in the ledger).
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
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
  const merge = async (opts: { event?: boolean; wakeStays?: boolean } = {}) => {
    await db.update(tickets).set({ mergedAt: clock, mergeCommit: "abc1234" }).where(eq(tickets.id, blocker!.id));
    if (opts.event !== false) await built.scheduler.onTicketMerged(blocker!.id);
    // BOS-4495: a queued wake for the assignee is work in hand, so these tests (a release nobody acts on) lose the wake the
    // release sent, as a dropped wake does; the BOS-4495 tests ask `wakeStays` to keep it queued.
    if (!opts.wakeStays) await db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(and(eq(wakes.ticketId, waiting!.id), eq(wakes.reason, "unblocked")));
    // The wake row's created_at is the database's own clock; the tests run on an injected one, so set it to that.
    else await db.update(wakes).set({ createdAt: clock }).where(and(eq(wakes.ticketId, waiting!.id), eq(wakes.reason, "unblocked")));
  };
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const faultWakes = () => db.select().from(wakes).where(eq(wakes.reason, "fault"));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder; items?: unknown[] }).ladder;
  const restart = async () => {
    await built.app.close();
    built = await build(db);
    await built.app.listen({ host: "127.0.0.1", port: 0 });
  };
  const mcp = async () => {
    const token = await issueRunToken(db, { companyId, agentId: dev.id, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const call = async (c: Client, name: string, args: Record<string, unknown>) => ((await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]?.text ?? "";
  return { db, close: async () => (await Promise.all(clients.map((c) => c.close().catch(() => undefined))), await built.app.close(), await close()), get built() { return built; }, restart, companyId, dev, ceo: ceo!, blocker: blocker!, waiting: waiting!, project: project.id, advance, merge, faultCards, faultWakes, ladderOf, mcp, call };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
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
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.kind, "blocker-done-not-moved"));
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

describe("BOS-4495: a queued wake is work in hand; one fault per release", () => {
  const blockerCards = async () => (await ctx.faultCards()).filter((c) => (c.context as { fault?: { kind?: string } }).fault?.kind === "blocker-done-not-moved");
  const unblockedWake = async () => (await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, ctx.waiting.id), eq(wakes.reason, "unblocked"))))[0]!;

  it("a wake queued for the assignee since the release means no fault at 30 minutes; with no hold behind it, one at the 45-minute ceiling naming the wake", async () => {
    await ctx.merge({ wakeStays: true });
    expect((await unblockedWake()).status).toBe("queued");
    // The 21 Dec burst: the wake waits behind the check line and the run slots, with no hold reason written on it.
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    const cards = await blockerCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("has been waiting for a run slot");
  });

  it("the same wake dropped (or the assignee's run started) raises at 30 minutes, or none at all; a dropped wake is named", async () => {
    await ctx.merge({ wakeStays: true });
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.id, (await unblockedWake()).id));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const cards = await blockerCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("Its wake was dropped (chain too deep)");
  });

  it("a wake held because the agent's run slots are busy inside their time limit waits that run out; once it ends the fault raises", async () => {
    await ctx.merge({ wakeStays: true });
    const [live] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.blocker.id, startedAt: clock }).returning();
    await ctx.db.update(wakes).set({ status: "queued", statusReason: "at a concurrency limit: this agent is busy" }).where(eq(wakes.id, (await unblockedWake()).id));
    // Past the 45-minute ceiling, still held by a live run: not a stall.
    for (let i = 0; i < 6; i++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
    // The agent's run ends and, past the short grace, the wake is still queued: now it is a stall. (The run on the blocker's
    // ticket is not a run on the waiting one, so the rule's own run test stays unmet.)
    await ctx.db.update(runs).set({ endedAt: clock, outcome: "done" }).where(eq(runs.id, live!.id));
    for (let i = 0; i < 4; i++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(1);
  });

  it("tickets one merge released join one fault that lists them all; a ticket released by another blocker gets its own", async () => {
    const mkWaiting = async (title: string, blockerId: string) => {
      const [w] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title, systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w!.id, blockerTicketId: blockerId, until: "merged" });
      return w!;
    };
    const others = [await mkWaiting("Export the sounds", ctx.blocker.id), await mkWaiting("Export the fonts", ctx.blocker.id), await mkWaiting("Export the icons", ctx.blocker.id), await mkWaiting("Export the maps", ctx.blocker.id)];
    const [other] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Add the import button", systemState: "review", assigneeAgentId: ctx.ceo.id }).returning();
    const elsewhere = await mkWaiting("Import the designs", other!.id);
    await ctx.merge();
    await ctx.db.update(tickets).set({ mergedAt: clock, mergeCommit: "def5678" }).where(eq(tickets.id, other!.id));
    await ctx.built.scheduler.onTicketMerged(other!.id);
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const cards = await blockerCards();
    // One card for the blocker's five tickets, one for the other blocker's ticket.
    expect(cards).toHaveLength(2);
    const shared = cards.find((c) => (c.context as { items?: unknown[] }).items?.length === 5)!;
    const items = (shared.context as { items: Array<{ question: string }> }).items.map((i) => i.question).join("\n");
    for (const title of ["Export the designs", ...others.map((o) => o.title)]) expect(items).toContain(title);
    expect(items).not.toContain(elsewhere.title);
    // Only the first find wakes a fixer; the joined ones add evidence.
    expect((await ctx.faultWakes()).filter((w) => w.ticketId !== elsewhere.id)).toHaveLength(1);
    // Every expectation row of the shared card points at it.
    const rows = await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "blocker-done-not-moved"), eq(expectations.faultId, shared.id)));
    expect(rows).toHaveLength(5);
  });

  it("a Ready ticket held by its agent's own start gate counts as in hand while held, and fires once the hold clears with no run", async () => {
    await ctx.merge();
    const [busy] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Other work", systemState: "in_progress", assigneeAgentId: ctx.dev.id }).returning();
    await ctx.db.update(tickets).set({ wipHeldAt: clock }).where(eq(tickets.id, ctx.waiting.id));
    await ctx.db.insert(settings).values({ key: "wip_limits", value: { agent: 1, company: null } });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    // Still held past the 30-minute deadline: Boss Man will start it when the agent has room.
    for (let i = 0; i < 4; i++) {
      ctx.advance(5);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
    // The agent's other work finishes, the hold clears, and no run follows: now it raises.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, busy!.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("a Ready ticket held by the company-wide WIP limit counts as in hand too", async () => {
    await ctx.merge();
    const [busy] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Other work", systemState: "in_progress", assigneeAgentId: ctx.ceo.id }).returning();
    await ctx.db.update(tickets).set({ wipHeldAt: clock }).where(eq(tickets.id, ctx.waiting.id));
    await ctx.db.insert(settings).values({ key: "wip_limits", value: { agent: null, company: 1 } });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    for (let i = 0; i < 4; i++) {
      ctx.advance(5);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, busy!.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("a Ready ticket held by the work-in-hand limit counts as in hand too", async () => {
    await ctx.merge();
    const [busy] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Other work", systemState: "in_progress", assigneeAgentId: ctx.dev.id }).returning();
    await ctx.db.update(tickets).set({ wipHeldAt: clock }).where(eq(tickets.id, ctx.waiting.id));
    await ctx.db.insert(settings).values({ key: "work_in_hand_limits", value: { agent: 1, company: 40, kept: 3 } });
    for (let i = 0; i < 5; i++) {
      ctx.advance(i === 0 ? 30 : 5);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, busy!.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("many queued wakes with no live runs do not look like busy slots: the fault still raises past the ceiling", async () => {
    await ctx.merge({ wakeStays: true });
    const [dev] = await ctx.db.select().from(agents).where(eq(agents.id, ctx.dev.id));
    // Four more agents each with a queued wake fill the company's freeSlots count (which subtracts queued wakes), while no run is live.
    for (let i = 0; i < 4; i++) {
      const [a] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: `Other ${i}`, role: dev!.role, agentKind: dev!.agentKind }).returning();
      await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: a!.id, reason: "unblocked", status: "queued", createdAt: clock });
    }
    expect(await ctx.built.scheduler.freeSlots(ctx.companyId)).toBe(0);
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(16);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("a grouped fault stays open until every ticket on it is met, not just the first", async () => {
    const mkWaiting = async (title: string) => {
      const [w] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title, systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w!.id, blockerTicketId: ctx.blocker.id, until: "merged" });
      return w!;
    };
    const more = [await mkWaiting("Export the sounds"), await mkWaiting("Export the fonts")];
    await ctx.merge();
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [card] = await blockerCards();
    expect(card).toBeDefined();
    const rows = await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "blocker-done-not-moved"), eq(expectations.faultId, card!.id)));
    expect(rows).toHaveLength(3);
    // Only the first ticket starts a run: the shared card must stay open for the other two.
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.waiting.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(1);
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, card!.id)))[0]!.status).toBe("open");
    // The rest are still stuck: when they too get a run, the card closes.
    for (const t of more) await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(1);
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, card!.id)))[0]!.status).toBe("withdrawn");
  });

  // BOS-3677: the fixer's run on one ticket ends; the card's other ticket has a wake queued for a run slot, so it is in hand.
  it("a shared card does not climb when the fixer's run ends while its other ticket's wake is queued; it does once that wake is lost", async () => {
    const [other] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Export the sounds", systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: other!.id, blockerTicketId: ctx.blocker.id, until: "merged" });
    await ctx.merge();
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const [card] = await blockerCards();
    const { ticketId, delivery } = await ctx.ladderOf(card!.id);
    const rest = ticketId === other!.id ? ctx.waiting.id : other!.id;
    ctx.advance(2);
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId, startedAt: clock, endedAt: clock, outcome: "done" }).returning();
    await ctx.db.update(wakes).set({ status: "launched", runId: run!.id }).where(eq(wakes.id, delivery!.wakeId));
    const [queued] = await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: rest, reason: "assigned", status: "queued", createdAt: clock }).returning();
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("fixer");
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.id, queued!.id));
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("ceo");
  });

  it("an urgent and a non-urgent ticket released by one blocker get their own cards of the right kind, not a dropped fault", async () => {
    const [urgent] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title: "Urgent export", systemState: "blocked", assigneeAgentId: ctx.dev.id, urgent: true }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: urgent!.id, blockerTicketId: ctx.blocker.id, until: "merged" });
    await ctx.merge();
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const cards = await blockerCards();
    expect(cards).toHaveLength(2);
    const kinds = cards.map((c) => (c.context as { decisionsKind?: string }).decisionsKind).sort();
    expect(kinds).toEqual(["alert:fault", "alert:fault_owner"]);
    const rows = await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "blocker-done-not-moved"), sql`${expectations.faultId} is not null`));
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.faultId).not.toBeNull();
  });

  it("with no wake on record for the assignee since the release, it raises at 30 minutes and says so", async () => {
    await ctx.merge({ wakeStays: true });
    await ctx.db.delete(wakes).where(eq(wakes.ticketId, ctx.waiting.id));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    const cards = await blockerCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("No wake for its assignee is on record since");
  });

  it("one unrelated live run does not fill the slots: with free slots the fault still raises past the ceiling", async () => {
    await ctx.merge({ wakeStays: true });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, ticketId: ctx.blocker.id, startedAt: clock });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(16);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("three live runs fill a company's slots (one is reserved for cards), so the fault waits until one ends", async () => {
    await ctx.merge({ wakeStays: true });
    const [dev] = await ctx.db.select().from(agents).where(eq(agents.id, ctx.dev.id));
    const live: string[] = [];
    for (let i = 0; i < 3; i++) {
      const [a] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: `Busy ${i}`, role: dev!.role, agentKind: dev!.agentKind }).returning();
      const [r] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: a!.id, startedAt: clock }).returning();
      live.push(r!.id);
    }
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(45);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    await ctx.db.update(runs).set({ endedAt: clock }).where(eq(runs.id, live[0]!));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it.each([1, 3, 5])("with maxCompany %i, one run short of full raises the fault past the ceiling and a full house holds it", async (maxCompany) => {
    const reserved = maxCompany > 2 ? 1 : 0;
    const full = maxCompany - reserved;
    await ctx.merge({ wakeStays: true });
    await ctx.db.insert(settings).values({ key: "run_limits", value: { company: maxCompany } });
    const [dev] = await ctx.db.select().from(agents).where(eq(agents.id, ctx.dev.id));
    const live: string[] = [];
    for (let i = 0; i < full; i++) {
      const [a] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: `Busy ${maxCompany}-${i}`, role: dev!.role, agentKind: dev!.agentKind }).returning();
      const [r] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: a!.id, startedAt: clock }).returning();
      live.push(r!.id);
    }
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    // Past the 45-minute ceiling a full house holds the fault.
    ctx.advance(16);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    // One slot frees: the fault raises on the next pass.
    await ctx.db.update(runs).set({ endedAt: clock }).where(eq(runs.id, live[0]!));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("a wake whose notBefore has passed gets the ceiling from notBefore, not from its creation", async () => {
    await ctx.merge({ wakeStays: true });
    const wake = await unblockedWake();
    // Deferred overnight: created at 14:00, deferred until 08:00 the next day (18 hours on).
    const until = new Date(clock.getTime() + 18 * 3_600_000);
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: "working hours", notBefore: until }).where(eq(wakes.id, wake.id));
    // Just after notBefore: past the old createdAt + 45 ceiling, but within 45 minutes of notBefore.
    ctx.advance(18 * 60 + 1);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(45);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("background slots are shared across companies: one live Infinite-mode run elsewhere leaves a slot free", async () => {
    await ctx.merge({ wakeStays: true });
    const [dev] = await ctx.db.select().from(agents).where(eq(agents.id, ctx.dev.id));
    const infinite = "synthetic/infinite:small:vision";
    await ctx.db.update(agents).set({ model: infinite }).where(eq(agents.id, ctx.dev.id));
    const [other] = await ctx.db.insert(companies).values({ name: "Other Co" }).returning();
    const [worker] = await ctx.db.insert(agents).values({ companyId: other!.id, name: "Slow worker", role: dev!.role, agentKind: dev!.agentKind, model: infinite }).returning();
    await ctx.db.insert(runs).values({ companyId: other!.id, agentId: worker!.id, model: infinite, startedAt: clock });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(16);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("two live background runs across companies fill the background slots; the fault waits until one ends", async () => {
    await ctx.merge({ wakeStays: true });
    const [dev] = await ctx.db.select().from(agents).where(eq(agents.id, ctx.dev.id));
    const infinite = "synthetic/infinite:small:vision";
    await ctx.db.update(agents).set({ model: infinite }).where(eq(agents.id, ctx.dev.id));
    const [other] = await ctx.db.insert(companies).values({ name: "Other Co" }).returning();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [worker] = await ctx.db.insert(agents).values({ companyId: other!.id, name: `Slow worker ${i}`, role: dev!.role, agentKind: dev!.agentKind, model: infinite }).returning();
      const [r] = await ctx.db.insert(runs).values({ companyId: other!.id, agentId: worker!.id, model: infinite, startedAt: clock }).returning();
      ids.push(r!.id);
    }
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    ctx.advance(45);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(0);
    await ctx.db.update(runs).set({ endedAt: clock }).where(eq(runs.id, ids[0]!));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await blockerCards()).toHaveLength(1);
  });

  it("a wake deferred for working hours is not a stall past the ceiling while its notBefore is ahead", async () => {
    await ctx.merge({ wakeStays: true });
    const wake = await unblockedWake();
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: "working hours", notBefore: new Date(clock.getTime() + 3 * 3_600_000) }).where(eq(wakes.id, wake.id));
    for (let i = 0; i < 4; i++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
  });

  it("a wake deferred for quiet hours is not a stall past the ceiling while quiet hours last", async () => {
    await ctx.merge({ wakeStays: true });
    const wake = await unblockedWake();
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: "quiet hours", notBefore: new Date(clock.getTime() + 3 * 3_600_000) }).where(eq(wakes.id, wake.id));
    for (let i = 0; i < 4; i++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await blockerCards()).toHaveLength(0);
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

  const raiseQueuedFault = async (key: string, opts: { title?: string; agentId?: string } = {}) => {
    const agentId = opts.agentId ?? ctx.dev.id;
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: opts.title ?? key, systemState: "ready", assigneeAgentId: agentId }).returning();
    return ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key, ticketId: t!.id, evidence: "Stuck.", fixerAgentId: agentId, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
  };
  const openCeoFaults = async () =>
    (await ctx.faultCards()).filter((c) => c.status === "open" && (c.context as { ladder: Ladder }).ladder.rung === "ceo");
  const ceoAlertHops = () =>
    ctx.db.select().from(watchdogActions).where(and(eq(watchdogActions.companyId, ctx.companyId), eq(watchdogActions.kind, "alert_hop"), eq(watchdogActions.targetAgentId, ctx.ceo.id)));

  it("BOS-4536: a queued wake behind its agent's live run does not climb at 60 minutes; it climbs once that run has ended", async () => {
    const c2 = await raiseQueuedFault("k-behind-run");
    const [live] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock }).returning();
    ctx.advance(60);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("fixer");
    await ctx.db.update(runs).set({ endedAt: clock, outcome: "done" }).where(eq(runs.id, live!.id));
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("ceo");
  });

  it("BOS-4536: a queued wake still climbs once it has waited past 120 minutes, even with the run still live", async () => {
    const c2 = await raiseQueuedFault("k-behind-long-run");
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock });
    ctx.advance(119);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("fixer");
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(c2!.id)).rung).toBe("ceo");
  });

  it("BOS-4536 / BOS-4538: five wakes freed for one busy agent raise nothing inside the window, and raise one grouped alert after 120 minutes", async () => {
    const cards = [];
    for (let i = 0; i < 5; i++) cards.push(await raiseQueuedFault(`k-five-${i}`));
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock });
    ctx.advance(90);
    await ctx.built.ledger.pass();
    for (const c of cards) expect((await ctx.ladderOf(c!.id)).rung).toBe("fixer");
    ctx.advance(31);
    await ctx.built.ledger.pass();
    const ceoCards = await openCeoFaults();
    expect(ceoCards).toHaveLength(1);
    for (let i = 0; i < 5; i++) expect(ceoCards[0]!.question).toContain(`"k-five-${i}"`);
    expect(await ceoAlertHops()).toHaveLength(1);
  });

  it("BOS-4538: 5 undelivered wakes for one agent with no live run raise one alert naming all 5; a sixth joins the same alert", async () => {
    const names = ["Fix billing", "Add search", "Trim logs", "Cache feed", "Sort queue"];
    for (let i = 0; i < names.length; i++) await raiseQueuedFault(`k-grp-${i}`, { title: names[i] });
    ctx.advance(10);
    await ctx.built.ledger.pass();

    const firstPass = await openCeoFaults();
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0]!.question).toContain("5 undelivered wakes for Developer");
    for (const name of names) expect(firstPass[0]!.question).toContain(`"${name}"`);
    expect((firstPass[0]!.context as { items: unknown[] }).items).toHaveLength(5);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    expect(await ceoAlertHops()).toHaveLength(1);
    const ceoWakesBefore = (await ctx.faultWakes()).filter((w) => w.agentId === ctx.ceo.id);
    expect(ceoWakesBefore).toHaveLength(1);

    // A sixth undelivered wake for the same agent joins the open alert rather than raising a new one.
    await raiseQueuedFault("k-grp-5", { title: "Update footer" });
    ctx.advance(10);
    await ctx.built.ledger.pass();

    const secondPass = await openCeoFaults();
    expect(secondPass).toHaveLength(1);
    expect(secondPass[0]!.id).toBe(firstPass[0]!.id);
    expect(secondPass[0]!.question).toContain("6 undelivered wakes for Developer");
    for (const name of [...names, "Update footer"]) expect(secondPass[0]!.question).toContain(`"${name}"`);
    expect((secondPass[0]!.context as { items: unknown[] }).items).toHaveLength(6);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    expect(await ceoAlertHops()).toHaveLength(1);
    expect((await ctx.faultWakes()).filter((w) => w.agentId === ctx.ceo.id)).toHaveLength(1);
  });

  it("BOS-4538: undelivered wakes for two different agents raise two alerts, one per agent", async () => {
    const [other] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Designer", role: "worker", agentKind: "claude" }).returning();
    for (const title of ["API retry", "Webhook timeout", "Queue drain"]) await raiseQueuedFault(`k-a-${title}`, { title, agentId: ctx.dev.id });
    for (const title of ["Header layout", "Mobile drawer"]) await raiseQueuedFault(`k-b-${title}`, { title, agentId: other!.id });

    ctx.advance(10);
    await ctx.built.ledger.pass();

    const ceoCards = await openCeoFaults();
    expect(ceoCards).toHaveLength(2);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(2);
    expect(await ceoAlertHops()).toHaveLength(2);

    const devCard = ceoCards.find((c) => c.question.includes("Developer"));
    const otherCard = ceoCards.find((c) => c.question.includes("Designer"));
    expect(devCard).toBeDefined();
    expect(otherCard).toBeDefined();
    for (const title of ["API retry", "Webhook timeout", "Queue drain"]) {
      expect(devCard!.question).toContain(`"${title}"`);
      expect(otherCard!.question).not.toContain(`"${title}"`);
    }
    for (const title of ["Header layout", "Mobile drawer"]) {
      expect(otherCard!.question).toContain(`"${title}"`);
      expect(devCard!.question).not.toContain(`"${title}"`);
    }
  });

  it("BOS-4538: an unrelated clean run does not close a grouped alert; each member drops off only when its own condition holds", async () => {
    const [w2] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Export the invoices", systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w2!.id, blockerTicketId: ctx.blocker.id, until: "merged" });
    await ctx.merge();
    // Both tickets lose the release's wake; a queued one would count as work in hand (BOS-4495).
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    ctx.advance(30);
    await ctx.built.ledger.pass();
    // One blocker released both, so they start on one card with one wake (BOS-4495).
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);

    // Unrelated clean run (ticketless) before grouping must NOT close either ticket's fault once grouped.
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(5);
    await ctx.built.ledger.pass();

    const grouped = await openCeoFaults();
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.question).toContain('"Export the designs"');
    expect(grouped[0]!.question).toContain('"Export the invoices"');

    // Sweep after another unrelated clean run (on a third ticket): alert must STILL stay open for both stuck tickets.
    const [otherTicket] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Unrelated task", systemState: "in_progress", assigneeAgentId: ctx.dev.id }).returning();
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: otherTicket!.id, startedAt: clock, endedAt: clock, outcome: "done" });
    await ctx.built.alerts.sweep();
    const stillOpen = await openCeoFaults();
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0]!.id).toBe(grouped[0]!.id);
    expect(stillOpen[0]!.question).toContain('"Export the designs"');
    expect(stillOpen[0]!.question).toContain('"Export the invoices"');

    // First ticket gets a run: it drops off the grouped alert, while the second ticket stays open.
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ctx.waiting.id, startedAt: clock });
    await ctx.built.alerts.sweep();
    const afterFirstCleared = await openCeoFaults();
    expect(afterFirstCleared).toHaveLength(1);
    expect(afterFirstCleared[0]!.id).toBe(grouped[0]!.id);
    expect(afterFirstCleared[0]!.question).not.toContain('"Export the designs"');
    expect(afterFirstCleared[0]!.question).toContain('"Export the invoices"');
    expect(await ctx.built.ledger.openFault(ctx.companyId, `blocker-done-not-moved:${ctx.waiting.id}`)).toBeNull();
    expect(await ctx.built.ledger.openFault(ctx.companyId, `blocker-done-not-moved:${w2!.id}`)).toEqual({ id: grouped[0]!.id });

    // Second ticket gets a run: no members left, so the grouped alert withdraws by itself.
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: w2!.id, startedAt: clock });
    await ctx.built.alerts.sweep();
    expect(await openCeoFaults()).toHaveLength(0);
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, grouped[0]!.id)))[0]!.status).toBe("withdrawn");
  });

  describe("BOS-4538 with BOS-4495: the tickets one blocker released, on one card, in an agent's group", () => {
    const mkBlocker = async (title: string) =>
      (await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title, systemState: "review", assigneeAgentId: ctx.ceo.id }).returning())[0]!;
    const mkWaiting = async (title: string, blockerId: string) => {
      const [w] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project, title, systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w!.id, blockerTicketId: blockerId, until: "merged" });
      return w!;
    };
    /** The release's own wakes are lost, so the tickets are stuck (as `merge` does for the first ticket). */
    const dropReleaseWakes = () => ctx.db.update(wakes).set({ status: "dropped", statusReason: "chain too deep" }).where(eq(wakes.reason, "unblocked"));
    const startRun = async (ticketId: string) => {
      ctx.advance(1);
      await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId, startedAt: clock });
      await ctx.built.alerts.sweep();
    };
    const openCards = async () => (await ctx.faultCards()).filter((c) => c.status === "open");
    const rowOf = async (ticketId: string) => (await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "blocker-done-not-moved"), eq(expectations.subject, ticketId))))[0]!;

    it("a joined card grouped with another blocker's names every ticket, and each drops off by itself", async () => {
      const sounds = await mkWaiting("Export the sounds", ctx.blocker.id);
      const fonts = await mkWaiting("Export the fonts", ctx.blocker.id);
      const other = await mkBlocker("Add the import button");
      const imports = await mkWaiting("Import the designs", other.id);
      await ctx.merge();
      await ctx.db.update(tickets).set({ mergedAt: clock, mergeCommit: "def5678" }).where(eq(tickets.id, other.id));
      await ctx.built.scheduler.onTicketMerged(other.id);
      await dropReleaseWakes();
      ctx.advance(30);
      await ctx.built.ledger.pass();
      expect(await openCards()).toHaveLength(2);
      ctx.advance(10);
      await ctx.built.ledger.pass();

      const [group] = await openCards();
      expect(await openCards()).toHaveLength(1);
      expect(group!.question).toContain("undelivered wakes for Developer covering 4 tickets");
      for (const title of [ctx.waiting.title, sounds.title, fonts.title, imports.title]) expect(group!.question).toContain(`"${title}"`);
      const items = (group!.context as { items: Array<{ question: string }> }).items.map((i) => i.question).join("\n");
      for (const title of [ctx.waiting.title, sounds.title, fonts.title, imports.title]) expect(items).toContain(`"${title}"`);

      // One ticket of the shared release starts: it alone drops off and closes its episode; its siblings stay named and unmet.
      await startRun(sounds.id);
      let [now] = await openCards();
      expect(now!.id).toBe(group!.id);
      expect(now!.question).not.toContain(`"${sounds.title}"`);
      for (const title of [ctx.waiting.title, fonts.title, imports.title]) expect(now!.question).toContain(`"${title}"`);
      expect((await rowOf(sounds.id)).metAt).not.toBeNull();
      for (const id of [ctx.waiting.id, fonts.id, imports.id]) expect((await rowOf(id)).metAt).toBeNull();

      // The other blocker's ticket clears while the first release is still stuck.
      await startRun(imports.id);
      [now] = await openCards();
      expect(now!.question).not.toContain(`"${imports.title}"`);
      for (const title of [ctx.waiting.title, fonts.title]) expect(now!.question).toContain(`"${title}"`);

      await startRun(ctx.waiting.id);
      expect(await openCards()).toHaveLength(1);
      await startRun(fonts.id);
      expect(await openCards()).toHaveLength(0);
    });

    it("one undelivered wake for a whole release names every ticket, not only the last that joined", async () => {
      const sounds = await mkWaiting("Export the sounds", ctx.blocker.id);
      const fonts = await mkWaiting("Export the fonts", ctx.blocker.id);
      await ctx.merge();
      await dropReleaseWakes();
      ctx.advance(30);
      await ctx.built.ledger.pass();
      ctx.advance(10);
      await ctx.built.ledger.pass();
      const cards = await openCeoFaults();
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("1 undelivered wake for Developer covering 3 tickets");
      for (const title of [ctx.waiting.title, sounds.title, fonts.title]) expect(cards[0]!.question).toContain(`"${title}"`);
      expect(await ceoAlertHops()).toHaveLength(1);
    });

    it("a ticket of the same release that falls due after the group formed is named and tracked on it as its own member", async () => {
      const late = await mkWaiting("Export the maps", ctx.blocker.id);
      const sounds = await mkWaiting("Export the sounds", ctx.blocker.id);
      await ctx.merge();
      await dropReleaseWakes();
      await ctx.db.update(expectations).set({ dueAt: new Date(clock.getTime() + 60 * 60_000) }).where(eq(expectations.subject, late.id));
      ctx.advance(30);
      await ctx.built.ledger.pass();
      ctx.advance(10);
      await ctx.built.ledger.pass();
      const [group] = await openCeoFaults();
      expect(group!.question).not.toContain(`"${late.title}"`);

      // It raises on its own key first, so its own wake gets its chance; undelivered too, it joins the open group.
      ctx.advance(20);
      await ctx.built.ledger.pass();
      ctx.advance(10);
      await ctx.built.ledger.pass();
      const [now] = await openCards();
      expect(await openCards()).toHaveLength(1);
      expect(now!.id).toBe(group!.id);
      for (const title of [ctx.waiting.title, sounds.title, late.title]) expect(now!.question).toContain(`"${title}"`);
      expect(await ceoAlertHops()).toHaveLength(1);

      await startRun(ctx.waiting.id);
      await startRun(sounds.id);
      const [left] = await openCards();
      expect(left!.question).toContain(`"${late.title}"`);
      await startRun(late.id);
      expect(await openCards()).toHaveLength(0);
    });

    it("a ticket that joined a card after it climbed alone is named once another wake joins that card", async () => {
      const late = await mkWaiting("Export the maps", ctx.blocker.id);
      await ctx.merge();
      await dropReleaseWakes();
      await ctx.db.update(expectations).set({ dueAt: new Date(clock.getTime() + 60 * 60_000) }).where(eq(expectations.subject, late.id));
      ctx.advance(30);
      await ctx.built.ledger.pass();
      ctx.advance(10);
      await ctx.built.ledger.pass();
      const [alone] = await openCeoFaults();
      expect((alone!.context as { undeliveredWakes: { grouped: boolean } }).undeliveredWakes.grouped).toBe(false);
      ctx.advance(20);
      await ctx.built.ledger.pass();
      expect((await rowOf(late.id)).faultId).toBe(alone!.id);

      await raiseQueuedFault("k-after-join", { title: "Tidy footer" });
      ctx.advance(10);
      await ctx.built.ledger.pass();
      const cards = await openCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]!.id).toBe(alone!.id);
      for (const title of [ctx.waiting.title, late.title, "Tidy footer"]) expect(cards[0]!.question).toContain(`"${title}"`);
    });
  });

  it("BOS-4538: re-raising grouped fault keys folds into the open grouped alert (1 card, not 3), and readers still find grouped members", async () => {
    await raiseQueuedFault("k-dup-1", { title: "Alpha job" });
    await raiseQueuedFault("k-dup-2", { title: "Beta job" });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const grouped = await openCeoFaults();
    expect(grouped).toHaveLength(1);
    const wakesBefore = (await ctx.db.select().from(wakes)).length;

    // By-key lookups find both grouped members.
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-dup-1")).toEqual({ id: grouped[0]!.id });
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-dup-2")).toEqual({ id: grouped[0]!.id });

    // Re-raising both keys folds into the existing grouped card: still 1 open card and 0 new wakes.
    const r1 = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-dup-1", ticketId: null, evidence: "Alpha still stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    const r2 = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-dup-2", ticketId: null, evidence: "Beta still stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    expect(r1!.id).toBe(grouped[0]!.id);
    expect(r2!.id).toBe(grouped[0]!.id);
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    expect((await ctx.db.select().from(wakes)).length).toBe(wakesBefore);

    // Grouping a merge-queue banner kind with another fault keeps it visible to openLineFaults.
    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "shared-check-failure", key: "ci:build > test", ticketId: null, evidence: "CI failed on 2 tickets.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "checkFailureQuiet", companyId: ctx.companyId, key: "ci:build > test" } });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);
    const banner = await openLineFaults(ctx.db, ctx.companyId, clock);
    expect(banner).toHaveLength(1);
    expect(banner[0]!.id).toBe(grouped[0]!.id);
    expect(banner[0]!.kind).toBe("shared-check-failure");
  });

  it("BOS-4538: an overdue update-wait lead card grouped with another fault does not repeat on later passes, and drops off when the wait ends", async () => {
    const [infra] = await ctx.db
      .insert(agents)
      .values({ companyId: ctx.companyId, name: "Infra", role: "worker", agentKind: "claude", template: "senior-infra" })
      .returning();
    const since = clock.toISOString();
    await ctx.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since, forUpdate: "none" } });
    ctx.advance(65);
    await ctx.built.ledger.pass();
    // update-wait-overdue raised first (lead card) to the infra engineer.
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);

    // A second fixer fault for the same infra engineer joins the batch when both wakes sit undelivered.
    const [t2] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Infra follow-up", systemState: "ready", assigneeAgentId: infra!.id }).returning();
    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: `blocker-done-not-moved:${t2!.id}`, ticketId: t2!.id, evidence: "Infra ticket stuck.", fixerAgentId: infra!.id, blocksOwner: false, clearWhen: { kind: "ticketDone", ticketId: t2!.id } });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const grouped = await openCeoFaults();
    expect(grouped).toHaveLength(1);

    // Later passes must NOT re-raise update-wait-overdue even though the lead card was re-keyed to the group.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards()).filter((c) => c.status === "open")).toHaveLength(1);

    // Ending the maintenance wait drops only the update-wait member; the ticket fault stays open.
    await ctx.db.delete(settings).where(eq(settings.key, "maintenance"));
    await ctx.built.alerts.sweep();
    const afterWaitEnded = await openCeoFaults();
    expect(afterWaitEnded).toHaveLength(1);
    expect(afterWaitEnded[0]!.question).toContain('"Infra follow-up"');
    expect(afterWaitEnded[0]!.question).not.toContain("agents to wrap up");

    // Finishing the ticket closes the grouped alert.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t2!.id));
    await ctx.built.alerts.sweep();
    expect(await openCeoFaults()).toHaveLength(0);
  });

  it("BOS-4538: a second undelivered wake arriving after a restart joins the first alert, preserving each member's key and closer", async () => {
    const [t1] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "First job", systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    const [t2] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Second job", systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-stag-1", ticketId: t1!.id, evidence: "First stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "ticketDone", ticketId: t1!.id } });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const afterFirst = await openCeoFaults();
    expect(afterFirst).toHaveLength(1);

    // Restart between the two passes: all group state lives in the database.
    await ctx.restart();

    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-stag-2", ticketId: t2!.id, evidence: "Second stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "ticketDone", ticketId: t2!.id } });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const afterSecond = await openCeoFaults();
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]!.id).toBe(afterFirst[0]!.id);
    expect(afterSecond[0]!.question).toContain('"First job"');
    expect(afterSecond[0]!.question).toContain('"Second job"');
    expect(await ceoAlertHops()).toHaveLength(1);
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-stag-1")).toEqual({ id: afterFirst[0]!.id });
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-stag-2")).toEqual({ id: afterFirst[0]!.id });

    // Restart again, finish only the first ticket: it drops off while the second stays open.
    await ctx.restart();
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t1!.id));
    await ctx.built.alerts.sweep();
    const afterOneDone = await openCeoFaults();
    expect(afterOneDone).toHaveLength(1);
    expect(afterOneDone[0]!.question).not.toContain('"First job"');
    expect(afterOneDone[0]!.question).toContain('"Second job"');

    // Finish the second ticket: the grouped alert closes by itself.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t2!.id));
    await ctx.built.alerts.sweep();
    expect(await openCeoFaults()).toHaveLength(0);
  });

  it("BOS-4538: a restart or throw between grouping the lead card and climbNow recovers without self-wrapping and closes once every member clears", async () => {
    const [t1] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Half-state alpha", systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    const [t2] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Half-state beta", systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    const c1 = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-half-1", ticketId: t1!.id, evidence: "Alpha stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "ticketDone", ticketId: t1!.id } });
    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-half-2", ticketId: t2!.id, evidence: "Beta stuck.", fixerAgentId: ctx.dev.id, blocksOwner: false, clearWhen: { kind: "ticketDone", ticketId: t2!.id } });
    ctx.advance(10);

    // Fail right between the lead-card grouped update and climbNow: lead is grouped on the fixer rung and the second card is still open.
    vi.spyOn(ctx.built.alerts, "climbNow").mockRejectedValueOnce(new Error("simulated notify failure"));
    await expect(ctx.built.ledger.pass()).rejects.toThrow("simulated notify failure");

    const halfCards = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(halfCards).toHaveLength(2);
    const halfLead = halfCards.find((c) => c.id === c1!.id)!;
    expect((halfLead.context as { ladder: Ladder }).ladder.rung).toBe("fixer");
    expect((halfLead.context as { undeliveredWakes?: { grouped?: boolean; members?: unknown[] } }).undeliveredWakes?.grouped).toBe(true);

    // Restart and run the next pass: the grouped lead recovers cleanly, climbs once, withdraws the duplicate, and keeps both original keys/closers.
    await ctx.restart();
    await ctx.built.ledger.pass();

    const openAfter = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(openAfter).toHaveLength(1);
    expect(openAfter[0]!.id).toBe(c1!.id);
    expect((openAfter[0]!.context as { ladder: Ladder }).ladder.rung).toBe("ceo");
    expect(openAfter[0]!.question).toContain('"Half-state alpha"');
    expect(openAfter[0]!.question).toContain('"Half-state beta"');
    const members = (openAfter[0]!.context as { undeliveredWakes: { members: Array<{ key: string; clearWhen: Array<{ kind: string }> }> } }).undeliveredWakes.members;
    expect(members.map((m) => m.key)).toEqual(["k-half-1", "k-half-2"]);
    expect(members.every((m) => m.clearWhen.every((cw) => cw.kind !== "undeliveredGroupCleared"))).toBe(true);
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-half-1")).toEqual({ id: c1!.id });
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-half-2")).toEqual({ id: c1!.id });
    expect(await ceoAlertHops()).toHaveLength(1);

    // Clear both members one by one and confirm the grouped alert drops the first and closes on the second.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t1!.id));
    await ctx.built.alerts.sweep();
    const afterOne = await openCeoFaults();
    expect(afterOne).toHaveLength(1);
    expect(afterOne[0]!.question).not.toContain('"Half-state alpha"');
    expect(afterOne[0]!.question).toContain('"Half-state beta"');

    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t2!.id));
    await ctx.built.alerts.sweep();
    expect(await openCeoFaults()).toHaveLength(0);
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, c1!.id)))[0]!.status).toBe("withdrawn");
  });

  it("BOS-4538: a burst of 25 long-titled undelivered wakes stays within the grouped question length cap", async () => {
    for (let i = 0; i < 25; i++) {
      await raiseQueuedFault(`k-burst-${i}`, {
        title: `Very long ticket title number ${i} describing an elaborate workflow change across multiple services and dashboards`,
      });
    }
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const ceoCards = await openCeoFaults();
    expect(ceoCards).toHaveLength(1);
    expect(ceoCards[0]!.question).toContain("25 undelivered wakes for Developer");
    expect(ceoCards[0]!.question.length).toBeLessThanOrEqual(MAX_GROUPED_QUESTION_CHARS);
    expect(await ceoAlertHops()).toHaveLength(1);
  });

  const raiseFor = async (key: string, title: string, opts: { urgent?: boolean; expectationId?: string } = {}) => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title, systemState: "ready", assigneeAgentId: ctx.dev.id }).returning();
    const card = await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key, ticketId: t!.id, evidence: `${title} stuck.`, fixerAgentId: ctx.dev.id, blocksOwner: !!opts.urgent, clearWhen: { kind: "ticketDone", ticketId: t!.id }, ...(opts.expectationId ? { expectationId: opts.expectationId } : {}) });
    return { ticket: t!, card: card! };
  };
  // Each hand-over to the CEO (the CEO's wakes share one queued row while it waits, so rows would not count them).
  const ceoFaultWakeCount = async () => (await ceoAlertHops()).length;

  it("BOS-4538 review (A): a wake for an agent whose group is already with the owner does not join it; it reaches the CEO on a card of its own", async () => {
    const urgent = await raiseFor("k-own-1", "Urgent payroll", { urgent: true });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect((await ctx.ladderOf(urgent.card.id)).rung).toBe("ceo");
    // The CEO doesn't settle it: it climbs to the owner.
    for (let i = 0; i < 12 && (await ctx.ladderOf(urgent.card.id)).rung !== "owner"; i++) {
      ctx.advance(31);
      await ctx.built.alerts.sweep();
    }
    expect((await ctx.ladderOf(urgent.card.id)).rung).toBe("owner");
    const ceoWakesBefore = await ceoFaultWakeCount();

    // A later, ordinary wake for the same agent goes undelivered.
    const later = await raiseFor("k-own-2", "Tidy footer");
    ctx.advance(10);
    await ctx.built.ledger.pass();

    const ownerCard = (await ctx.db.select().from(decisions).where(eq(decisions.id, urgent.card.id)))[0]!;
    expect(ownerCard.status).toBe("open");
    expect(ownerCard.question).not.toContain('"Tidy footer"');
    const laterCard = (await ctx.db.select().from(decisions).where(eq(decisions.id, later.card.id)))[0]!;
    expect(laterCard.status).toBe("open");
    expect((laterCard.context as { ladder: Ladder }).ladder.rung).toBe("ceo");
    expect(await ceoFaultWakeCount()).toBe(ceoWakesBefore + 1);
    expect(await ctx.built.ledger.openFault(ctx.companyId, "k-own-2")).toEqual({ id: later.card.id });

    // Two more undelivered wakes join the CEO-rung card, never the owner's.
    await raiseFor("k-own-3", "Fix login");
    await raiseFor("k-own-4", "Fix logout");
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const open = (await ctx.faultCards()).filter((c) => c.status === "open");
    expect(open).toHaveLength(2);
    const ceoGroup = open.find((c) => c.id === later.card.id)!;
    for (const title of ["Tidy footer", "Fix login", "Fix logout"]) expect(ceoGroup.question).toContain(`"${title}"`);
    expect((ceoGroup.context as { ladder: Ladder }).ladder.rung).toBe("ceo");
    expect(open.find((c) => c.id === urgent.card.id)!.question).not.toContain('"Fix login"');
  });

  it("BOS-4538 review (B): an urgent wake does not join an older non-urgent group with the CEO; the CEO gets it with a fresh window first", async () => {
    await raiseFor("k-old-1", "Old one");
    await raiseFor("k-old-2", "Old two");
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [group] = await openCeoFaults();
    expect(group).toBeDefined();

    // The group sits with the CEO for 10 hours, then an urgent ticket's wake goes undelivered.
    ctx.advance(600);
    const ceoWakesBefore = await ceoFaultWakeCount();
    const urgent = await raiseFor("k-urgent", "Urgent outage", { urgent: true });
    ctx.advance(10);
    await ctx.built.ledger.pass();

    const groupAfter = (await ctx.db.select().from(decisions).where(eq(decisions.id, group!.id)))[0]!;
    expect(groupAfter.question).not.toContain('"Urgent outage"');
    expect((groupAfter.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault");
    expect((groupAfter.context as { ladder: Ladder }).ladder.topRung).toBe("ceo");
    expect((await ctx.ladderOf(urgent.card.id)).rung).toBe("ceo");
    expect(await ceoFaultWakeCount()).toBe(ceoWakesBefore + 1);

    // The next sweep a few minutes on does not send it to the owner: the CEO's window started when it reached them.
    ctx.advance(11);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(urgent.card.id)).rung).toBe("ceo");
    expect((await ctx.ladderOf(group!.id)).rung).toBe("ceo");

    // A repeat raise of a member as urgent does not turn the CEO-rung group urgent on its used-up clock either.
    await ctx.built.ledger.raiseFault({ companyId: ctx.companyId, kind: "blocker-done-not-moved", key: "k-old-1", ticketId: null, evidence: "Old one now urgent.", fixerAgentId: ctx.dev.id, blocksOwner: true, clearWhen: { kind: "expectationMet", expectationId: "00000000-0000-0000-0000-000000000000" } });
    ctx.advance(1);
    await ctx.built.alerts.sweep();
    const groupLater = (await ctx.db.select().from(decisions).where(eq(decisions.id, group!.id)))[0]!;
    expect((groupLater.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault");
    expect((groupLater.context as { ladder: Ladder }).ladder.rung).toBe("ceo");
  });

  it("BOS-4538 review (C): a member that clears closes its own episode, so the same stall can be raised again while the group stays open", async () => {
    const episode = async (subject: string) =>
      (await ctx.db.insert(expectations).values({ companyId: ctx.companyId, kind: "seat-no-check", subject, startedAt: clock, dueAt: clock }).returning())[0]!;
    const e1 = await episode("seat-1");
    const e2 = await episode("seat-2");
    const one = await raiseFor("k-ep-1", "Seat one", { expectationId: e1.id });
    const two = await raiseFor("k-ep-2", "Seat two", { expectationId: e2.id });
    await ctx.db.update(expectations).set({ faultId: one.card.id }).where(eq(expectations.id, e1.id));
    await ctx.db.update(expectations).set({ faultId: two.card.id }).where(eq(expectations.id, e2.id));
    ctx.advance(10);
    await ctx.built.ledger.pass();
    const [group] = await openCeoFaults();
    expect(group).toBeDefined();
    // Both episodes now point at the open group card.
    for (const e of [e1, e2]) expect((await ctx.db.select().from(expectations).where(eq(expectations.id, e.id)))[0]!.faultId).toBe(group!.id);

    // Seat one clears; seat two keeps the group open.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, one.ticket.id));
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, group!.id)))[0]!.status).toBe("open");
    const [r1] = await ctx.db.select().from(expectations).where(eq(expectations.id, e1.id));
    const [r2] = await ctx.db.select().from(expectations).where(eq(expectations.id, e2.id));
    expect(r1!.metAt).not.toBeNull();
    expect(r2!.metAt).toBeNull();
    expect(r2!.faultId).toBe(group!.id);

    // What openEpisode (stuck-line-reconcile.ts) reads: no unmet row for seat one tied to an open card, so it may start again.
    const openForSeatOne = await ctx.db
      .select({ id: expectations.id })
      .from(expectations)
      .innerJoin(decisions, eq(decisions.id, expectations.faultId))
      .where(and(eq(expectations.subject, "seat-1"), sql`${expectations.metAt} is null`, eq(decisions.status, "open")));
    expect(openForSeatOne).toHaveLength(0);
    // A new stall on the same subject raises a fresh row and card of its own.
    const again = await episode("seat-1");
    expect(again.id).not.toBe(e1.id);
    const reRaised = await raiseFor("k-ep-1", "Seat one again", { expectationId: again.id });
    expect(reRaised.card.id).not.toBe(group!.id);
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
  // BOS-3714 (criterion 3): judged at the wait's own end (60 minutes for a wrap-up, plus 5 for the sweep that ends it), not at
  // its expected time (30): between the two it is doing what it was built to do, and raised on 25 waits of 25 on 2-5 Dec.
  it("a wait still on past its own end raises once, to the CEO when there is no infra engineer, and closes when the wait ends", async () => {
    const since = clock.toISOString();
    await ctx.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since, forUpdate: "none" } });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(34);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.question).toContain("agents to wrap up their work");
    expect(cards[0]!.question).toContain("should have gone ahead or ended by itself by 15:00 UTC");
    // BOS-3363: a fault about the update itself wakes under "update fault", the one fault reason an update hold passes.
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id))).map((w) => w.reason)).toEqual(["update fault"]);
    expect(await ctx.faultWakes()).toHaveLength(0);
    await ctx.db.delete(settings).where(eq(settings.key, "maintenance"));
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("withdrawn");
  });

  // BOS-4476: a held wrap-up tied to an update must not raise the false update-wait-overdue fault 60 minutes after the
  // owner pressed while the update chain (here the server's trial and the runner update queued behind it) is still going.
  it("a wrap-up tied to a live trial with a runner update queued raises no fault at 60 minutes after the owner's press", async () => {
    const press = clock; // 14:00 UTC
    const trialEnd = new Date(press.getTime() + 71 * 60_000).toISOString(); // live 14:56, trial to 15:11
    await ctx.db.insert(settings).values({ key: "deploy_wait", value: { phase: "window", approvedAt: press.toISOString(), windowUntil: trialEnd } });
    await ctx.db.insert(settings).values({
      key: "maintenance",
      value: {
        kind: "wrapup",
        since: press.toISOString(),
        wrapSince: press.toISOString(),
        forUpdate: "runner",
        handedOverAt: new Date(press.getTime() + 56 * 60_000).toISOString(),
        auto: { queuedAt: press.toISOString(), startsAt: trialEnd, tellAt: new Date(Date.parse(trialEnd) - 10 * 60_000).toISOString() },
        tie: {
          server: { decisionId: null, approvedAt: press.toISOString(), stage: "live-trial", trialEndsAt: trialEnd, joinedAt: press.toISOString(), joinedLive: false, liveAt: new Date(press.getTime() + 56 * 60_000).toISOString() },
          runner: { queuedAt: press.toISOString(), stage: "queued", startsAt: trialEnd, why: null, joinedAt: press.toISOString() },
        },
      },
    });
    ctx.advance(65);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    // The next occurrence's shape: the runner drain has taken the wrap-up over (wrapSince kept 18:12, drain from 19:17).
    await ctx.db.delete(settings).where(eq(settings.key, "deploy_wait"));
    await ctx.db.update(settings).set({ value: { kind: "update", since: new Date(clock.getTime() - 5 * 60_000).toISOString(), deadline: new Date(clock.getTime() + 25 * 60_000).toISOString(), wrapSince: press.toISOString(), forUpdate: "runner" } }).where(eq(settings.key, "maintenance"));
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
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
    // (BOS-3247: the merge line's kinds add their own rows, e.g. queue-growing's one reading a pass, so read this kind's.)
    const [t] = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "blocker-done-not-moved"));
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

describe("readback-due (BOS-3249 criterion 1)", () => {
  // Detect a submit reply: a sentence that names an outside service and reports a receipt, not the outcome.
  it("submitReply sees a receipt and not a reading", () => {
    expect(submitReply("Google Search Console accepted the sitemap; submitted, pending")).toBe(true);
    expect(submitReply("Stripe returned 204 for the webhook")).toBe(true);
    expect(submitReply("Google Search Console shows \"Sitemap read on 1 Dec, 12 pages, no errors\"")).toBe(false);
    expect(submitReply("The check is queued; merge pending")).toBe(false);
  });

  it("a ticket closed on a submit reply raises one fault to its assignee when the date passes with no result, and none once a result is recorded", async () => {
    // A second ticket, closed on a receipt, with a readback due in 2 days.
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Publish sitemap", systemState: "blocked", assigneeAgentId: ctx.dev.id, stateNote: "Google Search Console accepted the sitemap; submitted, pending", stateNoteAt: clock }).returning();
    await startReadback(ctx.db, { companyId: ctx.companyId, ticketId: t!.id, state: "blocked", what: "Search Console shows the sitemap read with no errors", startedAt: clock, dueAt: new Date(clock.getTime() + 2 * 86_400_000) });
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, t!.id));
    expect(row!.dueAt.toISOString()).toBe("2026-12-03T14:00:00.000Z");
    // Before the date: nothing.
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    // The date passes with no result: one fault to the assignee, naming what was due.
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.forAgentId).toBe(ctx.dev.id);
    expect(cards[0]!.status).toBe("open");
    expect((await ctx.ladderOf(cards[0]!.id)).ticketId).toBe(t!.id);
    expect(cards[0]!.question).toContain("Search Console shows the sitemap read with no errors");
    // A second pass raises nothing new.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("an agent reply on the ticket counts as the result being recorded: no fault", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Publish sitemap 2", systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
    await startReadback(ctx.db, { companyId: ctx.companyId, ticketId: t!.id, state: "blocked", what: "the readback", startedAt: clock, dueAt: new Date(clock.getTime() + 86_400_000) });
    ctx.advance(60);
    await ctx.db.insert(ticketMessages).values({ companyId: ctx.companyId, ticketId: t!.id, author: "agent", agentId: ctx.dev.id, text: "Search Console shows the sitemap read on 1 Dec, no errors." });
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, t!.id));
    expect(row!.metAt).not.toBeNull();
  });

  it("another agent's run on the ticket does not count as the assignee's reading: the fault still comes", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Publish sitemap 3", systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
    await startReadback(ctx.db, { companyId: ctx.companyId, ticketId: t!.id, state: "blocked", what: "the readback", startedAt: clock, dueAt: new Date(clock.getTime() + 86_400_000) });
    ctx.advance(60);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, ticketId: t!.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.forAgentId).toBe(ctx.dev.id);
  });

  it("the date is clamped to 3 days", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Long readback", systemState: "watching", assigneeAgentId: ctx.dev.id }).returning();
    await startReadback(ctx.db, { companyId: ctx.companyId, ticketId: t!.id, state: "watching", what: "x", startedAt: clock, dueAt: new Date(clock.getTime() + 10 * 86_400_000) });
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, t!.id));
    expect(row!.dueAt.getTime() - clock.getTime()).toBe(READBACK_MAX_MS);
  });
});

describe("trend-up (BOS-3249 criterion 2)", () => {
  it("a Blocked count 30% higher than 7 days earlier raises one CEO fault; a second day still high adds evidence, not a new wake", async () => {
    // A week ago: 10 blocked. Today: 14 blocked (40% up).
    await ctx.db.insert(stuckCounts).values({ companyId: ctx.companyId, kind: "blocked", day: "2026-11-24", value: 10 });
    for (let i = 0; i < 14; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `Blocked ${i}`, systemState: "blocked", assigneeAgentId: ctx.dev.id });
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("blocked pile grew from 10");
    expect(cards[0]!.question).toContain("to 15");
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    const [w] = await ctx.faultWakes();
    // The next day is still high: the same key folds, no new card and no new wake.
    const before = (await ctx.db.select().from(wakes)).length;
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect((await ctx.db.select().from(wakes)).length).toBe(before);
  });

  it("a pile that fell back is never 'up'", async () => {
    await ctx.db.insert(stuckCounts).values({ companyId: ctx.companyId, kind: "watching", day: "2026-11-24", value: 20 });
    for (let i = 0; i < 3; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `Watched ${i}`, systemState: "watching", assigneeAgentId: ctx.dev.id });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a week-ago reading older than 10 days is a stale baseline: no trend is reported", async () => {
    // The last reading before the 7-day cutoff is 20 days old, well past the 10-day bound.
    await ctx.db.insert(stuckCounts).values({ companyId: ctx.companyId, kind: "blocked", day: "2026-11-11", value: 5 });
    for (let i = 0; i < 20; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `Stale ${i}`, systemState: "blocked", assigneeAgentId: ctx.dev.id });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a fresh install with no week-ago reading is never 'up'", async () => {
    for (let i = 0; i < 20; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `New ${i}`, systemState: "blocked", assigneeAgentId: ctx.dev.id });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("BOS-4232: an open trend-up fault that stays up over many passes across days is raised once and folds at most once a day", async () => {
    // Baseline 7 days before Day 1 (2026-12-01): 10 blocked. Today: 15 blocked (+50%).
    await ctx.db.insert(stuckCounts).values({ companyId: ctx.companyId, kind: "blocked", day: "2026-11-24", value: 10 });
    for (let i = 0; i < 14; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `Blocked ${i}`, systemState: "blocked", assigneeAgentId: ctx.dev.id });

    // Day 1: first pass raises 1 fault card; 5 more passes in the same hour do nothing.
    const r1 = await ctx.built.ledger.pass();
    expect(r1.raised).toBe(1);
    const wakesAfterDay1 = (await ctx.db.select().from(wakes)).length;
    for (let i = 0; i < 5; i++) {
      ctx.advance(1);
      expect((await ctx.built.ledger.pass()).raised).toBe(0);
    }

    // Day 2 (card still open across midnight UTC): 25 minute-by-minute passes in one hour fold ONCE into the open card.
    ctx.advance(60 * 24);
    for (let i = 0; i < 25; i++) {
      const res = await ctx.built.ledger.pass();
      expect(res.raised).toBe(0);
      ctx.advance(1);
    }
    const cardsDay2 = await ctx.faultCards();
    expect(cardsDay2).toHaveLength(1);
    expect((cardsDay2[0]!.context as { items: unknown[] }).items).toHaveLength(2);
    expect(cardsDay2[0]!.question).toContain("found 2 times");
    expect((await ctx.db.select().from(wakes)).length).toBe(wakesAfterDay1);

    // Day 3 (still open): 5 more passes fold ONCE more (count 3).
    ctx.advance(60 * 24);
    for (let i = 0; i < 5; i++) {
      expect((await ctx.built.ledger.pass()).raised).toBe(0);
      ctx.advance(1);
    }
    const cardsDay3 = await ctx.faultCards();
    expect(cardsDay3).toHaveLength(1);
    expect((cardsDay3[0]!.context as { items: unknown[] }).items).toHaveLength(3);

    const tallies = await ctx.db.select().from(detectorTallies).where(and(eq(detectorTallies.companyId, ctx.companyId), eq(detectorTallies.kind, "trend-up")));
    const byDay = Object.fromEntries(tallies.map((t) => [t.day, { checked: t.checked, found: t.found, raised: t.raised }]));
    expect(byDay["2026-12-01"]).toEqual({ checked: 1, found: 1, raised: 1 });
    expect(byDay["2026-12-02"]).toEqual({ checked: 1, found: 1, raised: 0 });
    expect(byDay["2026-12-03"]).toEqual({ checked: 1, found: 1, raised: 0 });
  });

  it("BOS-4232: repeat passes on an already-open fault do not count towards or trip the 20-an-hour limit", async () => {
    const capCards = () =>
      ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.dedupeKey} like 'fault-cap:%'`));

    await ctx.db.insert(stuckCounts).values({ companyId: ctx.companyId, kind: "blocked", day: "2026-11-24", value: 10 });
    for (let i = 0; i < 14; i++) await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: `Blocked ${i}`, systemState: "blocked", assigneeAgentId: ctx.dev.id });
    await ctx.built.ledger.pass();

    // Day 2: 25 passes within one hour on the open trend-up card must not trip the 20/h cap or block a new fault of another kind.
    ctx.advance(60 * 24);
    for (let i = 0; i < 25; i++) {
      await ctx.built.ledger.pass();
      ctx.advance(1);
    }
    expect(await capCards()).toHaveLength(0);
    await ctx.merge();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await capCards()).toHaveLength(0);
    expect((await ctx.faultCards()).some((c) => (c.context as { fault?: { kind?: string } }).fault?.kind === "blocker-done-not-moved")).toBe(true);

    // Even when 20 other faults have already filled the hourly cap, folding into an already-open trend-up fault on Day 3
    // (or folding an expectation into an already-open card in dueRows) must not trigger a fault-cap alert and must still fold.
    ctx.advance(60 * 24);
    for (let i = 0; i < 20; i++) {
      await ctx.db.insert(decisions).values({
        companyId: ctx.companyId,
        kind: "question",
        question: `Other fault ${i}`,
        options: ["Got it"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: { decisionsKind: "alert:fault", fault: { kind: "blocker-done-not-moved", key: `other-${i}` }, ladder: { rung: "ceo", since: clock.toISOString(), ticketId: null, about: [], hops: [] } },
        createdAt: clock,
      });
    }
    await ctx.db.insert(expectations).values({
      companyId: ctx.companyId,
      kind: "blocker-done-not-moved",
      subject: ctx.waiting.id,
      subjectRef: { blockerTicketId: ctx.blocker.id, event: "merged" },
      startedAt: new Date(clock.getTime() - 60 * 60_000),
      dueAt: new Date(clock.getTime() - 30 * 60_000),
    });
    await ctx.built.ledger.pass();
    expect(await capCards()).toHaveLength(0);
    const trendCard = (await ctx.faultCards()).find((c) => (c.context as { fault?: { key?: string } }).fault?.key === "trend-up:blocked");
    expect((trendCard!.context as { items: unknown[] }).items).toHaveLength(3);
    const blockerCard = (await ctx.faultCards()).find((c) => (c.context as { fault?: { key?: string } }).fault?.key === `blocker-done-not-moved:${ctx.waiting.id}`);
    expect((blockerCard!.context as { items: unknown[] }).items).toHaveLength(2);
  });
});

describe("feature-all-done-not-released (BOS-3249 criterion 3)", () => {
  async function pm() {
    const [p] = await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Product Manager", template: "product-manager", role: "worker", agentKind: "claude" }).returning();
    return p!;
  }

  it("the last ticket of a feature closes and the feature is not released a day later: one fault to the product manager", async () => {
    const product = await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Export the board", status: "in_progress" }).returning();
    const [t1] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Build export", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock }).returning();
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    // A day later, still not released: the fault goes to the PM.
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: product.id, status: "open" });
    expect(cards[0]!.question).toContain("Export the board");
    // Marking the feature released closes it by itself.
    await ctx.db.update(features).set({ status: "released", releasedAt: clock }).where(eq(features.id, f!.id));
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("withdrawn");
  });

  it("a feature with an open ticket raises nothing", async () => {
    await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Half done", status: "in_progress" }).returning();
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Done part", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock });
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Open part", systemState: "in_progress", assigneeAgentId: ctx.dev.id, featureId: f!.id });
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a ticket added after the clock started stops the fault (BOS-4750)", async () => {
    await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Export the board", status: "in_progress" }).returning();
    const [t1] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Design export", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock }).returning();
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    // A build ticket is created from the design ticket after the clock started.
    ctx.advance(7);
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Build export", systemState: "backlog", assigneeAgentId: ctx.dev.id, featureId: f!.id, stateChangedAt: clock });
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(expectations).where(and(eq(expectations.subject, `${f!.id}:${t1!.stateChangedAt!.toISOString()}`), eq(expectations.kind, "feature-all-done-not-released")));
    expect(row!.metAt).not.toBeNull();
  });

  it("an open ticket added after the alert was raised closes it by itself (BOS-4750)", async () => {
    await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Export the board", status: "in_progress" }).returning();
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Design export", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock });
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    // New work is added for the feature: the alert's premise is no longer true.
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Build export", systemState: "backlog", assigneeAgentId: ctx.dev.id, featureId: f!.id, stateChangedAt: clock });
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("withdrawn");
  });

  it("when the later ticket also closes, a new alert is raised a day later (BOS-4750)", async () => {
    const product = await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Export the board", status: "in_progress" }).returning();
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Design export", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock });
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    const [build] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Build export", systemState: "backlog", assigneeAgentId: ctx.dev.id, featureId: f!.id, stateChangedAt: clock }).returning();
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    // The build ticket closes too; the feature is still not released a day later.
    await ctx.db.update(tickets).set({ systemState: "done", mergedAt: clock, stateChangedAt: clock }).where(eq(tickets.id, build!.id));
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    ctx.advance(60 * 24 + 1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: product.id, status: "open" });
    expect(cards[0]!.question).toContain("2 Dec at 14:01 UTC");
  });

  it("a follow-up created after the feature went live neither stops nor closes the alert (BOS-2686/BOS-4750)", async () => {
    await pm();
    const [f] = await ctx.db.insert(features).values({ companyId: ctx.companyId, title: "Export the board", status: "in_progress", liveBaselineAt: clock }).returning();
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Build export", systemState: "done", assigneeAgentId: ctx.dev.id, featureId: f!.id, mergedAt: clock, stateChangedAt: clock });
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    ctx.advance(1);
    await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Follow-up", systemState: "backlog", assigneeAgentId: ctx.dev.id, featureId: f!.id, stateChangedAt: clock });
    await startForFeatures(ctx.db, { featureIds: [f!.id] });
    ctx.advance(60 * 24);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    await ctx.built.alerts.sweep();
    expect((await ctx.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("open");
  });
});

describe("the four old detectors raise through raiseFault (BOS-3249 criterion 3)", () => {
  const src = (f: string) => readFileSync(join(import.meta.dirname, "..", "src", f), "utf8");

  it("cost_out_of_band, spend_reconcile, host_warning and daily_backup_stale are wired into the ledger's raiseFault", () => {
    const app = src("app.ts");
    expect(app).toContain('ledger.raiseFault({ kind: "cost_out_of_band"');
    expect(app).toContain('ledger.raiseFault({ kind: "unpriced_model"');
    expect(app).toContain('ledger.raiseFault({ kind: "daily_backup_stale"');
    expect(app).toContain('ledger.raiseFault({ kind: "host_warning"');
    expect(app).toContain('ledger.raiseFault({ kind: kind as "spend_reconcile"');
  });

  it("a detector fault carries the cause's fault key on the card", async () => {
    const card = await ctx.built.ledger.raiseFault({
      kind: "cost_out_of_band",
      input: { companyId: ctx.companyId, kind: "cost_out_of_band", question: "Cost out of band.", from: "ceo", dedupeKey: "cost-check:co", clearWhen: [{ kind: "costBackInBand", companyId: ctx.companyId }] },
    });
    const [d] = await ctx.db.select().from(decisions).where(eq(decisions.id, card!.id));
    expect((d!.context as { fault: { kind: string; key: string } }).fault).toMatchObject({ kind: "cost_out_of_band", key: "cost-check:co" });
  });
});

describe("set_ticket_state books the readback (BOS-3249 criterion 1, the entry point)", () => {
  // set_ticket_state checks blocked_until against the real clock (not the injected one), so a literal date
  // here turns every branch red on the day it passes. Call due() once per test and reuse the value: calling it
  // twice in a test can straddle an hour boundary (it truncates to the hour) and the two would differ.
  // A day ahead, but never more than Blocked's 3-day limit.
  const due = () => {
    const d = new Date(Date.now() + 86_400_000);
    d.setUTCMinutes(0, 0, 0);
    return d.toISOString();
  };
  const readbackRows = (ticketId: string) => ctx.db.select().from(expectations).where(and(eq(expectations.subject, ticketId), eq(expectations.kind, "readback-due")));

  it("a move to Blocked with a receipt summary and a blocked_until books one readback-due row, due at that date", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Publish sitemap", systemState: "in_progress", assigneeAgentId: ctx.dev.id }).returning();
    const until = due();
    const c = await ctx.mcp();
    const reply = await ctx.call(c, "set_ticket_state", { ticketId: t!.id, state: "blocked", summary: "Google Search Console accepted the sitemap; submitted, pending", blocked_until: until, blocked_reason: "Search Console shows the sitemap read with no errors" });
    expect(reply).not.toMatch(/refus/i);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t!.id)))[0]!.systemState).toBe("blocked");
    const rows = await readbackRows(t!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dueAt.toISOString()).toBe(until);
    expect((rows[0]!.subjectRef as { state: string }).state).toBe("blocked");
  });

  it("a move to Blocked with a plain summary books no readback", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Plain wait", systemState: "in_progress", assigneeAgentId: ctx.dev.id }).returning();
    const c = await ctx.mcp();
    await ctx.call(c, "set_ticket_state", { ticketId: t!.id, state: "blocked", summary: "Waiting on the vendor's answer", blocked_until: due(), blocked_reason: "the vendor replies" });
    expect(await readbackRows(t!.id)).toHaveLength(0);
  });

  it("a move that changes nothing (already Blocked) books no readback", async () => {
    const [t] = await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.waiting.projectId, title: "Already blocked", systemState: "blocked", assigneeAgentId: ctx.dev.id }).returning();
    const c = await ctx.mcp();
    await ctx.call(c, "set_ticket_state", { ticketId: t!.id, state: "blocked", summary: "Google Search Console accepted the sitemap; submitted, pending", blocked_until: due(), blocked_reason: "the sitemap read" });
    expect(await readbackRows(t!.id)).toHaveLength(0);
  });
});
