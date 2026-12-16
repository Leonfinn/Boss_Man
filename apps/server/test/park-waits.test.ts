// BOS-4304: a ticket parked until a date that names, in words, the ticket or card it really waits on gets that wait linked
// by Boss Man, so the finish or the answer wakes the assignee instead of the date. The date stays only the deadline.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { namedTicketNumbers } from "../src/services/park-waits.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const clients: Client[] = [];
  ctx = { close: async () => (await Promise.all(clients.map((c) => c.close().catch(() => undefined))), await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const colleague = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Colleague" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, company.id));
  const ticket = async (fields: Record<string, unknown> = {}) => (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: worker.id, ...fields })).json() as { id: string };
  const put = async (id: string, patch: Partial<typeof tickets.$inferInsert>) => {
    await db.update(tickets).set(patch).where(eq(tickets.id, id));
    await db.delete(wakes).where(eq(wakes.ticketId, id));
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const refOf = async (id: string) => `${co!.prefix}-${(await row(id)).number}`;
  const links = (id: string) => db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id));
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const park = async (c: Client, ticketId: string, state: "blocked" | "backlog", extra: Record<string, unknown>) =>
    textOf(await c.callTool({ name: "set_ticket_state", arguments: { ticketId, state, ...extra } }));
  const answer = (id: string, text: string) => req("POST", `/api/decisions/${id}/answer`, { answer: text });
  return { db, company, worker, colleague, ticket, put, row, refOf, links, mcp, park, answer };
}

const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

describe("namedTicketNumbers", () => {
  it("reads the company's own references, once each, and leaves out the ticket itself", () => {
    expect(namedTicketNumbers("Re-check after STA-3078 and STA-3167, then STA-3078 again", "STA", 12)).toEqual([3078, 3167]);
    expect(namedTicketNumbers("This is STA-12", "STA", 12)).toEqual([]);
  });

  it("ignores another company's prefix, lower case, and a reference inside a longer word or ticket name", () => {
    expect(namedTicketNumbers("BOS-1 and sta-2 and XSTA-3 and STA-4x and STA-5-6", "STA", null)).toEqual([]);
    expect(namedTicketNumbers("anything STA-9", null, null)).toEqual([]);
  });
});

