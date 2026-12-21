// BOS-3937: while a server or runner update hold is in force, wake-held-long and quick-check-overdue raise no findings and
// use none of the 20-an-hour cap; when the hold ends, held time does not count against waiting work; a real stuck item of
// another kind still raises during the hold.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, decisions, detectorTallies, projects, reviewRequests, runs, settings, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { stuckLedger } from "../src/services/stuck-ledger.js";
import { QUICK_CEILING_MIN } from "../src/services/check-queue.js";
import { OLDEST_WAIT_MIN, QUEUE_READINGS_KEY, oldestMinFrom, queueNow } from "../src/services/queue-growth.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { HELD_AGENT, HELD_ALL_COMPANIES, HELD_BACKGROUND } from "../src/services/fair-share.js";
import { HOLD_REASON, MAINTENANCE_KEY } from "../src/services/maintenance.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
const MIN = 60_000;

let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;

async function build(db: Db) {
  return buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
}

async function setup() {
  clock = new Date("2026-12-02T08:00:00Z");
  const { db, close } = await openPglite();
  let built = await build(db);
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const infra = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Infra" })).json() as { id: string };
  await db.update(agents).set({ template: "senior-infra" }).where(eq(agents.id, infra.id));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  // Give the senior-infra builder an in-progress ticket so ready-supply-low (BOS-3430) does not fire in unrelated tests.
  await db.insert(tickets).values({ companyId, projectId: project.id, title: "Infra ongoing work", systemState: "in_progress", assigneeAgentId: infra.id });
  await db.delete(wakes);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * MIN));
  const ticket = async (title: string, set: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId, projectId: project.id, title, systemState: "review", assigneeAgentId: dev.id, ...set }).returning())[0]!;
  const quickJob = async (ticketId: string, queuedAt = clock) =>
    (await db.insert(checkJobs).values({ companyId, projectId: project.id, ticketId, kind: "pre_review", scope: "quick", commit: "a".repeat(40), tree: "b".repeat(40), state: "queued", queuedAt, enqueuedAt: queuedAt }).returning())[0]!;
  const heldWake = async (extra: Partial<typeof wakes.$inferInsert> = {}) =>
    (await db.insert(wakes).values({ companyId, agentId: dev.id, reason: "missed work", status: "queued", statusReason: HOLD_REASON, createdAt: clock, ...extra }).returning())[0]!;
  const faultCards = (kind?: string) =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, ...(kind ? [sql`${decisions.context}->'fault'->>'kind' = ${kind}`] : [])));
  const capCards = () =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.dedupeKey} like 'fault-cap:%'`));
  const tally = async (kind: string) => (await db.select().from(detectorTallies).where(and(eq(detectorTallies.companyId, companyId), eq(detectorTallies.kind, kind))))[0];
  const restart = async () => {
    await built.app.close();
    built = await build(db);
  };
  return { db, close, get built() { return built; }, restart, companyId, projectId: project.id, dev, infra, advance, ticket, quickJob, heldWake, faultCards, capCards, tally };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("update holds and stuck-work findings (BOS-3937)", () => {
  it("criterion 1: with a server or runner update hold set, wake-held-long and quick-check-overdue raise nothing and use none of the 20/h cap; with the hold off, the same inputs raise one each", async () => {
    // Server update soft hold: caps runs (so wakes carry concurrency-limit reasons, not "update pending") and pauses runner quick checks.
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    // Queue 25 held wakes (more than the 20-an-hour cap) across concurrency-limit and update-pending reasons plus an overdue quick check.
    const t1 = await ctx.ticket("Held quick check");
    await ctx.quickJob(t1.id, new Date(clock.getTime() - (QUICK_CEILING_MIN + 5) * MIN));
    await ctx.heldWake({ statusReason: HELD_AGENT });
    await ctx.heldWake({ statusReason: HELD_ALL_COMPANIES });
    await ctx.heldWake({ statusReason: HELD_BACKGROUND });
    for (let i = 0; i < 22; i++) await ctx.heldWake({ statusReason: `${HOLD_REASON} ${i}` });

    await ctx.built.ledger.pass();
    ctx.advance(20);
    await ctx.built.ledger.pass();

    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.capCards()).toHaveLength(0);
    expect((await ctx.tally("wake-held-long"))?.found ?? 0).toBe(0);
    expect((await ctx.tally("wake-held-long"))?.raised ?? 0).toBe(0);
    expect((await ctx.tally("quick-check-overdue"))?.found ?? 0).toBe(0);
    expect((await ctx.tally("quick-check-overdue"))?.raised ?? 0).toBe(0);

    // Same check with a runner update hold (maintenance) instead of a server update hold.
    await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await ctx.db.insert(settings).values({ key: MAINTENANCE_KEY, value: { kind: "update", reason: "runner update", since: clock.toISOString(), deadline: new Date(clock.getTime() + 30 * MIN).toISOString(), minutes: 30 } });
    ctx.advance(20);
    await ctx.built.ledger.pass();

    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.capCards()).toHaveLength(0);
    expect((await ctx.tally("wake-held-long"))?.raised ?? 0).toBe(0);
    expect((await ctx.tally("quick-check-overdue"))?.raised ?? 0).toBe(0);

    // With the hold off (fresh database, no hold ever set), the exact same inputs raise one finding each.
    await ctx.built.app.close();
    await ctx.close();
    ctx = await setup();
    const t2 = await ctx.ticket("Unheld quick check");
    await ctx.quickJob(t2.id, new Date(clock.getTime() - (QUICK_CEILING_MIN + 5) * MIN));
    await ctx.heldWake({ statusReason: HELD_ALL_COMPANIES });
    await ctx.built.ledger.pass();
    ctx.advance(15);
    await ctx.built.ledger.pass();

    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(1);
    expect(await ctx.faultCards("wake-held-long")).toHaveLength(1);
  });

  it("criterion 2: deadlines that passed during a hold do not raise on the first pass after the hold ends; each raises only once overdue by its normal grace counted from the hold's end", async () => {
    // Queue a quick check and held wakes before the 08:18-08:35 hold so all three deadlines fall during the hold.
    const tDuring = await ctx.ticket("Ceiling during hold");
    await ctx.quickJob(tDuring.id, new Date(clock.getTime() - 65 * MIN)); // 06:55 -> 90m ceiling falls at 08:25

    const urgentTicket = await ctx.ticket("Urgent held wake", { systemState: "ready", urgent: true });
    ctx.advance(10); // 08:10
    await ctx.heldWake({ statusReason: HELD_ALL_COMPANIES }); // 08:10 -> 15m deadline falls at 08:25
    await ctx.built.ledger.pass();

    ctx.advance(6); // 08:16
    await ctx.heldWake({ ticketId: urgentTicket.id, statusReason: HOLD_REASON }); // 08:16 -> 5m deadline falls at 08:21
    await ctx.built.ledger.pass();

    // 08:18: update hold starts (server update, then runner update, matching 7 Dec 08:18-08:35 UTC).
    ctx.advance(2); // 08:18
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    await ctx.built.ledger.pass();

    // 08:26: every deadline (08:21 urgent wake, 08:25 normal wake, 08:25 quick check) has passed during the hold.
    ctx.advance(8); // 08:26
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // Server restarts mid-update: stored floor must survive the restart.
    await ctx.restart();

    // 08:35: hold ends. First pass after the hold ends must raise NOTHING.
    ctx.advance(9); // 08:35
    await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // 08:39 (4m after hold end): urgent wake (5m grace) still quiet.
    ctx.advance(4); // 08:39
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards()).toHaveLength(0);

    // 08:40 (5m after hold end): urgent wake raises; normal wake (15m) and quick check (90m) still quiet.
    ctx.advance(1); // 08:40
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("wake-held-long")).toHaveLength(1);
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);

    // 08:49 (14m after hold end): normal wake still quiet.
    ctx.advance(9); // 08:49
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("wake-held-long")).toHaveLength(1);

    // 08:50 (15m after hold end): normal wake raises.
    ctx.advance(1); // 08:50
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("wake-held-long")).toHaveLength(2);
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);

    // 10:05 (90m after hold end): quick check is at 90m, not yet past QUICK_CEILING_MIN (strict > 90m).
    ctx.advance(75); // 10:05
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);

    // 10:06 (91m after hold end): quick check is now past QUICK_CEILING_MIN counted from hold's end -> raises 1 card.
    ctx.advance(1); // 10:06
    await ctx.built.ledger.pass();
    const quickCards = await ctx.faultCards("quick-check-overdue");
    expect(quickCards).toHaveLength(1);
    expect(quickCards[0]!.question).toContain("has waited 91 minutes, past the 90 minutes");
  });

  it("criterion 3: during an update hold a real stuck item of a different kind is still raised", async () => {
    await ctx.db.insert(settings).values({ key: MAINTENANCE_KEY, value: { kind: "update", reason: "runner update", since: clock.toISOString(), deadline: new Date(clock.getTime() + 30 * MIN).toISOString(), minutes: 30 } });
    // Put suppressed wake-held-long and quick-check-overdue candidates alongside a real stuck item (main-red + check-over-limit).
    const q = await ctx.ticket("Held quick check");
    await ctx.quickJob(q.id, new Date(clock.getTime() - (QUICK_CEILING_MIN + 10) * MIN));
    await ctx.heldWake({ statusReason: HOLD_REASON });

    await ctx.db.update(projects).set({ mainState: "red", mainStateCommit: "deadbeef1234", mainStateSince: clock }).where(eq(projects.id, ctx.projectId));
    const stuckTicket = await ctx.ticket("Hung running check");
    await ctx.db.insert(checkJobs).values({
      companyId: ctx.companyId,
      projectId: ctx.projectId,
      ticketId: stuckTicket.id,
      kind: "pre_review",
      scope: "quick",
      commit: "c".repeat(40),
      tree: "d".repeat(40),
      state: "running",
      queuedAt: new Date(clock.getTime() - 60 * MIN),
      startedAt: new Date(clock.getTime() - 60 * MIN),
    });

    await ctx.built.ledger.pass();
    ctx.advance(20);
    await ctx.built.ledger.pass();

    expect(await ctx.faultCards("wake-held-long")).toHaveLength(0);
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);
    expect(await ctx.faultCards("main-red")).toHaveLength(1);
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(1);
  });

  // BOS-3992: the remaining run- and check-dependent kinds across an update hold.
  const runnerHold = () =>
    ctx.db.insert(settings).values({ key: MAINTENANCE_KEY, value: { kind: "update", reason: "runner update", since: clock.toISOString(), deadline: new Date(clock.getTime() + 40 * MIN).toISOString(), minutes: 40 } });

  it("BOS-3992 plan-approved-no-run: a plan approved into a run-hold is not woken into it and raises nothing; it counts from the hold's end", async () => {
    // A plan approved 5 minutes before the hold begins; its 15-minute deadline falls inside the hold.
    const t = await ctx.ticket("Approved into a hold", { systemState: "ready", planFirst: true, plan: "Do it", planApprovedAt: new Date(clock.getTime() - 5 * MIN) });
    await ctx.built.ledger.pass();
    ctx.advance(5); // the 15-minute deadline
    await runnerHold();
    await ctx.built.ledger.pass();
    ctx.advance(30); // deep in the hold
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("plan-approved-no-run")).toHaveLength(0);
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "missed work")))).toHaveLength(0);

    // The hold lifts. The row now counts from the hold's end: not met, and not due again for 15 minutes.
    ctx.advance(10);
    await ctx.db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await ctx.built.ledger.pass(); // the pass that sees the hold end
    expect(await ctx.faultCards("plan-approved-no-run")).toHaveLength(0);
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("plan-approved-no-run")).toHaveLength(0);
    // 15 minutes after the hold's end, Boss Man starts it (and raises no fault when the run starts).
    ctx.advance(1);
    await ctx.built.ledger.pass();
    expect(await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "missed work")))).toHaveLength(1);
    expect(await ctx.faultCards("plan-approved-no-run")).toHaveLength(0);
  });

  it("BOS-3992 review-no-verdict: a review asked before the hold is not raised during it, nor for 2 hours after from the hold's end", async () => {
    const t = await ctx.ticket("Review into a hold", { systemState: "review", checkHoldAt: null });
    const reviewer = (await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Reviewer", role: "worker", agentKind: "claude" }).returning())[0]!;
    const req = (await ctx.db.insert(reviewRequests).values({ ticketId: t.id, reviewerAgentId: reviewer.id, round: 1, kind: "code", status: "pending", createdAt: new Date(clock.getTime() - 10 * MIN) }).returning())[0]!;
    expect(req.id).toBeTruthy();
    await runnerHold();
    // 2 hours into the hold: still nothing.
    for (let i = 0; i < 12; i++) {
      ctx.advance(10);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards("review-no-verdict")).toHaveLength(0);
    // The hold lifts; the clock restarts at the hold's end.
    await ctx.db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await ctx.built.ledger.pass();
    ctx.advance(119);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("review-no-verdict")).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("review-no-verdict")).toHaveLength(1);
  });

  it("BOS-3992 runner hold: seat-no-check, passed-not-landed and no-landing are not raised while a runner update stops checks", async () => {
    const a = await ctx.ticket("Seated into a hold");
    const b = await ctx.ticket("Seated into a hold 2");
    // A queued job keeps the line busy so no-landing has something to count.
    await ctx.quickJob(b.id);
    await runnerHold();
    const ledger = stuckLedger(ctx.db, {
      alerts: ctx.built.alerts,
      homeCompany: async () => ctx.companyId,
      trainSeats: async () => [a, b].map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })),
      now: () => clock,
    });
    // 60 minutes into the hold (well past seat-no-check's 3 and no-landing's 45): nothing.
    for (let i = 0; i < 6; i++) {
      ctx.advance(10);
      await ledger.pass();
    }
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    // The hold lifts: within 3 minutes of the hold's end (from the pause floor) seat-no-check raises.
    await ctx.db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await ledger.pass();
    ctx.advance(3);
    await ledger.pass();
    ctx.advance(1);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(2); // both seats get their own card
  });

  it("BOS-3992 criterion 1: the other run-dependent kinds raise nothing across an agent-run hold and count from its end", async () => {
    // run-ended-nothing-next: a run ends In progress with nothing booked.
    const runEnded = await ctx.ticket("Run ended into a hold", { systemState: "in_progress" });
    await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: runEnded.id, startedAt: new Date(clock.getTime() - 10 * MIN), endedAt: clock, outcome: "done" });
    // blocker-done-not-moved: a blocker finished 1 minute ago.
    const blocker = await ctx.ticket("Blocker", { systemState: "done", mergedAt: new Date(clock.getTime() - 1 * MIN) });
    const blocked = await ctx.ticket("Blocked", { systemState: "ready" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: blocked.id, blockerTicketId: blocker.id, until: "merged" });
    // regular-job-not-started: a regular job Boss Man reopened a minute ago.
    const job = await ctx.ticket("Regular job", { systemState: "ready", recurring: true, recurSchedule: { kind: "hours", every: 24 } });
    await ctx.db.insert(activity).values({ companyId: ctx.companyId, ticketId: job.id, kind: "state", summary: "backlog -> ready: Boss Man: regular job due again", at: new Date(clock.getTime() - 1 * MIN) });
    // blocked-until-passed: a re-check date that passed a minute ago (moved into Blocked before that, so the date is the wait).
    const dated = await ctx.ticket("Dated", { systemState: "blocked", blockedUntil: new Date(clock.getTime() - 1 * MIN), stateChangedAt: new Date(clock.getTime() - 10 * MIN) });
    // owner-answer-no-result: an answer 20 minutes ago with a wake, no run.
    const [card] = await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "A? ", recommendedOption: "x", tier: "owner", status: "answered", answer: "y", answeredAt: new Date(clock.getTime() - 20 * MIN), raisedByAgentId: ctx.dev.id, context: {} }).returning();
    await ctx.db.insert(wakes).values({ companyId: ctx.companyId, agentId: ctx.dev.id, ticketId: null, reason: "decision answered", status: "queued", createdAt: new Date(clock.getTime() - 20 * MIN) });
    void card;
    // A pass before the hold writes the deadlines, then the hold on and 2 hours pass: nothing raises.
    await ctx.built.ledger.pass();
    await runnerHold();
    for (let i = 0; i < 12; i++) {
      ctx.advance(10);
      await ctx.built.ledger.pass();
    }
    for (const kind of ["run-ended-nothing-next", "blocker-done-not-moved", "regular-job-not-started", "blocked-until-passed", "owner-answer-no-result"]) {
      expect(await ctx.faultCards(kind), kind).toHaveLength(0);
    }
  });

  it("BOS-3992 criterion 3: queue-growing opens no card during an update hold and excludes held time from oldestMin once it lifts", async () => {
    // The oldest check has waited 90 minutes (well past the 60-minute limit) before any growth is seen.
    const oldest = await ctx.ticket("Old waiting check");
    await ctx.quickJob(oldest.id, new Date(clock.getTime() - 90 * MIN));
    // Build 6 readings of a queue that grows on every pass (one new check per pass), so lengthGrowing() holds.
    for (let i = 0; i < 6; i++) {
      await ctx.built.ledger.pass();
      const t = await ctx.ticket(`Waiting check ${i}`);
      await ctx.quickJob(t.id);
      ctx.advance(5);
    }
    // The queue has grown on 3 passes in a row and the oldest has waited over 60 minutes: without a hold it would raise.
    await ctx.built.ledger.pass();
    // Reset: lift any card this run raised, then turn on a runner update hold and re-seed the growth readings.
    await ctx.db.delete(settings).where(eq(settings.key, QUEUE_READINGS_KEY(ctx.companyId)));
    await ctx.db.delete(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->'fault'->>'kind' = 'queue-growing'`));
    await runnerHold();
    for (let i = 0; i < 6; i++) {
      await ctx.built.ledger.pass();
      const t = await ctx.ticket(`Held waiting check ${i}`);
      await ctx.quickJob(t.id);
      ctx.advance(5);
    }
    // Deep in the hold the queue is still growing and the oldest check is long past 60 minutes: no card (the hold, not a fault).
    for (let i = 0; i < 3; i++) {
      ctx.advance(10);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
    // The hold lifts. Held time does not count: the oldest check is measured from the hold's end, so 2 minutes later it is not over the limit.
    const liftedAt = new Date(clock.getTime());
    await ctx.db.delete(settings).where(eq(settings.key, MAINTENANCE_KEY));
    await ctx.built.ledger.pass();
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
    // Measured from the hold's end (the pause floor), the oldest check's wait is only the minutes since the lift, not its
    // original 90+-minute wait, so it is not over the limit; measured from its own queued time it would be far over.
    const now = await queueNow(ctx.db, ctx.companyId);
    expect(now.oldestQueuedAt).not.toBeNull();
    expect(oldestMinFrom(now.oldestQueuedAt, clock)).toBeGreaterThan(OLDEST_WAIT_MIN);
    expect(oldestMinFrom(now.oldestQueuedAt, clock, liftedAt)).toBeLessThanOrEqual(OLDEST_WAIT_MIN);
  });
});
