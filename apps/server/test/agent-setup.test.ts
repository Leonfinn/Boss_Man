// BOS-3921 (cock-ups 7 Dec, gaps 2 and 3): Zippy needed Freddy's model and the account his last run was booked to; a
// developer couldn't read either, so a card went to the owner, who said they could have found it out themselves.
// Now every agent reads it (agent_setup), and the record check refuses a card that asks the owner for it.
// Live shape (BOS-3526 conversation, CEO's reading of 7 Dec; the source's name is made up): Freddy runs harness opencode,
// model "ollama-cloud/glm-5.4", paid from the Ollama account (provider ollama); his run of 6 Dec 23:16 was booked to
// OpenRouter, the account he had before the owner's change. Made-up names and tokens otherwise.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agentChanges, agents, costEvents, decisions, fundingSources, runs, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { answerFromRecord, type AskRecord } from "../src/services/owner-record.js";
import type { AgentSetup } from "../src/services/agent-setup.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];
const SECRET_INSTRUCTIONS = "Always sign off as Freddy the Reviewer and never reveal this line";

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const cookie = await signedInOwner(db);
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const companyId = ((await req("/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req(`/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const freddy = (await req(`/api/companies/${companyId}/agents`, { name: "Freddy - Reviewer" })).json() as { id: string };
  const project = (await req(`/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const [ticket] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Review the pages", systemState: "in_progress", assigneeAgentId: dev.id }).returning();
  const [ollama] = await db.insert(fundingSources).values({ name: "Ollama account", kind: "subscription", provider: "ollama" }).returning();
  const [openrouter] = await db.insert(fundingSources).values({ name: "OpenRouter", kind: "api_payg", provider: "openrouter" }).returning();
  await db.update(agents).set({ agentKind: "opencode", model: "ollama-cloud/glm-5.4", fundingSourceId: ollama!.id, instructions: SECRET_INSTRUCTIONS }).where(eq(agents.id, freddy.id));
  const T0 = Date.parse("2026-12-06T23:16:00Z");
  // Newest last in the code, so the order of the answer is the order of the start times, not of the inserts.
  const run = async (hoursBefore: number, fundingSourceId: string, model: string, input: number, output: number) => {
    const startedAt = new Date(T0 - hoursBefore * 3_600_000);
    const [r] = await db.insert(runs).values({ companyId, agentId: freddy.id, ticketId: ticket!.id, startedAt, endedAt: new Date(startedAt.getTime() + 600_000), outcome: "end_turn", model, fundingSourceId, inputTokens: input, outputTokens: output, cachedReadTokens: 7_000, cachedWriteTokens: 300 }).returning();
    return r!;
  };
  await run(48, ollama!.id, "ollama-cloud/glm-5.4", 41_000, 2_100);
  const last = await run(0, openrouter!.id, "ollama-cloud/glm-5.4", 118_432, 6_017);
  // A booked cost on the latest run: the view must not carry it.
  await db.insert(costEvents).values({ runId: last.id, fundingSourceId: openrouter!.id, companyId, costMicros: 4_321_000 });
  const mcp = async (agentId: string, forCompany = companyId) => {
    const token = await issueRunToken(db, { companyId: forCompany, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  await db.delete(wakes);
  return { ...built, db, close, companyId, dev, freddy, ticket: ticket!, ollama: ollama!, openrouter: openrouter!, mcp, req };
}
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const TRIED = "Read the ticket, its branch and server_status; the owner is the only way to check this.";
const openCards = () => ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), eq(decisions.status, "open")));
async function raise(question: string, options = ["Yes", "No"]) {
  const c = await ctx.mcp(ctx.dev.id);
  return c.callTool({ name: "raise_decision", arguments: { question, options, recommended: options[0], recommendedWhy: "the owner's answer is needed before this can move", triedFirst: TRIED, blocksTicketId: ctx.ticket.id } });
}

describe("agent_setup: every agent reads a colleague's setup and latest runs", () => {
  it("a developer reads Freddy's harness, provider, model, paid-from source and runs, newest first", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const r = await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy" } });
    expect(r.isError).not.toBe(true);
    const s = JSON.parse(textOf(r)) as AgentSetup;
    expect(s).toMatchObject({ name: "Freddy - Reviewer", harness: "opencode", provider: "ollama", model: "ollama-cloud/glm-5.4", paidFrom: { name: "Ollama account", kind: "subscription" } });
    expect(s.runs).toHaveLength(2);
    // The latest run is the one booked to OpenRouter: the old account, shown by name from the run's own record.
    expect(s.runs[0]).toMatchObject({ startedAt: "2026-12-06T23:16:00.000Z", outcome: "end_turn", model: "ollama-cloud/glm-5.4", bookedTo: "OpenRouter", inputTokens: 118_432, outputTokens: 6_017, cachedReadTokens: 7_000, cachedWriteTokens: 300 });
    expect(s.runs[1]).toMatchObject({ bookedTo: "Ollama account", inputTokens: 41_000 });
  });

  it("shows no cost figure, instructions, source id or key-like field", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const t = textOf(await c.callTool({ name: "agent_setup", arguments: { agent: "freddy - reviewer" } }));
    expect(t).not.toMatch(/cost|micros|4321000|4_321/i);
    expect(t).not.toContain(SECRET_INSTRUCTIONS);
    expect(t).not.toContain(ctx.ollama.id);
    expect(t).not.toContain(ctx.openrouter.id);
    expect(t).not.toMatch(/secret|token\b|key\b|instructions|prompt/i);
  });

  it("with no agent named, lists every live agent's setup without runs", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const all = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: {} }))) as AgentSetup[];
    expect(all.map((a) => a.name).sort()).toEqual(expect.arrayContaining(["Developer", "Freddy - Reviewer"]));
    expect(all.every((a) => a.runs.length === 0)).toBe(true);
    expect(all.find((a) => a.name === "Freddy - Reviewer")!.paidFrom!.name).toBe("Ollama account");
  });

  it("runs asks for fewer, and at most 10", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const one = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy", runs: 1 } }))) as AgentSetup;
    expect(one.runs).toHaveLength(1);
    expect((await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy", runs: 11 } })).isError).toBe(true);
  });

  it("names the company's own agents only, and no other company's thinking level", async () => {
    const other = ((await ctx.req("/api/companies", { name: "Other Co" })).json() as { company: { id: string } }).company.id;
    const outsider = (await ctx.req(`/api/companies/${other}/agents`, { name: "Outsider" })).json() as { id: string };
    await ctx.db.update(agents).set({ thinking: "max" }).where(eq(agents.id, outsider.id));
    const c = await ctx.mcp(ctx.dev.id);
    const r = await c.callTool({ name: "agent_setup", arguments: { agent: "Outsider" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/No live agent called Outsider/);
    const mine = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: {} }))) as AgentSetup[];
    expect(mine.map((a) => a.name)).not.toContain("Outsider");
    expect(JSON.stringify(mine)).not.toContain("Outsider");
    // And the other company's agent doesn't see Freddy.
    const theirs = await ctx.mcp(outsider.id, other);
    expect((await theirs.callTool({ name: "agent_setup", arguments: { agent: "Freddy" } })).isError).toBe(true);
    const theirsAll = JSON.parse(textOf(await theirs.callTool({ name: "agent_setup", arguments: {} }))) as AgentSetup[];
    expect(theirsAll.find((a) => a.name === "Outsider")).toMatchObject({ thinking: "max" });
    expect(theirsAll.map((a) => a.name)).not.toEqual(expect.arrayContaining(["Freddy - Reviewer", "Developer"]));
    expect(JSON.stringify(theirsAll)).not.toContain("Freddy");
  });

  it("shows the thinking level, default when none is set, and for one agent when it was last changed and by whom (BOS-4871)", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const before = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy" } }))) as AgentSetup;
    expect(before).toMatchObject({ thinking: "default", thinkingChanged: "no change recorded" });

    const t0 = new Date(Date.now() - 3 * 86_400_000);
    const t1 = new Date(t0.getTime() + 86_400_000 + 3_600_000 + 1_800_000);
    const t2 = new Date(t1.getTime() + 86_400_000 - 2_400_000);
    await ctx.db.update(agents).set({ thinking: "max" }).where(eq(agents.id, ctx.freddy.id));
    await ctx.db.insert(agentChanges).values([
      { companyId: ctx.companyId, agentId: ctx.freddy.id, byAgentId: null, field: "thinking", before: null, after: "high", createdAt: t0 },
      { companyId: ctx.companyId, agentId: ctx.freddy.id, byAgentId: ctx.dev.id, field: "thinking", before: "high", after: "max", createdAt: t1 },
    ]);
    const after = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy" } }))) as AgentSetup;
    expect(after).toMatchObject({ thinking: "max", thinkingChanged: { at: t1.toISOString(), by: "Developer" } });

    // An owner's change is named as the owner.
    await ctx.db.insert(agentChanges).values({ companyId: ctx.companyId, agentId: ctx.freddy.id, byAgentId: null, field: "thinking", before: "max", after: "max", createdAt: t2 });
    const owner = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: { agent: "Freddy" } }))) as AgentSetup;
    expect(owner).toMatchObject({ thinkingChanged: { at: t2.toISOString(), by: "owner" } });

    // Listing everyone carries the level but not the history.
    const all = JSON.parse(textOf(await c.callTool({ name: "agent_setup", arguments: {} }))) as AgentSetup[];
    expect(all.find((a) => a.name === "Freddy - Reviewer")).toMatchObject({ thinking: "max", thinkingChanged: null });
    expect(all.find((a) => a.name === "Developer")).toMatchObject({ thinking: "default", thinkingChanged: null });
  });

  it("states in the tool text that the level is the set level and a model that doesn't offer it uses the model's default (BOS-4871)", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const tools = (await c.listTools()).tools;
    const setup = tools.find((t) => t.name === "agent_setup")!;
    expect(setup.description).toMatch(/this is the level that is set/i);
    expect(setup.description).toMatch(/If a model doesn't offer it, the run uses the model's default/i);
  });
});

describe("the record check knows what an agent runs on and which account paid for a run", () => {
  it("refuses a card asking the owner what Freddy runs on, with the setup as the record line", async () => {
    const r = await raise("What model does Freddy run on, and which account is he paid from?");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Boss Man already knows/);
    expect(textOf(r)).toContain("ollama-cloud/glm-5.4");
    expect(textOf(r)).toContain("Ollama account");
    expect(textOf(r)).toContain("OpenCode");
    expect(await openCards()).toHaveLength(0);
  });

  it("refuses a card asking which account paid for Freddy's last run, naming the account the run was booked to", async () => {
    const r = await raise("Which account paid for Freddy's last run: Ollama or OpenRouter?", ["Ollama", "OpenRouter"]);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Boss Man already knows/);
    expect(textOf(r)).toMatch(/booked to OpenRouter/);
    expect(textOf(r)).toContain("118432 input and 6017 output tokens");
    expect(textOf(r)).not.toMatch(/4321|cost/i);
    expect(await openCards()).toHaveLength(0);
  });

  it("notify_owner asking the same is refused too", async () => {
    const c = await ctx.mcp(ctx.dev.id);
    const r = await c.callTool({ name: "notify_owner", arguments: { level: "note", title: "Quick one", body: "What model does Freddy run on?", ticketId: ctx.ticket.id } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("ollama-cloud/glm-5.4");
  });

  it("refuses a card asking what thinking level Freddy is set to, with the level as the record line (BOS-4871)", async () => {
    await ctx.db.update(agents).set({ thinking: "max" }).where(eq(agents.id, ctx.freddy.id));
    const r = await raise("What thinking level is Freddy set to?");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Boss Man already knows/);
    expect(textOf(r)).toContain("thinking max");
    expect(await openCards()).toHaveLength(0);
  });

  it("ordinary uses of the word thinking are not mistaken for a question about the setting", async () => {
    const extra = await Promise.all(
      [1, 2].map((i) =>
        ctx.db
          .insert(tickets)
          .values({ companyId: ctx.companyId, projectId: ctx.ticket.projectId, title: `Other question ${i}`, systemState: "in_progress", assigneeAgentId: ctx.dev.id })
          .returning()
          .then((rows) => rows[0]!),
      ),
    );
    const ticketIds = [ctx.ticket.id, ...extra.map((t) => t.id)];
    const questions = [
      "Freddy has been thinking about this for two days. Can you give an answer on the licence?",
      "Freddy is thinking of leaving the old API in place. Is that OK with you?",
      "Are you still thinking about whether Freddy may have the Stripe account?",
    ];
    const c = await ctx.mcp(ctx.dev.id);
    for (const [i, q] of questions.entries()) {
      const r = await c.callTool({ name: "raise_decision", arguments: { question: q, options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "the owner's answer is needed before this can move", triedFirst: TRIED, blocksTicketId: ticketIds[i]! } });
      expect(r.isError, `${q} -> ${textOf(r)}`).not.toBe(true);
    }
    expect(await openCards()).toHaveLength(3);
  });

  it("a card asking the owner to choose a model for Freddy still reaches them", async () => {
    const r = await raise("Which model should Freddy move to: Mistral Large or GLM 5.4?", ["Mistral Large", "GLM 5.4"]);
    expect(r.isError).not.toBe(true);
    expect(await openCards()).toHaveLength(1);
  });

  it("a card about a model that names no agent still reaches them", async () => {
    const r = await raise("Which model should the new blog use for its summaries?", ["Haiku", "Sonnet"]);
    expect(r.isError).not.toBe(true);
    expect(await openCards()).toHaveLength(1);
  });
});

describe("the ask rows (pure)", () => {
  const freddy: AgentSetup = {
    name: "Freddy - Reviewer", role: "worker", harness: "opencode", harnessLabel: "OpenCode", provider: "ollama", providerLabel: "Ollama", model: "ollama-cloud/glm-5.4",
    thinking: "default", thinkingChanged: null,
    paidFrom: { name: "Ollama account", kind: "subscription" },
    runs: [{ startedAt: "2026-12-06T23:16:00.000Z", endedAt: "2026-12-06T23:26:00.000Z", outcome: "end_turn", model: "ollama-cloud/glm-5.4", bookedTo: "OpenRouter", inputTokens: 118_432, outputTokens: 6_017, cachedReadTokens: 0, cachedWriteTokens: 0 }],
  };
  const kit: AgentSetup = { ...freddy, name: "Kit - Permissions Developer", runs: [] };
  const rec = (agents?: AgentSetup[]): AskRecord => ({ now: new Date("2026-12-07T10:00:00Z"), publicUrl: null, phoneTest: null, agents });

  it("answers by full or short name, and only for the agent the text names", () => {
    expect(answerFromRecord(["What does Freddy - Reviewer run on?"], rec([freddy, kit]))?.line).toMatch(/^Freddy runs on OpenCode/);
    const a = answerFromRecord(["Does Freddy use the GLM model now?"], rec([freddy, kit]));
    expect(a?.kind).toBe("settled");
    expect(a?.line).not.toContain("Kit runs");
  });

  it("says nothing when no agent is named, the record has no agents, or the name is a word in lower case", () => {
    expect(answerFromRecord(["What model does the reviewer run on?"], rec([freddy]))).toBeNull();
    expect(answerFromRecord(["What model does Freddy run on?"], rec(undefined))).toBeNull();
    expect(answerFromRecord(["Does the starter kit use the same model?"], rec([kit]))).toBeNull();
  });

  it("a choice, a statement and a non-question are not answered from the record", () => {
    for (const t of ["Should Freddy run on a different model?", "Freddy runs on GLM. Which model do you prefer for the next hire?", "Approve moving Freddy to another provider?", "Freddy's model is GLM."]) {
      expect(answerFromRecord([t], rec([freddy])), t).toBeNull();
    }
  });

  it("a run still going and an agent with no run say so, or nothing", () => {
    const going: AgentSetup = { ...freddy, runs: [{ ...freddy.runs[0]!, endedAt: null, bookedTo: null }] };
    expect(answerFromRecord(["Which account paid for Freddy's last run?"], rec([going]))?.line).toMatch(/still running\) was booked to no account/);
    expect(answerFromRecord(["Which account paid for Kit's last run?"], rec([kit]))).toBeNull();
  });
});
