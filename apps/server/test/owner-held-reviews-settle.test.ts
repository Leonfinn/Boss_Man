// BOS-4024: when the owner holds more than one review kind on a ticket (no agent could take them), their one approval
// settles every kind they hold, so the merge goes through on that press. A merge blocked only by such an unanswered
// owner review is the owner's wait, not a gate fault: no merge-retry card and no "merges keep failing" alert.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { activity, agents, decisions, reviewRequests, ticketReviews, tickets } from "../src/db/schema.js";
import { ownerReviewsPhrase, settleOwnerHeldReviews } from "../src/services/signoff.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const DIFF = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "x", added: 1, removed: 0 }], diff: "diff --git a/x b/x", truncated: false };

async function setup(o: { repo?: boolean } = {}) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const [senior] = await db.insert(agents).values({ companyId: company.id, name: "Sam", role: "worker", agentKind: "claude", title: "Senior Developer", template: "senior-dev" }).returning();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json();
  if (o.repo !== false) await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json();
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => {
    sent.push(c);
    const ok = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") ok(DIFF);
    if (c.type === "workspace.verify") ok({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 });
    if (c.type === "workspace.merge") ok({ status: "merged", commit: "c".repeat(40) });
    if (c.type === "workspace.carried") ok({ carried: [] });
    if (c.type === "workspace.migrations") ok({ needed: false, reason: "free" });
    return true;
  }, ["carried-check"]);
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  /** A high-risk ticket whose code and security reviews are held by the owner (no agent could take them). */
  const ownerHeld = async (kinds = ["code", "security"]) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Fix the deployer", assigneeAgentId: worker.id, risk: "high" })).json() as { id: string };
    await db.update(tickets).set({ branch: o.repo === false ? null : `bossman/${t.id}`, systemState: "review" }).where(eq(tickets.id, t.id));
    await db.insert(reviewRequests).values(kinds.map((kind, i) => ({ ticketId: t.id, kind, reviewerAgentId: null, round: 1, seq: i, status: "pending" as const })));
    return t;
  };
  const cards = (ticketId: string, status?: "open" | "answered" | "withdrawn") =>
    db.select().from(decisions).where(and(sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`, ...(status ? [eq(decisions.status, status)] : [])));
  const stuckCards = () => db.select().from(decisions).where(sql`${decisions.context}->>'type' = 'check_stuck'`);
  const reviewRow = async (ticketId: string, kind: string) => (await db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, ticketId), eq(reviewRequests.kind, kind))))[0]!;
  const merges = () => sent.filter((x) => x.type === "workspace.merge").length;
  /** The "merges keep failing" trigger: a failed merge attempt, or a merge_failed note, on the ticket. */
  const failedAttempts = (ticketId: string) =>
    db
      .select()
      .from(activity)
      .where(
        and(
          eq(activity.ticketId, ticketId),
          sql`(${activity.kind} = 'merge_line' and ${activity.detail}->>'event' = 'attempt_failed') or ${activity.kind} = 'merge_failed'`,
        ),
      );
  return { ...built, db, req, company, ceo, senior: senior!, worker, row, ownerHeld, cards, stuckCards, reviewRow, merges, failedAttempts };
}

describe("ownerReviewsPhrase", () => {
  it("names the reviews the one approval covers", () => {
    expect(ownerReviewsPhrase([])).toBeNull();
    expect(ownerReviewsPhrase(["code"])).toBe("Approves the code review");
    expect(ownerReviewsPhrase(["code", "security"])).toBe("Approves the code and security reviews");
    expect(ownerReviewsPhrase(["code", "security", "infra"])).toBe("Approves the code, security and infra reviews");
  });
});

describe("settleOwnerHeldReviews", () => {
  it("approves every owner-held kind on the newest round and leaves an agent's review alone", async () => {
    const c = await setup();
    const t = await c.ownerHeld(["code", "security"]);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "infra", reviewerAgentId: c.senior.id, round: 1, seq: 2, status: "pending" });
    const settled = await settleOwnerHeldReviews(c.db, t.id);
    expect(settled.sort()).toEqual(["code", "security"]);
    expect(await c.reviewRow(t.id, "code")).toMatchObject({ status: "approved" });
    expect(await c.reviewRow(t.id, "security")).toMatchObject({ status: "approved" });
    expect(await c.reviewRow(t.id, "infra")).toMatchObject({ status: "pending" });
    // An agent's review is still open, so nothing is signed off ahead of it.
    expect(await c.db.select().from(ticketReviews).where(and(eq(ticketReviews.ticketId, t.id), eq(ticketReviews.reviewer, "the owner")))).toHaveLength(0);
  });

  it("records the owner's approval as the sign-off once every review is settled", async () => {
    const c = await setup();
    const t = await c.ownerHeld(["code", "security"]);
    await settleOwnerHeldReviews(c.db, t.id);
    const owner = await c.db.select().from(ticketReviews).where(and(eq(ticketReviews.ticketId, t.id), eq(ticketReviews.reviewer, "the owner")));
    expect(owner).toHaveLength(1);
    expect(owner[0]).toMatchObject({ verdict: "approved" });
  });
});

describe("a no-repo ticket whose reviews the owner holds", () => {
  it("names every kind the card settles", async () => {
    const c = await setup({ repo: false });
    const t = await c.ownerHeld(["code", "security"]);
    await c.sweeps.run();
    const [card] = await c.cards(t.id, "open");
    expect(card!.question).toContain("also approves the code and security reviews");
  });

  it("one approval settles both reviews and finishes the ticket, with no retry card or merge-failure alert", async () => {
    const c = await setup({ repo: false });
    const t = await c.ownerHeld(["code", "security"]);
    await c.sweeps.run();
    const [card] = await c.cards(t.id, "open");
    expect((await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve and merge" })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(await c.reviewRow(t.id, "code")).toMatchObject({ status: "approved" });
    expect(await c.reviewRow(t.id, "security")).toMatchObject({ status: "approved" });
    expect(await c.stuckCards()).toHaveLength(0);
    expect(await c.cards(t.id, "answered")).toHaveLength(1);
  });
});

describe("a merge blocked only by an unanswered owner-held review", () => {
  it("is the owner's wait: it raises the one card and no retry card or failure alert", async () => {
    const c = await setup({ repo: false });
    const t = await c.ownerHeld(["code", "security"]);
    // No sweep, no card yet: land once, then again and again, as repeated presses of "Approve and merge" were.
    for (let i = 0; i < 4; i++) await c.review.land(t.id, "the owner").catch(() => undefined);
    // The owner's card exists (raised by the sign-off path) and nothing else does.
    expect(await c.cards(t.id, "open")).toHaveLength(1);
    expect(await c.stuckCards()).toHaveLength(0);
    expect(await c.failedAttempts(t.id)).toHaveLength(0);
    expect((await c.row(t.id)).systemState).toBe("review");
    // And one approval on that card settles both kinds and finishes it.
    const [card] = await c.cards(t.id, "open");
    await c.req("POST", `/api/decisions/${card!.id}/answer`, { answer: "Approve and merge" });
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(await c.cards(t.id, "open")).toHaveLength(0);
    expect(await c.stuckCards()).toHaveLength(0);
  });
});

describe("a repo ticket with an owner-held security review and no card", () => {
  it("does not loop: it raises the one card, and one approval settles it", async () => {
    const c = await setup();
    const t = await c.ownerHeld(["security"]);
    for (let i = 0; i < 3; i++) await c.review.land(t.id, "the owner").catch(() => undefined);
    const open = await c.cards(t.id, "open");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("also approves the security review");
    expect(await c.stuckCards()).toHaveLength(0);
    expect(await c.failedAttempts(t.id)).toHaveLength(0);
    await c.req("POST", `/api/decisions/${open[0]!.id}/answer`, { answer: "Approve and merge" });
    await vi.waitFor(async () => expect((await c.row(t.id)).systemState).toBe("done"));
    expect(await c.reviewRow(t.id, "security")).toMatchObject({ status: "approved" });
    expect(c.merges()).toBe(1);
  });

  // Dougal's round-1 finding 1: an agent already approved the code review (stamped its own head); the owner holds the
  // security review. The owner's one approval must settle security on the same head, or passedHead() reads a mixed round
  // and the merge bounces the ticket back to in_progress as "different commits".
  it("settles the owner-held security on the agent's reviewed head, and merges", async () => {
    const c = await setup();
    const held = await c.ownerHeld(["security"]);
    await c.db.insert(reviewRequests).values({ ticketId: held.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 5, status: "approved", head: DIFF.head, readHead: DIFF.head, decidedAt: new Date() });
    const settled = await settleOwnerHeldReviews(c.db, held.id, new Date(), DIFF.head);
    expect(settled).toEqual(["security"]);
    expect(await c.reviewRow(held.id, "security")).toMatchObject({ status: "approved", head: DIFF.head });
    const open = await c.cards(held.id, "open");
    expect(open).toHaveLength(0);
    await c.review.land(held.id, "the owner").catch(() => undefined);
    await vi.waitFor(async () => expect((await c.row(held.id)).systemState).toBe("done"));
    expect(c.merges()).toBe(1);
    expect(await c.stuckCards()).toHaveLength(0);
    expect(await c.failedAttempts(held.id)).toHaveLength(0);
  });
});

describe("a repo ticket with an agent review still open while the owner answers", () => {
  // Dougal's round-1 finding 2: the owner's approval settles only the reviews they hold. An agent review still pending is
  // that reviewer's wait: the ticket must not bounce (high risk → retry card + alert) nor merge/close past it.
  it("settles the owner-held review but does not land while an agent's review is pending", async () => {
    const c = await setup();
    const t = await c.ownerHeld(["security"]);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.senior.id, round: 1, seq: 5, status: "pending" });
    // The owner's card is raised for the security review they hold, even while the code review is still open.
    await c.sweeps.run();
    const open = await c.cards(t.id, "open");
    expect(open).toHaveLength(1);
    await c.req("POST", `/api/decisions/${open[0]!.id}/answer`, { answer: "Approve and merge" });
    await new Promise((r) => setTimeout(r, 20));
    // Security settled, code still the reviewer's wait, ticket still in review, nothing merged, no retry card or alert.
    expect(await c.reviewRow(t.id, "security")).toMatchObject({ status: "approved" });
    expect(await c.reviewRow(t.id, "code")).toMatchObject({ status: "pending" });
    expect((await c.row(t.id)).systemState).toBe("review");
    expect(c.merges()).toBe(0);
    expect(await c.stuckCards()).toHaveLength(0);
    expect(await c.failedAttempts(t.id)).toHaveLength(0);
  });
});
