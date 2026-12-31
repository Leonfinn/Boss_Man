// R52 (BOS-1911): a ticket asked for in owner chat is reported back in chat when it closes or hands out follow-ups.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, notifications, runners, tickets, wakes, wikiPages } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { ceoAnswerRefusal } from "../src/services/card-check.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

type Start = Extract<RunnerCommand, { type: "run.start" }>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json();
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const [runner] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  const link = () => built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  let disconnect = link();
  /** A runner swap: the link drops, and a fresh one connects later. */
  const swapOut = () => disconnect();
  const swapIn = () => {
    disconnect = link();
  };
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event });
  // The runner events are ingested on the server's own queue and nothing signals when one is applied, so each caller reads the database after this short pause (the same shape as chat.test.ts).
  // test-lines-ok: no event marks the end of ingest; the 50 ms is far above the in-memory database's write time, so a slower machine only lengthens the wait
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const mcp = async (runId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId: ceo.id, runId });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  const chat = async () => (await req("GET", `/api/companies/${company.id}/chat`)).json().items as Array<{ role: string; text: string }>;
  /** A chat run starts for the owner's message; it makes a ticket, optionally replies, and ends. Returns the ticket row. */
  const askInChat = async (message: string) => {
    await req("POST", `/api/companies/${company.id}/chat`, { text: message });
    sent.length = 0;
    await built.scheduler.tick();
    const start = sent.find((x): x is Start => x.type === "run.start")!;
    const client = await mcp(start.runId);
    await client.callTool({ name: "create_ticket", arguments: { title: "Write the recommendation", size: 2 } });
    await client.close();
    await emit({ type: "run.update", runId: start.runId, update: { kind: "agent_message", text: "I'll bring you the recommendation." } });
    await settle();
    await emit({ type: "run.ended", runId: start.runId, stopReason: "end_turn", error: null });
    await settle();
    return (await db.select().from(tickets).where(eq(tickets.companyId, company.id)))[0]!;
  };
  /** Closes the ticket the way a ticket run's done move does, then lets the scheduler start the chat run it queued. */
  const closeTicket = async (ticketId: string) => {
    await db.update(tickets).set({ systemState: "done", outcome: "completed", stateChangedAt: new Date() }).where(eq(tickets.id, ticketId));
    await built.scheduler.onTicketDone(ticketId);
    sent.length = 0;
    await built.scheduler.tick();
    return sent.find((x): x is Start => x.type === "run.start");
  };
  return { ...built, db, req, company, project, ceo, sent, emit, settle, mcp, chat, askInChat, closeTicket, swapOut, swapIn };
}

