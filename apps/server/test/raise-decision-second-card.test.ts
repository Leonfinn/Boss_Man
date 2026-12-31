// BOS-3181: an agent that already has an open question card on a ticket may raise another only with replaces (the open
// card's id) or alsoOpen (why both are needed). BOS-3053's cards were each a reworded version of the last, so no wording
// match caught them; these go through the real MCP tool, as the agent called it, and reword the card each time.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { ALSO_OPEN_MIN, secondOpenCardRefusal, type OpenCard } from "../src/services/second-open-card.js";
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
const row = async (id: string) => (await ctx.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
const openOf = async (agentId: string) => ctx.db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.raisedByAgentId, agentId), eq(decisions.status, "open")));
const TRIED = "Read the ticket and its branch; nothing here can be settled without a person";
async function ask(as: string, question: string, args: Record<string, unknown> = {}) {
  const c = await ctx.mcp(as);
  return c.callTool({ name: "raise_decision", arguments: { question, options: ["Publish it", "Hold it back"], recommended: "Publish it", recommendedWhy: "publishing is what was asked for; holding back changes nothing", triedFirst: TRIED, ...args } });
}

describe("a second open question card on one ticket (BOS-3181)", () => {
  it("refuses a reworded card, and lists the open one with its id, first line, age and place", async () => {
    const first = await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id });
    expect(first.isError).not.toBe(true);
    const firstId = idOf(textOf(first));
    // Same ask, every word changed: similarQuestion cannot match it, and the options differ too.
    const reworded = await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, options: ["Send it", "Wait"], recommended: "Send it" });
    expect(reworded.isError).toBe(true);
    const said = textOf(reworded);
    expect(said).toContain(firstId);
    expect(said).toContain("Should the Act report be published to the whole team today?");
    expect(said).toMatch(/replaces/);
    expect(said).toMatch(/alsoOpen/);
    expect(said).toMatch(/\(\d+ minutes? old, with the CEO until \d\d:\d\d UTC\)/);
    // The refusal wrote nothing: still one open card.
    expect(await openOf(ctx.dev.id)).toHaveLength(1);
  });

  it("says when the open card sits on the owner's queue", async () => {
    const first = await ask(ctx.dev.id, "Which host should the report run on?", { blocksTicketId: ctx.ticket.id, ownerOnly: "host" });
    expect(textOf(first)).toMatch(/in the owner's queue/);
    const second = await ask(ctx.dev.id, "Where would you like the report to be hosted?", { blocksTicketId: ctx.ticket.id });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toMatch(/\d+ minutes? old, on the owner's queue\)/);
  });

  it("passes with replaces, and the old card closes as superseded", async () => {
    const firstId = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    const r = await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, replaces: firstId });
    expect(r.isError).not.toBe(true);
    expect((await row(firstId)).status).not.toBe("open");
    const open = await openOf(ctx.dev.id);
    expect(open.map((o) => o.id)).toEqual([idOf(textOf(r))]);
  });

  it("accepts the 8-character short id in replaces, as the other card tools do", async () => {
    const firstId = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    const r = await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, replaces: firstId.slice(0, 8) });
    expect(r.isError).not.toBe(true);
    expect((await row(firstId)).status).not.toBe("open");
  });

  it("passes with alsoOpen when it is a different question, and both stay open", async () => {
    const firstId = idOf(textOf(await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id })));
    const r = await ask(ctx.dev.id, "Which colour should the report's cover page use?", { blocksTicketId: ctx.ticket.id, options: ["Blue", "Green"], recommended: "Blue", alsoOpen: "The cover colour is a separate choice from whether to publish." });
    expect(r.isError).not.toBe(true);
    expect((await row(firstId)).status).toBe("open");
    expect(await openOf(ctx.dev.id)).toHaveLength(2);
  });

  it("refuses an alsoOpen shorter than the minimum, and says how long it was", async () => {
    await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id });
    const reason = "x".repeat(ALSO_OPEN_MIN - 1);
    const r = await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, alsoOpen: ` ${reason} ` });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(`${ALSO_OPEN_MIN - 1} characters`);
    expect(await openOf(ctx.dev.id)).toHaveLength(1);
  });

  it("refuses a replaces that names a card on another ticket, as the old card is still open here", async () => {
    const elsewhere = idOf(textOf(await ask(ctx.dev.id, "Should the quarterly numbers be shared with the board?", { blocksTicketId: ctx.ticket2.id })));
    await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id });
    const r = await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, replaces: elsewhere });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/not one of them/);
    expect((await row(elsewhere)).status).toBe("open");
  });

  it("is not affected by cards on other tickets, by other agents' cards, or by a card that is closed", async () => {
    const a = await ask(ctx.dev.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id });
    expect(a.isError).not.toBe(true);
    // Another ticket, same agent.
    expect((await ask(ctx.dev.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket2.id })).isError).not.toBe(true);
    // Same ticket, another agent.
    expect((await ask(ctx.other.id, "Is the cover page ready for the printer to take?", { blocksTicketId: ctx.ticket.id })).isError).not.toBe(true);
    // No ticket named at all.
    expect((await ask(ctx.dev.id, "Do you want weekly summaries of the team's work?")).isError).not.toBe(true);
    // Once the first card is closed, a new card on its ticket is a first card again.
    await ctx.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, idOf(textOf(a))));
    expect((await ask(ctx.dev.id, "Will you look at the report's draft once more?", { blocksTicketId: ctx.ticket.id })).isError).not.toBe(true);
  });

  it("an exact repeat still gets the old answer, not the new refusal (the R42 retry)", async () => {
    const q = "Should the Act report be published to the whole team today?";
    const first = await ask(ctx.dev.id, q, { blocksTicketId: ctx.ticket.id });
    const again = await ask(ctx.dev.id, q, { blocksTicketId: ctx.ticket.id });
    expect(again.isError).not.toBe(true);
    expect(textOf(again)).toContain(`Decision ${idOf(textOf(first))} is already in the owner's queue`);
  });

  it("the CEO is held to the same rule on its own cards", async () => {
    const [ceo] = await ctx.db.select().from(agents).where(and(eq(agents.companyId, ctx.companyId), eq(agents.role, "ceo")));
    expect((await ask(ceo!.id, "Should the Act report be published to the whole team today?", { blocksTicketId: ctx.ticket.id, ownerOnly: "signoff" })).isError).not.toBe(true);
    const second = await ask(ceo!.id, "May I send the finished Act report out to everyone this afternoon?", { blocksTicketId: ctx.ticket.id, ownerOnly: "signoff" });
    expect(second.isError).toBe(true);
  });
});

