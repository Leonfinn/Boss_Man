// BOS-4289: a nudge refused by the hourly cap, or a wake dropped by the chain guard,
// is never lost silently: the sender is told at once (without queuing a looping wake),
// the recipient reads the text in their next wake prompt and whats_new brief's Changes,
// and a blocked ticket waiting on an undelivered question raises a stuck-work fault.
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, nudges, runs, tickets, wakes } from "../src/db/schema.js";
import { buildBrief } from "../src/services/brief.js";
import { record } from "../src/services/activity.js";
import { undeliveredPromptLines } from "../src/services/undelivered-messages.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0, maxDepth: 2 },
    workspaceRoot: "/ws",
  });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "Example Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Infra" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, co.company.id), eq(agents.role, "ceo")));
  const hatch = (
    await db
      .insert(agents)
      .values({ companyId: co.company.id, name: "Alex - Developer", role: "worker", agentKind: "claude_code", model: "claude-sonnet-4-6" })
      .returning()
  )[0]!;
  const rack = (
    await db
      .insert(agents)
      .values({ companyId: co.company.id, name: "Sam - Engineer", role: "worker", agentKind: "claude_code", model: "claude-sonnet-4-6" })
      .returning()
  )[0]!;
  return { ...built, db, close, req, companyId: co.company.id, project, ceo: ceo!, hatch, rack };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const mkTicket = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (
    await ctx.db
      .insert(tickets)
      .values({ companyId: ctx.companyId, projectId: ctx.project.id, title, systemState: "in_progress", ...over })
      .returning()
  )[0]!;

const mkRun = async (agentId: string, depth = 0) => {
  const runId = randomUUID();
  await ctx.db.insert(runs).values({ id: runId, companyId: ctx.companyId, agentId, startedAt: new Date() });
  await ctx.db.insert(wakes).values({
    companyId: ctx.companyId,
    agentId,
    reason: "nudge",
    status: "launched",
    causationDepth: depth,
    runId,
  });
  return runId;
};

describe("BOS-4289: hourly nudge cap preserves message and tells sender", () => {
  it("tells the sender at once, leaves text in brief Changes (even under busy load) and next-wake prompt, and queues no loop wake", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const t = await mkTicket("DNS failover question", { number: 101, assigneeAgentId: ctx.hatch.id });
    const runId = await mkRun(ctx.hatch.id, 0);

    // First nudge uses the hourly cap of 1.
    const first = await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "First nudge" });
    expect(first.ok).toBe(true);
    const wakesBefore = (await ctx.db.select().from(wakes)).length;

    // Second nudge hits the hourly cap.
    const over = await ctx.scheduler.nudge({
      runId,
      fromAgentId: ctx.hatch.id,
      to: ctx.ceo.name,
      ticketId: t.id,
      why: "Should we point example.com DNS to node B?",
    });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error).toContain("limit of 1 nudges in the last hour");
      expect(over.error).toContain("left for");
    }
    // No new wake was queued for either agent (cannot loop).
    expect((await ctx.db.select().from(wakes)).length).toBe(wakesBefore);

    // Add 30 unrelated activity rows after the drop to prove the undelivered message isn't pushed past the Changes cap.
    const now = new Date();
    for (let i = 0; i < 30; i++) {
      await record(ctx.db, {
        companyId: ctx.companyId,
        agentId: ctx.rack.id,
        ticketId: t.id,
        kind: "state",
        summary: `Routine noise ${i}`,
        at: new Date(now.getTime() + (i + 1) * 1000),
      });
    }

    const later = new Date(now.getTime() + 60_000);
    const ceoBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, role: "ceo", since: null, now: later });
    expect(ceoBrief).toContain("Alex - Developer");
    expect(ceoBrief).toContain("DNS failover question");
    expect(ceoBrief).toContain("Should we point example.com DNS to node B?");
    expect(ceoBrief).toContain("hourly nudge cap");

    // Next-wake prompt lines also carry the full message once, then stop after briefSeenAt advances.
    const promptLines = await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now: later });
    expect(promptLines.join("\n")).toContain("Alex - Developer");
    expect(promptLines.join("\n")).toContain("Should we point example.com DNS to node B?");
    const afterSeen = await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: later, now: new Date(later.getTime() + 1000) });
    expect(afterSeen).toEqual([]);
  });

  it("surfaces undelivered nudges in a non-CEO recipient's Changes even when the ticket is not assigned to them", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const t = await mkTicket("Alex own ticket", { number: 102, assigneeAgentId: ctx.hatch.id });
    const runId = await mkRun(ctx.hatch.id, 0);
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Use cap" });

    // Refused nudge addressed to Rack (who has no open tickets at all).
    const over = await ctx.scheduler.nudge({
      runId,
      fromAgentId: ctx.hatch.id,
      to: ctx.rack.name,
      ticketId: t.id,
      why: "Can you check the power strip on rack 2?",
    });
    expect(over.ok).toBe(false);

    const rackBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, role: "worker", since: null, now: new Date(Date.now() + 1000) });
    expect(rackBrief).toContain("Alex - Developer");
    expect(rackBrief).toContain("Alex own ticket");
    expect(rackBrief).toContain("Can you check the power strip on rack 2?");
  });
});

