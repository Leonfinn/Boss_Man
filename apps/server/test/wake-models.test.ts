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
import { activity, agents, ceoChapters, fundingSources, projects, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import type { RunnerCommand } from "@boss-man/shared";

let ctx: Awaited<ReturnType<typeof setup>>;
let shared: Awaited<ReturnType<typeof sharedDatabase>>;
const apps = appCache<Awaited<ReturnType<typeof buildApp>>>();
// The branch head each ticket's branch reports during a test (read when a stepped-down run starts and ends, BOS-3726).
const ticketHeads = new Map<string, string>();
// Errors the next branch-head reads should throw, in order, to imitate the real runner (no branch yet, read failure).
const ticketHeadFailures = new Map<string, string[]>();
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
  ticketHeads.clear();
  ticketHeadFailures.clear();
  const { db } = shared;
  const built = await apps.get("wake-models", () => buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", branchHead: async (ticketId) => {
    const queued = ticketHeadFailures.get(ticketId);
    if (queued?.length) throw new Error(queued.shift()!);
    return ticketHeads.get(ticketId) ?? null;
  } }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Wake Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  // A repo-backed project: commits are read from the injected branchHead reader in these tests.
  await db.update(projects).set({ repoUrl: "https://example.com/org/app.git" }).where(eq(projects.id, project.id));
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
  const ingestEnd = (runId: string, opts: { error?: string; stopReason?: string } = {}) =>
    built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: opts.stopReason ?? (opts.error ? null : "end_turn"), error: opts.error ?? null } });
  const endRun = (runId: string) => ingestEnd(runId);
  const endRunError = (runId: string, error: string) => ingestEnd(runId, { error });
  const setHead = (ticketId: string, head: string) => ticketHeads.set(ticketId, head);
  const failNextHead = (ticketId: string, message: string) => {
    const queued = ticketHeadFailures.get(ticketId) ?? [];
    queued.push(message);
    ticketHeadFailures.set(ticketId, queued);
  };
  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };
  return { ...built, db, release, cookie, req, company, project, worker: worker!, source: source!, commands, endRun, endRunError, setHead, failNextHead, tick };
}

/** A ready ticket assigned to the worker (or the given agent), with any wake its creation made cleared, so only the wake a test gives is queued. */
async function readyTicket(c: NonNullable<typeof ctx>, agentId = c.worker.id) {
  const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Look at this", assigneeAgentId: agentId })).json() as { id: string };
  await c.db.delete(wakes);
  c.commands.length = 0;
  return t;
}

const meta = (utilization: number) => ({ "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });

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
    // The branch is created from the ticket's base commit; the run commits past it.
    await ctx.db.update(tickets).set({ baseCommit: "base000" }).where(eq(tickets.id, t.id));
    // First stepped-down run.
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    const runId = ctx.commands[0]!.runId;
    // It left work beyond look-and-route: the ticket's branch moved while it ran (the runner reports the new head at run end).
    ctx.setHead(t.id, "abc123");
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ changedAnything: true, changeKind: "commit", steppedDown: true });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ progressHead: "abc123" });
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
    // Busiest first: the kind with runs comes before the kinds with none.
    expect(view.kinds[0]!.reason).toBe("check due");
  });

  it("lists the merge queue stall kind once under its current name, and an old saved choice follows it (BOS-4118)", async () => {
    ctx = await setup();
    await ctx.db.insert(settings).values({
      key: `wake_model:${ctx.company.id}`,
      value: { "merge line stalled": { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } },
    });
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; choice: { model: string } | null }> };
    const reasons = view.kinds.map((k) => k.reason);
    expect(reasons).toContain("merge queue stalled");
    expect(reasons).not.toContain("merge line stalled");
    expect(view.kinds.find((k) => k.reason === "merge queue stalled")!.choice).toMatchObject({ model: "haiku" });
  });
});

