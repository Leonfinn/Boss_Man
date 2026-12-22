import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand, RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { runners, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { WAKE_CLASS } from "../src/services/wake-classes.js";
import { issueRunToken } from "../src/mcp.js";

// BOS-3550/BOS-4524: any agent's reply or state note that promises later work is held until the same run created a
// ticket or the text names one (a move's followUps also back it); the CEO's chat reply gets the BOS-3565 note instead.
// Made-up wording only.
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const POSTED = "Posted on the ticket's conversation.";
const PROMISE = "The check passed. I'll make sure the clean-up size gets a follow-up.";

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const requestId = (c as { requestId?: string }).requestId;
    if (requestId !== undefined && c.type !== "permission.decide") queueMicrotask(() => built.runners.resolveReply({ requestId, ok: false, error: "no reply in this test" }));
    return true;
  });
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const starts = () => sent.filter((c): c is Extract<RunnerCommand, { type: "run.start" }> => c.type === "run.start");
  const settle = async (done: () => Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("the condition never became true");
  };
  const mcp = async (runId: string, agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return c;
  };
  /** A ticket assigned to `agentId`, and the run that starts on it. */
  const ticketRun = async (agentId: string, title: string) => {
    const before = starts().length;
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: agentId })).json() as { id: string };
    await built.scheduler.tick();
    return { ticketId: t.id, runId: starts()[before]!.runId };
  };
  return { ...built, db, close, req, company, ceo, worker, project, sent, emit, starts, settle, mcp, ticketRun };
}

describe("a CEO ticket reply that promises later work (BOS-3550)", () => {
  it("is held until this run made a ticket or the reply names one; notAPromise lets a false alarm through", async () => {
    const c = (ctx = await setup());
    const { ticketId, runId } = await c.ticketRun(c.ceo.id, "Check the merge wait");
    const ceo = await c.mcp(runId, c.ceo.id);
    const posted = async () => (await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, ticketId))).length;

    // Held: no ticket made in this run, none named. Nothing stored, and the message names the rule and the ways through.
    const held = await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: PROMISE } });
    expect(held).toMatchObject({ isError: true });
    expect(textOf(held)).toMatch(/promises later work/);
    expect(textOf(held)).toMatch(/create_ticket/);
    expect(textOf(held)).toMatch(/notAPromise/);
    expect(await posted()).toBe(0);

    // A reply that promises nothing posts as before.
    expect(textOf(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: "The check passed and the branch merged." } }))).toBe(POSTED);
    // notAPromise posts the same wording.
    expect(textOf(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: PROMISE, notAPromise: true } }))).toBe(POSTED);
    expect(await posted()).toBe(2);

    // Naming an existing ticket of this company backs the promise; naming a number no ticket has does not.
    const [own] = await c.db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, ticketId));
    expect(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: "I'll make sure BOS-99999 is raised." } })).toMatchObject({ isError: true });
    expect(textOf(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: `I'll make sure this is raised, see BOS-${own!.number}.` } }))).toBe(POSTED);
    expect(textOf(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: `A follow-up will be filed, see #/tickets/${ticketId}.` } }))).toBe(POSTED);

    // Creating a ticket in this run backs it with no other change to the wording.
    expect(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: PROMISE } })).toMatchObject({ isError: true });
    expect(textOf(await ceo.callTool({ name: "create_ticket", arguments: { size: 2, title:"Clean-up size follow-up", body: "Follow-up from the check." } }))).toMatch(/^Created /);
    expect(textOf(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId, text: PROMISE } }))).toBe(POSTED);
    await ceo.close();
  });

  it("is also held for a worker, and a ticket another agent made in its own run does not back the CEO's promise", async () => {
    const c = (ctx = await setup());
    const mine = await c.ticketRun(c.worker.id, "Fix the footer");
    const worker = await c.mcp(mine.runId, c.worker.id);
    const posted = async () => (await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, mine.ticketId))).length;
    // BOS-4524: the worker's promise is held too. Naming a ticket or notAPromise lets it through.
    const held = await worker.callTool({ name: "ticket_reply", arguments: { ticketId: mine.ticketId, text: "I'll make sure the footer is fixed by tonight." } });
    expect(held).toMatchObject({ isError: true });
    expect(textOf(held)).toMatch(/promises later work/);
    expect(await posted()).toBe(0);
    const [own] = await c.db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, mine.ticketId));
    expect(textOf(await worker.callTool({ name: "ticket_reply", arguments: { ticketId: mine.ticketId, text: `I'll make sure the footer is fixed, see BOS-${own!.number}.` } }))).toBe(POSTED);
    expect(textOf(await worker.callTool({ name: "ticket_reply", arguments: { ticketId: mine.ticketId, text: "I'll make sure the footer is fixed by tonight.", notAPromise: true } }))).toBe(POSTED);
    expect(await posted()).toBe(2);
    // Creating a ticket in its own run backs a later promise.
    expect(await worker.callTool({ name: "ticket_reply", arguments: { ticketId: mine.ticketId, text: "I'll make sure the footer is fixed by tonight." } })).toMatchObject({ isError: true });
    expect(textOf(await worker.callTool({ name: "create_ticket", arguments: { size: 2, title:"Footer follow-up", body: "A follow-up from the footer work." } }))).toMatch(/^Created /);
    expect(textOf(await worker.callTool({ name: "ticket_reply", arguments: { ticketId: mine.ticketId, text: "I'll make sure the footer is fixed by tonight." } }))).toBe(POSTED);

    const ceoRun = await c.ticketRun(c.ceo.id, "Check the footer work");
    const ceo = await c.mcp(ceoRun.runId, c.ceo.id);
    expect(await ceo.callTool({ name: "ticket_reply", arguments: { ticketId: ceoRun.ticketId, text: PROMISE } })).toMatchObject({ isError: true });
    await worker.close();
    await ceo.close();
  });
});

