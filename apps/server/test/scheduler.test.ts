import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { BUILT_IN_RULES, HOW_TO_WAIT, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { appCache, sharedDatabase } from "./helpers/shared-server.js";
import { activity, agents, decisions, fundingQuotaHolds, fundingSources, notifications, nudges, quotaSamples, runners, runTokens, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { hashToken } from "../src/auth.js";
import { CHECK_RESULT_REASON, isReplyLane, noCheckoutNote, type Limits } from "../src/services/scheduler.js";
import { WATCHDOG_REWAKE_REASON } from "../src/services/watchdog.js";

let ctx: Awaited<ReturnType<typeof setup>>;

// One database for the file, emptied before each test, and one app per set of limits (BOS-686). Every test
// makes its own company, owner, runner and agents; nothing a test made is left for the next one.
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

async function setup(limits: Partial<Limits> = {}) {
  await shared.reset();
  const { db } = shared;
  const built = await apps.get(JSON.stringify(limits), () => buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, ...limits }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  // A fake connected runner that records commands.
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  // Every command of any kind, for tests that check nothing was cancelled.
  const sent: RunnerCommand[] = [];
  let online = true;
  const release = built.runners.connect(reg.runnerId, (c) => {
    if (!online) return false;
    sent.push(c);
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  let seq = 0;
  const endRun = (runId: string) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } });
  const setOnline = (v: boolean) => (online = v);
  // Both production passes (BOS-414): the queue pass and the slower watch/monitor/quota pass.
  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };
  return { ...built, db, release, cookie, req, company, ceo, project, commands, sent, endRun, setOnline, tick };
}

const flush = () => new Promise((r) => setTimeout(r, 50));

