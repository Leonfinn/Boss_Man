// BOS-1193 (DR-054): a card the owner sees has been checked. Boss Man closes a dead card by itself (one ordered validity
// table). BOS-3682: events no longer put any other card into "being re-checked" or wake its author. BOS-3984: the re-check
// itself is gone; a card left in one from before is an ordinary open card, and a migration clears its marks.
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runners, runs, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { closeInvalidCards } from "../src/services/card-validity.js";
import { ownerActed } from "../src/services/stale-requests.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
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
  const ticket = async (title: string) => (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id })).json() as { id: string };
  return { ...built, db, close, company, ceo, worker, mcp, clients, ticket, req, project };
}
type S = Awaited<ReturnType<typeof setup>>;

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const cardOf = async (c: S, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
const ask = (c: S, question: string, ticketId?: string, extra: Record<string, unknown> = {}) =>
  c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question, options: ["Yes", "No"], recommended: "Yes", ...(ticketId ? { blocksTicketId: ticketId } : {}), triedFirst: "Looked", ...extra });
const plan = (c: S, ticketId: string, text = "the plan") => c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: `Plan: ${text}`, options: ["Approve plan", "Keep planning"], recommended: "Approve plan", blocksTicketId: ticketId, triedFirst: "Investigated", plan: text });
/** An ExitPlanMode-shaped plan card (kind approval, type permission) whose run is alive or ended. */
async function exitPlanCard(c: S, ticketId: string, runEnded: boolean) {
  const runId = randomUUID();
  const [tk] = await c.db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, ticketId));
  await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId, startedAt: new Date(Date.now() - 3_600_000), ...(runEnded ? { endedAt: new Date() } : {}) });
  const [d] = await c.db.insert(decisions).values({
    companyId: c.company.id, kind: "approval", question: `Approve Engineer's plan for "${tk!.title}"?`, options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", raisedByAgentId: c.worker.id,
    context: { type: "permission", runnerId: randomUUID(), runId, requestId: randomUUID(), plan: true, ticketId, planText: "x" },
  }).returning();
  return d!;
}