describe("a state note that promises later work (BOS-4524)", () => {
  const STATE_PROMISE = "Tests pass. I'll make sure a follow-up gets raised for the clean-up.";
  const newAgent = async (c: Awaited<ReturnType<typeof setup>>, name: string) => (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name })).json() as { id: string };
  const stateOf = async (c: Awaited<ReturnType<typeof setup>>, ticketId: string) => (await c.db.select({ systemState: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId)))[0]!.systemState;

  it("refuses a promise on review, blocked and done until a ticket, followUps or a ticket made in the run backs it", async () => {
    const c = (ctx = await setup());
    const { ticketId, runId } = await c.ticketRun(c.worker.id, "State note promise");
    const worker = await c.mcp(runId, c.worker.id);
    const before = await stateOf(c, ticketId);

    const blocked = await worker.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "blocked", summary: STATE_PROMISE, blocked_until: new Date(Date.now() + 3_600_000).toISOString(), blocked_reason: "waiting for the check" } });
    expect(blocked).toMatchObject({ isError: true });
    expect(textOf(blocked)).toMatch(/promises later work/);
    expect(textOf(blocked)).toMatch(/followUps/);
    expect(textOf(blocked)).toMatch(/create_ticket/);
    expect(await stateOf(c, ticketId)).toBe(before);

    const review = await worker.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "review", summary: STATE_PROMISE } });
    expect(review).toMatchObject({ isError: true });
    expect(textOf(review)).toMatch(/promises later work/);
    expect(await stateOf(c, ticketId)).toBe(before);

    await c.db.update(tickets).set({ noCode: true }).where(eq(tickets.id, ticketId));
    const done = await worker.callTool({ name: "set_ticket_state", arguments: { ticketId, state: "done", summary: STATE_PROMISE } });
    expect(done).toMatchObject({ isError: true });
    expect(textOf(done)).toMatch(/promises later work/);
    expect(await stateOf(c, ticketId)).toBe(before);
    await worker.close();
  });

  it("lets a promise through when the note names a ticket, the move carries followUps, or the run created a ticket", async () => {
    const c = (ctx = await setup());
    // Names an existing ticket of this company.
    const named = await c.ticketRun(c.worker.id, "Name a ticket");
    const namedClient = await c.mcp(named.runId, c.worker.id);
    const [own] = await c.db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, named.ticketId));
    const movedNamed = await namedClient.callTool({ name: "set_ticket_state", arguments: { ticketId: named.ticketId, state: "review", summary: `Tests pass. I'll make sure BOS-${own!.number} gets a follow-up.` } });
    expect(textOf(movedNamed)).toContain(`Ticket ${named.ticketId} is now review.`);
    await namedClient.close();

    // The move carries followUps.
    const worker2 = await newAgent(c, "Engineer Two");
    const withFollowUp = await c.ticketRun(worker2.id, "Carry a follow-up");
    const followUpClient = await c.mcp(withFollowUp.runId, worker2.id);
    const movedFollowUp = await followUpClient.callTool({ name: "set_ticket_state", arguments: { ticketId: withFollowUp.ticketId, state: "review", summary: STATE_PROMISE, followUps: [{ title: "Clean-up size follow-up", assignee: "CEO", why: "The clean-up size needs its own check." }] } });
    expect(textOf(movedFollowUp)).toContain(`Ticket ${withFollowUp.ticketId} is now review.`);
    expect(textOf(movedFollowUp)).toMatch(/Boss Man opened the follow-up/);
    await followUpClient.close();

    // The run created a ticket.
    const worker3 = await newAgent(c, "Engineer Three");
    const made = await c.ticketRun(worker3.id, "Make a ticket in the run");
    const madeClient = await c.mcp(made.runId, worker3.id);
    expect(textOf(await madeClient.callTool({ name: "create_ticket", arguments: { size: 2, title: "Tidy the shed shelves", body: "A follow-up from the state note." } }))).toMatch(/^Created /);
    const movedMade = await madeClient.callTool({ name: "set_ticket_state", arguments: { ticketId: made.ticketId, state: "review", summary: STATE_PROMISE } });
    expect(textOf(movedMade)).toContain(`Ticket ${made.ticketId} is now review.`);
    await madeClient.close();
  });
});

