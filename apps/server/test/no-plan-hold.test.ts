// BOS-5187: a new install starts no run before an AI plan is connected. An alert or task wake for the CEO stays
// queued with a plain reason and starts by itself once a plan is saved; an agent that can already run on an API key
// or its own funding source is not held.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { CHATGPT_PLAN_AUTH_FEATURE, CHATGPT_SIGNIN_FEATURE, startHoldFull, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, fundingSources, runners as runnersTable, runs, wakes } from "../src/db/schema.js";
import { NO_PLAN_REASON } from "../src/services/wake-reasons.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { setupProgress?: boolean; features?: string[] } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", holdNoPlan: true });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "New Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "First project" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(
    reg.runnerId,
    (c) => {
      if (c.type === "run.start") commands.push(c);
      return true;
    },
    opts.features ?? [],
  );
  // The setup wizard saves the company it is setting up, as a real fresh install does.
  if (opts.setupProgress !== false) await req("PUT", "/api/setup-progress", { companyId: company.id, step: 2 });
  const wake = async (reason = "host warning") => built.scheduler.wake({ agentId: ceo.id, reason, note: "Check this." });
  const endRun = async (runId: string) => {
    await built.runners.ingest(runnerRow!, { seq: 1, at: new Date().toISOString(), event: { type: "run.ended", runId, stopReason: "end_turn", error: null } });
  };
  const connectPlan = async () => {
    const { secret } = (await req("POST", "/api/secrets", { name: "Claude plan", kind: "claude_oauth_token", value: "sk-ant-oat01-example-token-value" })).json() as { secret: { id: string } };
    await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const source = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", secretId: secret.id })).json() as { id: string };
    expect((await req("PATCH", `/api/agents/${ceo.id}`, { fundingSourceId: source.id, agentKind: "claude", model: "claude-sonnet-4-5" })).statusCode).toBe(200);
  };
  return { ...built, db, close, req, company, ceo, project, runnerId: reg.runnerId, commands, wake, endRun, connectPlan };
}

