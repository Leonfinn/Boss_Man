import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, desc, eq, like } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { activity, agents, companies, decisions, objectives, projects, reviewRequests, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { MISSED_REASON, REVIEW_REASON, URGENT_IDLE_REASON } from "../src/services/scheduler.js";
import { openReviewLines, requestReviews, wakeReviewers } from "../src/services/review-kinds.js";
import type { Leader } from "../src/leader.js";

const HOUR = 3_600_000;
let ctx: Awaited<ReturnType<typeof setup>>;
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

async function setup(leader?: Leader, branchHead?: (ticketId: string) => Promise<string | null>) {
  const { db, close } = await openPglite();
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws", now: clock, leader, ...(branchHead ? { branchHead } : {}) });
  // BOS-3762: the owner rows without POST /api/setup's password hash (about 80 ms of CPU a test); no test here signs in.
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  /** A ticket assigned straight in the database, as if its "assigned" wake was lost. Idle for an hour. */
  const forgotten = async (title: string, set: Partial<typeof tickets.$inferInsert> = {}) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
    await db.update(tickets).set({ assigneeAgentId: worker.id, systemState: "ready", lastActivityAt: new Date(Date.now() - HOUR), ...set }).where(eq(tickets.id, t.id));
    return t.id;
  };
  const hire = async (name: string) => (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
  const missed = (ticketId?: string) => db.select().from(wakes).where(and(eq(wakes.reason, MISSED_REASON), ticketId ? eq(wakes.ticketId, ticketId) : undefined));
  /** The agent got the wake and ran (or the wake was dropped): it no longer waits in the queue. */
  const settle = () => db.update(wakes).set({ status: "launched" }).where(eq(wakes.status, "queued"));
  const stuckDecisions = () => db.select().from(decisions).where(like(decisions.dedupeKey, "missed:%"));
  const advance = (ms: number) => (offset += ms);
  return { ...built, db, close, req, company, worker, project, forgotten, hire, missed, settle, stuckDecisions, advance };
}

describe("missed-work sweep (R82)", () => {
  it("wakes the assignee of a forgotten ready ticket once, with a plain note", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Add checkout");
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1, gaveUp: 0 } });
    const [w] = await ctx.missed(id);
    expect(w).toMatchObject({ agentId: ctx.worker.id, ticketId: id, status: "queued" });
    expect(w!.note).toContain("Nothing is running on this ticket");
    expect(w!.note).toContain("last active at");
    // It waits in the queue, so the next pass leaves it alone.
    await ctx.sweeps.run();
    expect(await ctx.missed(id)).toHaveLength(1);
  });

  it("leaves alone a ticket waiting on a scheduled check", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Wait for CI", { systemState: "in_progress", monitorAt: new Date(Date.now() + HOUR), monitorNote: "CI on the PR" });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0 } });
    expect(await ctx.missed(id)).toHaveLength(0);
  });

  it("leaves alone tickets that are queued, running, recent, blocked, in review, awaiting a plan or unassigned", async () => {
    ctx = await setup();
    // The queued and running tickets have agents of their own, so only those tickets are in question.
    const [a, b] = [await ctx.hire("Queued"), await ctx.hire("Running")];
    const queued = await ctx.forgotten("Has a queued wake", { assigneeAgentId: a.id });
    await ctx.scheduler.wake({ agentId: a.id, ticketId: queued, reason: "assigned" });
    const running = await ctx.forgotten("Has a run", { assigneeAgentId: b.id });
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: b.id, ticketId: running });
    await ctx.forgotten("Updated just now", { lastActivityAt: new Date() });
    const ranRecently = await ctx.forgotten("Run just ended");
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: ctx.worker.id, ticketId: ranRecently, endedAt: new Date() });
    const waitsOnTicket = await ctx.forgotten("Waits on a ticket");
    const blocker = await ctx.forgotten("Blocker", { assigneeAgentId: null });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waitsOnTicket, blockerTicketId: blocker });
    const waitsOnDecision = await ctx.forgotten("Waits on a decision");
    const d = await ctx.decisions.raise({ companyId: ctx.company.id, agentId: ctx.worker.id, question: "Which one?", options: ["A"], recommended: "A" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: waitsOnDecision, blockerDecisionId: d.id });
    await ctx.forgotten("In review", { systemState: "review" });
    // BOS-4008: a plan-first ticket is awaiting plan approval only while an open plan card exists.
    const planAwaiting = await ctx.forgotten("Plan awaiting approval", { planFirst: true, plan: "Draft plan" });
    await ctx.db.insert(decisions).values({ companyId: ctx.company.id, kind: "approval", question: "Approve plan?", options: ["Approve plan", "Keep planning"], recommendedOption: "Approve plan", tier: "owner", status: "open", context: { type: "permission", plan: true, ticketId: planAwaiting, runnerId: randomUUID(), runId: randomUUID(), requestId: randomUUID() } });
    await ctx.forgotten("Nobody's", { assigneeAgentId: null });

    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    expect(await ctx.missed()).toEqual([]);

    // Once the blocker is done, the ticket it held up is forgotten work like any other.
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, blocker));
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1 } });
    expect((await ctx.missed()).map((w) => w.ticketId)).toEqual([waitsOnTicket]);
  });

  it("leaves a busy agent's other ready tickets alone, they're only waiting their turn", async () => {
    ctx = await setup();
    const a = await ctx.forgotten("Being worked on");
    await ctx.forgotten("Next up");
    await ctx.forgotten("After that");
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: ctx.worker.id, ticketId: a });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    // An owner chat doesn't keep an agent busy.
    await ctx.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.ticketId, a));
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: ctx.worker.id, purpose: "chat" });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1 } });
  });

  it("wakes an idle agent about one ticket per pass, the one serving the more important objective", async () => {
    ctx = await setup();
    const [p1, p3] = await ctx.db.insert(objectives).values([{ companyId: ctx.company.id, title: "Launch", priority: 1 }, { companyId: ctx.company.id, title: "Tidy up", priority: 3 }]).returning();
    const kr = async (objectiveId: string) => (await ctx.req("POST", `/api/objectives/${objectiveId}/key-results`, { title: "Done", target: 1 })).json() as { id: string };
    const low = await ctx.forgotten("Tidy", { keyResultId: (await kr(p3!.id)).id, lastActivityAt: new Date(Date.now() - 5 * HOUR) });
    const high = await ctx.forgotten("Launch it", { keyResultId: (await kr(p1!.id)).id });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1 } });
    expect((await ctx.missed()).map((w) => w.ticketId)).toEqual([high]);
    // Its wake is queued, so the other ticket waits until that run is over.
    await ctx.sweeps.run();
    expect((await ctx.missed()).map((w) => w.ticketId)).toEqual([high]);
    await ctx.settle();
    await ctx.sweeps.run();
    expect((await ctx.missed()).map((w) => w.ticketId).sort()).toEqual([high, low].sort());
  });

  it("wakes at most once per window, then gives up after two and tells the owner once", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Stuck for good");
    await ctx.sweeps.run();
    await ctx.settle();
    expect(await ctx.missed(id)).toHaveLength(1);

    ctx.advance(3 * HOUR);
    await ctx.sweeps.run();
    // BOS-1180: the idle-slot step may now start the ticket in between (a missed-work wake no longer stops it); let that run end so missed work's next window isn't held by a queued wake.
    await ctx.settle();
    expect(await ctx.missed(id)).toHaveLength(1);

    ctx.advance(2 * HOUR); // past the 4 hour window
    await ctx.sweeps.run();
    await ctx.settle();
    expect(await ctx.missed(id)).toHaveLength(2);
    expect(await ctx.stuckDecisions()).toEqual([]); // the second wake gets its window first

    ctx.advance(5 * HOUR);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 1 } });
    expect(await ctx.missed(id)).toHaveLength(2);
    const [told] = await ctx.stuckDecisions();
    expect(told).toMatchObject({ status: "open", kind: "question", companyId: ctx.company.id });
    expect(told!.question).toContain("looks stuck");

    // Not told again, and no more wakes while it's open, even after a day.
    ctx.advance(20 * HOUR);
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0, gaveUp: 0 } });
    expect(await ctx.stuckDecisions()).toHaveLength(1);
    expect(await ctx.missed(id)).toHaveLength(2);
  });

  it("does not wake a paused or retired agent, or a paused company's", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Waiting");
    await ctx.db.update(agents).set({ paused: true }).where(eq(agents.id, ctx.worker.id));
    await ctx.sweeps.run();
    await ctx.db.update(agents).set({ paused: false, retiredAt: new Date() }).where(eq(agents.id, ctx.worker.id));
    await ctx.sweeps.run();
    await ctx.db.update(agents).set({ retiredAt: null }).where(eq(agents.id, ctx.worker.id));
    await ctx.db.update(companies).set({ paused: true }).where(eq(companies.id, ctx.company.id));
    await ctx.sweeps.run();
    expect(await ctx.missed(id)).toEqual([]);

    await ctx.db.update(companies).set({ paused: false }).where(eq(companies.id, ctx.company.id));
    await ctx.sweeps.run();
    expect(await ctx.missed(id)).toHaveLength(1);
  });
});