describe("the cheaper model follows the account holds (BOS-3726 round 2)", () => {
  async function rankedPair(c: NonNullable<typeof ctx>) {
    const a = c.source;
    await c.db.update(fundingSources).set({ fallbackRank: 1 }).where(eq(fundingSources.id, a.id));
    const sec = (await c.req("POST", "/api/secrets", { name: "Second login", kind: "claude_oauth_token", value: "sk-ant-oat01-abcdefghijklmnop" })).json().secret.id as string;
    const b = (await c.req("POST", "/api/funding-sources", { name: "Claude Max two", kind: "subscription", provider: "anthropic", fallbackRank: 2, secretId: sec })).json() as { id: string };
    return { a, b };
  }
  const quota = async (c: NonNullable<typeof ctx>, sourceId: string, utilization: number) => {
    await c.req("POST", "/api/quota-samples", { fundingSourceId: sourceId, claudeMeta: meta(utilization) });
  };

  it("with the chosen account full and another ranked account free, the step rotates to the free account", async () => {
    ctx = await setup();
    const { a, b } = await rankedPair(ctx);
    await quota(ctx, a.id, 0.97);
    await quota(ctx, b.id, 0.1);
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: a.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "haiku", fundingSourceId: b.id });
  });

  it("when the step's account is held, the run falls back to the agent's own free model and account", async () => {
    ctx = await setup();
    const [held] = await ctx.db.insert(fundingSources).values({ name: "Held plan", kind: "subscription", provider: "anthropic" }).returning();
    await quota(ctx, held!.id, 1);
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: held!.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "sonnet", fundingSourceId: ctx.source.id });
  });

  it("when the agent's own account is full and the step's account is free, the run starts on the step's account", async () => {
    ctx = await setup();
    const [free] = await ctx.db.insert(fundingSources).values({ name: "Free plan", kind: "subscription", provider: "anthropic" }).returning();
    await quota(ctx, ctx.source.id, 1);
    await quota(ctx, free!.id, 0.1);
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: free!.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "haiku", fundingSourceId: free!.id });
  });

  it("an agent on an Infinite model stepped to a normal one is held by the normal model's quota and stays on its own free model", async () => {
    ctx = await setup();
    const [synth] = await ctx.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [open] = await ctx.db.insert(agents).values({ companyId: ctx.company.id, name: "Free Dev", role: "worker", agentKind: "opencode", model: "synthetic/infinite:small:vision", fundingSourceId: synth!.id }).returning();
    await quota(ctx, synth!.id, 1);
    const saved = await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "synthetic/cheap", provider: "synthetic", fundingSourceId: synth!.id } });
    expect(saved.statusCode).toBe(200);
    const t = await readyTicket(ctx, open!.id);
    await ctx.scheduler.wake({ agentId: open!.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "synthetic/infinite:small:vision", fundingSourceId: synth!.id });
  });

  it("a stepped-down run on a wake that only names its ticket in its note records a commit and sends the next run to the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.db.update(tickets).set({ baseCommit: "base000" }).where(eq(tickets.id, t.id));
    const note = `Please look at "Look at this" (ticket ${t.id})`;
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "check due", note });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    const runId = ctx.commands[0]!.runId;
    expect((await ctx.db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({ ticketId: t.id, steppedDown: true });
    ctx.setHead(t.id, "def456");
    await ctx.endRun(runId);
    expect((await ctx.db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({ changedAnything: true, changeKind: "commit" });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "check due", note });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });

  it("a stepped-down run with no change reading yet sends the next run on its ticket to the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    await ctx.db.update(runs).set({ endedAt: new Date(), outcome: "end_turn", changedAnything: null }).where(eq(runs.id, ctx.commands[0]!.runId));
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });

  it("a stepped-down run that ended with a model error sends the next run on its ticket to the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    await ctx.endRunError(ctx.commands[0]!.runId, "There's an issue with the selected model (haiku). It may not exist or you may not have access to it.");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    await ctx.tick();
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });

  it("a CEO chapter being resumed keeps the agent's own model and its session", async () => {
    ctx = await setup();
    const [ceo] = await ctx.db.select().from(agents).where(eq(agents.role, "ceo"));
    await ctx.db.update(agents).set({ agentKind: "claude", model: "opus", fundingSourceId: ctx.source.id }).where(eq(agents.id, ceo!.id));
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: ceo!.id, ticketId: null, reason: "message", note: "hello" });
    await ctx.tick();
    expect(ctx.commands[0]).toMatchObject({ model: "opus" });
    await ctx.db.update(runs).set({ acpSessionId: "sess-1" }).where(eq(runs.id, ctx.commands[0]!.runId));
    await ctx.db.update(ceoChapters).set({ acpSessionId: "sess-1", contextUsed: 300_000, contextSize: 1_000_000 }).where(eq(ceoChapters.agentId, ceo!.id));
    await ctx.endRun(ctx.commands[0]!.runId);
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.db.delete(wakes);
    await ctx.scheduler.wake({ agentId: ceo!.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "opus", resumeSessionId: "sess-1" });
  });

  it("a stepped-down run resuming a ticket run does not reopen the other model's session", async () => {
    ctx = await setup();
    const t = await readyTicket(ctx);
    const [previous] = await ctx.db
      .insert(runs)
      .values({ companyId: ctx.company.id, agentId: ctx.worker.id, ticketId: t.id, fundingSourceId: ctx.source.id, model: "sonnet", acpSessionId: "sess-sonnet", startedAt: new Date(Date.now() - 120_000), endedAt: new Date(Date.now() - 60_000), outcome: "end_turn" })
      .returning();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due", resumeRunId: previous!.id });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    expect(ctx.commands[0]?.resumeSessionId).toBeUndefined();
  });

  it("shows a saved choice that no longer applies and why", async () => {
    ctx = await setup();
    const [gone] = await ctx.db.insert(fundingSources).values({ name: "Temp plan", kind: "subscription", provider: "anthropic" }).returning();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: gone!.id } });
    await ctx.db.delete(fundingSources).where(eq(fundingSources.id, gone!.id));
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; choice: unknown; choiceProblem: string | null }> };
    const due = view.kinds.find((k) => k.reason === "check due")!;
    expect(due.choice).not.toBeNull();
    expect(due.choiceProblem).toMatch(/funding source was removed/);
  });
});

