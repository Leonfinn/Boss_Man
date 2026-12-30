import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { DIFFERENT_APPROACH, loopGuards } from "../src/services/loop-guards.js";
import { kindRow } from "../src/services/alert-kinds.js";
import { agents, budgetPolicies, costEvents, decisions, fundingSources, runners, runs, tickets, wakes } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(loopLimits: Record<string, number> = {}, now?: () => Date) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", loopLimits, now });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
  await db.delete(wakes);
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const state = async () => (await db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0]!;
  return { ...built, db, close, req, company, ceo, worker, project, ticket, sent, emit, state };
}

const flush = () => new Promise((r) => setTimeout(r, 100));

describe("bounded review loops (R49)", () => {
  it("holds the third round of the same comment for the owner, who can send it back or stop work", async () => {
    const c = (ctx = await setup());
    const send = () => c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "changes_requested", comments: [{ path: "src/limit.ts", line: 1, body: "Read the limit from config.", code: "x" }] });
    for (let i = 0; i < 2; i++) {
      expect((await send()).json()).toMatchObject({ delivered: "the assignee will be woken with it" });
      await c.req("PATCH", `/api/tickets/${c.ticket.id}`, { state: "review" });
    }
    await c.db.delete(wakes);
    const third = (await send()).json();
    expect(third.delivered).toMatch(/^held: the review looks stuck/);
    // Only the CEO is woken, with the alert (BOS-64); the assignee isn't.
    expect((await c.db.select().from(wakes)).map((w) => [w.agentId, w.reason])).toEqual([[c.ceo.id, "ceo reply"]]);
    expect((await c.state()).systemState).toBe("blocked");
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toMatch(/the same comment has now come back 3 times: "src\/limit\.ts: Read the limit from config\."/);
    expect(d!.tier).toBe("ceo");
    expect(d!.recommendedOption).toBe("Send it back anyway");
    expect(d!.recommendedWhy).toBe("this is the first time it has got stuck, and another round may settle it");

    // The owner can still answer it first from the queue.
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Send it back anyway" });
    expect((await c.state()).systemState).toBe("in_progress");
    expect((await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id)))[0]!.note).toContain("> Read the limit from config.");
  });

  it("caps the number of rounds even when the comments differ, and stopping cancels the ticket", async () => {
    const c = (ctx = await setup({ maxRounds: 2 }));
    for (let i = 0; i < 3; i++) {
      await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "changes_requested", summary: `Round ${i + 1}: something new` });
      if (i < 2) await c.req("PATCH", `/api/tickets/${c.ticket.id}`, { state: "review" });
    }
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toMatch(/sent back 3 times/);
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Stop work on it" });
    expect(await c.state()).toMatchObject({ systemState: "done", outcome: "cancelled" });
  });
});

describe("circular failures (R50)", () => {
  it("tells the owner once when a ticket's runs keep failing the same way", async () => {
    const c = (ctx = await setup());
    const fail = async (error: string) => {
      const runId = randomUUID();
      await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id });
      await c.emit({ type: "run.ended", runId, stopReason: null, error });
      await flush();
    };
    await fail("TypeError: cannot read properties of undefined (reading 'limit') at /tmp/ws-a1b2c3d/x.ts:10:3");
    await fail("Model overloaded (529)");
    await fail("TypeError: cannot read properties of undefined (reading 'limit') at /tmp/ws-9z8y7x6/x.ts:12:9");
    // Each unknown error also raises its own "did not restart it" card at once (BOS-2357); only the circular-failure card is counted here.
    const circular = async () => (await c.db.select().from(decisions).where(eq(decisions.kind, "question"))).filter((d) => d.question.startsWith("An agent run has hit the same failure"));
    expect(await circular()).toHaveLength(0);
    await fail("TypeError: cannot read properties of undefined (reading 'limit') at /tmp/ws-q1w2e3r/x.ts:14:1");
    await fail("TypeError: cannot read properties of undefined (reading 'limit') at /tmp/ws-zzzzzzz/x.ts:15:1");
    const alerts = await circular();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.question).toMatch(/^An agent run has hit the same failure 3 times in 2 hours on "Add rate limiting"/);
  });
});

