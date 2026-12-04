import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, notifications, ticketDependencies, tickets, wakes as wakesTable } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";

// BOS-3513: the owner takes back a question card's answer given by mistake, within 30 minutes, from Decisions → Answered.
// The card returns to their queue unanswered, the answer and note are kept as history marked taken back, the raiser is
// told to treat it as not given, and a ticket the card blocked waits on it again. Other card kinds are refused.
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date(Date.parse("2026-12-04T10:00:00Z")) });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const ticket = async (title: string, body: Record<string, unknown> = {}) => (await req("POST", `/api/projects/${project.id}/tickets`, { title, ...body })).json() as { id: string };
  return { ...built, db, close, req, company, ceo, worker, project, mcp, clients, ticket };
}

const row = async (id: string) => (await ctx!.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;

async function raiseAnswered(c: Awaited<ReturnType<typeof setup>>, opts: { blocksTicketId?: string; question?: string; options?: string[]; note?: string; answeredAt?: Date } = {}) {
  const card = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: opts.question ?? "Which colour?", options: opts.options ?? ["Red", "Blue"], recommended: "Red", ...(opts.blocksTicketId ? { blocksTicketId: opts.blocksTicketId } : {}) });
  const r = await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: (opts.options ?? ["Red", "Blue"])[1], ...(opts.note ? { note: opts.note } : {}) });
  expect(r.statusCode).toBe(200);
  if (opts.answeredAt) await c.db.update(decisions).set({ answeredAt: opts.answeredAt }).where(eq(decisions.id, card.id));
  return card.id;
}

