import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, companies, decisions, engagements, notifications,projects, reviewHolds, reviewHoldWaits, reviewRequests, settings, ticketDependencies, tickets, wakes, wikiPages } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { raiseReportCard } from "../src/services/chat-report-back.js";
import { closeInvalidCards } from "../src/services/card-validity.js";
import { CHASE, DROP, LET_CEO_DECIDE, raiseMergeStuck, REASSIGN } from "../src/services/decisions.js";
const LEAVE_IT = "Leave it";
import { NOT_A_FAULT } from "../src/services/alert-kinds.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { cleanupOwnerDecisionsQueueOnce, QUEUE_CLEANUP_DONE, REPORT_CARD_CLEANUP_NOTE, STALE_BLOCKER_CLEANUP_NOTE } from "../src/services/queue-cleanup.js";

// BOS-4286: Owner's Decisions queue hardening:
// 1. Stale-blocker alerts go to the CEO only, never the owner's queue, never climb, and can be settled/withdrawn by the CEO.
// 2. Approved blockers held only by a gate push refusal (account suspended), shared gate fault or active merge pause raise no stale-blocker alert.
// 3. The CEO can withdraw a "Got it" report_ready card once its ticket is done (reading the ticket's real state), and is refused when it isn't.
// 4. One-off clean-up closes already-open stale-blocker alerts and done-ticket report cards, recording the reason in the audit list, and runs once.