const planModeText = (planText: string) => `For the owner: Limit checks now hold up under a burst. You will notice fewer slow moments and nothing else.\n\nOutcome: When this works, the owner sees fewer slow moments.\n\nDesign A (chosen): sliding window.\nDesign B (rejected): fixed bucket.\n\n${planText}`;
async function liveRun(c: S, ticketId: string) {
  const runId = randomUUID();
  await c.db.insert(runs).values({ id: runId, companyId: c.company.id, agentId: c.worker.id, ticketId, startedAt: new Date() });
  return runId;
}
/** Sends a plan through ExitPlanMode. Returns the request's id. */
async function sendPlan(c: S, runId: string, planText: string) {
  const requestId = randomUUID();
  await c.decisions.onPermissionRequest({ id: randomUUID(), companyId: c.company.id }, { type: "run.permission_request", runId, requestId, title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once", "reject_once"], detail: planModeText(planText) } as never);
  return requestId;
}
/** A connected runner, whose plan requests are stored as runner events, as a reconnect replays them. */
async function plugRunner(c: S) {
  const { runnerId } = (await c.req("POST", `/api/companies/${c.company.id}/runner`)).json() as { runnerId: string };
  const [runner] = await c.db.select().from(runners).where(eq(runners.id, runnerId));
  c.runners.connect(runnerId, () => true, []);
  let seq = 0;
  const send = async (runId: string, planText: string) => {
    const requestId = randomUUID();
    await c.runners.ingest(runner!, { seq: ++seq, at: new Date().toISOString(), event: { type: "run.permission_request", runId, requestId, title: "Approve Plan", kind: "switch_mode", rawInput: {}, optionKinds: ["allow_once", "reject_once"], detail: planModeText(planText) } });
    return requestId;
  };
  return { runner: runner!, send };
}
// BOS-1247: Claude's plan-mode card (ExitPlanMode, a permission card carrying the plan) is the path most agents use.
async function planModeCard(c: S, ticketId: string, planText: string, runId?: string) {
  const requestId = await sendPlan(c, runId ?? (await liveRun(c, ticketId)), planText);
  const [card] = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `permission:${requestId}`));
  return card!;
}
const planCards = async (c: S, ticketId: string) => (await c.db.select().from(decisions).where(sql`${decisions.context}->>'ticketId' = ${ticketId} and ${decisions.context}->>'plan' = 'true'`).orderBy(decisions.createdAt));
const ticketRow = async (c: S, id: string) => (await c.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;

describe("one plan, one open card (BOS-4818)", () => {
  it("the same plan sent again through ExitPlanMode keeps the open card, and its answer goes to the request that waits now", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Sent twice");
    const first = await planModeCard(c, tk.id, "the plan");
    const runId = await liveRun(c, tk.id);
    const requestId = await sendPlan(c, runId, "the plan");
    const cards = await planCards(c, tk.id);
    expect(cards.map((d) => [d.id, d.status])).toEqual([[first.id, "open"]]);
    expect(cards[0]!.dedupeKey).toBe(`permission:${requestId}`);
    expect(cards[0]!.context).toMatchObject({ runId, requestId });
    expect((await ticketRow(c, tk.id)).systemState).toBe("blocked");
  });

  it("a card the ladder handed to the owner is still the one a resent plan keeps", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Handed up");
    const first = await planModeCard(c, tk.id, "the plan");
    expect(first.tier).toBe("ceo");
    const context = first.context as { ladder: object };
    await c.db.update(decisions).set({ tier: "owner", context: { ...context, ladder: { ...context.ladder, rung: "owner" } } as never }).where(eq(decisions.id, first.id));
    await sendPlan(c, await liveRun(c, tk.id), "the plan");
    expect((await planCards(c, tk.id)).map((d) => [d.id, d.status, d.tier])).toEqual([[first.id, "open", "owner"]]);
  });

  it("a reconnecting runner never brings back a plan that a newer one replaced", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Reconnected");
    const r = await plugRunner(c);
    const oldRun = await liveRun(c, tk.id);
    const older = await r.send(oldRun, "older");
    await r.send(await liveRun(c, tk.id), "newer");
    const before = (await planCards(c, tk.id)).map((d) => [d.id, d.status]);
    await c.decisions.resume(r.runner, [{ runId: oldRun, requestId: older }]);
    expect((await planCards(c, tk.id)).map((d) => [d.id, d.status])).toEqual(before);
    expect((await ticketRow(c, tk.id)).plan).toBe(planModeText("newer"));
  });

  it("nor does it move a resent plan's card back to an earlier request, or raise it again once replaced", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Moved then replaced");
    const r = await plugRunner(c);
    const run0 = await liveRun(c, tk.id);
    const run1 = await liveRun(c, tk.id);
    const r0 = await r.send(run0, "same");
    const r1 = await r.send(run1, "same");
    const both = [{ runId: run0, requestId: r0 }, { runId: run1, requestId: r1 }];
    await c.decisions.resume(r.runner, both);
    expect((await planCards(c, tk.id)).map((d) => d.dedupeKey)).toEqual([`permission:${r1}`]);
    await r.send(await liveRun(c, tk.id), "changed");
    const before = (await planCards(c, tk.id)).map((d) => [d.id, d.status]);
    await c.decisions.resume(r.runner, both);
    expect((await planCards(c, tk.id)).map((d) => [d.id, d.status])).toEqual(before);
    expect((await ticketRow(c, tk.id)).plan).toBe(planModeText("changed"));
  });

  it("an answer that can't reach the runner doesn't say a plan will be refused", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Runner away");
    const card = await exitPlanCard(c, tk.id, false);
    await c.decisions.answer(card.id, "Approve plan");
    const [told] = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `undelivered:${card.id}`));
    expect(told!.question).toContain("your answer still counts");
    expect(told!.question).not.toContain("refused");
  });

  it("the same plan submitted again keeps the open card", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Submitted twice");
    const first = await plan(c, tk.id, "the plan");
    const again = await plan(c, tk.id, "the plan");
    expect(again.id).toBe(first.id);
    expect((await planCards(c, tk.id)).map((d) => d.status)).toEqual(["open"]);
  });

  it("a changed plan closes every older open plan card, also one from the same run while it is going", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Revised");
    const submitted = await plan(c, tk.id, "submitted");
    const runId = await liveRun(c, tk.id);
    const first = await planModeCard(c, tk.id, "first", runId);
    const second = await planModeCard(c, tk.id, "second", runId);
    expect((await planCards(c, tk.id)).filter((d) => d.status === "open").map((d) => d.id)).toEqual([second.id]);
    expect((await cardOf(c, submitted.id)).status).toBe("withdrawn");
    expect((await cardOf(c, first.id)).status).toBe("withdrawn");
  });

  it("approving the card hours after its run ended saves that plan as the approved one and wakes the agent", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Approved later");
    const runId = await liveRun(c, tk.id);
    const card = await planModeCard(c, tk.id, "the plan", runId);
    const hoursAgo = new Date(Date.now() - 9 * 3_600_000);
    await c.db.update(runs).set({ startedAt: hoursAgo, endedAt: hoursAgo }).where(eq(runs.id, runId));
    await c.db.update(decisions).set({ createdAt: hoursAgo }).where(eq(decisions.id, card.id));
    await c.db.delete(wakes);
    await c.decisions.answer(card.id, "Approve plan");
    const after = await ticketRow(c, tk.id);
    expect(after.planApprovedAt).not.toBeNull();
    expect(after.plan).toBe(planModeText("the plan"));
    expect(await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.worker.id), eq(wakes.ticketId, tk.id)))).not.toEqual([]);
  });

  it("an older plan card answered after a newer plan never becomes the approved plan", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Stale answer");
    const runId = await liveRun(c, tk.id);
    const older = await planModeCard(c, tk.id, "older", runId);
    await planModeCard(c, tk.id, "newer", runId);
    // A closed card takes no answer.
    expect(await c.decisions.answer(older.id, "Approve plan")).toBeNull();
    const after = await ticketRow(c, tk.id);
    expect(after.planApprovedAt).toBeNull();
    expect(after.plan).toBe(planModeText("newer"));
  });

  it("an older plan card that was left open, on the CEO's ladder too, is closed instead of taking the answer", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Left open");
    const runId = await liveRun(c, tk.id);
    const older = await planModeCard(c, tk.id, "older", runId);
    const newer = await planModeCard(c, tk.id, "newer", runId);
    // As if closing it had failed when the newer plan arrived.
    await c.db.update(decisions).set({ status: "open", answeredAt: null }).where(eq(decisions.id, older.id));
    const ladder = { rung: "ceo", since: new Date().toISOString(), minutes: 5, ticketId: tk.id, about: [], hops: [] };
    for (const context of [older.context as object, { ...(older.context as object), ladder }]) {
      await c.db.update(decisions).set({ status: "open", answeredAt: null, context: context as never }).where(eq(decisions.id, older.id));
      await expect(c.decisions.answer(older.id, "Approve plan")).rejects.toThrow(`superseded by ${newer.id}`);
    }
    const after = await ticketRow(c, tk.id);
    expect(after.planApprovedAt).toBeNull();
    expect(after.plan).toBe(planModeText("newer"));
  });
});