describe("scheduler", () => {
  it("launches an assigned ticket with a prompt and a working MCP token, one run per agent at a time", async () => {
    ctx = await setup();
    const t1 = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Checkout error states", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Load test", assigneeAgentId: ctx.ceo.id });

    const first = await ctx.tick();
    expect(first).toMatchObject({ launched: 1, waiting: 1 });
    const cmd = ctx.commands[0]!;
    expect(cmd).toMatchObject({ agentId: ctx.ceo.id, agentKind: "claude", cwd: `/ws/${t1.id}` });
    expect(cmd.prompt).toContain("Checkout error states");
    expect(cmd.prompt).toContain("set_ticket_state");
    expect(cmd.prompt).toContain(HOW_TO_WAIT); // BOS-3713: how to wait is said once, in the starter rules every prompt carries
    expect(cmd.prompt).toMatch(/version 2\)[^\n]*Checkout error states/); // started by the launch, so the version it quotes is current (R81)
    expect(cmd.prompt).toContain("expected_version");
    expect(cmd.prompt).toContain("Every ticket_reply starts with 1 to 3 plain sentences");
    expect(cmd.prompt).toContain("Details:");
    // The built-in safety rules, though the company set no standing rules, and outside the untrusted brief (BOS-754).
    const rules = BUILT_IN_RULES.join("\n");
    expect(cmd.prompt).toContain(rules);
    expect(cmd.prompt.indexOf(rules)).toBeLessThan(cmd.prompt.indexOf("<untrusted"));
    const [tok] = await ctx.db.select().from(runTokens).where(eq(runTokens.tokenHash, hashToken(cmd.mcpToken)));
    expect(tok).toMatchObject({ runId: cmd.runId, agentId: ctx.ceo.id });
    // The ticket being worked on leaves the backlog; the one still waiting stays put.
    const board = (await ctx.req("GET", `/api/projects/${ctx.project.id}/board`)).json() as { columns: Array<{ systemState: string; tickets: Array<{ title: string }> }> };
    const lane = (state: string) => board.columns.find((c) => c.systemState === state)!.tickets.map((t) => t.title);
    expect(lane("in_progress")).toEqual(["Checkout error states"]);
    expect(lane("backlog")).toEqual(["Load test"]);
    // The runs list says why each run started.
    expect((await ctx.req("GET", "/api/runs")).json()).toEqual([expect.objectContaining({ id: cmd.runId, ticket: "Checkout error states", reason: "assigned", purpose: null })]);

    // The second ticket waits until the first run ends; the run's end triggers a pass.
    await ctx.endRun(cmd.runId);
    await flush();
    expect(ctx.commands).toHaveLength(2);
    expect(ctx.commands[1]!.prompt).toContain("Load test");
  });

  // BOS-4051: a ticket whose kept scratch the runner last measured over 5 GiB is told its size on its next run; a ticket under it is not.
  it("tells a run its scratched folder size when the runner last measured it over the ceiling, and nothing when it is under", async () => {
    ctx = await setup();
    // A repo project, so the ticket runs in a worktree and its kept scratch is on the runner.
    await ctx.req("PATCH", `/api/projects/${ctx.project.id}`, { repoUrl: "https://example.com/app.git" });
    const big = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "OpenCode soak", assigneeAgentId: ctx.ceo.id })).json() as { id: string };
    // The runner's last disk report: 6 GiB of kept scratch on that ticket, over the 5 GiB ceiling.
    const report = (ticketId: string, bytes: number, at = new Date()) => ctx.db.update(runners).set({ diskScratch: [{ ticketId, bytes }], diskCheckedAt: at }).where(eq(runners.companyId, ctx.company.id));
    await report(big.id, 6 * 1024 ** 3);
    await ctx.tick();
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.workspace?.ticketId).toBe(big.id);
    // The run's own prompt says the folder is over the ceiling, so its agent sees it and can clear what it no longer needs.
    expect(ctx.commands[0]!.prompt).toContain("Your kept scratch for this ticket (BOSSMAN_SCRATCH) was 6.0 GiB at the runner's last hourly check, over the 5.0 GiB it should stay under");
    expect(ctx.commands[0]!.prompt).toContain("Delete what you no longer need");
    expect(ctx.commands[0]!.prompt).toContain("a scratch folder left untouched for a week is still removed");
    await ctx.endRun(ctx.commands[0]!.runId);
    await flush();
    // A ticket under the ceiling is told nothing.
    const small = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Typo fix", assigneeAgentId: ctx.ceo.id })).json() as { id: string };
    await report(small.id, 1024 ** 3);
    await ctx.tick();
    const second = ctx.commands.find((c) => c.workspace?.ticketId === small.id)!;
    expect(second.prompt).not.toContain("Your kept scratch");
    await ctx.endRun(second.runId);
    await flush();
    // A report more than three days old says nothing about the folder now.
    const stale = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Old figures", assigneeAgentId: ctx.ceo.id })).json() as { id: string };
    await report(stale.id, 6 * 1024 ** 3, new Date(Date.now() - 4 * 86_400_000));
    await ctx.tick();
    expect(ctx.commands.find((c) => c.workspace?.ticketId === stale.id)!.prompt).not.toContain("Your kept scratch");
  });

  // BOS-4051: a run with no ticket keeps its scratch in its agent's own folder, so that agent is told when it is over the ceiling.
  it("tells a run with no ticket that its agent's own scratch folder is over the ceiling", async () => {
    ctx = await setup();
    await ctx.db.update(runners).set({ diskScratch: [{ ticketId: ctx.ceo.id, bytes: 6 * 1024 ** 3 }], diskCheckedAt: new Date() }).where(eq(runners.companyId, ctx.company.id));
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "woken by owner" });
    await ctx.scheduler.tick();
    expect(ctx.commands[0]!.scratchId).toBe(ctx.ceo.id);
    expect(ctx.commands[0]!.prompt).toContain("Your kept scratch for your runs with no ticket (BOSSMAN_SCRATCH) was 6.0 GiB");
  });

  it("records a run's tokens and says how it's paid for, so subscriptions show tokens (R67)", async () => {
    ctx = await setup();
    const source = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: source.id });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "woken by owner" });
    await ctx.scheduler.tick();
    const runId = ctx.commands[0]!.runId;
    const [runnerRow] = await ctx.db.select().from(runners);
    await ctx.runners.ingest(runnerRow!, {
      seq: 1,
      at: new Date().toISOString(),
      event: { type: "run.ended", runId, stopReason: "end_turn", error: null, usage: { inputTokens: 1_234_567, outputTokens: 45_600, cachedReadTokens: 900_000, cachedWriteTokens: 12_000 } },
    });
    const [row] = (await ctx.req("GET", "/api/runs/recent")).json() as Array<Record<string, unknown>>;
    expect(row).toMatchObject({ id: runId, inputTokens: 1_234_567, outputTokens: 45_600, cachedReadTokens: 900_000, cachedWriteTokens: 12_000, fundingKind: "subscription" });
  });

  it("respects the global and company kill switches", async () => {
    ctx = await setup();
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, {});
    // The owner's Settings switch and banner read the real hold (BOS-836): off before anyone set it, owner-only.
    expect((await ctx.req("GET", "/api/kill-switch")).json()).toEqual({ paused: false });
    expect((await ctx.app.inject({ method: "GET", url: "/api/kill-switch" })).statusCode).toBe(401);
    await ctx.req("POST", "/api/kill-switch", { paused: true });
    expect((await ctx.req("GET", "/api/kill-switch")).json()).toEqual({ paused: true });
    expect(await ctx.tick()).toMatchObject({ paused: true, launched: 0 });
    await ctx.req("POST", "/api/kill-switch", { paused: false });
    expect((await ctx.req("GET", "/api/kill-switch")).json()).toEqual({ paused: false });
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: true });
    expect(await ctx.tick()).toMatchObject({ launched: 0, waiting: 1 });
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: false });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
  });

  it("pausing or resuming a company leaves an activity line, and an unknown company is not found (BOS-2148)", async () => {
    ctx = await setup();
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: true });
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: false });
    const lines = (await ctx.db.select().from(activity).where(eq(activity.companyId, ctx.company.id))).map((a) => a.summary);
    expect(lines).toContain("Owner paused this company");
    expect(lines).toContain("Owner resumed this company");
    // Pausing twice still works (the second call is a no-op on the flag).
    expect((await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: true })).json()).toEqual({ paused: true });
    expect((await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: true })).json()).toEqual({ paused: true });
    const res = await ctx.req("POST", "/api/companies/00000000-0000-4000-8000-000000000001/pause", { paused: true });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
  });

  it("Stop all work (BOS-836): a fresh server starts work as today; the hold keeps a wake waiting without cancelling a run already going; Resume launches it", async () => {
    ctx = await setup();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json() as { id: string };
    // A fresh database: no hold row at all, so no banner, and a wake launches.
    expect((await ctx.req("GET", "/api/kill-switch")).json()).toEqual({ paused: false });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, {});
    expect(await ctx.tick()).toMatchObject({ paused: false, launched: 1 });
    const going = ctx.commands[0]!.runId;
    // The press: the same POST the Settings button sends.
    await ctx.req("POST", "/api/kill-switch", { paused: true });
    await ctx.req("POST", `/api/agents/${worker.id}/wake`, {});
    expect(await ctx.tick()).toMatchObject({ paused: true, launched: 0 });
    expect(await ctx.tick()).toMatchObject({ paused: true, launched: 0 });
    expect(ctx.commands).toHaveLength(1);
    const [waiting] = await ctx.db.select().from(wakes).where(eq(wakes.agentId, worker.id));
    expect(waiting!.status).toBe("queued");
    // The run already going is left alone: still open, and no cancel was sent.
    const [run] = await ctx.db.select().from(runs).where(eq(runs.id, going));
    expect(run!.endedAt).toBeNull();
    expect(ctx.sent.filter((c) => c.type === "run.cancel")).toEqual([]);
    // Resume: the banner's POST. The waiting wake launches on the next tick.
    await ctx.req("POST", "/api/kill-switch", { paused: false });
    expect(await ctx.tick()).toMatchObject({ paused: false, launched: 1 });
    expect(ctx.commands.map((c) => c.agentId)).toEqual([ctx.ceo.id, worker.id]);
  });

  it("waits while the runner is offline", async () => {
    ctx = await setup();
    ctx.setOnline(false);
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, {});
    await ctx.tick();
    const [w] = await ctx.db.select().from(wakes);
    expect(w).toMatchObject({ status: "queued", statusReason: "runner offline" });
    ctx.setOnline(true);
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
  });

  it("drops wake chains deeper than the limit and tells the owner", async () => {
    ctx = await setup({ maxDepth: 1, agent: 5 });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "start" });
    await ctx.scheduler.tick();
    const runA = ctx.commands[0]!.runId;
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "follow-up", causedByRunId: runA });
    await ctx.scheduler.tick();
    const runB = ctx.commands[1]!.runId;
    const dropped = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "again", causedByRunId: runB });
    expect(dropped).toMatchObject({ status: "dropped", causationDepth: 2 });
    const alerts = await ctx.db.select().from(decisions);
    expect(alerts[0]!.question).toMatch(/looks like a loop/);
  });

  it("limits how often an agent can wake itself", async () => {
    ctx = await setup({ selfWakesPer10Min: 2, maxDepth: 100, agent: 10 });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "start" });
    await ctx.scheduler.tick();
    const run = ctx.commands[0]!.runId;
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "self", causedByRunId: run }));
    expect(results.map((r) => r.status)).toEqual(["queued", "queued", "dropped"]);
  });

  it("a resume after a restart is not the agent waking itself, and the self-wake limit still catches a real loop (BOS-479)", async () => {
    ctx = await setup({ selfWakesPer10Min: 5, maxDepth: 100, agent: 10 });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "start" });
    await ctx.scheduler.tick();
    const run = ctx.commands[0]!.runId;
    for (let i = 0; i < 4; i++) expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "self", causedByRunId: run })).toMatchObject({ status: "queued" });
    // Two resumes from the restart: neither is dropped, and no "keeps waking itself" card is raised.
    for (let i = 0; i < 2; i++) expect(await ctx.recovery.onInterrupted(run)).toMatchObject({ status: expect.not.stringMatching(/dropped/) });
    expect((await ctx.db.select().from(decisions)).filter((d) => /keeps waking itself/.test(d.question))).toHaveLength(0);
    // Six real self-wakes in total are still stopped, with the alert.
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "self", causedByRunId: run })).toMatchObject({ status: "queued" });
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "self", causedByRunId: run })).toMatchObject({ status: "dropped" });
    expect((await ctx.db.select().from(decisions)).filter((d) => /keeps waking itself/.test(d.question))).toHaveLength(1);
  });

  it("a resume wake keeps the wake depth of the run it picks up (BOS-479)", async () => {
    ctx = await setup({ maxDepth: 100, agent: 10 });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "start" });
    await ctx.scheduler.tick();
    const runA = ctx.commands[0]!.runId;
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "follow-up", causedByRunId: runA });
    await ctx.endRun(runA);
    await ctx.scheduler.tick();
    const runB = ctx.commands[1]!.runId;
    const [parent] = await ctx.db.select().from(wakes).where(eq(wakes.runId, runB));
    expect(parent!.causationDepth).toBe(1);
    expect(await ctx.recovery.onInterrupted(runB)).toMatchObject({ causationDepth: 1 });
  });

  it("caps an agent's runs with no ticket, but never the owner's own (R68)", async () => {
    ctx = await setup();
    for (let i = 0; i < 6; i++) await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: `d${i}` });
    const seventh = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: "d6" });
    expect(seventh).toMatchObject({ status: "dropped", statusReason: "more than 6 wakes with no ticket in an hour" });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: "d7" });
    // The owner hears once, not for every dropped wake.
    const alerts = (await ctx.db.select().from(decisions)).filter((d) => /with no ticket/.test(d.question));
    expect(alerts).toHaveLength(1);
    // The owner's own wake and ticket work still go through.
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "woken by owner" })).toMatchObject({ status: "queued" });
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Real work" })).json();
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "assigned", ticketId: t.id })).toMatchObject({ status: "queued" });
  });

  it("never counts or drops the watchdog's sweep wake against the no-ticket limit", async () => {
    ctx = await setup();
    for (let i = 0; i < 6; i++) await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: `d${i}` });
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "watchdog", note: "sweep" })).toMatchObject({ status: "queued" });
    // The sweeps don't use up the agent's other no-ticket wakes either.
    const other = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: "d6" });
    expect(other).toMatchObject({ status: "dropped" });
  });

  it("never caps the CEO's 'decision' wakes (cards) at the no-ticket limit (BOS-272)", async () => {
    ctx = await setup();
    for (let i = 0; i < 6; i++) await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: `t${i}` });
    // Past the ticketless cap, a card for the CEO (a permission request or an alert) still queues;
    // on the old code it was dropped, so the card skipped the CEO and landed on the owner.
    const card = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "decision", priority: 3, note: "A decision is waiting for you." });
    expect(card).toMatchObject({ status: "queued" });
    // Card wakes don't use up the agent's other no-ticket wakes either way.
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "triage", note: "t6" })).toMatchObject({ status: "dropped" });
    expect(await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "decision", priority: 3, note: "Another card." })).toMatchObject({ status: "queued" });
  });

  it("defers when a pausing budget is exceeded, failing closed", async () => {
    ctx = await setup();
    const fs = (await ctx.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    await ctx.req("POST", "/api/budget-policies", { scopeKind: "company", scopeId: ctx.company.id, windowKind: "lifetime", limitUsd: 1, onLimit: "pause" });
    await ctx.req("POST", "/api/cost-events", { fundingSourceId: fs.id, companyId: ctx.company.id, costUsd: 2 });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, {});
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
    expect((await ctx.db.select().from(wakes))[0]).toMatchObject({ status: "deferred", statusReason: "budget limit reached" });
  });

  it("holds low-priority work while the subscription window is full, until it resets", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    const resets = Math.floor(Date.now() / 1000) + 3600;
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 1, resetsAt: resets } } } } });

    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 3 });
    expect(await ctx.tick()).toMatchObject({ launched: 1, deferred: 1 });
    const low = (await ctx.db.select().from(wakes)).find((w) => w.priority === 2)!;
    expect(low.status).toBe("deferred");
    expect(low.notBefore?.getTime()).toBe(resets * 1000);
  });

  // BOS-1409: a reading taken before its own reset says nothing about the window now, so a stale 100%
  // (Fable or any named limit) must not hold work; a fresh 100% still does.
  it("does not hold work on a reading taken before its reset", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    // Last week's 100% Fable reading: observed three days ago, for a window that has since reset.
    const day = 86_400_000;
    await ctx.db.insert(quotaSamples).values({ fundingSourceId: sub.id, window: "seven_day_overage_included", utilization: 1, resetsAt: new Date(Date.now() - day), observedAt: new Date(Date.now() - 3 * day) });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRun(ctx.commands[0]!.runId);

    // A fresh full reading of the same limit holds again.
    await ctx.db.insert(quotaSamples).values({ fundingSourceId: sub.id, window: "seven_day_overage_included", utilization: 1, resetsAt: new Date(Date.now() + 4 * day), observedAt: new Date() });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
  });

  // BOS-1916: a limit the account's latest report left out (an old full 5-hour reading) never holds; one it reports does.
  it("ignores an old reading of a limit the account no longer reports", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    const day = 86_400_000;
    const later = new Date(Date.now() + 3_600_000);
    // An hour ago the account reported a full 5-hour window; its latest report has only This week and Fable.
    await ctx.db.insert(quotaSamples).values({ fundingSourceId: sub.id, window: "five_hour", utilization: 1, resetsAt: later, observedAt: new Date(Date.now() - 3_600_000) });
    const now = new Date();
    await ctx.db.insert(quotaSamples).values([
      { fundingSourceId: sub.id, window: "seven_day", utilization: 0.3, resetsAt: new Date(Date.now() + 4 * day), observedAt: now },
      { fundingSourceId: sub.id, window: "seven_day_overage_included", utilization: 0.1, resetsAt: new Date(Date.now() + 4 * day), observedAt: now },
    ]);
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRun(ctx.commands[0]!.runId);

    // As soon as the account reports the 5-hour window again at 100%, it holds.
    await ctx.db.insert(quotaSamples).values({ fundingSourceId: sub.id, window: "five_hour", utilization: 1, resetsAt: later, observedAt: new Date(now.getTime() + 1000) });
    await ctx.db.insert(quotaSamples).values([
      { fundingSourceId: sub.id, window: "seven_day", utilization: 0.3, resetsAt: new Date(Date.now() + 4 * day), observedAt: new Date(now.getTime() + 1000) },
    ]);
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
  });

  it("runs an urgent ticket at 96% while routine work is held", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { status: "rejected", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
    const routine = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Routine work", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    expect(await ctx.tick()).toMatchObject({ launched: 1, deferred: 1 });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, urgent.id)))[0]!.systemState).toBe("in_progress");
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, routine.id)))[0]!.systemState).toBe("backlog");
  });

  it("holds routine priority-3 wakes (resume, check result) at the hold, but not a review request (BOS-1943)", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("PATCH", `/api/agents/${worker.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.99, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Routine work", assigneeAgentId: worker.id })).json();
    await ctx.scheduler.notify(worker.id, { ticketId: t.id, reason: "resume", priority: 3, note: "Pick up." });
    expect(await ctx.tick()).toMatchObject({ launched: 0 });
    const [held] = (await ctx.db.select().from(wakes)).filter((w) => w.ticketId === t.id);
    expect(held!.statusReason).toBe("subscription seven_day window nearly used up");
  });

  it("holds even an urgent ticket under the default pause once the window is at its limit", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { overageInUse: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, urgent.id)))[0]!.systemState).toBe("backlog");
  });

  it("lets routine work through windows the owner switched off, and past a raised threshold", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.85, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    // 85% is under the default 95%, so it runs.
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    // Raise nothing: switch the only window off and add a fresh full reading.
    await ctx.req("PATCH", `/api/funding-sources/${sub.id}`, { quotaDisabledWindows: ["seven_day"] });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
  });

  it("with extra usage set to urgent only, runs urgent work at 100% but holds routine work", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic", quotaOverage: "urgent" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { overageInUse: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
    const routine = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Routine work", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    expect(await ctx.tick()).toMatchObject({ launched: 1, deferred: 1 });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, urgent.id)))[0]!.systemState).toBe("in_progress");
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, routine.id)))[0]!.systemState).toBe("backlog");
  });

  it("keeps all work running when the owner allows extra usage for it", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic", quotaOverage: "all" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { overageInUse: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
  });

  it("releases a quota-held wake when a high-priority note joins it", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2, note: "routine" });
    await ctx.tick();
    const held = (await ctx.db.select().from(wakes))[0]!;
    expect(held.status).toBe("deferred");
    await ctx.scheduler.notify(ctx.ceo.id, { reason: held.reason, note: "Important", priority: 3 });
    const [released] = await ctx.db.select().from(wakes).where(eq(wakes.id, held.id));
    expect(released).toMatchObject({ status: "queued", statusReason: null });
  });

  it("tells the owner once when the hold starts and once when it lifts", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    const meta = (w: number) => ({ "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: w, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: meta(0.99) });
    await ctx.tick();
    expect((await ctx.db.select().from(notifications)).filter((n) => /Routine work paused/.test(n.title))).toHaveLength(1);
    // The funding page's history records the hold as open.
    expect((await ctx.db.select().from(fundingQuotaHolds)).map((h) => [h.window, h.endedAt])).toEqual([["seven_day", null]]);
    await new Promise((r) => setTimeout(r, 5));
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: meta(0.2) });
    await ctx.tick();
    expect((await ctx.db.select().from(notifications)).filter((n) => /running again/.test(n.title))).toHaveLength(1);
    expect((await ctx.db.select().from(fundingQuotaHolds))[0]!.endedAt).not.toBeNull();
  });

  it("says once that extra-usage credits are being used", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { overageInUse: true, unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.tick();
    await ctx.tick();
    expect((await ctx.db.select().from(notifications)).filter((n) => /credits are now being used/.test(n.title))).toHaveLength(1);
  });

  it("runs a held ticket now when the owner asks", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Held work", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.tick();
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("backlog");
    expect((await ctx.req("POST", `/api/tickets/${t.id}/run-now`)).json()).toEqual({ released: 1 });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("in_progress");
  });

  it("drops a wake that outlived its ticket, so a long hold can't replay an old nudge (BOS-256)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Finished long ago", assigneeAgentId: worker.id })).json();
    // It closed an hour ago; both wakes were queued before then, as a hold would leave them.
    const closedAt = new Date(Date.now() - 3_600_000);
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, t.id));
    // What a hold leaves behind: the ticket's own wake, a colleague's nudge on it, and a later one for another ticket.
    await ctx.db.delete(wakes);
    // Backdated, as a wake held overnight would be: the ticket was done after it was queued.
    const wokeAt = new Date(closedAt.getTime() - 20 * 3_600_000);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: t.id, reason: "woken by owner", priority: 3, note: "The owner moved this ticket to Ready.", createdAt: wokeAt });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: t.id, reason: "nudge", priority: 2, note: "A day-old nudge.", createdAt: wokeAt });
    const later = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Still wanted", assigneeAgentId: worker.id })).json();
    await ctx.db.delete(wakes).where(eq(wakes.ticketId, later.id));
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: later.id, reason: "woken by owner", priority: 3, note: "Carry on with this." });

    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 2 });
    const rows = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(rows.every((w) => w.status === "dropped")).toBe(true);
    expect([...new Set(rows.map((w) => w.statusReason))]).toEqual(["the ticket was already finished, so there was nothing to do"]);
    // Only the live ticket's run started: the finished one's agent wasn't woken for a replay.
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.prompt).toContain("Still wanted");
  });

  it("drops a wake for a ticket that was unassigned and parked in Backlog; it stays there and no run starts (BOS-1791)", async () => {
    ctx = await setup({ agent: 5 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Parked work", assigneeAgentId: a.id })).json();
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, reason: "assigned", priority: 2, note: "Queued before the park." });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, reason: "check due", priority: 2, note: "Queued before the park." });
    await ctx.db.update(tickets).set({ assigneeAgentId: null, systemState: "backlog" }).where(eq(tickets.id, t.id));

    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 2 });
    const rows = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(rows.every((w) => w.status === "dropped" && /parked or unassigned/.test(w.statusReason ?? ""))).toBe(true);
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("backlog");
    expect(ctx.commands).toHaveLength(0);
  });

  it("drops an old agent's wake once the ticket is reassigned to another agent (BOS-1791)", async () => {
    ctx = await setup({ agent: 5 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Handed over", assigneeAgentId: a.id })).json();
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, reason: "assigned", priority: 2, note: "For A." });
    await ctx.db.update(tickets).set({ assigneeAgentId: b.id }).where(eq(tickets.id, t.id));

    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 1 });
    const [w] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(w!.status).toBe("dropped");
    expect(w!.statusReason).toContain("another agent");
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("backlog");
    expect(ctx.commands).toHaveLength(0);
  });

  it("drops a queued watchdog re-wake once the ticket is in review, watching, done, backlog, unassigned or reassigned (BOS-4201)", async () => {
    ctx = await setup({ agent: 10 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const mk = async (title: string, state: typeof tickets.$inferInsert.systemState, assigneeAgentId: string | null, stateChangedAt?: Date) => {
      const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, assigneeAgentId: a.id })).json();
      await ctx.db.update(tickets).set({ systemState: state, assigneeAgentId, ...(stateChangedAt ? { stateChangedAt } : {}) }).where(eq(tickets.id, t.id));
      return t.id as string;
    };
    const closedAt = new Date(Date.now() - 60_000);
    const tReview = await mk("Already in review", "review", a.id);
    const tWatching = await mk("Already watching", "watching", a.id);
    const tDoneBefore = await mk("Done after wake", "done", a.id, closedAt);
    const tDoneRace = await mk("Done just before wake", "done", a.id, closedAt);
    const tBacklog = await mk("Parked in backlog", "backlog", a.id);
    const tUnassigned = await mk("Unassigned ready", "ready", null);
    const tReassigned = await mk("Reassigned blocked", "blocked", b.id);
    await ctx.db.delete(wakes);
    const queue = (ticketId: string, createdAt?: Date) =>
      ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId, reason: WATCHDOG_REWAKE_REASON, priority: 2, note: "This ticket is ready, no run started.", ...(createdAt ? { createdAt } : {}) });
    await queue(tReview);
    await queue(tWatching);
    await queue(tDoneBefore, new Date(closedAt.getTime() - 60_000));
    await queue(tDoneRace, new Date(closedAt.getTime() + 10_000));
    await queue(tBacklog);
    await queue(tUnassigned);
    await queue(tReassigned);

    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 7 });
    expect(ctx.commands).toHaveLength(0);
    const byTicket = new Map((await ctx.db.select().from(wakes)).map((w) => [w.ticketId, w]));
    expect(byTicket.get(tReview)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already in review") });
    expect(byTicket.get(tWatching)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already in watching") });
    expect(byTicket.get(tDoneBefore)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already finished") });
    expect(byTicket.get(tDoneRace)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already finished") });
    expect(byTicket.get(tBacklog)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("parked or unassigned") });
    expect(byTicket.get(tUnassigned)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("parked or unassigned") });
    expect(byTicket.get(tReassigned)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("another agent") });
    const droppedActivity = await ctx.db.select().from(activity).where(eq(activity.kind, "wake_dropped"));
    expect(droppedActivity.map((row) => row.ticketId).sort()).toEqual([tReview, tWatching, tDoneBefore, tDoneRace, tBacklog, tUnassigned, tReassigned].sort());
  });

  it("still launches a queued watchdog re-wake while the ticket is ready, in_progress or blocked for its assignee (BOS-4201)", async () => {
    ctx = await setup({ agent: 5, company: 5, instance: 10 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const c = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer C" })).json();
    const mk = async (title: string, state: typeof tickets.$inferInsert.systemState, agentId: string) => {
      const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, assigneeAgentId: agentId })).json();
      await ctx.db.update(tickets).set({ systemState: state }).where(eq(tickets.id, t.id));
      return t.id as string;
    };
    const tReady = await mk("Still ready", "ready", a.id);
    const tInProgress = await mk("Still in progress", "in_progress", b.id);
    const tBlocked = await mk("Still blocked", "blocked", c.id);
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values([
      { companyId: ctx.company.id, agentId: a.id, ticketId: tReady, reason: WATCHDOG_REWAKE_REASON, priority: 2, note: "Watchdog waking you to start it." },
      { companyId: ctx.company.id, agentId: b.id, ticketId: tInProgress, reason: WATCHDOG_REWAKE_REASON, priority: 2, note: "Watchdog waking you to carry on." },
      { companyId: ctx.company.id, agentId: c.id, ticketId: tBlocked, reason: WATCHDOG_REWAKE_REASON, priority: 2, note: "Watchdog nudging stale blocked." },
    ]);

    expect(await ctx.tick()).toMatchObject({ launched: 3, dropped: 0 });
    expect(ctx.commands.map((cmd) => cmd.agentId).sort()).toEqual([a.id, b.id, c.id].sort());
    const launched = await ctx.db.select().from(wakes);
    expect(launched.filter((w) => w.status === "launched").map((w) => w.ticketId).sort()).toEqual([tReady, tInProgress, tBlocked].sort());
  });

  it("drops a stale check_result wake queued at or before moving to review or watching, and logs it (BOS-4204)", async () => {
    ctx = await setup({ agent: 10 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const mk = async (title: string, state: typeof tickets.$inferInsert.systemState, stateChangedAt: Date) => {
      const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, assigneeAgentId: a.id })).json();
      await ctx.db.update(tickets).set({ systemState: state, stateChangedAt }).where(eq(tickets.id, t.id));
      return t.id as string;
    };
    const movedAt = new Date(Date.now() - 60_000);
    const tReviewBefore = await mk("Back in review after old CI bounce", "review", movedAt);
    const tReviewExact = await mk("Moved to review at same timestamp", "review", movedAt);
    const tWatchingBefore = await mk("Already watching after old check", "watching", movedAt);
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values([
      { companyId: ctx.company.id, agentId: a.id, ticketId: tReviewBefore, reason: CHECK_RESULT_REASON, priority: 2, note: "GitHub CI failed. It is back in In progress.", createdAt: new Date(movedAt.getTime() - 120_000) },
      { companyId: ctx.company.id, agentId: a.id, ticketId: tReviewExact, reason: CHECK_RESULT_REASON, priority: 2, note: "Quick check failed.", createdAt: movedAt },
      { companyId: ctx.company.id, agentId: a.id, ticketId: tWatchingBefore, reason: CHECK_RESULT_REASON, priority: 2, note: "Old check result.", createdAt: new Date(movedAt.getTime() - 30_000) },
    ]);

    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 3 });
    expect(ctx.commands).toHaveLength(0);
    const byTicket = new Map((await ctx.db.select().from(wakes)).map((w) => [w.ticketId, w]));
    expect(byTicket.get(tReviewBefore)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already in review") });
    expect(byTicket.get(tReviewExact)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already in review") });
    expect(byTicket.get(tWatchingBefore)).toMatchObject({ status: "dropped", statusReason: expect.stringContaining("already in watching") });
    const droppedActivity = await ctx.db.select().from(activity).where(eq(activity.kind, "wake_dropped"));
    expect(droppedActivity.map((row) => row.ticketId).sort()).toEqual([tReviewBefore, tReviewExact, tWatchingBefore].sort());
  });

  it("still launches a fresh check_result wake created after moving to review, and check_result wakes on working states (BOS-4204)", async () => {
    ctx = await setup({ agent: 5, company: 5, instance: 10 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const c = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Reviewer C" })).json();
    const movedAt = new Date(Date.now() - 60_000);
    const mk = async (title: string, state: typeof tickets.$inferInsert.systemState, assigneeAgentId: string) => {
      const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, assigneeAgentId })).json();
      await ctx.db.update(tickets).set({ systemState: state, stateChangedAt: movedAt }).where(eq(tickets.id, t.id));
      return t.id as string;
    };
    const tInProgress = await mk("Still in progress", "in_progress", a.id);
    const tBlocked = await mk("Still blocked", "blocked", b.id);
    const tReviewFresh = await mk("Check requested in review", "review", a.id);
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values([
      { companyId: ctx.company.id, agentId: a.id, ticketId: tInProgress, reason: CHECK_RESULT_REASON, priority: 2, note: "CI failed.", createdAt: new Date(movedAt.getTime() - 10_000) },
      { companyId: ctx.company.id, agentId: b.id, ticketId: tBlocked, reason: CHECK_RESULT_REASON, priority: 2, note: "Check passed.", createdAt: new Date(movedAt.getTime() - 10_000) },
      { companyId: ctx.company.id, agentId: c.id, ticketId: tReviewFresh, reason: CHECK_RESULT_REASON, priority: 2, note: "Reviewer check passed.", createdAt: new Date(movedAt.getTime() + 10_000) },
    ]);

    expect(await ctx.tick()).toMatchObject({ launched: 3, dropped: 0 });
    expect(ctx.commands.map((cmd) => cmd.agentId).sort()).toEqual([a.id, b.id, c.id].sort());
    const launched = await ctx.db.select().from(wakes);
    expect(launched.filter((w) => w.status === "launched").map((w) => w.ticketId).sort()).toEqual([tInProgress, tBlocked, tReviewFresh].sort());
  });

  it("a nudge about a reassigned ticket never wakes the old assignee: refused when sent, dropped when queued, and the booked check is cleared (BOS-2309)", async () => {
    ctx = await setup({ agent: 5 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Handed over mid-way", assigneeAgentId: a.id })).json();
    // A has worked the ticket, and booked a check on it.
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, startedAt: new Date(Date.now() - 3_600_000), endedAt: new Date(Date.now() - 3_000_000) });
    await ctx.db.update(tickets).set({ systemState: "in_progress", monitorAt: new Date(Date.now() + 3_600_000), monitorNote: "A's own wait" }).where(eq(tickets.id, t.id));
    await ctx.db.delete(wakes);
    // A was woken as the assignee (a launched "assigned" wake is the record that A held it).
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, reason: "assigned", status: "launched", priority: 2 });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: a.id, ticketId: t.id, reason: "nudge", priority: 2, note: "Queued before the hand-over." });
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { assigneeAgentId: b.id });
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.monitorAt).toBeNull();

    // Sent now: refused, and the sender is told who holds it.
    const sent = await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: a.id, ticketId: t.id, why: "Status?" });
    expect(sent).toMatchObject({ ok: false });
    expect(sent.ok === false && sent.error).toContain("Engineer B");
    // The new assignee is reachable.
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: b.id, ticketId: t.id, why: "Status?" })).toMatchObject({ ok: true });

    // Queued earlier: dropped, so A starts no run.
    const before = ctx.commands.length;
    await ctx.tick();
    const [w] = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.agentId, a.id), eq(wakes.reason, "nudge")));
    expect(w!.status).toBe("dropped");
    expect(w!.statusReason).toContain("Engineer B");
    expect(ctx.commands.slice(before).every((c) => !/Queued before the hand-over/.test(c.prompt))).toBe(true);
  });

  it("a nudge about a follow-up ticket still reaches the CEO or a manager who held it first, and the assignee can nudge anyone (BOS-3429)", async () => {
    ctx = await setup({ agent: 5 });
    const a = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer A" })).json();
    const b = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer B" })).json();
    const lead = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Team Lead" })).json();
    await ctx.db.update(agents).set({ role: "manager" }).where(eq(agents.id, lead.id));
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Follow-up that came to the CEO first", assigneeAgentId: a.id })).json();
    await ctx.db.delete(wakes);
    // The CEO and the manager were woken as its assignee before it was handed to A; so was B (an engineer who held it and lost it).
    for (const id of [ctx.ceo.id, lead.id, b.id]) await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: id, ticketId: t.id, reason: "assigned", status: "launched", priority: 2 });
    // A, the current assignee, reaches the CEO and the manager (before the fix: refused, "no longer holds this ticket").
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: a.id, to: ctx.ceo.id, ticketId: t.id, why: "Need a criteria edit only you can make." })).toMatchObject({ ok: true });
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: a.id, to: lead.id, ticketId: t.id, why: "Need a hand." })).toMatchObject({ ok: true });
    // A third colleague (not the assignee) still reaches the CEO, because the CEO is never a former holder.
    const c = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer C" })).json();
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: c.id, to: ctx.ceo.id, ticketId: t.id, why: "Status?" })).toMatchObject({ ok: true });
    // A queued nudge to the CEO is not dropped as "given to someone else" either.
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: t.id, reason: "assigned", status: "launched", priority: 2 });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: t.id, reason: "nudge", priority: 2, note: "Criteria edit please." });
    await ctx.tick();
    const [queued] = await ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ctx.ceo.id), eq(wakes.reason, "nudge")));
    expect(queued!.status).not.toBe("dropped");
    // An engineer who held it and lost it is still not nudged by a bystander...
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: b.id, ticketId: t.id, reason: "assigned", status: "launched", priority: 2 });
    const refused = await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: c.id, to: b.id, ticketId: t.id, why: "Status?" });
    expect(refused).toMatchObject({ ok: false });
    // ...but the current assignee may nudge them.
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: a.id, to: b.id, ticketId: t.id, why: "What did you try?" })).toMatchObject({ ok: true });
  });

  it("drops a ticketless nudge that waited over two hours, but starts a fresh one (BOS-1136)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, reason: "nudge", priority: 2, note: "Carry on with the thing.", createdAt: new Date(Date.now() - 16 * 3_600_000) });
    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 1 });
    const [old] = await ctx.db.select().from(wakes);
    expect(old!.status).toBe("dropped");
    expect(old!.statusReason).toContain("out of date");
    expect(ctx.commands).toHaveLength(0);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, reason: "nudge", priority: 2, note: "Carry on with the thing." });
    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 0 });
  });

  it("drops a ticketless nudge whose named tickets all finished after it was sent, by BOS-ref (BOS-1136, BOS-2356)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const a = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Done one" })).json();
    const b = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Open one" })).json();
    await ctx.req("PATCH", `/api/tickets/${a.id}`, { state: "done" });
    await ctx.req("PATCH", `/api/companies/${ctx.company.id}`, { ticketPrefix: "TST" });
    const ref = (t: { number: number }) => `TST-${t.number}`;
    await ctx.db.delete(wakes);
    // Queued a minute before the ticket closed (stateChangedAt is "now"), as a nudge held behind a busy queue would be.
    const sentBefore = new Date(Date.now() - 60_000);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, reason: "nudge", priority: 2, note: `carry on with ${ref(a)}`, createdAt: sentBefore });
    expect(await ctx.tick()).toMatchObject({ launched: 0, dropped: 1 });
    expect((await ctx.db.select().from(wakes))[0]!.statusReason).toBe("every ticket it named was finished after it was sent");
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, reason: "nudge", priority: 2, note: `carry on with ${ref(a)} then ${ref(b)}`, createdAt: sentBefore });
    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 0 });
  });

  it("delivers a ticketless nudge that names a ticket finished before it was sent (BOS-2356)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const a = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Done one" })).json();
    await ctx.req("PATCH", `/api/tickets/${a.id}`, { state: "done" });
    // Closed an hour ago: the nudge below is about the finished work (a follow-up), not a replay of it.
    await ctx.db.update(tickets).set({ stateChangedAt: new Date(Date.now() - 3_600_000) }).where(eq(tickets.id, a.id));
    await ctx.req("PATCH", `/api/companies/${ctx.company.id}`, { ticketPrefix: "TST" });
    await ctx.db.delete(wakes);
    // Both ways a note names a ticket: by reference and by id.
    const sent = await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: worker.id, why: `TST-${a.number} (${a.id}) is done; please check what it left` });
    expect(sent).toMatchObject({ ok: true });
    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 0 });
    expect(ctx.commands.at(-1)!.prompt).toContain("please check what it left");
    // Delivered, so the sender hears nothing.
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"))).toHaveLength(0);
  });

  it("tells the sender once, with the reason, when a ticketless nudge is dropped (BOS-2356)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const a = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Open then done" })).json();
    await ctx.req("PATCH", `/api/companies/${ctx.company.id}`, { ticketPrefix: "TST" });
    await ctx.db.delete(wakes);
    const sent = await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: worker.id, why: `please finish TST-${a.number}` });
    expect(sent).toMatchObject({ ok: true });
    const [nudgeWake] = await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge"));
    // It was sent a minute ago and the ticket finished after that, before the nudge could start.
    await ctx.db.update(wakes).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(wakes.id, nudgeWake!.id));
    await ctx.db.update(tickets).set({ systemState: "done", stateChangedAt: new Date() }).where(eq(tickets.id, a.id));
    const before = ctx.commands.length;
    await ctx.tick();
    const [dropped] = await ctx.db.select().from(wakes).where(eq(wakes.id, nudgeWake!.id));
    expect(dropped!.status).toBe("dropped");
    // The worker was not started for it.
    expect(ctx.commands.slice(before).every((c) => !c.prompt.includes(`please finish TST-${a.number}`))).toBe(true);
    // The sender got one notice, ticketless, naming the colleague, the reason and what was sent.
    const notices = await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.agentId).toBe(ctx.ceo.id);
    expect(notices[0]!.ticketId).toBeNull();
    expect(notices[0]!.note).toContain("Your nudge to Engineer was not delivered: every ticket it named was finished after it was sent");
    expect(notices[0]!.note).toContain(`please finish TST-${a.number}`);
    // Another pass adds nothing: one notice per dropped nudge.
    await ctx.tick();
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"))).toHaveLength(1);
    // The notice is not a nudge: it has no nudge record, so dropping it (here as the owner's stop would) tells nobody again.
    expect(await ctx.db.select().from(nudges).where(eq(nudges.wakeId, notices[0]!.id))).toHaveLength(0);
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "test drop" }).where(eq(wakes.id, notices[0]!.id));
    await ctx.scheduler.nudgesDropped([notices[0]!.id], "test drop");
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"))).toHaveLength(1);
  });

  it("tells the sender when a nudge on a ticket is dropped because the ticket finished after it was sent (BOS-2356)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Closing soon" })).json();
    await ctx.req("PATCH", `/api/companies/${ctx.company.id}`, { ticketPrefix: "TST" });
    await ctx.db.delete(wakes);
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: worker.id, ticketId: t.id, why: "Can you look at this?" })).toMatchObject({ ok: true });
    const [nudgeWake] = await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge"));
    await ctx.db.update(wakes).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(wakes.id, nudgeWake!.id));
    await ctx.db.update(tickets).set({ systemState: "done", stateChangedAt: new Date() }).where(eq(tickets.id, t.id));
    await ctx.tick();
    expect((await ctx.db.select().from(wakes).where(eq(wakes.id, nudgeWake!.id)))[0]!.status).toBe("dropped");
    const notices = await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.agentId).toBe(ctx.ceo.id);
    // It names the ticket and the reason.
    expect(notices[0]!.note).toContain(`about TST-${t.number} "Closing soon" was not delivered: the ticket it was about was finished after you sent it`);
  });

  it("tells the sender when the owner parks the ticket a waiting nudge was about (BOS-2356)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Parked by the owner" })).json();
    await ctx.db.delete(wakes);
    expect(await ctx.scheduler.nudge({ runId: randomUUID(), fromAgentId: ctx.ceo.id, to: worker.id, ticketId: t.id, why: "Status?" })).toMatchObject({ ok: true });
    expect((await ctx.req("POST", `/api/tickets/${t.id}/state`, { state: "backlog" })).statusCode).toBe(200);
    expect((await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge")))[0]!.status).toBe("dropped");
    const notices = await ctx.db.select().from(wakes).where(eq(wakes.reason, "nudge dropped"));
    expect(notices.map((n) => n.agentId)).toEqual([ctx.ceo.id]);
    expect(notices[0]!.note).toContain("the owner moved the ticket it was about to");
  });

  it("holds a ticketless nudge while the agent's own ticket waits to start (BOS-1136)", async () => {
    ctx = await setup({ agent: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Assigned work", assigneeAgentId: worker.id })).json();
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, reason: "nudge", priority: 3, note: "Look at something." });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: t.id, reason: "woken by owner", priority: 2, note: "Start." });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.prompt).toContain("Assigned work");
  });

  it("picks a waiting check result for the agent's own in-progress ticket before an older 'assigned' wake for a new ticket (BOS-1555)", async () => {
    ctx = await setup({ agent: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const mine = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Finished work" })).json();
    const next = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "New work" })).json();
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, mine.id));
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "ready" }).where(eq(tickets.id, next.id));
    await ctx.db.delete(wakes);
    // The new-ticket wake is older and ranks the same, so the old order started it first.
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: next.id, reason: "assigned", priority: 2, createdAt: new Date(Date.now() - 60_000) });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: mine.id, reason: "check_result", priority: 2, note: "Quick check passed." });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]!.prompt).toContain("Finished work");
    const held = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, next.id));
    expect(held[0]!.status).toBe("queued");
  });

  it("holds a wake for a new ticket while the agent's check result waits for a slot, and starts it once the result has started (BOS-1555)", async () => {
    ctx = await setup({ agent: 5, company: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const mine = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Finished work" })).json();
    const next = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "New work" })).json();
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, mine.id));
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "ready" }).where(eq(tickets.id, next.id));
    await ctx.db.delete(wakes);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: next.id, reason: "assigned", priority: 3, createdAt: new Date(Date.now() - 60_000) });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: mine.id, reason: "check_result", priority: 2, note: "Quick check passed." });
    await ctx.tick();
    // One slot for the company: only the result started, the new ticket waits.
    expect(ctx.commands).toHaveLength(1);
    const [result] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, mine.id));
    const [newWake] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, next.id));
    expect(result!.runId).not.toBeNull();
    expect(newWake!.runId).toBeNull();
  });

  // BOS-2780: the 26-27 Nov lane case. Basil's run stayed open on a ticket already in review, so his Ready ticket never started.
  describe("an idle run on a finished ticket holds the agent's slot (BOS-2780)", () => {
    async function laneCase() {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Basil" })).json();
      const old = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Old tests ticket" })).json();
      const next = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Next tests ticket" })).json();
      await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, old.id));
      await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "ready" }).where(eq(tickets.id, next.id));
      await ctx.db.delete(wakes);
      await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: old.id, reason: "assigned", priority: 2 });
      await ctx.tick();
      expect(ctx.commands).toHaveLength(1);
      const oldRunId = ctx.commands[0]!.runId;
      return { worker, old, next, oldRunId };
    }
    const nudgeAbout = (c: Awaited<ReturnType<typeof laneCase>>) => ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: c.worker.id, ticketId: c.next.id, reason: "nudge", priority: 2, note: "Ready, no run started" });
    const cancels = () => ctx.sent.filter((c) => c.type === "run.cancel");

    it("ends a run whose ticket sat in review, so the Ready ticket's wake starts on that ticket", async () => {
      const c = await laneCase();
      await ctx.db.update(tickets).set({ systemState: "review", stateChangedAt: new Date(Date.now() - 3_600_000) }).where(eq(tickets.id, c.old.id));
      await nudgeAbout(c);
      await ctx.tick();
      expect(cancels()).toEqual([expect.objectContaining({ runId: c.oldRunId })]);
      expect(ctx.commands).toHaveLength(1); // still the old run, until the runner confirms it ended
      await ctx.endRun(c.oldRunId);
      await ctx.tick();
      expect(ctx.commands).toHaveLength(2);
      expect(ctx.commands[1]!.prompt).toContain("Next tests ticket");
      const [run] = await ctx.db.select().from(runs).where(eq(runs.id, ctx.commands[1]!.runId));
      expect(run!.ticketId).toBe(c.next.id);
    });

    it("leaves a run alone while its ticket only just went to review", async () => {
      const c = await laneCase();
      await ctx.db.update(tickets).set({ systemState: "review", stateChangedAt: new Date() }).where(eq(tickets.id, c.old.id));
      await nudgeAbout(c);
      await ctx.tick();
      expect(cancels()).toHaveLength(0);
    });

    it("leaves a run alone while its ticket is still in progress", async () => {
      const c = await laneCase();
      await ctx.db.update(tickets).set({ stateChangedAt: new Date(Date.now() - 3_600_000) }).where(eq(tickets.id, c.old.id));
      await nudgeAbout(c);
      await ctx.tick();
      expect(cancels()).toHaveLength(0);
    });

    it("leaves a run alone when its ticket has a wake of its own waiting", async () => {
      const c = await laneCase();
      await ctx.db.update(tickets).set({ systemState: "review", stateChangedAt: new Date(Date.now() - 3_600_000) }).where(eq(tickets.id, c.old.id));
      await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: c.worker.id, ticketId: c.old.id, reason: "check_result", priority: 2 });
      await nudgeAbout(c);
      await ctx.tick();
      expect(cancels()).toHaveLength(0);
    });
  });

  it("drops older unstarted wakes for the same ticket and reason, keeping the newest (BOS-1555)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const mine = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Finished work" })).json();
    await ctx.db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "in_progress" }).where(eq(tickets.id, mine.id));
    await ctx.db.delete(wakes);
    for (const [i, note] of ["first", "second", "third"].entries()) {
      await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: mine.id, reason: "checking an old card", priority: 2, note, createdAt: new Date(Date.now() - (3 - i) * 60_000) });
    }
    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 2 });
    expect(ctx.commands[0]!.prompt).toContain("third");
    const dropped = await ctx.db.select().from(wakes).where(eq(wakes.status, "dropped"));
    expect(dropped).toHaveLength(2);
  });

  it("drops a replay for a closed ticket, but still starts a nudge sent after it closed (BOS-256)", async () => {
    ctx = await setup({ agent: 5 });
    // A ticket the owner reopened after it closed, then closed once more: it is done, and the reopen
    // moved its state clock past its later activity, so a wake held through the hold is a replay again.
    const reopened = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Reopened then closed", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${reopened.id}`, { state: "done" });
    // A ticket that is done but was nudged after it closed: that nudge is something new, so its wake
    // has real work to do and must start even though the ticket is closed.
    const nudgedAfter = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "A nudge came in", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${nudgedAfter.id}`, { state: "done" });
    await ctx.db.delete(wakes);
    const closedAt = new Date(Date.now() - 3_600_000);
    // Both closed an hour ago, and the state clock says so.
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, reopened.id));
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, nudgedAfter.id));
    // The first wake was queued before the close (a replay); the second was queued a minute after it.
    const beforeClose = new Date(closedAt.getTime() - 60_000);
    const afterClose = new Date(closedAt.getTime() + 60_000);
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: reopened.id, reason: "woken by owner", priority: 3, note: "Old replay.", createdAt: beforeClose });
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: nudgedAfter.id, reason: "nudge", priority: 2, note: "A nudge sent after it closed.", createdAt: afterClose });

    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 1 });
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.prompt).toContain("A nudge came in");
    // BOS-2309: a run started for a finished ticket is told to end after one turn.
    expect(ctx.commands[0]!.prompt).toContain("This ticket is already done");
    const [reopenedRow] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, reopened.id));
    expect(reopenedRow!.status).toBe("dropped");
    const [nudgedRow] = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, nudgedAfter.id));
    expect(nudgedRow!.status).not.toBe("dropped");
  });

  it("still starts a watch wake for a ticket just closed, so the watcher gives its final update (BOS-256)", async () => {
    ctx = await setup({ agent: 5 });
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Watch then done", assigneeAgentId: ctx.ceo.id })).json();
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    await ctx.db.delete(wakes);
    const closedAt = new Date(Date.now() - 3_600_000);
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, t.id));
    // Not a replay: a watch wake on a closed ticket is how the watcher reports the finish, so it goes ahead.
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: t.id, reason: "ticket watch", priority: 1, note: "Watch it once more.", createdAt: new Date(closedAt.getTime() - 60_000) });
    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 0 });
  });

  it("drops each nudge, booked check, check result and old-card wake queued before a ticket closed, even beside a wake that still runs, and logs it (BOS-2172)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Background" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Merged lane ticket", assigneeAgentId: worker.id })).json();
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    await ctx.db.delete(wakes);
    const closedAt = new Date(Date.now() - 3_600_000);
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, t.id));
    const before = new Date(closedAt.getTime() - 60_000);
    // What the retro saw (BOS-2129, BOS-2132, BOS-1984): stale follow-ups queued while the ticket was open...
    for (const reason of ["nudge", "check due", "check_result", "checking an old card"]) {
      await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: t.id, reason, priority: 2, note: `Old ${reason}.`, createdAt: before });
    }
    // ...beside a wake that still has work on a closed ticket. Before BOS-2172 this one kept all of them.
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, ticketId: t.id, reason: "ticket watch", priority: 1, note: "Watch it once more.", createdAt: before });

    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 4 });
    expect(ctx.commands.map((c) => c.agentId)).toEqual([ctx.ceo.id]);
    const rows = await ctx.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(rows.filter((w) => w.status === "dropped").map((w) => w.reason).sort()).toEqual(["check due", "check_result", "checking an old card", "nudge"]);
    expect(rows.find((w) => w.reason === "ticket watch")!.status).toBe("launched");
    const lines = (await ctx.db.select().from(activity).where(eq(activity.ticketId, t.id))).filter((a) => a.kind === "wake_dropped");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.summary).toMatch(/^Dropped 4 wakes \(.*nudge.*\) queued before this ticket was finished, instead of starting a run$/);
  });

  it("still wakes the assignee for a message sent after the ticket closed, even with an older one queued (BOS-2172)", async () => {
    ctx = await setup({ agent: 5 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Background" })).json();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Asked about after done", assigneeAgentId: worker.id })).json();
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { state: "done" });
    await ctx.db.delete(wakes);
    const closedAt = new Date(Date.now() - 3_600_000);
    await ctx.db.update(tickets).set({ stateChangedAt: closedAt }).where(eq(tickets.id, t.id));
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: worker.id, ticketId: t.id, reason: "message", priority: 2, note: "Old message.", createdAt: new Date(closedAt.getTime() - 60_000) });
    // The owner writes on the done ticket now: it must not be folded into the old wake and dropped with it.
    await ctx.scheduler.notify(worker.id, { ticketId: t.id, reason: "message", note: "A question after it closed." });

    expect(await ctx.tick()).toMatchObject({ launched: 1, dropped: 1 });
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.prompt).toContain("A question after it closed.");
    expect(ctx.commands[0]!.prompt).not.toContain("Old message.");
  });

  it("marks a ticket urgent only through the owner path and the managers' tool", async () => {
    ctx = await setup();
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent later" })).json();
    await ctx.req("PATCH", `/api/tickets/${t.id}`, { urgent: true });
    const [row] = await ctx.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row!.urgent).toBe(true);
  });

  it("tells an agent on a ticket to save its state note before ending, but not one with no ticket", async () => {
    ctx = await setup({ instance: 2 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Checkout error states", assigneeAgentId: ctx.ceo.id });
    await ctx.req("POST", `/api/agents/${worker.id}/wake`, { priority: 1, note: "say hi" });
    await ctx.tick();
    const rule = "Before you end your run, record the ticket's current state in its note: call set_ticket_state";
    expect(ctx.commands.find((c) => c.agentId === ctx.ceo.id)!.prompt).toContain(rule);
    expect(ctx.commands.find((c) => c.agentId === worker.id)!.prompt).not.toContain(rule);
  });

  it("tells a woken author of a ticket waiting for main merged that hand-in opens reviews, not that the move only updates the note", async () => {
    ctx = await setup({ instance: 2 });
    const [marked] = await ctx.db
      .insert(tickets)
      .values({ companyId: ctx.company.id, projectId: ctx.project.id, title: "Waiting for main merged", assigneeAgentId: ctx.ceo.id, systemState: "review", needsMainMergedAt: new Date() })
      .returning();
    const [plain] = await ctx.db
      .insert(tickets)
      .values({ companyId: ctx.company.id, projectId: ctx.project.id, title: "Ordinary review", assigneeAgentId: ctx.ceo.id, systemState: "review" })
      .returning();
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, ticketId: marked!.id, reason: "unblocked", note: "Merge main and hand in." });
    await ctx.tick();
    const markedPrompt = ctx.commands[0]!.prompt;
    expect(markedPrompt).toContain("a set_ticket_state to review hands in the new head for its quick check and opens its reviews");
    expect(markedPrompt).not.toContain("only updates the note and does not re-request reviews");
    await ctx.endRun(ctx.commands[0]!.runId);

    await ctx.scheduler.wake({ agentId: ctx.ceo.id, ticketId: plain!.id, reason: "unblocked", note: "Note refreshed." });
    await ctx.tick();
    const plainPrompt = ctx.commands[1]!.prompt;
    expect(plainPrompt).toContain("a set_ticket_state to review only updates the note and does not re-request reviews");
  });

  it("launches higher priority first when capacity is short", async () => {
    ctx = await setup({ instance: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 1, note: "low" });
    await ctx.req("POST", `/api/agents/${worker.id}/wake`, { priority: 4, note: "urgent" });
    await ctx.tick();
    expect(ctx.commands).toHaveLength(1);
    expect(ctx.commands[0]!.prompt).toContain("urgent");
  });

  it("wakes the agent that asked once the owner answers", async () => {
    ctx = await setup();
    const d = await ctx.decisions.raise({ companyId: ctx.company.id, agentId: ctx.ceo.id, question: "Which DNS provider?", options: ["deSEC", "Cloudflare"], recommended: "deSEC" });
    await ctx.req("POST", `/api/decisions/${d.id}/answer`, { answer: "deSEC" });
    // It waits a moment for more answers (R68); move past that.
    await ctx.db.update(wakes).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(wakes.reason, "decision answered"));
    await ctx.tick();
    expect(ctx.commands[0]!.prompt).toContain('The owner answered your question "Which DNS provider?": deSEC');
  });

  it("gives an agent several answers in a row in one run, not one run each (R68)", async () => {
    ctx = await setup();
    const ask = (question: string) => ctx!.decisions.raise({ companyId: ctx!.company.id, agentId: ctx!.ceo.id, question, options: ["Yes", "No"], recommended: "Yes" });
    const [a, b, c] = [await ask("Mission?"), await ask("Objectives?"), await ask("Research first?")];
    await ctx.req("POST", `/api/decisions/${a.id}/answer`, { answer: "Yes" });
    await ctx.tick();
    expect(ctx.commands).toEqual([]);
    const [first] = await ctx.db.select().from(wakes).where(eq(wakes.reason, "decision answered"));
    expect(first).toMatchObject({ status: "deferred", statusReason: "waiting briefly for more \"decision answered\"" });
    expect(first!.notBefore!.getTime() - Date.now()).toBeGreaterThan(100_000);

    // Each answer waits again, but never more than five minutes after the first.
    await ctx.db.update(wakes).set({ createdAt: new Date(Date.now() - 4 * 60_000), notBefore: new Date(Date.now() - 2 * 60_000) }).where(eq(wakes.id, first!.id));
    await ctx.req("POST", `/api/decisions/${b.id}/answer`, { answer: "No" });
    await ctx.req("POST", `/api/decisions/${c.id}/answer`, { answer: "Yes" });
    const all = await ctx.db.select().from(wakes).where(eq(wakes.reason, "decision answered"));
    expect(all).toHaveLength(1);
    expect(Math.abs(all[0]!.notBefore!.getTime() - (Date.now() + 60_000))).toBeLessThan(5_000);

    await ctx.db.update(wakes).set({ notBefore: new Date(Date.now() - 1000) }).where(eq(wakes.id, first!.id));
    await ctx.tick();
    expect(ctx.commands).toHaveLength(1);
    for (const q of ['"Mission?": Yes', '"Objectives?": No', '"Research first?": Yes']) expect(ctx.commands[0]!.prompt).toContain(q);
  });

  it("finishing a ticket unblocks and wakes the work waiting on it", async () => {
    ctx = await setup();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const domain = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Domain" })).json();
    const tls = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "TLS", state: "blocked" })).json();
    await ctx.req("POST", `/api/tickets/${tls.id}/dependencies`, { ticketId: domain.id });
    await ctx.req("PATCH", `/api/tickets/${tls.id}`, { assigneeAgentId: worker.id });
    // Assignment while blocked queues a wake too; clear it to isolate the unblock.
    await ctx.db.delete(wakes);
    await ctx.req("PATCH", `/api/tickets/${domain.id}`, { state: "done" });
    const queued = await ctx.db.select().from(wakes);
    // The (paused) wiki maintainer is nudged too; see the wiki maintainer test.
    expect(queued.filter((w) => w.reason !== "wiki upkeep")).toEqual([expect.objectContaining({ agentId: worker.id, ticketId: tls.id, reason: "unblocked" })]);
    const board = (await ctx.req("GET", `/api/projects/${ctx.project.id}/board`)).json();
    const tlsCard = board.columns.flatMap((c: { tickets: Array<{ id: string; systemState: string }> }) => c.tickets).find((c: { id: string }) => c.id === tls.id);
    expect(tlsCard.systemState).toBe("ready");
  });

  describe("backlog tickets waiting on others (BOS-603)", () => {
    const mk = async (title: string, extra: Record<string, unknown> = {}) => (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, ...extra })).json();
    const stateOf = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!.systemState;
    const unblockedWakes = async (ticketId: string) => (await ctx.db.select().from(wakes)).filter((w) => w.ticketId === ticketId && w.reason === "unblocked");

    it("wakes a backlog ticket when its blocker is done", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const waiting = await mk("Waiting", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      expect(await stateOf(waiting.id)).toBe("backlog");
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      expect(await stateOf(waiting.id)).toBe("ready");
      expect(await unblockedWakes(waiting.id)).toHaveLength(1);
    });

    it("waits for both blockers", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const a = await mk("A");
      const b = await mk("B");
      const waiting = await mk("Waiting", { assigneeAgentId: worker.id });
      for (const x of [a, b]) await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      await ctx.req("PATCH", `/api/tickets/${a.id}`, { state: "done" });
      expect(await stateOf(waiting.id)).toBe("backlog");
      expect(await unblockedWakes(waiting.id)).toHaveLength(0);
      await ctx.req("PATCH", `/api/tickets/${b.id}`, { state: "done" });
      expect(await stateOf(waiting.id)).toBe("ready");
      expect(await unblockedWakes(waiting.id)).toHaveLength(1);
    });

    it("raises one notice, not a wake, when nobody is assigned", async () => {
      ctx = await setup();
      const x = await mk("X");
      const waiting = await mk("Orphan");
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      const notices = () => ctx.db.select().from(decisions).then((rows) => rows.filter((d) => d.dedupeKey === `unblocked-unassigned:${waiting.id}`));
      expect(await notices()).toHaveLength(1);
      // The CEO can assign it, so it is the CEO's first (BOS-1015).
      expect((await notices())[0]!.tier).toBe("ceo");
      expect(await unblockedWakes(waiting.id)).toHaveLength(0);
      await ctx.req("POST", "/api/sweep");
      expect(await notices()).toHaveLength(1);
      // BOS-4788: answered without assigning anyone, then it waits on more work that finishes a day later.
      await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: new Date(Date.now() - 25 * 60 * 60_000) }).where(eq(decisions.id, (await notices())[0]!.id));
      const y = await mk("Y");
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: y.id });
      await ctx.req("PATCH", `/api/tickets/${y.id}`, { state: "done" });
      const open = async () => (await ctx.db.select().from(decisions)).filter((d) => d.question.includes('"Orphan" was waiting') && d.status === "open");
      expect(await open()).toHaveLength(1);
      // Freed again while that card is still open: one card, and answering it settles that freeing too.
      const z = await mk("Z");
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: z.id });
      await ctx.req("PATCH", `/api/tickets/${z.id}`, { state: "done" });
      expect(await open()).toHaveLength(1);
      await ctx.req("POST", `/api/decisions/${(await open())[0]!.id}/answer`, { answer: "Got it" });
      await ctx.req("POST", "/api/sweep");
      expect(await open()).toHaveLength(0);
    });

    it("leaves an unchanged, unassigned ticket quiet a day after its card was answered (BOS-4788)", async () => {
      ctx = await setup();
      const x = await mk("X");
      const waiting = await mk("Orphan");
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      const cards = async (part: string) => (await ctx.db.select().from(decisions)).filter((d) => d.question.includes(part));
      const [card] = await cards('"Orphan" was waiting');
      const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
      // The blocker merged, the card was raised and answered a day ago, and the blocker was only marked done since.
      await ctx.db.update(tickets).set({ stateChangedAt: hoursAgo(28) }).where(eq(tickets.id, waiting.id));
      await ctx.db.update(ticketDependencies).set({ until: "merged" }).where(eq(ticketDependencies.blockedTicketId, waiting.id));
      await ctx.db.update(tickets).set({ mergeCommit: "a".repeat(40), mergedAt: hoursAgo(27), stateChangedAt: hoursAgo(1) }).where(eq(tickets.id, x.id));
      await ctx.db.update(decisions).set({ status: "answered", answer: "Got it", createdAt: hoursAgo(26), answeredAt: hoursAgo(25) }).where(eq(decisions.id, card!.id));
      for (let pass = 0; pass < 2; pass++) expect(((await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number } }).releasedUnblocked.released).toBe(0);
      expect((await cards('"Orphan" was waiting')).map((d) => d.status)).toEqual(["answered"]);
      expect(await cards("have been started")).toHaveLength(0);
      // Mid-merge (commit written, merge time not yet): not news until the time is there.
      await ctx.db.update(tickets).set({ mergedAt: null, systemState: "review" }).where(eq(tickets.id, x.id));
      await ctx.req("POST", "/api/sweep");
      expect((await cards('"Orphan" was waiting')).map((d) => d.status)).toEqual(["answered"]);
    });

    it("does not report an unassigned ticket as started when the sweep raises its card (BOS-4788)", async () => {
      ctx = await setup();
      const x = await mk("X");
      const waiting = await mk("Orphan");
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, x.id));
      expect(((await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number } }).releasedUnblocked.released).toBe(0);
      expect(await stateOf(waiting.id)).toBe("backlog");
      const questions = (await ctx.db.select().from(decisions)).map((d) => d.question);
      expect(questions.filter((q) => q.includes('"Orphan" was waiting'))).toHaveLength(1);
      expect(questions.filter((q) => q.includes("have been started"))).toHaveLength(0);
    });

    it("the sweep releases an already-stuck ticket exactly once", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const stuck = await mk("Stuck", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${stuck.id}/dependencies`, { ticketId: x.id });
      // The blocker finished while the old code ignored backlog tickets: set it done directly.
      await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, x.id));
      await ctx.db.delete(wakes);
      expect(((await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number } }).releasedUnblocked.released).toBe(1);
      expect(await stateOf(stuck.id)).toBe("ready");
      expect(await unblockedWakes(stuck.id)).toHaveLength(1);
      expect(((await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number } }).releasedUnblocked.released).toBe(0);
      expect(await unblockedWakes(stuck.id)).toHaveLength(1);
      const summaries = (await ctx.db.select().from(decisions)).filter((d) => d.dedupeKey === `unblocked-catchup:${ctx.company.id}`);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.question).toContain("Stuck");
      expect(summaries[0]!.tier).toBe("ceo"); // BOS-1015: the summary is for the CEO, not the owner
    });

    it("does not release again a ticket moved back to backlog on purpose", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const held = await mk("Held", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${held.id}/dependencies`, { ticketId: x.id });
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      expect(await stateOf(held.id)).toBe("ready");
      await ctx.req("PATCH", `/api/tickets/${held.id}`, { state: "backlog" });
      await ctx.req("POST", "/api/sweep");
      await ctx.req("POST", "/api/sweep");
      expect(await stateOf(held.id)).toBe("backlog");
      expect(await unblockedWakes(held.id)).toHaveLength(1);
    });

    it("leaves a plain backlog ticket and one waiting on an open decision alone", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const plain = await mk("Plain", { assigneeAgentId: worker.id });
      const held = await mk("Held", { assigneeAgentId: worker.id });
      const [card] = await ctx.db
        .insert(decisions)
        .values({ companyId: ctx.company.id, kind: "question", question: "Which way?", options: ["A", "B"], recommendedOption: "A", context: { type: "question" } })
        .returning();
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: held.id, blockerDecisionId: card!.id });
      await ctx.req("POST", "/api/sweep");
      expect(await stateOf(plain.id)).toBe("backlog");
      expect(await stateOf(held.id)).toBe("backlog");
      expect(await unblockedWakes(held.id)).toHaveLength(0);
    });

    it("a backlog ticket parked with a 'blocked until' time ahead is not started; its assignee is told once (BOS-742)", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const waiting = await mk("Waiting", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: x.id });
      // Parked on purpose, then left blocked until a date still ahead: a blocked ticket waiting on a blocker is right there.
      await ctx.db.update(tickets).set({ systemState: "blocked", blockedUntil: new Date(Date.now() + 86_400_000), blockedUntilReason: "after the release" }).where(eq(tickets.id, waiting.id));
      await ctx.db.delete(wakes);
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      expect(await stateOf(waiting.id)).toBe("blocked");
      const told = await unblockedWakes(waiting.id);
      expect(told).toHaveLength(1);
      expect(told[0]!.note).toContain("parked on purpose");
      // Sweeps leave it alone and don't tell the assignee a second time for the same blocker.
      await ctx.req("POST", "/api/sweep");
      await ctx.req("POST", "/api/sweep");
      expect(await stateOf(waiting.id)).toBe("blocked");
      expect(await unblockedWakes(waiting.id)).toHaveLength(1);
    });

    it("a backlog ticket whose note says parked is not started; its assignee is told the blocker finished (BOS-742)", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const held = await mk("Held", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${held.id}/dependencies`, { ticketId: x.id });
      await ctx.db.update(tickets).set({ stateNote: "Parked until the pricing change lands; do not start." }).where(eq(tickets.id, held.id));
      await ctx.db.delete(wakes);
      await ctx.req("PATCH", `/api/tickets/${x.id}`, { state: "done" });
      expect(await stateOf(held.id)).toBe("backlog");
      expect(await unblockedWakes(held.id)).toHaveLength(1);
      await ctx.req("POST", "/api/sweep");
      await ctx.req("POST", "/api/sweep");
      expect(await stateOf(held.id)).toBe("backlog");
      expect(await unblockedWakes(held.id)).toHaveLength(1);
    });

    it("the catch-up sweep counts a parked ticket it told the assignee about, and does not start it (BOS-742)", async () => {
      ctx = await setup();
      const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
      const x = await mk("X");
      const held = await mk("Held", { assigneeAgentId: worker.id });
      await ctx.req("POST", `/api/tickets/${held.id}/dependencies`, { ticketId: x.id });
      await ctx.db.update(tickets).set({ blockedUntil: new Date(Date.now() + 86_400_000), stateNote: "Parked: wait for the release." }).where(eq(tickets.id, held.id));
      // The blocker finished while the sweep was not looking: set it done directly.
      await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, x.id));
      await ctx.db.delete(wakes);
      const pass = (await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number; parked: number } };
      expect(pass.releasedUnblocked).toMatchObject({ released: 0, parked: 1 });
      expect(await stateOf(held.id)).toBe("backlog");
      expect(await unblockedWakes(held.id)).toHaveLength(1);
      const again = (await ctx.req("POST", "/api/sweep")).json() as { releasedUnblocked: { released: number; parked: number } };
      expect(again.releasedUnblocked).toMatchObject({ released: 0, parked: 0 });
      expect(await unblockedWakes(held.id)).toHaveLength(1);
      expect((await ctx.db.select().from(decisions)).filter((d) => d.dedupeKey === `unblocked-catchup:${ctx.company.id}`)).toHaveLength(0);
    });
  });

  it("ignores an unknown agent", async () => {
    ctx = await setup();
    await expect(ctx.scheduler.wake({ agentId: randomUUID(), reason: "x" })).rejects.toThrow();
  });

  it("concurrent passes can't launch the same wake twice or overshoot a limit", async () => {
    ctx = await setup({ agent: 1, company: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, {});
    await ctx.req("POST", `/api/agents/${worker.id}/wake`, {});
    const results = await Promise.all([ctx.scheduler.tick(), ctx.scheduler.tick(), ctx.scheduler.tick()]);
    expect(results.reduce((n, r) => n + r.launched, 0)).toBe(1);
    expect(ctx.commands).toHaveLength(1);
    const launched = (await ctx.db.select().from(wakes)).filter((w) => w.status === "launched");
    expect(launched).toHaveLength(1);
  });

  // BOS-3133: after an update lifts, two cut-off runs and one fresh assignment compete for 2 slots: the resumes go first,
  // even though the assignment queued earlier and has aged. (Old code: the aged "assigned" wake took a slot.)
  it("two slots, two resume wakes and one older newly assigned ticket: both resumes start, the assignment waits (BOS-3133)", async () => {
    ctx = await setup({ company: 2 });
    const mk = async (name: string) => (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name })).json() as { id: string };
    const [a, b, c] = [await mk("Ann"), await mk("Bo"), await mk("Cy")];
    const ticket = async (title: string, agentId: string) => (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title, assigneeAgentId: agentId })).json() as { id: string };
    const ta = await ticket("Cut off A", a.id);
    const tb = await ticket("Cut off B", b.id);
    const tc = await ticket("Fresh C", c.id);
    // Drop the wakes creating the tickets queued, then queue the three we care about.
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "test setup" });
    const fresh = await ctx.scheduler.wake({ agentId: c.id, ticketId: tc.id, reason: "assigned" });
    await ctx.db.update(wakes).set({ createdAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(wakes.id, fresh.id));
    await ctx.scheduler.wake({ agentId: a.id, ticketId: ta.id, reason: "resume", priority: 3 });
    await ctx.scheduler.wake({ agentId: b.id, ticketId: tb.id, reason: "resume", priority: 3 });
    await ctx.scheduler.tick();
    expect(ctx.commands.map((x) => x.agentId).sort()).toEqual([a.id, b.id].sort());
  });

  it("Start now launches a held wake at once when a slot is free, logging the owner's reason (BOS-2328)", async () => {
    ctx = await setup({ company: 1 });
    const w = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "x" });
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: "quiet hours", notBefore: new Date(Date.now() + 3_600_000) }).where(eq(wakes.id, w.id));
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(0); // held until its time
    const res = await ctx.req("POST", `/api/companies/${ctx.company.id}/wakes/${w.id}/start-now`, { reason: "needed now" });
    expect(res.json()).toMatchObject({ ok: true, started: true });
    expect(ctx.commands).toHaveLength(1);
    const rows = await ctx.db.select().from(activity).where(eq(activity.kind, "wake_start_now"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toContain("needed now");
  });

  it("Start now never goes over the company limit: the wake stays waiting and the route says so (BOS-2328)", async () => {
    ctx = await setup({ company: 1 });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "x" });
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(1); // the one slot is full
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const w = await ctx.scheduler.wake({ agentId: worker.id, reason: "x" });
    const res = await ctx.req("POST", `/api/companies/${ctx.company.id}/wakes/${w.id}/start-now`, {});
    expect(res.json()).toMatchObject({ ok: true, started: false });
    expect(res.json().waitingReason).toBeTruthy();
    expect(ctx.commands).toHaveLength(1);
  });

  it("Cancel removes only that wake; start-now and cancel refuse another company's wake (BOS-2328)", async () => {
    ctx = await setup({ company: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const a = await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "x" });
    const b = await ctx.scheduler.wake({ agentId: worker.id, reason: "y" });
    const other = "00000000-0000-4000-8000-000000000009";
    expect((await ctx.req("POST", `/api/companies/${other}/wakes/${a.id}/cancel`, {})).statusCode).toBe(404);
    expect((await ctx.req("POST", `/api/companies/${other}/wakes/${a.id}/start-now`, {})).statusCode).toBe(404);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.id, a.id))).toHaveLength(1);
    expect((await ctx.req("POST", `/api/companies/${ctx.company.id}/wakes/${a.id}/cancel`, { reason: "no longer wanted" })).statusCode).toBe(200);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.id, a.id))).toHaveLength(0);
    expect(await ctx.db.select().from(wakes).where(eq(wakes.id, b.id))).toHaveLength(1);
    const rows = await ctx.db.select().from(activity).where(eq(activity.kind, "wake_cancelled"));
    expect(rows[0]!.summary).toContain("no longer wanted");
  });

  it("never holds an owner chat behind the instance or company limit, but one chat per agent at a time", async () => {
    ctx = await setup({ instance: 1, company: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "x" });
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(1); // the one slot is full
    await ctx.scheduler.wake({ agentId: worker.id, reason: "x" });
    await ctx.scheduler.wake({ agentId: worker.id, reason: "owner_chat" });
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(2); // the chat launched, the work wake still waits
    expect(ctx.commands[1]!.agentId).toBe(worker.id);
    await ctx.scheduler.wake({ agentId: worker.id, reason: "owner_chat", note: "again" });
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(2); // a second chat for the same agent waits
  });

  it("uses the run limits the owner saved, and rejects a company limit above the instance limit", async () => {
    ctx = await setup({ instance: 1 });
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const put = (b: object) => ctx!.app.inject({ method: "PUT", url: "/api/run-limits", headers: { cookie: ctx!.cookie }, payload: b });
    expect((await put({ instance: 2, company: 3 })).statusCode).toBe(400);
    expect((await put({ instance: 2, company: 2 })).statusCode).toBe(200);
    expect((await ctx.req("GET", "/api/run-limits")).json()).toMatchObject({ instance: 2, company: 2, defaults: { instance: 8, company: 4 } });
    await ctx.scheduler.wake({ agentId: ctx.ceo.id, reason: "x" });
    await ctx.scheduler.wake({ agentId: worker.id, reason: "x" });
    await ctx.scheduler.tick();
    expect(ctx.commands).toHaveLength(2); // the test's instance: 1 would have allowed one
  });

  it("starts an urgent ticket even when the agent's older wakes are held by the quota hold (BOS-253)", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("PATCH", `/api/agents/${worker.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });

    // The agent already has routine wakes held by the quota hold.
    await ctx.scheduler.wake({ agentId: worker.id, ticketId: null, reason: "check due", note: "old" });
    await ctx.scheduler.wake({ agentId: worker.id, ticketId: null, reason: "retro", note: "older" });
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 2 });
    const heldRoutine = (await ctx.db.select().from(wakes)).filter((w) => w.status === "deferred");
    expect(heldRoutine.map((w) => w.reason).sort()).toEqual(["check due", "retro"]);

    // Assigning an urgent ticket gives it its own queued wake, at the high priority.
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: worker.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    await ctx.scheduler.notify(worker.id, { ticketId: urgent.id, reason: "assigned", note: "The owner assigned this to you." });
    const own = (await ctx.db.select().from(wakes)).filter((w) => w.ticketId === urgent.id);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ status: "queued" });

    // The next pass launches the urgent ticket; the routine wakes stay held.
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands.map((c) => c.agentId)).toEqual([worker.id]);
    const after = await ctx.db.select().from(wakes);
    expect(after.filter((w) => w.ticketId === urgent.id)[0]!.runId).toBeTruthy();
    expect(after.filter((w) => w.ticketId === null && w.status === "deferred")).toHaveLength(2);
  });

  it("an urgent ticket's nudge and the owner's message both pass the hold (BOS-253)", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("PATCH", `/api/agents/${worker.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.scheduler.wake({ agentId: worker.id, reason: "retro", note: "older" });
    await ctx.scheduler.tick();

    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: worker.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    // The assignment's wake starts the work; it ends, and the price is still over the hold.
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRun(ctx.commands[0]!.runId);
    await flush();

    // The owner writes on the urgent ticket: the assignee is woken through the hold.
    await ctx.req("POST", `/api/tickets/${urgent.id}/messages`, { text: "pick this up" });
    const own = (await ctx.db.select().from(wakes)).filter((w) => w.ticketId === urgent.id && w.status === "queued");
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ status: "queued" });
    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    await ctx.endRun(ctx.commands[0]!.runId);
    await flush();

    // A nudge about the same urgent ticket also starts the agent, not a held wait.
    const [run] = await ctx.db.select().from(runs).limit(1);
    const res = await ctx.scheduler.nudge({ runId: run!.id, fromAgentId: ctx.ceo.id, to: worker.id, ticketId: urgent.id, why: "Handle this one now, please." });
    expect(res).toMatchObject({ ok: true });
    expect((await ctx.db.select().from(wakes)).find((w) => w.id === (res as { wakeId: string }).wakeId)).toMatchObject({ status: "queued" });
  });

  it("Run now starts a held ticket whose wake was merged into its agent's other held wake (BOS-253)", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: true });
    // The agent is already held by its routine work, and the new ticket's wake was merged into that
    // wake (BOS-252): nothing waiting names the ticket.
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ctx.ceo.id, reason: "retro", status: "deferred", statusReason: "subscription seven_day window nearly used up", notBefore: new Date(Date.now() + 3_600_000), priority: 2 });
    const t = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Held work", assigneeAgentId: ctx.ceo.id, state: "ready" })).json();
    await ctx.db.update(wakes).set({ ticketId: null }).where(eq(wakes.ticketId, t.id));
    expect((await ctx.db.select().from(wakes)).filter((w) => w.ticketId === t.id)).toHaveLength(0);
    // The page still offers Run now because its agent is held, and Run now starts this ticket.
    const page = (await ctx.req("GET", `/api/tickets/${t.id}`)).json();
    expect(page.quotaHeldUntil).toBeTruthy();
    expect((await ctx.req("POST", `/api/tickets/${t.id}/run-now`)).json()).toEqual({ released: 1 });
    await ctx.req("POST", `/api/companies/${ctx.company.id}/pause`, { paused: false });
    await ctx.tick();
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]!.systemState).toBe("in_progress");
  });

  it("server status lists an urgent wake that is waiting, with its ticket and why", async () => {
    ctx = await setup();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: worker.id })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
    ctx.setOnline(false);
    await ctx.scheduler.notify(worker.id, { ticketId: urgent.id, reason: "assigned", note: "The owner assigned this to you." });
    await ctx.scheduler.tick();
    const status = await ctx.serverStatus.status(ctx.company.id);
    expect(status.wakes.waiting.filter((x) => x.ticketId === urgent.id)).toEqual([expect.objectContaining({ ticketId: urgent.id, urgent: true, agent: "Engineer", held: "runner offline" })]);
  });

  it("holds an urgent ticket assigned after it was marked urgent under the default pause, and shows why (BOS-253)", async () => {
    ctx = await setup({ agent: 5 });
    const sub = (await ctx.req("POST", "/api/funding-sources", { name: "Max", kind: "subscription", provider: "anthropic" })).json();
    const worker = (await ctx.req("POST", `/api/companies/${ctx.company.id}/agents`, { name: "Engineer" })).json();
    await ctx.req("PATCH", `/api/agents/${worker.id}`, { fundingSourceId: sub.id });
    await ctx.req("POST", "/api/quota-samples", { fundingSourceId: sub.id, claudeMeta: { "_claude/rateLimit": { overageInUse: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } } });
    // The ticket is made urgent before any wake exists, then assigned: the wake is queued at the
    // usual priority and the quota check still reaches it, so "pause" holds it.
    const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix" })).json();
    await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true, assigneeAgentId: worker.id });
    await ctx.scheduler.notify(worker.id, { ticketId: urgent.id, reason: "assigned", note: "The owner assigned this to you." });
    expect((await ctx.db.select().from(wakes)).filter((w) => w.ticketId === urgent.id)[0]).toMatchObject({ status: "queued", priority: 2 });
    expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
    const [held] = (await ctx.db.select().from(wakes)).filter((w) => w.ticketId === urgent.id);
    expect(held!.statusReason).toBe("subscription seven_day window nearly used up");
    const status = await ctx.serverStatus.status(ctx.company.id);
    expect(status.wakes.waiting).toEqual([expect.objectContaining({ ticketId: urgent.id, urgent: true, held: "subscription seven_day window nearly used up" })]);
  });

  describe("two Claude accounts (BOS-383)", () => {
    const meta = (w: number) => ({ "_claude/rateLimit": { unifiedWindows: { seven_day: { utilization: w, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
    async function twoAccounts() {
      ctx = await setup({ agent: 5 });
      const a = (await ctx.req("POST", "/api/funding-sources", { name: "Max one", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json();
      const sec = (await ctx.req("POST", "/api/secrets", { name: "Max two login", kind: "claude_oauth_token", value: "sk-ant-oat01-abcdefghijklmnop" })).json().secret.id as string;
      const b = (await ctx.req("POST", "/api/funding-sources", { name: "Max two", kind: "subscription", provider: "anthropic", fallbackRank: 2, secretId: sec })).json();
      await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: a.id });
      return { a, b };
    }
    const lastRun = async () => (await ctx.db.select().from(runs))[0]!;

    it("starts new runs on the first account while it has room", async () => {
      const { a } = await twoAccounts();
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 1 });
      expect((await lastRun()).fundingSourceId).toBe(a.id);
    });

    // BOS-3385: an agent on an account with no order (or on an infinite model) isn't placed by the scheduler, yet it runs
    // on the agent's account; the run records it, so the Funding page counts it there instead of "not recorded".
    it("records the agent's own account on a run the scheduler did not place", async () => {
      ctx = await setup({ agent: 5 });
      const own = (await ctx.req("POST", "/api/funding-sources", { name: "Unranked Max", kind: "subscription", provider: "anthropic" })).json();
      await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: own.id });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 1 });
      expect((await lastRun()).fundingSourceId).toBe(own.id);
    });

    it("moves new runs to the second account when the first is full, and tells the owner once", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      await ctx.tick();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      const firstRun = await lastRun();
      await ctx.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, firstRun.id));
      await ctx.db.delete(wakes);
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 1 });
      const second = (await ctx.db.select().from(runs)).find((r) => r.id !== firstRun.id)!;
      expect(second.fundingSourceId).toBe(b.id);
      // The run that was already going keeps its account.
      expect((await ctx.db.select().from(runs).where(eq(runs.id, firstRun.id)))[0]!.fundingSourceId).toBe(a.id);
      expect((await ctx.db.select().from(notifications)).filter((n) => /New runs now use Max two/.test(n.title))).toHaveLength(1);
    });

    it("tells the owner once about the switch even when urgent and routine work alternate over several polls (BOS-453)", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      await ctx.tick();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
      await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
      for (let i = 0; i < 4; i++) {
        await ctx.db.update(runs).set({ endedAt: new Date() });
        await ctx.db.delete(wakes);
        // An urgent wake passes at 97% and lands on the first account; a routine wake goes to the second.
        await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2, ...(i % 2 ? { ticketId: urgent.id } : {}) });
        await ctx.tick();
      }
      const notes = (await ctx.db.select().from(notifications)).filter((n) => /New runs now use/.test(n.title));
      expect(notes.map((n) => n.title)).toEqual(["New runs now use Max two"]);
    });

    async function twoUrgentAccounts() {
      const { a, b } = await twoAccounts();
      await ctx.req("PATCH", `/api/funding-sources/${a.id}`, { quotaOverage: "urgent" });
      await ctx.req("PATCH", `/api/funding-sources/${b.id}`, { quotaOverage: "urgent" });
      const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
      await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
      return { a, b, urgent };
    }

    it("sends an urgent wake to the second account when the first is at 100% and extra usage is on (BOS-463)", async () => {
      const { a, b, urgent } = await twoUrgentAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(1) });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: b.id, claudeMeta: meta(0.09) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2, ticketId: urgent.id });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: expect.any(Number) });
      const used = (await ctx.db.select().from(runs)).map((r) => r.fundingSourceId);
      expect(used.length).toBeGreaterThan(0);
      expect(new Set(used)).toEqual(new Set([b.id]));
    });

    it("uses extra usage on the first account only when every account is full (BOS-463)", async () => {
      const { a, b, urgent } = await twoUrgentAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(1) });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: b.id, claudeMeta: meta(1) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2, ticketId: urgent.id });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: expect.any(Number) });
      const used = (await ctx.db.select().from(runs)).map((r) => r.fundingSourceId);
      expect(used.length).toBeGreaterThan(0);
      expect(new Set(used)).toEqual(new Set([a.id]));
    });

    it("marks an account full when a run fails with the weekly limit, so the next run goes elsewhere (BOS-463)", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      await ctx.req("POST", "/api/scheduler/tick");
      const first = await lastRun();
      expect(first.fundingSourceId).toBe(a.id);
      const [runnerRow] = await ctx.db.select().from(runners);
      await ctx.runners.ingest(runnerRow!, { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId: first.id, stopReason: null, error: "You've hit your weekly limit · resets Nov 7, 2pm" } });
      await ctx.db.delete(wakes);
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: 1 });
      const second = (await ctx.db.select().from(runs)).find((r) => r.id !== first.id)!;
      expect(second.fundingSourceId).toBe(b.id);
    });

    it("holds routine work when every account is full", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: b.id, claudeMeta: meta(0.99) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
    });

    it("refuses a second account with no login, and skips one whose login was removed", async () => {
      const { a, b } = await twoAccounts();
      const bad = await ctx.req("POST", "/api/funding-sources", { name: "No login", kind: "subscription", provider: "anthropic", fallbackRank: 2 });
      expect(bad.statusCode).toBe(400);
      await ctx.db.update(fundingSources).set({ secretId: null }).where(eq(fundingSources.id, b.id));
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 0, deferred: 1 });
    });

    it("releases a wake parked while every account was full once another account has room (BOS-449)", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: b.id, claudeMeta: meta(0.99) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: 0, deferred: 1 });
      const [parked] = await ctx.db.select().from(wakes);
      expect(parked!.notBefore!.getTime()).toBeGreaterThan(Date.now());
      // The owner adds room: the second account's window resets (its sample is gone).
      await ctx.db.delete(quotaSamples).where(eq(quotaSamples.fundingSourceId, b.id));
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: 1 });
      expect((await lastRun()).fundingSourceId).toBe(b.id);
    });

    it("says which account was skipped for want of a login when holding", async () => {
      const { a, b } = await twoAccounts();
      await ctx.db.update(fundingSources).set({ secretId: null }).where(eq(fundingSources.id, b.id));
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      await ctx.req("POST", "/api/scheduler/tick");
      expect((await ctx.db.select().from(wakes))[0]!.statusReason).toMatch(/Max two skipped: no login/);
    });

    it("sends an urgent wake to the second account when the first is at its limit (BOS-449)", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(1) });
      const urgent = (await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Urgent fix", assigneeAgentId: ctx.ceo.id })).json();
      await ctx.req("PATCH", `/api/tickets/${urgent.id}`, { urgent: true });
      await ctx.db.delete(wakes);
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2, ticketId: urgent.id });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: 1 });
      expect((await lastRun()).fundingSourceId).toBe(b.id);
    });

    it("ignores a reading whose window reset already passed, and warns when the agent's own account has no order", async () => {
      const { a, b } = await twoAccounts();
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: { "_claude/rateLimit": { unifiedWindows: { five_hour: { utilization: 0, resetsAt: Math.floor(Date.now() / 1000) - 86400 } } } } });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect((await ctx.req("POST", "/api/scheduler/tick")).json()).toMatchObject({ launched: 1 });
      expect((await lastRun()).fundingSourceId).toBe(a.id);
      await ctx.db.update(runs).set({ endedAt: new Date() });
      await ctx.db.delete(wakes);
      await ctx.db.update(fundingSources).set({ fallbackRank: null }).where(eq(fundingSources.id, a.id));
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: a.id, claudeMeta: meta(0.97) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      await ctx.req("POST", "/api/scheduler/tick");
      expect((await ctx.db.select().from(wakes))[0]!.statusReason).toMatch(/Max one has no order/);
      expect(b.id).toBeTruthy();
    });

    it("returns to the first account once its stored 0.99 reset time passes without a fresh quota report (BOS-4283)", async () => {
      ctx = await setup({ agent: 5 });
      const alpha = (await ctx.req("POST", "/api/funding-sources", { name: "Plan Alpha", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json();
      const sec = (await ctx.req("POST", "/api/secrets", { name: "Plan Beta login", kind: "claude_oauth_token", value: "sk-ant-oat01-abcdefghijklmnop" })).json().secret.id as string;
      const beta = (await ctx.req("POST", "/api/funding-sources", { name: "Plan Beta", kind: "subscription", provider: "anthropic", fallbackRank: 2, secretId: sec })).json();
      await ctx.req("PATCH", `/api/agents/${ctx.ceo.id}`, { fundingSourceId: alpha.id });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: alpha.id, claudeMeta: meta(0.99) });
      await ctx.req("POST", "/api/quota-samples", { fundingSourceId: beta.id, claudeMeta: meta(0.13) });
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 1 });
      const firstRun = await lastRun();
      expect(firstRun.fundingSourceId).toBe(beta.id);

      // The stored reset time passes with no new quota report on Plan Alpha: the next run returns to Plan Alpha.
      await ctx.db.update(quotaSamples).set({ resetsAt: new Date(Date.now() - 60_000) }).where(eq(quotaSamples.fundingSourceId, alpha.id));
      await ctx.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, firstRun.id));
      await ctx.db.delete(wakes);
      await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });
      expect(await ctx.tick()).toMatchObject({ launched: 1 });
      const secondRun = (await ctx.db.select().from(runs)).find((r) => r.id !== firstRun.id)!;
      expect(secondRun.fundingSourceId).toBe(alpha.id);
    });

    it("refuses a ranked account that is not a Claude subscription", async () => {
      ctx = await setup({ agent: 5 });
      const res = await ctx.req("POST", "/api/funding-sources", { name: "Plain", kind: "api_credit", provider: "anthropic", fallbackRank: 1 });
      expect(res.statusCode).toBe(400);
    });
  });
});

