// BOS-5187: a new install starts no run before an AI plan is connected. An alert or task wake for the CEO stays
// queued with a plain reason and starts by itself once a plan is saved; an agent that can already run on an API key
// or its own funding source is not held.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { startHoldFull, type RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { fundingSources, runners as runnersTable, runs, wakes } from "../src/db/schema.js";
import { NO_PLAN_REASON } from "../src/services/wake-reasons.js";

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
  const { company, ceo } = (await req("POST", "/api/companies", { name: "New Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "First project" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runnersTable).where(eq(runnersTable.id, reg.runnerId));
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  // The setup wizard saves the company it is setting up, as a real fresh install does.
  await req("PUT", "/api/setup-progress", { companyId: company.id, step: 2 });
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
  return { ...built, db, close, req, company, ceo, project, commands, wake, endRun, connectPlan };
}

describe("a new install with no AI plan connected (BOS-5187)", () => {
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