describe("the validity table closes a dead card by itself (BOS-1193)", () => {
  it("closes a plan card whose ticket is already in review, but not a live-run one, and records the reason", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Built already");
    const ended = await exitPlanCard(c, t.id, true);
    const live = await exitPlanCard(c, t.id, false);
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    expect(await closeInvalidCards(c.db)).toBe(1);
    const closed = await cardOf(c, ended.id);
    expect(closed.status).toBe("withdrawn");
    expect(closed.answer).toBeNull(); // never an answer
    expect((closed.context as { withdrawn: { by: string; note: string } }).withdrawn).toMatchObject({ by: "system", note: expect.stringMatching(/work already built/) });
    expect((await cardOf(c, live.id)).status).toBe("open"); // the run is waiting on it
  });

  it("closes a card whose ticket is done or merged, and frees the ticket it held", async () => {
    const c = (ctx = await setup());
    const done = await c.ticket("Finished");
    const merged = await c.ticket("Merged");
    const q1 = await ask(c, "Which colour for the footer?", done.id);
    const q2 = await ask(c, "Is the second approach fine?", merged.id);
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, done.id));
    await c.db.update(tickets).set({ mergeCommit: "a".repeat(40) }).where(eq(tickets.id, merged.id));
    expect(await closeInvalidCards(c.db)).toBe(2);
    expect((await cardOf(c, q1.id)).status).toBe("withdrawn");
    expect((await cardOf(c, q2.id)).context).toMatchObject({ withdrawn: { by: "system", note: expect.stringMatching(/is merged/) } });
  });

  it("leaves a card that checks a merged ticket's after-merge criterion alone", async () => {
    const c = (ctx = await setup());
    const t = await ask(c, "Did the live check pass?", undefined, { criterionIndexes: [0], optionVerdicts: { Yes: "pass", No: "fail" } });
    const tk = await c.ticket("Merged");
    await c.db.update(decisions).set({ context: { ...(await cardOf(c, t.id)).context as object, ticketId: tk.id } }).where(eq(decisions.id, t.id));
    await c.db.update(tickets).set({ mergeCommit: "b".repeat(40) }).where(eq(tickets.id, tk.id));
    expect(await closeInvalidCards(c.db)).toBe(0);
  });

  it("closes a plan card whose plan was approved on another card, and never touches that approval (BOS-371)", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Approved elsewhere");
    const card = await plan(c, t.id);
    const approvedAt = new Date(Date.now() + 1000);
    await c.db.update(tickets).set({ planApprovedAt: approvedAt }).where(eq(tickets.id, t.id));
    expect(await closeInvalidCards(c.db)).toBe(1);
    expect((await cardOf(c, card.id)).context).toMatchObject({ withdrawn: { note: expect.stringMatching(/already approved on another card/) } });
    const [after] = await c.db.select({ at: tickets.planApprovedAt }).from(tickets).where(eq(tickets.id, t.id));
    expect(after!.at?.getTime()).toBe(approvedAt.getTime());
  });

  it("closes the older of two plan cards from different authors, the old rule only knew one author per ticket", async () => {
    const c = (ctx = await setup());
    const t = await ask(c, "x"); // a throwaway card so the company has a decision
    void t;
    const tk = await c.ticket("Reassigned");
    const older = await plan(c, tk.id, "first");
    const newer = await c.decisions.raise({ companyId: c.company.id, agentId: c.ceo.id, question: "Plan: second", options: ["Approve plan", "Keep planning"], recommended: "Approve plan", blocksTicketId: tk.id, triedFirst: "Investigated", plan: "second" });
    // BOS-1219: the note names the replacing card and the author of the newer plan.
    expect((await cardOf(c, older.id)).context).toMatchObject({ withdrawn: { note: expect.stringMatching(new RegExp(`^Superseded by card ${newer.id} \\(newer plan from [^,]+, \\d{4}-`)) } });
    // The same facts as fields, so a screen can say "by a newer plan from <name>" without printing the id.
    expect((await cardOf(c, older.id)).context).toMatchObject({ withdrawn: { newer: { id: newer.id, author: expect.any(String), at: expect.stringMatching(/^\d{4}-/) } } });
  });

  it("BOS-1219: a new plan on an approved ticket says it amends the approved plan, and the approval stays", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Amended");
    const approvedAt = new Date(Date.now() - 60_000);
    await c.db.update(tickets).set({ planApprovedAt: approvedAt, plan: "first" }).where(eq(tickets.id, tk.id));
    const amend = await plan(c, tk.id, "second");
    expect((await cardOf(c, amend.id)).question).toContain(`This amends the approved plan of ${approvedAt.toISOString()}`);
    const [after] = await c.db.select({ at: tickets.planApprovedAt, plan: tickets.plan }).from(tickets).where(eq(tickets.id, tk.id));
    expect(after!.at?.getTime()).toBe(approvedAt.getTime());
    expect(after!.plan).toBe("first"); // the approved plan text is not replaced
    // a first plan carries no such line
    const fresh = await c.ticket("First plan");
    expect((await cardOf(c, (await plan(c, fresh.id)).id)).question).not.toContain("amends");
  });

  it("BOS-1247: a plan-mode card on an approved ticket says it amends the approved plan, and the approval and plan text stay", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Amended by plan mode");
    const approvedAt = new Date(Date.now() - 60_000);
    await c.db.update(tickets).set({ planApprovedAt: approvedAt, plan: "first" }).where(eq(tickets.id, tk.id));
    const card = await planModeCard(c, tk.id, "second");
    expect((card.context as { plan?: boolean }).plan).toBe(true); // it is the plan-mode card, not a submitted plan
    expect(card.question).toContain(`This amends the approved plan of ${approvedAt.toISOString()}`);
    const [after] = await c.db.select({ at: tickets.planApprovedAt, plan: tickets.plan }).from(tickets).where(eq(tickets.id, tk.id));
    expect(after!.at?.getTime()).toBe(approvedAt.getTime());
    expect(after!.plan).toBe("first");
  });

  it("BOS-1247: a plan-mode card on a ticket with no approved plan has no amend line", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("First plan by plan mode");
    const card = await planModeCard(c, tk.id, "first");
    expect((card.context as { plan?: boolean }).plan).toBe(true);
    expect(card.question).not.toContain("amends");
  });

  it("BOS-1219: the owner's open 'Ask the CEO' request moves to the newer plan card", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Advice moves");
    const older = await plan(c, tk.id, "first");
    const advice = { state: "asking", askedAt: new Date().toISOString(), note: "Why this order?" };
    await c.db.update(decisions).set({ context: { ...((await cardOf(c, older.id)).context as object), advice } }).where(eq(decisions.id, older.id));
    const newer = await plan(c, tk.id, "second");
    expect((await cardOf(c, older.id)).status).toBe("withdrawn");
    expect((await cardOf(c, newer.id)).context).toMatchObject({ advice });
  });

  it("BOS-1219: a card of another kind on the ticket is left alone, and an already-answered plan card is not touched", async () => {
    const c = (ctx = await setup());
    const tk = await c.ticket("Only plans");
    const q = await ask(c, "Which colour for the footer?", tk.id);
    const answered = await plan(c, tk.id, "first");
    await c.db.update(decisions).set({ status: "answered", answer: "Keep planning", answeredAt: new Date() }).where(eq(decisions.id, answered.id));
    await plan(c, tk.id, "second");
    expect((await cardOf(c, q.id)).status).toBe("open");
    expect((await cardOf(c, answered.id)).status).toBe("answered");
  });
});