describe("a refused Claude token (BOS-2825) and the account an alert names (BOS-3395)", () => {
  type Account = { name: string; provider: "anthropic" | "openai" | "openrouter" | "ollama" | "synthetic"; kind?: "subscription" | "api_payg" };
  // The guards alone, with a stub that records what would reach the alert ladder and who it names as the account. Each
  // failure is a real run stored on `served` (or with no account of its own when `served` is null); `moveTo` then sets the
  // agent's own account to another one before the failures are recorded, as an owner does after a run has failed.
  async function guardRuns(texts: string[], served: Account | null, moveTo?: Account) {
    const { db, close } = await openPglite();
    const raised: Array<Record<string, unknown>> = [];
    const c = (await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" })).app;
    const s = await c.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${s.cookies.find((x) => x.name === "bm_session")!.value}`;
    const { company } = (await c.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "App Co" } })).json();
    const agentId = (await c.inject({ method: "POST", url: `/api/companies/${company.id}/agents`, headers: { cookie }, payload: { name: "Engineer" } })).json().id;
    const account = async (a: Account) => (await db.insert(fundingSources).values({ name: a.name, kind: a.kind ?? "subscription", provider: a.provider }).returning({ id: fundingSources.id }))[0]!.id;
    const servedId = served ? await account(served) : null;
    const movedId = moveTo ? await account(moveTo) : null;
    const runIds: string[] = [];
    for (let i = 0; i < texts.length; i++) runIds.push((await db.insert(runs).values({ companyId: company.id, agentId, fundingSourceId: servedId }).returning({ id: runs.id }))[0]!.id);
    await db.update(agents).set({ fundingSourceId: movedId ?? servedId }).where(eq(agents.id, agentId));
    const loops = loopGuards(db, { alert: async (input) => (raised.push(input as unknown as Record<string, unknown>), { id: "card" }) });
    for (const [i, text] of texts.entries()) await loops.failure({ companyId: company.id, ticketId: null, agentId, runId: runIds[i]!, text, what: "An agent run" });
    await c.close();
    await close();
    return { raised, servedId, movedId };
  }
  const CLAUDE: Account = { name: "App Co Claude", provider: "anthropic" };

  it("names the account stored on the failing run, not the one the agent is set to by the time the alert is raised (BOS-3395)", async () => {
    const limit = "App Co Claude: weekly limit reached";
    const { raised, servedId, movedId } = await guardRuns([limit, limit, limit], CLAUDE, { name: "Second Claude", provider: "anthropic" });
    expect(movedId).not.toBeNull();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("account_limit");
    expect(raised[0]!.cause).toMatchObject({ account: { fundingSourceId: servedId, name: "App Co Claude" } });
    expect((raised[0]!.cause as { account: { fundingSourceId: string } }).account.fundingSourceId).not.toBe(movedId);
  });

  it("a run with no record of an account is not given the agent's setting: the card is the company's (BOS-3395)", async () => {
    const limit = "Some Account: weekly limit reached";
    const { raised, movedId } = await guardRuns([limit, limit, limit], null, { name: "Second Claude", provider: "anthropic" });
    expect(movedId).not.toBeNull();
    expect(raised[0]!.cause).toMatchObject({ account: { fundingSourceId: "company", name: "Some Account" } });
  });

  it("reads as a refused token with the two steps, not as a usage limit", async () => {
    const { raised, servedId } = await guardRuns(["App Co Claude: invalid api key: authentication failed", "App Co Claude: invalid api key: authentication failed", "App Co Claude: invalid api key: authentication failed"], CLAUDE);
    expect(raised).toHaveLength(1);
    const q = String(raised[0]!.question);
    expect(q).toContain("Engineer can't work: Claude refused its token");
    expect(q).toContain("waiting won't fix it");
    expect(q).not.toContain("usage limit or auth error");
    expect(q).not.toContain("Last output:");
    expect(raised[0]!.cause).toMatchObject({ account: { auth: true, fundingSourceId: servedId } });
  });

  it("keeps the usage-limit words for a real limit on the same account", async () => {
    const { raised, servedId } = await guardRuns(["App Co Claude: weekly limit reached", "App Co Claude: weekly limit reached", "App Co Claude: weekly limit reached"], CLAUDE);
    const q = String(raised[0]!.question);
    expect(q).not.toContain("Claude refused the account's token");
    expect(q).toContain("Last output:");
    expect(raised[0]!.cause).toMatchObject({ account: { window: "the weekly limit", fundingSourceId: servedId } });
    expect((raised[0]!.cause as { account: { auth?: boolean } }).account.auth).toBeUndefined();
  });

  it("a refused API key at OpenAI (not a ChatGPT plan), OpenRouter, Ollama or Synthetic has its own words (BOS-5088)", async () => {
    for (const [provider, label] of [["openai", "OpenAI"], ["openrouter", "OpenRouter"], ["ollama", "Ollama"], ["synthetic", "Synthetic"]] as const) {
      const { raised } = await guardRuns([`${label} Pro: invalid api key`, `${label} Pro: invalid api key`, `${label} Pro: invalid api key`], { name: `${label} Pro`, provider, kind: "api_payg" });
      const q = String(raised[0]!.question);
      expect(q).toContain(`Engineer can't work: ${label} refused its API key.`);
      expect(q).toContain(`Open the old ${label} key`);
      expect(q).not.toContain("Claude refused the account's token");
      expect(q).not.toContain("Last output:");
    }
  });

  it("no credit left at those four providers has its own words, while a ChatGPT plan keeps the general card (BOS-5088)", async () => {
    const { raised } = await guardRuns(["OpenAI Pro: Your credit balance is too low", "OpenAI Pro: Your credit balance is too low", "OpenAI Pro: Your credit balance is too low"], { name: "OpenAI Pro", provider: "openai", kind: "api_payg" });
    const q = String(raised[0]!.question);
    expect(q).toContain("Engineer can't work: its OpenAI account has no credit left.");
    expect(q).toContain("You don't need a new key.");
    expect(q).not.toContain("Last output:");

    const plan = await guardRuns(["ChatGPT Plus: Your credit balance is too low", "ChatGPT Plus: Your credit balance is too low", "ChatGPT Plus: Your credit balance is too low"], { name: "ChatGPT Plus", provider: "openai", kind: "subscription" });
    const planQ = String(plan.raised[0]!.question);
    expect(planQ).toContain("Engineer can't work: there is a problem with its AI account.");
    expect(planQ).toContain("The error was:");
    expect(planQ).not.toContain("no credit left");
  });

  it("an Anthropic API key refusal and an empty credit balance have their own words (BOS-5088)", async () => {
    const api = { name: "API Co Anthropic", provider: "anthropic" as const, kind: "api_payg" as const };
    const key = await guardRuns(["API Co Anthropic: invalid api key: authentication failed", "API Co Anthropic: invalid api key: authentication failed", "API Co Anthropic: invalid api key: authentication failed"], api);
    const keyText = String(key.raised[0]!.question);
    expect(keyText).toContain("Engineer can't work: Anthropic refused its API key.");
    expect(keyText).toContain("Create key");
    expect(keyText).toContain("Rotate: new value");
    expect(key.raised[0]!.cause).toMatchObject({ account: { auth: true, fundingSourceId: key.servedId } });

    const credit = await guardRuns(["API Co Anthropic: Your credit balance is too low", "API Co Anthropic: Your credit balance is too low", "API Co Anthropic: Your credit balance is too low"], api);
    const creditText = String(credit.raised[0]!.question);
    expect(creditText).toContain("Engineer can't work: its Anthropic account has no credit left.");
    expect(creditText).toContain("You don't need a new key.");
    expect(credit.raised[0]!.cause).toMatchObject({ account: { auth: true, fundingSourceId: credit.servedId } });
  });

  it("a credit-balance error on a Claude plan gets the general refused-login card, not the API account no-credit card (BOS-5088)", async () => {
    const plan = { name: "Claude Max", provider: "anthropic" as const, kind: "subscription" as const };
    const { raised } = await guardRuns(["Claude Max: Your credit balance is too low", "Claude Max: Your credit balance is too low", "Claude Max: Your credit balance is too low"], plan);
    const q = String(raised[0]!.question);
    expect(q).toContain("Engineer can't work: there is a problem with its AI account.");
    expect(q).toContain('The error was: "Claude Max: Your credit balance is too low"');
    expect(q).not.toContain("no credit left");
    expect(q).not.toContain("platform.claude.com");
  });

  it("the alert's heading keeps the full card for an auth or credit failure, and counts a real limit", async () => {
    const claude = kindRow("account_limit", "owner");
    const title = claude.title!;
    expect(title({ account: { fundingSourceId: "fs-claude", name: "App Co Claude", auth: true }, agents: ["a"] }, 3)).toBeUndefined();
    expect(title({ account: { fundingSourceId: "fs-claude", name: "App Co Claude", auth: true, window: "the weekly limit" }, agents: ["a"] }, 3)).toBeUndefined();
    const limit = title({ account: { fundingSourceId: "fs-claude", name: "App Co Claude", window: "the weekly limit" } }, 1);
    expect(limit).toBe("App Co Claude: 1 run failed on the weekly limit");
  });
});

