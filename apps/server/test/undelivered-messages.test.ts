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
import { recordUndeliveredMessage, undeliveredPromptLines } from "../src/services/undelivered-messages.js";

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

  it("keeps two different questions from the same sender on a ticket and with no ticket in both brief and prompt", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const t = await mkTicket("Two different questions", { number: 112, assigneeAgentId: ctx.hatch.id });
    const runId = await mkRun(ctx.hatch.id, 0);
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Use cap" });

    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Which VLAN?" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Which subnet?" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: null, why: "Ticketless alpha?" });
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: null, why: "Ticketless beta?" });

    const now = new Date(Date.now() + 1000);
    const brief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, role: "ceo", since: null, now });
    for (const text of ["Which VLAN?", "Which subnet?", "Ticketless alpha?", "Ticketless beta?"]) expect(brief).toContain(text);

    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now })).join("\n");
    for (const text of ["Which VLAN?", "Which subnet?", "Ticketless alpha?", "Ticketless beta?"]) expect(prompt).toContain(text);

    const rows = await ctx.db.select().from(activity).where(eq(activity.kind, "undelivered_message"));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const detail = row.detail as { entries?: { text: string }[] };
      expect(detail.entries).toHaveLength(2);
    }
  });

  it("keeps a message older than 24 hours for an agent that has never run, in prompt, brief and grouping", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 25 * 3_600_000);
    const t = await mkTicket("Old question for a new hire", { number: 118, assigneeAgentId: ctx.rack.id });
    expect(ctx.rack.briefSeenAt).toBeNull();

    // An ordinary old change on the same ticket stays out of the 24-hour Changes window.
    await record(ctx.db, {
      companyId: ctx.companyId,
      agentId: ctx.hatch.id,
      ticketId: t.id,
      kind: "state",
      summary: "Ordinary change older than a day",
      at: new Date(old.getTime() - 60_000),
    });

    const drop = (text: string, at: Date) =>
      recordUndeliveredMessage(ctx.db, {
        companyId: ctx.companyId,
        toAgentId: ctx.rack.id,
        toName: ctx.rack.name,
        fromAgentId: ctx.hatch.id,
        fromName: ctx.hatch.name,
        ticketId: t.id,
        dropKind: "nudge_cap",
        dropReason: "hourly nudge cap (1/h)",
        reason: "nudge",
        text,
        at,
      });
    expect(await drop("Old question one?", old)).toBe(true);
    expect(await drop("Old question two?", new Date(old.getTime() + 60_000))).toBe(true);

    // Grouped into one row because the recipient has never run (no briefSeenAt lower bound).
    const rows = await ctx.db
      .select()
      .from(activity)
      .where(and(eq(activity.kind, "undelivered_message"), eq(activity.ticketId, t.id)));
    expect(rows).toHaveLength(1);
    expect((rows[0]!.detail as { entries?: unknown[] }).entries).toHaveLength(2);

    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, since: null, now })).join("\n");
    expect(prompt).toContain("Old question one?");
    expect(prompt).toContain("Old question two?");

    const brief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, role: "worker", since: null, now });
    expect(brief).toContain("Old question one?");
    expect(brief).toContain("Old question two?");
    expect(brief).not.toContain("Ordinary change older than a day");
  });

  it("keeps two different messages dropped at the same moment, both onto an existing row and as the first two", async () => {
    const t = await mkTicket("Parallel drops", { number: 116, assigneeAgentId: ctx.ceo.id });
    const t2 = await mkTicket("Parallel first drops", { number: 117, assigneeAgentId: ctx.ceo.id });
    const drop = (ticketId: string, text: string, at: Date) =>
      recordUndeliveredMessage(ctx.db, {
        companyId: ctx.companyId,
        toAgentId: ctx.ceo.id,
        toName: ctx.ceo.name,
        fromAgentId: ctx.hatch.id,
        fromName: ctx.hatch.name,
        ticketId,
        dropKind: "nudge_cap",
        dropReason: "hourly nudge cap (1/h)",
        reason: "nudge",
        text,
        at,
      });

    const base = Date.now() - 5000;
    expect(await drop(t.id, "Existing question", new Date(base))).toBe(true);
    expect(await Promise.all([drop(t.id, "Parallel one", new Date(base + 1000)), drop(t.id, "Parallel two", new Date(base + 2000))])).toEqual([true, true]);
    expect(await Promise.all([drop(t2.id, "First parallel A", new Date(base + 3000)), drop(t2.id, "First parallel B", new Date(base + 4000))])).toEqual([true, true]);

    const now = new Date(base + 10_000);
    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now })).join("\n");
    for (const text of ["Existing question", "Parallel one", "Parallel two", "First parallel A", "First parallel B"]) expect(prompt).toContain(text);
    const rows = await ctx.db.select().from(activity).where(and(eq(activity.kind, "undelivered_message"), eq(activity.agentId, ctx.hatch.id)));
    expect(rows).toHaveLength(2);
    expect((rows.find((r) => r.ticketId === t.id)!.detail as { entries: unknown[] }).entries).toHaveLength(3);
    expect((rows.find((r) => r.ticketId === t2.id)!.detail as { entries: unknown[] }).entries).toHaveLength(2);
  });

  it("lists every waiting conversation in the next wake prompt instead of pointing to whats_new", async () => {
    const seen = new Date(Date.now() - 3_600_000);
    await ctx.db.update(agents).set({ briefSeenAt: seen }).where(eq(agents.id, ctx.ceo.id));
    const now = new Date(Date.now() + 60_000);
    for (let i = 1; i <= 13; i++) {
      const t = await mkTicket(`Waiting ticket ${i}`, { number: 200 + i, assigneeAgentId: ctx.hatch.id });
      await recordUndeliveredMessage(ctx.db, {
        companyId: ctx.companyId,
        toAgentId: ctx.ceo.id,
        toName: ctx.ceo.name,
        fromAgentId: ctx.hatch.id,
        fromName: ctx.hatch.name,
        ticketId: t.id,
        dropKind: "nudge_cap",
        dropReason: "hourly nudge cap (1/h)",
        reason: "nudge",
        text: `Waiting question ${i}?`,
        at: new Date(now.getTime() - 20_000 + i),
      });
    }
    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: seen, now })).join("\n");
    for (let i = 1; i <= 13; i++) expect(prompt).toContain(`Waiting question ${i}?`);
    expect(prompt).not.toContain("whats_new");
  });

  it("bounds distinct undelivered messages and tells the sender when one is not kept", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const t = await mkTicket("Many different questions", { number: 113, assigneeAgentId: ctx.hatch.id });
    const runId = await mkRun(ctx.hatch.id, 0);
    await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Use cap" });

    let last: Awaited<ReturnType<typeof ctx.scheduler.nudge>> | undefined;
    for (let i = 1; i <= 11; i++) {
      last = await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: `Distinct question ${i}?` });
      expect(last.ok).toBe(false);
    }
    expect(last && !last.ok ? last.error : "").toContain("not kept");

    const [row] = await ctx.db.select().from(activity).where(and(eq(activity.kind, "undelivered_message"), eq(activity.ticketId, t.id)));
    const detail = row!.detail as { entries?: unknown[]; omittedCount?: number };
    expect(detail.entries).toHaveLength(10);
    expect(detail.omittedCount).toBe(1);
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
    const runMessages = steered.filter(
      (m): m is { type: string; runId: string; text: string } =>
        typeof m === "object" && m !== null && (m as { type?: unknown }).type === "run.message" && (m as { runId?: unknown }).runId === deepRunId,
    );
    expect(runMessages).toHaveLength(1);
    expect(runMessages[0]!.text).toContain("chain of 3 wake-ups exceeds 2");
    expect(runMessages[0]!.text).toContain("Your message was left");
    const hatchQueued = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.hatch.id), eq(wakes.status, "queued")));
    expect(hatchQueued).toEqual([]);

    // Recipient sees the dropped wake's text in Changes and prompt; sender also sees it in Changes.
    const now = new Date(Date.now() + 1000);
    const rackBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, role: "worker", since: null, now });
    expect(rackBrief).toContain("Please confirm the trunk port tagging before we cut over.");
    const hatchBrief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.hatch.id, role: "worker", since: null, now });
    expect(hatchBrief).toContain("chain of 3 wake-ups exceeds 2");
  });

  it("keeps two different chain-cut questions in both the recipient's brief and prompt", async () => {
    const t = await mkTicket("Two chain-cut questions", { number: 114, assigneeAgentId: ctx.rack.id });
    const deepRunId = await mkRun(ctx.hatch.id, 2);
    await ctx.scheduler.wake({ agentId: ctx.rack.id, ticketId: t.id, reason: "chased", causedByRunId: deepRunId, note: "First chain question?" });
    await ctx.scheduler.wake({ agentId: ctx.rack.id, ticketId: t.id, reason: "chased", causedByRunId: deepRunId, note: "Second chain question?" });

    const now = new Date(Date.now() + 1000);
    const brief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, role: "worker", since: null, now });
    expect(brief).toContain("First chain question?");
    expect(brief).toContain("Second chain question?");
    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.rack.id, since: null, now })).join("\n");
    expect(prompt).toContain("First chain question?");
    expect(prompt).toContain("Second chain question?");
  });

  it("labels a cross-company chain-cut sender by company name and notifies that company's runner", async () => {
    const other = (await ctx.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const foreignCompanyId = other.company.id;
    const foreignAgent = (
      await ctx.db
        .insert(agents)
        .values({ companyId: foreignCompanyId, name: "Zane - Rival", role: "worker", agentKind: "claude_code", model: "claude-sonnet-4-6" })
        .returning()
    )[0]!;
    const foreignRunId = randomUUID();
    await ctx.db.insert(runs).values({ id: foreignRunId, companyId: foreignCompanyId, agentId: foreignAgent.id, startedAt: new Date() });
    await ctx.db.insert(wakes).values({
      companyId: foreignCompanyId,
      agentId: foreignAgent.id,
      reason: "nudge",
      status: "launched",
      causationDepth: 2,
      runId: foreignRunId,
    });

    const foreignSteered: unknown[] = [];
    const localSteered: unknown[] = [];
    const foreignReg = await ctx.runners.register(foreignCompanyId);
    ctx.runners.connect(foreignReg.runnerId, (msg) => {
      foreignSteered.push(msg);
      return true;
    });
    const localReg = await ctx.runners.register(ctx.companyId);
    ctx.runners.connect(localReg.runnerId, (msg) => {
      localSteered.push(msg);
      return true;
    });

    const w = await ctx.scheduler.wake({
      agentId: ctx.ceo.id,
      ticketId: null,
      reason: "engagement",
      causedByRunId: foreignRunId,
      note: "Engagement accepted by Other Co.",
    });
    expect(w.status).toBe("dropped");

    const foreignMessages = foreignSteered.filter(
      (m): m is { type: string; runId: string; text: string } =>
        typeof m === "object" && m !== null && (m as { type?: unknown }).type === "run.message" && (m as { runId?: unknown }).runId === foreignRunId,
    );
    expect(foreignMessages).toHaveLength(1);
    expect(foreignMessages[0]!.text).toContain("did not arrive");
    expect(
      localSteered.filter(
        (m) => typeof m === "object" && m !== null && (m as { type?: unknown }).type === "run.message" && (m as { runId?: unknown }).runId === foreignRunId,
      ),
    ).toHaveLength(0);

    const [row] = await ctx.db
      .select()
      .from(activity)
      .where(and(eq(activity.kind, "undelivered_message"), eq(activity.companyId, ctx.companyId)));
    const detail = row!.detail as { fromAgentId?: string | null; fromName?: string | null; fromCompanyName?: string | null };
    expect(detail.fromAgentId).toBeNull();
    expect(detail.fromName).toBeNull();
    expect(detail.fromCompanyName).toBe("Other Co");

    const now = new Date(Date.now() + 1000);
    const prompt = (await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now })).join("\n");
    expect(prompt).toContain("From company Other Co");
    expect(prompt).not.toContain("Zane");
    const brief = await buildBrief(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, role: "ceo", since: null, now });
    expect(brief).toContain("company Other Co");
    expect(brief).not.toContain("Zane");
  });
});

