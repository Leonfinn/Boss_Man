import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agentSkills, agents, decisions, fundingSources, notifications, projects, settings, skills, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { builtinSkillsForTemplate } from "../src/services/builtin-skills.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer", template: "engineer" })).json() as { id: string };
  const funding = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
  const mcpFor = async (companyId: string, agentId: string) => {
    const token = await issueRunToken(db, { companyId, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const mcp = (agentId: string) => mcpFor(company.id, agentId);
  return { ...built, db, close, req, company, ceo, worker, funding, mcp, mcpFor };
}

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const setupArgs = (c: { funding: { id: string } }, extra: Record<string, unknown> = {}) => ({ harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: c.funding.id, reason: "Test hire.", ...extra });

describe("the CEO builds the team (R62)", () => {
  it("proposes a hire that waits for the owner, and is hired on approval with its history", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const r = await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Sam", template: "scrum-master", reason: "Someone should keep an eye on the checkout tickets." }) });
    expect(textOf(r)).toMatch(/waiting for the owner's approval \(decision /);
    expect(await c.db.select().from(agents).where(eq(agents.name, "Sam"))).toEqual([]);
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d).toMatchObject({ tier: "owner", options: ["Hire", "Don't hire"], recommendedOption: "Hire", raisedByAgentId: c.ceo.id });
    expect(d!.recommendedWhy).toBe("the CEO asked for this: Someone should keep an eye on the checkout tickets.");
    expect(d!.question).toContain("The CEO wants to hire Sam as Scrum Master.");
    expect(d!.question).toContain("Why: Someone should keep an eye");

    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" })).statusCode).toBeLessThan(300);
    const [sam] = await c.db.select().from(agents).where(eq(agents.name, "Sam"));
    expect(sam).toMatchObject({ title: "Scrum Master", template: "scrum-master" });
    const history = (await c.req("GET", `/api/agents/${sam!.id}/history`)).json() as Array<{ c: { field: string; byAgentId: string } }>;
    expect(history[0]!.c).toMatchObject({ field: "hired", byAgentId: c.ceo.id });

    // Only the CEO hires; a bad template is refused with the list.
    const other = await c.mcp(c.worker.id);
    expect(await other.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "X", reason: "why not" }) })).toMatchObject({ isError: true });
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "X", template: "pilot", reason: "r" }) }))).toContain("Templates: engineer");
    await client.close();
    await other.close();
  });

  it("logs a change to what the CEO may change, and answers 404 for an unknown company", async () => {
    const c = (ctx = await setup());
    const res = await c.req("PUT", `/api/companies/${c.company.id}/agent-approvals`, { approvals: "nothing" });
    expect(res.json()).toEqual({ approvals: "nothing" });
    const rows = (await c.db.select().from(activity).where(eq(activity.companyId, c.company.id))).filter((a) => a.kind === "settings");
    expect(rows.map((a) => a.summary)).toContain("Owner set agent changes to nothing");
    expect(rows.find((a) => a.summary.includes("agent changes"))!.detail).toEqual({ setting: "agent_approvals", value: "nothing" });

    const ghost = "00000000-0000-4000-8000-000000000000";
    const bad = await c.req("PUT", `/api/companies/${ghost}/agent-approvals`, { approvals: "nothing" });
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: "not_found" });
    expect(await c.db.select().from(settings).where(eq(settings.key, `agent_approvals:${ghost}`))).toEqual([]);
    expect(await c.db.select().from(activity).where(eq(activity.companyId, ghost))).toEqual([]);
  });

  it("always waits for the owner on a hire, even when nothing else needs approval", async () => {
    const c = (ctx = await setup());
    expect((await c.req("GET", `/api/companies/${c.company.id}/agent-approvals`)).json()).toEqual({ approvals: "hires" });
    await c.req("PUT", `/api/companies/${c.company.id}/agent-approvals`, { approvals: "nothing" });
    const client = await c.mcp(c.ceo.id);
    const args = setupArgs(c, { name: "Quinn", template: "qa", reason: "Releases need testing." });
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: args }))).toMatch(/waiting for the owner's approval/);
    expect(await c.db.select().from(agents).where(eq(agents.name, "Quinn"))).toEqual([]);
    await client.close();
    // The card carries all four model fields.
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toContain("Harness: Claude Code · Provider: Anthropic · Model: claude-opus-4-5 · Paid from: Claude Max");
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" })).statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.name, "Quinn")))[0]).toMatchObject({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: c.funding.id });
    expect((await c.db.select().from(notifications)).map((n) => n.title)).toEqual([]);
  });

  it("proposes a hire on the default model, with the account that can run the harness, when model is left out (BOS-3586)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    // model omitted (the harness's own default) and no source named: the only Claude-capable account is picked.
    const { model: _model, ...noModel } = setupArgs(c, { name: "Default Quinn", template: "qa", reason: "Releases need testing." });
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: noModel }))).toMatch(/waiting for the owner's approval/);
    await client.close();
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toContain("Model: default");
    expect(d!.question).toContain("Paid from: Claude Max");
  });

  it("proposes default-model hires and team plans from the company's own account, never another company's (BOS-3586 review)", async () => {
    const c = (ctx = await setup());
    // App Co's Claude plan is tied to its own secret, granted to App Co only.
    const { secret: appSecret } = (await c.req("POST", "/api/secrets", { name: "App Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-app-co-token" })).json();
    await c.req("POST", `/api/secrets/${appSecret.id}/grants`, { companyId: c.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    await c.db.update(fundingSources).set({ name: "A App Co Claude", secretId: appSecret.id }).where(eq(fundingSources.id, c.funding.id));
    // Beta Co has no account it can use yet: its CEO's default-model proposal refuses instead of picking App Co's account.
    const beta = (await c.req("POST", "/api/companies", { name: "Beta Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const client = await c.mcpFor(beta.company.id, beta.ceo.id);
    const blankHire = { name: "Default Dev", harness: "claude", provider: "anthropic", reason: "Builds things." };
    const refused = await client.callTool({ name: "propose_hire", arguments: blankHire });
    expect(refused).toMatchObject({ isError: true });
    expect(textOf(refused)).toContain("Settings → Funding");
    expect(await c.db.select().from(decisions).where(eq(decisions.companyId, beta.company.id))).toEqual([]);
    // Beta connects its own token: propose_hire and propose_team both pick Beta's account, never App Co's.
    const { secret: betaSecret } = (await c.req("POST", "/api/secrets", { name: "Beta Co Claude", kind: "claude_oauth_token", value: "sk-ant-oat01-beta-co-token" })).json();
    await c.req("POST", `/api/secrets/${betaSecret.id}/grants`, { companyId: beta.company.id, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const betaPlan = (await c.req("POST", "/api/funding-sources", { name: "Z Beta Claude", kind: "subscription", provider: "anthropic", secretId: betaSecret.id })).json() as { id: string };
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: blankHire }))).toMatch(/waiting for the owner's approval/);
    const [hire] = (await c.db.select().from(decisions).where(eq(decisions.companyId, beta.company.id))).filter((d) => d.question.includes("Default Dev"));
    expect((hire!.context as { proposal: { fundingSourceId: string } }).proposal.fundingSourceId).toBe(betaPlan.id);
    const plan = await client.callTool({
      name: "propose_team",
      arguments: { covered: "The CEO covers planning.", hires: [{ name: "Team Dev", template: "qa", harness: "claude", provider: "anthropic", reason: "Tests releases." }] },
    });
    expect(textOf(plan)).toMatch(/team plan is waiting for the owner/);
    const [team] = (await c.db.select().from(decisions).where(eq(decisions.companyId, beta.company.id))).filter((d) => (d.context as { type?: string }).type === "team_plan");
    expect((team!.context as { hires: Array<{ fundingSourceId: string }> }).hires[0]!.fundingSourceId).toBe(betaPlan.id);
    await client.close();
  });

  it("lists the valid model choices and refuses combinations the server can't run", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const options = JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: {} })));
    expect(options.harnesses).toEqual([{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }, { value: "opencode", label: "OpenCode" }, { value: "antigravity", label: "Antigravity (Google)" }]);
    expect(options.providers).toEqual(expect.arrayContaining([{ value: "anthropic", label: "Anthropic" }, { value: "ollama", label: "Ollama" }, { value: "synthetic", label: "Synthetic" }]));
    expect(options.fundingSources).toEqual([expect.objectContaining({ id: c.funding.id, name: "Claude Max", provider: "anthropic" })]);

    // An Ollama source can't run a Claude Code agent, and the provider must match the source.
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "A", harness: "claude", provider: "ollama", fundingSourceId: ollama.id, model: "qwen3:8b" }) }))).toContain("Claude Code can't run on Ollama");
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "B", provider: "ollama" }) }))).toContain("pays with Anthropic, not Ollama");
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "C", fundingSourceId: "not-a-uuid" }) }))).toContain("Invalid UUID");

    // A model list the runner reported is enforced for a real model ID.
    await c.db.insert(settings).values({ key: `models:${c.company.id}:opencode`, value: { models: [{ value: "ollama/qwen3:8b", name: "Qwen3" }, { value: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", name: "DeepSeek V4.1 Flash" }], observedAt: new Date().toISOString() } });
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "D", harness: "opencode", provider: "ollama", fundingSourceId: ollama.id, model: "ollama-cloud/unknown" }) }))).toContain("isn't in the list");
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "D", harness: "opencode", provider: "ollama", fundingSourceId: ollama.id, model: "ollama/qwen3:8b" }) }))).toMatch(/waiting for the owner's approval/);

    // A Synthetic plan pays for an OpenCode agent on a Synthetic model.
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "E", harness: "opencode", provider: "synthetic", fundingSourceId: synthetic.id, model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" }) }))).toMatch(/waiting for the owner's approval/);
    // The Brian case on a hire, not just a model change: a DeepSeek model on a Claude account. An API key (not a
    // Claude plan, which only Claude Code can use) keeps this about the model.
    const anthropicApi = (await c.req("POST", "/api/funding-sources", { name: "Anthropic API", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "F", harness: "opencode", provider: "anthropic", fundingSourceId: anthropicApi.id, model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" }) }))).toContain("Anthropic serves Claude models only");
    // A real move: a Claude agent hired onto Claude Max 2 instead of Claude Max.
    const claude2 = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "G", fundingSourceId: claude2.id }) }))).toMatch(/waiting for the owner's approval/);
    await client.close();
  });

  it("accepts an Ollama Cloud model on the Ollama account, never on OpenRouter (BOS-3526)", async () => {
    // The live shape of the bug: Freddy runs OpenCode on ollama-cloud/mistral-large-4, the company has an
    // Ollama plan and OpenRouter, and neither has a readable API model list. The form showed, and saved,
    // "paid from OpenRouter, the only source"; and propose_model_change with the Ollama provider was refused.
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    const openrouter = (await c.req("POST", "/api/funding-sources", { name: "OpenRouter", kind: "api_payg", provider: "openrouter" })).json() as { id: string };
    const model = "ollama-cloud/mistral-large-4";
    // The runner names Ollama Cloud that way, so its reported list has the model the owner picked.
    await c.db.insert(settings).values({ key: `models:${c.company.id}:opencode`, value: { models: [{ value: model, name: "Mistral Large 4" }], observedAt: new Date().toISOString() } });

    const change = { agent: "Engineer", harness: "opencode", provider: "ollama", model, fundingSourceId: ollama.id, reason: "Move Freddy back to Ollama Cloud." };
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: change }))).toMatch(/waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    expect(d!.question).toContain("Model: ollama-cloud/mistral-large-4 · Paid from: Ollama Cloud");

    // Without a named source, the hire derives the Ollama account, never OpenRouter.
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: { ...setupArgs(c, { name: "Ollama Dev" }), harness: "opencode", provider: "ollama", model, fundingSourceId: undefined } }))).toMatch(/waiting for the owner's approval/);
    const hired = (await c.db.select().from(decisions)).filter((x) => x.kind === "approval" && x.question.includes("Ollama Dev"))[0]!;
    expect(hired.question).toContain("Paid from: Ollama Cloud");

    // The wrong pairing is still refused: OpenRouter can't run an Ollama Cloud model.
    const wrong = await client.callTool({ name: "propose_model_change", arguments: { ...change, fundingSourceId: openrouter.id } });
    expect(textOf(wrong)).toContain("pays with OpenRouter, not Ollama");

    // model_options for the Ollama source lists the Ollama Cloud models the runner offers (BOS-3526).
    const opts = JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: { paidFrom: ollama.id } })));
    const listed = (opts.models.byFundingSource as Array<{ fundingSourceId: string; models: Array<{ value: string }> }>).find((m) => m.fundingSourceId === ollama.id);
    expect(listed?.models.map((m) => m.value)).toContain(model);
    // OpenRouter, whose list isn't read, is not given the Ollama Cloud model by name.
    const orOpts = (opts.models.byFundingSource as Array<{ fundingSourceId: string; models: Array<{ value: string }> }>).find((m) => m.fundingSourceId === openrouter.id);
    expect(orOpts?.models.map((m) => m.value) ?? []).not.toContain(model);
    await client.close();
  });

  it("takes a typed Ollama model the runner's list can't name, and says plainly when there is no list (BOS-3716)", async () => {
    // The owner's 5 Dec card: "the model list doesn't populate", and "mistral-large-4" was refused as not in the list
    // although the runner lists ollama-cloud/mistral-large-4 and the tool's own note says a valid ID can be typed.
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    const byFunding = async () => (JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: { paidFrom: ollama.id } }))).models.byFundingSource as Array<{ fundingSourceId: string; models: unknown[]; error: string | null }>).find((m) => m.fundingSourceId === ollama.id);

    // No runner list at all: the entry is there, empty, with the reason and the typed-ID way forward (never a bare []).
    const none = await byFunding();
    expect(none?.models).toEqual([]);
    expect(none?.error).toContain("Type the model ID");
    expect(none?.error).toContain("ollama-cloud/<name>");
    // With no list to judge by, a typed ID is accepted.
    const change = (model: string) => ({ agent: "Engineer", harness: "opencode", provider: "ollama", model, fundingSourceId: ollama.id, reason: "Owner asked for this model." });
    // One open card per agent: each proposal below starts from a clean board and reads the card it made.
    const propose = async (model: string) => {
      await c.db.delete(decisions);
      const said = textOf(await client.callTool({ name: "propose_model_change", arguments: change(model) }));
      return { said, question: (await c.db.select().from(decisions)).map((x) => x.question)[0] ?? "" };
    };
    expect((await propose("mistral-large-4")).said).toMatch(/waiting for the owner/);

    // A list that holds only the Ollama Cloud names.
    await c.db.insert(settings).values({ key: `models:${c.company.id}:opencode`, value: { models: [{ value: "ollama-cloud/mistral-large-4", name: "Mistral Large 4" }, { value: "openrouter/some/model", name: "Other" }], observedAt: new Date().toISOString() } });
    expect((await byFunding())?.error).toBeNull();
    // A bare cloud name is stored under the full one OpenCode runs.
    const bare = await propose("mistral-large-4");
    expect(bare.said).toMatch(/waiting for the owner/);
    expect(bare.question).toContain("Model: ollama-cloud/mistral-large-4 · Paid from: Ollama Cloud");
    // A model the account pulled itself is not in a cloud list, and is taken as typed.
    expect((await propose("qwen3:8b")).question).toContain("Model: qwen3:8b");
    expect((await propose("ollama/qwen3:8b")).question).toContain("Model: ollama/qwen3:8b");
    // An Ollama Cloud name the list doesn't hold is still refused, as a typo.
    expect((await propose("ollama-cloud/mistral-large-44")).said).toContain("isn't in the list");
    await client.close();
  });

  it("accepts a bare OpenAI model on an OpenAI account, never as Ollama's (BOS-3526)", async () => {
    // The review regression: modelProvider claimed every bare name for Ollama, so gpt-5 on an OpenAI account was
    // refused as "Ollama's model" by propose_hire, propose_model_change and the owner's save. A bare OpenAI name
    // is the OpenAI account's by its own list, and Ollama's only when an Ollama account pulls it.
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const openai = (await c.req("POST", "/api/funding-sources", { name: "OpenAI", kind: "subscription", provider: "openai" })).json() as { id: string };
    const hired = await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Codex Dev", harness: "codex", provider: "openai", model: "gpt-5", fundingSourceId: openai.id }) });
    expect(textOf(hired)).toMatch(/waiting for the owner's approval/);
    const change = await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", harness: "codex", provider: "openai", model: "o3", fundingSourceId: openai.id, reason: "Move to o3 on the OpenAI plan." } });
    expect(textOf(change)).toMatch(/waiting for the owner/);
    await client.close();
  });

  it("model_options can be narrowed by agent, funding source or section, so a 30-agent answer fits a chat (BOS-1402)", async () => {
    const c = (ctx = await setup());
    const second = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    for (let i = 0; i < 32; i++) {
      const a = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: `Dev ${i}`, template: "engineer" })).json() as { id: string };
      await c.db.update(agents).set({ fundingSourceId: i % 2 ? second.id : c.funding.id, model: "claude-opus-4-5" }).where(eq(agents.id, a.id));
    }
    const models = Array.from({ length: 400 }, (_, i) => ({ value: `ollama/model-${i}-with-a-long-name`, name: `Model number ${i} with a long display name` }));
    await c.db.insert(settings).values({ key: `models:${c.company.id}:opencode`, value: { models, observedAt: new Date().toISOString() } });
    const client = await c.mcp(c.ceo.id);
    const call = async (args: Record<string, unknown>) => textOf(await client.callTool({ name: "model_options", arguments: args }));

    const whole = await call({});
    expect(JSON.parse(whole).current.length).toBeGreaterThan(30);
    expect(whole.length).toBeGreaterThan(40_000); // the unfiltered answer is the big one

    const one = await call({ agent: "dev 3" });
    expect(one.length).toBeLessThan(whole.length / 2);
    expect(JSON.parse(one).current).toEqual([expect.objectContaining({ name: "Dev 3", fundingSourceName: "Claude Max 2", harness: "claude" })]);
    expect(JSON.parse(one).models.runner).not.toHaveProperty("opencode");

    const paid = JSON.parse(await call({ paidFrom: second.id, section: "current" }));
    expect(Object.keys(paid)).toEqual(["current"]);
    expect(paid.current).toHaveLength(16);
    expect(paid.current.every((a: { fundingSourceId: string }) => a.fundingSourceId === second.id)).toBe(true);
    expect(JSON.parse(await call({ paidFrom: second.id })).fundingSources).toEqual([expect.objectContaining({ id: second.id })]);

    const section = await call({ section: "fundingSources" });
    expect(Object.keys(JSON.parse(section))).toEqual(["fundingSources"]);
    expect(section.length).toBeLessThan(2_000);
    // Current for 34 agents stays far under the chat limit (ticket asks for under 10,000).
    const currentAll = await call({ section: "current" });
    const count = JSON.parse(currentAll).current.length as number;
    expect((currentAll.length / count) * 30).toBeLessThan(10_000); // 30 agents' worth
    expect((await call({ paidFrom: second.id, section: "current" })).length).toBeLessThan(10_000);

    expect(await client.callTool({ name: "model_options", arguments: { agent: "Nobody" } })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: "model_options", arguments: { paidFrom: "nope" } })).toMatchObject({ isError: true });
    await client.close();
  });

  it("proposes a model change for an existing agent and applies it only on the owner's say-so", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    const change = { agent: "Engineer", harness: "opencode", provider: "ollama", model: "qwen3:8b", fundingSourceId: ollama.id, reason: "Cheaper for routine work." };
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: change }))).toMatch(/waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    expect(d).toMatchObject({ options: ["Approve", "Edit", "Reject"], recommendedOption: "Approve" });
    expect(d!.recommendedWhy).toBe("the CEO asked for this: Cheaper for routine work.");
    // Nothing changes until the owner answers. The Engineer starts on the blank (Default) model, paid from the only
    // Claude plan, so the card shows that as its current setup and the proposal only takes effect on the owner's say-so.
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ agentKind: "claude", model: null, fundingSourceId: c.funding.id });
    expect(d!.question).toContain("Current: Harness: Claude Code · Provider: Anthropic · Model: default · Paid from: Claude Max");
    expect(d!.question).toContain("Harness: OpenCode · Provider: Ollama · Model: qwen3:8b · Paid from: Ollama Cloud");

    // An edit is checked with the same rules: a Claude Code harness on Ollama is refused and the card stays open.
    const bad = await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Edit", modelConfig: { harness: "claude", provider: "ollama", model: "qwen3:8b", fundingSourceId: ollama.id } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().message).toContain("Claude Code can't run on Ollama");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");

    // Reject changes nothing.
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Reject" })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ agentKind: "claude", model: null, fundingSourceId: c.funding.id });

    // A second proposal, approved, lands only between runs and says so.
    await client.callTool({ name: "propose_model_change", arguments: change });
    const open = (await c.db.select().from(decisions)).find((x) => x.status === "open" && (x.context as { type?: string }).type === "model_change")!;
    expect((await c.req("POST", `/api/decisions/${open.id}/answer`, { answer: "Approve" })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ agentKind: "opencode", model: "qwen3:8b", fundingSourceId: ollama.id });
    const applied = (await c.db.select().from(decisions).where(eq(decisions.id, open.id)))[0]!;
    expect((applied.context as { applied?: { afterRunId: string | null; config?: unknown } }).applied).toMatchObject({ afterRunId: null, config: { harness: "opencode", provider: "ollama", model: "qwen3:8b", fundingSourceId: ollama.id } });
    await client.close();
  });

  it("shows each agent's thinking level in model_options and says thinking stays on the model-change card (BOS-4871)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const options = async (args: Record<string, unknown> = {}) => JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: args })));
    const before = await options({ section: "current" });
    expect(before.current.find((a: { name: string }) => a.name === "Engineer")).toMatchObject({ thinking: "default" });

    await c.db.update(agents).set({ thinking: "max" }).where(eq(agents.id, c.worker.id));
    const after = await options({ agent: "Engineer" });
    expect(after.current[0]).toMatchObject({ name: "Engineer", thinking: "max" });
    // A CEO sees only their own company's agents and their thinking levels.
    const beta = (await c.req("POST", "/api/companies", { name: "Beta Co" })).json() as { company: { id: string }; ceo: { id: string } };
    const betaWorker = (await c.req("POST", `/api/companies/${beta.company.id}/agents`, { name: "Beta Engineer" })).json() as { id: string };
    await c.db.update(agents).set({ thinking: "high" }).where(eq(agents.id, betaWorker.id));
    expect((after.current as Array<{ name: string }>).map((a) => a.name)).not.toContain("Beta Engineer");
    const betaClient = await c.mcpFor(beta.company.id, beta.ceo.id);
    const betaOptions = JSON.parse(textOf(await betaClient.callTool({ name: "model_options", arguments: {} })));
    expect(betaOptions.current.map((a: { name: string }) => a.name)).not.toContain("Engineer");
    expect(betaOptions.current.find((a: { name: string }) => a.name === "Beta Engineer")).toMatchObject({ thinking: "high" });
    await betaClient.close();
    expect(textOf(await client.callTool({ name: "model_options", arguments: { agent: "Engineer" } }))).toMatch(/this is the level that is set/i);
    const desc = (await client.listTools()).tools.find((t) => t.name === "model_options")!.description;
    expect(desc).toMatch(/this is the level that is set/i);
    expect(desc).toMatch(/If a model doesn't offer it, the run uses the model's default/i);

    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", model: "claude-opus-4-5", reason: "Test." } }))).toMatch(/waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    expect(d!.question).toContain("Thinking stays at max.");
    await client.close();
  });

  it("refuses a model change whose model the account can't serve, and accepts a real move (BOS-477)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const claude2 = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    const deepseek = "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017";
    // Brian's setup before the incident: OpenCode on Ollama paying Synthetic.
    await c.db.update(agents).set({ agentKind: "opencode", model: deepseek, fundingSourceId: synthetic.id }).where(eq(agents.id, c.worker.id));

    // The Brian case: the same DeepSeek model moved onto a Claude account. An Anthropic API key (not a Claude plan,
    // which only Claude Code can use) keeps this about the model. Refused, and no card is raised.
    const anthropicApi = (await c.req("POST", "/api/funding-sources", { name: "Anthropic API", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
    const brian = await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", provider: "anthropic", fundingSourceId: anthropicApi.id, reason: "Move everyone off the exhausted account." } });
    expect(brian).toMatchObject({ isError: true });
    expect(textOf(brian)).toContain("Anthropic serves Claude models only");
    expect(await c.db.select().from(decisions)).toEqual([]);

    // A paid-from-only change keeps harness and model and is checked the same way.
    const onlySource = await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", fundingSourceId: anthropicApi.id, reason: "Same setup, new account." } });
    expect(onlySource).toMatchObject({ isError: true });
    expect(textOf(onlySource)).toContain("Anthropic serves Claude models only");

    // A real move — a Claude agent from Claude Max to Claude Max 2 — is accepted.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", fundingSourceId: claude2.id, reason: "The first account is exhausted." } }))).toMatch(/waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    expect((d!.context as { proposed: unknown }).proposed).toMatchObject({ harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: claude2.id, fundingSourceName: "Claude Max 2" });

    // The owner's Edit dialog is checked the same way.
    const edited = await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Edit", modelConfig: { harness: "opencode", provider: "anthropic", model: deepseek, fundingSourceId: anthropicApi.id } });
    expect(edited.statusCode).toBe(422);
    expect(edited.json().message).toContain("Anthropic serves Claude models only");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");
    await client.close();
  });

  it("lets the owner approve or edit a plan-to-pay-as-you-go model change on the card, which is the confirmation (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const api = (await c.req("POST", "/api/funding-sources", { name: "Anthropic API", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
    // The agent starts on the Claude Max subscription plan.
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));

    // The CEO proposes moving it to the API key (pay as you go).
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", fundingSourceId: api.id, reason: "The plan is used up." } }))).toMatch(/waiting for the owner/);
    const [first] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change" && x.status === "open");
    // Approving the card is the owner's confirmation: it goes through, not the raw confirm_payg refusal.
    const approved = await c.req("POST", `/api/decisions/${first!.id}/answer`, { answer: "Approve" });
    expect(approved.statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ fundingSourceId: api.id });

    // An Edit from the plan to another pay-as-you-go source is also the owner's confirmation.
    await c.db.update(agents).set({ fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", fundingSourceId: api.id, reason: "The plan is used up." } }))).toMatch(/waiting for the owner/);
    const [second] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change" && x.status === "open");
    const edited = await c.req("POST", `/api/decisions/${second!.id}/answer`, { answer: "Edit", modelConfig: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: api.id } });
    expect(edited.statusCode).toBeLessThan(300);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ fundingSourceId: api.id });
    await client.close();
  });

  describe("a model-change card follows the agent's live setup (BOS-3824)", () => {
    // The Freddy case: the CEO asks to move an agent to one setup; before the owner answers, the owner moves it to another by hand.
    async function raised(c: Awaited<ReturnType<typeof setup>>) {
      const client = await c.mcp(c.ceo.id);
      const claude2 = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" })).json() as { id: string };
      await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
      expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", fundingSourceId: claude2.id, reason: "Move to the second account." } }))).toMatch(/waiting for the owner/);
      const [card] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change" && x.status === "open");
      await client.close();
      return { card: card!, claude2 };
    }
    const cardRow = async (c: Awaited<ReturnType<typeof setup>>, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
    const workerRow = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]!;

    it("closes the open card by system, with the reason and the closed notice, when the owner changes the agent's model", async () => {
      const c = (ctx = await setup());
      const { card } = await raised(c);
      const saved = await c.req("PATCH", `/api/agents/${c.worker.id}`, { model: "claude-sonnet-4-5" });
      expect(saved.statusCode).toBe(200);
      const after = await cardRow(c, card.id);
      expect(after.status).toBe("withdrawn");
      expect(after.answer).toBeNull();
      const ctxAfter = after.context as { withdrawn: { by: string; note: string }; closedNotice: { why: string; text: string } };
      expect(ctxAfter.withdrawn.by).toBe("system");
      expect(ctxAfter.withdrawn.note).toMatch(/^Engineer's setup was changed to Harness: Claude Code · Provider: .* · Model: claude-sonnet-4-5 · Paid from: .* on \d{1,2} \w{3}; this proposal no longer applies\.$/);
      expect(ctxAfter.closedNotice).toMatchObject({ why: "closed" });
      expect(ctxAfter.closedNotice.text).toContain("this proposal no longer applies");
      // The CEO is no longer blocked from proposing afresh.
      const client = await c.mcp(c.ceo.id);
      expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", model: "claude-opus-4-5", reason: "Back up to Opus." } }))).toMatch(/waiting for the owner/);
      await client.close();
    });

    it("closes it too when only paid-from changes, and leaves a card alone while the agent is still on its \"Current\"", async () => {
      const c = (ctx = await setup());
      const { card, claude2 } = await raised(c);
      // A change that doesn't touch the setup (starring) leaves the card open.
      expect((await c.req("PATCH", `/api/agents/${c.worker.id}`, { starred: true })).statusCode).toBe(200);
      expect((await cardRow(c, card.id)).status).toBe("open");
      // Moving to the proposed source by hand also makes the card moot: it is closed, not left to be approved.
      expect((await c.req("PATCH", `/api/agents/${c.worker.id}`, { fundingSourceId: claude2.id })).statusCode).toBe(200);
      expect((await cardRow(c, card.id)).status).toBe("withdrawn");
    });

    it("refuses Approve after the owner changed the setup: the agent keeps the owner's change and the card closes", async () => {
      const c = (ctx = await setup());
      const { card } = await raised(c);
      // The owner's change lands without the card being closed (a direct row write, the state before this fix), so only the Approve check stands.
      await c.db.update(agents).set({ model: "claude-sonnet-4-5" }).where(eq(agents.id, c.worker.id));
      const approved = await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" });
      expect(approved.statusCode).toBe(422);
      expect(approved.json().message).toMatch(/Engineer's setup was changed to .*claude-sonnet-4-5.*this proposal no longer applies/);
      expect(await workerRow(c)).toMatchObject({ model: "claude-sonnet-4-5", fundingSourceId: c.funding.id });
      const after = await cardRow(c, card.id);
      expect(after.status).toBe("withdrawn");
      expect((after.context as { withdrawn: { by: string } }).withdrawn.by).toBe("system");
    });

    it("refuses Edit the same way", async () => {
      const c = (ctx = await setup());
      const { card, claude2 } = await raised(c);
      await c.db.update(agents).set({ model: "claude-sonnet-4-5" }).where(eq(agents.id, c.worker.id));
      const edited = await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Edit", modelConfig: { harness: "claude", provider: "anthropic", model: "claude-opus-4-5", fundingSourceId: claude2.id } });
      expect(edited.statusCode).toBe(422);
      expect(edited.json().message).toContain("this proposal no longer applies");
      expect(await workerRow(c)).toMatchObject({ model: "claude-sonnet-4-5", fundingSourceId: c.funding.id });
      expect((await cardRow(c, card.id)).status).toBe("withdrawn");
    });

    it("still applies Approve when the agent is on the setup the card shows", async () => {
      const c = (ctx = await setup());
      const { card, claude2 } = await raised(c);
      expect((await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Approve" })).statusCode).toBeLessThan(300);
      expect(await workerRow(c)).toMatchObject({ fundingSourceId: claude2.id });
      expect((await cardRow(c, card.id)).status).toBe("answered");
    });
  });

  it("lists every live agent's current setup so a change across the team can be checked (BOS-477)", async () => {
    const c = (ctx = await setup());
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic.id }).where(eq(agents.id, c.worker.id));
    const client = await c.mcp(c.ceo.id);
    const options = JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: {} })));
    const engineer = (options.current as Array<Record<string, unknown>>).find((a) => a.name === "Engineer");
    expect(engineer).toMatchObject({ harness: "opencode", harnessLabel: "OpenCode", provider: "synthetic", providerLabel: "Synthetic", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic.id, fundingSourceName: "Synthetic" });
    expect((options.current as Array<Record<string, unknown>>).some((a) => a.role === "ceo")).toBe(true);
    // A retired agent isn't in the list.
    await c.req("POST", `/api/agents/${c.worker.id}/retire`, {});
    const after = JSON.parse(textOf(await client.callTool({ name: "model_options", arguments: {} })));
    expect((after.current as Array<{ name: string }>).some((a) => a.name === "Engineer")).toBe(false);
    await client.close();
  });

  it("keeps model-change and hire cards on the owner's queue, never the team's (BOS-128)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", harness: "opencode", provider: "ollama", model: "qwen3:8b", fundingSourceId: ollama.id, reason: "Cheaper for routine work." } });
    await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Sam", template: "scrum-master", reason: "Someone should keep an eye on the checkout tickets." }) });
    const [change] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    const [hire] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "hire");
    const queue = (await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>;
    const withTeam = (await c.req("GET", "/api/decisions/with-team")).json() as Array<{ id: string }>;
    expect(queue.map((x) => x.id)).toEqual(expect.arrayContaining([change!.id, hire!.id]));
    expect(withTeam.map((x) => x.id)).not.toContain(change!.id);
    expect(withTeam.map((x) => x.id)).not.toContain(hire!.id);
    await client.close();
  });

  it("auto-picks a source for a provider-only change, refuses a second open card, and records an edited config", async () => {
    const c = (ctx = await setup());
    await c.db.update(agents).set({ agentKind: "opencode", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    const ollama = (await c.req("POST", "/api/funding-sources", { name: "Ollama Cloud", kind: "subscription", provider: "ollama" })).json() as { id: string };
    const client = await c.mcp(c.ceo.id);
    const change = { agent: "Engineer", provider: "ollama", model: "qwen3:8b", reason: "Cheaper for routine work." };
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: change }))).toMatch(/waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    expect((d!.context as { proposed: { fundingSourceId: string } }).proposed.fundingSourceId).toBe(ollama.id);
    // A second card for the same agent would be a race on one setting.
    expect(await client.callTool({ name: "propose_model_change", arguments: change })).toMatchObject({ isError: true });

    // Edit goes through the validator, and the card records the values that actually landed.
    const edited = { harness: "opencode", provider: "ollama", model: "qwen3:8b", fundingSourceId: ollama.id };
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Edit", modelConfig: edited })).statusCode).toBe(200);
    const after = (await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!;
    expect((after.context as { applied?: { config?: unknown } }).applied?.config).toMatchObject(edited);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ agentKind: "opencode", model: "qwen3:8b", fundingSourceId: ollama.id });
    await client.close();
  });

  it("changes instructions with a notification and undo, or waits when the owner approves edits too", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    // The CEO reads the current text before revising it; other agents can't.
    const read = textOf(await client.callTool({ name: "agent_instructions", arguments: { agent: "engineer" } }));
    expect(read).toMatch(/^# Engineer: Engineer \(hired from the engineer template\)/);
    expect(read).toContain("You build and fix software");
    const worker = await c.mcp(c.worker.id);
    expect(textOf(await worker.callTool({ name: "agent_instructions", arguments: { agent: "CEO" } }))).toBe("Only your company's CEO can read other agents' instructions.");
    await worker.close();
    expect(textOf(await client.callTool({ name: "update_instructions", arguments: { agent: "engineer", instructions: "Work only on the API.", reason: "The site is frozen." } }))).toContain("updated from their next run");
    const [eng] = await c.db.select().from(agents).where(eq(agents.id, c.worker.id));
    expect(eng!.instructions).toBe("Work only on the API.");
    expect((await c.db.select().from(notifications)).map((n) => n.title)).toContain("The CEO changed Engineer's instructions");
    const change = ((await c.req("GET", `/api/agents/${c.worker.id}/history`)).json() as Array<{ c: { id: string; field: string; byAgentId: string } }>).find((h) => h.c.field === "instructions")!;
    expect(change.c.byAgentId).toBe(c.ceo.id);
    expect((await c.req("POST", `/api/agent-changes/${change.c.id}/undo`)).json().instructions).toContain("You build and fix software");

    await c.req("PUT", `/api/companies/${c.company.id}/agent-approvals`, { approvals: "hires_and_edits" });
    expect(textOf(await client.callTool({ name: "update_instructions", arguments: { agent: "Engineer", instructions: "Pair with QA.", reason: "Fewer bugs." } }))).toContain("waiting for the owner's approval");
    // A long change: the card's question holds the start, the queue carries all of it for the owner to read.
    const long = `Pair with QA.\n${"x".repeat(5000)}`;
    await client.callTool({ name: "update_instructions", arguments: { agent: "Engineer", instructions: long, reason: "Longer." } });
    const queued = (await c.req("GET", "/api/decisions")).json() as Array<{ id: string; question: string; context: { instructions?: string } }>;
    const longOne = queued.find((q) => q.context.instructions === long)!;
    expect(longOne.question.length).toBeLessThan(long.length);
    await c.db.delete(decisions).where(eq(decisions.id, longOne.id));
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Apply the change" });
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]!.instructions).toBe("Pair with QA.");
    expect(await client.callTool({ name: "update_instructions", arguments: { agent: "Nobody", instructions: "x", reason: "y" } })).toMatchObject({ isError: true });
    await client.close();
  });
});

