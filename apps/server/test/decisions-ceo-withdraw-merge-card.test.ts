import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, reviewHolds, reviewHoldWaits, reviewRequests, tickets } from "../src/db/schema.js";
import { CHECK_AGAIN, CHECK_SEND_BACK, raiseMergeStuck } from "../src/services/decisions.js";
import { createHold, openHold, releaseReadyHolds } from "../src/services/review-holds.js";
import { issueRunToken } from "../src/mcp.js";

// BOS-4263: the CEO can withdraw a merge-retry card (`check_stuck`) when `replacedBy` names an open
// shared-fault card (BOS-3247) or GitHub CI-pause card (BOS-4238), keeping the ticket held and its
// approvals intact. Without such an open card, withdrawal stays refused.

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
  });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { username: "leon", password: "correct horse battery" },
  });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({
      method,
      url,
      headers: { cookie },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const clients: Client[] = [];
  const mcp = async (agentId: string, companyId = company.id) => {
    const token = await issueRunToken(db, { companyId, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const ticket = async (title: string) =>
    (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id })).json() as { id: string; title: string };
  return { ...built, db, close, req, company, ceo, worker, reviewer, project, mcp, clients, ticket };
}

type C = Awaited<ReturnType<typeof setup>>;
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]?.text ?? "";
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const cardRow = async (c: C, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!;
const ticketRow = async (c: C, id: string) => (await c.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const ceoWithdraw = async (c: C, args: { id: string; note: string; replacedBy?: string }) =>
  (await c.mcp(c.ceo.id)).callTool({ name: "decisions", arguments: { action: "withdraw", ...args } });

async function approvedReviewTicket(c: C, title: string) {
  const t = await c.ticket(title);
  await c.work.updateTicket(t.id, { state: "review", overLimit: true });
  const [rr] = await c.db
    .insert(reviewRequests)
    .values({
      ticketId: t.id,
      kind: "code",
      reviewerAgentId: c.reviewer.id,
      round: 1,
      status: "approved",
      decidedAt: new Date(),
    })
    .returning();
  return { ticket: t, review: rr! };
}

async function insertMergeCard(c: C, ticketId: string, opts: { rung?: "ceo" | "owner" | null } = {}) {
  const rung = opts.rung === undefined ? "owner" : opts.rung;
  const nowIso = new Date().toISOString();
  const [d] = await c.db
    .insert(decisions)
    .values({
      companyId: c.company.id,
      kind: "question",
      question: '"Work item" was approved, but its merge didn\'t finish (remote: Your account is suspended). This isn\'t a problem with the agent\'s work.',
      options: [CHECK_AGAIN, CHECK_SEND_BACK],
      recommendedOption: CHECK_AGAIN,
      tier: rung === "ceo" ? "ceo" : "owner",
      dedupeKey: `merge-stuck:${ticketId}`,
      context: {
        type: "check_stuck",
        ticketId,
        command: "",
        output: "remote: Your account is suspended",
        ...(rung ? { ladder: { rung, since: nowIso, minutes: 60, ticketId, about: [], hops: [] } } : {}),
      },
    })
    .returning();
  return d!;
}

async function insertSharedFaultCard(c: C, opts: { companyId?: string; status?: "open" | "answered" | "withdrawn"; kind?: "alert:fault" | "alert:fault_owner"; faultKind?: string; raisedByAgentId?: string | null } = {}) {
  const [d] = await c.db
    .insert(decisions)
    .values({
      companyId: opts.companyId ?? c.company.id,
      kind: "question",
      status: opts.status ?? "open",
      raisedByAgentId: opts.raisedByAgentId ?? null,
      question: "The same check failure is on 2 tickets within 2 hours: check-step:test:no space left on device.",
      options: ["Got it", "Not a fault"],
      recommendedOption: "Got it",
      tier: opts.kind === "alert:fault_owner" ? "owner" : "ceo",
      context: {
        type: "question",
        decisionsKind: opts.kind ?? "alert:fault",
        fault: { kind: opts.faultKind ?? "shared-check-failure", key: "check-step:test:enospc" },
      },
    })
    .returning();
  return d!;
}

async function insertCiPauseCard(c: C, opts: { companyId?: string; status?: "open" | "answered" | "withdrawn"; dedupeKey?: string; raisedByAgentId?: string | null } = {}) {
  const companyId = opts.companyId ?? c.company.id;
  const [d] = await c.db
    .insert(decisions)
    .values({
      companyId,
      kind: "question",
      status: opts.status ?? "open",
      raisedByAgentId: opts.raisedByAgentId ?? null,
      question: 'GitHub refused the second account\'s token for Boss Man (it said: "Your account was suspended"). GitHub CI is paused.',
      options: ["Done, it's applied", "A step failed"],
      recommendedOption: "Done, it's applied",
      tier: "owner",
      dedupeKey: opts.dedupeKey ?? `owner-todo:ci-token-paused:${companyId}:${new Date().toISOString()}`,
      context: { type: "owner_todo", ofDecisionId: "system", steps: ["Rotate GIT_CI_TOKEN."], ownerMustDo: true },
    })
    .returning();
  return d!;
}

describe("CEO withdraws merge-retry cards covered by a shared-fault or CI-pause card (BOS-4263)", () => {
  it("withdraws an owner-rung merge card when replacedBy names an open shared-fault card (full or short id), keeping the ticket held and approved", async () => {
    const c = (ctx = await setup());
    const { ticket, review } = await approvedReviewTicket(c, "Shared fault ticket");
    const merge = await insertMergeCard(c, ticket.id, { rung: "owner" });
    const fault = await insertSharedFaultCard(c, { kind: "alert:fault_owner" });

    const r = await ceoWithdraw(c, {
      id: merge.id,
      note: "Covered by the open shared-fault card for the same check failure.",
      replacedBy: `card:${fault.id.slice(0, 8)}`,
    });
    expect(isError(r), textOf(r)).toBe(false);

    const afterCard = await cardRow(c, merge.id);
    expect(afterCard.status).toBe("withdrawn");
    expect(afterCard.dedupeKey).toBeNull();
    expect((afterCard.context as { closedNotice?: { newer?: { decisionId?: string } } }).closedNotice?.newer?.decisionId).toBe(fault.id);

    // Ticket stays in review, keeps its approval, and is now held on the shared-fault card.
    expect((await ticketRow(c, ticket.id)).systemState).toBe("review");
    const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.id, review.id));
    expect(rr!.status).toBe("approved");
    const hold = await openHold(c.db, ticket.id);
    expect(hold).not.toBeNull();
    const waits = await c.db.select().from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, hold!.id));
    expect(waits.map((w) => w.blockerDecisionId)).toContain(fault.id);

    // While the shared-fault card stays open, releaseReadyHolds keeps the ticket held.
    const startedWhileOpen: string[] = [];
    expect(await releaseReadyHolds(c.db, async (id) => startedWhileOpen.push(id), ticket.id)).toEqual([]);
    expect(startedWhileOpen).toEqual([]);

    // Once the shared-fault card closes, releaseReadyHolds releases the hold and restarts the merge.
    await c.db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.id, fault.id));
    const startedAfterClose: string[] = [];
    expect(await releaseReadyHolds(c.db, async (id) => startedAfterClose.push(id), ticket.id)).toEqual([ticket.id]);
    expect(startedAfterClose).toEqual([ticket.id]);
  });

  it("BOS-4538: withdraws a merge card when replacedBy names a grouped undelivered-wakes card holding shared-check-failure as the second member, and refuses one without it", async () => {
    const c = (ctx = await setup());
    const { ticket, review } = await approvedReviewTicket(c, "Grouped shared fault ticket");
    const merge = await insertMergeCard(c, ticket.id, { rung: "owner" });

    const [groupedWithoutShared] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        status: "open",
        raisedByAgentId: null,
        question: "2 undelivered wakes for Engineer (its wake did not start within 10 minutes).",
        options: ["Got it", "Not a fault"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: {
          type: "question",
          decisionsKind: "alert:fault",
          fault: { kind: "blocker-done-not-moved", key: `undelivered-wakes:${c.worker.id}` },
          undeliveredWakes: {
            agentId: c.worker.id,
            agentName: "Engineer",
            grouped: true,
            members: [
              { cardId: randomUUID(), key: "blocker-done-not-moved:t1", kind: "blocker-done-not-moved", ticketId: null, label: "Ticket 1", why: "its wake did not start within 10 minutes", question: "Ticket 1 stuck", clearWhen: [] },
              { cardId: randomUUID(), key: "no-landing:t2", kind: "no-landing", ticketId: null, label: "Ticket 2", why: "its wake did not start within 10 minutes", question: "Ticket 2 stuck", clearWhen: [] },
            ],
          },
        },
      })
      .returning();

    const refused = await ceoWithdraw(c, {
      id: merge.id,
      note: "Trying to withdraw against a grouped card with no shared-check-failure member.",
      replacedBy: `card:${groupedWithoutShared!.id}`,
    });
    expect(isError(refused), textOf(refused)).toBe(true);
    expect((await cardRow(c, merge.id)).status).toBe("open");

    const [groupedWithSharedSecond] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        status: "open",
        raisedByAgentId: null,
        question: "2 undelivered wakes for Engineer (its wake did not start within 10 minutes).",
        options: ["Got it", "Not a fault"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: {
          type: "question",
          decisionsKind: "alert:fault",
          fault: { kind: "blocker-done-not-moved", key: `undelivered-wakes:${c.worker.id}` },
          undeliveredWakes: {
            agentId: c.worker.id,
            agentName: "Engineer",
            grouped: true,
            members: [
              { cardId: randomUUID(), key: "blocker-done-not-moved:t1", kind: "blocker-done-not-moved", ticketId: null, label: "Ticket 1", why: "its wake did not start within 10 minutes", question: "Ticket 1 stuck", clearWhen: [] },
              { cardId: randomUUID(), key: "check-step:test:enospc", kind: "shared-check-failure", ticketId: null, label: "Shared CI failure", why: "its wake did not start within 10 minutes", question: "Shared check failure", clearWhen: [] },
            ],
          },
        },
      })
      .returning();

    const accepted = await ceoWithdraw(c, {
      id: merge.id,
      note: "Covered by the open grouped fault card carrying shared-check-failure.",
      replacedBy: `card:${groupedWithSharedSecond!.id}`,
    });
    expect(isError(accepted), textOf(accepted)).toBe(false);
    expect((await cardRow(c, merge.id)).status).toBe("withdrawn");
    expect((await ticketRow(c, ticket.id)).systemState).toBe("review");
    const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.id, review.id));
    expect(rr!.status).toBe("approved");
    const hold = await openHold(c.db, ticket.id);
    expect(hold).not.toBeNull();
    const waits = await c.db.select().from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, hold!.id));
    expect(waits.map((w) => w.blockerDecisionId)).toContain(groupedWithSharedSecond!.id);
  });

  it("withdraws a merge card (CEO rung or owner rung) when replacedBy names an open GitHub CI-pause card", async () => {
    const c = (ctx = await setup());
    const { ticket: t1, review: r1 } = await approvedReviewTicket(c, "Paused ticket on owner rung");
    const { ticket: t2, review: r2 } = await approvedReviewTicket(c, "Paused ticket on CEO rung");
    const m1 = await insertMergeCard(c, t1.id, { rung: "owner" });
    const [m2] = await raiseMergeStuck(c.db, { id: t2.id, title: t2.title, companyId: c.company.id }, "remote: Your account is suspended");
    const pause = await insertCiPauseCard(c);

    for (const [cardId, ticketId, reviewId] of [
      [m1.id, t1.id, r1.id],
      [m2!.id, t2.id, r2.id],
    ] as const) {
      const res = await ceoWithdraw(c, {
        id: cardId,
        note: "Covered by the open GitHub CI-pause card for the suspended second account.",
        replacedBy: `card:${pause.id}`,
      });
      expect(isError(res), textOf(res)).toBe(false);
      expect((await cardRow(c, cardId)).status).toBe("withdrawn");
      expect((await ticketRow(c, ticketId)).systemState).toBe("review");
      const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.id, reviewId));
      expect(rr!.status).toBe("approved");
      const hold = await openHold(c.db, ticketId);
      expect(hold).not.toBeNull();
      const waits = await c.db.select().from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, hold!.id));
      expect(waits.map((w) => w.blockerDecisionId)).toContain(pause.id);
    }
  });

  it("preserves an existing reviewer hold and approvals unchanged when withdrawing a covered merge card", async () => {
    const c = (ctx = await setup());
    const { ticket, review } = await approvedReviewTicket(c, "Reviewer-held ticket");
    const existingHold = await createHold(c.db, {
      ticketId: ticket.id,
      reviewRequestId: review.id,
      reviewerAgentId: c.reviewer.id,
      reason: "Wait for database migration window",
      releaseAt: new Date(Date.now() + 86_400_000),
      waits: [],
    });
    const merge = await insertMergeCard(c, ticket.id, { rung: "owner" });
    const fault = await insertSharedFaultCard(c);

    const res = await ceoWithdraw(c, {
      id: merge.id,
      note: "Covered by the open shared-fault card for the gate failure.",
      replacedBy: `card:${fault.id}`,
    });
    expect(isError(res), textOf(res)).toBe(false);
    expect((await cardRow(c, merge.id)).status).toBe("withdrawn");
    expect((await ticketRow(c, ticket.id)).systemState).toBe("review");

    // Reviewer's hold and approval remain completely intact.
    const [holdNow] = await c.db.select().from(reviewHolds).where(eq(reviewHolds.id, existingHold.id));
    expect(holdNow!.status).toBe("open");
    expect(holdNow!.reviewerAgentId).toBe(c.reviewer.id);
    expect(holdNow!.reason).toBe("Wait for database migration window");
    const [rr] = await c.db.select().from(reviewRequests).where(eq(reviewRequests.id, review.id));
    expect(rr!.status).toBe("approved");
  });

  it("refuses to withdraw a merge card when no open shared-fault or CI-pause card is named", async () => {
    const c = (ctx = await setup());
    const { ticket } = await approvedReviewTicket(c, "Unprotected merge card");
    const merge = await insertMergeCard(c, ticket.id, { rung: "owner" });
    const otherMerge = await insertMergeCard(c, (await approvedReviewTicket(c, "Second ticket")).ticket.id, { rung: "ceo" });
    const closedFault = await insertSharedFaultCard(c, { status: "answered" });
    const closedPause = await insertCiPauseCard(c, { status: "answered" });
    const otherFault = await insertSharedFaultCard(c, { faultKind: "no-landing" });
    const otherTodo = await insertCiPauseCard(c, { dedupeKey: `owner-todo:ci-identity:${c.company.id}` });
    const agentQuestion = await c.decisions.raise({
      companyId: c.company.id,
      agentId: c.worker.id,
      question: "Should we switch providers?",
      options: ["Yes", "No"],
      recommended: "Yes",
      triedFirst: "Checked docs.",
    });
    const forgedFault = await insertSharedFaultCard(c, { raisedByAgentId: c.worker.id });
    const { company: otherCo } = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const crossCompanyFault = await insertSharedFaultCard(c, { companyId: otherCo.id });
    const crossCompanyPause = await insertCiPauseCard(c, { companyId: otherCo.id });

    const cases: Array<[string, string | undefined]> = [
      ["no replacedBy", undefined],
      ["replacedBy none", "none"],
      ["itself", `card:${merge.id}`],
      ["another merge card", `card:${otherMerge.id}`],
      ["closed shared-fault card", `card:${closedFault.id}`],
      ["closed CI-pause card", `card:${closedPause.id}`],
      ["unrelated fault kind", `card:${otherFault.id}`],
      ["unrelated owner_todo", `card:${otherTodo.id}`],
      ["agent question card", `card:${agentQuestion.id}`],
      ["agent-raised fault card", `card:${forgedFault.id}`],
      ["cross-company shared-fault card", `card:${crossCompanyFault.id}`],
      ["cross-company CI-pause card", `card:${crossCompanyPause.id}`],
    ];
    for (const [label, replacedBy] of cases) {
      const r = await ceoWithdraw(c, {
        id: merge.id,
        note: "Trying to withdraw the merge card without a valid open covering card.",
        ...(replacedBy !== undefined ? { replacedBy } : {}),
      });
      expect(isError(r), `${label}: ${textOf(r)}`).toBe(true);
      expect((await cardRow(c, merge.id)).status, label).toBe("open");
    }
  });

  it("still refuses non-merge stale-only cards (review_loop, risk_review) even when replacedBy names an open shared-fault or CI-pause card", async () => {
    const c = (ctx = await setup());
    const { ticket } = await approvedReviewTicket(c, "High-risk ticket");
    const pause = await insertCiPauseCard(c);
    const fault = await insertSharedFaultCard(c);
    const [signoff] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "approval",
        question: "Sign off the release",
        options: ["Approve and merge", "Send it back"],
        recommendedOption: "Approve and merge",
        tier: "owner",
        context: { type: "risk_review", ticketId: ticket.id, reviewer: "the owner" },
      })
      .returning();
    const [loop] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "Review looks stuck: send it back again, or stop work?",
        options: ["Send it back again", "Stop work on it"],
        recommendedOption: "Send it back again",
        tier: "owner",
        context: { type: "review_loop", ticketId: ticket.id, message: "still wrong", reviewer: "the reviewer" },
      })
      .returning();

    for (const [card, cover] of [
      [signoff!, pause],
      [loop!, fault],
    ] as const) {
      const r = await ceoWithdraw(c, {
        id: card.id,
        note: "Trying to clear a non-merge card under a covering card.",
        replacedBy: `card:${cover.id}`,
      });
      expect(isError(r), textOf(r)).toBe(true);
      expect((await cardRow(c, card.id)).status).toBe("open");
    }
  });

  it("refuses a non-CEO agent attempting to withdraw a covered merge card", async () => {
    const c = (ctx = await setup());
    const { ticket } = await approvedReviewTicket(c, "Non-CEO withdraw attempt");
    const merge = await insertMergeCard(c, ticket.id, { rung: "ceo" });
    const pause = await insertCiPauseCard(c);

    await expect(
      c.decisions.withdrawCard({
        id: merge.id,
        companyId: c.company.id,
        agentId: c.worker.id,
        note: "Worker attempting to withdraw a covered merge card.",
        replacement: { replacedBy: `card:${pause.id}` },
      }),
    ).rejects.toThrow(/Only the CEO/);
    expect((await cardRow(c, merge.id)).status).toBe("open");
  });
});
