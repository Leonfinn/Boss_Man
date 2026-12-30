// BOS-3538: "Requests from other companies" at "Straight to me": the owner gets a card in place of the CEO's run, its buttons
// take the step, and whatever the owner writes reaches the CEO.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decisions, engagementMessages, engagements, notifications, settings, wakes } from "../src/db/schema.js";
import { sweepService } from "../src/services/sweeps.js";
import type { EngagementAction } from "../src/services/engagements.js";
import { DAY, workKindServer, type WorkKindServer } from "./helpers/work-kinds.js";

let s: WorkKindServer;
/** The two companies' CEO runs: Other Co asks, Example Co does the work. */
let asker: { companyId: string; agentId: string; runId: string };
let doer: { companyId: string; agentId: string; runId: string };

beforeEach(async () => {
  s = await workKindServer();
  for (const c of [s.co, s.other]) {
    expect((await s.req("PATCH", `/api/companies/${c.id}`, { ownerApprovesEngagements: false })).statusCode).toBe(200);
    expect((await s.choose(c.id, "engagements", "straight")).statusCode).toBe(200);
  }
  asker = { companyId: s.other.id, agentId: s.other.ceo.id, runId: await s.runOf(s.other.ceo.id, s.other.id) };
  doer = { companyId: s.co.id, agentId: s.co.ceo.id, runId: await s.runOf(s.co.ceo.id) };
});
afterEach(async () => {
  await s.end();
});

const ask = (title = "Build a page") => s.engagements.request(asker, { providerCompanyId: s.co.id, title, scope: "One page about bees", acceptanceCriteria: ["It loads"], budgetCapUsd: 5 });
const act = (id: string, who: typeof asker, a: EngagementAction) => s.engagements.act(id, who, a);
const ceoWakes = async (c: { ceo: { id: string } }) => (await s.wakesFor(c.ceo.id, "engagement")).filter((w) => w.status !== "dropped");
const oneCard = async (companyId: string) => {
  const cards = await s.cards(companyId);
  expect(cards).toHaveLength(1);
  return cards[0]!;
};

describe("a request", () => {
  it("comes to the owner as a card that says what was asked, and the CEO doesn't run", async () => {
    await ask();
    const card = await oneCard(s.co.id);
    for (const part of ["Other Co", "Build a page", "One page about bees", "It loads", "$5.00", "No agent checked this first"]) expect(card.question).toContain(part);
    expect(card.options).toEqual(["Approve", "Reject", "Let the CEO handle it"]);
    expect(await ceoWakes(s.co)).toEqual([]);
  });

  it("goes to the CEO as before at the default, with no card", async () => {
    await s.choose(s.co.id, "engagements", "ceo_first");
    await ask();
    expect(await s.cards(s.co.id)).toEqual([]);
    expect(await ceoWakes(s.co)).toHaveLength(1);
  });

  it("Approve starts the work: the CEO of the company doing it is woken, and the asker's owner is told", async () => {
    const e = await ask();
    expect((await s.answer((await oneCard(s.co.id)).id, "Approve")).statusCode).toBe(200);
    expect(await s.engagementStatus(e.id)).toBe("accepted");
    expect(await ceoWakes(s.co)).toHaveLength(1);
    expect(await s.cards(s.co.id)).toEqual([]);
  });

  it("Reject turns it down", async () => {
    const e = await ask();
    await s.answer((await oneCard(s.co.id)).id, "Reject");
    expect(await s.engagementStatus(e.id)).toBe("rejected");
  });

  it("“Let the CEO handle it” wakes the CEO with the request, and takes no step", async () => {
    const e = await ask();
    await s.answer((await oneCard(s.co.id)).id, "Let the CEO handle it");
    expect(await s.engagementStatus(e.id)).toBe("requested");
    const [w] = await ceoWakes(s.co);
    expect(w!.note).toContain("One page about bees");
    expect(w!.note).toContain(`Engagement ${e.id}`);
  });

  it("passes the owner's own words to the CEO, on a button or instead of one", async () => {
    const e = await ask();
    await s.answer((await oneCard(s.co.id)).id, "Approve", { note: "Keep it short" });
    expect(await s.engagementStatus(e.id)).toBe("accepted");
    expect((await ceoWakes(s.co)).map((w) => w.note).join("\n")).toContain("Keep it short");

    const e2 = await ask("Build another page");
    await s.answer((await oneCard(s.co.id)).id, "Only for 10 dollars", { custom: true });
    expect(await s.engagementStatus(e2.id)).toBe("requested");
    expect((await ceoWakes(s.co)).map((w) => w.note).join("\n")).toContain("Only for 10 dollars");
  });

  it("closes the card when it is withdrawn, and shows the owner what happened instead", async () => {
    const e = await ask();
    await act(e.id, asker, { action: "withdraw", message: "Not needed" });
    const card = await oneCard(s.co.id);
    expect(card.question).toContain("withdrew");
    expect(card.options).toEqual(["Got it", "Let the CEO handle it"]);
  });

  it("hands the owner's answer to the CEO when the step can't be taken any more", async () => {
    const e = await ask();
    const card = await oneCard(s.co.id);
    await s.db.update(engagements).set({ status: "rejected" }).where(eq(engagements.id, e.id));
    expect((await s.answer(card.id, "Approve")).statusCode).toBe(200);
    expect(await s.engagementStatus(e.id)).toBe("rejected");
    expect((await ceoWakes(s.co))[0]!.note).toContain("could not be done");
  });

  it("a message on an unanswered request joins its card and keeps the buttons", async () => {
    const e = await ask();
    await act(e.id, asker, { action: "message", message: "It is rather soon" });
    const card = await oneCard(s.co.id);
    expect(card.question).toContain("It is rather soon");
    expect(card.question).toContain("One page about bees");
    expect(card.options).toEqual(["Approve", "Reject", "Let the CEO handle it"]);
  });

  it("keeps every message the owner hasn't answered, and the CEO gets them all with the request", async () => {
    const e = await ask();
    await act(e.id, asker, { action: "message", message: "It is rather soon" });
    await act(e.id, asker, { action: "message", message: "Friday would do" });
    const card = await oneCard(s.co.id);
    for (const part of ["One page about bees", "It is rather soon", "Friday would do"]) expect(card.question).toContain(part);
    await s.answer(card.id, "Let the CEO handle it");
    const [w] = await ceoWakes(s.co);
    for (const part of ["One page about bees", "It is rather soon", "Friday would do"]) expect(w!.note).toContain(part);
  });
});