describe("BOS-4289: wake chain guard preserves message, tells sender without looping", () => {
  it("on a chain-cut nudge: tells sender at once, marks nudge dropped, preserves text for recipient, and creates no loop wake", async () => {
    const t = await mkTicket("Chain question", { number: 103, assigneeAgentId: ctx.hatch.id });
    // Parent run already at maxDepth (2), so any child agent wake has depth 3 > 2 and is dropped.
    const deepRunId = await mkRun(ctx.hatch.id, 2);

    const res = await ctx.scheduler.nudge({
      runId: deepRunId,
      fromAgentId: ctx.hatch.id,
      to: ctx.ceo.name,
      ticketId: t.id,
      why: "Which VLAN should the backup server use?",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("chain of 3 wake-ups exceeds 2");
      expect(res.error).toContain("left for");
    }

    // The nudge row is marked dropped so it doesn't count against the hourly cap.
    const [nRow] = await ctx.db.select().from(nudges).where(eq(nudges.fromAgentId, ctx.hatch.id));
    expect(nRow?.dropped).toBe(true);

    // Only the dropped wake was inserted for the CEO; no wake was queued for Hatch (no loop).
    const hatchWakes = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.hatch.id), eq(wakes.status, "queued")));
    expect(hatchWakes).toEqual([]);

    const ceoBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, role: "ceo", since: null, now: new Date(Date.now() + 1000) });
    expect(ceoBrief).toContain("Alex - Developer");
    expect(ceoBrief).toContain("Chain question");
    expect(ceoBrief).toContain("Which VLAN should the backup server use?");
    expect(ceoBrief).toContain("chain of 3 wake-ups exceeds 2");

    const promptLines = await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now: new Date(Date.now() + 1000) });
    expect(promptLines.join("\n")).toContain("Which VLAN should the backup server use?");
  });

  it("on a chain-cut non-nudge wake: steers the live sender run without queuing a wake, and surfaces in both briefs", async () => {
    const t = await mkTicket("Switch config review", { number: 104, assigneeAgentId: ctx.rack.id });
    const deepRunId = await mkRun(ctx.hatch.id, 2);

    // Attach a fake runner so we can capture steered messages to Hatch's live run.
    const steered: unknown[] = [];
    const reg = await ctx.runners.register(ctx.companyId);
    ctx.runners.connect(reg.runnerId, (msg) => {
      steered.push(msg);
      return true;
    });

    const w = await ctx.scheduler.wake({
      agentId: ctx.rack.id,
      ticketId: t.id,
      reason: "chased",
      causedByRunId: deepRunId,
      note: "Please confirm the trunk port tagging before we cut over.",
    });
    expect(w.status).toBe("dropped");

    // Sender's live run was steered immediately, and no new wake was queued for Hatch.
    expect(steered).toEqual([
      expect.objectContaining({
        type: "run.message",
        runId: deepRunId,
        text: expect.stringContaining("chain of 3 wake-ups exceeds 2"),
      }),
    ]);
    const hatchQueued = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.hatch.id), eq(wakes.status, "queued")));
    expect(hatchQueued).toEqual([]);

    // Recipient sees the dropped wake's text in Changes and prompt; sender also sees it in Changes.
    const now = new Date(Date.now() + 1000);
    const rackBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, role: "worker", since: null, now });
    expect(rackBrief).toContain("Please confirm the trunk port tagging before we cut over.");
    const hatchBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.hatch.id, role: "worker", since: null, now });
    expect(hatchBrief).toContain("chain of 3 wake-ups exceeds 2");
  });
});

describe("BOS-4289: blocked ticket waiting on an undelivered question shows as stuck work", () => {
  it("raises a stuck-work fault once, ignores non-blocked tickets, and skips once the recipient has run", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const blockedTicket = await mkTicket("Blocked on CEO answer", { number: 105, assigneeAgentId: ctx.hatch.id, systemState: "blocked" });
    const activeTicket = await mkTicket("Still in progress", { number: 106, assigneeAgentId: ctx.hatch.id, systemState: "in_progress" });
    const runId = await mkRun(ctx.hatch.id, 0);

    // Exhaust cap, then drop nudges on both tickets.
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: blockedTicket.id, why: "Use cap" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: blockedTicket.id, why: "Need approval for subnet 198.51.100.0/24" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: activeTicket.id, why: "Quick heads up" });

    // Sweep raises a stuck-work fault for the blocked ticket only.
    await ctx.sweeps.run();
    const faults = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.question).toContain("Blocked on CEO answer");
    expect(faults[0]!.question).toContain("Need approval for subnet 198.51.100.0/24");
    expect(faults[0]!.question).toContain("Alex - Developer");

    // Second sweep does not duplicate the fault card.
    await ctx.sweeps.run();
    const faultsAgain = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faultsAgain).toHaveLength(1);

    // Once the recipient has run (briefSeenAt past the undelivered message), another blocked ticket with an older undelivered message raises nothing.
    const seenTicket = await mkTicket("Already read on next run", { number: 107, assigneeAgentId: ctx.hatch.id, systemState: "blocked" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: seenTicket.id, why: "Already read question" });
    await ctx.db.update(agents).set({ briefSeenAt: new Date(Date.now() + 60_000) }).where(eq(agents.id, ctx.ceo.id));
    await ctx.sweeps.run();
    const faultsAfterSeen = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faultsAfterSeen).toHaveLength(1);

    // Sanity check: activity rows were recorded.
    const acts = await ctx.db.select().from(activity).where(eq(activity.kind, "undelivered_message"));
    expect(acts.length).toBeGreaterThanOrEqual(3);
  });
});
