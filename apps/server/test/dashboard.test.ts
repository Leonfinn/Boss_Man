import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { shareHeldReason, type RunnerCommand, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, decisions, fundingSources, reviewHolds, reviewRequests, runners, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { dashboardService, runResult } from "../src/services/dashboard.js";
import { seedTeam } from "./helpers.js";
import { expectCurrentTeamOnly } from "./helpers.js";
import { NO_LIST_PRICE_CHECK } from "../src/services/cost-check.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  return { ...built, db, close, req, company, worker, project, sent, emit, starts };
}


describe("dashboard (R74)", () => {
  it("sorts how runs ended", () => {
    expect([runResult("end_turn"), runResult("error: rate limited"), runResult("interrupted"), runResult(null)]).toEqual(["succeeded", "failed", "other", "other"]);
  });

  it("shows what agents are doing, the headline numbers and the last 14 days", async () => {
    const c = (ctx = await setup());
    const a = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Fix login", assigneeAgentId: c.worker.id })).json() as { id: string };
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Blocked one", state: "blocked" });
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Later" });
    await c.scheduler.tick();
    const run = c.starts()[0]!;
    let data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json();
    expect(data.agents[0]).toMatchObject({ name: "Engineer", run: { id: run.runId, ticket: "Fix login", result: "running" } });
    expect(data.stats).toMatchObject({ agents: 3, running: 1, paused: 1, inProgress: 1, inReview: 0, open: 3, blocked: 1, decisionsWaiting: 0 });

    await c.emit({ type: "run.ended", runId: run.runId, stopReason: "end_turn", error: null });
    await c.decisions.raise({ companyId: c.company.id, agentId: null, question: "Which?", options: ["A", "B"], recommended: "A" });
    data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json();
    expect(data.agents.find((x: { name: string }) => x.name === "Engineer").run.result).toBe("succeeded");
    expect(data.stats.decisionsWaiting).toBe(1);
    expect(data.runsByDay).toHaveLength(14);
    expect(data.runsByDay.at(-1)).toMatchObject({ succeeded: 1, failed: 0 });
    expect(data.ticketsByDay.at(-1)).toMatchObject({ in_progress: 1, blocked: 1, backlog: 1 });
    expect(data.recentTickets.map((t: { id: string }) => t.id)).toContain(a.id);
  });
  // BOS-3652: each card shows the agent's current setup (its saved model and the account that pays for it),
  // not the model its last run happened to use, and an agent with no model set carries null so the card shows no line.
  it("each agent card carries its current model setup, and null when none is set", async () => {
    const c = (ctx = await setup());
    const sub = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await c.db.update(agents).set({ model: "claude-opus-5-5", fundingSourceId: sub.id }).where(eq(agents.id, c.worker.id));
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as {
      agents: Array<{ id: string; name: string; model?: string | null; agentKind?: string | null; provider?: string | null; funding?: string | null }>;
    };
    expect(data.agents.find((a) => a.id === c.worker.id)).toMatchObject({ model: "claude-opus-5-5", agentKind: "claude", provider: "anthropic", funding: "Claude Max" });
    // Every other agent in this fixture has no model: null, never undefined or an empty string.
    expect(data.agents.filter((a) => a.id !== c.worker.id).every((a) => a.model === null)).toBe(true);
  });
  // BOS-4055: retiring an agent (which also sets `paused`) must drop it from the Dashboard's list and figures,
  // so it is not shown as "Paused"; a paused-but-not-retired agent still shows as paused.
  it("leaves retired agents off the list and figures, and keeps a paused agent as paused", async () => {
    const c = (ctx = await setup());
    const team = await seedTeam(c.db, c.company.id);
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as {
      agents: Array<{ id: string; name: string; paused: boolean }>;
      stats: { agents: number; paused: number };
    };
    expect(data.agents.map((a) => a.id)).not.toContain(team.retired);
    expect(data.agents.map((a) => a.id)).toContain(team.active);
    expect(data.agents.map((a) => a.id)).toContain(team.paused);
    expectCurrentTeamOnly(data.agents, team, (a) => a.id, "The dashboard's agent cards");
    expect(data.agents.find((a) => a.id === team.paused)).toMatchObject({ paused: true });
    // CEO + Engineer + PA + seeded active + seeded paused: the retired agent is not counted anywhere.
    expect(data.stats.agents).toBe(5);
    // The PA (starts paused) + the seeded paused agent; the retired one is not counted even though it is paused.
    expect(data.stats.paused).toBe(2);
  });
  // BOS-3162: Recent tasks tags a repeating job parked to a date with that date, not "Blocked"; a real block or a past date stays plain.
  it("recent tasks carry the parked-until date only for a repeating job parked to a date still ahead", async () => {
    const c = (ctx = await setup());
    const make = async (title: string) => ((await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title })).json() as { id: string }).id;
    const ahead = new Date(Date.now() + 5 * 86_400_000);
    const past = new Date(Date.now() - 86_400_000);
    const parked = await make("Weekly sweep");
    const notRecurring = await make("One-off with a date");
    const pastDate = await make("Weekly sweep, date passed");
    const plain = await make("Really blocked");
    await c.db.update(tickets).set({ systemState: "blocked", recurring: true, blockedUntil: ahead }).where(eq(tickets.id, parked));
    await c.db.update(tickets).set({ systemState: "blocked", recurring: false, blockedUntil: ahead }).where(eq(tickets.id, notRecurring));
    await c.db.update(tickets).set({ systemState: "blocked", recurring: true, blockedUntil: past }).where(eq(tickets.id, pastDate));
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, plain));
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { recentTickets: Array<{ id: string; state: string; parkedUntil?: string }> };
    const row = (id: string) => data.recentTickets.find((t) => t.id === id)!;
    expect(row(parked)).toMatchObject({ state: "blocked", parkedUntil: ahead.toISOString() });
    expect(row(notRecurring).parkedUntil).toBeUndefined();
    expect(row(pastDate).parkedUntil).toBeUndefined();
    expect(row(plain).parkedUntil).toBeUndefined();
  });
  // BOS-3711: the Dashboard's Recent tasks carry the same stage facts as the Board (review sub-stage, owner wait), so
  // its tag reads "Being checked", "Approved, merging", "Passed, held" and "Waiting for you" on the same ticket.
  it("recent tasks carry the review sub-stage and owner wait", async () => {
    const c = (ctx = await setup());
    const make = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) => {
      const id = ((await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title })).json() as { id: string }).id;
      if (Object.keys(over).length) await c.db.update(tickets).set(over).where(eq(tickets.id, id));
      return id;
    };
    const checking = await make("Being checked", { systemState: "review", checkHoldAt: new Date() });
    const merging = await make("Approved and merging", { systemState: "review", pullRequestUrl: "https://example.com/acme/app/pull/1" });
    const held = await make("Passed and held", { systemState: "review" });
    await c.db.insert(reviewRequests).values({ ticketId: held, kind: "code", reviewerAgentId: c.worker.id, round: 1, status: "approved" });
    await c.db.insert(reviewHolds).values({ ticketId: held, reason: "keep it back" });
    const waiting = await make("Owner to answer");
    const d = await c.decisions.raise({ companyId: c.company.id, agentId: null, question: "Ship it?", options: ["Yes", "No"], recommended: "Yes" });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: waiting, blockerDecisionId: d!.id });
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { recentTickets: Array<{ id: string; reviewStage?: string | null; waitingOnOwner?: boolean }> };
    const row = (id: string) => data.recentTickets.find((t) => t.id === id)!;
    expect(row(checking).reviewStage).toBe("checking");
    expect(row(merging).reviewStage).toBe("merging");
    expect(row(held).reviewStage).toBe("held");
    expect(row(waiting).waitingOnOwner).toBe(true);
  });

  it("counts subscription use in tokens, and only API use as money spent", async () => {
    const c = (ctx = await setup());
    const sub = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const payg = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
    await c.req("PATCH", `/api/agents/${c.worker.id}`, { fundingSourceId: sub.id });
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Fix login", assigneeAgentId: c.worker.id });
    await c.scheduler.tick();
    const run = c.starts()[0]!;
    // A subscription run reports a list-price cost; it isn't money spent.
    await c.emit({ type: "run.cost", runId: run.runId, fundingSourceId: sub.id, costMicrosDelta: 5_000_000, model: "claude-opus-5-5" });
    await c.emit({ type: "run.ended", runId: run.runId, stopReason: "end_turn", error: null, usage: { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 2_100_000, cachedWriteTokens: 35_000 } });
    let stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats;
    // BOS-3428: the subscription token figure counts all four kinds, cache reads and writes included (they are most of a run).
    expect(stats).toMatchObject({ monthCostMicros: 0, monthSubscriptionTokens: { input: 1200, output: 300, cacheRead: 2_100_000, cacheWrite: 35_000 }, monthSubscriptionRuns: 1, monthSubscriptionUnrecorded: 0 });

    // A pay-as-you-go run is money. Moving off the plan is the owner's confirmed second press (BOS-3335).
    await c.req("PATCH", `/api/agents/${c.worker.id}`, { fundingSourceId: payg.id, confirmFunding: true });
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Another", assigneeAgentId: c.worker.id });
    await c.scheduler.tick();
    const second = c.starts().at(-1)!;
    await c.emit({ type: "run.cost", runId: second.runId, fundingSourceId: payg.id, costMicrosDelta: 2_500_000, model: "claude-opus-5-5" });
    stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats;
    expect(stats).toMatchObject({ monthCostMicros: 2_500_000, monthSubscriptionRuns: 1 });
  });
  // BOS-3381 review: the "Spent" coverage must count the same runs as the money total, so a subscription run on an
  // unpriced model (not money, R67) does not raise a false "no price" note beside a correct API figure.
  it("leaves subscription runs out of the Spent coverage, and names an unpriced money run", async () => {
    const c = (ctx = await setup());
    const [sub] = await c.db.insert(fundingSources).values({ name: "Synth", kind: "subscription", provider: "synthetic" }).returning();
    const [payg] = await c.db.insert(fundingSources).values({ name: "API", kind: "api_payg", provider: "anthropic" }).returning();
    await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Money run", assigneeAgentId: c.worker.id });
    await c.scheduler.tick();
    const run = c.starts()[0]!;
    await c.emit({ type: "run.cost", runId: run.runId, fundingSourceId: payg!.id, costMicrosDelta: 2_500_000, model: "claude-opus-5-5" });
    await c.emit({ type: "run.ended", runId: run.runId, stopReason: "end_turn", error: null });
    // An unpriced money run: named in the coverage. A subscription run on an unpriced model: not money, so not named.
    await c.db.insert(runs).values({ companyId: c.company.id, fundingSourceId: payg!.id, model: "brand-new-model", costCheck: NO_LIST_PRICE_CHECK, startedAt: new Date(), inputTokens: 1000, outputTokens: 0 });
    await c.db.insert(runs).values({ companyId: c.company.id, fundingSourceId: sub!.id, model: "synthetic-x", costCheck: NO_LIST_PRICE_CHECK, startedAt: new Date() });
    const stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats as { monthCostCoverage: { unpricedRuns: number; unpricedModels: string[] } };
    expect(stats.monthCostCoverage.unpricedRuns).toBe(1);
    expect(stats.monthCostCoverage.unpricedModels).toEqual(["brand-new-model"]);
  });
  // BOS-672: the latest run comes from one index read per agent, and the day charts are counted in SQL by UTC day.
  it("picks each agent's newest run and counts runs on the UTC day they ended", async () => {
    const c = (ctx = await setup());
    const now = new Date("2026-11-07T00:30:00Z");
    const at = (iso: string) => new Date(iso);
    await c.db.insert(runs).values([
      { companyId: c.company.id, agentId: c.worker.id, startedAt: at("2026-11-06T23:00:00Z"), endedAt: at("2026-11-06T23:59:59Z"), outcome: "error: boom" },
      { companyId: c.company.id, agentId: c.worker.id, startedAt: at("2026-11-07T00:00:00Z"), endedAt: at("2026-11-07T00:00:01Z"), outcome: "end_turn" },
      { companyId: c.company.id, agentId: c.worker.id, startedAt: at("2026-11-05T10:00:00Z"), endedAt: at("2026-11-05T11:00:00Z"), outcome: "interrupted" },
      // Ended before the 14-day window: not on the chart.
      { companyId: c.company.id, agentId: c.worker.id, startedAt: at("2026-10-01T10:00:00Z"), endedAt: at("2026-10-01T11:00:00Z"), outcome: "end_turn" },
    ]);
    const data = await dashboardService(c.db, { now: () => now }).get(c.company.id);
    expect(data.agents.find((a) => a.name === "Engineer")!.run).toMatchObject({ result: "succeeded", startedAt: at("2026-11-07T00:00:00Z") });
    expect(data.runsByDay.slice(-3)).toEqual([
      { day: "2026-11-05", succeeded: 0, failed: 0, other: 1 },
      { day: "2026-11-06", succeeded: 0, failed: 1, other: 0 },
      { day: "2026-11-07", succeeded: 1, failed: 0, other: 0 },
    ]);
    expect(data.runsByDay.reduce((n, d) => n + d.succeeded + d.failed + d.other, 0)).toBe(3);
  });
  it("counts only work that can move as in progress, and counts next up, being checked and merged apart (BOS-1909)", async () => {
    const c = (ctx = await setup());
    const mk = async (title: string) => ((await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title, assigneeAgentId: c.worker.id })).json() as { id: string }).id;
    const [work, merged, next, checking] = [await mk("Working"), await mk("Merged"), await mk("Next"), await mk("Checking")];
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, work));
    await c.db.update(tickets).set({ systemState: "watching", mergedAt: new Date(), mergeCommit: "abc1234" }).where(eq(tickets.id, merged));
    await c.db.update(tickets).set({ systemState: "ready", nextUpAt: new Date() }).where(eq(tickets.id, next));
    await c.db.update(tickets).set({ systemState: "review", checkHoldAt: new Date() }).where(eq(tickets.id, checking));
    const stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats;
    expect(stats).toMatchObject({ inProgressCounted: 1, nextUp: 1, beingChecked: 1, watching: 1 });
    const agent = ((await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ id: string; beingChecked: number; nextUp: number }>).find((x) => x.id === c.worker.id)!;
    expect(agent).toMatchObject({ beingChecked: 1, nextUp: 1 });
  });
  it("counts an in-progress ticket with its own check queued as being checked, and never counts a recurring one (BOS-2879)", async () => {
    const c = (ctx = await setup());
    const mk = async (title: string) => ((await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title, assigneeAgentId: c.worker.id })).json() as { id: string }).id;
    const [work, waiting, tracker] = [await mk("Working"), await mk("Waits on check"), await mk("Tracker")];
    for (const id of [work, waiting, tracker]) await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
    await c.db.update(tickets).set({ recurring: true }).where(eq(tickets.id, tracker));
    await c.db.insert(checkJobs).values({ companyId: c.company.id, projectId: c.project.id, ticketId: waiting, kind: "pre_review", scope: "quick", commit: "abc1234", tree: "def5678", state: "queued" });
    const stats = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats;
    expect(stats).toMatchObject({ inProgressCounted: 1, beingChecked: 1 });
  });
  it("shows a ticket under its state, even when its column was left behind by an older move", async () => {
    const c = (ctx = await setup());
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Research" })).json() as { id: string };
    // Before #49, an agent's set_ticket_state changed the state but not the column.
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    const board = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ systemState: string; tickets: Array<{ id: string }> }> };
    expect(board.columns.find((col) => col.systemState === "review")!.tickets.map((x) => x.id)).toEqual([t.id]);
    expect(board.columns.find((col) => col.systemState === "backlog")!.tickets).toEqual([]);
    expect((await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().stats).toMatchObject({ inProgress: 0, inReview: 1 });
  });
});

