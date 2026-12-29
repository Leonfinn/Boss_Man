// BOS-4017: in a project with no code repo there is nothing to merge, so the owner's sign-off card asks "Approve this
// work?" and offers "Approve", never "Approve and merge". Accepting it takes the same path as "Approve and merge":
// the ticket is finished in the one press.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { decisions, reviewRequests, tickets } from "../src/db/schema.js";
import { APPROVE_MERGE, APPROVE_WORK } from "../src/services/decisions.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const noRepo = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Run & Maintain" })).json();
  const withRepo = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  await req("PATCH", `/api/projects/${withRepo.id}`, { repoUrl: "https://github.com/example/customer-app.git" });
  const rowOf = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const openCard = async (ticketId: string) =>
    (await db.select().from(decisions).where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`)))[0]!;
  // A ticket in review that no agent can review: a passed review round with no reviewer able to take the next, so the sweep raises "no agent can review" card.
  const ticketNoReviewer = async (projectId: string) => {
    const t = (await req("POST", `/api/projects/${projectId}/tickets`, { title: "Rotate the logs", assigneeAgentId: worker.id, risk: "low" })).json() as { id: string };
    await db.update(tickets).set({ systemState: "review", stateChangedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(tickets.id, t.id));
    return t;
  };
  return { app: built.app, db, req, company, ceo, worker, noRepo, withRepo, rowOf, openCard, ticketNoReviewer };
}

describe("the owner's sign-off card in a project with no code repo (BOS-4017)", () => {
  it("asks 'Approve this work?' and offers Approve, not Approve and merge", async () => {
    const c = await setup();
    const t = await c.ticketNoReviewer(c.noRepo.id);
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    // No agent review is open, so the ticket is the owner's (BOS-2582).
    expect(await sweepNoReviewerCards(c.db)).toBe(1);
    const card = await c.openCard(t.id);
    expect(card.options).toEqual([APPROVE_WORK, "Send it back"]);
    expect(card.recommendedOption).toBe(APPROVE_WORK);
    expect(card.question).toMatch(/^Approve this work\? /);
    expect(card.question).not.toContain("Merge");
    expect(card.question).toContain("finish it");
  });

  it("answering Approve finishes the ticket in the same press, as Approve and merge would with no code", async () => {
    const c = await setup();
    const t = await c.ticketNoReviewer(c.noRepo.id);
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    await sweepNoReviewerCards(c.db);
    const card = await c.openCard(t.id);
    expect((await c.req("POST", `/api/decisions/${card.id}/answer`, { answer: APPROVE_WORK })).statusCode).toBe(200);
    const row = await c.rowOf(t.id);
    expect(row.systemState).toBe("done");
    expect(row.outcome).toBe("completed");
  });

  it("a project WITH a code repo keeps the merge wording, and Approve and merge still lands it", async () => {
    const c = await setup();
    const t = await c.ticketNoReviewer(c.withRepo.id);
    const { restoreNoReviewerCard } = await import("../src/services/signoff.js");
    const row = await c.rowOf(t.id);
    expect(await restoreNoReviewerCard(c.db, row)).toBeTruthy();
    const card = await c.openCard(t.id);
    expect(card.options).toEqual([APPROVE_MERGE, "Send it back"]);
    expect(card.question).toMatch(/^Merge "/);
    expect(card.question).toContain("land it");
    // BOS-3855: the "No agent can review it" card says the owner's approval is the only review it gets.
    expect(card.recommendedWhy).toBe("your approval is the only review it gets, and the work is checked before it merges");
  });

  it("names the review the owner's approval settles, and never claims an approval nobody gave (BOS-3855)", async () => {
    const c = await setup();
    const t = await c.ticketNoReviewer(c.withRepo.id);
    const row = await c.rowOf(t.id);
    await c.db.insert(reviewRequests).values([
      { ticketId: t.id, kind: "code", reviewerAgentId: c.ceo.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 3_600_000) },
      { ticketId: t.id, kind: "security", reviewerAgentId: null, round: 1, seq: 1, status: "pending" },
    ]);
    const { restoreNoReviewerCard } = await import("../src/services/signoff.js");
    expect(await restoreNoReviewerCard(c.db, row)).toBeTruthy();
    const card = await c.openCard(t.id);
    expect(card.recommendedWhy).toBe("1 review passed (code). Your approval is the only security review it gets, and the work is checked before it merges");
  });

  it("the ticket page's one press answers the card too: with no repo it finishes the work", async () => {
    const c = await setup();
    const t = await c.ticketNoReviewer(c.noRepo.id);
    const { sweepNoReviewerCards } = await import("../src/services/signoff.js");
    await sweepNoReviewerCards(c.db);
    // The ticket page's one press answers the card; with no repo it finishes the work.
    expect((await c.req("POST", `/api/tickets/${t.id}/approve-merge`)).statusCode).toBe(200);
    expect((await c.rowOf(t.id)).systemState).toBe("done");
  });

  it("a default sign-off card (a reviewer's approval under the owner-signoff policy) also says Approve, not merge", async () => {
    const c = await setup();
    // A no-repo ticket with no wording given: raiseSignoffCard reads the project and picks the words itself.
    const t = await c.ticketNoReviewer(c.noRepo.id);
    const { raiseSignoffCard } = await import("../src/services/signoff.js");
    const row = await c.rowOf(t.id);
    expect(await raiseSignoffCard(c.db, row, { reviewer: "Parsley", reviewerAgentId: null, head: null })).toBeTruthy();
    const card = await c.openCard(t.id);
    expect(card.options).toEqual([APPROVE_WORK, "Send it back"]);
    expect(card.recommendedOption).toBe(APPROVE_WORK);
    expect(card.question).toMatch(/^Approve this work\? /);
    expect(card.question).not.toContain("Merge");
  });
});
