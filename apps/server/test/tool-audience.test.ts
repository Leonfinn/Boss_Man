import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { mayUseTool, offerByAudience, offeredTools, PROFILE_TOOLS, TOOL_AUDIENCE, toolRefusal, wakeProfile, type ToolCaller } from "../src/mcp-audience.js";

// BOS-3722 (finding C7 of the BOS-3696 review): a run is offered only the tools its caller may use, and a call to one it may
// not use gets the table's refusal. One table (src/mcp-audience.ts) drives the list, the refusal and the wake text's role lines.

const CALLERS: Array<{ name: string; who: ToolCaller; sees: string[] }> = [
  { name: "the CEO", who: { role: "ceo", template: null }, sees: Object.keys(TOOL_AUDIENCE) },
  { name: "a manager", who: { role: "manager", template: "engineer" }, sees: ["set_ticket_risk", "roadmap"] },
  { name: "a product manager", who: { role: "worker", template: "product-manager" }, sees: ["roadmap"] },
  { name: "a developer", who: { role: "worker", template: "engineer" }, sees: [] },
  { name: "a data and analytics agent", who: { role: "worker", template: "data-analytics" }, sees: [] },
  { name: "a caller that is not an agent", who: null, sees: [] },
];

describe("the tool table, in a bare server (every tool in the table, one handler each)", () => {
  async function connect(who: ToolCaller) {
    const server = offerByAudience(new McpServer({ name: "t", version: "0" }), who);
    // Registered in the table's own order, then two tools it doesn't name: one for everyone, registered last.
    for (const name of [...Object.keys(TOOL_AUDIENCE), "everyone_tool"]) server.registerTool(name, { description: `the ${name} tool`, inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: `ran ${name}` }] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, close: () => client.close() };
  }

  for (const c of CALLERS) {
    it(`lists to ${c.name} exactly the tools it may use, and refuses a call to any other with the table's words`, async () => {
      const { client, close } = await connect(c.who);
      const listed = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(listed).toEqual([...c.sees, "everyone_tool"].sort());
      for (const name of Object.keys(TOOL_AUDIENCE)) {
        const r = (await client.callTool({ name, arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
        if (c.sees.includes(name)) expect(r.content[0]!.text, `${name} runs for ${c.name}`).toBe(`ran ${name}`);
        else {
          expect(r.isError, `${name} is refused for ${c.name}`).toBe(true);
          expect(r.content[0]!.text).toBe(TOOL_AUDIENCE[name]!.refusal);
        }
      }
      expect((await client.callTool({ name: "everyone_tool", arguments: {} }) as { content: Array<{ text: string }> }).content[0]!.text).toBe("ran everyone_tool");
      await close();
    });
  }

  it("agrees with mayUseTool and toolRefusal for every caller and tool", () => {
    for (const c of CALLERS) {
      for (const name of Object.keys(TOOL_AUDIENCE)) {
        expect(mayUseTool(name, c.who)).toBe(c.sees.includes(name));
        expect(toolRefusal(name, c.who) === null).toBe(c.sees.includes(name));
      }
      expect(mayUseTool("a_tool_not_in_the_table", c.who)).toBe(true);
      expect(offeredTools([...Object.keys(TOOL_AUDIENCE), "board"], c.who).sort()).toEqual([...c.sees, "board"].sort());
    }
  });

  it("fails closed: a tool the table names is refused when who is unknown", () => {
    expect(mayUseTool("propose_hire", null)).toBe(false);
    expect(mayUseTool("propose_hire", { role: "CEO", template: null })).toBe(false);
    expect(mayUseTool("roadmap", { role: "worker", template: "product-manager-extra" })).toBe(false);
  });
});

describe("the fixed lists and the wake profile come from the same file", () => {
  it("keeps the Scrum Master, assistant and chat-worker lists free of the tools the table restricts", () => {
    for (const list of Object.values(PROFILE_TOOLS)) for (const name of Object.keys(TOOL_AUDIENCE)) expect(list.has(name), `${name} is not in a fixed list`).toBe(false);
  });

  it("gives a review wake no commit, no state record and the reviewer's report-back", () => {
    expect(wakeProfile(true)).toEqual({ commitsWork: false, recordsState: false, reportsBackAs: "reviewer" });
    expect(wakeProfile(false)).toEqual({ commitsWork: true, recordsState: true, reportsBackAs: "worker" });
  });
});

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close())), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Tools Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const hire = async (name: string, template: string) => (await req("POST", `/api/companies/${company.id}/agents`, { name, template })).json() as { id: string };
  const dev = await hire("Dev", "engineer");
  const pm = await hire("Faramir", "product-manager");
  const boss = await hire("Boss", "engineer");
  await db.update(agents).set({ role: "manager" }).where(eq(agents.id, boss.id));
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { db, ceo, dev, pm, boss, mcp, hire };
}

type JsonSchema = { type?: string; enum?: unknown[]; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema; anyOf?: JsonSchema[]; format?: string };
function sampleValue(s: JsonSchema | undefined): unknown {
  if (!s) return "x";
  if (s.enum?.length) return s.enum[0];
  if (s.anyOf?.length) return sampleValue(s.anyOf[0]);
  if (s.type === "number" || s.type === "integer") return 1;
  if (s.type === "boolean") return false;
  if (s.type === "array") return [];
  if (s.type === "object") return minimalArgs(s);
  return s.format === "uuid" ? randomUUID() : "x";
}
const minimalArgs = (s: JsonSchema | undefined): Record<string, unknown> => Object.fromEntries((s?.required ?? []).map((k) => [k, sampleValue(s?.properties?.[k])]));

