import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { AGENT_TEMPLATES } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, ceoChapters, fundingSources, runners, runs, settings, tickets, wakes } from "../src/db/schema.js";
import { UNPAID_AGENT_BACKFILL_DONE, linkUnpaidDefaultAgentsOnce, teamCostLine } from "../src/services/agents.js";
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
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  return { ...built, db, close, req, company, ceo, project, sent, emit };
}

describe("the Agents tab (R62)", () => {
  it("stars an agent, and the star persists in the company's agent list", async () => {
    const c = (ctx = await setup());
    const sam = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Sam", template: "scrum-master" })).json() as { id: string };
    const starredIn = async () => ((await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ id: string; starred: boolean }>).find((x) => x.id === sam.id)!.starred;
    expect(await starredIn()).toBe(false);
    expect((await c.req("PATCH", `/api/agents/${sam.id}`, { starred: true })).statusCode).toBe(200);
    expect(await starredIn()).toBe(true);
    const companies = (await c.req("GET", "/api/companies")).json() as Array<{ agents: Array<{ id: string; starred: boolean }> }>;
    expect(companies[0]!.agents.find((x) => x.id === sam.id)!.starred).toBe(true);
  });

  it("hires from a template, whose title and instructions reach the agent's prompt", async () => {
    const c = (ctx = await setup());
    const { templates } = (await c.req("GET", "/api/agent-templates")).json() as { templates: typeof AGENT_TEMPLATES };
    expect(templates.map((t) => t.title)).toEqual(["Engineer", "Researcher", "Designer", "QA", "Writer", "Scrum Master", "Assistant", "Senior Developer", "Security Reviewer", "Adversarial Reviewer", "Senior Infrastructure Engineer", "Product Manager", "Release Manager", "Data & Analytics", "Support"]);
    const hired = await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Sam", template: "scrum-master" });
    expect(hired.statusCode).toBe(201);
    const sam = hired.json() as { id: string; title: string; instructions: string; template: string };
    expect(sam).toMatchObject({ title: "Scrum Master", template: "scrum-master" });
    expect(sam.instructions).toContain("keep the owner and the CEO informed");
    expect((await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "X", template: "astronaut" })).statusCode).toBe(422);

    await c.req("PATCH", `/api/agents/${sam.id}`, { model: "deepseek/deepseek-4.1-flash", thinking: "low" });
    await c.req("POST", `/api/agents/${sam.id}/wake`, { note: "Say hello." });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === sam.id)!;
    expect(start.prompt).toContain("You are Sam, the Scrum Master of App Co, working through Boss Man.");
    expect(start.prompt).toContain("Your instructions from the owner:");
    expect(start.prompt).toContain("You report; you do not do the work");
    // The model comes from the agent's setting, which wins over any model its instructions name.
    expect(start.prompt).toContain("Your model is set in Boss Man: deepseek/deepseek-4.1-flash, with low thinking. If anything in your instructions names a different model, this setting is the right one.");
  });

  it("a Scrum Master hired from the template becomes the watchdog's when none is picked; a second keeps the first; the owner can still change it (BOS-3257)", async () => {
    const c = (ctx = await setup());
    const hire = async (name: string, template: string) => (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name, template })).json() as { id: string; duty: string | null };
    const picked = async () => ((await c.req("GET", `/api/companies/${c.company.id}/watchdog`)).json() as { scrumMaster: { id: string } | null }).scrumMaster?.id ?? null;
    expect(await picked()).toBeNull();
    // Another template doesn't pick anybody.
    expect((await hire("Eve", "engineer")).duty).toBeNull();
    expect(await picked()).toBeNull();
    // The first Scrum Master becomes the watchdog's, and the change is in the activity log.
    const sam = await hire("Sam", "scrum-master");
    expect(sam.duty).toBe("scrum_master");
    expect(await picked()).toBe(sam.id);
    const log = await c.db.select().from(activity).where(eq(activity.companyId, c.company.id));
    expect(log.some((r) => r.kind === "settings" && r.summary.includes("Sam") && r.summary.includes("Scrum Master"))).toBe(true);
    // A second one is hired but the company keeps the one it has.
    const dee = await hire("Dee", "scrum-master");
    expect(dee.duty).toBeNull();
    expect(await picked()).toBe(sam.id);
    // The owner can still pick somebody else in Settings.
    expect((await c.req("PATCH", `/api/companies/${c.company.id}/watchdog`, { scrumMasterAgentId: dee.id })).statusCode).toBe(200);
    expect(await picked()).toBe(dee.id);
  });

  it("a company whose owner removed the Scrum Master pick gets the next template hire picked (BOS-3257)", async () => {
    const c = (ctx = await setup());
    const sam = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Sam", template: "scrum-master" })).json() as { id: string };
    await c.req("PATCH", `/api/companies/${c.company.id}/watchdog`, { scrumMasterAgentId: null });
    const dee = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Dee", template: "scrum-master" })).json() as { id: string; duty: string | null };
    expect(sam.id).not.toBe(dee.id);
    expect(dee.duty).toBe("scrum_master");
  });

  it("clears stored resume sessions when the harness or provider changes", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    await c.db.insert(ceoChapters).values({ companyId: c.company.id, agentId: c.ceo.id, number: 1, directive: "Chapter one.", acpSessionId: "claude-session" });
    const [first] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: eng.id, reason: "recovery", resumeRunId: randomUUID(), status: "queued" }).returning();
    // A harness change on the CEO drops the chapter's Claude Code session.
    await c.req("PATCH", `/api/agents/${c.ceo.id}`, { agentKind: "opencode" });
    expect((await c.db.select().from(ceoChapters).where(eq(ceoChapters.agentId, c.ceo.id)))[0]!.acpSessionId).toBeNull();
    // A harness change on a worker drops a queued recovery resume that pointed at an old session.
    await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode" });
    expect((await c.db.select().from(wakes).where(eq(wakes.id, first!.id)))[0]!.resumeRunId).toBeNull();
    // A funding-source (provider) change does the same. OpenCode can use an Anthropic API key, not a Claude plan.
    const [fund] = await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_payg", provider: "anthropic" }).returning();
    await c.req("PATCH", `/api/agents/${eng.id}`, { fundingSourceId: fund!.id });
    const [second] = await c.db.insert(wakes).values({ companyId: c.company.id, agentId: eng.id, reason: "recovery", resumeRunId: randomUUID(), status: "queued" }).returning();
    await c.req("PATCH", `/api/agents/${eng.id}`, { fundingSourceId: null });
    expect((await c.db.select().from(wakes).where(eq(wakes.id, second!.id)))[0]!.resumeRunId).toBeNull();
    // A model-only change leaves the session alone.
    await c.db.update(ceoChapters).set({ acpSessionId: "keep-me" }).where(eq(ceoChapters.agentId, c.ceo.id));
    await c.req("PATCH", `/api/agents/${c.ceo.id}`, { model: "claude-opus-4-5" });
    expect((await c.db.select().from(ceoChapters).where(eq(ceoChapters.agentId, c.ceo.id)))[0]!.acpSessionId).toBe("keep-me");
  });

  it("keeps a thinking level, refuses an unknown one, and sends it with the run", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Eng", thinking: "high" })).json() as { id: string; thinking: string | null };
    expect(eng.thinking).toBe("high");
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { thinking: "huge" })).statusCode).toBe(400);
    await c.req("POST", `/api/agents/${eng.id}/wake`, { note: "Go." });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start" && x.agentId === eng.id)!;
    expect(start.thinking).toBe("high");
    // Default sends nothing, so an older runner and the adapter's own default are unaffected.
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { thinking: null })).json()).toMatchObject({ thinking: null });
    const history = (await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { field: string } }>;
    expect(history.map((h) => h.c.field)).toContain("thinking");
  });

  it("lists each agent with what it's doing and its use this month", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Add checkout", assigneeAgentId: eng.id })).json() as { id: string };
    await c.scheduler.tick();
    const [run] = await c.db.select().from(runs).where(eq(runs.agentId, eng.id));
    await c.db.update(runs).set({ inputTokens: 1200, outputTokens: 300 }).where(eq(runs.id, run!.id));
    const list = (await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ name: string; role: string; status: string; current: { ticketId: string } | null; openTickets: number; month: { runs: number; tokens: number; costMicros: number } }>;
    expect(list[0]!.role).toBe("ceo");
    const e = list.find((a) => a.name === "Engineer")!;
    expect(e).toMatchObject({ status: "working", current: { ticketId: t.id }, openTickets: 1, month: { runs: 1, tokens: 1500, costMicros: 0 } });
    expect(list.find((a) => a.name === "Wiki Maintainer")).toMatchObject({ status: "paused" });
    // BOS-3381 review: the month coverage counts the same runs as costMicros, so a subscription run on an unpriced model
    // (not money, as the month total leaves it out) is not named, while an unpriced money run is.
    const [api] = await c.db.insert(fundingSources).values({ name: "API", kind: "api_credit", provider: "anthropic" }).returning();
    const [sub] = await c.db.insert(fundingSources).values({ name: "Synth", kind: "subscription", provider: "synthetic" }).returning();
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: eng.id, fundingSourceId: api!.id, model: "brand-new-model", costCheck: NO_LIST_PRICE_CHECK, startedAt: new Date() });
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: eng.id, fundingSourceId: sub!.id, model: "synthetic-x", costCheck: NO_LIST_PRICE_CHECK, startedAt: new Date() });
    const withCov = (await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ name: string; month: { costCoverage: { unpricedRuns: number; unpricedModels: string[] } } }>;
    const eng2 = withCov.find((a) => a.name === "Engineer")!;
    expect(eng2.month.costCoverage.unpricedRuns).toBe(1);
    expect(eng2.month.costCoverage.unpricedModels).toEqual(["brand-new-model"]);
  });

  it("keeps every change with its diff, and undoes one unless it has changed again", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string; instructions: string };
    await c.req("PATCH", `/api/agents/${eng.id}`, { instructions: "Only work on the API.", model: "claude-opus-5-5" });
    const history = (await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { id: string; field: string; before: unknown; after: unknown } }>;
    expect(history.map((h) => h.c.field).sort()).toEqual(["hired", "instructions", "model"]);
    const instr = history.find((h) => h.c.field === "instructions")!;
    expect(instr.c).toMatchObject({ before: eng.instructions, after: "Only work on the API." });

    expect((await c.req("POST", `/api/agent-changes/${instr.c.id}/undo`)).json()).toMatchObject({ instructions: eng.instructions, model: "claude-opus-5-5" });
    expect((await c.req("POST", `/api/agent-changes/${instr.c.id}/undo`)).statusCode).toBe(409);
    // The model changed again since that change, so undoing it is refused.
    const model = history.find((h) => h.c.field === "model")!;
    await c.req("PATCH", `/api/agents/${eng.id}`, { model: "claude-sonnet-5-5" });
    expect((await c.req("POST", `/api/agent-changes/${model.c.id}/undo`)).statusCode).toBe(409);
  });

  it("undoing a plan-to-payg funding change goes back to the plan without a dead end (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [plan] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const [payg] = await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_payg", provider: "anthropic" }).returning();
    // It starts on the plan, then the owner moves it to pay-as-you-go with the second press.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: plan!.id }).where(eq(agents.id, eng.id));
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { fundingSourceId: payg!.id })).statusCode).toBe(409);
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { fundingSourceId: payg!.id, confirmFunding: true })).statusCode).toBe(200);
    // Undoing that change is the owner's own act, so it goes straight back to the plan, not a raw 409.
    const funding = ((await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { id: string; field: string; before: unknown; after: unknown } }>).find((h) => h.c.field === "funding")!;
    expect(funding.c).toMatchObject({ before: plan!.id, after: payg!.id });
    expect((await c.req("POST", `/api/agent-changes/${funding.c.id}/undo`)).statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ fundingSourceId: plan!.id });
  });

  it("refuses a pick when no source can pay for the model, instead of returning a source that cannot (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    // Only an OpenAI source: a Claude model can't be paid for by it, so a save that would need one is refused plainly.
    await c.db.insert(fundingSources).values({ name: "OpenAI API", kind: "api_credit", provider: "openai" });
    const [synthetic] = await c.db.insert(fundingSources).values({ name: "Synthetic", kind: "subscription", provider: "synthetic" }).returning();
    await c.db.update(agents).set({ agentKind: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic!.id }).where(eq(agents.id, eng.id));
    // The model moves to a Claude one no source can pay for: the re-pick refuses instead of leaving the wrong source.
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { model: "claude-opus-4-5", agentKind: "claude" });
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toContain("Settings → Funding");
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic!.id });
  });

  it("refuses a save that would store a model its account can't serve (BOS-3526)", async () => {
    // Before this, the owner's save skipped the shared rule, so a bad pairing could be stored: Freddy's
    // ollama-cloud/mistral-large-4 on OpenRouter. Now the save checks the same rule as the CEO's tools.
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [openrouter] = await c.db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode", model: "ollama-cloud/mistral-large-4", fundingSourceId: openrouter!.id });
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toContain("Ollama");
    const [ollama] = await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "subscription", provider: "ollama" }).returning();
    // The right account saves fine.
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode", model: "ollama-cloud/mistral-large-4", fundingSourceId: ollama!.id })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: "ollama-cloud/mistral-large-4", fundingSourceId: ollama!.id });
    // A Claude model is not refused on a gateway: the gateway may proxy it, so its own list decides.
    const [gw] = await c.db.insert(fundingSources).values({ name: "Gateway", kind: "api_payg", provider: "gateway" }).returning();
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode", model: "anthropic/claude-sonnet-4", fundingSourceId: gw!.id, confirmFunding: true })).statusCode).toBe(200);
  });

  it("saves a bare OpenAI model on an OpenAI account (BOS-3526)", async () => {
    // The review regression: the save path claimed gpt-5 for Ollama, so this working pairing was refused.
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Codex Dev", template: "engineer" })).json() as { id: string };
    const [openai] = await c.db.insert(fundingSources).values({ name: "OpenAI", kind: "subscription", provider: "openai" }).returning();
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "codex", model: "gpt-5", fundingSourceId: openai!.id });
    expect(r.statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ agentKind: "codex", model: "gpt-5", fundingSourceId: openai!.id });
  });

  it("hires on the default model with the account that can run the harness (BOS-3586)", async () => {
    // The live shape of the bug: the Hire form leaves Model on Default (a blank model) and the owner never opens
    // "Paid from". Before this, the agent was saved with no account and its row said "No account to run on yet"
    // although a Claude plan was connected. A blank model is the harness's default and fits that plan.
    const c = (ctx = await setup());
    const [claude] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const [openai] = await c.db.insert(fundingSources).values({ name: "OpenAI", kind: "subscription", provider: "openai" }).returning();
    const hired = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Default Dev", template: "engineer", agentKind: "claude", model: null })).json() as { id: string; fundingSourceId: string | null; model: string | null };
    expect(hired).toMatchObject({ model: null, fundingSourceId: claude!.id });
    // The row names the account, so no warning shows.
    const row = ((await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ id: string; funding: string | null }>).find((a) => a.id === hired.id)!;
    expect(row.funding).toBe("Claude Max");
    // A Default hire on Codex runs on the OpenAI plan, not the Claude one.
    const codex = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Default Codex", template: "engineer", agentKind: "codex", model: null })).json() as { id: string; fundingSourceId: string | null };
    expect(codex.fundingSourceId).toBe(openai!.id);
  });

  it("an edit that saves a blank model picks the account that can run it (BOS-3586)", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [claude] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    // The agent had a real model and no account; clearing the model to Default links the Claude plan.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null }).where(eq(agents.id, eng.id));
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { model: null });
    expect(r.statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: null, fundingSourceId: claude!.id });
  });

  it("links an unpaid default-model agent to a subscription that can run it, once at start (BOS-3586)", async () => {
    // The built-in Wiki Maintainer is created with no model and no account; on a company with a Claude plan the
    // one-time start-up backfill links the plan, so its row names it and shows no warning. The Agents page GET no
    // longer writes: the link is made before the page is read.
    const c = (ctx = await setup());
    const [claude] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    expect(wiki!.fundingSourceId).toBeNull();
    await linkUnpaidDefaultAgentsOnce(c.db);
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]).toMatchObject({ fundingSourceId: claude!.id });
    const row = ((await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ id: string; funding: string | null }>).find((a) => a.id === wiki!.id)!;
    expect(row.funding).toBe("Claude Max");
  });

  it("never links an unpaid agent with a named model, even when a pay-as-you-go account fits it (BOS-3586)", async () => {
    // Rod's must-fix: the backfill must not move a real model onto an account nobody chose, least of all an API
    // key that bills for the time it works. Only a blank (Default) model is linked.
    const c = (ctx = await setup());
    await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_credit", provider: "anthropic" });
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    await c.db.update(agents).set({ model: "claude-opus-4-5", fundingSourceId: null }).where(eq(agents.id, wiki!.id));
    await linkUnpaidDefaultAgentsOnce(c.db);
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]!.fundingSourceId).toBeNull();
  });

  it("does not link a default-model agent to a pay-as-you-go account, only to a subscription (BOS-3586)", async () => {
    // A blank model is the harness's default; only a plan pays for it at no extra cost. An API key is never linked
    // without the owner choosing it.
    const c = (ctx = await setup());
    await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_credit", provider: "anthropic" });
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    expect(wiki!.fundingSourceId).toBeNull();
    await linkUnpaidDefaultAgentsOnce(c.db);
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]!.fundingSourceId).toBeNull();
  });

  it("retries the start-up backfill after a failure instead of marking it done (BOS-3586)", async () => {
    // Rod's must-fix: if the link throws, the guard must stay unset so the next start tries again. The first select
    // reads the guard; the second (funding sources, inside linkUnpaidDefaultAgents) is made to fail.
    const c = (ctx = await setup());
    await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" });
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    expect(wiki!.fundingSourceId).toBeNull();
    let selects = 0;
    const flaky = new Proxy(c.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            selects += 1;
            if (selects === 2) throw new Error("database is busy");
            return (target.select as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof c.db;
    const first = await linkUnpaidDefaultAgentsOnce(flaky, () => {});
    expect(first).toEqual({ applied: false, linked: 0 });
    expect(await c.db.select().from(settings).where(eq(settings.key, UNPAID_AGENT_BACKFILL_DONE))).toHaveLength(0);
    // The next start runs it again and links the plan.
    const second = await linkUnpaidDefaultAgentsOnce(c.db, () => {});
    expect(second.applied).toBe(true);
    expect(second.linked).toBeGreaterThan(0);
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]!.fundingSourceId).toBe(
      (await c.db.select().from(fundingSources))[0]!.id,
    );
  });

  it("links a later company's default-model agent when the plan is already connected at creation (BOS-3586)", async () => {
    // Rod's must-fix (Criterion 4): a company created while a Claude plan is already connected gets its Wiki
    // Maintainer linked at creation, without waiting for a restart and without touching the one-time guard. This is
    // the real POST /api/companies path, and the guard is set first, so it can only pass if creation links it itself.
    const c = (ctx = await setup());
    // The plan is connected before the company is created, through the real route.
    await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" });
    // Set the one-time guard, as a long-running server has after its first start: the backfill will not run again.
    await c.db.insert(settings).values({ key: UNPAID_AGENT_BACKFILL_DONE, value: { at: new Date().toISOString(), linked: 0 } }).onConflictDoNothing();
    const made = (await c.req("POST", "/api/companies", { name: "Later Co" })).json() as { company: { id: string } };
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, made.company.id), eq(agents.duty, "wiki")));
    // The row names the plan, so no warning shows.
    const row = ((await c.req("GET", `/api/companies/${made.company.id}/agents`)).json() as Array<{ id: string; funding: string | null }>).find((a) => a.id === wiki!.id)!;
    expect(row.funding).toBe("Claude Max");
    // A later company's CEO is linked to that plan at creation too (Rod's must-fix, Criterion 2).
    const [ceo] = await c.db.select().from(agents).where(and(eq(agents.companyId, made.company.id), eq(agents.role, "ceo")));
    expect(ceo!.fundingSourceId).not.toBeNull();
    const ceoRow = ((await c.req("GET", `/api/companies/${made.company.id}/agents`)).json() as Array<{ id: string; funding: string | null }>).find((a) => a.id === ceo!.id)!;
    expect(ceoRow.funding).toBe("Claude Max");
  });

  it("links an existing company's default-model agent when a plan is connected after it exists (BOS-3586)", async () => {
    // Rod's must-fix, second half: a company made before its plan was connected is fixed the moment the plan is
    // added, on the real POST /api/funding-sources path, without waiting for a restart.
    const c = (ctx = await setup());
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    expect(wiki!.fundingSourceId).toBeNull();
    const claude = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]).toMatchObject({ fundingSourceId: claude.id });
    const row = ((await c.req("GET", `/api/companies/${c.company.id}/agents`)).json() as Array<{ id: string; funding: string | null }>).find((a) => a.id === wiki!.id)!;
    expect(row.funding).toBe("Claude Max");
  });

  it("never links a default-model agent to a pay-as-you-go account added after the company exists (BOS-3586)", async () => {
    // Connecting an API key must not move a Default agent onto it: only a plan is linked automatically.
    const c = (ctx = await setup());
    const [wiki] = await c.db.select().from(agents).where(and(eq(agents.companyId, c.company.id), eq(agents.duty, "wiki")));
    await c.req("POST", "/api/funding-sources", { name: "Anthropic API", kind: "api_credit", provider: "anthropic" });
    expect((await c.db.select().from(agents).where(eq(agents.id, wiki!.id)))[0]!.fundingSourceId).toBeNull();
  });

  it("a new company links a shared plan, never another company's account (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    // App Co's own Claude plan: its secret is granted to App Co only.
    const { secret: ownSecret } = (await c.req("POST", "/api/secrets", { name: "App Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-app-co-token" })).json();
    await c.req("POST", `/api/secrets/${ownSecret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const own = (await c.db.insert(fundingSources).values({ name: "A Claude Max", kind: "subscription", provider: "anthropic", secretId: ownSecret.id }).returning())[0]!;
    // A plan with no stored secret (signed in on the runner) can pay for any company.
    const shared = (await c.db.insert(fundingSources).values({ name: "Z Shared Claude", kind: "subscription", provider: "anthropic" }).returning())[0]!;
    const made = (await c.req("POST", "/api/companies", { name: "Later Co" })).json() as { company: { id: string } };
    const team = await c.db.select().from(agents).where(eq(agents.companyId, made.company.id));
    expect(team.find((a) => a.role === "ceo")!.fundingSourceId).toBe(shared.id);
    expect(team.find((a) => a.duty === "wiki")!.fundingSourceId).toBe(shared.id);
    expect(own.id).not.toBe(shared.id);
  });

  it("a later company stays unpaid on another company's plan until it connects its own token (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    // App Co connects its own Claude plan: its key is granted to App Co only.
    const { secret: appSecret } = (await c.req("POST", "/api/secrets", { name: "App Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-app-co-token" })).json();
    await c.req("POST", `/api/secrets/${appSecret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const appPlan = (await c.req("POST", "/api/funding-sources", { name: "Alpha Anthropic", kind: "subscription", provider: "anthropic", secretId: appSecret.id })).json() as { id: string };
    // A second company created now cannot use that account, so its CEO and Wiki Maintainer stay unpaid.
    const beta = (await c.req("POST", "/api/companies", { name: "Beta Co" })).json() as { company: { id: string } };
    const betaTeam = async () => (await c.db.select().from(agents).where(eq(agents.companyId, beta.company.id))).filter((a) => a.role === "ceo" || a.duty === "wiki");
    expect((await betaTeam()).map((a) => a.fundingSourceId)).toEqual([null, null]);
    // When Beta connects its own token, the funding-source hook links Beta's own agents to it.
    const { secret: betaSecret } = (await c.req("POST", "/api/secrets", { name: "Beta Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-beta-co-token" })).json();
    await c.req("POST", `/api/secrets/${betaSecret.id}/grants`, { companyId: beta.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const betaPlan = (await c.req("POST", "/api/funding-sources", { name: "Beta Anthropic", kind: "subscription", provider: "anthropic", secretId: betaSecret.id })).json() as { id: string };
    expect(betaPlan.id).not.toBe(appPlan.id);
    for (const a of await betaTeam()) expect(a.fundingSourceId).toBe(betaPlan.id);
  });

  it("connecting an account or starting up links only agents in companies that can use it (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    // Both companies start with unpaid CEOs and Wiki Maintainers.
    const later = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const teamOf = async (companyId: string) => (await c.db.select().from(agents).where(eq(agents.companyId, companyId))).filter((a) => a.role === "ceo" || a.duty === "wiki");
    expect((await teamOf(c.company.id)).every((a) => a.fundingSourceId === null)).toBe(true);
    expect((await teamOf(later.company.id)).every((a) => a.fundingSourceId === null)).toBe(true);
    // App Co connects its own Claude plan through the real route: the POST /api/funding-sources hook runs.
    const { secret } = (await c.req("POST", "/api/secrets", { name: "App Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-app-co-token" })).json();
    await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const own = (await c.req("POST", "/api/funding-sources", { name: "A Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    // App Co's unpaid default-model agents are linked; Other Co's are not.
    expect((await teamOf(c.company.id)).every((a) => a.fundingSourceId === own.id)).toBe(true);
    expect((await teamOf(later.company.id)).every((a) => a.fundingSourceId === null)).toBe(true);
    // A plan whose secret is granted to both companies can pay for both: the start-up pass links Other Co to it.
    const { secret: bothSecret } = (await c.req("POST", "/api/secrets", { name: "Shared Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-shared-token" })).json();
    for (const companyId of [c.company.id, later.company.id]) await c.req("POST", `/api/secrets/${bothSecret.id}/grants`, { companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const shared = (await c.db.insert(fundingSources).values({ name: "Z Shared Claude", kind: "subscription", provider: "anthropic", secretId: bothSecret.id }).returning())[0]!;
    await c.db.delete(settings).where(eq(settings.key, UNPAID_AGENT_BACKFILL_DONE));
    const pass = await linkUnpaidDefaultAgentsOnce(c.db, () => {});
    expect(pass.applied).toBe(true);
    expect((await teamOf(later.company.id)).every((a) => a.fundingSourceId === shared.id)).toBe(true);
    expect((await teamOf(c.company.id)).every((a) => a.fundingSourceId === own.id)).toBe(true);
  });

  it("a hire or edit on the default model picks only an account the company can use (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    const later = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const account = async (companyId: string, name: string) => {
      const { secret } = (await c.req("POST", "/api/secrets", { name: `${name} secret`, kind: "claude_oauth_token", value: `sk-ant-oat01-${name.replace(/\s+/g, "-").toLowerCase()}` })).json();
      await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
      return (await c.db.insert(fundingSources).values({ name, kind: "subscription", provider: "anthropic", secretId: secret.id }).returning())[0]!;
    };
    // App Co's account sorts first alphabetically; Other Co has its own too, so an unscoped pick would choose App Co's.
    const appAccount = await account(c.company.id, "A App Co Claude");
    const otherAccount = await account(later.company.id, "Z Other Co Claude");
    // The company-scoped list the Agents forms read contains only accounts that company can use.
    expect(((await c.req("GET", `/api/companies/${c.company.id}/funding-sources`)).json() as Array<{ id: string }>).map((s) => s.id)).toEqual([appAccount.id]);
    expect(((await c.req("GET", `/api/companies/${later.company.id}/funding-sources`)).json() as Array<{ id: string }>).map((s) => s.id)).toEqual([otherAccount.id]);
    // Hire on the default model without naming an account: Other Co's own account, never App Co's.
    const hired = (await c.req("POST", `/api/companies/${later.company.id}/agents`, { name: "Default Dev", template: "engineer", agentKind: "claude", model: null })).json() as { id: string; fundingSourceId: string | null };
    expect(hired.fundingSourceId).toBe(otherAccount.id);
    expect(hired.fundingSourceId).not.toBe(appAccount.id);
    // Edit to the default model without naming an account: again Other Co's own account.
    const [eng] = await c.db
      .insert(agents)
      .values({ companyId: later.company.id, name: "Edit Dev", role: "worker", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null })
      .returning();
    expect((await c.req("PATCH", `/api/agents/${eng!.id}`, { model: null })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng!.id)))[0]).toMatchObject({ model: null, fundingSourceId: otherAccount.id });
    // A company with no usable account keeps the agent unpaid ("Choose one"), even though App Co's account exists.
    const third = (await c.req("POST", "/api/companies", { name: "Third Co" })).json() as { company: { id: string } };
    const lone = (await c.req("POST", `/api/companies/${third.company.id}/agents`, { name: "Lone Dev", template: "engineer", agentKind: "claude", model: null })).json() as { id: string; fundingSourceId: string | null };
    expect(lone.fundingSourceId).toBeNull();
    const [edit] = await c.db
      .insert(agents)
      .values({ companyId: third.company.id, name: "Edit Lone", role: "worker", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: null })
      .returning();
    expect((await c.req("PATCH", `/api/agents/${edit!.id}`, { model: null })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, edit!.id)))[0]).toMatchObject({ model: null, fundingSourceId: null });
  });

  it("a direct hire or edit naming another company's account is refused (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    const later = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const account = async (companyId: string, name: string) => {
      const { secret } = (await c.req("POST", "/api/secrets", { name: `${name} secret`, kind: "claude_oauth_token", value: `sk-ant-oat01-${name.replace(/\s+/g, "-").toLowerCase()}` })).json();
      await c.req("POST", `/api/secrets/${secret.id}/grants`, { companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
      return (await c.db.insert(fundingSources).values({ name, kind: "subscription", provider: "anthropic", secretId: secret.id }).returning())[0]!;
    };
    const appAccount = await account(c.company.id, "A App Co Claude");
    const otherAccount = await account(later.company.id, "Z Other Co Claude");
    // Hiring Other Co with App Co's account is refused, and no agent is saved.
    const blockedHire = await c.req("POST", `/api/companies/${later.company.id}/agents`, { name: "Wrong Account", template: "engineer", agentKind: "claude", model: null, fundingSourceId: appAccount.id });
    expect(blockedHire.statusCode).toBe(422);
    expect(blockedHire.json().message).toContain("can't use that funding source");
    const names = ((await c.req("GET", `/api/companies/${later.company.id}/agents`)).json() as Array<{ name: string }>).map((a) => a.name);
    expect(names).not.toContain("Wrong Account");
    // Editing Other Co's agent onto App Co's account is refused too; its own account stays.
    const [eng] = await c.db
      .insert(agents)
      .values({ companyId: later.company.id, name: "Edit Dev", role: "worker", agentKind: "claude", model: null, fundingSourceId: otherAccount.id })
      .returning();
    const blockedEdit = await c.req("PATCH", `/api/agents/${eng!.id}`, { fundingSourceId: appAccount.id });
    expect(blockedEdit.statusCode).toBe(422);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng!.id)))[0]).toMatchObject({ fundingSourceId: otherAccount.id });
  });

  it("drops a stale source when a direct save changes the harness and clears the model (BOS-3586 review)", async () => {
    // Rod's optional note: a direct PATCH that changes agentKind and sets model: null with no source named used to
    // leave the old, now-incompatible source attached. It must re-pick a source that can run the new harness, or drop
    // the stale one, so the row never names an account that can't run the agent.
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [openai] = await c.db.insert(fundingSources).values({ name: "OpenAI", kind: "subscription", provider: "openai" }).returning();
    await c.db.update(agents).set({ agentKind: "codex", model: "gpt-5", fundingSourceId: openai!.id }).where(eq(agents.id, eng.id));
    // Move to Claude on Default with no Claude plan connected: the OpenAI source can't run it, so it is dropped.
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "claude", model: null });
    expect(r.statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ agentKind: "claude", model: null, fundingSourceId: null });
  });

  it("refuses changing only the harness to a setup its account can't run, instead of saving it unpaid (BOS-3586 review)", async () => {
    // Rod's must-fix 2: changing only agentKind from codex to claude with gpt-5 and an OpenAI plan stored
    // claude + gpt-5 + no account. The effective model is the stored one, so the save is refused, not stored unpaid.
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [openai] = await c.db.insert(fundingSources).values({ name: "OpenAI", kind: "subscription", provider: "openai" }).returning();
    await c.db.update(agents).set({ agentKind: "codex", model: "gpt-5", fundingSourceId: openai!.id }).where(eq(agents.id, eng.id));
    const r = await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "claude" });
    expect(r.statusCode).toBe(422);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ agentKind: "codex", model: "gpt-5", fundingSourceId: openai!.id });
  });

  it("undoing a harness change puts paid-from back untouched, never linking a pay-as-you-go account (BOS-3586 review)", async () => {
    // Rod's must-fix 3: undo is a restore, not the owner's settings save, so it must not re-pick paid-from.
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "claude", model: null, fundingSourceId: null }).where(eq(agents.id, eng.id));
    await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_payg", provider: "anthropic" });
    // No OpenAI account: moving the blank agent to Codex leaves it unpaid.
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "codex" })).statusCode).toBe(200);
    const history = (await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { id: string; field: string; before: unknown; after: unknown } }>;
    const harness = history.find((h) => h.c.field === "kind")!;
    // Undoing back to Claude must not silently link the pay-as-you-go account.
    expect((await c.req("POST", `/api/agent-changes/${harness.c.id}/undo`)).statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ agentKind: "claude", model: null, fundingSourceId: null });
  });

  it("records a default-model run against the account that paid for it (BOS-3586)", async () => {
    // Criterion 5: a run by a default-model agent is booked to its account, and when it ends its tokens appear on
    // that account's Funding card. The scheduler reads the agent's funding source when a run starts.
    const c = (ctx = await setup());
    const [claude] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    const hired = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Default Dev", template: "engineer", agentKind: "claude", model: null })).json() as { id: string; fundingSourceId: string | null };
    expect(hired.fundingSourceId).toBe(claude!.id);
    await c.req("POST", `/api/agents/${hired.id}/wake`, { note: "Say hello." });
    await c.scheduler.tick();
    const run = (await c.db.select().from(runs).where(eq(runs.agentId, hired.id)))[0]!;
    expect(run.fundingSourceId).toBe(claude!.id);
    expect(run.model).toBeNull();
    // The run ends with tokens: they are recorded against the same account and counted on its Funding card.
    await c.emit({ type: "run.ended", runId: run.id, stopReason: "end_turn", error: null, usage: { inputTokens: 1200, outputTokens: 300, cachedReadTokens: 0, cachedWriteTokens: 0 } });
    const status = (await c.req("GET", `/api/funding-sources/${claude!.id}/status`)).json() as { whoUsedIt: { totalTokens: { total: number }; agents: Array<{ name: string; tokens: { total: number } }> } };
    expect(status.whoUsedIt.totalTokens.total).toBe(1500);
    expect(status.whoUsedIt.agents).toContainEqual(expect.objectContaining({ name: "Default Dev", tokens: expect.objectContaining({ total: 1500 }) }));
  });

  it("refuses saving a non-Claude model on a Claude subscription, and leaves the stored setup untouched (BOS-3609)", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [max] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    await c.db.insert(fundingSources).values({ name: "Ollama Cloud", kind: "subscription", provider: "ollama" });
    // Valid to start: a Claude model on the Claude plan.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: max!.id }).where(eq(agents.id, eng.id));
    // Naming the Claude plan with a kimi model on OpenCode is refused, not stored (OpenCode can't read a Claude plan).
    const asClaude = await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: max!.id });
    expect(asClaude.statusCode).toBe(422);
    expect(asClaude.json().message).toMatch(/Claude plan|Ollama|Claude models only/);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: "claude-opus-4-5", fundingSourceId: max!.id });
    // The same kimi model saved against the Ollama account is accepted.
    const ollama = (await c.db.select().from(fundingSources).where(eq(fundingSources.provider, "ollama")))[0]!;
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: ollama.id })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: "ollama-cloud/kimi-k3.1-pro", fundingSourceId: ollama.id });
  });

  it("undoing a model change leaves the stored funding source alone (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
    const [fund] = await c.db.insert(fundingSources).values({ name: "Anthropic API", kind: "api_payg", provider: "anthropic" }).returning();
    // Stored on a pay-as-you-go source; a model-only change keeps it (no subscription to move off), and undo must not re-pick it.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: fund!.id }).where(eq(agents.id, eng.id));
    await c.req("PATCH", `/api/agents/${eng.id}`, { model: "claude-sonnet-4-5" });
    const history = (await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { id: string; field: string } }>;
    const model = history.find((h) => h.c.field === "model")!;
    expect((await c.req("POST", `/api/agent-changes/${model.c.id}/undo`)).statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.id, eng.id)))[0]).toMatchObject({ model: "claude-opus-4-5", fundingSourceId: fund!.id });
  });

  it("retires an agent: its open tickets and watches are freed, it can't get new work, and undo rehires it", async () => {
    const c = (ctx = await setup());
    const eng = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer" })).json() as { id: string };
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Add checkout", assigneeAgentId: eng.id, state: "backlog" })).json() as { id: string };
    await c.req("PUT", `/api/tickets/${t.id}/watcher`, { agentId: eng.id });
    expect((await c.req("POST", `/api/agents/${c.ceo.id}/retire`)).statusCode).toBe(409);

    const r = (await c.req("POST", `/api/agents/${eng.id}/retire`)).json() as { unassigned: number; agent: { retiredAt: string | null; paused: boolean } };
    expect(r).toMatchObject({ unassigned: 1, agent: { paused: true } });
    expect(r.agent.retiredAt).not.toBeNull();
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ assigneeAgentId: null, watcherAgentId: null });
    expect((await c.req("GET", "/api/companies")).json()[0].agents.map((a: { name: string }) => a.name)).not.toContain("Engineer");
    expect((await c.req("PATCH", `/api/tickets/${t.id}`, { assigneeAgentId: eng.id })).statusCode).toBe(422);
    expect((await c.req("PATCH", `/api/agents/${eng.id}`, { paused: false })).statusCode).toBe(409);

    const retired = ((await c.req("GET", `/api/agents/${eng.id}/history`)).json() as Array<{ c: { id: string; field: string } }>).find((h) => h.c.field === "retired")!;
    expect((await c.req("POST", `/api/agent-changes/${retired.c.id}/undo`)).json()).toMatchObject({ retiredAt: null });
    expect((await c.db.select().from(tickets).where(eq(tickets.id, t.id)))[0]).toMatchObject({ assigneeAgentId: eng.id, watcherAgentId: eng.id });
  });
});

describe("team plan cost line (BOS-2824)", () => {
  it("says in plain words whether the hires cost anything extra", () => {
    expect(teamCostLine(["subscription", "subscription"], ["Claude Max", "Claude Max"])).toBe("On your Claude Max: no extra cost");
    expect(teamCostLine(["api_payg", "api_payg"], ["My API key", "My API key"])).toBe("Pay as you go: you pay for the time they work, on My API key");
    expect(teamCostLine(["api_payg", "usage_credits"], ["Key one", "Credits"])).toBe("Pay as you go: you pay for the time they work");
    expect(teamCostLine(["subscription", "api_payg"], ["Claude Max", "OpenAI key"])).toBe("On your Claude Max, no extra cost; OpenAI key is pay as you go, so you pay for the time they work");
    expect(teamCostLine(["subscription", "api_payg", "api_credit"], ["Claude Max", "Key A", "Key X"])).toBe("On your Claude Max, no extra cost; the rest are pay as you go, so you pay for the time they work");
    expect(teamCostLine(["subscription", "api_credit"], ["Claude Max", "Credits"])).toBe("On your Claude Max, no extra cost; Credits is pay as you go, so you pay for the time they work");
  });
});
