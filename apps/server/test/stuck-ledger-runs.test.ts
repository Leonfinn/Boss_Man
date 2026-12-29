// DR-085 (BOS-3248): the run and wake kinds of the stuck-work ledger. Injected clock. Boss Man starts the work itself first
// (criterion 2): a fault reaches the CEO only when that start is refused, or does not happen, and it names which.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { INFINITE_MODEL_CHOICE } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { REPORT_TITLE, reportCardQuestion } from "./helpers/report-card.js";
import { openPglite } from "../src/db/client.js";
import { agents, checkJobs, companies, decisions, detectorTallies, expectations, notifications, ownerChatMessages, runs, settings, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { HELD_AGENT, HELD_ALL_COMPANIES, HELD_BACKGROUND, HELD_CHAT, HELD_COMPANY, HELD_REPLY, runLimitHoldKind } from "../src/services/fair-share.js";
import { APPROVED_PLAN_LINE, HELD_ASSIGNED_TICKET, HELD_CHECK_RESULT } from "../src/services/scheduler.js";
import { PLAN_APPROVED_NOTE } from "../src/services/stuck-ledger-runs.js";

let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function setup() {
  clock = new Date("2026-12-01T14:00:00Z");
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  await db.delete(wakes);
  const before = new Date(clock.getTime() - 24 * 3_600_000);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  const ticket = async (title: string, state: typeof tickets.$inferInsert.systemState, extra: Partial<typeof tickets.$inferInsert> = {}) => {
    const [t] = await db.insert(tickets).values({ companyId, projectId: project.id, title, systemState: state, assigneeAgentId: dev.id, stateChangedAt: before, lastActivityAt: before, ...extra }).returning();
    return t!;
  };
  const faultCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`));
  const faultCardsOf = (kind: string) => db.select().from(decisions).where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, sql`${decisions.context}->'fault'->>'kind' = ${kind}`));
  const wakesFor = (ticketId: string, reason: string) => db.select().from(wakes).where(and(eq(wakes.ticketId, ticketId), eq(wakes.reason, reason)));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;
  const endedRun = (ticketId: string, outcome: string, agentId = dev.id) => db.insert(runs).values({ companyId, agentId, ticketId, startedAt: new Date(clock.getTime() - 600_000), endedAt: clock, outcome }).returning();
  return { db, close, built, companyId, dev, ceo: ceo!, advance, ticket, faultCards, faultCardsOf, wakesFor, ladderOf, endedRun, req };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

it("the plan-approved note is the scheduler's own line", () => {
  expect(PLAN_APPROVED_NOTE).toBe(APPROVED_PLAN_LINE);
});

describe("plan-approved-no-run (criteria 1 and 2)", () => {
  async function approved(extra: Partial<typeof tickets.$inferInsert> = {}) {
    const t = await ctx.ticket("Approved plan", "ready", { planFirst: true, plan: "Do it", planApprovedAt: clock, ...extra });
    await ctx.built.ledger.pass();
    return t;
  }

  it("Boss Man starts the run itself at 15 minutes and raises no fault when it starts", async () => {
    const t = await approved();
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.wakesFor(t.id, "missed work")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const w = await ctx.wakesFor(t.id, "missed work");
    expect(w).toHaveLength(1);
    expect(w[0]!).toMatchObject({ agentId: ctx.dev.id, status: "queued" });
    expect(w[0]!.note).toContain(APPROVED_PLAN_LINE);
    expect(await ctx.faultCards()).toHaveLength(0);
    // The run starts inside the grace: still no fault, ever.
    ctx.advance(2);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: clock });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("the start does not happen within 5 minutes: one fault to the CEO that says Boss Man tried", async () => {
    await approved();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.question).toContain('"Approved plan"');
    expect(cards[0]!.question).toContain("woke the assignee to start the approved plan (Developer)");
    expect(cards[0]!.question).toContain("still has not happened");
  });

  it("the start is refused (the assignee is paused): one fault to the CEO at once, naming the refusal", async () => {
    await approved();
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("was refused: Developer is paused");
    expect((cards[0]!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault");
  });

  it("a fault that has waited 2 hours may reach the owner", async () => {
    await approved();
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    ctx.advance(125);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    expect((card!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault_owner");
  });

  it("a ticket in Watching, one that waits on another ticket, or one that already ran meets it", async () => {
    const a = await approved({ systemState: "watching" });
    const b = await ctx.ticket("Ran", "ready", { planFirst: true, plan: "x", planApprovedAt: clock });
    await ctx.built.ledger.pass();
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: b.id, startedAt: clock, endedAt: clock, outcome: "done" });
    expect(a.id).toBeTruthy();
    ctx.advance(25);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.wakesFor(b.id, "missed work")).toHaveLength(0);
  });
});

describe("run-ended-nothing-next (criterion 5)", () => {
  it("a run ends on an In progress ticket with nothing booked: at 15 minutes Boss Man re-wakes the assignee; only if that does not happen, one fault to the CEO with the end reason", async () => {
    const t = await ctx.ticket("Cut off", "in_progress");
    await ctx.endedRun(t.id, "error: usage limit reached");
    await ctx.built.ledger.pass();
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.wakesFor(t.id, "missed work")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const w = await ctx.wakesFor(t.id, "missed work");
    expect(w).toHaveLength(1);
    expect(w[0]!.agentId).toBe(ctx.dev.id);
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.question).toContain("error: usage limit reached");
    expect(cards[0]!.question).toContain("woke the assignee again (Developer)");
  });

  it("if the assignee's start is refused, the fault comes at once with the refusal and the end reason", async () => {
    const t = await ctx.ticket("Refused", "in_progress");
    await ctx.endedRun(t.id, "lost: runner restarted");
    await ctx.built.ledger.pass();
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.dev.id));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const [card] = await ctx.faultCards();
    expect(card!.question).toContain("lost: runner restarted");
    expect(card!.question).toContain("was refused: Developer is paused");
  });

  it("a new run, a queued or held wake, a schedule_check, a queued check or a state move each meets it; a ticket with none of them does not", async () => {
    const newRun = await ctx.ticket("New run", "in_progress");
    const held = await ctx.ticket("Held wake", "in_progress");
    const booked = await ctx.ticket("Booked check", "in_progress", { monitorAt: new Date(clock.getTime() + 3_600_000), monitorNote: "re-check" });
    const queuedCheck = await ctx.ticket("Queued check", "in_progress");
    const moved = await ctx.ticket("Moved", "in_progress");
    const bare = await ctx.ticket("Nothing booked", "in_progress");
    for (const t of [newRun, held, booked, queuedCheck, moved, bare]) await ctx.endedRun(t.id, "done");
    await ctx.built.ledger.pass();
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: newRun.id, startedAt: clock });
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: held.id, reason: "missed work", status: "deferred", statusReason: "working hours", notBefore: new Date(clock.getTime() + 3_600_000), createdAt: clock });
    await ctx.db.insert(checkJobs).values({ companyId: ctx.companyId, projectId: queuedCheck.projectId, ticketId: queuedCheck.id, kind: "quick", state: "queued", commit: "abc1234", tree: "def5678" });
    await ctx.db.update(tickets).set({ systemState: "review", stateChangedAt: clock }).where(eq(tickets.id, moved.id));
    ctx.advance(10);
    await ctx.built.ledger.pass();
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards.map((c) => c.question)).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Nothing booked"');
  });

  async function retryWakeHeldByBusyRun() {
    const t = await ctx.ticket("Waiting behind a run", "in_progress");
    const other = await ctx.ticket("Other work", "in_progress");
    await ctx.endedRun(t.id, "done");
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const [w] = await ctx.wakesFor(t.id, "missed work");
    expect(w).toBeTruthy();
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: other.id, startedAt: clock });
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: HELD_AGENT }).where(eq(wakes.id, w!.id));
    return { t, other, wake: w! };
  }

  it("BOS-4702: a retry wake queued behind the assignee's live run on another ticket waits instead of alerting the CEO", async () => {
    await retryWakeHeldByBusyRun();
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("BOS-4702: the fault still goes to the CEO when that retry wake is lost", async () => {
    const { wake } = await retryWakeHeldByBusyRun();
    await ctx.db.update(wakes).set({ status: "dropped", statusReason: "the ticket was already finished, so there was nothing to do" }).where(eq(wakes.id, wake.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
  });

  it("BOS-4702: the fault still goes to the CEO when the agent is idle", async () => {
    const t = await ctx.ticket("Idle agent", "in_progress");
    await ctx.endedRun(t.id, "done");
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const [w] = await ctx.wakesFor(t.id, "missed work");
    expect(w).toBeTruthy();
    await ctx.db.update(wakes).set({ status: "deferred", statusReason: HELD_AGENT }).where(eq(wakes.id, w!.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
  });
});

describe("slot-free-work-startable (criterion 2)", () => {
  it("a free slot and a startable Ready ticket with no start in 2 minutes: Boss Man starts it, no fault; if that does not happen, one fault to the CEO", async () => {
    const t = await ctx.ticket("Startable", "ready");
    await ctx.built.ledger.pass();
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect(await ctx.wakesFor(t.id, "idle slot")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect(await ctx.wakesFor(t.id, "idle slot")).toHaveLength(1);
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(3);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("woke the assignee to start it (Developer)");
  });

  it("a run that starts, a ticket that is already queued, or no free slot raises nothing and starts nothing", async () => {
    const ran = await ctx.ticket("Ran", "ready");
    const queued = await ctx.ticket("Queued", "ready");
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: queued.id, reason: "assigned", status: "queued", createdAt: clock });
    await ctx.built.ledger.pass();
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: ran.id, startedAt: clock });
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.wakesFor(ran.id, "idle slot")).toHaveLength(0);
    expect(await ctx.wakesFor(queued.id, "idle slot")).toHaveLength(0);
  });
});

describe("owner-answer-no-result (criterion 4)", () => {
  async function answered(ticketId: string | null = null) {
    const [d] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", question: "Which colour should the button be?", recommendedOption: "Blue", tier: "owner", status: "answered", answer: "Green", answeredAt: clock, raisedByAgentId: ctx.dev.id, context: ticketId ? { ticketId } : {} })
      .returning();
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId, reason: "decision answered", status: "queued", createdAt: clock });
    await ctx.built.ledger.pass();
    return d!;
  }
  const chatLines = () => ctx.db.select().from(ownerChatMessages);

  it("an owner answer with no run in 15 minutes raises one fault to the card's raiser, and the owner reads a status line built from the fault's facts", async () => {
    await answered();
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await chatLines()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!).toMatchObject({ forAgentId: ctx.dev.id });
    expect((cards[0]!.context as { decisionsKind: string }).decisionsKind).toBe("alert:fault_owner");
    expect(cards[0]!.question).toContain("Which colour should the button be?");
    // The line is the owner's, in their chat with the CEO, and says only what the record shows: who, when, and that no run began.
    const lines = await chatLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!).toMatchObject({ role: "system", agentId: ctx.ceo.id });
    expect(lines[0]!.text).toContain("Which colour should the button be?");
    expect(lines[0]!.text).toContain("Developer was alerted: raised at 14:15 UTC, nobody has picked it up yet.");
    // A later pass adds neither a card nor a line.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect(await chatLines()).toHaveLength(1);
  });

  it("a run for the agent the answer woke meets it: no fault and no line", async () => {
    await answered();
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await chatLines()).toHaveLength(0);
  });

  it("a card answered by the CEO, or one that woke nobody, raises nothing", async () => {
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "CEO-level", recommendedOption: "x", tier: "ceo", status: "answered", answer: "x", answeredAt: clock, raisedByAgentId: ctx.dev.id });
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "No wake", recommendedOption: "x", tier: "owner", status: "answered", answer: "x", answeredAt: clock, raisedByAgentId: ctx.dev.id });
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, reason: "decision answered", status: "queued", createdAt: clock });
    await ctx.built.ledger.pass();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  // BOS-3346: the 30-minute result-in-chat stage of the info-answer rule is folded into this same rule. One answer, one
  // fault, one status line, and the old owner-result sweep (reportDueInfoAnswers) raises nothing for it.
  async function infoAnswer() {
    const t = await ctx.ticket("Find the deploy failure", "in_progress");
    const [d] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", question: "Please paste the deploy log from the failed update.", options: ["Sent it"], recommendedOption: "Sent it", tier: "owner", status: "answered", answer: "Sent it", answeredAt: clock, infoAskWhy: "the owner added a note of their own", infoAskDueAt: new Date(clock.getTime() + 30 * 60_000), raisedByAgentId: ctx.dev.id, context: { type: "question", ticketId: t.id } })
      .returning();
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, reason: "decision answered", status: "queued", createdAt: clock });
    await ctx.built.ledger.pass();
    return { t, d: d! };
  }

  it("an info-ask answer with no result in chat 30 minutes on: the ledger raises one fault and one line, and the old sweep raises nothing", async () => {
    await infoAnswer();
    // No run for the raiser: the 15-minute run stage fires first, to the raiser, as a fault_owner, with one owner line.
    ctx.advance(16);
    await ctx.built.ledger.pass();
    let cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("15 minutes later no run has started");
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(1);
    // At 30 minutes the chat stage is due: it folds into the SAME fault (one key), so there is still one card and one line.
    ctx.advance(14);
    await ctx.built.ledger.pass();
    cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(1);
    // The old owner-result sweep raises nothing for the same answer: no "a result for the owner" wake, no "No result yet" flag.
    await ctx.built.sweeps.run();
    expect((await ctx.db.select().from(wakes)).filter((w) => w.reason === "a result for the owner")).toHaveLength(0);
    expect((await ctx.db.select().from(notifications)).filter((n) => n.title.includes("No result yet"))).toHaveLength(0);
  });

  it("a run started but no result in chat by 30 minutes: one fault and one line, on the chat stage", async () => {
    await infoAnswer();
    // The run stage is met by a run; the chat stage is not (nothing said in the owner's chat).
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(25);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("30 minutes later no result has reached their chat");
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(1);
  });

  it("an info-ask answer whose result reaches the owner's chat is met at 30 minutes: no chat-stage fault and no line", async () => {
    await infoAnswer();
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    await ctx.db.insert(ownerChatMessages).values({ companyId: ctx.companyId, agentId: ctx.dev.id, role: "assistant", text: "The log showed a stale runner image; it was rebuilt and the update went through, nothing for you to do." });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(0);
  });

  // BOS-4167: a real one-line report card (two pages, over 300 characters) still reads as words in both the fault's
  // words and the owner's chat line: never raw Markdown or half a page address.
  it("a long report card is cut to words, never half a link, in the fault words and the owner's chat line (BOS-4167)", async () => {
    const question = await reportCardQuestion(ctx.db, ctx.companyId, clock);
    expect(question.length).toBeGreaterThan(300);
    expect(question.split("\n")).toHaveLength(1);
    await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", question, options: ["Got it"], recommendedOption: "Got it", tier: "owner", status: "answered", answer: "Got it", answeredAt: clock, raisedByAgentId: ctx.dev.id, context: { type: "question" } });
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, reason: "decision answered", status: "queued", createdAt: clock });
    await ctx.built.ledger.pass();
    ctx.advance(16);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    const chat = (await chatLines()).find((l) => l.text.includes("has not come back with a result yet"));
    expect(chat).toBeTruthy();
    for (const text of [cards[0]!.question, chat!.text]) {
      expect(text).toContain(REPORT_TITLE);
      expect(text).not.toMatch(/\]\(|#\/wiki\/|\[\[|\]\]/);
    }
  });

  // BOS-3346 (Rex's review): only an information ask owes the owner a result in chat. An ordinary decision, where the agent
  // acts on the ticket and never posts in the owner's chat, must not get a 30-minute chat-stage fault or status line.
  it("an ordinary decision (not an information ask) gets no chat-stage fault or line, even with no chat activity", async () => {
    await answered(); // a plain "Which colour should the button be?" card
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(0);
  });

  // BOS-3346 (Rex's review): an interim "still working" line in the owner's chat is not the result, so the chat stage stays open.
  it("an interim reply in the owner's chat does not meet the chat stage: the fault still shows at 30 minutes", async () => {
    await infoAnswer();
    ctx.advance(5);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock, endedAt: clock, outcome: "done" });
    await ctx.db.insert(ownerChatMessages).values({ companyId: ctx.companyId, agentId: ctx.dev.id, role: "assistant", text: "Thanks, checking now, back shortly." });
    ctx.advance(25);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("30 minutes later no result has reached their chat");
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(1);
  });

  // BOS-3346: the status line is keyed on the card. A second answer whose question quotes the same words still gets its own line.
  it("two answers with the same question text each get their own status line", async () => {
    await infoAnswer();
    ctx.advance(16);
    await ctx.built.ledger.pass();
    const t2 = await ctx.ticket("Find the deploy failure again", "in_progress");
    const [d2] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.companyId, kind: "question", question: "Please paste the deploy log from the failed update.", options: ["Sent it"], recommendedOption: "Sent it", tier: "owner", status: "answered", answer: "Sent it", answeredAt: clock, infoAskWhy: "the owner added a note of their own", infoAskDueAt: new Date(clock.getTime() + 30 * 60_000), raisedByAgentId: ctx.dev.id, context: { type: "question", ticketId: t2.id } })
      .returning();
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t2.id, reason: "decision answered", status: "queued", createdAt: clock });
    ctx.advance(16);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(2);
    expect((await chatLines()).filter((l) => l.text.includes("has not come back with a result yet"))).toHaveLength(2);
    void d2;
  });
});

describe("wake-held-long (criterion 6)", () => {
  const hold = (extra: Partial<typeof wakes.$inferInsert> = {}) =>
    ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, reason: "missed work", status: "queued", statusReason: "at a concurrency limit: this agent is busy", createdAt: clock, ...extra }).returning();

  it("wakes held 15 minutes raise one fault keyed on the cause, however many are held", async () => {
    await hold();
    await hold({ reason: "idle slot" });
    await ctx.built.ledger.pass();
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("this agent is busy");
    expect((cards[0]!.context as { items?: unknown[] }).items).toHaveLength(2);
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
  });

  it("an urgent ticket's held wake is held 5 minutes at most, not 15", async () => {
    const urgent = await ctx.ticket("Urgent one", "ready", { urgent: true });
    await hold({ ticketId: urgent.id, statusReason: "budget check failed" });
    await ctx.built.ledger.pass();
    ctx.advance(4);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("budget check failed");
  });

  it("the owner's chat message held over 5 minutes: a fault, and a status line in that chat built from the fault's facts", async () => {
    await hold({ reason: "owner_chat", statusReason: "budget check failed" });
    await ctx.built.ledger.pass();
    ctx.advance(4);
    await ctx.built.ledger.pass();
    expect(await ctx.db.select().from(ownerChatMessages)).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    const lines = await ctx.db.select().from(ownerChatMessages);
    expect(lines).toHaveLength(1);
    expect(lines[0]!).toMatchObject({ role: "system", agentId: ctx.dev.id });
    expect(lines[0]!.text).toContain("your message to Developer has been held since 14:00 UTC (budget check failed)");
    expect(lines[0]!.text).toContain("The CEO was alerted: raised at 14:05 UTC, nobody has picked it up yet.");
  });

  it("a held update wake joins the open update-wait fault for the same hold", async () => {
    await ctx.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since: clock.toISOString(), forUpdate: "none" } });
    await hold({ statusReason: "wrap-up pending" });
    await ctx.built.ledger.pass();
    // BOS-3714: until the update's own end (60, plus 5) the update covers the held wake: nothing is raised for it alone,
    // and nothing at the update's expected time (30) either.
    for (const m of [16, 14, 34]) {
      ctx.advance(m);
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards()).toHaveLength(0);
    }
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    // One card, with both the update wait and the held wake on it (the second find folds in: "found 2 times").
    expect(cards[0]!.question).toContain("found 2 times");
    const items = ((cards[0]!.context as { items?: Array<{ question: string }> }).items ?? []).map((i) => i.question).join("\n");
    expect(items).toContain("agents to wrap up their work");
    expect(items).toContain("has been held since 14:00 UTC");
  });

  // BOS-3714 criterion 1: 12 of 14 held wakes on 5 Dec were held only because their agent was busy.
  it("a wake held because its agent is busy with a run inside its time limit raises nothing; past the limit it raises", async () => {
    await ctx.db.update(companies).set({ maxRunMinutes: 60 }).where(eq(companies.id, ctx.companyId));
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: clock });
    await hold();
    await ctx.built.ledger.pass();
    for (let m = 0; m < 3; m++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    // 45 minutes held behind a run with a 60-minute limit: inside the limit at every look.
    expect(await ctx.faultCards()).toHaveLength(0);
    const tally = async () => (await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "wake-held-long")))[0];
    expect(await tally()).toMatchObject({ found: 0, raised: 0 });
    // The run reaches its limit and the wake is still held: that is a stall.
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("this agent is busy");
  });

  // BOS-4001, the 8 Dec 10:15 card: a wake held "busy" since 09:59, the agent's run ended and another run on the same ticket
  // started at 10:08, replied and parked it; the held row was still queued when the 15-minute look came, and the card went out.
  it("a wake still marked busy after the agent ran on its ticket raises nothing", async () => {
    const t = await ctx.ticket("Old card check", "blocked");
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: new Date(clock.getTime() - 5 * 60_000), endedAt: new Date(clock.getTime() + 8 * 60_000) });
    await hold({ ticketId: t.id, reason: "checking an old card" });
    await ctx.built.ledger.pass();
    ctx.advance(8);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: clock, endedAt: new Date(clock.getTime() + 4 * 60_000), outcome: "ended" });
    ctx.advance(7);
    await ctx.built.ledger.pass();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  it("a run on the ticket that began before the wake was held does not meet it", async () => {
    const t = await ctx.ticket("Old card check", "blocked");
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: t.id, startedAt: new Date(clock.getTime() - 20 * 60_000), endedAt: new Date(clock.getTime() - 10 * 60_000), outcome: "ended" });
    await hold({ ticketId: t.id });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
  });

  it("a wake marked busy just after its agent's run ended raises nothing yet; with nobody running past the grace it raises", async () => {
    await hold();
    await ctx.built.ledger.pass();
    ctx.advance(13);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, startedAt: new Date(clock.getTime() - 60 * 60_000), endedAt: clock, outcome: "ended" });
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    // The run ended 2 minutes ago: the hold has just lifted. Five minutes after it ended, still marked busy, it is a stall.
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("this agent is busy");
  });

  it("the card names the hold as it stands when it is raised, not the one stored when the wake was first seen", async () => {
    const [w] = await hold();
    await ctx.built.ledger.pass();
    await ctx.db.update(wakes).set({ statusReason: "budget check failed" }).where(eq(wakes.id, w!.id));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("budget check failed");
    expect(cards[0]!.question).not.toContain("this agent is busy");
  });

  // BOS-4048: fixer(), joinKey() and afterRaise() read the live wake's hold, not the one stored when the row started.
  it("a wake first seen in an update hold that has since ended is treated as the hold it is now: CEO fixer, no update-wait fold", async () => {
    const infra = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Infra", template: "senior-infra" })).json() as { id: string };
    // The same update wait as "a held update wake joins the open update-wait fault for the same hold": a chat wake is first
    // seen under it (stored "wrap-up pending") and, past the update's own end, an update-wait-overdue fault opens.
    await ctx.db.insert(settings).values({ key: "maintenance", value: { kind: "wrapup", since: clock.toISOString(), forUpdate: "none" } });
    const [w] = await hold({ reason: "owner_chat", statusReason: "wrap-up pending" });
    await ctx.built.ledger.pass();
    // The update ends and the scheduler moves the wake to an unrelated hold before the overdue look.
    for (const m of [16, 14, 34]) {
      ctx.advance(m);
      await ctx.built.ledger.pass();
    }
    await ctx.db.update(wakes).set({ statusReason: "budget check failed" }).where(eq(wakes.id, w!.id));
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCardsOf("wake-held-long");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("budget check failed");
    expect((cards[0]!.context as { fault?: { fixerAgentId?: string | null } }).fault?.fixerAgentId ?? null).not.toBe(infra.id);
    expect(cards[0]!.question).not.toContain("wrap-up pending");
    // joinKey: the chat wake raises its own fault rather than folding into the open update-wait fault ("found 2 times").
    expect(cards[0]!.question).not.toContain("found 2 times");
    const updateFaults = (await ctx.faultCards()).filter((d) => d !== cards[0]);
    const updateItems = ((updateFaults[0]?.context as { items?: Array<{ question: string }> })?.items ?? []).map((i) => i.question).join("\n");
    expect(updateItems).not.toContain("has been held since 14:00");
  });

  it("the owner's chat status line names the hold as it stands now, not the one stored when the row started", async () => {
    const [w] = await hold({ reason: "owner_chat", statusReason: "budget check failed" });
    await ctx.built.ledger.pass();
    await ctx.db.update(wakes).set({ statusReason: "at a concurrency limit: all run slots are busy" }).where(eq(wakes.id, w!.id));
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    const lines = await ctx.db.select().from(ownerChatMessages);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toContain("(at a concurrency limit: all run slots are busy)");
    expect(lines[0]!.text).not.toContain("budget check failed");
  });

  it("a held wake's second find folds into the open card and is counted as found, not raised", async () => {
    await hold();
    await hold({ reason: "idle slot" });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    const [t] = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "wake-held-long"));
    expect(t).toMatchObject({ found: 2, raised: 1 });
  });

  // BOS-3714 criterion 2: during a used-up account, the used-up alert (BOS-3701) names the cause once; no held-wake card per agent.
  it("wakes held for a used-up account raise nothing while the hold lasts, for any number of agents", async () => {
    const other = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Reviewer" })).json() as { id: string };
    const reset = new Date(clock.getTime() + 3 * 3_600_000);
    const usedUp = { status: "deferred" as const, statusReason: "subscription used up: waiting for Claude Max to reset at Tue 1 Dec 17:00 UTC", notBefore: reset };
    await hold(usedUp);
    await hold({ ...usedUp, agentId: other.id, reason: "review" });
    await ctx.built.ledger.pass();
    for (let m = 0; m < 11; m++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards()).toHaveLength(0);
    const rows = await ctx.db.select().from(expectations).where(eq(expectations.kind, "wake-held-long"));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.dueAt.getTime()).toBe(reset.getTime());
      expect((r.subjectRef as { knownCause?: string }).knownCause).toContain("used up");
    }
  });

  it("a wake held for quiet or working hours, or one that started, raises nothing", async () => {
    await hold({ status: "deferred", statusReason: "working hours", notBefore: new Date(clock.getTime() + 3_600_000) });
    const [started] = await hold();
    await ctx.built.ledger.pass();
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.id, started!.id));
    ctx.advance(20);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
  });

  // BOS-3756: run-limit holds share the scheduler's own constants (fair-share.ts), so text and rule cannot drift apart.
  it("runLimitHoldKind matches the scheduler's own run-limit constants (with or without a slots suffix) and ignores other holds", () => {
    expect(runLimitHoldKind(HELD_BACKGROUND)).toBe("background");
    expect(runLimitHoldKind(`${HELD_BACKGROUND} (2 of 2 slots busy)`)).toBe("background");
    expect(runLimitHoldKind(HELD_COMPANY)).toBe("company");
    expect(runLimitHoldKind(`${HELD_COMPANY} (3 of 3 slots busy)`)).toBe("company");
    expect(runLimitHoldKind(HELD_ALL_COMPANIES)).toBe("all-companies");
    expect(runLimitHoldKind(`${HELD_ALL_COMPANIES} (6 of 6 slots busy)`)).toBe("all-companies");
    expect(runLimitHoldKind(HELD_AGENT)).toBeNull();
    expect(runLimitHoldKind(HELD_CHAT)).toBeNull();
    expect(runLimitHoldKind(HELD_REPLY)).toBeNull();
    expect(runLimitHoldKind("budget check failed")).toBeNull();
  });

  // BOS-3756: wakes held at the background (infinite mode) run limit are not stalls while live background runs hold the slots
  // inside their time limit; the deadline moves to the earliest slot end (capped at 15 min), and a run past its limit raises.
  it("a wake held at the background run limit with 2 live background runs inside their limit raises nothing and moves its deadline; once a run passes its limit it raises", async () => {
    const bg1 = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "BgOne" })).json() as { id: string };
    const bg2 = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "BgTwo" })).json() as { id: string };
    await ctx.db.update(companies).set({ maxRunMinutes: 60 }).where(eq(companies.id, ctx.companyId));
    // Run 1 started 25 min ago (ends at +35 min); Run 2 started now (ends at +60 min).
    const r1Start = new Date(clock.getTime() - 25 * 60_000);
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: bg1.id, model: INFINITE_MODEL_CHOICE.value, startedAt: r1Start });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: bg2.id, model: INFINITE_MODEL_CHOICE.value, startedAt: clock });
    const [heldWake] = await hold({ statusReason: `${HELD_BACKGROUND} (2 of 2 slots busy)` });
    await ctx.built.ledger.pass();
    // At +15 min: earliest run ends at +35 min (20 min ahead), so dueAt moves by 15 min (+30 min).
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    let [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, heldWake!.id));
    expect(row!.dueAt.getTime()).toBe(clock.getTime() + 15 * 60_000);
    expect((row!.subjectRef as { knownCause?: string }).knownCause).toContain("background (infinite mode)");
    // At +30 min: earliest run ends in 5 min (+35 min), so dueAt moves to +35 min (not +45 min).
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, heldWake!.id));
    expect(row!.dueAt.getTime()).toBe(r1Start.getTime() + 60 * 60_000);
    // At +35 min: Run 1 reaches its 60-minute limit while Run 2 is still inside its limit -> raises one fault.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(HELD_BACKGROUND);
  });

  // BOS-3756: a background-limit hold with no live background run (even if a normal run is live) raises, and a held wake for
  // another agent alongside a valid background-limit hold still raises.
  it("a background-limit hold with no live background run raises; another agent's held wake still raises beside a valid background hold", async () => {
    const other = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Other" })).json() as { id: string };
    await ctx.db.update(companies).set({ maxRunMinutes: 60 }).where(eq(companies.id, ctx.companyId));
    // Only a normal (non-infinite) run is live: does NOT cover HELD_BACKGROUND.
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, model: "claude-sonnet-4-6", startedAt: clock });
    const [noBg] = await hold({ agentId: other.id, statusReason: HELD_BACKGROUND });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(1);
    expect((await ctx.faultCards())[0]!.question).toContain(HELD_BACKGROUND);
    // Clear the first wake and now add a live background run, plus an unrelated held wake for `other`.
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.id, noBg!.id));
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, model: INFINITE_MODEL_CHOICE.value, startedAt: clock });
    await hold({ statusReason: HELD_BACKGROUND });
    await hold({ agentId: other.id, statusReason: HELD_AGENT });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(2);
    expect(cards.some((c) => c.question.includes(HELD_AGENT) && c.question.includes("Other"))).toBe(true);
  });

  // BOS-3756: company and all-companies concurrency holds follow the same rule (normal live runs inside their time limit).
  it("company and all-companies run-limit holds raise nothing while live work runs fill the slots inside their limit, and raise without one", async () => {
    await ctx.db.update(companies).set({ maxRunMinutes: 60 }).where(eq(companies.id, ctx.companyId));
    const [workRun] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, model: "claude-sonnet-4-6", startedAt: clock }).returning();
    await hold({ statusReason: HELD_COMPANY });
    await hold({ statusReason: HELD_ALL_COMPANIES });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);
    // End the live work run: with no live work run holding the slots, both holds now raise on the next pass.
    await ctx.db.update(runs).set({ endedAt: clock, outcome: "done" }).where(eq(runs.id, workRun!.id));
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(2);
    expect(cards.some((c) => c.question.includes(HELD_COMPANY))).toBe(true);
    expect(cards.some((c) => c.question.includes(HELD_ALL_COMPANIES))).toBe(true);
  });

  // BOS-4111: the scheduler's BOS-1136 priority yield holds a ticketless wake while the agent's assigned ticket wake is
  // still waiting. That yield is the cause while the blocking wake exists, and a real stall once it is gone.
  it("a ticketless wake held by the BOS-1136 assigned-ticket yield raises nothing while the assigned ticket wake still waits, and raises once it is gone", async () => {
    const assigned = await ctx.ticket("Assigned work", "ready");
    // A live run explains the blocking wake's own company-limit hold, so it raises nothing by itself.
    await ctx.db.update(companies).set({ maxRunMinutes: 60 }).where(eq(companies.id, ctx.companyId));
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, model: "claude-sonnet-4-6", startedAt: clock });
    // The blocking wake the scheduler's hasWaitingTicket finds: unstarted, for the agent's ready ticket.
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, reason: "assigned", ticketId: assigned.id, status: "queued", statusReason: HELD_COMPANY, createdAt: clock });
    const [nudge] = await hold({ ticketId: null, reason: "nudge", statusReason: HELD_ASSIGNED_TICKET });
    await ctx.built.ledger.pass();
    for (let m = 0; m < 3; m++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    // A deadline it keeps moving, but no fault: the higher-priority ticket wake is the cause.
    expect(await ctx.faultCards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, nudge!.id));
    expect((row!.subjectRef as { knownCause?: string }).knownCause).toContain("assigned ticket wake is waiting");
    // The blocking wake is served: the yield no longer explains the held nudge, so it raises.
    await ctx.db.update(wakes).set({ status: "launched" }).where(and(eq(wakes.agentId, ctx.dev.id), eq(wakes.reason, "assigned")));
    await ctx.db.update(expectations).set({ dueAt: new Date(clock.getTime() - 60_000) }).where(eq(expectations.subject, nudge!.id));
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(HELD_ASSIGNED_TICKET);
  });

  // BOS-4111: the BOS-1555 check-result yield holds a new-ticket wake while the agent's check result is waiting; explained
  // while that result wake exists, a real stall once it is gone.
  it("a wake held by the BOS-1555 check-result yield raises nothing while the result wake still waits, and raises once it is gone", async () => {
    const inProgress = await ctx.ticket("In progress work", "in_progress");
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, reason: "check_result", ticketId: inProgress.id, status: "queued", createdAt: clock });
    const [held] = await hold({ reason: "idle slot", statusReason: HELD_CHECK_RESULT });
    await ctx.built.ledger.pass();
    for (let m = 0; m < 3; m++) {
      ctx.advance(15);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards()).toHaveLength(0);
    const [row] = await ctx.db.select().from(expectations).where(eq(expectations.subject, held!.id));
    expect((row!.subjectRef as { knownCause?: string }).knownCause).toContain("check-result wake is waiting");
    // The result wake starts: the yield no longer explains the held wake, so it raises.
    await ctx.db.update(wakes).set({ status: "launched" }).where(and(eq(wakes.agentId, ctx.dev.id), eq(wakes.reason, "check_result")));
    await ctx.db.update(expectations).set({ dueAt: new Date(clock.getTime() - 60_000) }).where(eq(expectations.subject, held!.id));
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(HELD_CHECK_RESULT);
  });

  // BOS-4111: with no blocking wake queued for the agent at all, a wake held by either priority yield is a genuine stale
  // hold and must still raise (the fix does not mask it).
  it("a wake held by a priority yield with no blocking wake queued raises a fault, not a known cause", async () => {
    const assignedHeld = await hold({ ticketId: null, reason: "nudge", statusReason: HELD_ASSIGNED_TICKET });
    const resultHeld = await hold({ reason: "idle slot", statusReason: HELD_CHECK_RESULT });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards.length).toBeGreaterThanOrEqual(1);
    const questions = cards.map((c) => c.question).join("\n");
    expect(questions).toContain(HELD_ASSIGNED_TICKET);
    expect(questions).toContain(HELD_CHECK_RESULT);
    // Neither expectation carries a known cause.
    const rows = await ctx.db.select().from(expectations).where(eq(expectations.kind, "wake-held-long"));
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect((r.subjectRef as { knownCause?: string }).knownCause).toBeUndefined();
  });

  // BOS-4111: the scheduler's BOS-1555 yield only counts a still-queued result wake, never one deferred by a cap. A held
  // wake whose only "blocking" result is deferred is therefore not explained by the yield and must still raise.
  it("a wake held by the check-result yield raises when the agent's only result wake is deferred, not queued", async () => {
    const inProgress = await ctx.ticket("In progress work", "in_progress");
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, reason: "check_result", ticketId: inProgress.id, status: "deferred", statusReason: "at a concurrency limit", createdAt: clock });
    await hold({ reason: "idle slot", statusReason: HELD_CHECK_RESULT });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards();
    expect(cards.some((c) => c.question.includes(HELD_CHECK_RESULT))).toBe(true);
  });
});