const HOUR = 3_600_000;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  const advance = (ms: number) => (offset += ms);
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    limits: { quickBatchMs: 0 },
    workspaceRoot: "/ws",
    now: clock,
  });
  const baseUrl = await built.app.listen({ port: 0, host: "127.0.0.1" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "Boss Man Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Development" })).json() as { id: string };
  await db.update(projects).set({ repoUrl: "https://example.com/org/repo.git" }).where(eq(projects.id, project.id));
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Reviewer" })).json() as { id: string };
  const ticket = async (body: Record<string, unknown>) =>
    (await req("POST", `/api/projects/${project.id}/tickets`, body)).json() as { id: string; title: string };
  const sweep = async () =>
    (await req("POST", "/api/sweep")).json() as { staleBlockers: { open: number; raised: number } };
  const ownerQueue = async () => (await req("GET", "/api/decisions")).json() as Array<{ id: string; kind: string; question: string }>;
  const ownerStaleCards = async () => (await ownerQueue()).filter((r) => r.kind === "stale_blocker");
  const ceoMcp = async () => {
    const token = await issueRunToken(db, { companyId: company.id, agentId: ceo.id, runId: randomUUID() });
    const client = new Client({ name: "ceo-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return client;
  };
  return { ...built, db, close, req, company, ceo, worker, reviewer, project, ticket, sweep, ownerQueue, ownerStaleCards, ceoMcp, clock, advance };
}

type C = Awaited<ReturnType<typeof setup>>;

async function makeBlockedPair(c: C, blockerOpts: Record<string, unknown> = {}) {
  const blocker = await c.ticket({ title: "Blocker ticket", assigneeAgentId: c.worker.id, ...blockerOpts });
  const waiting = await c.ticket({ title: "Waiting ticket", state: "blocked", assigneeAgentId: c.worker.id });
  await c.req("POST", `/api/tickets/${waiting.id}/dependencies`, { ticketId: blocker.id });
  return { blocker, waiting };
}

async function approveBlocker(c: C, blockerId: string) {
  await c.db.update(tickets).set({ systemState: "review", branch: `bossman/${blockerId}` }).where(eq(tickets.id, blockerId));
  await c.db.insert(reviewRequests).values({
    ticketId: blockerId,
    round: 1,
    kind: "code",
    reviewerAgentId: c.reviewer.id,
    status: "approved",
    decidedAt: c.clock(),
  });
}

describe("BOS-4286 rule 1: stale-blocker alerts are CEO-only, never on the owner's queue and never climb", () => {
  it("keeps stale-blocker alerts off the owner's queue, tally, view owner list and notifications, and never climbs on ladder sweeps", async () => {
    const c = (ctx = await setup());
    await makeBlockedPair(c);
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });

    // Owner's queue, HTTP /api/decisions, tally and owner notifications must not include it.
    const [raised] = await c.db.select().from(decisions).where(eq(decisions.kind, "stale_blocker"));
    expect(await c.ownerStaleCards()).toEqual([]);
    const queued = (await c.decisions.queue({ companyId: c.company.id })) as Array<{ id: string }>;
    expect(queued.map((r) => r.id)).not.toContain(raised!.id);
    const tally = await c.decisions.queueTally({ companyId: c.company.id });
    expect(tally.open + tally.waiting).toBe(queued.length);
    await c.notes.syncDecisions();
    expect(await c.db.select().from(notifications).where(eq(notifications.decisionId, raised!.id))).toEqual([]);

    // CEO's list sees it (with "Owner sees it: no" and CEO-only note), while view: "owner" leaves it out.
    const mcp = await c.ceoMcp();
    try {
      const ownerView = await mcp.callTool({ name: "decisions", arguments: { action: "list", view: "owner" } });
      expect((ownerView as { isError?: boolean }).isError).not.toBe(true);
      expect(JSON.stringify(ownerView)).not.toContain("Blocker ticket");
      const allView = await mcp.callTool({ name: "decisions", arguments: { action: "list" } });
      const allText = JSON.stringify(allView);
      expect(allText).toContain("Blocker ticket");
      expect(allText).toContain("Owner sees it: no, this is for the CEO only and never climbs to the owner");
    } finally {
      await mcp.close();
    }

    // Even after hours pass and alert ladder sweeps run, it never climbs to the owner.
    const [card] = await c.db.select().from(decisions).where(eq(decisions.kind, "stale_blocker"));
    expect((card!.context as { ladder: { rung: string; topRung: string } }).ladder).toMatchObject({ rung: "ceo", topRung: "ceo" });
    c.advance(12 * HOUR);
    await c.alerts.sweep();
    const [afterSweep] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
    expect((afterSweep!.context as { ladder: { rung: string; topRung: string } }).ladder).toMatchObject({ rung: "ceo", topRung: "ceo" });
    expect(await c.ownerStaleCards()).toEqual([]);

    // Escalating a stale-blocker card to the owner is refused.
    await expect(
      c.alerts.escalate(c.company.id, c.ceo.id, { alertId: card!.id, triedFirst: "Tried checking the blocker ticket first." }),
    ).rejects.toThrow(/CEO's alone/);
  });

  it("excludes even a legacy no-ladder stale_blocker row from the owner's queue and notifications", async () => {
    const c = (ctx = await setup());
    const { blocker, waiting } = await makeBlockedPair(c);
    const [legacy] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "stale_blocker",
        question: '"Blocker ticket" has blocked "Waiting ticket" with no activity for 25 hours.',
        options: [CHASE, REASSIGN, LET_CEO_DECIDE, DROP],
        recommendedOption: CHASE,
        tier: "ceo",
        context: { type: "stale_blocker", dependencyId: randomUUID(), blockedTicketId: waiting.id, blockerTicketId: blocker.id, blockerEngagementId: null },
      })
      .returning();
    const queued = (await c.decisions.queue({ companyId: c.company.id })) as Array<{ id: string }>;
    expect(queued.map((r) => r.id)).not.toContain(legacy!.id);
    const tally = await c.decisions.queueTally({ companyId: c.company.id });
    expect(tally.open + tally.waiting).toBe(queued.length);
    await c.notes.syncDecisions();
    expect(await c.db.select().from(notifications).where(eq(notifications.decisionId, legacy!.id))).toEqual([]);
  });

  it("lets the CEO settle stale-blocker alerts with Leave it, legacy Let the CEO decide, or withdraw via MCP", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    c.advance(25 * HOUR);
    await c.sweep();
    const [card] = await c.db.select().from(decisions).where(eq(decisions.kind, "stale_blocker"));
    expect(card!.options).toEqual([CHASE, REASSIGN, LEAVE_IT, DROP]);

    // Only the CEO sees the card, so raising it wakes the CEO, naming it.
    const ceoWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id));
    expect(ceoWakes.map((w) => w.note ?? "").join("\n")).toContain(card!.id);

    // 1. CEO answers "Leave it" -> closes card, restarts stale clock, wakes nobody, keeps dependency.
    let mcp = await c.ceoMcp();
    try {
      const wakesBefore = await c.db.select().from(wakes);
      const res = await mcp.callTool({ name: "decisions", arguments: { action: "answer", id: card!.id, answer: LEAVE_IT, note: "Waiting on an outside build window." } });
      expect((res as { isError?: boolean }).isError).not.toBe(true);
      const [closed] = await c.db.select().from(decisions).where(eq(decisions.id, card!.id));
      expect(closed!.status).toBe("answered");
      expect(closed!.answer).toBe(LEAVE_IT);
      expect(await c.db.select().from(wakes)).toEqual(wakesBefore);
      expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
      expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerTicketId, blocker.id))).toHaveLength(1);
    } finally {
      await mcp.close();
    }

    // 2. After another 25 hours, card re-raises; CEO can answer legacy "Let the CEO decide" without refusal.
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
    const [card2] = await c.db.select().from(decisions).where(and(eq(decisions.kind, "stale_blocker"), eq(decisions.status, "open")));
    mcp = await c.ceoMcp();
    try {
      const res2 = await mcp.callTool({ name: "decisions", arguments: { action: "answer", id: card2!.id, answer: LET_CEO_DECIDE, note: "CEO will handle this on the next check." } });
      expect((res2 as { isError?: boolean }).isError).not.toBe(true);
      expect((await c.db.select().from(decisions).where(eq(decisions.id, card2!.id)))[0]!.status).toBe("answered");
    } finally {
      await mcp.close();
    }

    // 3. After another 25 hours, CEO can withdraw a stale-blocker alert directly and the reason lands in the audit list.
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
    const [card3] = await c.db.select().from(decisions).where(and(eq(decisions.kind, "stale_blocker"), eq(decisions.status, "open")));
    mcp = await c.ceoMcp();
    try {
      const res3 = await mcp.callTool({
        name: "decisions",
        arguments: { action: "withdraw", id: card3!.id, note: "Blocker is already tracked in the release queue.", replacedBy: "none" },
      });
      expect((res3 as { isError?: boolean }).isError).not.toBe(true);
      expect((await c.db.select().from(decisions).where(eq(decisions.id, card3!.id)))[0]!.status).toBe("withdrawn");
      const audit = (await c.decisions.recentlyAdvised()) as Array<{ id: string; withdrawn?: { note: string } }>;
      expect(audit.find((e) => e.id === card3!.id)?.withdrawn?.note).toContain("release queue");
    } finally {
      await mcp.close();
    }

    // A withdrawal sticks: nothing comes back until the blocker has been quiet for a day again.
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
  });

  it("keeps a Leave it or a withdrawal settled when the blocker is another company's work", async () => {
    const c = (ctx = await setup());
    const waiting = await c.ticket({ title: "Waiting ticket", state: "blocked", assigneeAgentId: c.worker.id });
    const provider = ((await c.req("POST", "/api/companies", { name: "Hosting Co" })).json() as { company: { id: string } }).company;
    const [eng] = await c.db
      .insert(engagements)
      .values({ requesterCompanyId: c.company.id, providerCompanyId: provider.id, title: "Deploy it", scope: "Ship the release", status: "requested" })
      .returning();
    await c.db.insert(ticketDependencies).values({ blockedTicketId: waiting.id, blockerEngagementId: eng!.id });
    const settleOpenCard = async (args: Record<string, unknown>) => {
      const [card] = await c.db.select().from(decisions).where(and(eq(decisions.kind, "stale_blocker"), eq(decisions.status, "open")));
      const mcp = await c.ceoMcp();
      try {
        const res = await mcp.callTool({ name: "decisions", arguments: { id: card!.id, ...args } });
        expect((res as { isError?: boolean }).isError).not.toBe(true);
      } finally {
        await mcp.close();
      }
    };
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });

    for (const args of [{ action: "answer", answer: LEAVE_IT }, { action: "withdraw", note: "Already tracked with the provider.", replacedBy: "none" }]) {
      await settleOpenCard(args);
      expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
      c.advance(25 * HOUR);
      expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
    }
  });

  it("offers no Chase on the owner's own blocker ticket, where it would reach nobody", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await c.db.update(tickets).set({ assigneeAgentId: null, assignedToOwner: true }).where(eq(tickets.id, blocker.id));
    c.advance(25 * HOUR);
    await c.sweep();
    const [card] = await c.db.select().from(decisions).where(eq(decisions.kind, "stale_blocker"));
    expect(card!.options).toEqual([REASSIGN, LEAVE_IT, DROP]);
    expect(card!.recommendedOption).toBe(LEAVE_IT);
  });
});