describe("the CEO assigns tickets, including to a planned hire", () => {
  const make = async (c: Awaited<ReturnType<typeof setup>>, title: string, assigneeAgentId?: string) => {
    const [pr] = await c.db.select().from(projects).where(eq(projects.companyId, c.company.id));
    const p = pr ?? (await c.db.insert(projects).values({ companyId: c.company.id, name: "App" }).returning())[0]!;
    await c.db.insert(tickets).values({ companyId: c.company.id, projectId: p.id, title, systemState: "ready", assigneeAgentId: assigneeAgentId ?? null });
  };
  const ticketOf = async (c: Awaited<ReturnType<typeof setup>>, title: string) => {
    const [t] = await c.db.select().from(tickets).where(eq(tickets.title, title));
    return t!;
  };

  it("sets and clears a ticket's assignee with a reason in the activity log, for managers only", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    await make(c, "Fix login");
    const t = await ticketOf(c, "Fix login");
    expect(t.assigneeAgentId).toBeNull();

    const set = await client.callTool({ name: "update_ticket", arguments: { ticketId: t.id, assignee: "Engineer", reason: "Engineer owns the login code" } });
    expect(set).not.toHaveProperty("isError", true);
    expect((await ticketOf(c, "Fix login")).assigneeAgentId).toBe(c.worker.id);
    let log = (await c.db.select().from(activity).where(eq(activity.ticketId, t.id))).map((a) => a.summary);
    expect(log).toContain("Assigned to Engineer");
    expect(log.some((s) => s.includes("Engineer owns the login code"))).toBe(true);

    expect(await client.callTool({ name: "update_ticket", arguments: { ticketId: t.id, assignee: "Nobody Here", reason: "r" } })).toMatchObject({ isError: true });

    await client.callTool({ name: "update_ticket", arguments: { ticketId: t.id, assignee: null, reason: "Reassigning later" } });
    expect((await ticketOf(c, "Fix login")).assigneeAgentId).toBeNull();
    log = (await c.db.select().from(activity).where(eq(activity.ticketId, t.id))).map((a) => a.summary);
    expect(log).toContain("Assigned to nobody");

    const other = await c.mcp(c.worker.id);
    expect(await other.callTool({ name: "update_ticket", arguments: { ticketId: t.id, assignee: "Engineer", reason: "r" } })).toMatchObject({ isError: true });
    await other.close();
    await client.close();
  });

  it("assigns tickets planned for a hire when the owner approves it, and leaves taken ones alone", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    await make(c, "Design the filter bar");
    await make(c, "Already taken", c.worker.id);
    const planned = await ticketOf(c, "Design the filter bar");
    const taken = await ticketOf(c, "Already taken");

    expect(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Dee", template: "scrum-master", reason: "r", forTickets: [randomUUID()] }) })).toMatchObject({ isError: true });
    const r = await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Dee", template: "scrum-master", reason: "Needs a designer", forTickets: [planned.id, taken.id] }) });
    expect(textOf(r)).toMatch(/waiting for the owner's approval/);
    expect((await ticketOf(c, "Design the filter bar")).assigneeAgentId).toBeNull();

    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" })).statusCode).toBeLessThan(300);
    const [dee] = await c.db.select().from(agents).where(eq(agents.name, "Dee"));
    expect((await ticketOf(c, "Design the filter bar")).assigneeAgentId).toBe(dee!.id);
    expect((await ticketOf(c, "Already taken")).assigneeAgentId).toBe(c.worker.id);
    await client.close();
  });

  it("takes skills on a hire, lists them on the card, and the new agent has them from its first run (BOS-889)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "written", name: "triage", description: "Sorts bug reports.", body: "Steps." });
    await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "written", name: "copy", description: "Writes the copy.", body: "Steps." });
    // An unknown skill is refused with the same words a team plan uses, and no card is raised.
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Nope", reason: "r", skills: ["missing"] }) }))).toBe("There's no skill or pack called missing in the library.");
    expect(await c.db.select().from(decisions)).toEqual([]);

    const r = await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Ada", template: "qa", reason: "Checks the releases.", skills: ["triage", "copy"] }) });
    expect(textOf(r)).toContain("and skills");
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    expect(d!.question).toContain("Skills: triage, copy.");
    expect((d!.context as { proposal: { skills?: string[] } }).proposal.skills).toEqual(["triage", "copy"]);
    expect(await c.db.select().from(agents).where(eq(agents.name, "Ada"))).toEqual([]);

    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" })).statusCode).toBeLessThan(300);
    const [ada] = await c.db.select().from(agents).where(eq(agents.name, "Ada"));
    const held = (await c.db.select().from(agentSkills).where(eq(agentSkills.agentId, ada!.id))).length;
    // The hire also gets whatever the template gives by default (BOS-2631, BOS-3494), then the two named here.
    const defaults = builtinSkillsForTemplate("qa");
    expect(held).toBe(defaults.length + 2);
    const list = (await c.req("GET", `/api/companies/${c.company.id}/skills`)).json() as Array<{ name: string; agents: Array<{ name: string }> }>;
    expect(list.filter((s) => s.agents.some((a) => a.name === "Ada")).map((s) => s.name).sort()).toEqual([...defaults, "copy", "triage"].sort());
    await client.close();
  });

  it("refuses a hire whose skill was deleted before approval, and no duplicate is hired on a retry (BOS-889 review)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    // The skill is added straight to the library, then deleted by its id while the card sits open.
    await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "written", name: "triage", description: "Sorts bug reports.", body: "Steps." });
    const triage = (await c.db.select({ id: skills.id }).from(skills).where(eq(skills.name, "triage")))[0]!;
    await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Ada", template: "qa", reason: "r", skills: ["triage"] }) });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    // The skill goes away while the card sits open. The answer is refused and nobody is hired, so the
    // card can be answered again without hiring a second Ada.
    await c.req("DELETE", `/api/companies/${c.company.id}/skills/${triage.id}`);
    expect(await c.db.select().from(skills).where(eq(skills.name, "triage"))).toEqual([]);
    const failed = await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" });
    expect(failed.json().message).toContain("Nobody was hired");
    expect(failed.json().message).toContain("There's no skill or pack called triage in the library.");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");
    expect(await c.db.select().from(agents).where(eq(agents.name, "Ada"))).toEqual([]);

    // Nothing was hired, so a second answer after the skill is back hires exactly one Ada.
    await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "written", name: "triage", description: "Sorts bug reports.", body: "Steps." });
    expect((await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" })).statusCode).toBeLessThan(300);
    const adas = await c.db.select().from(agents).where(eq(agents.name, "Ada"));
    expect(adas).toHaveLength(1);
    // The template's default skills, plus triage exactly once (the earlier refusal hired nobody, so no duplicate).
    const triageSkill = (await c.db.select({ id: skills.id }).from(skills).where(eq(skills.name, "triage")))[0]!;
    const adasSkills = await c.db.select().from(agentSkills).where(eq(agentSkills.agentId, adas[0]!.id));
    expect(adasSkills).toHaveLength(builtinSkillsForTemplate("qa").length + 1);
    expect(adasSkills.filter((s) => s.skillId === triageSkill.id)).toHaveLength(1);
    await client.close();
  });

  it("keeps a hire card open when its setup no longer checks out, and hires nobody", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    await client.callTool({ name: "propose_hire", arguments: setupArgs(c, { name: "Rae", template: "qa", reason: "Releases need testing." }) });
    const [d] = await c.db.select().from(decisions).where(eq(decisions.kind, "approval"));
    // The funding source it was checked against is gone by the time the owner answers.
    await c.db.delete(fundingSources).where(eq(fundingSources.id, c.funding.id));
    const failed = await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Hire" });
    expect(failed.statusCode).toBe(422);
    expect(failed.json().message).toContain("No funding source with that ID");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, d!.id)))[0]!.status).toBe("open");
    expect(await c.db.select().from(agents).where(eq(agents.name, "Rae"))).toEqual([]);

    // A card raised before hires carried the four fields is reopened, not closed with nobody hired.
    const [legacy] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        raisedByAgentId: c.ceo.id,
        kind: "approval",
        tier: "owner",
        question: "The CEO wants to hire Old.",
        options: ["Hire", "Don't hire"],
        recommendedOption: "Hire",
        context: { type: "hire", proposal: { name: "Old", template: "qa", model: "claude-opus-4-5", fundingSourceId: c.funding.id }, byAgentId: c.ceo.id },
      })
      .returning({ id: decisions.id });
    const stale = await c.req("POST", `/api/decisions/${legacy!.id}/answer`, { answer: "Hire" });
    expect(stale.statusCode).toBe(422);
    expect(stale.json().message).toContain("Choose a harness");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, legacy!.id)))[0]!.status).toBe("open");
    expect(await c.db.select().from(agents).where(eq(agents.name, "Old"))).toEqual([]);
    await client.close();
  });

  // BOS-3335: the funding source is picked from the model, never left for the owner to get wrong.
  it("picks paid from from the model when fundingSourceId is left out (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const client = await c.mcp(c.ceo.id);
    // One Claude account: a Claude model hire with no source is paid from it; the card names it.
    const hire = setupArgs(c, { name: "Sol", reason: "Needs a hand." });
    delete (hire as { fundingSourceId?: string }).fundingSourceId;
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: hire }))).toMatch(/waiting for the owner's approval/);
    const [hd] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "hire");
    expect(hd!.question).toContain("Paid from: Claude Max");
    expect((hd!.context as { proposal: { fundingSourceId: string } }).proposal.fundingSourceId).toBe(c.funding.id);
    await client.close();
  });

  it("picks the account in account order, and refuses a model no source can pay for (BOS-3335)", async () => {
    const c = (ctx = await setup());
    // A second Claude account ranks first, so it is the one picked for a Claude model with none named.
    const second = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json() as { id: string };
    await c.db.update(fundingSources).set({ fallbackRank: 2 }).where(eq(fundingSources.id, c.funding.id));
    const client = await c.mcp(c.ceo.id);
    const hire = setupArgs(c, { name: "Sol", reason: "Needs a hand." });
    delete (hire as { fundingSourceId?: string }).fundingSourceId;
    expect(textOf(await client.callTool({ name: "propose_hire", arguments: hire }))).toMatch(/waiting/);
    const [hd] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "hire");
    expect((hd!.context as { proposal: { fundingSourceId: string } }).proposal.fundingSourceId).toBe(second.id);

    // A model change with no source named picks the same account order, never the current one when it can't pay.
    // The agent is on a Synthetic source; moving it to a Claude model means the source can't pay, so account order decides.
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic.id }).where(eq(agents.id, c.worker.id));
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", harness: "claude", model: "claude-opus-4-5", reason: "Move up to Opus." } }))).toMatch(/waiting/);
    const [md] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change" && x.status === "open");
    expect((md!.context as { proposed: { fundingSourceId: string } }).proposed.fundingSourceId).toBe(second.id);

    // An OpenAI model with no OpenAI source: a plain refusal naming Settings → Funding, and no card raised.
    const before = (await c.db.select().from(decisions)).length;
    const bad = await client.callTool({ name: "propose_hire", arguments: { name: "Gpt", harness: "opencode", provider: "openai", model: "gpt-5", reason: "Trying the API." } });
    expect(bad).toMatchObject({ isError: true });
    expect(textOf(bad)).toContain("Settings → Funding");
    expect((await c.db.select().from(decisions)).length).toBe(before);
    await client.close();
  });

  it("picks each hire's paid from from its model in a team plan, and refuses when no source fits (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    const client = await c.mcp(c.ceo.id);
    const plan = await client.callTool({
      name: "propose_team",
      arguments: {
        covered: "The CEO covers planning.",
        hires: [
          { name: "Ada", template: "qa", harness: "claude", provider: "anthropic", model: "claude-opus-4-5", reason: "Tests the releases." },
          { name: "Syn", template: "engineer", harness: "opencode", provider: "synthetic", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", reason: "Cheap routine work." },
        ],
      },
    });
    expect(textOf(plan)).toMatch(/team plan is waiting for the owner/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "team_plan");
    const ctx2 = d!.context as { hires: Array<{ name: string; fundingSourceId: string; fundingSourceName: string; fundingSourceKind: string }>; costLine: string };
    expect(ctx2.hires.map((h) => h.name)).toEqual(["Ada", "Syn"]);
    expect(ctx2.hires[0]).toMatchObject({ fundingSourceId: c.funding.id, fundingSourceName: "Claude Max", fundingSourceKind: "subscription" });
    expect(ctx2.hires[1]).toMatchObject({ fundingSourceId: synthetic.id, fundingSourceName: "Synthetic", fundingSourceKind: "subscription" });
    expect(d!.question).toContain("On your Claude Max: no extra cost");
    expect(ctx2.costLine).toContain("On your Claude Max: no extra cost");

    // A hire whose model no source can pay for refuses plainly and names Settings → Funding; no plan is raised.
    const before = (await c.db.select().from(decisions)).length;
    const bad = await client.callTool({ name: "propose_team", arguments: { covered: "x", hires: [{ name: "Bad", harness: "opencode", provider: "openai", model: "gpt-5", reason: "r" }] } });
    expect(bad).toMatchObject({ isError: true });
    expect(textOf(bad)).toContain("Settings → Funding");
    expect((await c.db.select().from(decisions)).length).toBe(before);
    await client.close();
  });

  it("re-picks paid from when an agent's model moves to one its source can't pay for, and says what it changed from (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    // The engineer sits on the Claude account.
    await c.db.update(agents).set({ agentKind: "opencode", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    const client = await c.mcp(c.ceo.id);
    // Ask for only the model: the source must follow it, not be named.
    expect(textOf(await client.callTool({ name: "propose_model_change", arguments: { agent: "Engineer", harness: "opencode", provider: "synthetic", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", reason: "Cheaper." } }))).toMatch(/waiting/);
    const [d] = (await c.db.select().from(decisions)).filter((x) => (x.context as { type?: string }).type === "model_change");
    const ctx2 = d!.context as { proposed: { fundingSourceId: string }; derivedSource?: boolean };
    expect(ctx2.proposed.fundingSourceId).toBe(synthetic.id);
    expect(ctx2.derivedSource).toBe(true);
    expect(d!.question).toContain("Paid from: Claude Max");
    expect(d!.question).toContain("Paid from: Synthetic");
    await client.close();
  });

  it("re-picks paid from on the owner's agent settings form when the model changes (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const synthetic = (await c.req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "opencode", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    // A PATCH that changes only the model moves the source with it, so the stored pair is never wrong.
    expect((await c.req("PATCH", `/api/agents/${c.worker.id}`, { model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", agentKind: "opencode" })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]).toMatchObject({ model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017", fundingSourceId: synthetic.id });
  });

  it("asks the owner to confirm a move from a plan to a pay-as-you-go source (BOS-3335)", async () => {
    const c = (ctx = await setup());
    const payg = (await c.req("POST", "/api/funding-sources", { name: "Anthropic API", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
    await c.db.update(agents).set({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: c.funding.id }).where(eq(agents.id, c.worker.id));
    // A plain save that moves to the pay-as-you-go source is refused until the owner confirms.
    const asked = await c.req("PATCH", `/api/agents/${c.worker.id}`, { fundingSourceId: payg.id });
    expect(asked.statusCode).toBe(409);
    expect(asked.json()).toEqual({ error: "confirm_payg", from: "Claude Max", to: "Anthropic API", message: "This moves the agent from the plan Claude Max to Anthropic API, which is paid for per use. Save again to confirm." });
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]!.fundingSourceId).toBe(c.funding.id);
    // The second press with the confirmation moves it.
    expect((await c.req("PATCH", `/api/agents/${c.worker.id}`, { fundingSourceId: payg.id, confirmFunding: true })).statusCode).toBe(200);
    expect((await c.db.select().from(agents).where(eq(agents.id, c.worker.id)))[0]!.fundingSourceId).toBe(payg.id);
  });
});