describe("stalled review sweep", () => {
  it("re-wakes a reviewer who never gave a verdict, then tells the owner", async () => {
    ctx = await setup();
    const reviewer = await ctx.hire("Senior Developer");
    const id = await ctx.forgotten("Refresh the brief", { systemState: "review" });
    const [r] = await ctx.db.insert(reviewRequests).values({ ticketId: id, kind: "code", reviewerAgentId: reviewer.id, round: 1, createdAt: new Date(Date.now() - 2 * HOUR) }).returning();
    const reviewWakes = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, reviewer.id), eq(wakes.reason, REVIEW_REASON)));
    const settle = () => ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.reason, REVIEW_REASON));
    const told = () => ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "review-stall:%"));

    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 1 } });
    const [w] = await reviewWakes();
    expect(w!.note).toContain(`- ${id} "Refresh the brief": still waiting for your code review`);
    // Still queued, then too soon after the last wake.
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0 } });
    await settle();
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0 } });

    for (const n of [2, 3]) {
      ctx.advance(HOUR);
      expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 1 } });
      await settle();
      expect(await reviewWakes()).toHaveLength(n);
    }
    ctx.advance(HOUR);
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0, gaveUp: 1 } });
    expect((await told())[0]!.question).toContain("waiting for Senior Developer's code review");
    expect((await told())[0]!.recommendedOption).toBe("Leave it another hour");
    expect((await told())[0]!.recommendedWhy).toBe("the safe choice. Senior Developer's code review stays as it is for one more hour; nothing is lost");
    ctx.advance(HOUR);
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0, gaveUp: 0 } });

    // A verdict ends it.
    await ctx.db.update(reviewRequests).set({ status: "approved" }).where(eq(reviewRequests.id, r!.id));
    ctx.advance(30 * HOUR);
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0, gaveUp: 0 } });
  });
});