describe("a new install with no AI plan connected (BOS-5187)", () => {
  it("the server turns the hold on in main.ts", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/\bholdNoPlan:\s*true\b/);
  });

  it("holds the CEO's alert wake, starts no run, says why, and starts by itself once a plan is connected", async () => {
    const c = (ctx = await setup());
    await c.wake();
    const first = await c.scheduler.tick();
    expect(first.launched).toBe(0);
    expect(c.commands).toHaveLength(0);
    expect(await c.db.select().from(runs)).toEqual([]);
    const [held] = await c.db.select().from(wakes);
    expect(held).toMatchObject({ status: "queued", statusReason: NO_PLAN_REASON, runId: null });

    // The task page says in Soo's words why nothing starts yet.
    const t = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "First task", assigneeAgentId: c.ceo.id })).json() as { id: string };
    const detail = (await c.req("GET", `/api/tickets/${t.id}`)).json() as { startHold: { code: string; agentName?: string | null } };
    expect(detail.startHold).toMatchObject({ code: "account", agentName: "CEO" });
    expect(startHoldFull(detail.startHold as never)).toBe("The CEO can't start this yet: there is no working account to pay for the work.");

    // Saving the plan releases the held wake on the next pass; nobody presses anything.
    await c.connectPlan();
    const second = await c.scheduler.tick();
    expect(second.launched).toBeGreaterThanOrEqual(1);
    expect(c.commands.length).toBeGreaterThanOrEqual(1);
    expect((await c.db.select().from(runs)).length).toBeGreaterThanOrEqual(1);
    const [started] = await c.db.select().from(wakes).where(eq(wakes.reason, "host warning"));
    expect(started).toMatchObject({ status: "launched" });
    await c.endRun(c.commands[0]!.runId);
  });

  it("holds a wake before the wizard saves its company, and for a second company with no plan", async () => {
    const c = (ctx = await setup({ setupProgress: false }));
    await c.wake();
    expect((await c.scheduler.tick()).launched).toBe(0);
    expect(c.commands).toHaveLength(0);
    const [held] = await c.db.select().from(wakes);
    expect(held).toMatchObject({ status: "queued", statusReason: NO_PLAN_REASON });

    // A second company created later with no plan is held the same way.
    const second = (await c.req("POST", "/api/companies", { name: "Second Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const reg = (await c.req("POST", `/api/companies/${second.company.id}/runner`)).json() as { runnerId: string };
    c.runners.connect(reg.runnerId, (cmd) => {
      if (cmd.type === "run.start") c.commands.push(cmd);
      return true;
    });
    await c.scheduler.wake({ agentId: second.ceo.id, reason: "host warning", note: "Check this." });
    expect((await c.scheduler.tick()).launched).toBe(0);
    expect(c.commands).toHaveLength(0);
    const [heldSecond] = await c.db.select().from(wakes).where(eq(wakes.agentId, second.ceo.id));
    expect(heldSecond).toMatchObject({ status: "queued", statusReason: NO_PLAN_REASON });
  });

  it("keeps the specific Google sign-in hold on the wizard company instead of shadowing it", async () => {
    const c = (ctx = await setup());
    const source = (await c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "antigravity", fundingSourceId: source.id, model: "gemini-2.5-pro" }).where(eq(agents.id, c.ceo.id));
    await c.db.update(runnersTable).set({ agySigninState: "signed_out" }).where(eq(runnersTable.id, c.runnerId));
    await c.wake();
    expect((await c.scheduler.tick()).launched).toBe(0);
    const [signedOut] = await c.db.select().from(wakes);
    expect(signedOut!.statusReason).toMatch(/^Google sign-in needed:/);
    expect(signedOut!.statusReason).not.toBe(NO_PLAN_REASON);

    // A stopped agy keeps its own stop reason too.
    await c.db.update(runnersTable).set({ agyStopReason: "the antigravity tool could not start" }).where(eq(runnersTable.id, c.runnerId));
    await c.scheduler.tick();
    const [stopped] = await c.db.select().from(wakes).where(eq(wakes.id, signedOut!.id));
    expect(stopped!.statusReason).toContain("antigravity tool could not start");
    expect(stopped!.statusReason).not.toBe(NO_PLAN_REASON);
  });

  it("keeps the specific ChatGPT sign-in hold on the wizard company instead of shadowing it", async () => {
    const c = (ctx = await setup({ features: [CHATGPT_SIGNIN_FEATURE, CHATGPT_PLAN_AUTH_FEATURE] }));
    const plan = (await c.req("POST", "/api/funding-sources", { name: "ChatGPT Plus", kind: "subscription", provider: "openai" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "codex", fundingSourceId: plan.id }).where(eq(agents.id, c.ceo.id));
    const now = new Date().toISOString();
    await c.db
      .update(runnersTable)
      .set({ chatgptFundingSourceId: plan.id, chatgptSignin: { state: "sign_in_again", reason: "expired", email: "owner@example.com", consentAt: now, renewedAt: null, readAt: now } })
      .where(eq(runnersTable.id, c.runnerId));
    await c.wake();
    expect((await c.scheduler.tick()).launched).toBe(0);
    const [row] = await c.db.select().from(wakes);
    expect(row!.statusReason).toMatch(/^ChatGPT sign-in needed:/);
    expect(row!.statusReason).not.toBe(NO_PLAN_REASON);

    // A signed-out plan keeps its own sign-in reason too.
    await c.db
      .update(runnersTable)
      .set({ chatgptSignin: { state: "signed_out", reason: null, email: null, consentAt: null, renewedAt: null, readAt: now } })
      .where(eq(runnersTable.id, c.runnerId));
    await c.scheduler.tick();
    const [signedOut] = await c.db.select().from(wakes).where(eq(wakes.id, row!.id));
    expect(signedOut!.statusReason).toMatch(/^ChatGPT sign-in needed:/);
    expect(signedOut!.statusReason).not.toBe(NO_PLAN_REASON);
  });

  it("holds an owner chat wake the same way, shows its reason in the chat and waiting list, and releases it once a plan is connected", async () => {
    const c = (ctx = await setup());
    expect((await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Are you there?" })).statusCode).toBe(201);
    expect((await c.scheduler.tick()).launched).toBe(0);
    expect(c.commands).toHaveLength(0);
    expect(await c.db.select().from(runs)).toEqual([]);
    const [held] = await c.db.select().from(wakes).where(eq(wakes.reason, "owner_chat"));
    expect(held).toMatchObject({ status: "queued", statusReason: NO_PLAN_REASON, runId: null });
    expect((await c.req("GET", `/api/companies/${c.company.id}/chat`)).json().state).toBe(`waiting: ${NO_PLAN_REASON}`);
    const waiting = (await c.req("GET", `/api/companies/${c.company.id}/wakes/waiting`)).json() as Array<{ status: string; statusReason: string | null }>;
    expect(waiting.find((w) => w.status === "queued" && w.statusReason === NO_PLAN_REASON)).toBeTruthy();

    await c.connectPlan();
    expect((await c.scheduler.tick()).launched).toBeGreaterThanOrEqual(1);
    expect(c.commands.length).toBeGreaterThanOrEqual(1);
    const [started] = await c.db.select().from(wakes).where(eq(wakes.reason, "owner_chat"));
    expect(started).toMatchObject({ status: "launched" });
    await c.endRun(c.commands[0]!.runId);
  });

  it("does not hold an agent that can already run on an API key or a funding source", async () => {
    // API key granted to the company, no funding source linked to the CEO yet.
    const apiKey = (ctx = await setup());
    const { secret } = (await apiKey.req("POST", "/api/secrets", { name: "Anthropic key", kind: "anthropic_api_key", value: "sk-ant-api03-example-key" })).json() as { secret: { id: string } };
    await apiKey.req("POST", `/api/secrets/${secret.id}/grants`, { companyId: apiKey.company.id, envName: "ANTHROPIC_API_KEY" });
    await apiKey.wake();
    expect((await apiKey.scheduler.tick()).launched).toBe(1);
    expect(apiKey.commands).toHaveLength(1);
    await apiKey.app.close();
    await apiKey.close();
    ctx = undefined;

    // A local model with its own funding source and login.
    const local = (ctx = await setup());
    const { secret: config } = (await local.req("POST", "/api/secrets", { name: "Local Ollama config", kind: "generic", value: "{}" })).json() as { secret: { id: string } };
    await local.req("POST", `/api/secrets/${config.id}/grants`, { companyId: local.company.id, envName: "OPENCODE_CONFIG_CONTENT" });
    const [ollama] = await local.db.insert(fundingSources).values({ name: "Local Ollama", kind: "api_payg", provider: "ollama" }).returning();
    expect((await local.req("PATCH", `/api/agents/${local.ceo.id}`, { fundingSourceId: ollama!.id, agentKind: "opencode", model: "qwen3:8b" })).statusCode).toBe(200);
    await local.wake();
    expect((await local.scheduler.tick()).launched).toBe(1);
    expect(local.commands).toHaveLength(1);
  });
});