describe("BOS-4289: a refused or chain-cut message is not progress by the sender", () => {
  const startedRun = async (agentId: string, ticketId: string, depth = 0) => {
    const runId = randomUUID();
    await ctx.db.insert(runs).values({
      id: runId,
      companyId: ctx.companyId,
      agentId,
      ticketId,
      purpose: "ticket",
      startedAt: new Date(Date.now() - 60_000),
      endedAt: new Date(),
      outcome: "end_turn",
    });
    await ctx.db.insert(wakes).values({
      companyId: ctx.companyId,
      agentId,
      ticketId,
      reason: "nudge",
      status: "launched",
      causationDepth: depth,
      runId,
    });
    return runId;
  };

  it("a run whose only act is a nudge refused by the hourly cap leaves monitorAt null and monitorAttempts unchanged", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const t = await mkTicket("Cap-refused question is not progress", { number: 119, assigneeAgentId: ctx.hatch.id });
    await ctx.db.update(tickets).set({ monitorAttempts: 2 }).where(eq(tickets.id, t.id));
    const runId = await startedRun(ctx.hatch.id, t.id);
    // Use up the company hourly cap from another agent so Hatch's run's only act is the refused nudge.
    await ctx.db.insert(nudges).values({ companyId: ctx.companyId, fromAgentId: ctx.rack.id, toAgentId: ctx.ceo.id, why: "Use cap" });
    const refused = await ctx.scheduler.nudge({ runId, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Which DNS target?" });
    expect(refused.ok).toBe(false);

    await ctx.scheduler.afterTicketRun(runId);
    const row = (await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(row.monitorAt).toBeNull();
    expect(row.monitorAttempts).toBe(2);
  });

  it("a run whose only act is a chain-cut wake leaves monitorAt null and monitorAttempts unchanged", async () => {
    const t = await mkTicket("Chain-cut question is not progress", { number: 120, assigneeAgentId: ctx.hatch.id });
    await ctx.db.update(tickets).set({ monitorAttempts: 2 }).where(eq(tickets.id, t.id));
    const runId = await startedRun(ctx.hatch.id, t.id, 2);
    const w = await ctx.scheduler.wake({
      agentId: ctx.ceo.id,
      ticketId: t.id,
      reason: "chased",
      causedByRunId: runId,
      note: "Chain-cut question?",
    });
    expect(w.status).toBe("dropped");

    await ctx.scheduler.afterTicketRun(runId);
    const row = (await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!;
    expect(row.monitorAt).toBeNull();
    expect(row.monitorAttempts).toBe(2);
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

  it("raises a card for one unread question even after 200 already-read rows on the same blocked ticket", async () => {
    const blockedTicket = await mkTicket("Busy blocked ticket", { number: 115, assigneeAgentId: ctx.hatch.id, systemState: "blocked" });
    const now = new Date();
    const base = now.getTime() - 500_000;
    const oldRows = Array.from({ length: 200 }, (_, i) => ({
      companyId: ctx.companyId,
      agentId: ctx.hatch.id,
      ticketId: blockedTicket.id,
      kind: "undelivered_message",
      summary: `undelivered nudge to ${ctx.ceo.name}: old question ${i}`,
      detail: {
        toAgentId: ctx.ceo.id,
        toName: ctx.ceo.name,
        fromAgentId: ctx.hatch.id,
        fromName: ctx.hatch.name,
        dropKind: "nudge_cap",
        dropReason: "hourly nudge cap (1/h)",
        reason: "nudge",
        text: `Old read question ${i}`,
        repeatCount: 1,
        entries: [{ text: `Old read question ${i}`, dropKind: "nudge_cap", dropReason: "hourly nudge cap (1/h)", reason: "nudge", repeatCount: 1 }],
      },
      at: new Date(base + i),
    }));
    await ctx.db.insert(activity).values(oldRows);
    await ctx.db.update(agents).set({ briefSeenAt: new Date(base + 250) }).where(eq(agents.id, ctx.ceo.id));

    const unreadAt = new Date(now.getTime() - 1000);
    await recordUndeliveredMessage(ctx.db, {
      companyId: ctx.companyId,
      toAgentId: ctx.ceo.id,
      toName: ctx.ceo.name,
      fromAgentId: ctx.hatch.id,
      fromName: ctx.hatch.name,
      ticketId: blockedTicket.id,
      dropKind: "nudge_cap",
      dropReason: "hourly nudge cap (1/h)",
      reason: "nudge",
      text: "Unread question after 200 read rows",
      at: unreadAt,
    });

    await ctx.sweeps.run();
    const faults = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.question).toContain("Unread question after 200 read rows");
  });

  it("coalesces 25 refused nudges on one blocked ticket into one activity row, one fault card, and no wake storm or prompt crowding", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 1 })).statusCode).toBe(200);
    const blockedTicket = await mkTicket("Blocked on repeated question", { number: 108, assigneeAgentId: ctx.hatch.id, systemState: "blocked" });
    const otherTicket = await mkTicket("Second ticket not crowded out", { number: 109, assigneeAgentId: ctx.hatch.id, systemState: "in_progress" });
    const hatchRun = await mkRun(ctx.hatch.id, 0);
    const rackRun = await mkRun(ctx.rack.id, 0);

    // Exhaust the hourly cap with one nudge.
    expect((await ctx.scheduler.nudge({ runId: hatchRun, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: otherTicket.id, why: "Use cap" })).ok).toBe(true);

    // Fire 25 identical refused nudges from Hatch to CEO on the same blocked ticket.
    for (let i = 1; i <= 25; i++) {
      const res = await ctx.scheduler.nudge({
        runId: hatchRun,
        fromAgentId: ctx.hatch.id,
        to: ctx.ceo.name,
        ticketId: blockedTicket.id,
        why: "Retry: please confirm firewall rule",
      });
      expect(res.ok).toBe(false);
    }
    // Also a refused nudge from Rack on the same blocked ticket, and one from Hatch on another ticket.
    expect((await ctx.scheduler.nudge({ runId: rackRun, fromAgentId: ctx.rack.id, to: ctx.ceo.name, ticketId: blockedTicket.id, why: "Rack also waiting on firewall rule" })).ok).toBe(false);
    expect((await ctx.scheduler.nudge({ runId: hatchRun, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: otherTicket.id, why: "Separate question must not be crowded out" })).ok).toBe(false);

    // Hatch's 25 refused nudges on blockedTicket coalesced into a single activity row with repeatCount 25.
    const hatchBlockedRows = await ctx.db
      .select()
      .from(activity)
      .where(and(eq(activity.kind, "undelivered_message"), eq(activity.agentId, ctx.hatch.id), eq(activity.ticketId, blockedTicket.id)));
    expect(hatchBlockedRows).toHaveLength(1);
    expect((hatchBlockedRows[0]!.detail as { repeatCount?: number; text?: string }).repeatCount).toBe(25);
    expect((hatchBlockedRows[0]!.detail as { text?: string }).text).toBe("Retry: please confirm firewall rule");

    // Prompt window is not crowded out by the 25 repeats: CEO still sees both tickets.
    const promptLines = (
      await undeliveredPromptLines(ctx.db, { companyId: ctx.companyId, agentId: ctx.ceo.id, since: null, now: new Date(Date.now() + 1000) })
    ).join("\n");
    expect(promptLines).toContain("25 attempts");
    expect(promptLines).toContain("Separate question must not be crowded out");

    // One sweep raises exactly one stuck-work card for the blocked ticket (combining Hatch's 25 + Rack's 1).
    const wakesBeforeSweep = (await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id))).length;
    await ctx.sweeps.run();
    const faults = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.question).toContain("26 messages");
    const wakesAfterFirstSweep = (await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id))).length;
    expect(wakesAfterFirstSweep - wakesBeforeSweep).toBeLessThanOrEqual(1);

    // More refused nudges + another sweep still produce zero extra cards and zero extra wakes.
    for (let i = 26; i <= 30; i++) {
      await ctx.scheduler.nudge({ runId: hatchRun, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: blockedTicket.id, why: "Retry: please confirm firewall rule" });
    }
    await ctx.sweeps.run();
    const faultsAfterSecond = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faultsAfterSecond).toHaveLength(1);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ctx.ceo.id))).length).toBe(wakesAfterFirstSweep);
  });

  it("coalesces repeated chain-cut wakes on one blocked ticket into one activity row and one fault card", async () => {
    const blockedTicket = await mkTicket("Blocked on chain-cut wake", { number: 110, assigneeAgentId: ctx.hatch.id, systemState: "blocked" });
    const deepRun = await mkRun(ctx.hatch.id, 2);

    for (let i = 1; i <= 10; i++) {
      const w = await ctx.scheduler.wake({
        agentId: ctx.ceo.id,
        ticketId: blockedTicket.id,
        reason: "chased",
        causedByRunId: deepRun,
        note: "Chain-cut question",
      });
      expect(w.status).toBe("dropped");
    }

    const acts = await ctx.db
      .select()
      .from(activity)
      .where(and(eq(activity.kind, "undelivered_message"), eq(activity.ticketId, blockedTicket.id)));
    expect(acts).toHaveLength(1);
    expect((acts[0]!.detail as { repeatCount?: number }).repeatCount).toBe(10);

    await ctx.sweeps.run();
    const faults = await ctx.db
      .select()
      .from(decisions)
      .where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-undelivered-question'`);
    expect(faults).toHaveLength(1);
  });

  it("enforces the 10-minute per-pair cooldown before the hourly cap so pair spam writes no undelivered row", async () => {
    expect((await ctx.req("PATCH", `/api/companies/${ctx.companyId}`, { nudgesPerHour: 3 })).statusCode).toBe(200);
    const t = await mkTicket("Pair cooldown first", { number: 111, assigneeAgentId: ctx.hatch.id });
    const hatchRun = await mkRun(ctx.hatch.id, 0);

    for (let i = 1; i <= 3; i++) {
      expect((await ctx.scheduler.nudge({ runId: hatchRun, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: `Ping ${i}` })).ok).toBe(true);
    }
    const fourth = await ctx.scheduler.nudge({ runId: hatchRun, fromAgentId: ctx.hatch.id, to: ctx.ceo.name, ticketId: t.id, why: "Ping 4" });
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) expect(fourth.error).toContain("3 times in 10 minutes");

    const acts = await ctx.db.select().from(activity).where(eq(activity.kind, "undelivered_message"));
    expect(acts).toHaveLength(0);
  });
});