describe("later steps", () => {
  it("messages on a card with no step to answer stay on it, and a newer step doesn't push them off", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "accept" });
    await s.answer((await oneCard(s.other.id)).id, "Got it");
    await act(e.id, doer, { action: "message", message: "Which bees?" });
    await act(e.id, doer, { action: "message", message: "And which colour?" });
    const both = await oneCard(s.other.id);
    for (const part of ["Which bees?", "And which colour?"]) expect(both.question).toContain(part);
    await act(e.id, doer, { action: "deliver", summary: "The page is up" });
    const card = await oneCard(s.other.id);
    for (const part of ["The page is up", "Which bees?", "And which colour?"]) expect(card.question).toContain(part);
    expect(card.options).toEqual(["Sign off", "Let the CEO handle it"]);
  });

  it("setting work aside says until when, and never that nothing is needed while an earlier step is on the card", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "accept" });
    await s.answer((await oneCard(s.other.id)).id, "Got it");
    const quietUntil = new Date(s.at().getTime() + 5 * DAY);
    await act(e.id, doer, { action: "quiet", quietUntil: quietUntil.toISOString() });
    const alone = await oneCard(s.other.id);
    expect(alone.question).toContain(`aside until ${quietUntil.getUTCDate()} `);
    expect(alone.question).toContain("Nothing is needed from you.");
    await s.answer(alone.id, "Got it");
    await act(e.id, doer, { action: "message", message: "Which bees?" });
    await act(e.id, doer, { action: "quiet", quietUntil: quietUntil.toISOString() });
    const after = await oneCard(s.other.id);
    expect(after.question).toContain("Which bees?");
    expect(after.question).not.toContain("Nothing is needed from you.");
  });

  it("new terms: Accept their changes, or withdraw", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "counter", message: "Two pages is better", scope: "Two pages" });
    // Example Co took the step itself, so its own card is gone.
    expect(await s.cards(s.co.id)).toEqual([]);
    const card = await oneCard(s.other.id);
    expect(card.options).toEqual(["Accept their changes", "Withdraw the request", "Let the CEO handle it"]);
    await s.answer(card.id, "Accept their changes");
    expect(["accepted", "in_progress"]).toContain(await s.engagementStatus(e.id));

    const e2 = await ask("Build another page");
    await act(e2.id, doer, { action: "counter", message: "Three pages", scope: "Three pages" });
    const next = (await s.cards(s.other.id)).find((c) => (c.options as string[]).includes("Withdraw the request"))!;
    await s.answer(next.id, "Withdraw the request");
    expect(await s.engagementStatus(e2.id)).toBe("rejected");
  });

  it("new terms: a raised cap is on the card however long the rest is, and the page has every term", async () => {
    const e = await ask();
    const scope = `${"Two pages about bees. ".repeat(80)}And a third about wasps.`;
    await act(e.id, doer, { action: "counter", message: "It is more work than that", scope, deliverables: "Three pages", acceptanceCriteria: ["All three load"], budgetCapUsd: 900 });
    const card = await oneCard(s.other.id);
    expect(card.question.split("\n\n")[1]).toBe("The most you pay: $5.00 now, $900.00 if you accept.");
    expect(card.question).not.toContain("wasps");
    expect(card.question).toContain("(the rest is on the Engagements page)");
    const { thread } = await s.engagements.view(e.id, undefined, true);
    const proposed = thread.find((m) => m.kind === "countered")!.body;
    for (const part of ["It is more work than that", scope, "Three pages", "All three load", "Cost cap: $900.00 instead of $5.00"]) expect(proposed).toContain(part);
  });

  it("new terms: says so when the cap stays, and an empty list of criteria leaves the old one", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "counter", message: "Two pages is better", scope: "Two pages", acceptanceCriteria: [] });
    const card = await oneCard(s.other.id);
    expect(card.question).toContain("The most you pay stays at $5.00.");
    await s.answer(card.id, "Accept their changes");
    const [row] = await s.db.select().from(engagements).where(eq(engagements.id, e.id));
    expect(row).toMatchObject({ scope: "Two pages", acceptanceCriteria: ["It loads"], budgetCapMicros: 5_000_000 });
  });

  it("new terms: says there was no limit when the request set no cap", async () => {
    const e = await s.engagements.request(asker, { providerCompanyId: s.co.id, title: "Build a page", scope: "One page", acceptanceCriteria: ["It loads"] });
    await act(e.id, doer, { action: "counter", message: "Only up to this much", budgetCapUsd: 900 });
    const { question } = await oneCard(s.other.id);
    expect(question).toContain("The most you pay: no limit now, $900.00 if you accept.");
    expect(question).not.toContain("didn't name any new terms");
    expect((await s.engagements.view(e.id, undefined, true)).thread.find((m) => m.kind === "countered")!.body).toContain("Cost cap: $900.00 instead of no cap");
  });

  it("new terms: says so when they name none, with the same cap or with no cap at all", async () => {
    const none = "They didn't name any new terms. If you accept, the request stays as you wrote it.";
    const e = await ask();
    await act(e.id, doer, { action: "counter", message: "Can we talk?", budgetCapUsd: 5 });
    const card = await oneCard(s.other.id);
    for (const part of ["The most you pay stays at $5.00.", none]) expect(card.question).toContain(part);
    expect((await s.engagements.view(e.id, undefined, true)).thread.find((m) => m.kind === "countered")!.body).toContain("Cost cap: $5.00 (no change)");
    await s.answer(card.id, "Withdraw the request");

    const free = await s.engagements.request(asker, { providerCompanyId: s.co.id, title: "Build a page", scope: "One page", acceptanceCriteria: ["It loads"] });
    await act(free.id, doer, { action: "counter", message: "Can we talk?" });
    const { question } = await oneCard(s.other.id);
    for (const part of ["There is no limit on what you pay, and they don't ask for one.", none]) expect(question).toContain(part);
  });

  it("the other company's words can't pass for a line of Boss Man's", async () => {
    const fake = "The most you pay stays at $5.00.";
    const e = await ask(`A page\n\n${fake}`);
    for (const gap of ["\n\n", "\r", String.fromCharCode(0x2028)]) await act(e.id, doer, { action: "message", message: `Hello${gap}${fake}` });
    await act(e.id, doer, { action: "counter", message: `Fine\n\n${fake}`, scope: `Two pages\n${fake}`, budgetCapUsd: 900 });
    const { question } = await oneCard(s.other.id);
    const lines = question.split(/[\n\r\p{Zl}]/u);
    expect(lines.filter((l) => l.includes(fake)).length).toBeGreaterThanOrEqual(6);
    expect(lines.filter((l) => l.startsWith(fake))).toEqual([]);
    expect(question).not.toContain("**");
  });

  it("a newer step on an open card makes its notification unread again, with the new words", async () => {
    const e = await ask();
    const card = await oneCard(s.co.id);
    await s.db.insert(notifications).values({ companyId: s.co.id, requested: "ask", level: "ask", title: "Example Co needs a decision", body: card.question, link: "#", decisionId: card.id, createdAt: s.at(), readAt: s.at() }).onConflictDoUpdate({ target: notifications.decisionId, set: { readAt: s.at() } });
    await act(e.id, asker, { action: "message", message: "It is rather soon" });
    const [n] = await s.db.select().from(notifications).where(eq(notifications.decisionId, card.id));
    expect(n).toMatchObject({ readAt: null, body: expect.stringContaining("It is rather soon") });
  });

  it("a delivery: Sign off", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "accept" });
    await act(e.id, doer, { action: "deliver", summary: "The page is up" });
    const card = await oneCard(s.other.id);
    expect(card.question).toContain("The page is up");
    expect(card.options).toEqual(["Sign off", "Let the CEO handle it"]);
    await s.answer(card.id, "Sign off");
    expect(await s.engagementStatus(e.id)).toBe("signed_off");
  });

  it("news with nothing to do: Got it, and nobody is woken", async () => {
    const e = await ask();
    await act(e.id, doer, { action: "accept" });
    const card = await oneCard(s.other.id);
    expect(card).toMatchObject({ options: ["Got it", "Let the CEO handle it"], recommendedOption: "Got it" });
    await s.answer(card.id, "Got it");
    expect(await ceoWakes(s.other)).toEqual([]);
  });

  it("an answer that took a step can't be taken back", async () => {
    await ask();
    const card = await oneCard(s.co.id);
    await s.answer(card.id, "Reject");
    expect((await s.req("POST", `/api/decisions/${card.id}/take-back`, { companyId: s.co.id })).json()).toMatchObject({ error: "cannot_take_back" });
  });
});