describe("question cards: replaced only when asked, or repeated (BOS-1193)", () => {
  it("keeps two different questions from one agent on one ticket, and supersedes a repeated one", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Two questions");
    const a = await ask(c, "Which colour should the footer be?", t.id);
    const b = await ask(c, "Should we also move the sign-up button to the header?", t.id);
    expect((await cardOf(c, a.id)).status).toBe("open");
    expect((await cardOf(c, b.id)).status).toBe("open");
    const again = await ask(c, "Which colour should the footer be?", t.id);
    expect((await cardOf(c, a.id)).context).toMatchObject({ withdrawn: { by: "system", note: `superseded by ${again.id}` } });
    expect((await cardOf(c, b.id)).status).toBe("open");
  });

  it("raise_decision replaces closes the old card as superseded in the same call; another agent's card is refused", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Corrected");
    const old = await ask(c, "Shall I wait for the build?", t.id);
    const mcp = await c.mcp(c.worker.id);
    const r = await mcp.callTool({ name: "raise_decision", arguments: { replaces: old.id, question: "Shall I wait for the new build?", options: ["Wait", "Go"], recommended: "Wait", recommendedWhy: "waiting keeps the current state while the answer is given", triedFirst: "Checked the live state", blocksTicketId: t.id } });
    expect(isError(r)).toBe(false);
    const newId = /Decision ([0-9a-f-]{36})/.exec(textOf(r))![1]!;
    expect((await cardOf(c, old.id)).context).toMatchObject({ withdrawn: { by: "system", note: `superseded by ${newId}` } });
    expect((await cardOf(c, newId)).status).toBe("open");
    // someone else's card
    const ceoOwn = await c.decisions.raise({ companyId: c.company.id, agentId: c.ceo.id, question: "The CEO's own question", options: ["A", "B"], recommended: "A", triedFirst: "Looked" });
    const bad = await mcp.callTool({ name: "raise_decision", arguments: { replaces: ceoOwn.id, question: "Take over that question", options: ["A", "B"], recommended: "A", recommendedWhy: "this is the first option", triedFirst: "Looked" } });
    expect(isError(bad)).toBe(true);
    expect((await cardOf(c, ceoOwn.id)).status).toBe("open");
  });

  // BOS-3183: one corrected card closes every earlier version. The old schema took a single id and refused a list.
  it("raise_decision replaces takes a list: each old card closes as superseded, and one wrong id closes none", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Reworded twice");
    const a = await ask(c, "Shall I wait for the build?", t.id);
    const b = await ask(c, "Is it fine to hold for the build?", t.id, { options: ["Hold", "Go"], recommended: "Hold" });
    const other = await c.ticket("Another ticket");
    const unrelated = await ask(c, "Which colour for the footer?", other.id);
    const mcp = await c.mcp(c.worker.id);
    const args = { question: "Shall I wait for the new build?", options: ["Wait", "Go"], recommended: "Wait", recommendedWhy: "waiting keeps the current state while the answer is given", triedFirst: "Checked the live state", blocksTicketId: t.id };
    // A list with a card nobody can find changes nothing.
    const bad = await mcp.callTool({ name: "raise_decision", arguments: { ...args, replaces: [a.id, b.id, randomUUID()] } });
    expect(isError(bad)).toBe(true);
    expect(textOf(bad)).toMatch(/replaces: no open card with ID/);
    expect((await cardOf(c, a.id)).status).toBe("open");
    expect((await cardOf(c, b.id)).status).toBe("open");
    const r = await mcp.callTool({ name: "raise_decision", arguments: { ...args, replaces: [a.id, b.id.slice(0, 8), a.id] } });
    expect(isError(r), textOf(r)).toBe(false);
    const newId = /Decision ([0-9a-f-]{36})/.exec(textOf(r))![1]!;
    for (const id of [a.id, b.id]) expect((await cardOf(c, id)).context).toMatchObject({ withdrawn: { by: "system", note: `superseded by ${newId}` } });
    expect((await cardOf(c, newId)).status).toBe("open");
    expect((await cardOf(c, unrelated.id)).status).toBe("open");
  });

  it("raise_decision replaces: a list may not reach another agent's card, name a plan card, or run past 10", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Reworded twice");
    const mine = await ask(c, "Shall I wait for the build?", t.id);
    const ceoOwn = await c.decisions.raise({ companyId: c.company.id, agentId: c.ceo.id, question: "The CEO's own question", options: ["A", "B"], recommended: "A", triedFirst: "Looked" });
    const mcp = await c.mcp(c.worker.id);
    const args = { question: "Shall I wait for the new build?", options: ["Wait", "Go"], recommended: "Wait", recommendedWhy: "waiting keeps the current state while the answer is given", triedFirst: "Checked the live state", blocksTicketId: t.id };
    const foreign = await mcp.callTool({ name: "raise_decision", arguments: { ...args, replaces: [mine.id, ceoOwn.id] } });
    expect(isError(foreign)).toBe(true);
    expect(textOf(foreign)).toMatch(/you can only replace a card you raised/);
    const many = await mcp.callTool({ name: "raise_decision", arguments: { ...args, replaces: Array.from({ length: 11 }, () => mine.id) } });
    expect(isError(many)).toBe(true);
    expect((await cardOf(c, mine.id)).status).toBe("open");
    expect((await cardOf(c, ceoOwn.id)).status).toBe("open");
  });
});

