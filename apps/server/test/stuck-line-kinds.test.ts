// DR-085 (BOS-3247): the merge and check line's kinds on the stuck-work ledger. Every clock is a stored row or a stored reading
// (a restart or a takeover keeps it); the old alarms kept theirs in memory (BOS-1515: a takeover reset the 45-minute no-landing
// clock, A2 on 1 Dec). Injected clock throughout, a real database, the real ladder.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, decisions, detectorTallies, expectations, projects, settings, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { stuckLedger } from "../src/services/stuck-ledger.js";
import { lineEvent } from "../src/services/merge-line.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { QUEUE_READINGS_KEY } from "../src/services/queue-growth.js";
import { checkQueue } from "../src/services/check-queue.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;
const MIN = 60_000;

async function build(db: Db) {
  return buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
}

async function setup() {
  clock = new Date("2026-12-02T14:00:00Z");
  const { db, close } = await openPglite();
  let built = await build(db);
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } }).company.id;
  const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Developer" })).json() as { id: string };
  const infra = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Infra" })).json() as { id: string };
  await db.update(agents).set({ template: "senior-infra" }).where(eq(agents.id, infra.id));
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Site" })).json() as { id: string };
  await db.delete(wakes);
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * MIN));
  const ticket = async (title: string, set: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId, projectId: project.id, title, systemState: "review", assigneeAgentId: dev.id, ...set }).returning())[0]!;
  const job = async (ticketId: string, set: Partial<typeof checkJobs.$inferInsert> = {}) =>
    (await db.insert(checkJobs).values({ companyId, projectId: project.id, ticketId, kind: "merge", scope: "full", commit: "a".repeat(40), tree: "b".repeat(40), state: "queued", queuedAt: clock, ...set }).returning())[0]!;
  const faultCards = (kind?: string) =>
    db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`${decisions.context}->>'decisionsKind' in ('alert:fault', 'alert:fault_owner')`, ...(kind ? [sql`${decisions.context}->'fault'->>'kind' = ${kind}`] : [])));
  const faultWakes = () => db.select().from(wakes).where(eq(wakes.reason, "fault"));
  const ladderOf = async (id: string) => ((await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.context as { ladder: Ladder }).ladder;
  const restart = async () => {
    await built.app.close();
    built = await build(db);
  };
  /** A landing in the project, as the merge line records one. */
  const landed = async (t: typeof tickets.$inferSelect) => lineEvent(db, { id: t.id, companyId }, { event: "merged", commit: "c".repeat(40) }, clock);
  return { db, close, get built() { return built; }, restart, companyId, projectId: project.id, dev, infra, ceo: ceo!, advance, ticket, job, faultCards, faultWakes, ladderOf, landed };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.built.app.close();
  await ctx.close();
});