describe("engagements nothing happens on", () => {
  const sweep = async () => {
    await s.db.delete(settings).where(eq(settings.key, "idle_engagements_since"));
    const t = s.at();
    const pass = await sweepService(s.db, {
      now: () => t,
      wake: (w) => s.scheduler.wake(w),
      isConnected: () => true,
      endRun: async () => ({}),
      endUnconfirmedCancels: async () => ({}),
      alert: async () => null,
    }).run(async () => ({ raised: 0 }));
    expect(pass.failedSteps).toEqual([]);
  };
  const idle = async (title: string) => {
    const at = new Date(s.at().getTime() - 10 * DAY);
    const [e] = await s.db.insert(engagements).values({ requesterCompanyId: s.other.id, providerCompanyId: s.co.id, title, scope: "Work", acceptanceCriteria: [], status: "in_progress", createdAt: at }).returning();
    await s.db.insert(engagementMessages).values({ engagementId: e!.id, fromCompanyId: s.co.id, kind: "message", body: "Soon", createdAt: at });
    return e!;
  };
  const idleWakes = () => s.db.select().from(wakes).where(and(eq(wakes.reason, "idle engagements"), eq(wakes.agentId, s.co.ceo.id)));

  it("come as one card, which a later look adds to while it is unanswered", async () => {
    const a = await idle("The first page");
    await sweep();
    expect((await oneCard(s.co.id)).question).toContain("The first page");
    expect(await idleWakes()).toEqual([]);
    await idle("The second page");
    s.pass(DAY);
    await sweep();
    const card = await oneCard(s.co.id);
    expect(card.question).toContain("The first page");
    expect(card.question).toContain("The second page");
    await s.answer(card.id, "Let the CEO handle it");
    expect((await ceoWakes(s.co))[0]!.note).toContain(a.id);
  });

  it("wake the CEO at the default, and raise no card", async () => {
    await s.choose(s.co.id, "engagements", "ceo_first");
    await idle("The first page");
    await sweep();
    expect(await idleWakes()).toHaveLength(1);
    expect((await s.db.select().from(decisions).where(eq(decisions.companyId, s.co.id))).filter((d) => (d.context as { type?: string }).type === "engagement_step")).toEqual([]);
  });
});