// BOS-3050 (F1): a ticket a card Boss Man closed by itself frees gets the "unblocked" wake its "Starts when …" note promises.
describe("a ticket freed by a card Boss Man closes is woken (BOS-3050)", () => {
  const unblockedWakes = async (c: S, ticketId: string) => (await c.db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.reason, "unblocked"))));
  it("a replaced card that held the ticket: Ready, with one unblocked wake for the assignee", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Waiting on a card");
    const old = await ask(c, "Shall I wait for the build?", t.id);
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, t.id));
    const mcp = await c.mcp(c.worker.id);
    // The new card holds no ticket, so closing the old one frees it.
    const r = await mcp.callTool({ name: "raise_decision", arguments: { replaces: old.id, question: "Shall I wait for the new build?", options: ["Wait", "Go"], recommended: "Wait", recommendedWhy: "waiting keeps the current state while the answer is given", triedFirst: "Checked the live state" } });
    expect(isError(r)).toBe(false);
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row!.systemState).toBe("ready");
    expect(row!.stateNote).toMatch(/Starts when Engineer has a free slot/);
    const woken = await unblockedWakes(c, t.id);
    expect(woken).toHaveLength(1);
    expect(woken[0]!.agentId).toBe(c.worker.id);
  });
  it("an answer to a card that turned out dead closes it and wakes the ticket it freed", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Merged meanwhile");
    const card = await ask(c, "Which colour for the footer?", t.id);
    await c.db.update(tickets).set({ systemState: "blocked", mergeCommit: "a".repeat(40) }).where(eq(tickets.id, t.id));
    await expect(c.decisions.answer(card.id, "Yes")).rejects.toThrow(/no longer valid/);
    expect((await cardOf(c, card.id)).status).toBe("withdrawn");
    const [row] = await c.db.select().from(tickets).where(eq(tickets.id, t.id));
    expect(row!.systemState).toBe("ready");
    expect(await unblockedWakes(c, t.id)).toHaveLength(1);
  });
});