describe("secondOpenCardRefusal", () => {
  const at = new Date("2026-12-01T09:00:00Z");
  const card = (id: string, over: Partial<OpenCard> = {}): OpenCard => ({ id, question: "Publish the report?", tier: "owner", createdAt: new Date("2026-12-01T08:30:00Z"), context: {}, ...over });

  it("passes with no open card, with a replaces that names an open one, or with a long enough reason", () => {
    expect(secondOpenCardRefusal([], {}, at)).toBeNull();
    expect(secondOpenCardRefusal([card("a"), card("b")], { replaces: "b" }, at)).toBeNull();
    expect(secondOpenCardRefusal([card("a")], { alsoOpen: "x".repeat(ALSO_OPEN_MIN) }, at)).toBeNull();
  });

  it("refuses otherwise, listing every open card; a CEO-tier card says until when; the record line is not the first line", () => {
    const ceoCard = card("b", { tier: "ceo", question: "Boss Man's record says: the phone reached it.\n\nShould we ship it?", context: { ladder: { rung: "ceo", since: "2026-12-01T08:45:00.000Z", minutes: 60 } } });
    const said = secondOpenCardRefusal([card("a"), ceoCard], {}, at)!;
    expect(said).toContain('- a: "Publish the report?" (30 minutes old, on the owner\'s queue)');
    expect(said).toContain('- b: "Should we ship it?" (30 minutes old, with the CEO until 09:45 UTC)');
    expect(secondOpenCardRefusal([card("a")], { replaces: "zzz" }, at)).toMatch(/not one of them/);
  });

  it("BOS-3183: a replaces list passes when it names an open card, and is refused when it names none", () => {
    expect(secondOpenCardRefusal([card("a"), card("b")], { replaces: ["zzz", "b"] }, at)).toBeNull();
    expect(secondOpenCardRefusal([card("a"), card("b")], { replaces: ["y", "zzz"] }, at)).toMatch(/not one of them/);
  });
});