describe("a CEO chat reply that promises later work (BOS-3550)", () => {
  const chatRun = async (c: Awaited<ReturnType<typeof setup>>) => {
    await c.req("POST", `/api/companies/${c.company.id}/chat`, { text: "What is the state of the merge wait?" });
    await c.scheduler.tick();
    return c.starts().at(-1)!;
  };
  const replyOf = async (c: Awaited<ReturnType<typeof setup>>) => ((await c.req("GET", `/api/companies/${c.company.id}/chat`)).json() as { items: Array<{ role: string; text: string }> }).items.filter((m) => m.role === "assistant").at(-1)?.text ?? "";

  it("gets a note under it when no ticket was made in the run or named, and none when one was", async () => {
    const c = (ctx = await setup());
    const first = await chatRun(c);
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "agent_message", text: "It is being worked on. I'll make sure a follow-up gets raised for the wait." } });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: "end_turn", error: null });
    await c.settle(async () => (await replyOf(c)) !== "");
    const noted = await replyOf(c);
    expect(noted).toContain("I'll make sure a follow-up gets raised for the wait.");
    expect(noted).toContain("Boss Man check: this reply promises later work");

    const second = await chatRun(c);
    const ceo = await c.mcp(second.runId, c.ceo.id);
    expect(textOf(await ceo.callTool({ name: "create_ticket", arguments: { size: 2, title:"Merge wait follow-up", body: "A follow-up for the merge wait." } }))).toMatch(/^Created /);
    await ceo.close();
    await c.emit({ type: "run.update", runId: second.runId, update: { kind: "agent_message", text: "Filed it. I'll make sure the merge wait follow-up gets a plan." } });
    await c.emit({ type: "run.ended", runId: second.runId, stopReason: "end_turn", error: null });
    await c.settle(async () => (await replyOf(c)).includes("merge wait follow-up"));
    expect(await replyOf(c)).not.toContain("Boss Man check: this reply promises later work");
  });

  // BOS-3565: the reason is written out, not imported, so on main this fails on the missing wake and not on a missing export.
  const promiseWakes = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(wakes).where(and(eq(wakes.agentId, c.ceo.id), eq(wakes.reason, "unbacked promise")));
  const SENTENCE = "I'll make sure a follow-up gets raised for the wait.";

  it("wakes the CEO once with the promise sentence, and the run that starts reads it (BOS-3565)", async () => {
    const c = (ctx = await setup());
    const first = await chatRun(c);
    // A run that replies twice, both promising, still wakes the CEO once.
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "agent_message", text: `It is being worked on. ${SENTENCE}` } });
    await c.settle(async () => (await replyOf(c)) !== "");
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "agent_message", text: `Still going. ${SENTENCE}` } });
    await c.settle(async () => (await replyOf(c)).includes("Still going"));
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: "end_turn", error: null });

    const rows = await promiseWakes(c);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.note).toContain(SENTENCE);
    expect(rows[0]!.note).toContain("create_ticket");
    expect(rows[0]!.causedByRunId).toBe(first.runId);
    expect(WAKE_CLASS["unbacked promise"]).toBe("waiting");
    // The reply says the CEO was woken, and still opens with the BOS-3550 words.
    const reply = await replyOf(c);
    expect(reply).toContain("Boss Man check: this reply promises later work");
    expect(reply).toContain("Boss Man has woken the CEO to file the ticket.");

    // The CEO's next run reads the sentence.
    await c.scheduler.tick();
    const woken = c.starts().at(-1)!;
    expect(woken.runId).not.toBe(first.runId);
    expect(woken.prompt).toContain(SENTENCE);
  });

  it("does not wake the CEO when the run made a ticket or the reply names one, or for a reply that promises nothing (BOS-3565)", async () => {
    const c = (ctx = await setup());
    const first = await chatRun(c);
    const ceo = await c.mcp(first.runId, c.ceo.id);
    expect(textOf(await ceo.callTool({ name: "create_ticket", arguments: { size: 2, title: "Merge wait follow-up", body: "A follow-up for the merge wait." } }))).toMatch(/^Created /);
    await ceo.close();
    await c.emit({ type: "run.update", runId: first.runId, update: { kind: "agent_message", text: `Filed it. ${SENTENCE}` } });
    await c.emit({ type: "run.ended", runId: first.runId, stopReason: "end_turn", error: null });
    await c.settle(async () => (await replyOf(c)).includes("Filed it"));

    const second = await chatRun(c);
    await c.emit({ type: "run.update", runId: second.runId, update: { kind: "agent_message", text: "The merge wait is cleared and nothing is left to do." } });
    await c.emit({ type: "run.ended", runId: second.runId, stopReason: "end_turn", error: null });
    await c.settle(async () => (await replyOf(c)).includes("nothing is left to do"));
    expect(await promiseWakes(c)).toHaveLength(0);
  });
});