/**
 * BOS-3682: no event puts a card into a re-check any more. A card left in one from before the change is made here by hand,
 * the way the old flagging left it, to show it is now an ordinary open card (BOS-3984).
 */
const leftInRecheck = (c: S, id: string, stage: "author" | "ceo" | "lapsed" = "author", at = new Date()) =>
  c.db.update(decisions).set({ staleAt: at, staleReason: "the owner wrote on this ticket", recheckStage: stage, recheckStageAt: at }).where(eq(decisions.id, id));
const oldCardWakes = async (c: S) => c.db.select().from(wakes).where(eq(wakes.reason, "checking an old card"));

describe("no more re-checks on events (BOS-3682)", () => {
  it("an owner action leaves the card on the owner's list as it was, and books no re-read wake", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Pick a colour");
    const card = await ask(c, "Which colour for the footer?", t.id);
    const planCard = await plan(c, t.id, "the footer plan");
    await ownerActed(c.db, { companyId: c.company.id, ticketIds: [t.id], reason: "the owner wrote on this ticket", now: new Date() });
    await ownerActed(c.db, { companyId: c.company.id, ticketIds: [t.id], reason: "a ticket it is about merged", now: new Date() });
    for (const id of [card.id, planCard.id]) expect(await cardOf(c, id)).toMatchObject({ status: "open", staleAt: null, staleReason: null, recheckStage: null });
    const listed = ((await c.decisions.queue({ includeAll: true })) as unknown as Array<{ id: string; waiting?: string }>).find((d) => d.id === card.id);
    expect(listed?.waiting ?? "").not.toMatch(/re-checked/);
    expect(await oldCardWakes(c)).toEqual([]);
  });

  it("the sweep closes a card Boss Man can see is dead, and wakes nobody for it", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Already finished");
    const card = await ask(c, "Which colour for the footer?", t.id);
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    await ownerActed(c.db, { companyId: c.company.id, ticketIds: [t.id], reason: "a ticket it is about merged", now: new Date() });
    await closeInvalidCards(c.db);
    expect((await cardOf(c, card.id)).status).toBe("withdrawn");
    expect(await oldCardWakes(c)).toEqual([]);
  });
});