describe("the owner takes back an answer given by mistake (BOS-3513)", () => {
  it("puts the card back on the queue unanswered, keeps the answer and note as history, and lists it as take-backable", async () => {
    const c = (ctx = await setup());
    const id = await raiseAnswered(c, { note: "I meant the other one" });
    const can = (await c.req("GET", `/api/decisions/can-take-back?companyId=${c.company.id}`)).json() as { ids: string[] };
    expect(can.ids).toContain(id);
    // Rod round 2: the Answered list names each card's company, so the button from the all-companies view sends it.
    const list = (await c.req("GET", "/api/decisions/answered")).json() as { items: Array<{ id: string; companyId?: string }> };
    expect(list.items.find((x) => x.id === id)?.companyId).toBe(c.company.id);
    const r = await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id });
    expect(r.statusCode).toBe(200);
    const d = await row(id);
    expect(d.status).toBe("open");
    expect(d.answer).toBeNull();
    expect(d.answeredAt).toBeNull();
    const hist = (d.context as { takenBack?: Array<{ answer: string; note: string | null }> }).takenBack ?? [];
    expect(hist).toHaveLength(1);
    expect(hist[0]!.answer).toBe("Blue");
    expect(hist[0]!.note).toBe("I meant the other one");
    // Back on the owner's queue, and no longer offered as take-backable.
    const queue = (await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>;
    expect(queue.map((x) => x.id)).toContain(id);
    expect(((await c.req("GET", `/api/decisions/can-take-back?companyId=${c.company.id}`)).json() as { ids: string[] }).ids).not.toContain(id);
    // The raiser was woken to treat it as not given.
    const woken = await c.db.select().from(wakesTable).where(and(eq(wakesTable.agentId, c.worker.id), eq(wakesTable.reason, "decision taken back")));
    expect(woken.length).toBeGreaterThan(0);
    expect(woken.some((w) => /treat it as not given/i.test(w.note ?? ""))).toBe(true);
    // Criterion 2: the wake note names the answer taken back.
    expect(woken.some((w) => /"Blue"/.test(w.note ?? ""))).toBe(true);
  });

  it("a ticket the card blocked waits on it again", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Ship the app");
    const id = await raiseAnswered(c, { blocksTicketId: t.id });
    expect((await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, id)))).toHaveLength(0);
    expect((await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id })).statusCode).toBe(200);
    const deps = await c.db.select().from(ticketDependencies).where(and(eq(ticketDependencies.blockerDecisionId, id), eq(ticketDependencies.blockedTicketId, t.id)));
    expect(deps).toHaveLength(1);
    const [tk] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(tk!.systemState).toBe("blocked");
  });

  it("refuses after 30 minutes, and never offers it in the list then", async () => {
    const c = (ctx = await setup());
    const id = await raiseAnswered(c, { answeredAt: new Date(Date.parse("2026-12-04T09:00:00Z")) });
    expect(((await c.req("GET", `/api/decisions/can-take-back?companyId=${c.company.id}`)).json() as { ids: string[] }).ids).not.toContain(id);
    const r = await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id });
    expect(r.statusCode).toBe(422);
    expect((r.json() as { message: string }).message).toMatch(/30 minutes/);
    expect((await row(id)).status).toBe("answered");
  });

  it("refuses a card kind whose answer started something a take-back can't undo", async () => {
    const c = (ctx = await setup());
    const [skill] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "skill", tier: "owner", question: "Install this skill?", options: ["Install", "Don't install"], recommendedOption: "Install", status: "answered", answer: "Install", answeredAt: new Date(Date.parse("2026-12-04T09:59:00Z")), context: { type: "skill", proposalId: randomUUID() } })
      .returning();
    const r = await c.req("POST", `/api/decisions/${skill!.id}/take-back`, { companyId: c.company.id });
    expect(r.statusCode).toBe(422);
    expect((await row(skill!.id)).status).toBe("answered");
  });

  it("refuses a question the CEO settled for the owner, and a press whose card is no longer answered", async () => {
    const c = (ctx = await setup());
    const [ceoCard] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "question", tier: "owner", question: "Which colour?", options: ["Red", "Blue"], recommendedOption: "Red", status: "answered", answer: "Blue", answeredAt: new Date(Date.parse("2026-12-04T09:59:00Z")), context: { type: "question", settled: { agentId: c.ceo.id, name: "Casey", note: "I picked", at: "2026-12-04T09:59:00Z" } } })
      .returning();
    expect((await c.req("POST", `/api/decisions/${ceoCard!.id}/take-back`, { companyId: c.company.id })).statusCode).toBe(422);
    // A card already open has no answer to take back.
    const open = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: "Pay now?", options: ["Yes", "No"], recommended: "No" });
    expect((await c.req("POST", `/api/decisions/${open.id}/take-back`, { companyId: c.company.id })).statusCode).toBe(422);
  });

  it("makes the reopened card's notice read as new again, and only for a taken-back card", async () => {
    const c = (ctx = await setup());
    // Raise it open, so it gets a notice, then answer it (which marks that notice read), then take the answer back.
    const card = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: "Which colour?", options: ["Red", "Blue"], recommended: "Red" });
    await c.notes.syncDecisions();
    expect((await c.db.select().from(notifications).where(eq(notifications.decisionId, card.id)))).toHaveLength(1);
    expect((await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Blue" })).statusCode).toBe(200);
    expect((await c.db.select().from(notifications).where(eq(notifications.decisionId, card.id)))[0]!.readAt).not.toBeNull();
    // The take-back itself makes the notice new again, once, on the press.
    expect((await c.req("POST", `/api/decisions/${card.id}/take-back`, { companyId: c.company.id })).statusCode).toBe(200);
    expect((await c.db.select().from(notifications).where(eq(notifications.decisionId, card.id)))[0]!.readAt).toBeNull();
    // Reading it again sticks: nothing sweeps it back to unread (Dougal, round 1).
    await c.db.update(notifications).set({ readAt: new Date() }).where(eq(notifications.decisionId, card.id));
    await c.req("GET", "/api/decisions");
    expect((await c.db.select().from(notifications).where(eq(notifications.decisionId, card.id)))[0]!.readAt).not.toBeNull();
    // An ordinary open card whose notice the owner already read is left alone (it never had an answer to take back).
    const open = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: "Pay now?", options: ["Yes", "No"], recommended: "No" });
    await c.notes.syncDecisions();
    await c.db.update(notifications).set({ readAt: new Date() }).where(eq(notifications.decisionId, open.id));
    await c.notes.markAnsweredRead();
    expect((await c.db.select().from(notifications).where(eq(notifications.decisionId, open.id)))[0]!.readAt).not.toBeNull();
  });

  it("refuses a card whose answer recorded an after-merge criterion, held a merge, released several tickets, or went live", async () => {
    const c = (ctx = await setup());
    const seed = async (context: Record<string, unknown>) => {
      const [d] = await c.db
        .insert(decisions)
        .values({ companyId: c.company.id, kind: "question", tier: "owner", question: "Is it working?", options: ["Yes", "No"], recommendedOption: "Yes", status: "answered", answer: "Yes", answeredAt: new Date(Date.parse("2026-12-04T09:59:00Z")), context: { type: "question", ...context } })
        .returning();
      return d!.id;
    };
    const cases: Array<[string, Record<string, unknown>]> = [
      ["after-merge criterion", { ticketId: randomUUID(), criterionIndexes: [0], optionVerdicts: { Yes: "pass", No: "fail" } }],
      ["held merge", { ticketId: randomUUID(), holdsMerge: true }],
      ["several tickets", { ticketId: randomUUID(), alsoBlockedTicketIds: [randomUUID()] }],
      ["go live", { ticketId: randomUUID(), goLive: true }],
    ];
    for (const [why, context] of cases) {
      const id = await seed(context);
      // Never offered on the Answered list, and the press is refused.
      expect(((await c.req("GET", `/api/decisions/can-take-back?companyId=${c.company.id}`)).json() as { ids: string[] }).ids, why).not.toContain(id);
      expect((await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id })).statusCode, why).toBe(422);
      expect((await row(id)).status, why).toBe("answered");
    }
  });

  it("takes back only once: the second press changes nothing", async () => {
    const c = (ctx = await setup());
    const id = await raiseAnswered(c);
    expect((await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id })).statusCode).toBe(200);
    expect((await c.req("POST", `/api/decisions/${id}/take-back`, { companyId: c.company.id })).statusCode).toBe(422);
    expect((((await row(id)).context as { takenBack?: unknown[] }).takenBack ?? [])).toHaveLength(1);
  });
});