describe("review round 3 fixes (BOS-3726)", () => {
  it("a look-only stepped-down run on a ticket with earlier commits is not recorded as a commit", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.db.update(tickets).set({ baseCommit: "base000" }).where(eq(tickets.id, t.id));
    ctx.setHead(t.id, "earlier-work");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    await ctx.endRun(ctx.commands[0]!.runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId));
    expect(ended).toMatchObject({ steppedDown: true, changedAnything: false, changeKind: null });
    const [ticket] = await ctx.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(ticket?.progressAt).toBeNull();
    // The next run on the ticket still gets the cheap model.
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "haiku" });
  });

  it("a look-only stepped-down run in a project with no repo is read as look-only", async () => {
    ctx = await setup();
    await ctx.db.update(projects).set({ repoUrl: null }).where(eq(projects.id, ctx.project.id));
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    ctx.setHead(t.id, "should-not-count");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRun(ctx.commands[0]!.runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId));
    expect(ended).toMatchObject({ steppedDown: true, changedAnything: false, changeKind: null });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "haiku" });
  });

  it("an interrupted Claude run with no model set reopens its session", async () => {
    ctx = await setup();
    const [open] = await ctx.db.insert(agents).values({ companyId: ctx.company.id, name: "Unpinned", role: "worker", agentKind: "claude", model: null, fundingSourceId: ctx.source.id }).returning();
    const t = await readyTicket(ctx, open!.id);
    const [previous] = await ctx.db
      .insert(runs)
      .values({ companyId: ctx.company.id, agentId: open!.id, ticketId: t.id, fundingSourceId: ctx.source.id, model: "default", acpSessionId: "sess-abc", startedAt: new Date(Date.now() - 120_000), endedAt: new Date(Date.now() - 60_000), outcome: "end_turn" })
      .returning();
    await ctx.scheduler.wake({ agentId: open!.id, ticketId: t.id, reason: "check due", resumeRunId: previous!.id });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]?.resumeSessionId).toBe("sess-abc");
  });

  it("a new CEO chapter never opens on a cheap wake model", async () => {
    ctx = await setup();
    const [ceo] = await ctx.db.select().from(agents).where(eq(agents.role, "ceo"));
    await ctx.db.update(agents).set({ agentKind: "claude", model: "opus", fundingSourceId: ctx.source.id }).where(eq(agents.id, ceo!.id));
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ceo!.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "opus" });
    expect(ctx.commands[0]?.resumeSessionId).toBeUndefined();
    const chapters = await ctx.db.select().from(ceoChapters).where(eq(ceoChapters.agentId, ceo!.id));
    expect(chapters).toHaveLength(1);
  });

  it("a failing cheap model stops being used on wakes with no ticket and the panel names the paused agent and time", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    expect((await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[0]!.runId)))[0]).toMatchObject({ stepModel: "haiku" });
    await ctx.endRunError(ctx.commands[0]!.runId, "There's an issue with the selected model (haiku). It may not exist or you may not have access to it.");
    for (let i = 1; i <= 2; i++) {
      ctx.commands.length = 0;
      await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: `look at this ${i}` });
      await ctx.tick();
      const mine = ctx.commands.find((c) => c.agentId === ctx.worker.id);
      expect(mine, `nudge ${i} started on the agent's own model`).toMatchObject({ model: "sonnet" });
      await ctx.endRun(mine!.runId);
    }
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; choiceProblem: string | null; choicePaused?: string | null }> };
    const row = view.kinds.find((k) => k.reason === "nudge")!;
    expect(row.choiceProblem).toBeNull();
    expect(row.choicePaused).toMatch(/last stepped-down run on this model failed/);
    expect(row.choicePaused).toContain("Dev");
    expect(row.choicePaused).toContain("UTC");
  });

  it("Run now does not start a stepped-down run on the step's used-up account while the agent's own has room", async () => {
    ctx = await setup();
    const [held] = await ctx.db.insert(fundingSources).values({ name: "Held plan", kind: "subscription", provider: "anthropic" }).returning();
    await ctx.db.update(fundingSources).set({ usedUpUntil: new Date(Date.now() + 3_600_000), usedUpSince: new Date(), usedUpResetKnown: true }).where(eq(fundingSources.id, held!.id));
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "woken by owner", choice: { model: "haiku", provider: "anthropic", fundingSourceId: held!.id } });
    const t = await readyTicket(ctx);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "woken by owner", priority: 5, note: "Run this now." });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "sonnet", fundingSourceId: ctx.source.id });
  });

  it("a stepped-down run can be the try of the step's used-up account, and one that is cut off gives the grown wait back (BOS-4630)", async () => {
    ctx = await setup();
    const HOUR = 3_600_000;
    const [held] = await ctx.db.insert(fundingSources).values({ name: "Held plan", kind: "subscription", provider: "anthropic" }).returning();
    const hold = async () => (await ctx.db.select().from(fundingSources).where(eq(fundingSources.id, held!.id)))[0]!;
    const from = Date.now();
    await ctx.db.update(fundingSources).set({ usedUpUntil: new Date(from - 60_000), usedUpSince: new Date(from - 16 * HOUR), usedUpResetKnown: false }).where(eq(fundingSources.id, held!.id));
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: held!.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const started = ctx.commands.find((c) => c.agentId === ctx.worker.id)!;
    expect(started).toMatchObject({ model: "haiku", fundingSourceId: held!.id });
    // Taking the try moves the next one 12 hours on, counted from the moment the run is recorded as started.
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, started.runId));
    expect((await hold()).usedUpUntil).toEqual(new Date(run!.startedAt.getTime() + 12 * HOUR));
    await ctx.runners.endRun(started.runId, "cancelled", new Date(from + HOUR));
    expect((await hold()).usedUpUntil).toEqual(new Date(from + 1.5 * HOUR));
  });
});