describe("a card left in a re-check from before BOS-3682 is an ordinary open card (BOS-3984)", () => {
  type Row = { id: string; waiting?: string; options: string[]; recommendedOption: string | null };
  const listedRow = async (c: S, id: string) => ((await c.decisions.queue({ includeAll: true })) as unknown as Row[]).find((d) => d.id === id);

  it.each(["author", "ceo", "lapsed"] as const)("stage %s: open and unanswered on the owner's list, with its options, counted, shown on the Board, and answerable", async (stage) => {
    const c = (ctx = await setup());
    const t = await c.ticket("Pick a colour");
    const card = await ask(c, "Which colour for the footer?", t.id);
    await leftInRecheck(c, card.id, stage);
    const row = await listedRow(c, card.id);
    expect(row).toMatchObject({ options: ["Yes", "No"], recommendedOption: "Yes" });
    expect(row!.waiting).toBeUndefined();
    expect(JSON.stringify(row)).not.toMatch(/re-checked/i);
    expect(await cardOf(c, card.id)).toMatchObject({ status: "open", answer: null });
    expect((await c.req("GET", "/api/decisions/tally")).json()).toMatchObject({ open: 1, waiting: 0 });
    // The Board asks the owner for the answer and links to this card.
    const board = JSON.stringify((await c.req("GET", `/api/projects/${c.project.id}/board`)).json());
    expect(board).toContain('"ownerQuestion":"Which colour');
    expect(board).toContain(`"ownerQuestionId":"${card.id}"`);
    expect(board).not.toContain("recheckingBy");
    await c.decisions.answer(card.id, "No");
    expect(await cardOf(c, card.id)).toMatchObject({ status: "answered", answer: "No" });
  });

  it("the author's confirm and the CEO's recheck actions are gone, and the author can still withdraw the card", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Pick a colour");
    const card = await ask(c, "Which colour for the footer?", t.id);
    await leftInRecheck(c, card.id);
    const mcp = await c.mcp(c.worker.id);
    const ceo = await c.mcp(c.ceo.id);
    // The SDK answers an unknown enum value with an error result (or, in some versions, a rejected call): both are a refusal.
    const refused = async (call: Promise<unknown>) => call.then(isError, () => true);
    expect(await refused(mcp.callTool({ name: "withdraw_decision", arguments: { decisionId: card.id, action: "confirm", checked: "Read the ticket; the colour is still undecided." } }))).toBe(true);
    expect(await refused(ceo.callTool({ name: "decisions", arguments: { action: "recheck", id: card.id, note: "Checked the ticket and answers; still open." } }))).toBe(true);
    expect((await cardOf(c, card.id)).status).toBe("open");
    expect(isError(await mcp.callTool({ name: "withdraw_decision", arguments: { decisionId: card.id, reason: "The owner picked the colour on the ticket, so this is no longer needed.", replacedBy: "none" } }))).toBe(false);
    expect((await cardOf(c, card.id)).status).toBe("withdrawn");
  });

  it("the migration clears the marks of cards in a re-check, touches nothing else on them, and leaves every other card alone", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Pick a colour");
    const left = await Promise.all((["author", "ceo", "lapsed"] as const).map(async (stage, i) => {
      const card = await ask(c, `Which colour for part ${i} of the page?`, t.id);
      await leftInRecheck(c, card.id, stage);
      return card.id;
    }));
    const plain = await ask(c, "Which font for the headings?", t.id);
    const answered = await ask(c, "Which size for the logo?", t.id);
    await c.decisions.answer(answered.id, "No");
    // Flagged by a version older than re-checks: no stage, so it is not a card in a re-check.
    const legacy = await ask(c, "Which icon for the menu?", t.id);
    await c.db.update(decisions).set({ staleAt: new Date(), staleReason: "you replied" }).where(eq(decisions.id, legacy.id));

    const all = async () => new Map((await c.db.select().from(decisions)).map((d) => [d.id, d] as const));
    const before = await all();
    // By name, not number: the merge queue may renumber it.
    const dir = new URL("../drizzle/", import.meta.url);
    const file = readdirSync(dir).find((f) => f.endsWith("_clear_card_rechecks.sql"))!;
    const run = () => c.db.execute(sql.raw(readFileSync(new URL(file, dir), "utf8")));
    await run();
    const after = await all();
    expect(after.size).toBe(before.size);
    for (const [id, was] of before) {
      expect(after.get(id)).toEqual(left.includes(id) ? { ...was, staleAt: null, staleReason: null, recheckStage: null, recheckStageAt: null } : was);
    }
    for (const id of left) expect(after.get(id)).toMatchObject({ status: "open", answer: null, options: ["Yes", "No"] });
    expect(after.get(plain.id)!.status).toBe("open");
    // A second run finds nothing to change.
    await run();
    expect(await all()).toEqual(after);
  });
});

