// BOS-3726: a cheaper model per wake kind. With no setting every run uses the agent's own model (the default); a kind
// with a model set runs on it, and a different kind keeps the agent's model; a stepped-down run that then does real work
// on a ticket puts the next run on that ticket back on the agent's own model; and a model no funding source can pay for
// is refused. The setting lists each kind's look-only share and cost from BOS-3705's record.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { appCache, sharedDatabase } from "./helpers/shared-server.js";
import { activity, agents, fundingSources, runners, runs, tickets, wakes } from "../src/db/schema.js";
import type { RunnerCommand } from "@boss-man/shared";

let ctx: Awaited<ReturnType<typeof setup>>;
let shared: Awaited<ReturnType<typeof sharedDatabase>>;
const apps = appCache<Awaited<ReturnType<typeof buildApp>>>();
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterEach(() => ctx?.release());
afterAll(async () => {
  await apps.closeAll();
  await shared.close();
});

async function setup() {
  await shared.reset();
  const { db } = shared;
  const built = await apps.get("wake-models", () => buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Wake Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  const release = built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  // A worker that runs Claude Code on a Claude model, paid from a Claude account: the common case, and easy to step down
  // within one provider (sonnet to haiku), so the harness always fits and only the model changes.
  const [source] = await db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
  const [worker] = await db.insert(agents).values({ companyId: company.id, name: "Dev", role: "worker", agentKind: "claude", model: "sonnet", fundingSourceId: source!.id }).returning();
  let seq = 0;
  const endRun = (runId: string) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } });
  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };
  return { ...built, db, release, cookie, req, company, project, worker: worker!, source: source!, commands, endRun, tick };
}

/** A ready ticket assigned to the worker, with any wake its creation made cleared, so only the wake a test gives is queued. */
async function readyTicket(c: NonNullable<typeof ctx>) {
  const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Look at this", assigneeAgentId: c.worker.id })).json() as { id: string };
  await c.db.delete(wakes);
  c.commands.length = 0;
  return t;
}

describe("a model per wake kind (BOS-3726)", () => {
  it("with no setting, a queued run uses the agent's own model (the default)", async () => {
    ctx = await setup();
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    const res = await ctx.tick();
    expect(res).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ agentId: ctx.worker.id, model: "sonnet", fundingSourceId: ctx.source.id });
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId));
    expect(run).toMatchObject({ model: "sonnet", fundingSourceId: ctx.source.id, steppedDown: false });
    // No kind has a model chosen: the setting starts empty, so every run behaves exactly as before this change.
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ choice: unknown }> };
    expect(view.kinds.length).toBeGreaterThan(0);
    expect(view.kinds.every((k) => k.choice === null)).toBe(true);
  });

  it("a kind with a model set runs on it; a different kind keeps the agent's own model", async () => {
    ctx = await setup();
    const saved = await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    expect(saved.statusCode).toBe(200);
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    const [stepped] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId));
    expect(stepped).toMatchObject({ model: "haiku", steppedDown: true });
    // A nudge (a different kind) keeps the agent's own model.
    await ctx.endRun(ctx.commands[0]!.runId);
    const t2 = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t2.id, reason: "nudge" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "sonnet" });
    const [kept] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId));
    expect(kept).toMatchObject({ model: "sonnet", steppedDown: false });
  });

  it("after a stepped-down run does real work on a ticket, the next run on it uses the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    // First stepped-down run.
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    const runId = ctx.commands[0]!.runId;
    // It left work beyond look-and-route: a commit on the ticket's branch while it ran (change_kind "commit").
    await ctx.db.update(tickets).set({ progressHead: "abc123", progressAt: new Date() }).where(eq(tickets.id, t.id));
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ changedAnything: true, changeKind: "commit", steppedDown: true });
    // The next wake on the same ticket for the same agent uses the agent's own model.
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
    const [next] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[1]!.runId));
    expect(next).toMatchObject({ model: "sonnet", steppedDown: false });
    // That own-model run only looked; a later wake on the ticket can step down again (only the run right after the
    // stepped-down run that overstepped is sent back to the agent's own model).
    await ctx.endRun(ctx.commands[1]!.runId);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[2]).toMatchObject({ model: "haiku" });
  });

  it("a move to review by a stepped-down run sends the next run on that ticket back to the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    const runId = ctx.commands[0]!.runId;
    await ctx.db.insert(activity).values({ companyId: ctx.company.id, agentId: ctx.worker.id, ticketId: t.id, kind: "state", summary: "in_progress -> review", at: new Date() });
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ changedAnything: true, changeKind: "ticket_move", steppedDown: true });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });

  it("a model no funding source can pay for is refused", async () => {
    ctx = await setup();
    // A Synthetic model on a company whose only source is Claude: nothing can pay for it.
    const refused = await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "synthetic/cheap", provider: "synthetic", fundingSourceId: ctx.source.id } });
    expect(refused.statusCode).toBe(422);
    expect((refused.json() as { error: string }).error).toBe("wake_model");
    // And a funding source whose provider matches, but a model it doesn't serve, is refused too.
    const [synth] = await ctx.db.insert(fundingSources).values({ name: "Synthetic", kind: "subscription", provider: "synthetic" }).returning();
    const wrong = await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "sonnet", provider: "synthetic", fundingSourceId: synth!.id } });
    expect(wrong.statusCode).toBe(422);
    // A model the company's harness can't run (Claude Code can't run on an OpenAI source) is refused too.
    const [openai] = await ctx.db.insert(fundingSources).values({ name: "OpenAI", kind: "api_payg", provider: "openai" }).returning();
    const wrongHarness = await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "gpt-5", provider: "openai", fundingSourceId: openai!.id } });
    expect(wrongHarness.statusCode).toBe(422);
  });

  it("the setting lists each wake kind with its look-only share and cost over 7 days", async () => {
    ctx = await setup();
    // Two ended runs of one kind: one only looked (changed nothing or only a note), one did real work (a commit). The
    // share is the record's own look-only share (changedNothing over read), so it must read 50% here.
    const t = await readyTicket(ctx);
    for (let i = 0; i < 2; i++) {
      await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
      await ctx.tick();
      // Run 0 only posted a note (look-only); run 1 committed on the ticket's branch (real work).
      if (i === 1) await ctx.db.update(tickets).set({ progressHead: "abc123", progressAt: new Date() }).where(eq(tickets.id, t.id));
      await ctx.endRun(ctx.commands[i]!.runId);
    }
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; runs: number; lookOnly: number; lookOnlyShare: number | null; costMicros: number; looksLikeLookOnly: boolean }> };
    const due = view.kinds.find((k) => k.reason === "check due")!;
    expect(due.runs).toBe(2);
    expect(due.costMicros).toBeGreaterThanOrEqual(0);
    // One of the two only looked: the record's share is 0.5, and two runs are far too few to call it a look-only kind.
    expect(due.lookOnly).toBe(1);
    expect(due.lookOnlyShare).toBe(0.5);
    expect(due.looksLikeLookOnly).toBe(false);
    // A kind with no runs is still listed (so it can be set before it has history).
    expect(view.kinds.some((k) => k.runs === 0)).toBe(true);
  });
});