describe("BOS-4286 rule 2: no stale-blocker alert for approved blockers held only by merge pause, shared gate fault or push refusal", () => {
  it("suppresses stale-blocker alerts when an approved blocker is held only by refused gate pushes (account suspended) without BOS-4238/BOS-4254", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await approveBlocker(c, blocker.id);
    // Today's origin/main path when GitHub suspends the account: merge push fails and raises a check_stuck card.
    await raiseMergeStuck(c.db, { id: blocker.id, title: blocker.title, companyId: c.company.id }, "remote: Repository access blocked (account is suspended)");
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
  });

  it.each(["restart", "lock_timeout", "git_transport"])("raises the alert when an approved blocker only has a past %s failure and nothing open holds it", async (reason) => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await approveBlocker(c, blocker.id);
    await c.db.insert(activity).values({
      companyId: c.company.id,
      ticketId: blocker.id,
      kind: MERGE_LINE_KIND,
      summary: `Merge queue: merge attempt failed (${reason})`,
      detail: { event: "attempt_failed", reason },
      at: c.clock(),
    });
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
  });

  it("suppresses stale-blocker alerts when an approved blocker is held by a shared gate fault card or an active merge pause", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await approveBlocker(c, blocker.id);

    // 1. Company-level shared-check-failure fault card.
    const [fault] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "Shared check failure: GitHub CI pushes refused.",
        options: ["Got it"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: { type: "question", decisionsKind: "alert:fault", fault: { kind: "shared-check-failure" } },
      })
      .returning();
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });

    // Close the shared fault (and clear any merge-stuck card / gate_fault row / activity beat from unmergedApprovals on this runnerless app);
    // now without any fault, pause or merge-stuck card, the sweep raises the CEO-only stale-blocker alert.
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, fault!.id));
    await c.db.update(decisions).set({ status: "withdrawn" }).where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open")));
    await c.db.delete(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, MERGE_LINE_KIND)));
    await c.db.update(tickets).set({ lastActivityAt: new Date(c.clock().getTime() - 25 * HOUR) }).where(eq(tickets.id, blocker.id));
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });

    // 2. An active CI/merge-pause card withdraws the open stale-blocker alert too.
    await c.db.delete(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, MERGE_LINE_KIND)));
    const [pauseCard] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "GitHub merges are paused while the token is renewed.",
        options: ["Resume"],
        recommendedOption: "Resume",
        tier: "owner",
        dedupeKey: `owner-todo:ci-token-paused:${c.company.id}`,
        context: { type: "owner_todo", ofDecisionId: randomUUID(), steps: ["Renew the token"] },
      })
      .returning();
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });

    // 3. Company paused also suppresses alerts for approved blockers.
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, pauseCard!.id));
    await c.db.update(decisions).set({ status: "withdrawn" }).where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open")));
    await c.db.delete(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, MERGE_LINE_KIND)));
    await c.db.update(companies).set({ paused: true }).where(eq(companies.id, c.company.id));
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
  });

  it("suppresses stale-blocker alerts when an approved blocker has an open system review hold waiting on a fault decision card", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await approveBlocker(c, blocker.id);
    const [cover] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "Shared fault covering held merges.",
        options: ["Got it"],
        recommendedOption: "Got it",
        tier: "ceo",
        context: { type: "question" },
      })
      .returning();
    const [hold] = await c.db
      .insert(reviewHolds)
      .values({ ticketId: blocker.id, reviewRequestId: null, reviewerAgentId: null, reason: "Waiting on shared gate fault" })
      .returning();
    await c.db.insert(reviewHoldWaits).values({ holdId: hold!.id, blockerDecisionId: cover!.id });
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
  });

  it("suppresses stale-blocker alerts while a shared-gate-fault card stands after the owner answers Got it, and resumes once cleared or dismissed (BOS-4262)", async () => {
    const c = (ctx = await setup());
    const { blocker } = await makeBlockedPair(c);
    await approveBlocker(c, blocker.id);

    // Owner answered "Got it" on a shared-gate-fault card: status is "answered", clearedAt is null, so it still stands.
    const faultContext = {
      type: "question",
      decisionsKind: "alert:fault_owner",
      fault: { kind: "shared-gate-fault", projectId: c.project.id, key: `shared-gate-fault:${c.project.id}`, category: "push_refused", push: "main" },
    };
    const [card] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: "The git host refused a merge push.",
        options: ["Got it", NOT_A_FAULT],
        recommendedOption: "Got it",
        tier: "owner",
        status: "answered",
        answer: "Got it",
        answeredAt: c.clock(),
        context: faultContext,
      })
      .returning();

    // 1. Company-level standing gate fault (faultOrPauseCompanies) suppresses stale-blocker alerts even without a hold row.
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });

    // 2. System review hold waiting on the answered standing gate-fault card (systemDecisionHeld) also suppresses alerts.
    const [hold] = await c.db
      .insert(reviewHolds)
      .values({ ticketId: blocker.id, reviewRequestId: null, reviewerAgentId: null, reason: "Waiting on shared gate fault" })
      .returning();
    await c.db.insert(reviewHoldWaits).values({ holdId: hold!.id, blockerDecisionId: card!.id });
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });

    // 3. Once cleared by a succeeding push (clearedAt set), the card no longer stands so an idle unmerged blocker alerts again
    // (clearing any merge-stuck card / activity beat from unmergedApprovals on this runnerless app, as in the test above).
    await c.db
      .update(decisions)
      .set({ context: { ...faultContext, fault: { ...faultContext.fault, clearedAt: c.clock().toISOString(), clearedBy: blocker.id } } })
      .where(eq(decisions.id, card!.id));
    await c.db.update(decisions).set({ status: "withdrawn", dedupeKey: null }).where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open")));
    await c.db.delete(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, MERGE_LINE_KIND)));
    await c.db.update(tickets).set({ lastActivityAt: new Date(c.clock().getTime() - 25 * HOUR) }).where(eq(tickets.id, blocker.id));
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });

    // 4. Dismissed with "Not a fault" also does not stand.
    await c.db.update(decisions).set({ status: "withdrawn", dedupeKey: null }).where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open")));
    await c.db.update(decisions).set({ answer: NOT_A_FAULT, context: faultContext }).where(eq(decisions.id, card!.id));
    await c.db.delete(activity).where(and(eq(activity.ticketId, blocker.id), eq(activity.kind, MERGE_LINE_KIND)));
    await c.db.update(tickets).set({ lastActivityAt: new Date(c.clock().getTime() - 25 * HOUR) }).where(eq(tickets.id, blocker.id));
    expect((await c.sweep()).staleBlockers).toEqual({ open: 1, raised: 1 });
  }, 30_000);

  it("still raises a CEO-only stale-blocker alert for unapproved review blockers, manual reviewer holds, or code check failures (sign-off waits are held by BOS-4275)", async () => {
    const c = (ctx = await setup());
    // Shared fault is open, but blocker A is NOT approved yet (pending review).
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "question",
      question: "Shared check failure.",
      options: ["Got it"],
      recommendedOption: "Got it",
      tier: "ceo",
      context: { type: "question", decisionsKind: "alert:fault", fault: { kind: "shared-check-failure" } },
    });

    // A: in review, NOT approved.
    const pairA = await makeBlockedPair(c, { title: "Unapproved blocker" });
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, pairA.blocker.id));
    await c.db.insert(reviewRequests).values({ ticketId: pairA.blocker.id, round: 1, kind: "code", reviewerAgentId: c.reviewer.id, status: "pending" });

    // B: approved, but waiting on open owner sign-off (risk_review).
    const pairB = await makeBlockedPair(c, { title: "Sign-off blocker" });
    await approveBlocker(c, pairB.blocker.id);
    await c.db.insert(decisions).values({
      companyId: c.company.id,
      kind: "approval",
      question: "Sign off Sign-off blocker",
      options: ["Approve and merge", "Send back"],
      recommendedOption: "Approve and merge",
      tier: "owner",
      context: { type: "risk_review", ticketId: pairB.blocker.id, head: "a".repeat(40), files: 1 },
    });

    // C: approved, but held by a manual reviewer hold.
    const pairC = await makeBlockedPair(c, { title: "Manual-hold blocker" });
    await approveBlocker(c, pairC.blocker.id);
    await c.db.insert(reviewHolds).values({ ticketId: pairC.blocker.id, reviewRequestId: null, reviewerAgentId: c.reviewer.id, reason: "Wait for refactor" });

    c.advance(25 * HOUR);
    // A (unapproved) and C (manual hold) raise; B is covered by BOS-4275's open sign-off card rule.
    expect((await c.sweep()).staleBlockers).toEqual({ open: 2, raised: 2 });
    expect(await c.ownerStaleCards()).toEqual([]);

    // D: approved, no shared fault, failed due to check_failed (code failure, not a gate fault).
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.kind, "question"));
    const pairD = await makeBlockedPair(c, { title: "Code-fail blocker" });
    await approveBlocker(c, pairD.blocker.id);
    await c.db.insert(activity).values({
      companyId: c.company.id,
      ticketId: pairD.blocker.id,
      kind: MERGE_LINE_KIND,
      summary: "Merge queue: merge attempt failed (check_failed)",
      detail: { event: "attempt_failed", reason: "check_failed" },
      at: c.clock(),
    });
    c.advance(25 * HOUR);
    expect((await c.sweep()).staleBlockers.raised).toBe(1);
    expect(await c.ownerStaleCards()).toEqual([]);
  });
});

