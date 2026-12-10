// BOS-3636: the Blocked lane names a blocker by the lane its card is in, not its stored state. A blocker from ANOTHER
// project in the same company is loaded by id (not on this board), so it used to be in none of the review-lane sets and
// its label fell back to "in review" even when it was approved and held. Now those cross-project blockers are folded
// into the same sets, so "approved, waiting to merge" and "being checked" hold for them too.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { blockGroupKey } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, reviewHolds, reviewRequests, ticketDependencies, tickets } from "../src/db/schema.js";

type BlockedBy = { ticketId: string | null; ticketNumber?: number | null; ticketState?: string | null; ticketReviewStage?: "awaiting_review" | "merging" | "held" | "checking" | null; ticketWaitingOnOwner?: boolean | null; engagementId: string | null; decisionId: string | null };
type Card = { id: string; blockedBy: BlockedBy[] };
let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const boardProject = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Board project" })).json() as { id: string };
  const [otherProject] = await db.insert(projects).values({ companyId: co.company.id, name: "Other project" }).returning();
  const board = async () => ((await req("GET", `/api/projects/${boardProject.id}/board`)).json() as { columns: Array<{ tickets: Card[] }> }).columns.flatMap((c) => c.tickets);
  return { ...built, db, close, req, companyId: co.company.id, ceo: co.ceo, boardProject, otherProject: otherProject!, board };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const mk = async (fields: Partial<typeof tickets.$inferInsert> & { title: string }) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.boardProject.id, systemState: "review", ...fields }).returning())[0]!;

/** A blocker in ANOTHER project, in review, approved (a passed review) and held behind something else's merge. */
async function heldBlockerInOtherProject(number: number) {
  const b = (
    await ctx.db
      .insert(tickets)
      .values({ companyId: ctx.companyId, projectId: ctx.otherProject.id, title: "Other project's work", number, systemState: "review" })
      .returning()
  )[0]!;
  await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", round: 1, status: "approved" });
  await ctx.db.insert(reviewHolds).values({ ticketId: b.id, reason: "held behind another ticket's merge", status: "open" });
  return b;
}

describe("a blocker in another project names its real lane (BOS-3636)", () => {
  it("an approved and held cross-project blocker reads 'approved, waiting to merge', never 'in review'", async () => {
    const blocker = await heldBlockerInOtherProject(3246);
    const waiting = await mk({ title: "Waits on the other project", number: 4000, systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerTicketId: blocker.id, until: "merged" });

    const card = (await ctx.board()).find((c) => c.id === waiting.id)!;
    expect(card.blockedBy.map((x) => x.ticketId)).toEqual([blocker.id]);
    expect(card.blockedBy[0]).toMatchObject({ ticketState: "review", ticketReviewStage: "held", ticketWaitingOnOwner: false });
    // The label the owner reads: the blocker's own lane words, not "(in review)".
    expect(blockGroupKey({ systemState: "blocked", blockedBy: card.blockedBy }, Date.now(), (n) => (n ? `BOS-${n}` : null))).toMatchObject({ kind: "ticket", what: "BOS-3246 (approved, waiting to merge)" });
  });

  it("a cross-project blocker being checked reads 'being checked'", async () => {
    const b = (
      await ctx.db
        .insert(tickets)
        .values({ companyId: ctx.companyId, projectId: ctx.otherProject.id, title: "Checked elsewhere", number: 3247, systemState: "review", checkHoldAt: new Date() })
        .returning()
    )[0]!;
    const waiting = await mk({ title: "Waits on the checking one", number: 4001, systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerTicketId: b.id, until: "merged" });

    const card = (await ctx.board()).find((c) => c.id === waiting.id)!;
    expect(card.blockedBy[0]).toMatchObject({ ticketReviewStage: "checking", ticketWaitingOnOwner: false });
    expect(blockGroupKey({ systemState: "blocked", blockedBy: card.blockedBy }, Date.now(), (n) => (n ? `BOS-${n}` : null))).toMatchObject({ kind: "ticket", what: "BOS-3247 (being checked)" });
  });

  it("a cross-project blocker still waiting on a reviewer reads 'in review' (unchanged)", async () => {
    const b = (
      await ctx.db
        .insert(tickets)
        .values({ companyId: ctx.companyId, projectId: ctx.otherProject.id, title: "Awaiting review elsewhere", number: 3248, systemState: "review" })
        .returning()
    )[0]!;
    // A pending review WITH a reviewer appointed, so it is still with that reviewer ("in review") and not the owner's.
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", reviewerAgentId: ctx.ceo.id, round: 1, status: "pending" });
    const waiting = await mk({ title: "Waits on the reviewer one", number: 4002, systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerTicketId: b.id, until: "merged" });

    const card = (await ctx.board()).find((c) => c.id === waiting.id)!;
    expect(card.blockedBy[0]).toMatchObject({ ticketReviewStage: "awaiting_review", ticketWaitingOnOwner: false });
    expect(blockGroupKey({ systemState: "blocked", blockedBy: card.blockedBy }, Date.now(), (n) => (n ? `BOS-${n}` : null))).toMatchObject({ kind: "ticket", what: "BOS-3248 (in review)" });
  });
});