// BOS-3609: a non-Claude model is never booked to, or switched onto, a Claude subscription. An agent stored
// with a model its own source can't serve (kimi on Claude Max, from before the save path refused it) pays from
// the source that actually serves it, so the run leaves the Claude card and counts on the right one.
describe("a non-Claude model is never booked to a Claude subscription (BOS-3609)", () => {
  it("books a kimi run to the Ollama account, not the agent's Claude Max or another Claude account", async () => {
    ctx = await setup();
    // Two ordered Claude Max accounts (so the account switch would otherwise move the run between them) and Ollama.
    const max1 = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json() as { id: string };
    const max2 = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 2 })).json() as { id: string };
    const ollama = (await ctx.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    // Stored directly (bypassing the save path), as the rows from before the fix could be: kimi paid from Claude Max 1.
    await ctx.db.update(agents).set({ model: "ollama-cloud/kimi-k3.1-pro", agentKind: "opencode", fundingSourceId: max1.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Kimi work", assigneeAgentId: ctx.ceo.id });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });

    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    expect(ctx.commands[0]).toMatchObject({ model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: ollama.id });
    const [run] = await ctx.db.select().from(runs).where(eq(runs.agentId, ctx.ceo.id));
    expect(run!.fundingSourceId).toBe(ollama.id);
    expect(run!.fundingSourceId).not.toBe(max1.id);
    expect(run!.fundingSourceId).not.toBe(max2.id);
  });

  it("still switches an agent on a Claude model between the ordered Claude accounts", async () => {
    ctx = await setup();
    const max1 = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max 1", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json() as { id: string };
    const max2 = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 2 })).json() as { id: string };
    await ctx.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" });
    await ctx.db.update(agents).set({ model: "claude-sonnet-4-5", agentKind: "claude", fundingSourceId: max1.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.req("POST", `/api/projects/${ctx.project.id}/tickets`, { title: "Claude work", assigneeAgentId: ctx.ceo.id });
    await ctx.req("POST", `/api/agents/${ctx.ceo.id}/wake`, { priority: 2 });

    expect(await ctx.tick()).toMatchObject({ launched: 1 });
    const [run] = await ctx.db.select().from(runs).where(eq(runs.agentId, ctx.ceo.id));
    expect([max1.id, max2.id]).toContain(run!.fundingSourceId);
    expect(run!.fundingSourceId).not.toBe(
      (await ctx.db.select().from(fundingSources).where(eq(fundingSources.provider, "ollama")))[0]!.id,
    );
  });
});