describe("QA: home screen 'Need your answer' equals the Decisions menu badge (BOS-969)", () => {
  it("counts only the cards the owner can act on now: not ones back with an agent, CEO-tier or lesson ones", async () => {
    const c = (ctx = await setup());
    const ask = (question: string) => c.decisions.raise({ companyId: c.company.id, agentId: null, question, options: ["A", "B"], recommended: "A" });
    await ask("Plain one?");
    await ask("Another plain one?");
    // A merge card whose ticket is back with an agent: nothing for the owner to do yet.
    const sentBack = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Sent back", assigneeAgentId: c.worker.id })).json() as { id: string };
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, sentBack.id));
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "approval", tier: "owner", question: "Merge and ship?", options: ["Run the check again", "Send it back to the agent"], recommendedOption: "Run the check again", context: { type: "check_stuck", ticketId: sentBack.id, command: "scripts/check-all.sh", output: "failed" } as never });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", tier: "owner", question: "Lesson?", options: ["Apply", "Skip"], recommendedOption: "Skip", context: { type: "lesson", lesson: "Say it plainly." } as never });
    const tally = (await c.req("GET", "/api/decisions/tally")).json() as { open: number; waiting: number };
    expect(tally).toMatchObject({ open: 2, waiting: 1 });
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json();
    expect(data.stats.decisionsWaiting).toBe(tally.open);
  });
});