describe("R52: a ticket asked for in chat is reported back in chat", () => {
  it("marks a ticket a chat run creates; closing it wakes a chat run whose prompt carries it; no reply means Boss Man's own line", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    expect(t.reportInChatAgentId).toBe(c.ceo.id);
    expect(t.reportInChatAt).not.toBeNull();
    expect(t.chatReportDueAt).toBeNull();

    const run = await c.closeTicket(t.id);
    expect(run, "closing a ticket asked for in chat queues a chat run").toBeDefined();
    expect(run!.prompt).toContain("## Report back to the owner now");
    expect(run!.prompt).toContain("APP-1");
    // The run ends without a reply: Boss Man says it in the chat itself.
    await c.emit({ type: "run.ended", runId: run!.runId, stopReason: "end_turn", error: null });
    await c.settle();
    const lines = (await c.chat()).filter((m) => m.role === "system" && m.text.startsWith("Boss Man: APP-1"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toContain('"Write the recommendation" is done');
    const [after] = await c.db.select({ due: tickets.chatReportDueAt }).from(tickets).where(eq(tickets.id, t.id));
    expect(after!.due).toBeNull();
  });

  it("a reply that names the ticket keeps the promise: no Boss Man line", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    const run = await c.closeTicket(t.id);
    await c.emit({ type: "run.update", runId: run!.runId, update: { kind: "agent_message", text: "APP-1 is done: here is the recommendation." } });
    await c.settle();
    await c.emit({ type: "run.ended", runId: run!.runId, stopReason: "end_turn", error: null });
    await c.settle();
    expect((await c.chat()).filter((m) => m.role === "system" && m.text.startsWith("Boss Man:"))).toHaveLength(0);
  });

  it("a ticket that did not come from chat finds no line and starts no chat run", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Hello.");
    // Same ticket, mark cleared by the CEO: closing it reports nothing.
    await c.db.update(tickets).set({ reportInChatAgentId: null, reportInChatAt: null }).where(eq(tickets.id, t.id));
    const run = await c.closeTicket(t.id);
    expect(run).toBeUndefined();
    expect((await c.chat()).filter((m) => m.text.startsWith("Boss Man: APP-1"))).toHaveLength(0);
  });

  it("a ticket made by a run that is not a chat run is left unmarked: closing it reports nothing", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    // The owner opens a ticket for the CEO in the board, and the CEO's ticket run (not a chat run) opens a second one.
    const seed = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Plan the work", assigneeAgentId: c.ceo.id })).json();
    c.sent.length = 0;
    await c.scheduler.wake({ agentId: c.ceo.id, ticketId: seed.id, reason: "check due", note: "Woken: check due." });
    await c.scheduler.tick();
    const start = c.sent.find((x): x is Start => x.type === "run.start" && x.agentId === c.ceo.id)!;
    expect(start, "the ticket run starts").toBeDefined();
    const client = await c.mcp(start.runId);
    await client.callTool({ name: "create_ticket", arguments: { title: "A follow-up from the board", size: 2 } });
    await client.close();
    const rows = await c.db.select().from(tickets).where(eq(tickets.title, "A follow-up from the board"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reportInChatAt).toBeNull();
    expect(rows[0]!.reportInChatAgentId).toBeNull();
    const run = await c.closeTicket(rows[0]!.id);
    expect(run, "no chat run starts for it").toBeUndefined();
    expect((await c.chat()).filter((m) => m.role === "system" && m.text.startsWith("Boss Man:"))).toHaveLength(0);
  });

  it("a wake queued while the runner is swapped out still fires after the new runner connects", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    c.swapOut();
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed", stateChangedAt: new Date() }).where(eq(tickets.id, t.id));
    await c.scheduler.onTicketDone(t.id);
    const [due] = await c.db.select({ due: tickets.chatReportDueAt }).from(tickets).where(eq(tickets.id, t.id));
    expect(due!.due, "the report is owed, stored on the ticket row").not.toBeNull();
    c.sent.length = 0;
    await c.scheduler.tick();
    expect(c.sent.find((x) => x.type === "run.start"), "nothing starts while no runner is connected").toBeUndefined();
    c.swapIn();
    await c.scheduler.tick();
    const run = c.sent.find((x): x is Start => x.type === "run.start");
    expect(run, "the chat run starts once the runner is back").toBeDefined();
    expect(run!.prompt).toContain("## Report back to the owner now");
    await c.emit({ type: "run.ended", runId: run!.runId, stopReason: "end_turn", error: null });
    await c.settle();
    expect((await c.chat()).filter((m) => m.role === "system" && m.text.startsWith("Boss Man: APP-1"))).toHaveLength(1);
  });

  it("the CEO sets and clears the mark with update_ticket reportInChat", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Hello.");
    await c.db.update(tickets).set({ reportInChatAgentId: null, reportInChatAt: null }).where(eq(tickets.id, t.id));
    // A second chat run, still open, makes the calls (the first one's token ended with it).
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "Again." });
    c.sent.length = 0;
    await c.scheduler.tick();
    const open = c.sent.find((x): x is Start => x.type === "run.start")!;
    const client = await c.mcp(open.runId);
    const on = await client.callTool({ name: "update_ticket", arguments: { ticketId: t.id, reportInChat: true, reason: "Owner asked for it in chat" } });
    expect(JSON.stringify(on)).toContain("Marked");
    const [row] = await c.db.select({ at: tickets.reportInChatAt, agent: tickets.reportInChatAgentId }).from(tickets).where(eq(tickets.id, t.id));
    expect(row!.agent).toBe(c.ceo.id);
    expect(row!.at).not.toBeNull();
    const off = await client.callTool({ name: "update_ticket", arguments: { ticketId: t.id, reportInChat: false, reason: "Not from chat after all" } });
    await client.close();
    expect(JSON.stringify(off)).toContain("Cleared");
    const [cleared] = await c.db.select({ at: tickets.reportInChatAt }).from(tickets).where(eq(tickets.id, t.id));
    expect(cleared!.at).toBeNull();
  });
});

