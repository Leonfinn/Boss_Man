// BOS-3558: on 4 Dec the CEO was woken 4 times in 5 minutes for permission cards another CEO run had already settled.
// With the CEO busy, one card's wake is queued twice (a "decision" wake and a "ceo reply" wake) and neither went when the
// card was answered. These tests drive the real app: a worker's card, the CEO's busy run, the answer and the scheduler.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runs, tickets, wakes } from "../src/db/schema.js";
import { cardsNamedBy, cardsOnlyNote } from "../src/services/settled-card-wakes.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    if (c.type === "run.start") commands.push(c);
    return true;
  });
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Brian" })).json() as { id: string };
  const ticket = async (title: string) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title, assigneeAgentId: worker.id, systemState: "in_progress" }).returning())[0]!;
  /** The CEO is in the middle of a long run on no ticket: the state a card arrives in. */
  const busy = async () => {
    await db.insert(runs).values({ id: randomUUID(), companyId: company.id, agentId: ceo.id, ticketId: null, origin: "decision", startedAt: new Date() });
  };
  /** A worker's question card for the CEO on a ticket: wakes the CEO. */
  const card = async (ticketId: string, question: string) =>
    built.decisions.raise({ companyId: company.id, agentId: worker.id, question, options: ["Yes", "No"], recommended: "Yes", blocksTicketId: ticketId, triedFirst: "Looked at both and could not choose", ceoFirst: true });
  const ceoWakes = () => db.select().from(wakes).where(and(eq(wakes.agentId, ceo.id), inArray(wakes.reason, ["decision", "ceo reply"])));
  const waiting = async () => (await ceoWakes()).filter((w) => w.status === "queued" || w.status === "deferred");
  const settle = (id: string) => built.decisions.answer(id, "Yes", { note: "Looks right to me.", settledBy: { agentId: ceo.id } });
  return { ...built, db, close, company, ceo, worker, ticket, busy, card, ceoWakes, waiting, settle, commands };
}

describe("a card's wakes go when the card is answered (BOS-3558)", () => {
  it("drops both the decision wake and the ceo reply wake of an answered card, and starts no CEO run", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    await c.busy();
    const d = await c.card(t.id, "Which wording?");
    // Control: a busy CEO gets the card twice, once in each lane. This is what the 4 Dec runs came from.
    expect((await c.waiting()).map((w) => w.reason).sort()).toEqual(["ceo reply", "decision"]);
    await c.settle(d.id);
    const all = await c.ceoWakes();
    expect(all.filter((w) => w.status === "queued" || w.status === "deferred")).toEqual([]);
    expect(all.filter((w) => w.status === "dropped").map((w) => w.statusReason)).toEqual(["the card it was for was already answered", "the card it was for was already answered"]);
    await c.scheduler.tick();
    expect(c.commands.filter((x) => x.agentId === c.ceo.id)).toEqual([]);
  });

  it("keeps the wakes of a card that is still open", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    await c.busy();
    await c.card(t.id, "Which wording?");
    expect((await c.waiting()).map((w) => w.reason).sort()).toEqual(["ceo reply", "decision"]);
    await c.scheduler.tick();
    expect(c.commands.some((x) => x.agentId === c.ceo.id)).toBe(true);
  });

  it("keeps a joined wake until every card in it is answered", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    await c.busy();
    const a = await c.card(t.id, "Which wording?");
    const b = await c.card(t.id, "Which colour?");
    // One ticket, two cards: the decision wake joined them into one note.
    const joined = (await c.waiting()).filter((w) => w.reason === "decision");
    expect(joined).toHaveLength(1);
    expect(joined[0]!.note).toContain(a.id);
    expect(joined[0]!.note).toContain(b.id);
    await c.settle(a.id);
    expect((await c.waiting()).filter((w) => w.reason === "decision")).toHaveLength(1);
    await c.settle(b.id);
    expect(await c.waiting()).toEqual([]);
  });

  it("drops a wake whose card was closed by some other path, when the scheduler reaches it", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    await c.busy();
    const d = await c.card(t.id, "Which wording?");
    await c.db.update(decisions).set({ status: "withdrawn" }).where(eq(decisions.id, d.id));
    expect(await c.waiting()).toHaveLength(2);
    await c.scheduler.tick();
    expect(await c.waiting()).toEqual([]);
    expect(c.commands.filter((x) => x.agentId === c.ceo.id)).toEqual([]);
  });

  it("says up front which card is settled, by whom and with what, when the wake starts anyway", async () => {
    const c = (ctx = await setup());
    const t = await c.ticket("Fix the page");
    await c.busy();
    const d = await c.card(t.id, "Which wording?");
    // The notes carry something that is not about a card, so the wakes are not dropped as card-only.
    await c.db.update(wakes).set({ note: `A team question is waiting for you (decision ${d.id}): Which wording?\n\nThe owner also asked how the build is going.` }).where(eq(wakes.agentId, c.ceo.id));
    await c.settle(d.id);
    expect((await c.waiting()).map((w) => w.reason).sort()).toEqual(["ceo reply", "decision"]);
    await c.scheduler.tick();
    const start = c.commands.find((x) => x.agentId === c.ceo.id);
    expect(start).toBeDefined();
    expect(start!.prompt).toContain(`Already settled (decision ${d.id}) by CEO: Yes.`);
    expect(start!.prompt.indexOf("Already settled")).toBeLessThan(start!.prompt.indexOf("The owner also asked how the build is going."));
    // The other work still starts; the settled card's request is gone, so nothing asks for an answer.
    expect(start!.prompt).not.toContain("A team question is waiting for you");
  });
});

describe("which cards a wake note is for (BOS-3558)", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  it("names the cards of a note that is only about cards", () => {
    expect(cardsOnlyNote(`A permission request is waiting for you (decision ${A}): rm x\nCommand: rm x`)).toEqual([A]);
    expect(cardsOnlyNote(`A team question is waiting for you (decision ${A}): a\n\nA team question is waiting for you (decision ${B}): b`)).toEqual([A, B]);
  });
  it("is null when any part of the note is not about a card", () => {
    expect(cardsOnlyNote(null)).toBeNull();
    expect(cardsOnlyNote("")).toBeNull();
    expect(cardsOnlyNote("A decision is waiting for you: which colour?")).toBeNull();
    expect(cardsOnlyNote(`A team question is waiting for you (decision ${A}): a\n\nThe owner wrote to you.`)).toBeNull();
    // A card mentioned in passing is not a header.
    expect(cardsOnlyNote(`The merge card is yours: answer on card ${A}.`)).toBeNull();
    expect(cardsNamedBy(`on card ${A} and (decision ${B})`)).toEqual([B]);
  });
});