const RETRO_TOOLS =["save_retro", "propose_workflow_change", "workflow_scorecard"];
const chars = (tools: Array<{ name: string; description?: string; inputSchema: unknown }>) => JSON.stringify(tools).length;

describe("the real server offers each caller its own list (a ticket run)", () => {
  it("names only real tools in the table: the CEO's run lists every one", async () => {
    const c = await setup();
    const names = (await (await c.mcp(c.ceo.id)).listTools()).tools.map((t) => t.name);
    for (const name of Object.keys(TOOL_AUDIENCE)) expect(names, `${name} is a tool the CEO is offered`).toContain(name);
  });

  it("leaves the restricted tools out for a developer, a manager and a product manager, and offers the rest unchanged", async () => {
    const c = await setup();
    const ceo = (await (await c.mcp(c.ceo.id)).listTools()).tools;
    // server_status was already registered for the CEO's runs alone (withServerStatus in mcp.ts), so it is not "everyone".
    const everyone = ceo.map((t) => t.name).filter((n) => !TOOL_AUDIENCE[n] && n !== "server_status");
    for (const [agent, extra] of [[c.dev, []], [c.boss, ["set_ticket_risk", "roadmap"]], [c.pm, ["roadmap"]]] as const) {
      // The workflow-retro agent (BOS-58) has its own three tools on top; they are not part of this table.
      const tools = (await (await c.mcp(agent.id)).listTools()).tools.filter((t) => !RETRO_TOOLS.includes(t.name));
      expect(tools.map((t) => t.name).sort()).toEqual([...everyone, ...extra].sort());
    }
    // The saving this ticket is for: an ordinary developer's list is shorter than the CEO's by the restricted tools' own text.
    const dev = (await (await c.mcp(c.dev.id)).listTools()).tools;
    expect(chars(ceo) - chars(dev)).toBeGreaterThanOrEqual(chars(ceo.filter((t) => TOOL_AUDIENCE[t.name])));
    expect(dev.length).toBe(ceo.length - Object.keys(TOOL_AUDIENCE).length - 1);
  });

  it("offers each role (CEO, manager, product manager, developer, reviewer, researcher, writer) exactly the tools the table gives it, and no handler refuses one it is offered", async () => {
    const c = await setup();
    const reviewer = await c.hire("Jane", "security-reviewer");
    const researcher = await c.hire("Rhea", "researcher");
    const writer = await c.hire("Wren", "writer");
    const roles: Array<[string, string, ToolCaller]> = [
      ["CEO", c.ceo.id, { role: "ceo", template: null }],
      ["manager", c.boss.id, { role: "manager", template: "engineer" }],
      ["product manager", c.pm.id, { role: "worker", template: "product-manager" }],
      ["developer", c.dev.id, { role: "worker", template: "engineer" }],
      ["reviewer", reviewer.id, { role: "worker", template: "security-reviewer" }],
      ["researcher", researcher.id, { role: "worker", template: "researcher" }],
      ["writer", writer.id, { role: "worker", template: "writer" }],
    ];
    // Arguments that pass each tool's own input check (its required fields, filled by type), so the call reaches the handler's role check.
    const schemas = new Map((await (await c.mcp(c.ceo.id)).listTools()).tools.map((t) => [t.name, t.inputSchema as JsonSchema]));
    for (const [label, id, who] of roles) {
      const client = await c.mcp(id);
      const listed = (await client.listTools()).tools.map((t) => t.name);
      for (const name of Object.keys(TOOL_AUDIENCE)) {
        // The list: offered exactly when the table says so.
        expect(listed.includes(name), `${name} in the ${label}'s list`).toBe(mayUseTool(name, who));
        // The call: a tool it is offered is never answered with a role refusal (no handler refuses what the table offers); one it is not offered
        // gets the table's refusal. The empty arguments may fail the tool's own input check, which is neither.
        const r = (await client.callTool({ name, arguments: minimalArgs(schemas.get(name)) })) as { content: Array<{ text: string }> };
        const said = r.content.map((x) => x.text).join("\n");
        if (mayUseTool(name, who)) expect(said, `${name} called by the ${label}`).not.toContain(TOOL_AUDIENCE[name]!.refusal);
        // The SDK checks a call's arguments before the handler, so a tool not offered answers the table's refusal, or an input error when the arguments are bad.
        else expect(said === TOOL_AUDIENCE[name]!.refusal || said.includes("Input validation error"), `${name} called by the ${label}: ${said}`).toBe(true);
      }
    }
  });

  it("answers a developer's call to a tool it isn't offered with the table's words", async () => {
    const c = await setup();
    const dev = await c.mcp(c.dev.id);
    const r = (await dev.callTool({ name: "agent_instructions", arguments: { agent: "Dev" } })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(r.content[0]!.text).toBe(TOOL_AUDIENCE.agent_instructions!.refusal);
    expect((await dev.callTool({ name: "standing_rules", arguments: { action: "read" } }) as { content: Array<{ text: string }> }).content[0]!.text).toBe(TOOL_AUDIENCE.standing_rules!.refusal);
    // A tool it is offered still runs.
    expect(((await dev.callTool({ name: "sizing_guide", arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text).not.toBe(TOOL_AUDIENCE.standing_rules!.refusal);
  });
});