describe("stalled review sweep: a review that fell back to the CEO (BOS-1526)", () => {
  it("chases the busy stand-in with the reason, then raises a card after an hour", async () => {
    ctx = await setup();
    const policy = (await ctx.req("GET", `/api/companies/${ctx.company.id}/review-policy`)).json() as { medium: object };
    // The only listed infra reviewer is the ticket's own author, so the review falls back to the CEO.
    expect((await ctx.req("PUT", `/api/companies/${ctx.company.id}/review-policy`, { ...policy, medium: { ...policy.medium, kinds: { infra: [ctx.worker.id] } } })).statusCode).toBe(200);
    const [ceo] = await ctx.db.select().from(agents).where(and(eq(agents.companyId, ctx.company.id), eq(agents.role, "ceo")));
    const id = await ctx.forgotten("Build the worker", { systemState: "review", risk: "medium" });
    await ctx.db.insert(reviewRequests).values({ ticketId: id, kind: "infra", reviewerAgentId: ceo!.id, round: 1, createdAt: new Date(Date.now() - 31 * 60_000) });
    // The CEO is busy: a queued wake for something else.
    await ctx.db.insert(wakes).values({ companyId: ctx.company.id, agentId: ceo!.id, reason: "assigned", status: "queued", note: "busy elsewhere" });
    const reviewWakes = () => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, ceo!.id), eq(wakes.reason, REVIEW_REASON)));

    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 1 } });
    const [w] = await reviewWakes();
    expect(w!.note).toContain("as a stand-in");
    expect(w!.note).toContain("Engineer worked on it");
    await ctx.db.update(wakes).set({ status: "launched" }).where(eq(wakes.reason, REVIEW_REASON));

    // The wake above came at 31 minutes (the 30-minute chase); thirty more makes 61, so the card is due.
    ctx.advance(30 * 60_000);
    expect(await ctx.sweeps.run()).toMatchObject({ stalledReviews: { woken: 0, gaveUp: 1 } });
    const cards = await ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "review-stall:%"));
    expect(cards).toHaveLength(1);
  });

  it("names the kind and reason on the first wake, and lists the open reviews on the ticket read", async () => {
    ctx = await setup();
    const policy = (await ctx.req("GET", `/api/companies/${ctx.company.id}/review-policy`)).json() as { medium: object };
    expect((await ctx.req("PUT", `/api/companies/${ctx.company.id}/review-policy`, { ...policy, medium: { ...policy.medium, kinds: { infra: [ctx.worker.id] } } })).statusCode).toBe(200);
    const [ceo] = await ctx.db.select().from(agents).where(and(eq(agents.companyId, ctx.company.id), eq(agents.role, "ceo")));
    const id = await ctx.forgotten("Build the worker", { risk: "medium" });
    const get = async () => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;

    // Outside the review state nothing is listed.
    expect(await openReviewLines(ctx.db, await get())).toEqual([]);

    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
    const t = await get();
    const rows = await requestReviews(ctx.db, t);
    const sent: Array<{ agentId: string; note: string }> = [];
    await wakeReviewers(ctx.db, t, rows, async (agentId, w) => { sent.push({ agentId, note: w.note ?? "" }); });

    const infra = sent.find((s) => s.agentId === ceo!.id);
    expect(infra!.note).toContain("You hold the infra review as a stand-in");
    expect(infra!.note).toContain("Engineer worked on it");

    const lines = await openReviewLines(ctx.db, t);
    expect(lines[0]).toBe("Open reviews:");
    expect(lines.some((l) => l.startsWith("- infra: held by") && l.includes("(stand-in: ") && l.includes("Engineer worked on it"))).toBe(true);
    // A normal reviewer's line has no stand-in text.
    const code = lines.find((l) => l.startsWith("- code:"));
    expect(code).toBeDefined();
    expect(code).not.toContain("stand-in");
  });
});

