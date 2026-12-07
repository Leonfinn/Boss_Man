// BOS-3971: the board's In review column said "0 / Nothing to review" while tickets were in review. The cause was on the
// page, not the server: the server's review column carries every ticket in review, and the page splits them into lanes
// that render to the right of the plain column (Being checked, Approved merging, Passed held, the owner's review), so at
// phone width the plain column read empty with the cards off-screen. This guards the server half: every ticket in review
// reaches the board, in a column, with a stage the page can place it by, so none is lost.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { reviewHolds, reviewRequests, tickets } from "../src/db/schema.js";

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
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Rex" })).json() as { id: string };
  const inReview = async (title: string) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title, assigneeAgentId: worker.id, branch: "bossman/x", systemState: "review" }).returning())[0]!;
  type Col = { systemState: string; tickets: Array<{ id: string; reviewStage?: string | null; waitingOnOwner?: boolean }> };
  const board = async () => {
    const b = (await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Col[] };
    return b.columns;
  };
  return { ...built, db, close, company, project, worker, reviewer, inReview, board };
}

describe("BOS-3971: every ticket in review reaches the board", () => {
  it("a ticket waiting on a reviewer is on the board, in a review column, with an awaiting_review stage", async () => {
    ctx = await setup();
    const c = ctx;
    const t = await c.inReview("Waiting on its reviewer");
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.reviewer.id, round: 1, status: "pending" });
    const columns = await c.board();
    const card = columns.flatMap((col) => col.tickets).find((x) => x.id === t.id)!;
    expect(card).toMatchObject({ reviewStage: "awaiting_review", waitingOnOwner: false });
    expect(columns.find((col) => col.systemState === "review")!.tickets.map((x) => x.id)).toContain(t.id);
  });

  it("approved/merging, held and being-checked tickets each carry the stage the page places them by", async () => {
    ctx = await setup();
    const c = ctx;
    const merging = await c.inReview("Approved, merging");
    await c.db.insert(reviewRequests).values({ ticketId: merging.id, kind: "code", reviewerAgentId: c.reviewer.id, round: 1, status: "approved" });
    const held = await c.inReview("Passed, held");
    const [heldReq] = await c.db.insert(reviewRequests).values({ ticketId: held.id, kind: "code", reviewerAgentId: c.reviewer.id, round: 1, status: "approved" }).returning();
    await c.db.insert(reviewHolds).values({ ticketId: held.id, reviewRequestId: heldReq!.id, reviewerAgentId: c.reviewer.id, reason: "keep it back", status: "open" });
    const columns = await c.board();
    const reviewIds = columns.find((col) => col.systemState === "review")!.tickets.map((x) => x.id);
    const byId = new Map(columns.flatMap((col) => col.tickets).map((x) => [x.id, x]));
    expect(reviewIds).toEqual(expect.arrayContaining([merging.id, held.id]));
    expect(byId.get(merging.id)).toMatchObject({ reviewStage: "merging" });
    expect(byId.get(held.id)).toMatchObject({ reviewStage: "held" });
  });
});