describe("BOS-4286 rule 3: CEO can withdraw a Got it report_ready card once its ticket is done (BOS-1225/BOS-3530/BOS-3970)", () => {
  it("allows CEO withdraw when the report card's ticket is done, refuses when the ticket is not done, and keeps CEO answer refused", async () => {
    const c = (ctx = await setup());
    const doneTicket = await c.ticket({ title: "Done report ticket", assigneeAgentId: c.worker.id });
    await c.db.insert(wikiPages).values({ companyId: c.company.id, slug: "reports/bos-1225-style", title: "Report", body: "Done.", ticketId: doneTicket.id });
    await c.db
      .update(tickets)
      .set({ systemState: "done", outcome: "completed", reportInChatAgentId: c.ceo.id, reportInChatAt: c.clock(), stateChangedAt: c.clock() })
      .where(eq(tickets.id, doneTicket.id));
    const [reportId] = await raiseReportCard(c.db, doneTicket.id, c.clock());
    expect(reportId).toBeDefined();

    // Auto-close sweep must still leave a newly raised report card open (preserves BOS-3690).
    expect(await closeInvalidCards(c.db, { now: c.clock }, { companyId: c.company.id })).toBe(0);

    // If the ticket is reopened (not done), the CEO's withdraw must be refused by reading real ticket state.
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, doneTicket.id));
    const mcp = await c.ceoMcp();
    try {
      const refusedWithdraw = await mcp.callTool({
        name: "decisions",
        arguments: { action: "withdraw", id: reportId!, note: "Trying to clear report while ticket is reopened.", replacedBy: "none" },
      });
      expect((refusedWithdraw as { isError?: boolean }).isError).toBe(true);
      expect(JSON.stringify(refusedWithdraw)).toContain("Withdraw it only when its ticket is finished or merged");

      // Move back to done: answering "Got it" as CEO stays refused (owner-only answer), while withdraw succeeds.
      await c.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, doneTicket.id));
      const refusedAnswer = await mcp.callTool({ name: "decisions", arguments: { action: "answer", id: reportId!, answer: "Got it", note: "Trying to answer" } });
      expect((refusedAnswer as { isError?: boolean }).isError).toBe(true);

      const ok = await mcp.callTool({
        name: "decisions",
        arguments: { action: "withdraw", id: reportId!, note: "Ticket is done and already reported to the owner in chat.", replacedBy: "none" },
      });
      expect((ok as { isError?: boolean }).isError).not.toBe(true);
    } finally {
      await mcp.close();
    }

    const [after] = await c.db.select().from(decisions).where(eq(decisions.id, reportId!));
    expect(after!.status).toBe("withdrawn");
    expect((await c.ownerQueue()).map((r) => r.id)).not.toContain(reportId);
    const audit = (await c.decisions.recentlyAdvised()) as Array<{ id: string; withdrawn?: { note: string } }>;
    expect(audit.find((e) => e.id === reportId!)?.withdrawn?.note).toContain("already reported to the owner in chat");
  });
});