// BOS-3690 (cock-ups, 5 Dec): a report the owner asked for in chat is done; they watch the Decisions queue, not the chat,
// for finished work, so the close also raises one plain "Got it" card naming the ticket and the page it wrote.
describe("BOS-3690: a finished report the owner asked for raises a Got it card", () => {
  // closes the ticket the way a run's done move does (through set_ticket_state, the real path).
  const openCards = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(decisions).where(eq(decisions.status, "open"));

  it("a marked noCode ticket with one wiki page, moved to done, gives exactly one open owner-tier card naming its ref and the page", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    // The report wrote no code but a page; the ticket is marked for chat (askInChat set it).
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "reports/recommendation", title: "The recommendation", body: "Buy the thing.", ticketId: t.id });
    await c.closeTicket(t.id);
    const cards = (await openCards(c)).filter((d) => (d.context as { type?: string }).type === "report_ready");
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.tier).toBe("owner");
    expect(card.raisedByAgentId).toBeNull();
    expect(card.options).toEqual(["Got it", "Ask a question"]);
    expect(card.question).toContain("APP-1");
    expect(card.question).toContain("Write the recommendation");
    expect(card.question).toContain("is done");
    // BOS-4167: the page title is the link, pointing at the stored slug (folder and all) in its company's wiki.
    expect(card.question).toContain(`The report: [The recommendation](#/wiki/${c.company.id}/reports/recommendation).`);
  });

  it("keeps square brackets in a report page title inside the link, and softens an unbalanced one", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(wikiPages).values([
      { companyId: c.company.id, slug: "reports/draft", title: "The recommendation [draft]", body: "Draft.", ticketId: t.id },
      { companyId: c.company.id, slug: "reports/odd", title: "Notes [unfinished", body: "Odd.", ticketId: t.id },
    ]);
    await c.closeTicket(t.id);
    const cards = (await openCards(c)).filter((d) => (d.context as { type?: string }).type === "report_ready");
    const card = cards[0]!;
    expect(card.question).toContain(`[The recommendation [draft]](#/wiki/${c.company.id}/reports/draft)`);
    expect(card.question).toContain(`[Notes (unfinished](#/wiki/${c.company.id}/reports/odd)`);
  });

  // BOS-3724: the report-ready card is one item in Notifications, keyed by the card, and answering it clears that row.
  it("the card has exactly one Notifications row, and answering the card clears it", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "reports/recommendation", title: "The recommendation", body: "Buy the thing.", ticketId: t.id });
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    await c.notes.syncDecisions();
    await c.notes.syncDecisions();
    const rows = () => c.db.select().from(notifications).where(eq(notifications.decisionId, card.id));
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]!.readAt).toBeNull();
    expect((await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: "Got it" })).statusCode).toBe(200);
    // Answered: its row is read at once, and the answer added no second flag for the same event.
    expect((await rows())[0]!.readAt).not.toBeNull();
    expect(await c.db.select().from(notifications).where(eq(notifications.decisionId, card.id))).toHaveLength(1);
  });

  // BOS-4264: BOS-3970 was reported "finished" while the owner's last answer said "it's changed but still wrong". The
  // "is done" card must say so in its first line, so a finished message never hides a problem that is still there.
  it("names the owner's last still-wrong answer in its first line", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    // The owner answered a card on this ticket: the passing option, but their note says the problem remains.
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "answered",
      answeredAt: new Date(),
      question: "Does the Ollama card show Ollama's own spend?",
      answer: "Yes, it shows it",
      options: ["Yes, it shows it", "No, it doesn't"],
      recommendedOption: "Yes, it shows it",
      context: { type: "question", ticketId: t.id, answerNote: "it's changed but still wrong, the account is $0 at the moment" },
      raisedByAgentId: c.ceo.id,
    } as never);
    const run = await c.closeTicket(t.id);
    // The chat prompt and Boss Man's own fallback line say so too, not only the "is done" card.
    expect(run!.prompt).toContain("still not right");
    expect(run!.prompt).toContain("still wrong");
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    const first = card.question!.split("\n")[0]!;
    expect(first).toContain("APP-1");
    expect(first).toMatch(/still not right/i);
    expect(first).toContain("still wrong");
    await c.emit({ type: "run.ended", runId: run!.runId, stopReason: "end_turn", error: null });
    await c.settle();
    const line = (await c.chat()).find((m) => m.role === "system" && m.text.startsWith("Boss Man: APP-1"));
    expect(line, "Boss Man posts its own line when the chat run does not reply").toBeDefined();
    expect(line!.text).toMatch(/still not right/i);
    expect(line!.text).toContain("still wrong");
  });

  // BOS-4264 review: a card raised with alsoBlocks (BOS-1591) is in the ticket's context as alsoBlockedTicketIds,
  // not as ticketId; the SQL lookup must find it for the ticket it also held.
  it("quotes a still-wrong answer from a card that only listed this ticket in alsoBlockedTicketIds", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "answered",
      answeredAt: new Date(),
      question: "Do both cards show the right spend?",
      answer: "Yes",
      options: ["Yes", "No"],
      recommendedOption: "Yes",
      context: { type: "question", ticketId: randomUUID(), alsoBlockedTicketIds: [t.id], answerNote: "Still broken, the account is still $0 at the moment." },
      raisedByAgentId: c.ceo.id,
    } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question!.split("\n")[0]!).toMatch(/still not right/i);
    expect(card.question!.split("\n")[0]!).toContain("Still broken");
  });

  // BOS-4264 review: permission cards and cards the CEO handled, a repeat auto-settled or the watchdog settled are not
  // the owner looking at the fix, so they neither supply a still-wrong answer nor erase an earlier owner answer.
  it("a permission answer or a non-owner settle does not hide the owner's earlier still-wrong answer", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    const base = { companyId: c.company.id, kind: "question", status: "answered", question: "Does the Ollama card show Ollama's own spend?", options: ["Yes", "No"], recommendedOption: "Yes", raisedByAgentId: c.ceo.id } as const;
    const now = Date.now();
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(now - 300_000), answer: "Yes", context: { type: "question", ticketId: t.id, answerNote: "it's changed but still wrong, the account is $0 at the moment" } } as never);
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "permission", status: "answered", answeredAt: new Date(now - 240_000), question: "Run the probe?", options: ["Allow once"], recommendedOption: "Allow once", answer: "Allow once", context: { type: "permission", ticketId: t.id }, raisedByAgentId: c.ceo.id } as never);
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(now - 180_000), answer: "Yes", context: { type: "question", ticketId: t.id, settledByRepeat: { sameAs: "allow", at: new Date(now - 180_000).toISOString() }, answerNote: "looks fine" } } as never);
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(now - 120_000), answer: "Yes", context: { type: "question", ticketId: t.id, advice: { state: "handled" }, answerNote: "looks fine" } } as never);
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(now - 60_000), answer: "Yes", context: { type: "question", ticketId: t.id, ladder: { settledByBossMan: "the watchdog settled it" }, answerNote: "looks fine" } } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question!.split("\n")[0]!).toMatch(/still not right/i);
  });

  it("a CEO-handled answer saying it is still wrong is not quoted as the owner's last answer", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "answered",
      answeredAt: new Date(),
      question: "Does the Ollama card show Ollama's own spend?",
      answer: "Yes",
      options: ["Yes", "No"],
      recommendedOption: "Yes",
      context: { type: "question", ticketId: t.id, advice: { state: "handled" }, answerNote: "still wrong, the figure is $0" },
      raisedByAgentId: c.ceo.id,
    } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question).not.toMatch(/still not right/i);
  });

  // BOS-4264 review: one pass through the real answer route, so the note field is shown to land in the card's context.
  it("an owner's still-wrong note answered through the answer route is quoted on the done card", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    const [asked] = await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "open",
      question: "Does the Ollama card show Ollama's own spend?",
      options: ["Yes, it shows it", "No, it doesn't"],
      recommendedOption: "Yes, it shows it",
      context: { type: "question", ticketId: t.id },
      raisedByAgentId: c.ceo.id,
    } as never).returning();
    const answered = await c.req("POST", `/api/decisions/${asked!.id}/answer`, { answer: "Yes, it shows it", note: "it's changed but still wrong, the account is $0 at the moment" });
    expect(answered.statusCode).toBe(200);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question!.split("\n")[0]!).toContain("still wrong");
  });

  it("does not add the line when the owner's last answer said it is fine", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "answered",
      answeredAt: new Date(),
      question: "Does the Ollama card show Ollama's own spend?",
      answer: "Yes, it shows it",
      options: ["Yes, it shows it", "No, it doesn't"],
      recommendedOption: "Yes, it shows it",
      context: { type: "question", ticketId: t.id, answerNote: "Looks right now, thanks." },
      raisedByAgentId: c.ceo.id,
    } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question).not.toMatch(/still not right/i);
  });

  // BOS-4264 review: the card looked back over the last five answers, so an owner who said "still wrong", then saw the fix
  // and said it was fine, was still quoted for the old complaint. Only the newest owner answer counts.
  it("does not quote an older still-wrong answer once the owner's newest answer is fine", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    const base = { companyId: c.company.id, kind: "question", status: "answered", options: ["Yes, it shows it", "No, it doesn't"], recommendedOption: "Yes, it shows it", raisedByAgentId: c.ceo.id, question: "Does the Ollama card show Ollama's own spend?" } as const;
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(Date.now() - 60_000), answer: "Yes, it shows it", context: { type: "question", ticketId: t.id, answerNote: "it's changed but still wrong, the account is $0 at the moment" } } as never);
    await c.db.insert(decisions).values({ ...base, answeredAt: new Date(), answer: "Yes, it shows it", context: { type: "question", ticketId: t.id, answerNote: "Looks right now, thanks." } } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question).not.toMatch(/still not right/i);
  });

  // BOS-4264 review: a CEO settling a card is not the owner looking at it, so it is not "the owner's last answer".
  it("a CEO-settled answer saying it is still wrong is not quoted as the owner's last answer", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      status: "answered",
      answeredAt: new Date(),
      question: "Does the Ollama card show Ollama's own spend?",
      answer: "Yes, it shows it",
      options: ["Yes, it shows it", "No, it doesn't"],
      recommendedOption: "Yes, it shows it",
      context: { type: "question", ticketId: t.id, settled: { agentId: c.ceo.id, name: "the CEO", note: "still wrong, the figure is $0", at: new Date().toISOString() } },
      raisedByAgentId: c.ceo.id,
    } as never);
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    expect(card.question).not.toMatch(/still not right/i);
  });

  it("the CEO answering that card through the decisions tool is refused", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const t = await c.askInChat("Please get Florence to write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.closeTicket(t.id);
    const card = (await openCards(c)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    expect(card).toBeDefined();
    // The CEO's decisions tool: a token for the CEO, as any run of theirs gets.
    const client = await c.mcp(randomUUID());
    const res = await client.callTool({ name: "decisions", arguments: { action: "answer", id: card.id, answer: "Got it", note: "I'll just close it" } });
    await client.close();
    // The decisions tool has no path for the CEO to a card that isn't theirs or a system card: it refuses.
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(JSON.stringify(res)).toMatch(/No decision with that id is waiting for you/);
    // And the server's own guard refuses it too, whatever route reaches it (report_ready is owner-only, not a system card).
    expect(ceoAnswerRefusal({ kind: card.kind, tier: card.tier, options: card.options, context: card.context }, "Got it")).toMatch(/Only the owner can answer this kind of decision/);
    const [still] = await c.db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, card.id));
    expect(still!.status).toBe("open");
  });

  // BOS-4786: the owner's queue holds what needs them, so an unread report card does not sit there for good.
  const reportCard = async (c: Awaited<ReturnType<typeof setup>>) => {
    await c.db.delete(wakes);
    const t = await c.askInChat("Write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, t.id));
    await c.closeTicket(t.id);
    const read = async () => (await c.db.select().from(decisions)).find((d) => (d.context as { type?: string }).type === "report_ready")!;
    const age = async (days: number) => {
      const d = await read();
      await c.db.update(decisions).set({ context: { ...(d.context as object), raisedAt: new Date(Date.now() - days * 86_400_000).toISOString() } as never }).where(eq(decisions.id, d.id));
    };
    const sweep = async () => expect((await c.sweeps.run()).failedSteps).toEqual([]);
    return { read, age, sweep };
  };

  it("stays on the owner's queue for 7 days, then closes itself with a recorded reason", async () => {
    const c = await setup();
    const card = await reportCard(c);
    await card.age(6.9);
    await card.sweep();
    expect(await card.read()).toMatchObject({ status: "open", tier: "owner" });
    await card.age(7);
    await card.sweep();
    const closed = await card.read();
    expect(closed.status).toBe("withdrawn");
    expect((closed.context as { withdrawn?: { by: string; note: string } }).withdrawn).toMatchObject({ by: "system", note: expect.stringContaining("Nobody answered this report card in 7 days") });
  });

  it("is not closed when the owner has asked a question on it", async () => {
    const c = await setup();
    const card = await reportCard(c);
    expect((await c.req("POST", `/api/decisions/${(await card.read()).id}/ask-advice`, { note: "What does this cost?" })).statusCode).toBe(200);
    await card.age(30);
    await card.sweep();
    expect((await card.read()).status).toBe("open");
  });

  it("a second close of the same ticket gives no second card; a marked code ticket with no page gives none", async () => {
    const c = await setup();
    await c.db.delete(wakes);
    const withPage = await c.askInChat("Write the recommendation.");
    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, withPage.id));
    await c.closeTicket(withPage.id);
    // Re-running the done handling for the same close must not add a second card.
    await c.scheduler.onTicketDone(withPage.id);
    expect((await openCards(c)).filter((d) => (d.context as { type?: string }).type === "report_ready")).toHaveLength(1);
    // A marked code ticket with no page produced nothing to read: no card. (Made directly, so no second chat run is needed.)
    const [code] = await c.db
      .insert(tickets)
      .values({ companyId: c.company.id, projectId: c.project.id, title: "Fix the bug", reportInChatAgentId: c.ceo.id, reportInChatAt: new Date(), noCode: false })
      .returning();
    await c.db.update(tickets).set({ systemState: "done", outcome: "completed", stateChangedAt: new Date() }).where(eq(tickets.id, code!.id));
    await c.scheduler.onTicketDone(code!.id);
    expect((await openCards(c)).filter((d) => (d.context as { type?: string }).type === "report_ready" && (d.context as { ticketId?: string }).ticketId === code!.id)).toHaveLength(0);
  });
});