describe("dashboard health lines (BOS-1507)", () => {
  type Health = { runner: { registered: boolean; connected: boolean } | null; usage: { agents: number; accounts: string[]; firstResetAt: string | null } | null; update: { waiting: boolean; phase: string | null; deadline: string | null } | null };

  it("reports the runner connection, usage-limit holds and the update wait", async () => {
    const c = (ctx = await setup());
    const health = async () => (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json().health as Health;
    let h = await health();
    expect(h.runner).toMatchObject({ registered: true, connected: true });
    expect(h.usage).toMatchObject({ agents: 0, firstResetAt: null });
    expect(h.update).toEqual({ waiting: false, phase: null, deadline: null });
    const until = new Date(Date.now() + 3_600_000);
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.worker.id, reason: "ticket", status: "deferred", statusReason: "subscription weekly window nearly used up", notBefore: until });
    h = await health();
    expect(h.usage?.agents).toBe(1);
    expect(h.usage?.firstResetAt).toBe(until.toISOString());
  });

  it("counts an agent its company's share holds, and gives no reset for it (BOS-4676)", async () => {
    const c = (ctx = await setup());
    const reason = shareHeldReason({ company: "Acme", plan: "Claude Max", why: "over_share", lending: true });
    await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.worker.id, reason: "ticket", status: "deferred", statusReason: reason, notBefore: new Date(Date.now() + 3_600_000) });
    expect((await dashboardService(c.db).get(c.company.id)).health.usage).toEqual({ agents: 1, share: 1, accounts: [], firstResetAt: null });
  });

  it("greys a line that can't be read and leaves the others, and says offline when the runner is gone", async () => {
    const c = (ctx = await setup());
    const svc = dashboardService(c.db, {
      runnerConnected: () => false,
      updateWait: async () => {
        throw new Error("deploy wait unavailable");
      },
    });
    const h = (await svc.get(c.company.id)).health as Health;
    expect(h.runner).toMatchObject({ registered: true, connected: false });
    expect(h.update).toBeNull();
    expect(h.usage).not.toBeNull();
  });
});