describe("BOS-4286 rule 4: one-off queue clean-up closes open stale-blocker alerts and done-ticket report cards once", () => {
  it("closes legacy stale-blocker alerts and done-ticket report cards, records reasons in the audit list, keeps owner cards, and runs once", async () => {
    const c = (ctx = await setup());
    const { blocker, waiting } = await makeBlockedPair(c);
    c.advance(25 * HOUR);

    // 1. Open legacy stale-blocker card (no ladder, as on 14 Dec).
    const [legacyStale] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "stale_blocker",
        question: '"Blocker ticket" has blocked "Waiting ticket" with no activity for 36 hours.',
        options: [CHASE, REASSIGN, LET_CEO_DECIDE, DROP],
        recommendedOption: CHASE,
        tier: "ceo",
        context: { type: "stale_blocker", dependencyId: randomUUID(), blockedTicketId: waiting.id, blockerTicketId: blocker.id, blockerEngagementId: null },
      })
      .returning();

    // 2. Open report_ready card for a DONE ticket (like BOS-1225 / BOS-3530 / BOS-3970).
    const doneReportTicket = await c.ticket({ title: "Done report", assigneeAgentId: c.worker.id });
    await c.db
      .update(tickets)
      .set({ systemState: "done", outcome: "completed", noCode: true, reportInChatAgentId: c.ceo.id, reportInChatAt: c.clock(), stateChangedAt: c.clock() })
      .where(eq(tickets.id, doneReportTicket.id));
    const [doneReportId] = await raiseReportCard(c.db, doneReportTicket.id, c.clock());

    // 3. Open report_ready card whose ticket was reopened (NOT done -> must stay open).
    const openReportTicket = await c.ticket({ title: "Reopened report", assigneeAgentId: c.worker.id });
    const [openReport] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "question",
        question: 'APP-4 "Reopened report" is done.',
        options: ["Got it", "Ask a question"],
        recommendedOption: "Got it",
        tier: "owner",
        context: { type: "report_ready", ticketId: openReportTicket.id, ownerOnly: "owner_choice", ownerOnlyWhy: "owner asked" },
      })
      .returning();

    // 4. Open owner-only sign-off card (must stay open on the owner's queue).
    const [signoff] = await c.db
      .insert(decisions)
      .values({
        companyId: c.company.id,
        kind: "approval",
        question: "Approve and merge high-risk work",
        options: ["Approve and merge", "Send back"],
        recommendedOption: "Approve and merge",
        tier: "owner",
        context: { type: "risk_review", ticketId: blocker.id, head: "b".repeat(40), files: 2 },
      })
      .returning();

    const logs: string[] = [];
    const first = await cleanupOwnerDecisionsQueueOnce(c.db, (m) => logs.push(m), { now: c.clock });
    expect(first).toEqual({ applied: true, staleBlockers: 1, reportCards: 1 });
    expect(logs.join("\n")).toContain("closed 1 stale-blocker alert and 1 done-ticket report card");

    // Guard row written.
    const [guard] = await c.db.select().from(settings).where(eq(settings.key, QUEUE_CLEANUP_DONE));
    expect(guard).toBeDefined();

    // Closed cards are withdrawn and recorded in the owner's audit list with plain reasons.
    expect((await c.db.select().from(decisions).where(eq(decisions.id, legacyStale!.id)))[0]!.status).toBe("withdrawn");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, doneReportId!)))[0]!.status).toBe("withdrawn");
    const audit = (await c.decisions.recentlyAdvised()) as Array<{ id: string; withdrawn?: { by: string; note: string } }>;
    expect(audit.find((e) => e.id === legacyStale!.id)?.withdrawn?.note).toBe(STALE_BLOCKER_CLEANUP_NOTE);
    expect(audit.find((e) => e.id === doneReportId!)?.withdrawn?.note).toBe(REPORT_CARD_CLEANUP_NOTE);

    // Non-done report card and owner sign-off stay open.
    expect((await c.db.select().from(decisions).where(eq(decisions.id, openReport!.id)))[0]!.status).toBe("open");
    expect((await c.db.select().from(decisions).where(eq(decisions.id, signoff!.id)))[0]!.status).toBe("open");
    const remainingOwner = (await c.ownerQueue()).map((r) => r.id);
    expect(remainingOwner).toEqual(expect.arrayContaining([openReport!.id, signoff!.id]));
    expect(remainingOwner).not.toContain(legacyStale!.id);
    expect(remainingOwner).not.toContain(doneReportId);

    // Running a second time is a no-op and never touches newly raised cards after deploy.
    const futureTicket = await c.ticket({ title: "Future done report", assigneeAgentId: c.worker.id });
    await c.db
      .update(tickets)
      .set({ systemState: "done", outcome: "completed", noCode: true, reportInChatAgentId: c.ceo.id, reportInChatAt: c.clock(), stateChangedAt: c.clock() })
      .where(eq(tickets.id, futureTicket.id));
    const [futureReportId] = await raiseReportCard(c.db, futureTicket.id, c.clock());
    const second = await cleanupOwnerDecisionsQueueOnce(c.db, (m) => logs.push(m), { now: c.clock });
    expect(second).toEqual({ applied: false, staleBlockers: 0, reportCards: 0 });
    expect((await c.db.select().from(decisions).where(eq(decisions.id, futureReportId!)))[0]!.status).toBe("open");

    // The blocker has been idle over a day, but the card the clean-up just closed does not come straight back.
    expect((await c.sweep()).staleBlockers).toEqual({ open: 0, raised: 0 });
  });
});
