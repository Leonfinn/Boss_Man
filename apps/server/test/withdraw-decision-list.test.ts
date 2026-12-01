// BOS-3182: an agent can read its own open decision cards with withdraw_decision action list: id, ticket, first line,
// age and where each sits. Before this, only the CEO had a tool that showed cards, so "is a77f2c73 still open?" had no
// answer and the agent raised another card. These go through the real MCP tool, as an agent calls it.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { myOpenCardsText, type MyOpenCard } from "../src/services/second-open-card.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: Awaited<ReturnType<typeof setup>>;
const clients: Client[] = [];

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const companyId = co.company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Designer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  const [ticket] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Export the designs", systemState: "in_progress", assigneeAgentId: dev.id }).returning();
  const [ticket2] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Write the report", systemState: "in_progress", assigneeAgentId: dev.id }).returning();
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  await db.delete(wakes);
  return { ...built, db, close, companyId, dev, other, ticket: ticket!, ticket2: ticket2!, mcp };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await ctx.app.close();
  await ctx.close();
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const idOf = (t: string) => /Decision ([0-9a-f-]{36})/.exec(t)?.[1]!;
const TRIED = "Read the ticket and its branch; nothing here can be settled without a person";
async function ask(as: string, question: string, args: Record<string, unknown> = {}) {
  const c = await ctx.mcp(as);
  return c.callTool({ name: "raise_decision", arguments: { question, options: ["Publish it", "Hold it back"], recommended: "Publish it", triedFirst: TRIED, ...args } });
}
async function list(as: string) {
  const c = await ctx.mcp(as);
  return c.callTool({ name: "withdraw_decision", arguments: { action: "list" } });
}

describe("withdraw_decision action list (BOS-3182)", () => {
  it("says so when the agent has no open card", async () => {
    const r = await list(ctx.dev.id);
    expect(r.isError).not.toBe(true);
    expect(textOf(r)).toMatch(/no open decision cards/);
  });

  it("lists each open card with id, ticket, first line, age and place, and no one else's", async () => {
    const onQueue = idOf(textOf(await ask(ctx.dev.id, "Which host should the report run on?\nMore detail on a second line.", { blocksTicketId: ctx.ticket.id, ownerOnly: "host" })));
    const withCeo = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket2.id })));
    const noTicket = idOf(textOf(await ask(ctx.dev.id, "Do you want weekly summaries of the team's work?")));
    await ask(ctx.other.id, "Is the cover page ready for the printer to take?", { blocksTicketId: ctx.ticket.id });
    const said = textOf(await list(ctx.dev.id));
    expect(said).toContain("You have 3 open decision cards");
    expect(said).toMatch(new RegExp(`- ${onQueue}: question card about \\S+ "Export the designs": "Which host should the report run on\\?" \\(\\d+ minutes? old, on the owner's queue\\)`));
    expect(said).toMatch(new RegExp(`- ${withCeo}: question card about \\S+ "Write the report": "Should the Act report be published to the whole team today\\?" \\(\\d+ minutes? old, with the CEO until \\d\\d:\\d\\d UTC\\)`));
    expect(said).toMatch(new RegExp(`- ${noTicket}: question card about no ticket:`));
    expect(said).not.toContain("More detail on a second line");
    expect(said).not.toContain("cover page");
    // The other agent sees only its own.
    const theirs = textOf(await list(ctx.other.id));
    expect(theirs).toContain("You have 1 open decision card:");
    expect(theirs).toContain("cover page");
    expect(theirs).not.toContain(onQueue);
  });

  it("drops a card once it is withdrawn or answered", async () => {
    const a = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    const b = idOf(textOf(await ask(ctx.dev.id, "Which colour should the report's cover page use?", { blocksTicketId: ctx.ticket2.id })));
    await ctx.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, a));
    await ctx.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, b));
    expect(textOf(await list(ctx.dev.id))).toMatch(/no open decision cards/);
  });

  it("does not list a flow card that also records the agent (it cannot be withdrawn)", async () => {
    await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id });
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "approval", question: "Sign off the release?", options: ["Yes", "No"], recommendedOption: "Yes", raisedByAgentId: ctx.dev.id, tier: "owner", context: { type: "risk_review", ticketId: ctx.ticket.id } });
    const said = textOf(await list(ctx.dev.id));
    expect(said).toContain("You have 1 open decision card:");
    expect(said).not.toContain("Sign off the release");
  });

  it("lists a plan card as a plan card", async () => {
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "approval", question: "Approve Developer's plan for \"Export the designs\"?", options: ["Approve", "Keep planning"], recommendedOption: "Approve", raisedByAgentId: ctx.dev.id, tier: "owner", context: { type: "permission", plan: true, ticketId: ctx.ticket.id } });
    expect(textOf(await list(ctx.dev.id))).toMatch(/plan card about \S+ "Export the designs": "Approve Developer's plan/);
  });

  it("answers Zippy's question: the card a refusal named is still listed, and withdraw without an id still asks for one", async () => {
    const first = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    expect(textOf(await list(ctx.dev.id))).toContain(first);
    const c = await ctx.mcp(ctx.dev.id);
    const r = await c.callTool({ name: "withdraw_decision", arguments: { reason: "no longer needed here" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/action list/);
  });

  it("still withdraws and confirms by id", async () => {
    const first = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    const c = await ctx.mcp(ctx.dev.id);
    const r = await c.callTool({ name: "withdraw_decision", arguments: { decisionId: first, action: "withdraw", reason: "the owner already told me in chat", replacedBy: "none" } });
    expect(textOf(r)).not.toMatch(/Give decisionId/);
  });
});

describe("myOpenCardsText", () => {
  const at = new Date("2026-12-01T09:00:00Z");
  const card = (id: string, over: Partial<MyOpenCard> = {}): MyOpenCard => ({ id, question: "Publish the report?", tier: "owner", createdAt: new Date("2026-12-01T08:30:00Z"), context: {}, ref: "BOS-7", ticketTitle: "Export", plan: false, forAgentId: null, recheck: null, ...over });

  it("one line per card, with the re-check and plan-approver cases", () => {
    const said = myOpenCardsText([card("a"), card("b", { plan: true, tier: "ceo", forAgentId: "x" }), card("c", { recheck: "author" })], at);
    expect(said).toContain('- a: question card about BOS-7 "Export": "Publish the report?" (30 minutes old, on the owner\'s queue)');
    expect(said).toContain("plan card about BOS-7 \"Export\": \"Publish the report?\" (30 minutes old, with the plan approver)");
    expect(said).toContain("being re-checked: confirm or withdraw it");
  });
});