// BOS-2365 (background lane): two small scheduler helpers that take plain values (no clock, no
// database), so made-up values pin their exact behaviour.
describe("isReplyLane (BOS-2365)", () => {
  it("is true only for the two reply-lane reasons", () => {
    expect(isReplyLane("ceo reply")).toBe(true);
    expect(isReplyLane("update alert")).toBe(true);
  });

  it("is false for every other wake reason", () => {
    expect(isReplyLane("ticket watch")).toBe(false);
    expect(isReplyLane("wiki upkeep")).toBe(false);
    expect(isReplyLane("chat")).toBe(false);
  });

  it("matches the whole reason, not a piece of it, and is case-sensitive", () => {
    expect(isReplyLane("")).toBe(false);
    expect(isReplyLane("reply")).toBe(false);
    expect(isReplyLane("ceo reply please")).toBe(false);
    expect(isReplyLane("CEO reply")).toBe(false);
    expect(isReplyLane("ceo reply ")).toBe(false);
    expect(isReplyLane("update")).toBe(false);
  });
});

describe("noCheckoutNote (BOS-2365)", () => {
  it("names the folder the run started in and says it is not a repo copy", () => {
    const note = noCheckoutNote("/ws/agents/basil");
    expect(note).toContain("it started in /ws/agents/basil, which is not a copy of the repo");
  });

  it("starts on its own lines and warns against editing, checking or making a worktree", () => {
    const note = noCheckoutNote("/ws/agents/basil");
    expect(note.startsWith("\n\n")).toBe(true);
    expect(note).toContain("has no ticket checkout");
    expect(note).toContain("Don't edit code, run checks or create a worktree here");
    expect(note).toContain("work on a run woken on that ticket");
  });

  it("puts the folder in verbatim, even when it is empty or has awkward characters", () => {
    expect(noCheckoutNote("")).toContain("it started in , which is not a copy of the repo");
    expect(noCheckoutNote("/ws/my agent's folder")).toContain("it started in /ws/my agent's folder, which is not");
    expect(noCheckoutNote("/ws/a \"quoted\" name")).toContain('it started in /ws/a "quoted" name, which is not');
  });

  it("gives the same text for the same folder every time", () => {
    expect(noCheckoutNote("/ws/x")).toBe(noCheckoutNote("/ws/x"));
  });
});