describe("a date park links what its note names (BOS-4304)", () => {
  it("Blocked: a named, unfinished ticket becomes a waits-on link and the reply says so; the ticket stays Blocked until its date", async () => {
    const c = await setup();
    const other = await c.ticket();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    // "Depends on" is not a waiting word the old refusal knows, so the old code parked it with nothing linked.
    const reply = await c.park(await c.mcp(c.worker.id), t.id, "blocked", { summary: "Parked.", blocked_until: inDays(1), blocked_reason: `Re-check on 17 Dec. Depends on ${await c.refOf(other.id)}.` });
    expect(reply).toContain("is now blocked");
    expect(reply).toContain(`Linked: it now waits on ${await c.refOf(other.id)} until merged`);
    expect((await c.links(t.id)).map((l) => [l.blockerTicketId, l.until])).toEqual([[other.id, "merged"]]);
    const r = await c.row(t.id);
    expect(r.systemState).toBe("blocked");
    expect(r.blockedUntil).not.toBeNull();
  });

  it("Backlog (a re-check date up to 30 days): the same link, and the ticket stays in Backlog", async () => {
    const c = await setup();
    const other = await c.ticket();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const reply = await c.park(await c.mcp(c.worker.id), t.id, "backlog", { summary: `Parked until ${await c.refOf(other.id)} lands.`, blocked_until: inDays(10), blocked_reason: "Re-check date" });
    expect(reply).toContain(`Linked: it now waits on ${await c.refOf(other.id)}`);
    expect((await c.links(t.id)).map((l) => l.blockerTicketId)).toEqual([other.id]);
    expect((await c.row(t.id)).systemState).toBe("backlog");
  });

  it("links the open question card on the ticket too, so answering it wakes the assignee", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", context: { type: "question", ticketId: t.id } }).returning();
    const reply = await c.park(await c.mcp(c.worker.id), t.id, "blocked", { summary: "Parked.", blocked_until: inDays(1), blocked_reason: "Waiting for the owner's answer" });
    expect(reply).toContain(`Linked: it now waits on the open card ${card!.id}`);
    expect((await c.links(t.id)).map((l) => l.blockerDecisionId)).toEqual([card!.id]);
  });

  it("answering that card wakes the assignee on the ticket while its date is still ahead", async () => {
    const c = await setup();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", raisedByAgentId: c.worker.id, context: { type: "question", ticketId: t.id } }).returning();
    expect(await c.park(await c.mcp(c.worker.id), t.id, "blocked", { summary: "Parked.", blocked_until: inDays(2), blocked_reason: "Waiting for the owner's answer" })).toContain("Linked:");
    await c.db.delete(wakes).where(eq(wakes.ticketId, t.id));
    expect((await c.answer(card!.id, "A")).statusCode).toBe(200);
    const woken = await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(woken.map((w) => w.agentId)).toContain(c.worker.id);
    expect((await c.row(t.id)).blockedUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("answering a linked card raised by Boss Man or by a colleague wakes the assignee once, on the parked ticket", async () => {
    // Review of BOS-4304: the wake used to go only to the raiser, so a card Boss Man or someone else raised woke nobody.
    for (const raisedBy of [null, undefined] as const) {
      const c = await setup();
      const t = await c.ticket();
      await c.put(t.id, { systemState: "in_progress" });
      const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", raisedByAgentId: raisedBy === null ? null : c.colleague.id, context: { type: "question", ticketId: t.id } }).returning();
      expect(await c.park(await c.mcp(c.worker.id), t.id, "blocked", { summary: "Parked.", blocked_until: inDays(2), blocked_reason: "Waiting for the owner's answer" })).toContain("Linked:");
      await c.db.delete(wakes).where(eq(wakes.ticketId, t.id));
      expect((await c.answer(card!.id, "A")).statusCode).toBe(200);
      const woken = (await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).filter((w) => w.agentId === c.worker.id && w.reason === "decision answered");
      // (A card Boss Man raised also gets its own "checking an old card" re-check when the ticket is parked; that is not the answer wake.)
      expect(woken.map((w) => w.reason), raisedBy === null ? "raised by Boss Man" : "raised by a colleague").toEqual(["decision answered"]);
      expect((await c.row(t.id)).blockedUntil!.getTime()).toBeGreaterThan(Date.now());
      await ctx?.close();
      ctx = undefined;
    }
  });

  it("a park the move then refuses leaves none of the links it made", async () => {
    const c = await setup();
    const other = await c.ticket();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const [card] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Which host?", options: ["A", "B"], recommendedOption: "A", context: { type: "question", ticketId: t.id } }).returning();
    const version = (await c.row(t.id)).version;
    // A stale expected_version is refused by the move itself, after the links were made.
    const reply = await c.park(await c.mcp(c.worker.id), t.id, "blocked", { summary: "Parked.", expected_version: version + 5, blocked_until: inDays(1), blocked_reason: `Depends on ${await c.refOf(other.id)}.` });
    expect(reply).not.toContain("is now blocked");
    expect(await c.links(t.id)).toEqual([]);
    expect(card).toBeDefined();
  });

  it("leaves alone a ticket that is already merged or done, the ticket's own reference, another prefix, and a park with no date", async () => {
    const c = await setup();
    const merged = await c.ticket();
    await c.put(merged.id, { systemState: "in_progress", mergeCommit: "a".repeat(40) });
    const done = await c.ticket();
    await c.put(done.id, { systemState: "done" });
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const agent = await c.mcp(c.worker.id);
    const reply = await c.park(agent, t.id, "blocked", { summary: `Parked. Not ${await c.refOf(merged.id)}, not ${await c.refOf(done.id)}, not ${await c.refOf(t.id)}, not ZZZ-1.`, blocked_until: inDays(1), blocked_reason: "Waiting for a vendor reply" });
    expect(reply).toContain("is now blocked");
    expect(reply).not.toContain("Linked:");
    expect(await c.links(t.id)).toEqual([]);
    // No date, no link made for the agent: Backlog needs none.
    const other = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    expect(await c.park(agent, t.id, "backlog", { summary: `Later, once ${await c.refOf(other.id)} is clearer.` })).not.toContain("Linked:");
    expect(await c.links(t.id)).toEqual([]);
  });

  it("parking again does not stack a second link", async () => {
    const c = await setup();
    const other = await c.ticket();
    const t = await c.ticket();
    await c.put(t.id, { systemState: "in_progress" });
    const agent = await c.mcp(c.worker.id);
    const args = { summary: "Parked.", blocked_until: inDays(1), blocked_reason: `Depends on ${await c.refOf(other.id)}.` };
    expect(await c.park(agent, t.id, "blocked", args)).toContain("Linked:");
    expect(await c.park(agent, t.id, "blocked", { ...args, summary: "Parked again." })).not.toContain("Linked:");
    expect(await c.links(t.id)).toHaveLength(1);
  });
});