describe("who can withdraw a plan card (BOS-1193)", () => {
  it("the CEO can't withdraw a live-run plan card, nor an ended-run one that is neither stale nor a duplicate; the author can take back an ended-run one", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Plan");
    const live = await exitPlanCard(c, t.id, false);
    const ended = await exitPlanCard(c, t.id, true); // newer, so nothing supersedes it
    const ceo = await c.mcp(c.ceo.id);
    const refused = await ceo.callTool({ name: "decisions", arguments: { action: "withdraw", id: live.id, note: "This plan is a duplicate of another one." } });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/live run/);
    const worker = await c.mcp(c.worker.id);
    expect(isError(await worker.callTool({ name: "withdraw_decision", arguments: { decisionId: live.id } }))).toBe(true);
    // Not stale, not a duplicate: still the owner's.
    expect(isError(await ceo.callTool({ name: "decisions", arguments: { action: "withdraw", id: ended.id, note: "I would rather not see this one." } }))).toBe(true);
    expect((await cardOf(c, ended.id)).status).toBe("open");
    expect(isError(await worker.callTool({ name: "withdraw_decision", arguments: { decisionId: ended.id,reason: "Replaced by a better plan, so this older plan is no longer needed.", replacedBy: "none" } }))).toBe(false);
  });
});

describe("an owner answer racing a close leaves one outcome (BOS-1193)", () => {
  it("does not close or flag a card the owner has already answered", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Race");
    const card = await ask(c, "Which colour for the footer?", t.id);
    await c.decisions.answer(card.id, "Yes");
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t.id));
    expect(await closeInvalidCards(c.db)).toBe(0);
    expect((await cardOf(c, card.id)).status).toBe("answered");
  });
});