describe("review round 4 fixes (BOS-3726)", () => {
  const commandFor = (c: NonNullable<typeof ctx>, agentId: string) => c.commands.find((cmd) => cmd.agentId === agentId);

  it("a passing error does not pause the cheap model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const firstRun = commandFor(ctx, ctx.worker.id)!.runId;
    await ctx.endRunError(firstRun, "API Error: 529 overloaded_error");
    // The passing error's end hook queues and starts its own "resume" run on the agent's own model. Wait for it to
    // appear and end it, as run-error-retry.test.ts waits for the wake, so the nudge below does not race the resume.
    let resumed: string | undefined;
    for (let i = 0; i < 500 && !resumed; i++) {
      resumed = ctx.commands.find((cmd) => cmd.agentId === ctx.worker.id && cmd.runId !== firstRun)?.runId;
      if (!resumed) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(resumed, "the passing error's resume run started").toBeDefined();
    await ctx.endRun(resumed!);
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this again" });
    await ctx.tick();
    expect(commandFor(ctx, ctx.worker.id)).toMatchObject({ model: "haiku" });
  });

  it("an account limit error does not pause the cheap model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const runId = commandFor(ctx, ctx.worker.id)!.runId;
    // Record the account error directly so the account itself is not marked used up by the end event.
    await ctx.db.update(runs).set({ endedAt: new Date(), outcome: "error: You've hit your weekly limit. Your limit will reset later.", changedAnything: false }).where(eq(runs.id, runId));
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this again" });
    await ctx.tick();
    expect(commandFor(ctx, ctx.worker.id)).toMatchObject({ model: "haiku" });
  });

  it("a real model error pauses the choice only for the pause window, then one run tries it again", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const failedRunId = commandFor(ctx, ctx.worker.id)!.runId;
    await ctx.endRunError(failedRunId, "There's an issue with the selected model (haiku). It may not exist or you may not have access to it.");
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "during the pause" });
    await ctx.tick();
    const during = commandFor(ctx, ctx.worker.id);
    expect(during).toMatchObject({ model: "sonnet" });
    await ctx.endRun(during!.runId);
    // Age the failed cheap run past the pause window: the next wake tries the cheap model again.
    await ctx.db.update(runs).set({ endedAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(runs.id, failedRunId));
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "after the pause" });
    await ctx.tick();
    expect(commandFor(ctx, ctx.worker.id)).toMatchObject({ model: "haiku" });
  });

  it("saving the choice again tries it straight away", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRunError(commandFor(ctx, ctx.worker.id)!.runId, "There's an issue with the selected model (haiku). It may not exist or you may not have access to it.");
    ctx.commands.length = 0;
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.db.delete(wakes);
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "after saving again" });
    await ctx.tick();
    expect(commandFor(ctx, ctx.worker.id)).toMatchObject({ model: "haiku" });
  });

  it("a rewritten run model still matches the saved step model for the failure pause", async () => {
    ctx = await setup();
    const [synth] = await ctx.db.insert(fundingSources).values({ name: "Synthetic plan", kind: "subscription", provider: "synthetic" }).returning();
    const [open] = await ctx.db.insert(agents).values({ companyId: ctx.company.id, name: "Flex", role: "worker", agentKind: "opencode", model: "synthetic/infinite:small:vision", fundingSourceId: synth!.id }).returning();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "synthetic/cheap", provider: "synthetic", fundingSourceId: synth!.id } });
    await ctx.scheduler.wake({ agentId: open!.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const first = commandFor(ctx, open!.id)!;
    const runId = first.runId;
    expect(first).toMatchObject({ model: "synthetic/cheap" });
    // The runner reports the launched model it rewrote (OpenCode Infinite ids change), overwriting runs.model.
    await ctx.db.update(runs).set({ model: "hf/infinite:cheap" }).where(eq(runs.id, runId));
    await ctx.endRunError(runId, "There's an issue with the selected model (hf/infinite:cheap). It may not exist or you may not have access to it.");
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: open!.id, ticketId: null, reason: "nudge", note: "after the error" });
    await ctx.tick();
    expect(commandFor(ctx, open!.id)).toMatchObject({ model: "synthetic/infinite:small:vision" });
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; choicePaused?: string | null }> };
    expect(view.kinds.find((k) => k.reason === "nudge")?.choicePaused).toContain("Flex");
  });

  it("pausing the choice for one agent leaves other agents using it and names only the paused agent", async () => {
    ctx = await setup();
    const [other] = await ctx.db.insert(agents).values({ companyId: ctx.company.id, name: "Zed", role: "worker", agentKind: "claude", model: "sonnet", fundingSourceId: ctx.source.id }).returning();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "nudge", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: null, reason: "nudge", note: "look at this" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRunError(commandFor(ctx, ctx.worker.id)!.runId, "There's an issue with the selected model (haiku). It may not exist or you may not have access to it.");
    await ctx.db.delete(wakes);
    ctx.commands.length = 0;
    await ctx.scheduler.wake({ agentId: other!.id, ticketId: null, reason: "nudge", note: "look at this" });
    await ctx.tick();
    expect(commandFor(ctx, other!.id)).toMatchObject({ agentId: other!.id, model: "haiku" });
    const view = (await ctx.req("GET", `/api/companies/${ctx.company.id}/wake-models`)).json() as { kinds: Array<{ reason: string; choiceProblem: string | null; choicePaused?: string | null }> };
    const row = view.kinds.find((k) => k.reason === "nudge")!;
    expect(row.choiceProblem).toBeNull();
    expect(row.choicePaused).toContain("Dev");
    expect(row.choicePaused).not.toContain("Zed");
  });

  it("a run launched before the branch exists is look-only when the branch ends at the base commit", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.db.update(tickets).set({ baseCommit: "base000" }).where(eq(tickets.id, t.id));
    ctx.setHead(t.id, "base000");
    // The real runner throws when the ticket has no branch yet; the branch is created from baseCommit by the run.
    ctx.failNextHead(t.id, "That ticket has no workspace or branch on this runner.");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const runId = ctx.commands[0]!.runId;
    expect(ctx.commands[0]).toMatchObject({ model: "haiku" });
    expect((await ctx.db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({ steppedDown: true, startHead: "" });
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ steppedDown: true, changedAnything: false, changeKind: null });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]?.progressAt).toBeNull();
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "haiku" });
  });

  it("a run launched before the branch exists is a commit when the branch ends away from the base commit", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    await ctx.db.update(tickets).set({ baseCommit: "base000" }).where(eq(tickets.id, t.id));
    ctx.setHead(t.id, "new333");
    ctx.failNextHead(t.id, "That ticket has no workspace or branch on this runner.");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const runId = ctx.commands[0]!.runId;
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ steppedDown: true, changedAnything: true, changeKind: "commit" });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });

  it("a branch-head read error other than no-branch leaves the stepped-down run unread and the next run on the agent's own model", async () => {
    ctx = await setup();
    await ctx.req("PUT", `/api/companies/${ctx.company.id}/wake-models`, { kind: "check due", choice: { model: "haiku", provider: "anthropic", fundingSourceId: ctx.source.id } });
    const t = await readyTicket(ctx);
    ctx.failNextHead(t.id, "The runner connection closed before the branch head came back.");
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const runId = ctx.commands[0]!.runId;
    expect((await ctx.db.select().from(runs).where(eq(runs.id, runId)))[0]).toMatchObject({ steppedDown: true, startHead: "?" });
    await ctx.endRun(runId);
    const [ended] = await ctx.db.select().from(runs).where(eq(runs.id, runId));
    expect(ended).toMatchObject({ steppedDown: true, changedAnything: null, changeKind: null });
    await ctx.scheduler.wake({ agentId: ctx.worker.id, ticketId: t.id, reason: "check due" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[1]).toMatchObject({ model: "sonnet" });
  });
});