describe("no-landing: the 45-minute clock is a stored row (A2, criterion 2)", () => {
  it("tickets wait, nothing lands, the server restarts at minute 30, and the fault still fires at minute 45", async () => {
    const a = await ctx.ticket("First change");
    await ctx.ticket("Second change");
    await ctx.job(a.id);
    await ctx.built.ledger.pass();
    ctx.advance(30);
    await ctx.built.ledger.pass();
    await ctx.restart(); // a takeover: every in-memory clock of the old alarm would start again here
    ctx.advance(14);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("no-landing");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("Nothing has merged in \"Site\"");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`no-landing:${ctx.projectId}`);
    // The CEO fixes it (ordering is a choice), and it never reaches the owner by itself.
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.context).toMatchObject({ decisionsKind: "alert:fault" });
    // Later passes raise nothing new.
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("a landing before minute 45 meets the deadline: no fault, and the next clock starts from the landing", async () => {
    const a = await ctx.ticket("First change");
    const b = await ctx.ticket("Second change");
    await ctx.job(b.id);
    await ctx.built.ledger.pass();
    ctx.advance(40);
    await ctx.landed(a);
    await ctx.built.ledger.pass();
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    const rows = await ctx.db.select().from(expectations).where(eq(expectations.kind, "no-landing"));
    expect(rows.map((r) => r.startedAt.toISOString()).sort()).toEqual(["2026-12-02T14:00:00.000Z", "2026-12-02T14:40:00.000Z"]);
    // Nothing lands for another 45 minutes after the landing: now it fires.
    ctx.advance(40);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("a server update hold or a red main is not counted: the clock counts from the pause's end", async () => {
    const a = await ctx.ticket("First change");
    await ctx.job(a.id);
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    for (let i = 0; i < 12; i++) {
      await ctx.built.ledger.pass();
      ctx.advance(10); // 2 hours of update hold: past 45 minutes, no fault
    }
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    // The hold lifts. The clock counts from the last pass that saw it on (10 minutes before now), not from when the line got busy.
    await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await ctx.built.ledger.pass();
    ctx.advance(34);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("a red main holds merges on purpose, so its time is not counted either; another project's red does not quiet this one", async () => {
    const a = await ctx.ticket("First change");
    await ctx.job(a.id);
    await ctx.db.update(projects).set({ mainState: "red", mainStateCommit: "d".repeat(40), mainStateSince: clock }).where(eq(projects.id, ctx.projectId));
    for (let i = 0; i < 9; i++) {
      await ctx.built.ledger.pass();
      ctx.advance(10);
    }
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    await ctx.db.update(projects).set({ mainState: "green" }).where(eq(projects.id, ctx.projectId));
    await ctx.built.ledger.pass();
    ctx.advance(34);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    ctx.advance(2);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("a red main on ANOTHER project does not quiet this one", async () => {
    const a = await ctx.ticket("First change");
    await ctx.job(a.id);
    await ctx.db.insert(projects).values({ companyId: ctx.companyId, name: "Other", mainState: "red" });
    await ctx.built.ledger.pass();
    ctx.advance(46);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("owner-signed-off work held over 2 hours is the one case that may reach the owner", async () => {
    const a = await ctx.ticket("Signed-off change");
    await ctx.job(a.id);
    // The ledger asks app.ts's sign-off read; here the answer is fixed, as in stuck-ledger.test.ts's urgent-ticket case.
    const withOwner = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, ownerHeld: async () => true, now: () => clock });
    await withOwner.pass();
    ctx.advance(46);
    await withOwner.pass();
    const cards = await ctx.faultCards("no-landing");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.context).toMatchObject({ decisionsKind: "alert:fault_owner" });
  });
});

describe("seat-no-check: a seat taken and no merge check within 3 minutes", () => {
  const ledgerWithSeats = (seats: Array<{ id: string }>) => stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => seats.map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })), now: () => clock });

  it("raises one fault to the infra engineer at 3 minutes, and it survives a restart between the seat and the deadline", async () => {
    const a = await ctx.ticket("Seated change");
    await ledgerWithSeats([a]).pass();
    ctx.advance(2);
    // A takeover: a new ledger on the same database. The row, not the train, holds the clock.
    const second = ledgerWithSeats([]);
    await second.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    ctx.advance(1);
    await second.pass();
    const cards = await ctx.faultCards("seat-no-check");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("fixer");
    expect(cards[0]!.question).toContain('"Seated change" has held a merge-train seat since 14:00 UTC');
    expect((await ctx.faultWakes()).map((w) => [w.agentId, w.ticketId])).toEqual([[ctx.infra.id, a.id]]);
  });

  it("a merge check that runs for the seat before the deadline meets it: no fault", async () => {
    const a = await ctx.ticket("Seated change");
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(2);
    await ctx.job(a.id, { state: "running", startedAt: clock });
    ctx.advance(2);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    expect((await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check")))[0]!.metAt).not.toBeNull();
  });

  it("a seat that moves in the merge line since (prepare, a restack, GitHub's wait) is not stuck; a seat during an update hold is not either", async () => {
    const a = await ctx.ticket("Seated change");
    const b = await ctx.ticket("Other seated change");
    const ledger = ledgerWithSeats([a, b]);
    await ledger.pass();
    ctx.advance(1);
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "attempt", by: "Boss Man" }, clock);
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    ctx.advance(3);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("one open row per ticket: a seat that sits for an hour is one fault, not a new row every few minutes", async () => {
    const a = await ctx.ticket("Seated change");
    const ledger = ledgerWithSeats([a]);
    for (let i = 0; i < 60; i++) {
      await ledger.pass();
      ctx.advance(1);
    }
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"))).toHaveLength(1);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(1);
  });
});

describe("check-over-limit: a check running past its scope's limit plus 10 minutes", () => {
  it("a full or merge check is due at 100 minutes, a quick one at 40; each raises one fault to the infra engineer", async () => {
    const a = await ctx.ticket("Merging change");
    const b = await ctx.ticket("Quick-checked change", { systemState: "in_progress" });
    const full = await ctx.job(a.id, { state: "running", startedAt: clock });
    const quick = await ctx.job(b.id, { kind: "pre_review", scope: "quick", state: "running", startedAt: clock });
    await ctx.built.ledger.pass();
    ctx.advance(39);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    let cards = await ctx.faultCards("check-over-limit");
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`check-over-limit:${quick.id}`);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect(cards[0]!.question).toContain("past its 30-minute limit by more than 10 minutes");
    ctx.advance(59);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(1);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    cards = await ctx.faultCards("check-over-limit");
    expect(cards.map((c) => (c.context as { fault: { key: string } }).fault.key).sort()).toEqual([`check-over-limit:${full.id}`, `check-over-limit:${quick.id}`].sort());
  });

  it("a check that ends before its deadline raises nothing, and the same job is the same row on every pass", async () => {
    const a = await ctx.ticket("Merging change");
    const j = await ctx.job(a.id, { state: "running", startedAt: clock });
    for (let i = 0; i < 5; i++) {
      await ctx.built.ledger.pass();
      ctx.advance(1);
    }
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, "check-over-limit"))).toHaveLength(1);
    await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, j.id));
    ctx.advance(120);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(0);
  });
});