describe("unmerged approvals sweep", () => {
  it("tries an interrupted merge once by itself, asks the owner once if that fails too, and leaves one waiting on sign-off", async () => {
    ctx = await setup();
    const approve = (ticketId: string) => ctx.db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: ctx.worker.id, round: 1, status: "approved", createdAt: new Date(Date.now() - 4 * HOUR), decidedAt: new Date(Date.now() - 3 * HOUR) });
    // No repo: trying again simply closes it.
    const plain = await ctx.forgotten("Ship it", { systemState: "review" });
    await approve(plain);
    // A repo, but the company's runner is offline: the retry fails, so the owner is asked.
    const repo = await ctx.forgotten("Ship the API", { systemState: "review" });
    const p2 = (await ctx.req("POST", `/api/companies/${ctx.company.id}/projects`, { name: "API" })).json() as { id: string };
    await ctx.db.update(projects).set({ repoUrl: "https://github.com/Leonfinn/api.git" }).where(eq(projects.id, p2.id));
    await ctx.db.update(tickets).set({ projectId: p2.id }).where(eq(tickets.id, repo));
    await approve(repo);
    // Still pending somewhere: not this sweep's business.
    const waiting = await ctx.forgotten("Still reviewing", { systemState: "review" });
    await ctx.db.insert(reviewRequests).values({ ticketId: waiting, kind: "code", reviewerAgentId: ctx.worker.id, round: 1 });
    // Approved but waiting on the owner's sign-off.
    const signoff = await ctx.forgotten("Needs sign-off", { systemState: "review" });
    await approve(signoff);
    const [d] = await ctx.db.insert(decisions).values({ companyId: ctx.company.id, kind: "approval", question: "Merge?", options: ["Approve and merge"], recommendedOption: "Approve and merge", context: { type: "risk_review", ticketId: signoff, reviewer: "x" } }).returning();
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: signoff, blockerDecisionId: d!.id });

    expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 2 });
    // The retry runs in the background.
    await new Promise((r) => setTimeout(r, 300));
    expect((await ctx.db.select().from(tickets).where(eq(tickets.id, plain)))[0]!.systemState).toBe("done");
    const asked = await ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "merge-stuck:%"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ tier: "ceo", dedupeKey: `merge-stuck:${repo}`, options: ["Run the check again", "Send it back to the agent"] });
    expect(asked[0]!.question).toContain('"Ship the API" was approved, but its merge didn\'t finish');
    // Asked once, not every pass, and not retried again.
    expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
  });

  it("raises a merge-stuck card with the stored refusal once the one retry is used up (BOS-684)", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Ship the API", { systemState: "review" });
    const p2 = (await ctx.req("POST", `/api/companies/${ctx.company.id}/projects`, { name: "API" })).json() as { id: string };
    await ctx.db.update(projects).set({ repoUrl: "https://github.com/Leonfinn/api.git" }).where(eq(projects.id, p2.id));
    await ctx.db.update(tickets).set({ projectId: p2.id }).where(eq(tickets.id, id));
    await ctx.db.insert(reviewRequests).values({ ticketId: id, kind: "code", reviewerAgentId: ctx.worker.id, round: 1, status: "approved", createdAt: new Date(Date.now() - 4 * HOUR), decidedAt: new Date(Date.now() - 3 * HOUR) });
    // The sweep's one retry is used up; its card was answered, and the gate's refusal is what remains on the ticket.
    await ctx.sweeps.run();
    await new Promise((r) => setTimeout(r, 300));
    await ctx.db.update(decisions).set({ status: "answered", dedupeKey: null }).where(like(decisions.dedupeKey, "merge-stuck:%"));
    await ctx.db.update(tickets).set({ pullRequestNote: 'Waiting: its branch also carries unapproved work from "Permission gate" (high risk), which must merge first.' }).where(eq(tickets.id, id));
    // The first attempt's heartbeat has gone quiet by now (a merge that is alive holds the sweep back).
    const real = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(real + 2 * HOUR);
    try {
      expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 1 });
    } finally {
      spy.mockRestore();
    }
    const [card] = await ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "merge-stuck:%"));
    expect(card!.question).toContain("sweep's one retry is used up");
    expect(card!.question).toContain('"Permission gate"');
    expect(card!.options).toContain("Run the check again");
    // BOS-1873: the sweep's card is on the CEO's rung (hidden from the owner's queue for the first hour), and the CEO is woken with its id.
    expect((card!.context as { ladder?: unknown }).ladder).toMatchObject({ rung: "ceo", minutes: 60, ticketId: id });
    expect((await ctx.decisions.queue({ companyId: ctx.company.id })).map((d) => d.id)).not.toContain(card!.id);
    const [ceo] = await ctx.db.select().from(agents).where(and(eq(agents.companyId, ctx.company.id), eq(agents.role, "ceo")));
    expect((await ctx.db.select().from(wakes).where(eq(wakes.agentId, ceo!.id))).some((w) => w.note?.includes(card!.id))).toBe(true);
  });

  it("the sweep's own card names the merge's recorded failure, and says when none was recorded (BOS-2210)", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Ship the API", { systemState: "review" });
    const p2 = (await ctx.req("POST", `/api/companies/${ctx.company.id}/projects`, { name: "API" })).json() as { id: string };
    await ctx.db.update(projects).set({ repoUrl: "https://github.com/Leonfinn/api.git" }).where(eq(projects.id, p2.id));
    await ctx.db.update(tickets).set({ projectId: p2.id }).where(eq(tickets.id, id));
    await ctx.db.insert(reviewRequests).values({ ticketId: id, kind: "code", reviewerAgentId: ctx.worker.id, round: 1, status: "approved", createdAt: new Date(Date.now() - 4 * HOUR), decidedAt: new Date(Date.now() - 3 * HOUR) });
    const cards = () => ctx.db.select().from(decisions).where(and(like(decisions.dedupeKey, "merge-stuck:%"), eq(decisions.status, "open")));
    // The sweep's one retry fails (no runner) and the landing raises its own card; answer it so the sweep's card is next.
    await ctx.sweeps.run();
    await vi.waitFor(async () => expect(await cards()).toHaveLength(1));
    const clear = () => ctx.db.update(decisions).set({ status: "answered", dedupeKey: null }).where(like(decisions.dedupeKey, "merge-stuck:%"));
    await clear();
    const later = async () => {
      // The retry's heartbeat has gone quiet by now (a merge that is alive holds the sweep back).
      const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
      try {
        expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 1 });
      } finally {
        spy.mockRestore();
      }
      const [card] = await cards();
      return card!.question;
    };
    const [failed] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_failed"))).orderBy(desc(activity.at)).limit(1);
    expect(failed).toBeDefined();
    const named = await later();
    expect(named).toContain(`the merge stopped: ${failed!.summary.replace(/\.$/, "")}`);
    expect(named).not.toContain("may have restarted");
    // Nothing recorded since the approval (a restart cut the merge before it could say): the old wording, saying so.
    await clear();
    await ctx.db.delete(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_failed")));
    expect(await later()).toContain("no merge result was recorded; the server may have restarted part-way");
  });

  it("a server that handed over mid-merge leaves it to the one now in charge, without asking the owner", async () => {
    let leading = true;
    const leader: Leader = { role: () => (leading ? "leader" : "standby") as never, isLeader: () => leading, standbyReason: () => null, onPromote: () => {}, onDemote: () => {}, start: async () => {}, stop: async () => {}, demote: async () => {}, promote: async () => {} };
    ctx = await setup(leader);
    const id = await ctx.forgotten("Ship the API", { systemState: "review" });
    const p2 = (await ctx.req("POST", `/api/companies/${ctx.company.id}/projects`, { name: "API" })).json() as { id: string };
    await ctx.db.update(projects).set({ repoUrl: "https://github.com/Leonfinn/api.git" }).where(eq(projects.id, p2.id));
    await ctx.db.update(tickets).set({ projectId: p2.id }).where(eq(tickets.id, id));
    leading = false;
    await expect(ctx.review.land(id, "Reviewer")).rejects.toThrow();
    expect(await ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "merge-stuck:%"))).toHaveLength(0);
  });

  it("neither retries nor raises the card for a ticket whose branch moved off the approved commit (BOS-2210)", async () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const heads = new Map<string, string | null>();
    ctx = await setup(undefined, async (id) => heads.get(id) ?? null);
    // A clean merge of main since the approval still counts as approved; anything else does not.
    const covered = new Set<string>();
    vi.spyOn(ctx.review, "signoffCovers").mockImplementation(async (id: string) => ({ covers: covered.has(id), reason: "test", newCommits: 1, handMerges: 0 }));
    const approve = (ticketId: string, head: string | null) => ctx.db.insert(reviewRequests).values({ ticketId, kind: "code", reviewerAgentId: ctx.worker.id, round: 1, status: "approved", head, createdAt: new Date(Date.now() - 4 * HOUR), decidedAt: new Date(Date.now() - 3 * HOUR) });
    // No repo here, so a retry simply closes the ticket: "done" shows the sweep acted, "review" that it left it alone.
    const moved = await ctx.forgotten("Kit pushed a fix after the approval", { systemState: "review" });
    await approve(moved, A);
    heads.set(moved, B);
    const mixed = await ctx.forgotten("Approved on two commits", { systemState: "review" });
    await approve(mixed, A);
    await ctx.db.insert(reviewRequests).values({ ticketId: mixed, kind: "security", reviewerAgentId: ctx.worker.id, round: 1, status: "approved", head: B, createdAt: new Date(Date.now() - 4 * HOUR), decidedAt: new Date(Date.now() - 3 * HOUR) });
    heads.set(mixed, B);
    // Real stops keep the retry (and then the card): same head, a head with only clean main merges, a head that can't be read.
    const same = await ctx.forgotten("Server restarted mid-merge", { systemState: "review" });
    await approve(same, A);
    heads.set(same, A);
    const mainMerged = await ctx.forgotten("Main merged in cleanly", { systemState: "review" });
    await approve(mainMerged, A);
    heads.set(mainMerged, B);
    covered.add(mainMerged);
    const unknown = await ctx.forgotten("Runner can't say", { systemState: "review" });
    await approve(unknown, A);

    expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 3 });
    const stateOf = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!.systemState;
    // The retries run in the background.
    await vi.waitFor(async () => expect([await stateOf(same), await stateOf(mainMerged), await stateOf(unknown)]).toEqual(["done", "done", "done"]), { timeout: 10_000 });
    expect(await stateOf(moved)).toBe("review");
    expect(await stateOf(mixed)).toBe("review");
    // The next pass is where the old code raised "nothing merged it": still nothing for the moved ones.
    expect(await ctx.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
    expect(await ctx.db.select().from(decisions).where(like(decisions.dedupeKey, "merge-stuck:%"))).toHaveLength(0);
  });
});


