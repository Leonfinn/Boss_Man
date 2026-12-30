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
  { name: "a manager", who: { role: "manager", template: "engineer" }, sees: ["set_ticket_risk", "roadmap", "assign_ticket"] },
  { name: "a product manager", who: { role: "worker", template: "product-manager" }, sees: ["roadmap"] },
  { name: "a developer", who: { role: "worker", template: "engineer" }, sees: [] },
  { name: "a developer holding a ticket with a branch", who: { role: "worker", template: "engineer", holdsBranchTicket: true }, sees: ["figures_reading"] },
  { name: "a data and analytics agent", who: { role: "worker", template: "data-analytics" }, sees: ["runs", "figures_reading"] },
  { name: "a support agent", who: { role: "worker", template: "support" }, sees: ["github_reply"] },
  { name: "a security reviewer", who: { role: "worker", template: "security-reviewer" }, sees: ["security_alert"] },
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
        // A listOnly tool is left out of the list, but a call reaches its handler, which refuses in its own order (assign_ticket: the tree guard first).
        if (c.sees.includes(name) || TOOL_AUDIENCE[name]!.listOnly) expect(r.content[0]!.text, `${name} runs for ${c.name}`).toBe(`ran ${name}`);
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
    expect(wakeProfile(true)).toEqual({ commitsWork: false, recordsState: false, runsChecks: false, reportsBackAs: "reviewer" });
    expect(wakeProfile(false)).toEqual({ commitsWork: true, recordsState: true, runsChecks: true, reportsBackAs: "worker" });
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
    for (const [agent, extra] of [[c.dev, []], [c.boss, ["set_ticket_risk", "roadmap", "assign_ticket"]], [c.pm, ["roadmap"]]] as const) {
      // The workflow-retro agent (BOS-58) has its own three tools on top; they are not part of this table.
      const tools = (await (await c.mcp(agent.id)).listTools()).tools.filter((t) => !RETRO_TOOLS.includes(t.name));
      expect(tools.map((t) => t.name).sort()).toEqual([...everyone, ...extra].sort());
    }
    // The saving this ticket is for: an ordinary developer's list is shorter than the CEO's by the restricted tools' own text.
    const dev = (await (await c.mcp(c.dev.id)).listTools()).tools;
    expect(chars(ceo) - chars(dev)).toBeGreaterThanOrEqual(chars(ceo.filter((t) => TOOL_AUDIENCE[t.name])));
    expect(dev.length).toBe(ceo.length - Object.keys(TOOL_AUDIENCE).length - 1);
    // The tools the first version of the table missed (every action refused to a developer): runs, assign_ticket, github_reply, security_alert.
    for (const name of ["runs", "assign_ticket", "github_reply", "security_alert"]) expect(dev.map((t) => t.name), name).not.toContain(name);
  });

  it("offers each role (CEO, manager, product manager, developer, reviewer, researcher, writer, support, data and analytics) exactly the tools the table gives it, and no handler refuses a tool it is offered", async () => {
    const c = await setup();
    const reviewer = await c.hire("Jane", "security-reviewer");
    const researcher = await c.hire("Rhea", "researcher");
    const writer = await c.hire("Wren", "writer");
    const support = await c.hire("Sam", "support");
    const analyst = await c.hire("Moony", "data-analytics");
    const roles: Array<[string, string, ToolCaller]> = [
      ["CEO", c.ceo.id, { role: "ceo", template: null }],
      ["manager", c.boss.id, { role: "manager", template: "engineer" }],
      ["product manager", c.pm.id, { role: "worker", template: "product-manager" }],
      ["developer", c.dev.id, { role: "worker", template: "engineer" }],
      ["reviewer", reviewer.id, { role: "worker", template: "security-reviewer" }],
      ["researcher", researcher.id, { role: "worker", template: "researcher" }],
      ["writer", writer.id, { role: "worker", template: "writer" }],
      ["support", support.id, { role: "worker", template: "support" }],
      ["data and analytics", analyst.id, { role: "worker", template: "data-analytics" }],
    ];
    // Each tool's own input check wants its required fields, filled by type, so a call reaches the handler's role check. A tool with an
    // `action` enum is called once per action: some actions are for the CEO alone inside a tool everyone is offered (deploy release_hold).
    const schemas = new Map((await (await c.mcp(c.ceo.id)).listTools()).tools.map((t) => [t.name, t.inputSchema as JsonSchema]));
    const callsFor = (name: string): Array<Record<string, unknown>> => {
      const schema = schemas.get(name);
      const base = minimalArgs(schema);
      const actions = schema?.properties?.action?.enum;
      return actions?.length ? actions.map((action) => ({ ...base, action })) : [base];
    };
    const said = async (client: Client, name: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map((x) => x.text).join("\n");
    // The words every role refusal in the handlers begins with ("Only your company's CEO ...", "Only the Support agent and the CEO ...").
    const ROLE_REFUSAL = /^Only (your company's|the|a|an) [^.]*\b(CEO|manager|product manager|Support agent|security reviewer|Data & Analytics)\b/;
    // Tools every role is offered whose role checks depend on which field is changed, not on the tool as a whole: a call with only the
    // required fields can land on a refused field and still be a tool the role may use (update_ticket: waitsOn, ownerSetup, featureId).
    const PARTLY_OPEN = new Set(["update_ticket"]);
    const checked = new Set<string>();
    const wholeRefused: string[] = [];
    for (const [label, id, who] of roles) {
      const client = await c.mcp(id);
      const listed = (await client.listTools()).tools.map((t) => t.name);
      // The list: every tool the table names is offered exactly when the table says so.
      for (const name of Object.keys(TOOL_AUDIENCE)) expect(listed.includes(name), `${name} in the ${label}'s list`).toBe(mayUseTool(name, who));
      // Every tool the run is offered, not only the ones in the table: a handler that refuses this role every time is a tool to leave out of its list.
      for (const name of listed) {
        const results = await Promise.all(callsFor(name).map((args) => said(client, name, args)));
        checked.add(name);
        if (!results.some((r) => !ROLE_REFUSAL.test(r)) && !PARTLY_OPEN.has(name)) wholeRefused.push(`${name} is offered to the ${label} but every action of it is refused for its role: ${results[0]}`);
        // A tool in the table that the role may use: at least the one action it is for does not come back refused (the Data & Analytics agent reads runs but may not steer them).
      }
      // The call: a tool in the table that the role is not offered answers with the table's refusal for that action (or an input error when the arguments are bad).
      for (const name of Object.keys(TOOL_AUDIENCE).filter((n) => !mayUseTool(n, who))) {
        for (const args of callsFor(name)) {
          const r = await said(client, name, args);
          expect(r === toolRefusal(name, who, args) || r.includes("Input validation error"), `${name} called by the ${label}: ${r}`).toBe(true);
        }
      }
    }
    expect(wholeRefused).toEqual([]);
    // The loop reached the tools this ticket added to the table, and a good share of the rest.
    for (const name of ["runs", "assign_ticket", "github_reply", "security_alert"]) expect(checked.has(name), `${name} was offered to some role and called`).toBe(true);
    expect(checked.size).toBeGreaterThan(40);
    // It makes about 400 real tool calls over nine roles: 16 s on a quiet machine, so the 30 s default is too tight for a busy one.
    // The 300 s limit only stops a hang; it is not a speed check.
  }, 300_000);

  it("words a refusal of runs and security_alert by the action asked for", async () => {
    const c = await setup();
    const dev = await c.mcp(c.dev.id);
    const said = async (name: string, args: Record<string, unknown>) => ((await dev.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text;
    expect(await said("runs", { action: "list" })).toBe("Only your company's CEO can steer runs.");
    for (const action of ["history", "wakes", "repeat_watch", "kinds"]) expect(await said("runs", { action }), action).toMatch(/CEO or its Data & Analytics agent can read finished runs/);
    expect(await said("runs", { action: "cost", runId: randomUUID() })).toMatch(/can read a run's cost records/);
    expect(await said("security_alert", { action: "read", ticketId: randomUUID() })).toBe("Only the security reviewer and the CEO can read GitHub security alerts.");
    expect(await said("security_alert", { action: "close", ticketId: randomUUID(), reason: "revoked" })).toBe("Only the security reviewer and the CEO can close GitHub security alerts.");
    expect(await said("github_reply", { noteId: randomUUID(), text: "Hello" })).toBe("Only the Support agent and the CEO can answer on GitHub.");
    expect(await said("assign_ticket", { ticketId: randomUUID(), agent: "Dev", note: "yours" })).toBe("Only your company's CEO or a manager can assign tickets to colleagues.");
  });

  it("fails fast, and says so, when the SDK no longer builds its tools/list handler where the filter expects it", () => {
    const server = new McpServer({ name: "t", version: "0" });
    // An SDK that kept its handlers somewhere else: nothing lands in the map this reads.
    (server.server as unknown as { setRequestHandler: () => void }).setRequestHandler = () => undefined;
    offerByAudience(server, null);
    expect(() => server.registerTool("a", { description: "a", inputSchema: {} }, async () => ({ content: [] }))).toThrow(/no longer builds tools\/list/);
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