describe("queue-growing: up on 3 passes in a row and the oldest check waited over 60 minutes, whatever the slots do", () => {
  /** One pass a minute, adding `add` queued checks first; the oldest one queued `oldestAgo` minutes ago. */
  const run = async (adds: number[], oldestAgo: number, busySlots = true) => {
    const a = await ctx.ticket("Waiting change");
    if (busySlots) await ctx.job(a.id, { state: "running", startedAt: clock });
    let first = true;
    for (const n of adds) {
      for (let i = 0; i < n; i++) await ctx.job((await ctx.ticket(`Queued ${Math.random()}`)).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: first ? new Date(clock.getTime() - oldestAgo * MIN) : clock }), (first = false);
      await ctx.built.ledger.pass();
      ctx.advance(1);
    }
  };

  it("every slot busy, the length up on 3 passes in a row, the oldest check waited 70 minutes: one fault, with no free slot needed", async () => {
    await run([1, 0, 0, 1, 1, 1], 70);
    const cards = await ctx.faultCards("queue-growing");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`queue-growing:${ctx.companyId}`);
    expect(cards[0]!.question).toContain("grown on 3 passes in a row (4 waiting, 1 3 passes ago)");
    // It stands: more passes add nothing (no "found 60 times").
    const itemsBefore = ((cards[0]!.context as { items?: unknown[] }).items ?? []).length;
    for (let i = 0; i < 5; i++) {
      await ctx.built.ledger.pass();
      ctx.advance(1);
    }
    const after = await ctx.faultCards("queue-growing");
    expect(after).toHaveLength(1);
    expect(((after[0]!.context as { items?: unknown[] }).items ?? []).length).toBe(itemsBefore);
  });

  it("the stored readings keep the history across a restart", async () => {
    await run([1, 0, 0], 70);
    await ctx.restart();
    const [row] = await ctx.db.select().from(settings).where(eq(settings.key, QUEUE_READINGS_KEY(ctx.companyId)));
    expect((row!.value as unknown[]).length).toBe(3);
    for (const n of [1, 1, 1]) {
      await ctx.job((await ctx.ticket(`After restart ${n}${Math.random()}`)).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: clock });
      await ctx.built.ledger.pass();
      ctx.advance(1);
    }
    expect(await ctx.faultCards("queue-growing")).toHaveLength(1);
  });

  it("not when the oldest check has waited only 30 minutes, or the length is flat", async () => {
    await run([1, 0, 0, 1, 1, 1], 30);
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
  });

  it("not when the queue is long but not growing", async () => {
    await run([3, 0, 0, 0, 0, 0, 0, 0], 90);
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
  });

  it("while an update hold is the stated cause it folds into that update wait's fault: one card, never the owner", async () => {
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    await run([1, 0, 0, 1, 1, 1], 70);
    const cards = await ctx.faultCards();
    const mine = cards.filter((c) => (c.context as { fault: { kind: string } }).fault.kind === "queue-growing");
    expect(mine).toHaveLength(1);
    expect((mine[0]!.context as { fault: { key: string } }).fault.key).toMatch(/^update-wait:server-quiet:/);
    expect(mine[0]!.question).toContain("an update is holding new checks");
    expect(mine[0]!.context).toMatchObject({ decisionsKind: "alert:fault" });
    // The update wait's own overdue fault later finds its key already raised and adds no second card.
    ctx.advance(60);
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards()).filter((c) => (c.context as { fault: { key: string } }).fault.key.startsWith("update-wait:"))).toHaveLength(1);
  });
});