// BOS-4632: a build that gets no merge commit (noCode, or no repo) links to its own after-merge check until done. The
// check can only report on the finished build, so that link must never leave the build with nobody woken.
describe("a build that waits only on its own check (BOS-4632)", () => {
  /** The build, linked to its own open check as alignCheckLinks and create_ticket leave them. The check has nobody assigned, so only the build can be woken. */
  const buildWithCheck = async (set: Partial<typeof tickets.$inferInsert>) => {
    const build = await ctx.forgotten("Docs build", { noCode: true, ...set });
    const check = await ctx.forgotten("Check of the docs build", { assigneeAgentId: null, checksTicketId: build, checksCriterion: 1 });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: build, blockerTicketId: check, until: "done" });
    return build;
  };
  const stateOf = async (id: string) => (await ctx.db.select({ s: tickets.systemState }).from(tickets).where(eq(tickets.id, id)))[0]!.s;

  it("In progress with an idle developer: the missed-work sweep wakes them", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "in_progress" });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 1 } });
    expect((await ctx.missed()).map((w) => w.ticketId)).toEqual([build]);
  });

  it("urgent and In progress with an idle developer: the urgent-idle sweep wakes them", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "in_progress", urgent: true, lastActivityAt: new Date(Date.now() - 5 * 60_000) });
    expect(await ctx.sweeps.run()).toMatchObject({ urgentIdle: { woken: 1 } });
    expect((await ctx.db.select().from(wakes).where(eq(wakes.reason, URGENT_IDLE_REASON))).map((w) => w.ticketId)).toEqual([build]);
  });

  it("Blocked on a card: back to Ready with its developer woken once the card is answered", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "blocked" });
    const d = await ctx.decisions.raise({ companyId: ctx.company.id, agentId: ctx.worker.id, question: "Which one?", options: ["A", "B"], recommended: "A" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: build, blockerDecisionId: d.id });
    await ctx.sweeps.run();
    expect(await stateOf(build)).toBe("blocked");
    await ctx.decisions.answer(d.id, "A");
    expect(await stateOf(build)).toBe("ready");
    expect((await ctx.db.select().from(wakes).where(eq(wakes.ticketId, build))).map((w) => w.agentId)).toContain(ctx.worker.id);
  });

  it("Blocked with nothing but its own check: the sweep frees it", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "blocked", stateChangedAt: new Date(Date.now() - HOUR) });
    await ctx.sweeps.run();
    expect(await stateOf(build)).toBe("ready");
  });

  it("in Backlog: the open check frees nothing, so the sweep leaves it there", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "backlog", stateChangedAt: new Date(Date.now() - HOUR) });
    await ctx.sweeps.run();
    expect(await stateOf(build)).toBe("backlog");
  });

  it("a wait on another ticket still holds it", async () => {
    ctx = await setup();
    const build = await buildWithCheck({ systemState: "in_progress" });
    const other = await ctx.forgotten("Unrelated prerequisite", { assigneeAgentId: null });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: build, blockerTicketId: other });
    expect(await ctx.sweeps.run()).toMatchObject({ missedWork: { woken: 0 } });
  });
});

