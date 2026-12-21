import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { currentAgents } from "../src/services/agents.js";
import { skillsService } from "../src/services/skills.js";
import { issueRunToken } from "../src/mcp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runs } from "../src/db/schema.js";
import { expectCurrentTeamOnly, seedTeam } from "./helpers.js";

let ctx: { close: () => Promise<void> } | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  await ctx?.close();
  ctx = undefined;
});

/**
 * BOS-4237: every server agent list reads through the one currentAgents(companyId) helper, so a retired agent
 * cannot reappear on one screen. Each test here seeds the shared team (one active, one paused, one retired) and
 * checks its list with the shared assertion, so every list's test catches the slip the same way.
 */
async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  ctx = { close: async () => (await built.app.close(), await close()) };
  const agent = async (agentId: string) => {
    const runId = randomUUID();
    // A chat run is the one agent run whose server registers the board (BOS-4237 reads board's agent list).
    await db.insert(runs).values({ id: runId, companyId: company.id, agentId, purpose: "chat", startedAt: new Date() });
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { db, req, company, ceo, agent };
}
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("currentAgents: every agent list leaves the retired agent out (BOS-4237)", () => {
  it("the helper itself returns the company's non-retired agents, CEO first", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const rows = await currentAgents(c.db, c.company.id);
    expectCurrentTeamOnly(rows, team, (r) => r.id, "The currentAgents helper");
    // The CEO of a new company is first, ahead of the seeded workers.
    expect(rows[0]!.role).toBe("ceo");
  });

  it("the companies list (/api/companies) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const companies = (await c.req("GET", "/api/companies")).json() as Array<{ id: string; agents: Array<{ id: string }> }>;
    const mine = companies.find((x) => x.id === c.company.id)!;
    expectCurrentTeamOnly(mine.agents, team, (r) => r.id, "The companies list");
  });

  it("the dashboard's agent cards leave the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const data = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { agents: Array<{ id: string }> };
    expectCurrentTeamOnly(data.agents, team, (r) => r.id, "The dashboard's agent cards");
  });

  it("the agent-records list (/api/companies/:id/agent-records) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const body = (await c.req("GET", `/api/companies/${c.company.id}/agent-records`)).json() as { agents: Array<{ agentId: string }> };
    expectCurrentTeamOnly(body.agents, team, (r) => r.agentId, "The agent-records list");
  });

  it("the board's agent list (MCP board) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "board", arguments: {} });
    const board = JSON.parse(textOf(raw)) as { agents: Array<{ id: string }> };
    expectCurrentTeamOnly(board.agents, team, (r) => r.id, "The board's agent list");
  });

  it("the model options list (MCP model_options) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "model_options", arguments: {} });
    const options = JSON.parse(textOf(raw)) as { current: Array<{ id: string }> };
    expectCurrentTeamOnly(options.current, team, (r) => r.id, "The model options list");
  });

  it("the agent setup list (MCP agent_setup) leaves the retired agent out", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const raw = await (await c.agent(c.ceo.id)).callTool({ name: "agent_setup", arguments: {} });
    const rows = JSON.parse(textOf(raw)) as Array<{ name: string }>;
    const idOf = new Map([["Active Hand", team.active], ["On Break", team.paused], ["Gone Away", team.retired]]);
    expectCurrentTeamOnly(rows, team, (r) => idOf.get(r.name) ?? null, "The agent setup list");
  });

  it("the skills list and skill page leave the retired agent out of who has a skill", async () => {
    const c = await setup();
    const team = await seedTeam(c.db, c.company.id);
    const skills = skillsService(c.db);
    const skill = await skills.write(c.company.id, { name: "test-skill", description: "A test skill", body: "# Test\n\nDo it." });
    await skills.setHolders(c.company.id, skill.id, [team.active, team.paused, team.retired]);
    const list = await skills.list(c.company.id);
    expectCurrentTeamOnly(list.find((s) => s.id === skill.id)!.agents, team, (r) => r.id, "The skills list's holders");
    const page = await skills.get(c.company.id, skill.id);
    expectCurrentTeamOnly(page.agents, team, (r) => r.id, "The skill page's holders");
  });
});