describe("the ledger stays quiet when the line is healthy", () => {
  it("a day of normal landings, short checks and a queue that grows then drains raises no fault card and wakes nobody", async () => {
    const t = await ctx.ticket("Ticket");
    for (let hour = 0; hour < 24; hour++) {
      // Every hour: a merge check that runs 20 minutes and lands, and a queue of quick checks that grows to 3 and drains.
      const j = await ctx.job(t.id, { state: "running", startedAt: clock });
      for (let step = 0; step < 6; step++) {
        if (step < 3) await ctx.job((await ctx.ticket(`Queued ${hour}-${step}`)).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: clock });
        if (step === 2) {
          await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, j.id));
          await ctx.landed(t);
        }
        if (step === 4) await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.state, "queued"));
        await ctx.built.ledger.pass();
        ctx.advance(10);
      }
    }
    expect(await ctx.faultCards()).toHaveLength(0);
    expect(await ctx.faultWakes()).toHaveLength(0);
    // And the tallies show the line's checks did run.
    const tallies = await ctx.db.select().from(detectorTallies).where(eq(detectorTallies.kind, "queue-growing"));
    expect(tallies.reduce((n, r) => n + r.checked, 0)).toBeGreaterThan(100);
  });
});

describe("main red: a failed check of main's own tip sets it, a branch failure never does (criterion 4)", () => {
  const FAIL_LOG = "FAIL  test (exit 1)\n  FAIL  test/a.test.ts > adds up\nAssertionError: expected 1 to be 2";
  const complete = (jobId: string, commit: string, over: Partial<{ exitCode: number | null; logTail: string; timedOut: boolean }> = {}) =>
    checkQueue(ctx.db).complete(jobId, { runnerId: null, commit, exitCode: 1, logTail: FAIL_LOG, ...over }, clock);

  it("a failed check on the recorded main tip sets the project red with that commit; the ledger raises one fault; a pass on it sets green", async () => {
    const tip = "e".repeat(40);
    await ctx.ticket("Landed change", { systemState: "done", mergeCommit: tip, mergedAt: new Date(clock.getTime() - 60 * MIN) });
    const t = await ctx.ticket("Re-check of main", { systemState: "in_progress" });
    const j = await ctx.job(t.id, { kind: "pre_review", scope: "quick", commit: tip, state: "running", startedAt: clock });
    await complete(j.id, tip);
    const [p] = await ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId));
    expect(p).toMatchObject({ mainState: "red", mainStateCommit: tip });
    expect(await ctx.db.select().from(activity).where(eq(activity.kind, "main_red"))).toHaveLength(1);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("main-red");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect(cards[0]!.question).toContain(tip.slice(0, 12));
    // A pass on the same tip is green again, and the fault closes by itself.
    const j2 = await ctx.job(t.id, { kind: "pre_review", scope: "quick", commit: tip, state: "running", startedAt: clock });
    await checkQueue(ctx.db).complete(j2.id, { runnerId: null, commit: tip, exitCode: 0, logTail: "ok" }, clock);
    expect((await ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)))[0]!.mainState).toBe("green");
    await ctx.built.alerts.sweep();
    expect((await ctx.faultCards("main-red"))[0]!.status).not.toBe("open");
  });

  it("a branch's failed check never sets red, not even twice, or with the same failing line on two tickets", async () => {
    await ctx.ticket("Landed change", { systemState: "done", mergeCommit: "e".repeat(40), mergedAt: new Date(clock.getTime() - 60 * MIN) });
    for (const title of ["Branch one", "Branch two"]) {
      const t = await ctx.ticket(title);
      const j = await ctx.job(t.id, { state: "running", startedAt: clock });
      await complete(j.id, "f".repeat(40));
    }
    expect((await ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)))[0]!.mainState).toBe("unknown");
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("main-red")).toHaveLength(0);
  });

  it("a time-out, a lost machine or a log naming no step on main's tip is not a failure of main", async () => {
    const tip = "e".repeat(40);
    await ctx.ticket("Landed change", { systemState: "done", mergeCommit: tip, mergedAt: new Date(clock.getTime() - 60 * MIN) });
    const t = await ctx.ticket("Re-check of main", { systemState: "in_progress" });
    for (const over of [{ timedOut: true }, { exitCode: null }, { logTail: "Killed" }]) {
      const j = await ctx.job(t.id, { kind: "pre_review", scope: "quick", commit: tip, state: "running", startedAt: clock });
      await complete(j.id, tip, over);
    }
    expect((await ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)))[0]!.mainState).toBe("unknown");
  });
});

