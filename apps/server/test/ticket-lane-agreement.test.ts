// BOS-3711: the Board, the Dashboard's recent list and the ticket page's detail reply must give the same owner wait and
// review sub-stage for the same ticket. Before the shared server rule (ticket-lane.ts), held-before-review work was the
// owner's on the Dashboard, a review with no reviewer was not the owner's on the page, a CEO-tier card was the owner's on
// the page, and signed-off merging work read "In review" on the page.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, reviewHolds, reviewRequests, ticketDependencies, ticketReviews, tickets } from "../src/db/schema.js";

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
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  return { ...built, db, close, req, company, worker, project };
}

type Lane = { reviewStage: string | null; waitingOnOwner: boolean };

async function factsOnAllScreens(c: Awaited<ReturnType<typeof setup>>, id: string): Promise<{ board: Lane; dashboard: Lane; page: Lane }> {
  const board = (await c.req("GET", `/api/projects/${c.project.id}/board`)).json() as { columns: Array<{ tickets: Array<{ id: string; reviewStage?: string | null; waitingOnOwner?: boolean }> }> };
  const card = board.columns.flatMap((col) => col.tickets).find((t) => t.id === id);
  const dash = (await c.req("GET", `/api/companies/${c.company.id}/dashboard`)).json() as { recentTickets: Array<{ id: string; reviewStage?: string | null; waitingOnOwner?: boolean }> };
  const row = dash.recentTickets.find((t) => t.id === id);
  const page = (await c.req("GET", `/api/tickets/${id}`)).json() as { reviewStage?: string | null; waitingOnOwner?: boolean };
  const pick = (x: { reviewStage?: string | null; waitingOnOwner?: boolean } | undefined): Lane => ({ reviewStage: x?.reviewStage ?? null, waitingOnOwner: x?.waitingOnOwner ?? false });
  return { board: pick(card), dashboard: pick(row), page: pick(page) };
}

describe("Board, Dashboard and ticket page agree on lane facts (BOS-3711)", () => {
  it("gives one answer for held-before-review, no reviewer, CEO and owner cards, being checked and signed-off merging/held", async () => {
    const c = (ctx = await setup());
    const make = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) => {
      const id = ((await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title })).json() as { id: string }).id;
      if (Object.keys(over).length) await c.db.update(tickets).set(over).where(eq(tickets.id, id));
      return id;
    };

    // Held before review behind an open ticket: nobody's turn, waits on the other task's merge.
    const ahead = await make("Ahead ticket", { systemState: "ready" });
    const held = await make("Held before review", { systemState: "review", reviewHeldAt: new Date() });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: held, kind: "overlap_hold", summary: "Held before review", detail: { blockerIds: [ahead], files: ["app.ts"] } });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: held, blockerTicketId: ahead, until: "merged" });

    // A review with no reviewer is the owner's.
    const noReviewer = await make("No reviewer", { systemState: "review" });
    await c.db.insert(reviewRequests).values({ ticketId: noReviewer, kind: "code", reviewerAgentId: null, round: 1, status: "pending" });

    // A review with no open review at all is the owner's too.
    const noOpenReview = await make("No open review", { systemState: "review" });

    // A Blocked ticket waiting on a CEO-tier card is not the owner's; one waiting on an owner-tier card is.
    const ceoCard = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", tier: "ceo", question: "CEO card?", options: ["A", "B"], recommendedOption: "A" }).returning();
    const onCeo = await make("Wait on CEO card", { systemState: "blocked" });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: onCeo, blockerDecisionId: ceoCard[0]!.id });
    const ownerCard = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", tier: "owner", question: "Owner card?", options: ["A", "B"], recommendedOption: "A" }).returning();
    const onOwner = await make("Wait on owner card", { systemState: "blocked" });
    await c.db.insert(ticketDependencies).values({ blockedTicketId: onOwner, blockerDecisionId: ownerCard[0]!.id });

    // Being checked is Boss Man's turn, not the owner's.
    const checking = await make("Being checked", { systemState: "review", checkHoldAt: new Date() });

    // Signed-off high-risk work is merging, or held, and is not the owner's turn.
    const signed = async (title: string, heldByReviewer: boolean) => {
      const id = await make(title, { systemState: "review", risk: "high" });
      await c.db.insert(reviewRequests).values({ ticketId: id, kind: "code", reviewerAgentId: c.worker.id, round: 1, status: "approved" });
      await c.db.insert(ticketReviews).values({ ticketId: id, reviewer: "the owner", verdict: "approved", createdAt: new Date(Date.now() + 1000) });
      if (heldByReviewer) await c.db.insert(reviewHolds).values({ ticketId: id, reason: "keep it back" });
      return id;
    };
    const merging = await signed("Signed off, merging", false);
    const signedHeld = await signed("Signed off, held", true);

    const expected: Array<[string, string, Lane]> = [
      ["Held before review", held, { reviewStage: "held_before_review", waitingOnOwner: false }],
      ["No reviewer", noReviewer, { reviewStage: null, waitingOnOwner: true }],
      ["No open review", noOpenReview, { reviewStage: null, waitingOnOwner: true }],
      ["Wait on CEO card", onCeo, { reviewStage: null, waitingOnOwner: false }],
      ["Wait on owner card", onOwner, { reviewStage: null, waitingOnOwner: true }],
      ["Being checked", checking, { reviewStage: "checking", waitingOnOwner: false }],
      ["Signed off, merging", merging, { reviewStage: "merging", waitingOnOwner: false }],
      ["Signed off, held", signedHeld, { reviewStage: "held", waitingOnOwner: false }],
    ];
    for (const [title, id, want] of expected) {
      const got = await factsOnAllScreens(c, id);
      expect(got.board, `${title}: Board`).toEqual(want);
      expect(got.dashboard, `${title}: Dashboard`).toEqual(want);
      expect(got.page, `${title}: ticket page`).toEqual(want);
    }
  });
});