describe("spend caps (R53)", () => {
  it("stops a ticket at its cap across all runs, and raising the cap lets it go again", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/projects/${c.project.id}`, { ticketCostCapUsd: 1 });
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    for (const usd of [0.6, 0.5]) {
      const runId = randomUUID();
      await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: new Date() });
      await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId, costMicros: usd * 1e6 });
    }
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    expect(d!.question).toBe('"Add rate limiting" has used $1.10 of its $1.00 cap across all its runs. Raise the cap by half, or stop work on it?');
    expect(d!.recommendedOption).toBe("Stop work on it");
    expect(d!.recommendedWhy).toBe('the safe choice. "Add rate limiting" stops here and spends no more; other work carries on');

    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Raise the cap by half" });
    expect((await c.state()).costCapMicros).toBe(1_500_000);
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
  });

  it("keeps the end of the ticket-cap Why line with a long ticket title (BOS-3855)", async () => {
    const c = (ctx = await setup());
    await c.db.update(tickets).set({ title: "A very long ticket title that keeps going ".repeat(4).trim().slice(0, 150) }).where(eq(tickets.id, c.ticket.id));
    await c.req("PATCH", `/api/projects/${c.project.id}`, { ticketCostCapUsd: 1 });
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: new Date() });
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId, costMicros: 2_000_000 });
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    await c.scheduler.tick();
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    expect(d!.recommendedWhy!.length).toBeLessThanOrEqual(160);
    expect(d!.recommendedWhy).toMatch(/other work carries on$/);
  });

  it("asks about the ticket cap again a day after the card was answered, if the ticket is still at it (BOS-4788)", async () => {
    let clock = new Date("2026-10-20T10:00:00Z");
    const c = (ctx = await setup({}, () => clock));
    await c.req("PATCH", `/api/projects/${c.project.id}`, { ticketCostCapUsd: 1 });
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: clock });
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId, costMicros: 2e6 });
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    await c.scheduler.tick();
    const cards = () => c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    await c.db.update(decisions).set({ status: "answered", answer: "Stop work on it", answeredAt: clock }).where(eq(decisions.id, (await cards())[0]!.id));

    clock = new Date(clock.getTime() + 25 * 60 * 60_000);
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    await c.scheduler.tick();
    expect((await cards()).map((d) => d.status).sort()).toEqual(["answered", "open"]);
  });

  it("a project's monthly cap holds its new runs, asks once, leaves other projects alone and resets next month", async () => {
    let clock = new Date("2026-10-20T10:00:00Z");
    const c = (ctx = await setup({}, () => clock));
    await c.req("PATCH", `/api/projects/${c.project.id}`, { monthlyCapUsd: 1 });
    const other = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Other" })).json() as { id: string };
    const otherTicket = (await c.req("POST", `/api/projects/${other.id}/tickets`, { title: "Elsewhere", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
    await c.db.delete(wakes);
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: clock });
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId, costMicros: 1_200_000, occurredAt: clock });

    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    const asked = () => c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    expect((await asked())[0]!.question).toMatch(/^Customer app reached its monthly cap of \$1\.00/);
    expect((await asked())[0]!.recommendedOption).toBe("Keep it paused");
    expect((await asked())[0]!.recommendedWhy).toBe("the safe choice. Customer app stays paused until next month and spends no more");

    clock = new Date(clock.getTime() + 6 * 60_000);
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    expect(await asked()).toHaveLength(1);

    await c.scheduler.wake({ agentId: c.worker.id, ticketId: otherTicket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });

    // Next month the spend no longer counts.
    clock = new Date("2026-11-01T00:10:00Z");
    await c.db.delete(runs).where(eq(runs.ticketId, otherTicket.id));
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
    expect(await asked()).toHaveLength(1);
  });

  it("raising a project's monthly cap by half lets it go again", async () => {
    const c = (ctx = await setup());
    await c.req("PATCH", `/api/projects/${c.project.id}`, { monthlyCapUsd: 1 });
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: new Date() });
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, runId, costMicros: 1_100_000 });
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Raise the cap by half" });
    expect(((await c.req("GET", `/api/companies/${c.company.id}/projects`)).json() as Array<{ monthlyCapMicros: number }>)[0]!.monthlyCapMicros).toBe(1_500_000);
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
  });

  it("an instance-wide budget pauses every company, and project budgets now count too", async () => {
    const c = (ctx = await setup());
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    await c.req("POST", "/api/cost-events", { fundingSourceId: fs.id, companyId: c.company.id, costUsd: 5 });
    const instance = (await c.req("POST", "/api/budget-policies", { scopeKind: "instance", windowKind: "lifetime", limitUsd: 3, onLimit: "pause" })).json();
    expect(instance.scopeId).toBe("00000000-0000-0000-0000-000000000000");
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "start" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    expect((await c.req("POST", "/api/budget-policies", { scopeKind: "company", windowKind: "lifetime", limitUsd: 3, onLimit: "pause" })).statusCode).toBe(400);
  });

  it("a paused project budget stops that project's tickets", async () => {
    const c = (ctx = await setup());
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, projectId: c.project.id, costMicros: 2_000_000 });
    await c.req("POST", "/api/budget-policies", { scopeKind: "project", scopeId: c.project.id, windowKind: "lifetime", limitUsd: 1, onLimit: "pause" });
    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
    expect((await c.db.select().from(wakes).where(and(eq(wakes.ticketId, c.ticket.id), eq(wakes.status, "deferred"))))[0]!.statusReason).toBe("budget limit reached");
  });

  it("a soft budget asks the owner once and lets work carry on; the answer raises it or makes it a hard stop", async () => {
    const c = (ctx = await setup());
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, costMicros: 2_000_000 });
    const policy = (await c.req("POST", "/api/budget-policies", { scopeKind: "company", scopeId: c.company.id, windowKind: "lifetime", limitUsd: 1.5, onLimit: "ask" })).json();

    await c.scheduler.wake({ agentId: c.worker.id, ticketId: c.ticket.id, reason: "assigned" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 1 });
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "check in" });
    await c.scheduler.tick();
    const asks = await c.db.select().from(decisions).where(eq(decisions.kind, "budget"));
    expect(asks).toHaveLength(1);
    expect(asks[0]!.question).toBe("App Co has used $2.00 of a $1.50 budget in total. Work carries on, because this limit only asks. Raise it by half, make it a hard stop, or leave it as it is?");
    expect(asks[0]!.recommendedOption).toBe("Leave it");
    expect(asks[0]!.recommendedWhy).toBe("the safe choice. The budget stays at $1.50 and still only asks, so work and spending carry on");

    await c.req("POST", `/api/decisions/${asks[0]!.id}/answer`, { answer: "Raise it by half" });
    expect((await c.db.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id)))[0]!.limitMicros).toBe(2_250_000);

    // Past the new limit it asks again, and a hard stop then pauses the company's work.
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, costMicros: 1_000_000 });
    await c.db.update(runs).set({ endedAt: new Date() });
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "again" });
    await c.scheduler.tick();
    const [again] = await c.db.select().from(decisions).where(and(eq(decisions.kind, "budget"), eq(decisions.status, "open")));
    await c.req("POST", `/api/decisions/${again!.id}/answer`, { answer: "Make it a hard stop" });
    await c.db.update(runs).set({ endedAt: new Date() });
    await c.scheduler.wake({ agentId: c.ceo.id, reason: "once more" });
    expect(await c.scheduler.tick()).toMatchObject({ launched: 0, deferred: 1 });
  });
});

// BOS-3382: a cap whose agents ran an unpriced model can't be measured by summing priced cost, so it must not read "ok".
describe("budget caps with unpriced runs (BOS-3382)", () => {
  const unpriced = (c: Awaited<ReturnType<typeof setup>>, model: string, at = new Date()) =>
    c.db.insert(runs).values({ companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, model, inputTokens: 1000, outputTokens: 0, costCheck: "skipped:no_list_price", startedAt: at, endedAt: at });

  it("a project cap whose agents have unpriced runs reports 'not measurable for N runs', and a priced run over the cap still trips it", async () => {
    const c = (ctx = await setup());
    await c.req("POST", "/api/budget-policies", { scopeKind: "project", scopeId: c.project.id, windowKind: "calendar_month", limitUsd: 5, onLimit: "pause" });
    // Two runs on a model no one prices, in this month's window.
    await unpriced(c, "brand-new-model");
    await unpriced(c, "brand-new-model");
    let row = ((await c.req("GET", "/api/budgets")).json() as Array<{ status: { state: string; action: string | null; unpriced?: { runs: number; models: string[] } } }>)[0]!;
    expect(row.status.state).toBe("not measurable");
    expect(row.status.action).toBeNull();
    expect(row.status.unpriced).toEqual({ runs: 2, models: ["brand-new-model"] });

    // Priced spend over the cap still trips it: the priced sum outranks "not measurable".
    const fs = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_payg", provider: "anthropic" })).json();
    const runId = randomUUID();
    await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId: c.ticket.id, endedAt: new Date() });
    await c.db.insert(costEvents).values({ fundingSourceId: fs.id, companyId: c.company.id, projectId: c.project.id, runId, costMicros: 6_000_000 });
    row = ((await c.req("GET", "/api/budgets")).json() as Array<{ status: { state: string; action: string | null } }>)[0]!;
    expect(row.status).toMatchObject({ state: "exceeded", action: "pause" });
  });

  it("raises the 'not measurable' card once per cap and window, to the CEO first", async () => {
    const c = (ctx = await setup());
    await c.req("POST", "/api/budget-policies", { scopeKind: "project", scopeId: c.project.id, windowKind: "calendar_month", limitUsd: 5, onLimit: "ask" });
    await unpriced(c, "brand-new-model");
    await c.scheduler.slow();
    const cards = () => c.db.select().from(decisions).where(like(decisions.dedupeKey, "budget-not-measurable:%"));
    const first = await cards();
    expect(first).toHaveLength(1);
    expect(first[0]!.tier).toBe("ceo");
    expect(String(first[0]!.question)).toContain("can't be measured");
    expect(String(first[0]!.question)).toContain("1 run used brand-new-model");
    // A second sweep in the same window raises nothing more.
    await c.scheduler.slow();
    expect(await cards()).toHaveLength(1);
  });
});

describe("stuck review card: move the checks to after the merge (BOS-422)", () => {
  const LIVE_CHECK = "Answers on a real host from the owner's own machine";
  it("offers the move only when the reviewers fail nothing but a live check, and the move flags it", async () => {
    const c = (ctx = await setup({ maxRounds: 1 }));
    await c.db.update(tickets).set({ acceptanceCriteria: [LIVE_CHECK, "Health check returns 200"] }).where(eq(tickets.id, c.ticket.id));
    const send = (summary: string) => c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "changes_requested", summary });
    await send(`Criterion 1 fails: ${LIVE_CHECK}`);
    await c.req("PATCH", `/api/tickets/${c.ticket.id}`, { state: "review" });
    await send(`Criterion 1 fails: ${LIVE_CHECK}`);
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.options).toEqual(["Send it back anyway", "Stop work on it", "Move these checks to after the merge"]);
    expect(d!.recommendedOption).toBe("Move these checks to after the merge");
    expect(d!.recommendedWhy).toBe("this check can only be made once the work is live, so another review round can't pass it");
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Move these checks to after the merge" });
    expect((await c.state()).acceptanceCriteria).toEqual([{ text: LIVE_CHECK, after: "merge" }, "Health check returns 200"]);
    expect((await c.state()).systemState).not.toBe("blocked");
  });

  it("does not offer it when a before-merge criterion or a line comment fails too", async () => {
    const c = (ctx = await setup({ maxRounds: 1 }));
    await c.db.update(tickets).set({ acceptanceCriteria: [LIVE_CHECK, "Health check returns 200"] }).where(eq(tickets.id, c.ticket.id));
    await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "changes_requested", summary: "Round 1" });
    await c.req("PATCH", `/api/tickets/${c.ticket.id}`, { state: "review" });
    await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "changes_requested", summary: `Fails: ${LIVE_CHECK}. Fails: Health check returns 200`, comments: [] });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.options).toEqual(["Send it back anyway", "Stop work on it"]);
  });

  it("does not offer it when one of two failing reviewers fails a before-merge criterion or leaves a line comment", async () => {
    for (const other of [{ notes: "Criterion 2 fails: Health check returns 200", comments: [] }, { notes: `Criterion 1 fails: ${LIVE_CHECK}`, comments: [{ path: "a.ts", line: 1, body: "rename" }] }]) {
      const c = (ctx = await setup({ maxRounds: 0 }));
      await c.db.update(tickets).set({ acceptanceCriteria: [LIVE_CHECK, "Health check returns 200"] }).where(eq(tickets.id, c.ticket.id));
      const mine = { notes: `Criterion 1 fails: ${LIVE_CHECK}`, comments: [] };
      await loopGuards(c.db, { limits: { maxRounds: 0 } }).reviewRound({ ticketId: c.ticket.id, reviewer: "both", comments: other.comments, message: `${mine.notes}\n\n${other.notes}`, parts: [mine, other] });
      const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
      expect(d!.options).toEqual(["Send it back anyway", "Stop work on it"]);
      await ctx.app.close();
      await ctx.close();
      ctx = undefined;
    }
  });
});

describe("DIFFERENT_APPROACH", () => {
  it("names the count, with 'rd' only for 3 and 'th' otherwise", () => {
    expect(DIFFERENT_APPROACH(3)).toContain("the 3rd time");
    for (const n of [2, 4, 5, 10, 13, 100]) {
      const text = DIFFERENT_APPROACH(n);
      expect(text).toContain(`the ${n}th time`);
      expect(text).not.toContain("rd time");
    }
  });

  it("starts a new paragraph and tells the agent to find the root cause and take a different approach", () => {
    for (const n of [3, 7]) {
      const text = DIFFERENT_APPROACH(n);
      expect(text.startsWith("\n\nThis is the ")).toBe(true);
      expect(text).toContain("take a different approach");
      expect(text).toContain("raise a decision");
    }
  });
});