describe("urgent-idle sweep (BOS-346)", () => {
  it("wakes the idle assignee of an urgent in-progress ticket at once, once per ticket", async () => {
    ctx = await setup();
    const id = await ctx.forgotten("Fix prod", { systemState: "in_progress", urgent: true, lastActivityAt: new Date(Date.now() - 5 * 60_000) });
    expect(await ctx.sweeps.run()).toMatchObject({ urgentIdle: { woken: 1 }, missedWork: { woken: 0 } });
    const rows = await ctx.db.select().from(wakes).where(and(eq(wakes.reason, URGENT_IDLE_REASON), eq(wakes.ticketId, id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agentId: ctx.worker.id, status: "queued" });
    await ctx.sweeps.run();
    expect(await ctx.db.select().from(wakes).where(eq(wakes.reason, URGENT_IDLE_REASON))).toHaveLength(1);
  });

  it("leaves alone non-urgent tickets, busy assignees and runs in progress", async () => {
    ctx = await setup();
    const old = new Date(Date.now() - 5 * 60_000);
    await ctx.forgotten("Routine", { systemState: "in_progress", lastActivityAt: old });
    const busy = await ctx.hire("Busy");
    const t = await ctx.forgotten("Urgent but running", { systemState: "in_progress", urgent: true, lastActivityAt: old, assigneeAgentId: busy.id });
    await ctx.db.insert(runs).values({ companyId: ctx.company.id, agentId: busy.id, ticketId: t });
    expect(await ctx.sweeps.run()).toMatchObject({ urgentIdle: { woken: 0 } });
  });
});
