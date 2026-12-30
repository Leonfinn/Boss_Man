// DR-085 (BOS-3247): the merge and check line's kinds on the stuck-work ledger. Every clock is a stored row or a stored reading
// (a restart or a takeover keeps it); the old alarms kept theirs in memory (BOS-1515: a takeover reset the 45-minute no-landing
// clock, A2 on 1 Dec). Injected clock throughout, a real database, the real ladder.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, decisions, detectorTallies, expectations, projects, reviewHolds, reviewHoldWaits, runs, settings, tickets, wakes } from "../src/db/schema.js";
import type { Ladder } from "../src/services/alert-ladder.js";
import { readFileSync } from "node:fs";
import { EXPECT_RULES, ledgerStatus, recordFaultPlan, stuckLedger } from "../src/services/stuck-ledger.js";
import { mergeContext } from "../src/services/decision-context.js";
import { faultFixText, openLineFaults } from "../src/services/line-faults.js";
import { mergeJamService } from "../src/services/merge-jam.js";
import { alertClearing, clearWhenOf } from "../src/services/alert-clearing.js";
import { CHECK_FAILURE_KIND } from "../src/services/check-failure-key.js";
import { record } from "../src/services/activity.js";
import { lineEvent, passedCheckWaitingToLand } from "../src/services/merge-line.js";
import { DEPLOY_WAIT_KEY } from "../src/services/deploy-wait-hold.js";
import { UPDATE_HOLD_FLOOR_KEY } from "../src/services/update-waits.js";
import { QUEUE_READINGS_KEY, QUEUE_SAMPLE_MIN } from "../src/services/queue-growth.js";
import { checkQueue } from "../src/services/check-queue.js";
import { BACKGROUND_LANE_AGE_KEY } from "../src/services/check-gate.js";
import { CI_WAIT_OVER_MIN, LINE_KINDS } from "../src/services/stuck-line-rules.js";
import { DEC8_MERGE_LINE_ROWS } from "./fixtures/merge-line-8-dec.js";

type Db = Awaited<ReturnType<typeof openPglite>>["db"];
let ctx: Awaited<ReturnType<typeof setup>>;
let clock: Date;
const MIN = 60_000;
/** A grouped undelivered-wakes alert keeps its lead fault kind on top, but is not one of the line's own fault cards. */
const isGroupedWakeAlert = (c: { context: unknown }) => !!(c.context as { undeliveredWakes?: { grouped?: boolean } }).undeliveredWakes?.grouped;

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
  const job = async (ticketId: string, set: Partial<typeof checkJobs.$inferInsert> = {}) => {
    const queuedAt = set.queuedAt ?? clock;
    return (await db.insert(checkJobs).values({ companyId, projectId: project.id, ticketId, kind: "merge", scope: "full", commit: "a".repeat(40), tree: "b".repeat(40), state: "queued", queuedAt, enqueuedAt: queuedAt, ...set }).returning())[0]!;
  };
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
  return { db, close, get built() { return built; }, req, restart, companyId, projectId: project.id, dev, infra, ceo: ceo!, advance, ticket, job, faultCards, faultWakes, ladderOf, landed };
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
    expect(cards[0]!.question).toContain("1 merge check is waiting or running in its queue");
    expect(cards[0]!.question).not.toContain("server_status");
    expect(cards[0]!.question).not.toContain("merge line");
    expect(cards[0]!.question).not.toContain("merge train");
    expect(cards[0]!.question).not.toContain("wait or run");
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`no-landing:${ctx.projectId}`);
    // The CEO fixes it (ordering is a choice), and it never reaches the owner by itself.
    expect((await ctx.ladderOf(cards[0]!.id)).rung).toBe("ceo");
    expect(cards[0]!.context).toMatchObject({ decisionsKind: "alert:fault" });
    // Later passes raise nothing new.
    ctx.advance(30);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("uses plural grammar for several waiting merge checks, in plain words", async () => {
    const a = await ctx.ticket("First change");
    const b = await ctx.ticket("Second change");
    await ctx.job(a.id);
    await ctx.job(b.id);
    await ctx.built.ledger.pass();
    ctx.advance(46);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("no-landing");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("2 merge checks are waiting or running in its queue");
    expect(cards[0]!.question).not.toContain("server_status");
    expect(cards[0]!.question).not.toContain("merge line");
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

  // BOS-4020 (8 Dec): four seats passed their merge checks and waited 25 to 30 minutes on GitHub CI while the last landing was 45
  // minutes old, and the alert fired, was answered "Not a fault", and fired again with a new "since" time.
  describe("a line that waits on GitHub CI, and a \"Not a fault\" answer (BOS-4020)", () => {
    const at = (minutes: number) => new Date(new Date("2026-12-02T14:00:00Z").getTime() + minutes * MIN);
    const ciWaitStarted = (t: typeof tickets.$inferSelect, minutes: number) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_started", commit: "e".repeat(40) }, at(minutes));
    const ciWaitEnded = (t: typeof tickets.$inferSelect, minutes: number) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_ended", commit: "e".repeat(40), outcome: "passed", waitedMs: 30 * MIN }, at(minutes));
    /** A seat whose merge check passed at `minutes` and which then waits on GitHub CI (the shape BOS-3790, 3871, 4005 and 4010 had). */
    const seatOnCi = async (title: string, minutes: number) => {
      const t = await ctx.ticket(title);
      await ctx.job(t.id, { state: "passed", startedAt: at(minutes - 20), endedAt: at(minutes) });
      await ciWaitStarted(t, minutes);
      return t;
    };
    const passUntil = async (minutes: number, step = 5) => {
      while (clock.getTime() < at(minutes).getTime()) {
        ctx.advance(Math.min(step, (at(minutes).getTime() - clock.getTime()) / MIN));
        await ctx.built.ledger.pass();
      }
    };
    const answerNotAFault = async (id: string) => ctx.db.update(decisions).set({ status: "answered", answer: "Not a fault", answeredAt: clock }).where(eq(decisions.id, id));

    it("seats that passed their checks and wait on GitHub CI are not 'nothing merged': no alert 45 minutes after the last landing", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last); // 14:00
      const queued = await ctx.ticket("Queued change");
      await ctx.job(queued.id); // a check still waits in the line from 14:00
      await ctx.built.ledger.pass();
      await passUntil(42);
      const a = await seatOnCi("Seat A", 42);
      const b = await seatOnCi("Seat B", 43);
      await seatOnCi("Seat C", 44);
      await seatOnCi("Seat D", 45);
      await passUntil(80); // 80 minutes after the landing, 38 after the passes: CI is still running and inside its limit
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      // CI finishes and both land: still nothing raised, and the clock counts from the landing.
      await ciWaitEnded(a, 81);
      await ciWaitEnded(b, 81);
      ctx.advance(1);
      await ctx.landed(a);
      await ctx.landed(b);
      await passUntil(100);
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    });

    it("a GitHub CI wait past its limit is the alert: it says how long and on which ticket, in one card", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const queued = await ctx.ticket("Queued change");
      await ctx.job(queued.id);
      await ctx.built.ledger.pass();
      await passUntil(42);
      const a = await seatOnCi("Seat A", 42);
      await passUntil(42 + CI_WAIT_OVER_MIN - 1);
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      await passUntil(42 + CI_WAIT_OVER_MIN + 3);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toMatch(/^Waiting on GitHub CI for 7\d minutes on [A-Z]+-\d+ in "Site"/);
      expect(cards[0]!.question).not.toContain("merge checks wait or run");
      expect((cards[0]!.context as { fault: { key: string } }).fault.key).toContain(`:ci:${a.id}:`);
      // It does not repeat while the same wait goes on.
      await passUntil(42 + CI_WAIT_OVER_MIN + 40);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
    });

    it("a CI wait past its limit is the alert even when no merge check is queued", async () => {
      await seatOnCi("Seat A", 0);
      await passUntil(CI_WAIT_OVER_MIN + 3);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("Waiting on GitHub CI for");
    });

    // The pause floor (a server update's hold or a red main) applies to a CI wait's limit as it does to the 45-minute clock: the
    // hold is ours, not GitHub's delay. Without it this wait (open since minute 0) would be raised at minute 71, 41 minutes after
    // the hold lifted, for a delay that was ours.
    it("a server update hold during a GitHub CI wait is not counted against its limit", async () => {
      await seatOnCi("Seat A", 0);
      await passUntil(10);
      await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
      await passUntil(29); // 19 minutes of hold: the last pass that saw it on is at minute 29
      await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
      await passUntil(CI_WAIT_OVER_MIN + 5);
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      await passUntil(29 + CI_WAIT_OVER_MIN + 3);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("Waiting on GitHub CI for");
    });

    it("a line with no seat on GitHub CI and nothing landing still raises the plain alert at 45 minutes", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const queued = await ctx.ticket("Queued change");
      await ctx.job(queued.id);
      await passUntil(44);
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      await passUntil(47);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("Nothing has merged in \"Site\"");
    });

    // The 8 Dec shape: the row from the last landing fired at 45 minutes; a second row, from a later "since" (the oldest queued
    // check changed), came due nine minutes after the answer and fired again.
    it("'Not a fault' holds the alert for the same cause: the second row, with a later since, raises nothing", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last); // 14:00
      const first = await ctx.ticket("First queued");
      const firstJob = await ctx.job(first.id);
      await ctx.built.ledger.pass();
      await passUntil(9);
      const second = await ctx.ticket("Second queued");
      await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, firstJob.id));
      await ctx.job(second.id, { queuedAt: at(9) }); // the oldest live check is now from 14:09
      await passUntil(46);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      await answerNotAFault(cards[0]!.id);
      await passUntil(70);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1); // still just the answered one
      const open = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), eq(decisions.status, "open"), sql`${decisions.context}->'fault'->>'kind' = 'no-landing'`));
      expect(open).toHaveLength(0);
    });

    it("'Not a fault' stops holding when a seat joins the line after the answer", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const first = await ctx.ticket("First queued");
      await ctx.job(first.id);
      await passUntil(46);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      await answerNotAFault(cards[0]!.id);
      await passUntil(60);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
      const joined = await ctx.ticket("Joined later");
      await ctx.job(joined.id, { queuedAt: clock });
      await passUntil(110);
      expect(await ctx.faultCards("no-landing")).toHaveLength(2);
    });

    it("'Not a fault' stops holding after a landing: the next quiet 45 minutes raises again", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const first = await ctx.ticket("First queued");
      await ctx.job(first.id);
      await passUntil(46);
      const cards = await ctx.faultCards("no-landing");
      await answerNotAFault(cards[0]!.id);
      ctx.advance(2);
      const landedLater = await ctx.ticket("Landed later");
      await ctx.landed(landedLater);
      await ctx.built.ledger.pass();
      await passUntil(46 + 2 + 44);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
      await passUntil(46 + 2 + 48);
      expect(await ctx.faultCards("no-landing")).toHaveLength(2);
    });

    // BOS-3955 (restart rule): the hold, the open wait and the over-limit alert are all read from stored rows, so a takeover in
    // the middle of any of them changes nothing.
    it("a restart after the 'Not a fault' answer keeps the hold: the second row, with a later since, still raises nothing", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const first = await ctx.ticket("First queued");
      const firstJob = await ctx.job(first.id);
      await ctx.built.ledger.pass();
      await passUntil(9);
      const second = await ctx.ticket("Second queued");
      await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, firstJob.id));
      await ctx.job(second.id, { queuedAt: at(9) });
      await passUntil(46);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      await answerNotAFault(cards[0]!.id);
      await ctx.restart(); // the answer is a stored decision; the new server reads it, not the old one's memory
      await passUntil(60);
      await ctx.restart();
      await passUntil(120);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
    });

    it("a restart in the middle of a GitHub CI wait keeps the wait and the over-limit alert: one card, and one only", async () => {
      const last = await ctx.ticket("Landed change");
      await ctx.landed(last);
      const queued = await ctx.ticket("Queued change");
      await ctx.job(queued.id);
      await ctx.built.ledger.pass();
      await passUntil(42);
      const a = await seatOnCi("Seat A", 42);
      await passUntil(55);
      await ctx.restart();
      await passUntil(42 + CI_WAIT_OVER_MIN - 1); // still inside its limit after the takeover: nothing raised
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      await passUntil(42 + CI_WAIT_OVER_MIN + 3);
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
      await ctx.restart(); // the open card and the row are stored: a second takeover raises no second card
      await passUntil(42 + CI_WAIT_OVER_MIN + 40);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect((cards[0]!.context as { fault: { key: string } }).fault.key).toContain(`:ci:${a.id}:`);
    });

    // The alert is per project (its key carries the project): an answer in one project, or a seat on GitHub CI in another, never
    // changes a third's.
    it("another project's 'Not a fault' answer and GitHub CI wait leave this project's alert and its own clock alone", async () => {
      const other = ((await ctx.req("POST", `/api/companies/${ctx.companyId}/projects`, { name: "Docs" })).json() as { id: string }).id;
      const inOther = (title: string) => ctx.ticket(title, { projectId: other });
      const last = await ctx.ticket("Landed change"); // project Site: landing and a queued check at 14:00
      await ctx.landed(last);
      await ctx.job((await ctx.ticket("Queued change")).id);
      const docsLast = await inOther("Docs landed"); // project Docs: a seat on GitHub CI from minute 30
      await passUntil(30);
      const docsSeat = await inOther("Docs seat");
      await ctx.job(docsSeat.id, { projectId: other, state: "passed", startedAt: at(10), endedAt: at(30) });
      await ciWaitStarted(docsSeat, 30);
      await ctx.landed(docsLast);
      await passUntil(46);
      const site = await ctx.faultCards("no-landing");
      expect(site).toHaveLength(1); // Site's plain alert fires: Docs' CI wait is not Site's
      expect((site[0]!.context as { fault: { key: string } }).fault.key).toBe(`no-landing:${ctx.projectId}`);
      await answerNotAFault(site[0]!.id);
      await passUntil(30 + CI_WAIT_OVER_MIN + 3);
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(2); // Docs' wait ran past its limit: its own card; Site's answer did not hold it
      expect((cards.find((c) => c.id !== site[0]!.id)!.context as { fault: { key: string } }).fault.key).toBe(`no-landing:${other}:ci:${docsSeat.id}:${at(30).toISOString()}`);
      await passUntil(30 + CI_WAIT_OVER_MIN + 60);
      expect(await ctx.faultCards("no-landing")).toHaveLength(2); // and Docs' answer-less wait and Site's answered clock raise nothing more
    });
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
    expect(cards[0]!.question).toContain('"Seated change" has held a merge slot since 14:00 UTC');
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

  it("a seated ticket whose merge check is queued behind busy slots has a check: no fault, however long it waits", async () => {
    // Round 1 (Rod, Freddy): the row started for any seat with no RUNNING merge job, so a normally backlogged line raised it.
    const a = await ctx.ticket("Seated change");
    const other = await ctx.ticket("Another change");
    await ctx.job(other.id, { state: "running", startedAt: clock });
    await ctx.job(a.id, { state: "queued", queuedAt: clock });
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(4);
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    expect(await ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"))).toHaveLength(0);
    // And a row that started before the job was queued is met by the queued job (the rule's own check, not only the start).
    const b = await ctx.ticket("Seated later");
    const second = ledgerWithSeats([b]);
    await second.pass();
    ctx.advance(1);
    await ctx.job(b.id, { state: "queued", queuedAt: clock });
    ctx.advance(3);
    await second.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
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

  // BOS-3518: the shape BOS-3513 left on 4 Dec. The landing wrote `ci_wait_started` when its merge check started (08:48), the check
  // passed at 09:14 and the seat then waited for GitHub's CI until 09:28 with no newer row. The ledger saw the seat at 09:15.
  describe("a passed check whose landing waits for GitHub CI (BOS-3518)", () => {
    const waitStarted = (t: typeof tickets.$inferSelect, minutesAgo: number) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_started", commit: "e".repeat(40) }, new Date(clock.getTime() - minutesAgo * MIN));
    const waitEnded = (t: typeof tickets.$inferSelect, minutesAgo: number, outcome = "stopped") => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_ended", commit: "e".repeat(40), outcome, waitedMs: 30 * MIN }, new Date(clock.getTime() - minutesAgo * MIN));
    const passedCheck = (t: typeof tickets.$inferSelect, minutesAgo: number) => ctx.job(t.id, { state: "passed", startedAt: new Date(clock.getTime() - (minutesAgo + 26) * MIN), endedAt: new Date(clock.getTime() - minutesAgo * MIN) });
    const rows = () => ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"));

    it("starts no row and raises no fault for a seat with an open GitHub wait, however long the wait lasts", async () => {
      const a = await ctx.ticket("Seated change");
      await waitStarted(a, 27); // the check started 27 minutes ago
      await passedCheck(a, 1); // and passed a minute ago
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      ctx.advance(4);
      await ledger.pass();
      ctx.advance(30);
      await ledger.pass();
      expect(await rows()).toHaveLength(0);
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    });

    it("keeps it across a restart (the stored rows hold the wait, not the train's memory)", async () => {
      const a = await ctx.ticket("Seated change");
      await waitStarted(a, 27);
      await passedCheck(a, 1);
      await ledgerWithSeats([a]).pass();
      await ctx.restart();
      ctx.advance(10);
      await ledgerWithSeats([a]).pass();
      expect(await rows()).toHaveLength(0);
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    });

    it("a row already started is met by an open wait: 'waiting for GitHub CI'", async () => {
      const a = await ctx.ticket("Seated change");
      const ledger = ledgerWithSeats([a]);
      await ledger.pass(); // a row starts at 14:00: no wait is open yet
      expect(await rows()).toHaveLength(1);
      await waitStarted(a, 5); // the wait's start row is older than the seat row's start, as in BOS-3513
      ctx.advance(4);
      await ledger.pass();
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
      expect((await rows())[0]!.metAt).not.toBeNull();
    });

    it("the clock applies again once the wait has ended without a merge or a new check", async () => {
      const a = await ctx.ticket("Seated change");
      await waitStarted(a, 45);
      await waitEnded(a, 10, "failed");
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      expect(await rows()).toHaveLength(1);
      ctx.advance(2);
      await ledger.pass();
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
      ctx.advance(1);
      await ledger.pass();
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(1);
    });

    it("a later wait of a second attempt is open again after the first ended", async () => {
      const a = await ctx.ticket("Seated change");
      await waitStarted(a, 60);
      await waitEnded(a, 40, "failed");
      await waitStarted(a, 20);
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      ctx.advance(10);
      await ledger.pass();
      expect(await rows()).toHaveLength(0);
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    });

    it("a start row older than the wait's own ceiling with no end row (lost to a crash) is not an open wait", async () => {
      const a = await ctx.ticket("Seated change");
      await waitStarted(a, 200);
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      ctx.advance(3);
      await ledger.pass();
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(1);
    });

    it("another ticket's open wait does not quiet this seat", async () => {
      const a = await ctx.ticket("Seated change");
      const other = await ctx.ticket("Other change");
      await waitStarted(other, 20);
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      ctx.advance(3);
      await ledger.pass();
      expect(await ctx.faultCards("seat-no-check")).toHaveLength(1);
    });

    it("a seat whose last check failed is still seat-no-check, and its words name the failure, not 'no merge check has started'", async () => {
      const a = await ctx.ticket("Seated change");
      await ctx.job(a.id, { state: "failed", startedAt: new Date(clock.getTime() - 30 * MIN), endedAt: new Date(clock.getTime() - 5 * MIN) });
      const ledger = ledgerWithSeats([a]);
      await ledger.pass();
      ctx.advance(3);
      await ledger.pass();
      const cards = await ctx.faultCards("seat-no-check");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("no merge check is queued or running for it; its last merge check failed at 13:55 UTC");
      expect(cards[0]!.question).not.toContain("no merge check has started");
      expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    });
  });
});

// BOS-3676: 5 Dec, BOS-3635 and BOS-3653 passed their merge check (15:46/15:47) and GitHub CI (15:19/15:29) and never landed;
// the only card said "no merge check has started for it".
describe("passed-not-landed: a seat whose check and CI passed and which has not landed 10 minutes on", () => {
  const ledgerWithSeats = (seats: Array<{ id: string }>) => stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => seats.map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })), now: () => clock });
  const at = (hh: number, mm: number) => new Date(Date.UTC(2026, 11, 2, hh, mm));
  const event = (t: typeof tickets.$inferSelect, when: Date, e: Parameters<typeof lineEvent>[2]) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, e, when);
  /** The 5 Dec shape: the wait started with the check at 13:10, CI passed 13:29, the check passed 13:47. */
  const passedSeat = async (title: string, ci: "passed" | "failed" | "none" = "passed") => {
    const t = await ctx.ticket(title);
    await ctx.job(t.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 47) });
    if (ci !== "none") {
      await event(t, at(13, 10), { event: "ci_wait_started", commit: "e".repeat(40) });
      await event(t, at(13, 29), { event: "ci_wait_ended", commit: "e".repeat(40), outcome: ci, waitedMs: 19 * MIN });
    }
    await event(t, at(13, 47), { event: "check_ended", check: "merge", way: "queue", passed: true });
    return t;
  };

  it("raises its own fault to the infra engineer with true words, and no seat-no-check card", async () => {
    clock = at(13, 48);
    const a = await passedSeat("Passed change");
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(8); // 13:56: 9 minutes after the pass
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    ctx.advance(1); // 13:57
    await ledger.pass();
    const cards = await ctx.faultCards("passed-not-landed");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Passed change" passed its merge check at 13:47 UTC and GitHub CI at 13:29 UTC, and has not landed');
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`passed-not-landed:${a.id}`);
    // Later passes and an hour of sitting add nothing, and seat-no-check never says "no merge check has started".
    for (let i = 0; i < 6; i++) {
      ctx.advance(10);
      await ledger.pass();
    }
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(1);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a check that needed no GitHub CI: words name the check only; the clock survives a restart", async () => {
    clock = at(13, 50);
    const a = await passedSeat("No CI change", "none");
    await ledgerWithSeats([a]).pass();
    await ctx.restart();
    ctx.advance(7); // 13:57, 10 minutes after the pass at 13:47
    await ledgerWithSeats([]).pass();
    const cards = await ctx.faultCards("passed-not-landed");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"No CI change" passed its merge check at 13:47 UTC, and has not landed');
    expect(cards[0]!.question).not.toContain("GitHub CI");
  });

  it("a seat that lands, or gets a new merge check, before the deadline raises nothing", async () => {
    clock = at(13, 48);
    const a = await passedSeat("Landing change");
    const b = await passedSeat("Rechecked change");
    const ledger = ledgerWithSeats([a, b]);
    await ledger.pass();
    ctx.advance(3);
    await ctx.db.update(tickets).set({ mergedAt: clock, mergeCommit: "c".repeat(40) }).where(eq(tickets.id, a.id));
    await ctx.job(b.id, { state: "queued", queuedAt: clock });
    ctx.advance(10);
    await ledgerWithSeats([b]).pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("GitHub CI that failed is not a pass: the seat is seat-no-check, worded with both outcomes", async () => {
    clock = at(13, 48);
    const a = await passedSeat("CI failed change", "failed");
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(3);
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    const cards = await ctx.faultCards("seat-no-check");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("its last merge check passed at 13:47 UTC and GitHub CI ended (failed) at 13:29 UTC");
  });

  it("a seat that moved on after its pass and then sits again falls back to seat-no-check, which names the passed check", async () => {
    clock = at(13, 48);
    const a = await passedSeat("Restacked change");
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(2);
    await event(a, clock, { event: "attempt", by: "Boss Man" });
    ctx.advance(8);
    await ledger.pass(); // the passed-not-landed row is met: the seat moved
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    ctx.advance(1);
    await ledger.pass(); // the seat still sits: seat-no-check's row starts now
    ctx.advance(3);
    await ledger.pass();
    const cards = await ctx.faultCards("seat-no-check");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("its last merge check passed at 13:47 UTC and GitHub CI passed at 13:29 UTC");
  });

  // The 5 Dec shape (BOS-3674): passed seats waited 18 minutes behind a front check that ran 80 minutes. That wait is normal; only
  // a seat that still has not landed 10 minutes after the check ahead ended is a fault.
  it("a seat waiting behind a running check gets no card, however long; 10 minutes after that check ends with no landing it does", async () => {
    clock = at(13, 48);
    const rows = () => ctx.db.select().from(expectations).where(eq(expectations.kind, "passed-not-landed"));
    const a = await passedSeat("Waiting change");
    const ledger = ledgerWithSeats([a]);
    await ledger.pass(); // nothing runs yet: a row starts, clocked from the pass at 13:47
    expect(await rows()).toHaveLength(1);
    ctx.advance(2); // 13:50: a check ahead starts
    const front = await ctx.ticket("Front change");
    const frontJob = await ctx.job(front.id, { state: "running", startedAt: clock });
    for (let i = 0; i < 18; i++) {
      ctx.advance(1); // to 14:08, past the 10 minutes from the pass
      await ledger.pass();
    }
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    const waited = await rows();
    expect(waited).toHaveLength(1); // the first row was met and no new one started while the check ahead ran
    expect(waited[0]!.metAt).not.toBeNull();
    await ctx.db.update(checkJobs).set({ state: "passed", endedAt: clock }).where(eq(checkJobs.id, frontJob.id)); // 14:08
    ctx.advance(9); // 14:17
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    ctx.advance(1); // 14:18, 10 minutes after the check ahead ended
    await ledger.pass();
    const cards = await ctx.faultCards("passed-not-landed");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Waiting change" passed its merge check at 13:47 UTC and GitHub CI at 13:29 UTC, the merge check ahead of it ended at 14:08 UTC, and has not landed');
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("BOS-4202: a passed-not-landed row is excused after a restart while a seat ahead still waits on GitHub CI", async () => {
    clock = at(13, 48);
    const head = await ctx.ticket("Head change");
    const back = await passedSeat("Waiting behind CI");
    await ledgerWithSeats([head, back]).pass(); // starts a passed-not-landed row for the back seat, storing `head` ahead of it
    const [row] = await ctx.db.select().from(expectations).where(and(eq(expectations.kind, "passed-not-landed"), eq(expectations.subject, back.id)));
    expect(row!.subjectRef).toMatchObject({ ahead: [head.id] });
    ctx.advance(1); // 13:49: the seat ahead starts its GitHub CI wait.
    await event(head, clock, { event: "ci_wait_started", commit: "e".repeat(40) });
    await ctx.restart(); // the train's memory is empty; only the stored row and the seat ahead's open wait remain.
    ctx.advance(9); // 13:58, past the row's 10-minute deadline (13:57).
    await ledgerWithSeats([]).pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
  });
});

// BOS-3991: 8 Dec, BOS-3988's local merge check passed at 06:22:57 and its GitHub CI passed at 06:25:13 (after the local
// check), while BOS-3593's merge check ahead ran until 06:37:52. passedCheckWaitingToLand only accepted a newest check_ended
// row, so the ci_wait_ended row looked like a seat with nothing ahead and passed-not-landed fired at 06:35.
describe("passed-not-landed: GitHub CI passing after the local merge check (BOS-3991)", () => {
  const ledgerWithSeats = (seats: Array<{ id: string }>) => stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => seats.map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })), now: () => clock });
  const at = (hh: number, mm: number) => new Date(Date.UTC(2026, 11, 2, hh, mm));
  const event = (t: typeof tickets.$inferSelect, when: Date, e: Parameters<typeof lineEvent>[2]) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, e, when);
  /** The 8 Dec shape: the local check passes, then GitHub CI ends passed (or is covered) after it. */
  const passedThenCi = async (title: string, ci: "ended" | "covered") => {
    const t = await ctx.ticket(title);
    await ctx.job(t.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    if (ci === "ended") {
      await event(t, at(13, 10), { event: "ci_wait_started", commit: "e".repeat(40) });
      await event(t, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
      await event(t, at(13, 55), { event: "ci_wait_ended", commit: "e".repeat(40), outcome: "passed", waitedMs: 45 * MIN });
    } else {
      await event(t, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
      await event(t, at(13, 55), { event: "ci_covered", by: "ticket behind", commit: "e".repeat(40) });
    }
    return t;
  };

  it("the 8 Dec shape: no card while another merge check in the project is still running", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await passedThenCi("Back change", "ended");
    const ledger = ledgerWithSeats([back]);
    await ledger.pass();
    ctx.advance(10); // 14:10, past 10 minutes from the pass and GitHub CI at 13:55
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a ci_covered row after the check ended counts as passed too", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await passedThenCi("Covered change", "covered");
    const ledger = ledgerWithSeats([back]);
    await ledger.pass();
    ctx.advance(10);
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a later landing-turn row does not undo the passed check", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await passedThenCi("Turn change", "ended");
    await event(back, at(13, 56), { event: "landing_turn", action: "queued" });
    const ledger = ledgerWithSeats([back]);
    await ledger.pass();
    ctx.advance(20);
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("stored rows across a restart: quiet while the check ahead runs, and a card 10 minutes after that check ends", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    const frontJob = await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await passedThenCi("Waiting change", "ended");
    const ledger = ledgerWithSeats([back]);
    await ledger.pass(); // 14:00: excused by the check ahead
    ctx.advance(5); // 14:05
    await ledger.pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    await ctx.db.update(checkJobs).set({ state: "passed", endedAt: at(14, 20) }).where(eq(checkJobs.id, frontJob.id));
    clock = at(14, 20);
    await ctx.restart(); // the train's memory is empty; the stored rows must carry the clock
    ctx.advance(1); // 14:21
    await ledgerWithSeats([back]).pass();
    ctx.advance(8); // 14:29, 9 minutes after the check ahead ended
    await ledgerWithSeats([back]).pass();
    expect(await ctx.faultCards("passed-not-landed")).toHaveLength(0);
    ctx.advance(1); // 14:30, 10 minutes after the check ahead ended
    await ledgerWithSeats([back]).pass();
    const cards = await ctx.faultCards("passed-not-landed");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Waiting change" passed its merge check at 13:52 UTC and GitHub CI at 13:55 UTC, the merge check ahead of it ended at 14:20 UTC, and has not landed');
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a passed GitHub CI after a failed local check does not excuse the seat while another merge check runs", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const ended = await ctx.ticket("Failed then CI passed");
    await ctx.job(ended.id, { state: "failed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(ended, at(13, 10), { event: "ci_wait_started", commit: "e".repeat(40) });
    await event(ended, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: false });
    await event(ended, at(13, 55), { event: "ci_wait_ended", commit: "e".repeat(40), outcome: "passed", waitedMs: 45 * MIN });
    const covered = await ctx.ticket("Failed then covered");
    await ctx.job(covered.id, { state: "failed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(covered, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: false });
    await event(covered, at(13, 55), { event: "ci_covered", by: "ticket behind", commit: "e".repeat(40) });
    expect(await passedCheckWaitingToLand(ctx.db, ended.id, ctx.projectId)).toBe(false);
    expect(await passedCheckWaitingToLand(ctx.db, covered.id, ctx.projectId)).toBe(false);
  });

  it("a check_ended pass does not excuse the seat when GitHub CI had already failed for that check", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await ctx.ticket("Passed check, failed CI");
    await ctx.job(back.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 47) });
    await event(back, at(13, 10), { event: "ci_wait_started", commit: "e".repeat(40) });
    await event(back, at(13, 29), { event: "ci_wait_ended", commit: "e".repeat(40), outcome: "failed", waitedMs: 19 * MIN });
    await event(back, at(13, 47), { event: "check_ended", check: "merge", way: "queue", passed: true });
    expect(await passedCheckWaitingToLand(ctx.db, back.id, ctx.projectId)).toBe(false);
  });

  it("a stale passed job is not excused after a restack or failed attempt followed by a hold row", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const restacked = await ctx.ticket("Restacked then held");
    await ctx.job(restacked.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(restacked, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
    await event(restacked, at(13, 56), { event: "restacked", why: "ahead_changed", restacks: 1 });
    await event(restacked, at(13, 58), { event: "hold_started", hold: "train" });
    const failed = await ctx.ticket("Failed attempt then held");
    await ctx.job(failed.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(failed, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
    await event(failed, at(13, 56), { event: "attempt_failed", reason: "check_failed" });
    await event(failed, at(13, 58), { event: "hold_started", hold: "train" });
    const held = await ctx.ticket("Held after pass");
    await ctx.job(held.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(held, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
    await event(held, at(13, 58), { event: "hold_started", hold: "train" });
    expect(await passedCheckWaitingToLand(ctx.db, restacked.id, ctx.projectId)).toBe(false);
    expect(await passedCheckWaitingToLand(ctx.db, failed.id, ctx.projectId)).toBe(false);
    expect(await passedCheckWaitingToLand(ctx.db, held.id, ctx.projectId)).toBe(true);
  });

  it("a flaky rerun pass is a pass while another merge check runs", async () => {
    clock = at(14, 0);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", queuedAt: at(13, 25), startedAt: at(13, 30) });
    const back = await ctx.ticket("Flaky pass");
    await ctx.job(back.id, { state: "passed", queuedAt: at(13, 5), startedAt: at(13, 10), endedAt: at(13, 52) });
    await event(back, at(13, 52), { event: "check_ended", check: "merge", way: "queue", passed: true });
    await event(back, at(13, 53), { event: "rerun", check: "merge", passed: true });
    expect(await passedCheckWaitingToLand(ctx.db, back.id, ctx.projectId)).toBe(true);
  });
});

// BOS-3674: 5 Dec 15:46. BOS-3635 and BOS-3653 had passed their checks (and GitHub CI) and waited 18 minutes to land behind the front
// change, whose own check ran 80 minutes. The seat rule saw no queued or running check and no open GitHub wait, and raised
// "no merge check has started" for both, although each check had ended before the ledger first saw the seat.
describe("seat-no-check: a passed check waiting to land behind a running one (BOS-3674)", () => {
  const ledgerWithSeats = (seats: Array<{ id: string }>) => stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => seats.map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })), now: () => clock });
  const checkEnded = (t: typeof tickets.$inferSelect, passed: boolean | null) =>
    lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "check_ended", check: "scripts/check-quick.sh", way: "queue", passed }, clock);
  const rows = () => ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"));

  it("raises nothing for a seat whose check passed while another merge check is still running, however long it waits", async () => {
    const front = await ctx.ticket("Front change");
    const a = await ctx.ticket("Seated change");
    await ctx.job(front.id, { state: "running", startedAt: clock });
    await checkEnded(a, true);
    ctx.advance(1); // the ledger first sees the seat after its check ended
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(4);
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await rows()).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("still raises when nothing is queued or running in the project: the wait then has no work ahead of it", async () => {
    const a = await ctx.ticket("Seated change");
    await checkEnded(a, true);
    ctx.advance(1);
    const ledger = ledgerWithSeats([a]);
    await ledger.pass();
    ctx.advance(3);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(1);
  });

  it("still raises for a check that ended failed or with no result, even with a check running ahead", async () => {
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", startedAt: clock });
    const failed = await ctx.ticket("Failed change");
    const unknown = await ctx.ticket("Unknown change");
    await checkEnded(failed, false);
    await checkEnded(unknown, null);
    ctx.advance(1);
    const ledger = ledgerWithSeats([failed, unknown]);
    await ledger.pass();
    ctx.advance(3);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(2);
  });

  // BOS-4023: 8 Dec, BOS-4010's check failed at 21:42 and, as a back seat, it waited on the seat ahead (the train's design).
  it("raises nothing for a back seat whose check failed and that waits on the seat ahead", async () => {
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", startedAt: clock });
    const back = await ctx.ticket("Back change");
    await checkEnded(back, false);
    ctx.advance(1);
    const ledger = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => [{ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: back.id, failedWaiting: true }], now: () => clock });
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await rows()).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  // BOS-4239: a seat whose check passed and whose GitHub CI rides on the run of the seat behind it has no wait row of its own;
  // without the mark it reads as a passed seat with nothing running (the row the next test opens).
  it("raises nothing for a passed seat whose GitHub CI rides on the run of the seat behind it", async () => {
    const a = await ctx.ticket("Seated change");
    await checkEnded(a, true);
    ctx.advance(1);
    const ledger = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => [{ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: a.id, ciDeferred: true }], now: () => clock });
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await rows()).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a row opened while nothing ran is met once a check ahead is running and the seat's check has passed", async () => {
    const a = await ctx.ticket("Seated change");
    await checkEnded(a, true);
    ctx.advance(1); // the row starts after the check ended, so a newer merge-line row does not meet it
    const ledger = ledgerWithSeats([a]);
    await ledger.pass(); // nothing runs yet: a row starts
    expect(await rows()).toHaveLength(1);
    ctx.advance(1);
    const front = await ctx.ticket("Front change");
    await ctx.job(front.id, { state: "running", startedAt: clock });
    ctx.advance(3);
    await ledger.pass();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
    expect((await rows())[0]!.metAt).not.toBeNull();
  });
});

// BOS-3990: 8 Dec, BOS-3880 (back seat) failed its own GitHub CI while BOS-3843 (the seat ahead) still waited on its own GitHub
// CI. `merge-train.ts` `ciFailure()` holds the back seat for attribution; because the wait outran SEAT_NO_CHECK_MIN by 2.6 s, a
// healthy ticket raised a seat-no-check fault. The reconcile now excuses a seat while a seat ahead still waits on GitHub CI (or
// still runs/queues its check), and reads the seats ahead from the row, so a restart keeps the exemption.
describe("seat-no-check: a back seat whose own check/CI ended while a seat ahead still runs or waits (BOS-3990)", () => {
  const ledgerWithSeats = (seats: Array<{ id: string }>) => stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => seats.map((s) => ({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: s.id })), now: () => clock });
  const rows = () => ctx.db.select().from(expectations).where(eq(expectations.kind, "seat-no-check"));
  const waitStarted = (t: typeof tickets.$inferSelect, minutesAgo: number) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_started", commit: "e".repeat(40) }, new Date(clock.getTime() - minutesAgo * MIN));
  const waitEnded = (t: typeof tickets.$inferSelect, minutesAgo: number, outcome = "failed") => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, { event: "ci_wait_ended", commit: "e".repeat(40), outcome, waitedMs: 30 * MIN }, new Date(clock.getTime() - minutesAgo * MIN));

  it("the 8 Dec shape: no card for a back seat whose GitHub CI failed while the seat ahead's own GitHub CI still waits", async () => {
    // Head seat (BOS-3843): passed its own check, then waited for GitHub's CI, still open.
    const head = await ctx.ticket("Head change");
    await waitStarted(head, 40);
    await ctx.job(head.id, { state: "passed", startedAt: new Date(clock.getTime() - 60 * MIN), endedAt: new Date(clock.getTime() - 30 * MIN) });
    // Back seat (BOS-3880): passed its check, its GitHub CI then ended failed, and no new check started.
    const back = await ctx.ticket("Back change");
    await waitStarted(back, 40);
    await waitEnded(back, 5);
    await ctx.job(back.id, { state: "passed", startedAt: new Date(clock.getTime() - 60 * MIN), endedAt: new Date(clock.getTime() - 30 * MIN) });
    const ledger = ledgerWithSeats([head, back]); // head first, as the train seats them
    await ledger.pass(); // the ledger first sees the back seat after its CI ended
    ctx.advance(4);
    await ledger.pass();
    ctx.advance(30);
    await ledger.pass();
    expect(await rows()).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("excuses the back seat even when the seat ahead only runs/queues its own merge check (no GitHub wait on it)", async () => {
    const head = await ctx.ticket("Head change");
    await ctx.job(head.id, { state: "running", startedAt: clock });
    const back = await ctx.ticket("Back change");
    await waitStarted(back, 40);
    await waitEnded(back, 5);
    await ctx.job(back.id, { state: "failed", startedAt: new Date(clock.getTime() - 60 * MIN), endedAt: new Date(clock.getTime() - 30 * MIN) });
    const ledger = ledgerWithSeats([head, back]);
    await ledger.pass();
    ctx.advance(4);
    await ledger.pass();
    expect(await rows()).toHaveLength(0);
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("a row already started is excused after a restart by the seats ahead stored on it, not the train's memory", async () => {
    const head = await ctx.ticket("Head change");
    const back = await ctx.ticket("Back change");
    await waitStarted(back, 40);
    await waitEnded(back, 0); // the back seat's own GitHub CI ends now; nothing ahead is working yet
    const ledger = ledgerWithSeats([head, back]);
    await ledger.pass(); // 14:00: a row starts for the back seat, with the seat ahead stored on it
    expect((await rows()).filter((r) => r.subject === back.id)).toHaveLength(1);
    ctx.advance(1); // 14:01: the seat ahead now waits on its own GitHub CI
    await lineEvent(ctx.db, { id: head.id, companyId: ctx.companyId }, { event: "ci_wait_started", commit: "e".repeat(40) }, clock);
    await ctx.restart();
    // After the restart the train's memory is empty; the row's stored seat ahead and its open wait are the only evidence.
    ctx.advance(2); // 14:03: the row is due
    await ledgerWithSeats([]).pass();
    expect((await rows()).filter((r) => r.subject === back.id)[0]!.metAt).not.toBeNull();
    expect(await ctx.faultCards("seat-no-check")).toHaveLength(0);
  });

  it("after a restart, the clock applies again when the stored seat ahead's wait ends partway through", async () => {
    const head = await ctx.ticket("Head change");
    const back = await ctx.ticket("Back change");
    await waitStarted(back, 40);
    await waitEnded(back, 2); // the back seat's own GitHub CI ended before the row starts, so the row is not met by it
    const ledger = ledgerWithSeats([head, back]);
    await ledger.pass(); // 14:00: a row starts for the back seat, with the seat ahead stored on it
    expect((await rows()).filter((r) => r.subject === back.id)).toHaveLength(1);
    // The seat ahead takes up its own GitHub wait after the row started, and the server restarts before the next pass.
    await lineEvent(ctx.db, { id: head.id, companyId: ctx.companyId }, { event: "ci_wait_started", commit: "e".repeat(40) }, new Date(clock.getTime() + 1 * MIN));
    await ctx.restart();
    ctx.advance(2); // 14:02
    // Its wait ends with no new check and no landing, so nothing ahead works now and the stored row's clock applies again.
    await waitEnded(head, 0); // 14:02
    ctx.advance(2); // 14:04, past the row's 3-minute deadline (14:03)
    await ledgerWithSeats([]).pass(); // the train's memory is empty after the restart; the row and its stored seat ahead are all it has
    const cards = (await ctx.faultCards("seat-no-check")).filter((c) => (c.context as { fault: { key: string } }).fault.key === `seat-no-check:${back.id}`);
    expect(cards).toHaveLength(1);
  });

  it("still fires within 3 minutes once no seat ahead waits or runs: the wait has nothing ahead to explain it", async () => {
    const head = await ctx.ticket("Head change");
    await waitStarted(head, 40);
    const back = await ctx.ticket("Back change");
    await waitStarted(back, 40);
    await waitEnded(back, 5);
    const ledger = ledgerWithSeats([head, back]);
    await ledger.pass(); // nothing runs/waits ahead? head's wait is open, so still excused below once it ends
    expect(await rows()).toHaveLength(0);
    // The seat ahead's own GitHub wait ends with no new check and no merge: nothing ahead is left to explain the back seat's wait.
    await waitEnded(head, 0); // now
    ctx.advance(1);
    await ledger.pass(); // a row starts now for the back seat (3-minute clock)
    expect((await rows()).filter((r) => r.subject === back.id)).toHaveLength(1);
    ctx.advance(2);
    await ledger.pass();
    expect((await ctx.faultCards("seat-no-check")).filter((c) => (c.context as { fault: { key: string } }).fault.key === `seat-no-check:${back.id}`)).toHaveLength(0);
    ctx.advance(1);
    await ledger.pass();
    expect((await ctx.faultCards("seat-no-check")).filter((c) => (c.context as { fault: { key: string } }).fault.key === `seat-no-check:${back.id}`)).toHaveLength(1);
  });

  it("a stale closed row's stored ahead list does not excuse the head seat: the live seat order decides", async () => {
    const other = await ctx.ticket("Other change");
    const seat = await ctx.ticket("Seated change");
    // 14:00: both seats idle, so the back seat's row is started with `other` stored ahead of it.
    await ledgerWithSeats([other, seat]).pass();
    ctx.advance(3); // 14:03: both clocks are due and raise cards.
    await ledgerWithSeats([other, seat]).pass();
    const cards = await ctx.faultCards("seat-no-check");
    expect(cards).toHaveLength(2);
    for (const c of cards) await ctx.db.update(decisions).set({ status: "answered", answer: "Not a fault", answeredAt: clock }).where(eq(decisions.id, c.id));
    expect((await rows()).filter((r) => r.subject === seat.id)[0]!.subjectRef).toMatchObject({ ahead: [other.id] });
    // `other` now works in another attempt (not seated) while `seat` is at the head of the train. The closed row's stale
    // ahead list must not keep suppressing the head seat's alarm.
    await ctx.job(other.id, { state: "running", startedAt: clock });
    ctx.advance(1); // 14:04: a fresh row starts for the head seat, with nothing ahead.
    await ledgerWithSeats([seat]).pass();
    expect((await rows()).filter((r) => r.subject === seat.id)).toHaveLength(2);
    ctx.advance(3); // 14:07, past the fresh row's 3-minute deadline.
    await ledgerWithSeats([seat]).pass();
    const open = (await ctx.faultCards("seat-no-check")).filter((c) => c.status === "open" && (c.context as { fault: { key: string } }).fault.key === `seat-no-check:${seat.id}`);
    expect(open).toHaveLength(1);
  });
});

describe("check-over-limit: a check running past twice its scope's limit (the runner's hard cap) plus 10 minutes", () => {
  it("a full or merge check is due at 190 minutes, a quick one at 70; each raises one fault to the infra engineer", async () => {
    const a = await ctx.ticket("Merging change");
    const b = await ctx.ticket("Quick-checked change", { systemState: "in_progress" });
    const full = await ctx.job(a.id, { state: "running", startedAt: clock });
    const quick = await ctx.job(b.id, { kind: "pre_review", scope: "quick", state: "running", startedAt: clock });
    await ctx.built.ledger.pass();
    ctx.advance(69);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(0);
    ctx.advance(1);
    await ctx.built.ledger.pass();
    let cards = await ctx.faultCards("check-over-limit");
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`check-over-limit:${quick.id}`);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id });
    expect(cards[0]!.question).toContain("after the 60-minute hard cap at which the runner should have stopped it (twice its 30-minute limit)");
    ctx.advance(119);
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

  it("BOS-3996: a check requeued by a takeover or a lost worker and started again is timed from its new start, not the cut-off one", async () => {
    const a = await ctx.ticket("Quick-checked change", { systemState: "in_progress" });
    const j = await ctx.job(a.id, { kind: "pre_review", scope: "quick", state: "running", startedAt: clock });
    await ctx.built.ledger.pass();
    // 13 minutes in, the server is taken over: the job goes back to the line and starts again 8 minutes later.
    ctx.advance(13);
    await ctx.db.update(checkJobs).set({ state: "queued", startedAt: null }).where(eq(checkJobs.id, j.id));
    await ctx.built.ledger.pass();
    ctx.advance(8);
    const restartedAt = clock;
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: restartedAt }).where(eq(checkJobs.id, j.id));
    await ctx.built.ledger.pass();
    // 70 minutes after the FIRST start (49 into the new run): the old deadline passes and nothing is raised.
    ctx.advance(49);
    await ctx.built.ledger.pass();
    expect(clock.getTime() - restartedAt.getTime()).toBe(49 * MIN);
    expect(await ctx.faultCards("check-over-limit")).toHaveLength(0);
    // 70 minutes after the NEW start the check is still running: now it is a real fault, worded from the new start.
    ctx.advance(21);
    await ctx.built.ledger.pass();
    expect(clock.getTime() - restartedAt.getTime()).toBe(70 * MIN);
    const cards = await ctx.faultCards("check-over-limit");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(`running since ${restartedAt.toISOString().slice(11, 16)}`);
  });
});

describe("queue-growing: up on 3 passes in a row and the oldest check waited over 60 minutes, whatever the slots do", () => {
  /** One sample every QUEUE_SAMPLE_MIN minutes, adding `add` queued checks first; the oldest one queued `oldestAgo` minutes ago. */
  const run = async (adds: number[], oldestAgo: number, busySlots = true) => {
    const a = await ctx.ticket("Waiting change");
    if (busySlots) await ctx.job(a.id, { state: "running", startedAt: clock });
    let first = true;
    for (const n of adds) {
      for (let i = 0; i < n; i++) await ctx.job((await ctx.ticket(`Queued ${Math.random()}`)).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: first ? new Date(clock.getTime() - oldestAgo * MIN) : clock }), (first = false);
      await ctx.built.ledger.pass();
      ctx.advance(QUEUE_SAMPLE_MIN);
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
      ctx.advance(QUEUE_SAMPLE_MIN);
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

  it("stays open with its fault plan on a 3-pass plateau and +1 arrivals while still overdue, and closes once the overdue backlog clears (BOS-4122)", async () => {
    const oldestTicket = await ctx.ticket("Oldest queued check");
    const oldestJob = await ctx.job(oldestTicket.id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: new Date(clock.getTime() - 40 * MIN) });
    // Build a growing queue over 6 samples: 1, 1, 1, 2, 3, 4 servable checks. The oldest wait is 65 minutes by the 6th.
    for (const add of [0, 0, 0, 1, 1, 1]) {
      for (let i = 0; i < add; i++) {
        await ctx.job((await ctx.ticket(`Queued ${Math.random()}`)).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: clock });
      }
      await ctx.built.ledger.pass();
      ctx.advance(QUEUE_SAMPLE_MIN);
    }

    const opened = await ctx.faultCards("queue-growing");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ forAgentId: ctx.infra.id, status: "open" });
    expect((await ctx.faultWakes()).filter((w) => w.agentId === ctx.infra.id)).toHaveLength(1);

    // Record a fault plan on the open card.
    const planBy = new Date(clock.getTime() + 60 * MIN);
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, decisionId: opened[0]!.id, agentId: ctx.infra.id, plan: "Draining overdue check backlog", by: planBy, now: clock })).toBeNull();

    // Plateau for 6 passes with no new arrivals: alert-clearing must keep the fault and its plan open while oldestMin > 60.
    for (let i = 0; i < 6; i++) {
      await ctx.built.ledger.pass();
      expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(0);
      ctx.advance(1);
    }

    // A +1 arrival arrives and plateaus for 3 more passes: must NOT open a second fault, re-wake infra, or drop the plan.
    await ctx.job((await ctx.ticket("One more arrival")).id, { kind: "pre_review", scope: "quick", state: "queued", queuedAt: clock });
    for (let i = 0; i < 4; i++) {
      await ctx.built.ledger.pass();
      expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(0);
      ctx.advance(1);
    }

    const stillOpen = await ctx.faultCards("queue-growing");
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0]!.id).toBe(opened[0]!.id);
    expect(stillOpen[0]!.status).toBe("open");
    expect((await ctx.faultWakes()).filter((w) => w.agentId === ctx.infra.id)).toHaveLength(1);
    const openCtx = stillOpen[0]!.context as { ladder?: { planBy?: string }; items?: Array<{ question: string }> };
    expect(openCtx.ladder?.planBy).toBe(planBy.toISOString());
    expect(openCtx.items?.some((i) => i.question.includes("Draining overdue check backlog"))).toBe(true);

    // Once the overdue check starts running, the remaining young checks (<= 60 min) allow the fault to close cleanly.
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, oldestJob.id));
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(1);
    expect((await ctx.faultCards("queue-growing")).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("BOS-3992: while an update hold stops new checks, no card opens (not the update-wait key early); after it lifts, held time is not counted", async () => {
    // The queue grows the same way, but the hold is on, so no queue-growing card (and no update-wait card from it) is opened.
    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    await run([1, 0, 0, 1, 1, 1], 70);
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
    expect((await ctx.faultCards()).filter((c) => (c.context as { fault: { key: string } }).fault.key.startsWith("update-wait:"))).toHaveLength(0);
    // The hold lifts. The oldest check (queued ~76 minutes ago) is measured from the hold's end, so it is not over 60 minutes.
    ctx.advance(1);
    await ctx.db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    await ctx.built.ledger.pass();
    // The first pass after the hold records the floor; the next readings keep the length history, and the oldest stays within the limit.
    for (let i = 0; i < 6; i++) {
      ctx.advance(QUEUE_SAMPLE_MIN);
      await ctx.built.ledger.pass();
    }
    expect(await ctx.faultCards("queue-growing")).toHaveLength(0);
  });
});

// BOS-3677 (review round 1): these close only on something after the fixer's part (30 quiet minutes, a merge, a queue that drains),
// so the end of the fixer's run says nothing about them. Each stays with the fixer until its act-by time.
describe("a fault that settles later stays with the fixer after their run ends (BOS-3677)", () => {
  const failAgain = () => record(ctx.db, { companyId: ctx.companyId, kind: CHECK_FAILURE_KIND, summary: "failed", detail: { key: "check-step:typecheck:enospc", source: "gate_check", files: [] }, at: clock });
  /** What still stands for each kind, so neither the closer nor the sweep ends the card before its act-by time. */
  const raise = {
    "shared-check-failure": async () => {
      await failAgain();
      return ctx.built.ledger.found("shared-check-failure", { companyId: ctx.companyId, subject: "check-step:typecheck:enospc", ref: { key: "check-step:typecheck:enospc", words: "The same check failure is on 2 tickets." } });
    },
    "main-red": async () => {
      await ctx.db.update(projects).set({ mainState: "red", mainStateCommit: "d".repeat(40), mainStateSince: clock }).where(eq(projects.id, ctx.projectId));
      return ctx.built.ledger.found("main-red", { companyId: ctx.companyId, subject: ctx.projectId, ref: { words: "Main failed its own check." } });
    },
    "restart-cap-held": async () => {
      const t = await ctx.ticket("Held merge");
      return ctx.built.ledger.found("restart-cap-held", { companyId: ctx.companyId, subject: t.id, ref: { words: "\"Held merge\" waited 60 minutes." } });
    },
    "quick-check-overdue": async () => {
      const t = await ctx.ticket("Old quick change");
      await ctx.job(t.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 95 * MIN) });
      return ctx.built.ledger.found("quick-check-overdue", { companyId: ctx.companyId, subject: ctx.companyId, ref: { words: "A quick check has waited 95 minutes." } });
    },
    "queue-growing": async () => {
      await ctx.job((await ctx.ticket("Old merge")).id, { queuedAt: new Date(clock.getTime() - 95 * MIN) });
      return ctx.built.ledger.found("queue-growing", { companyId: ctx.companyId, subject: ctx.companyId, ref: { words: "The check queue keeps growing." } });
    },
  } as const;

  it.each(Object.keys(raise) as Array<keyof typeof raise>)("%s: the run ends, the card stays with the fixer, and it climbs at its act-by time", async (kind) => {
    const card = await raise[kind]();
    expect(await ctx.ladderOf(card!.id)).toMatchObject({ rung: "fixer", minutes: EXPECT_RULES[kind].actByMin });
    const raisedAt = clock.getTime();
    const [wake] = await ctx.faultWakes();
    expect(wake!.agentId).toBe(ctx.infra.id);
    ctx.advance(1);
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.infra.id, ticketId: wake!.ticketId, startedAt: clock }).returning();
    await ctx.db.update(wakes).set({ status: "launched", runId: run!.id }).where(eq(wakes.id, wake!.id));
    ctx.advance(5);
    await ctx.db.update(runs).set({ endedAt: clock, outcome: "end_turn" }).where(eq(runs.id, run!.id));

    // Right after the run, and again a minute before the act-by time: still the fixer's, still open, and the CEO was not woken.
    for (const minute of [7, EXPECT_RULES[kind].actByMin - 1]) {
      clock = new Date(raisedAt + minute * MIN);
      // The failure came back, so the 30 quiet minutes have not passed and only the act-by time can move the card.
      if (kind === "shared-check-failure") await failAgain();
      await ctx.built.ledger.pass();
      await ctx.built.alerts.sweep();
      expect((await ctx.ladderOf(card!.id)).rung).toBe("fixer");
      expect((await ctx.faultCards(kind)).map((c) => c.status)).toEqual(["open"]);
      expect((await ctx.faultWakes()).filter((w) => w.agentId === ctx.ceo.id && w.note?.includes(card!.id))).toEqual([]);
    }
    clock = new Date(raisedAt + EXPECT_RULES[kind].actByMin * MIN);
    await ctx.built.alerts.sweep();
    expect((await ctx.ladderOf(card!.id)).rung).toBe("ceo");
  });
});

describe("quick-check-overdue: a quick check waits past the line's promised ceiling (BOS-3743, BOS-4085)", () => {
  it("stays open with its plan while a draining backlog still has overdue quick checks, and closes once none wait past 90", async () => {
    const old = await ctx.ticket("Old quick change");
    const j1 = await ctx.job(old.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 95 * MIN) });
    const j2 = await ctx.job((await ctx.ticket("Second quick change")).id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 91 * MIN) });
    await ctx.job((await ctx.ticket("Fresh quick change")).id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 30 * MIN) });
    await ctx.job((await ctx.ticket("Old merge")).id, { queuedAt: new Date(clock.getTime() - 120 * MIN) });

    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("quick-check-overdue");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ forAgentId: ctx.infra.id, status: "open" });
    expect(cards[0]!.question).toContain(`"Old quick change" has waited 95 minutes, past the 90 minutes the check line promises; 1 more waits past it`);

    // Record a fault plan on the open card: starting the first overdue job must not close the card or discard the plan.
    const planBy = new Date(clock.getTime() + 60 * MIN);
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, decisionId: cards[0]!.id, agentId: ctx.infra.id, plan: "Draining single-slot backlog", by: planBy, now: clock })).toBeNull();

    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, j1.id));
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(0);

    // Next pass sees j2 still overdue, keeps the single open card and its recorded plan without re-raising.
    ctx.advance(1);
    await ctx.built.ledger.pass();
    const stillOpen = await ctx.faultCards("quick-check-overdue");
    expect(stillOpen).toHaveLength(1);
    expect(stillOpen[0]!.id).toBe(cards[0]!.id);
    expect(stillOpen[0]!.status).toBe("open");
    const openCtx = stillOpen[0]!.context as { ladder?: { planBy?: string }; items?: Array<{ question: string }> };
    expect(openCtx.ladder?.planBy).toBe(planBy.toISOString());
    expect(openCtx.items?.some((i) => i.question.includes("Draining single-slot backlog"))).toBe(true);

    // Once the last overdue quick check starts, the fresh quick check (31m) and old merge check (121m) do not hold the card open.
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, j2.id));
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(1);
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("clears when an update hold is active or the update-hold floor is within 90 minutes", async () => {
    const t = await ctx.ticket("Held-floor quick change");
    await ctx.job(t.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 120 * MIN) });
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(1);

    // Stored update-hold floor ended 30 minutes ago -> effective wait is 30m <= 90m, so the condition clears.
    await ctx.db.insert(settings).values({ key: UPDATE_HOLD_FLOOR_KEY("quick-check-runner"), value: { held: false, at: new Date(clock.getTime() - 30 * MIN).toISOString() } });
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(1);
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(0);

    // Clear the floor, raise again, then put a server update hold in place -> clears while quick checks are held.
    await ctx.db.delete(settings).where(eq(settings.key, UPDATE_HOLD_FLOOR_KEY("quick-check-runner")));
    await ctx.built.ledger.pass();
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(1);

    await ctx.db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: { phase: "waiting", approvedAt: clock.toISOString() } });
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(1);
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(0);
  });

  it("not for a quick check that has waited 80 minutes, nor for a merge check past 90", async () => {
    await ctx.job((await ctx.ticket("Young quick change")).id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 80 * MIN) });
    await ctx.job((await ctx.ticket("Old merge")).id, { queuedAt: new Date(clock.getTime() - 120 * MIN) });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);
  });

  // BOS-4463: a tier-2 background-lane quick check intentionally yields to ordinary checks for background_lane_age_minutes
  // (default 120), so its ceiling starts when that deferral window ends, not at its raw queue time.
  it("does not fire on a background-lane quick check inside its 120-minute lane-age deferral, and fires once deferral plus 90 minutes has passed", async () => {
    const bg = (await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Bg Dev", title: "Background Developer", role: "worker", agentKind: "claude" }).returning())[0]!;
    const t = await ctx.ticket("Background quick change", { assigneeAgentId: bg.id });
    const ordinary = await ctx.ticket("Newer ordinary quick change");
    await ctx.job(t.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 150 * MIN), priority: 2 });
    const ordJob = await ctx.job(ordinary.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 20 * MIN) });

    // 150 minutes raw is past 90, but 120 minutes of it is lane-age deferral: 30 minutes of non-yielding wait. The newer
    // ordinary check (20m) is the work it intentionally yields behind.
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("quick-check-overdue")).toHaveLength(0);

    // 61 more minutes with the ordinary check gone: 211 raw - 120 deferral = 91 past the deferral, past the 90-minute ceiling.
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, ordJob.id));
    ctx.advance(61);
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("quick-check-overdue");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain(`"Background quick change" has waited 91 minutes since its background-lane deferral ended, past the 90 minutes`);
    expect((cards[0]!.context as { fault: { key: string } }).fault.key).toBe(`quick-check-overdue:${ctx.companyId}`);
  });

  it("respects a custom background lane age and does not hold a card open for a background-lane check still inside its deferral", async () => {
    const bg = (await ctx.db.insert(agents).values({ companyId: ctx.companyId, name: "Bg Dev", title: "Background Developer", role: "worker", agentKind: "claude" }).returning())[0]!;
    const bgTicket = await ctx.ticket("Background quick change", { assigneeAgentId: bg.id });
    const ordinary = await ctx.ticket("Ordinary quick change");
    await ctx.job(bgTicket.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 150 * MIN), priority: 2 });
    const ordJob = await ctx.job(ordinary.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 95 * MIN) });

    // The ordinary check is overdue (95m); the 150m background check is not (150 - 120 = 30m).
    await ctx.built.ledger.pass();
    const cards = await ctx.faultCards("quick-check-overdue");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain('"Ordinary quick change" has waited 95 minutes');

    // Once the ordinary check starts, the background check still inside its deferral does not hold the card open.
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, ordJob.id));
    expect(await alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock }).check()).toBe(1);
    expect((await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open")).toHaveLength(0);

    // With a shorter lane age (30m), the 150m background check has 120m past its deferral and is overdue.
    await ctx.db.delete(checkJobs);
    await ctx.db.insert(settings).values({ key: BACKGROUND_LANE_AGE_KEY, value: 30 }).onConflictDoUpdate({ target: settings.key, set: { value: 30 } });
    await ctx.job(bgTicket.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 150 * MIN), priority: 2 });
    await ctx.built.ledger.pass();
    const again = (await ctx.faultCards("quick-check-overdue")).filter((c) => c.status === "open");
    expect(again).toHaveLength(1);
    expect(again[0]!.question).toContain(`"Background quick change" has waited 120 minutes since its background-lane deferral ended`);
  });
});

describe("the ledger stays quiet when the line is healthy", () => {
  it("a day of normal landings, short checks and a queue that grows then drains raises no fault card and wakes nobody", async () => {
    const t = await ctx.ticket("Ticket");
    // Both builders have a ticket of their own in progress all day: this test is about the merge and check line, and a builder with
    // nothing to start while Ready is empty is a different kind's gap (ready-supply-low, BOS-3430), which has its own tests.
    await ctx.ticket("Developer's work", { systemState: "in_progress", assigneeAgentId: ctx.dev.id });
    await ctx.ticket("Infra's work", { systemState: "in_progress", assigneeAgentId: ctx.infra.id });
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
    // BOS-3990: this is a deterministic 24-hour simulation (144 ledger passes) whose wall-clock cost follows the machine, not the
    // data: it takes ~8 s here and 39 s on the squeeze harness's slowed CPU. Give it room so a busy runner fails it on its result,
    // not on the default 30 s timeout.
  }, 120_000);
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

  it("with a red main, the ticket marked as fixing the merge check is the one merge job still served (the deadlock guard)", async () => {
    await ctx.db.update(projects).set({ mainState: "red", mainStateCommit: "e".repeat(40) }).where(eq(projects.id, ctx.projectId));
    const fix = await ctx.ticket("Fix the merge check", { fixesMergeCheck: true });
    const other = await ctx.ticket("Other change");
    const q = checkQueue(ctx.db);
    const base = { companyId: ctx.companyId, projectId: ctx.projectId, kind: "merge" as const, scope: "full" as const, commit: "a".repeat(40), tree: "b".repeat(40) };
    await q.enqueue({ ...base, ticketId: other.id, fixesMain: false });
    await q.enqueue({ ...base, ticketId: fix.id, commit: "c".repeat(40), fixesMain: true });
    const status = await q.status(ctx.companyId);
    expect(status.queued.map((j) => j.ticketId)).toEqual([fix.id]);
    expect(status.held.map((j) => j.ticketId)).toEqual([other.id]);
  });
});

describe("the Merges are stuck banner reads the open fault (criterion 5)", () => {
  const lineOf = async () => ((await ctx.req("GET", `/api/companies/${ctx.companyId}/merge-queue`)).json() as { line: Record<string, unknown> }).line;

  it("names the fault's own words, its holder, and whether they have started a run; a run since the card shows it", async () => {
    const a = await ctx.ticket("Seated change");
    const withSeat = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => [{ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: a.id }], now: () => clock });
    await withSeat.pass();
    ctx.advance(3);
    await withSeat.pass();
    const line = await lineOf();
    expect(line).toMatchObject({ state: "stuck", cause: "fault", others: 0 });
    expect(String(line.title)).toContain('"Seated change" has held a merge slot since 14:00 UTC');
    expect(line.reason).toBe("");
    // The fixer rung: the infra engineer has it and has not started a run on it yet.
    expect(line.fix).toBe("Infra has it and has not started a run on it yet.");
    await ctx.db.insert((await import("../src/db/schema.js")).runs).values({ companyId: ctx.companyId, agentId: ctx.infra.id, ticketId: a.id, startedAt: new Date(clock.getTime() + 60_000) });
    expect((await lineOf()).fix).toBe("Infra has it and started a run on it at 14:04 UTC.");
  });

  it("says nobody has picked it up yet when the card names no agent to read", async () => {
    expect(faultFixText({ holder: null })).toBe("Nobody has picked it up yet.");
  });

  // BOS-3447 (BOS-3436 case 6): a banner named whoever held the card earlier. Before: the fixer rung's name stayed after the card
  // climbed (and the owner's step said "nobody has picked it up"); a plan the fixer made also outlived the climb in server_status.
  it("case 6: the banner and server_status follow the card from the fixer to the CEO to the owner, and the fixer's plan does not outlive the climb", async () => {
    const a = await ctx.ticket("Seated change");
    const withSeat = stuckLedger(ctx.db, { alerts: ctx.built.alerts, homeCompany: async () => ctx.companyId, trainSeats: async () => [{ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: a.id }], now: () => clock });
    await withSeat.pass();
    ctx.advance(3);
    await withSeat.pass();
    const card = (await ctx.faultCards("seat-no-check"))[0]!;
    expect((await lineOf()).fix).toBe("Infra has it and has not started a run on it yet.");
    // The fixer says it plans to act in an hour: the plan stands on the fixer's step.
    expect(await recordFaultPlan(ctx.db, { companyId: ctx.companyId, agentId: ctx.infra.id, decisionId: card.id, plan: "Looking at the seat after lunch", by: new Date(clock.getTime() + 60 * MIN), now: clock })).toBeNull();
    const standing = (await ledgerStatus(ctx.db, ctx.companyId, clock)).open[0]!;
    expect(standing).toMatchObject({ actsNext: "Infra", planBy: new Date(clock.getTime() + 60 * MIN).toISOString() });
    // The card climbs to the CEO before the plan time: the banner and the status name the CEO, and no plan stands.
    expect(await ctx.built.alerts.climbNow(card.id, "not delivered to the agent named to fix it: test")).toBe("ceo");
    expect((await lineOf()).fix).toBe("The CEO has it and has not started a run on it yet.");
    expect((await ledgerStatus(ctx.db, ctx.companyId, clock)).open[0]).toMatchObject({ actsNext: "the CEO", planBy: null });
    // The owner's step (as the ladder writes it): the banner says the owner has it, not "nobody has picked it up".
    await ctx.db.update(decisions).set({ tier: "owner", forAgentId: null, context: mergeContext({ ladder: { ...(await ctx.ladderOf(card.id)), rung: "owner" } }) }).where(eq(decisions.id, card.id));
    expect((await lineOf()).fix).toBe("The owner has it.");
    expect((await ledgerStatus(ctx.db, ctx.companyId, clock)).open[0]).toMatchObject({ actsNext: "the owner", planBy: null });
  });

  it("drops a folded '(found N times)' suffix from the banner's fault words", async () => {
    const a = await ctx.ticket("Waiting change");
    await ctx.job(a.id);
    await ctx.built.ledger.pass();
    ctx.advance(46);
    await ctx.built.ledger.pass();
    const card = (await ctx.faultCards("no-landing"))[0]!;
    await ctx.db.update(decisions).set({ question: `${card.question} (found 2 times)` }).where(eq(decisions.id, card.id));
    const open = await openLineFaults(ctx.db, ctx.companyId, clock);
    expect(open).toHaveLength(1);
    expect(open[0]!.words).not.toContain("(found 2 times)");
    expect(open[0]!.words).toContain("1 merge check is waiting or running in its queue");
  });

  it("the fault comes ahead of the older causes", async () => {
    const a = await ctx.ticket("Waiting change");
    await ctx.job(a.id);
    await ctx.built.ledger.pass();
    ctx.advance(46);
    await ctx.built.ledger.pass();
    const first = await lineOf();
    expect(first).toMatchObject({ state: "stuck", cause: "fault" });
    expect(first.ownerLevel).toBe(false);
    // BOS-4118: the banner headline is the fault's first sentence, the body is the rest (never the head repeated word for word).
    expect(String(first.title)).toBe('Nothing has merged in "Site" since 14:00 UTC while 1 merge check is waiting or running in its queue (45 minutes).');
    expect(String(first.reason)).toBe("Look at the merge queue before anything is moved.");
    expect(String(first.title)).not.toContain("server_status");
    expect(String(first.title)).not.toContain("merge line");
    expect(String(first.title)).not.toContain("(found");
    expect(String(first.reason)).not.toContain("(found");
  });

  it("the jam alert pages the owner for a stuck line a fault explains only when that fault may reach them; older causes alert as before", async () => {
    const sent: Array<{ level: string; title: string }> = [];
    const jam = (line: Record<string, unknown>) =>
      mergeJamService(ctx.db, { view: async () => ({ line }) as never, notify: async (i) => (sent.push({ level: i.level, title: i.title }), { id: `n${sent.length}`, level: i.level }), now: () => clock });
    const stuck = { state: "stuck", title: "Nothing has merged", reason: "Nothing has merged in Site", fix: "Infra has it.", others: 0 };
    // A fault the owner has no part in: the banner shows it, the owner is not flagged.
    await jam({ ...stuck, cause: "fault", ownerLevel: false }).run();
    expect(sent).toEqual([]);
    // A fault that may reach them (signed-off work held over 2 hours): flagged once.
    await jam({ ...stuck, cause: "fault", ownerLevel: true }).run();
    expect(sent.map((s) => s.level)).toEqual(["flag"]);
    // An older cause, with no fault open: the owner hears of it as before.
    await ctx.db.delete(settings).where(sql`${settings.key} like 'merge_jam:%'`);
    sent.length = 0;
    await jam({ ...stuck, cause: "no_landing" }).run();
    expect(sent.map((s) => s.level)).toEqual(["flag"]);
  });

  it("with no open fault, the older causes still read as before", async () => {
    expect((await lineOf()).state).toBe("healthy");
  });
});

describe("each fault of the line closes by itself when its cause is gone (the new closers)", () => {
  const closer = (over: Partial<Parameters<typeof alertClearing>[1]> = {}) => alertClearing(ctx.db, { isConnected: () => false, hasRoom: async () => true, now: () => clock, ...over });
  const open = async (kind: string) => (await ctx.faultCards(kind)).filter((c) => c.status === "open");

  it("shared-check-failure: closes after 30 minutes with no failure of its key; one in the window keeps it open", async () => {
    const t = await ctx.ticket("Failing change");
    const key = "check-step:typecheck:enospc";
    await record(ctx.db, { companyId: ctx.companyId, ticketId: t.id, kind: CHECK_FAILURE_KIND, summary: "x", detail: { key, source: "gate_check", files: [] }, at: clock });
    await ctx.built.ledger.found("shared-check-failure", { companyId: ctx.companyId, subject: key, ref: { key, words: "The same check failure is on 2 tickets." } });
    expect(await closer().check()).toBe(0);
    ctx.advance(29);
    expect(await closer().check()).toBe(0);
    ctx.advance(2);
    expect(await closer().check()).toBe(1);
    expect(await open("shared-check-failure")).toHaveLength(0);
  });

  it("shared-check-failure: stays open while a ticket is held on it, even with no new failure (held tickets run no checks); closes once none is held", async () => {
    // Infra review round 1: quiet alone closed the card while the machine fault was still there, every held ticket was retried
    // into the same failure, and a new card started a fresh ladder each cycle, so it never reached the CEO or owner.
    const t = await ctx.ticket("Held change");
    const key = "check-step:typecheck:enospc";
    await record(ctx.db, { companyId: ctx.companyId, ticketId: t.id, kind: CHECK_FAILURE_KIND, summary: "x", detail: { key, source: "gate_check", files: [] }, at: clock });
    await ctx.built.ledger.found("shared-check-failure", { companyId: ctx.companyId, subject: key, ref: { key, words: "The same check failure is on 2 tickets." } });
    const [card] = await ctx.faultCards("shared-check-failure");
    const [hold] = await ctx.db.insert(reviewHolds).values({ ticketId: t.id, reason: "held on the fault", status: "open" }).returning();
    await ctx.db.insert(reviewHoldWaits).values({ holdId: hold!.id, blockerDecisionId: card!.id });
    ctx.advance(31);
    expect(await closer().check()).toBe(0);
    ctx.advance(24 * 60);
    expect(await closer().check()).toBe(0);
    expect(await open("shared-check-failure")).toHaveLength(1);
    // The hold is released (the ticket merged or moved on): nothing is held on the card, so quiet closes it.
    await ctx.db.update(reviewHolds).set({ status: "released" }).where(eq(reviewHolds.id, hold!.id));
    expect(await closer().check()).toBe(1);
    expect(await open("shared-check-failure")).toHaveLength(0);
  });

  it("idle-check-slot: closes when the queued check is taken", async () => {
    const t = await ctx.ticket("Queued change", { systemState: "in_progress" });
    const j = await ctx.job(t.id, { kind: "pre_review", scope: "quick" });
    await ctx.built.ledger.found("idle-check-slot", { companyId: ctx.companyId, subject: j.id, ticketId: t.id, ref: { machine: "worker:w1", words: "Idle check capacity." } });
    expect(await closer().check()).toBe(0);
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, j.id));
    expect(await closer().check()).toBe(1);
  });

  it("merge-line-stalled: stays while the train still has the stall, closes when it is over, and stays when the server can't say", async () => {
    await ctx.built.ledger.found("merge-line-stalled", { companyId: ctx.companyId, subject: ctx.projectId, ref: { projectId: ctx.projectId, cause: "empty_seat", words: "Merge line stalled." } });
    expect(await closer().check()).toBe(0); // no train reader: stays
    expect(await closer({ mergeStallStanding: () => true }).check()).toBe(0);
    expect(await closer({ mergeStallStanding: () => false }).check()).toBe(1);
  });

  it("queue-growing: stays open while an overdue check waits, and closes when the oldest check no longer waits over 60 minutes (BOS-4122)", async () => {
    const t = await ctx.ticket("Waiting change", { systemState: "in_progress" });
    const j = await ctx.job(t.id, { kind: "pre_review", scope: "quick", queuedAt: new Date(clock.getTime() - 90 * MIN) });
    await ctx.built.ledger.found("queue-growing", { companyId: ctx.companyId, subject: ctx.companyId, ref: { words: "The check queue has grown." } });
    // Even with empty readings (not currently rising), the overdue check still waits > 60 min so the fault stays open.
    expect(await closer().check()).toBe(0);
    // Once the overdue check starts running, the servable queue empties and the fault closes.
    await ctx.db.update(checkJobs).set({ state: "running", startedAt: clock }).where(eq(checkJobs.id, j.id));
    expect(await closer().check()).toBe(1);
  });

  it("the new conditions read back from the card", () => {
    const c = [
      { kind: "checkFailureQuiet", companyId: "c", key: "k" },
      { kind: "mergeStallGone", projectId: "p", cause: "thrash" },
      { kind: "checkJobTaken", jobId: "j" },
      { kind: "mainGreen", projectId: "p" },
      { kind: "queueGrowthOver", companyId: "c" },
      { kind: "quickChecksWithinCeiling", companyId: "c" },
      { kind: "checkJobTaken" },
      { kind: "quickChecksWithinCeiling" },
    ];
    expect(clearWhenOf({ clearWhen: c })).toEqual(c.slice(0, 6));
  });
});

describe("the five folded alarms raise through the ledger, listed by raise site (criterion 3)", () => {
  const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const SITES: Array<{ kind: string; file: string; why: string }> = [
    { kind: "merge-failures", file: "services/merge-failures.ts", why: "merge_failures (BOS-1461)" },
    { kind: "merge-line-stalled", file: "app.ts", why: "the merge-line stall alarm (BOS-1515, 3192)" },
    { kind: "landing-turn-late", file: "app.ts", why: "landing_turn_late (BOS-2359)" },
    { kind: "idle-check-slot", file: "app.ts", why: "the idle check slot (BOS-1814)" },
    { kind: "line-holder-sent-back", file: "services/line-holder.ts", why: "a line holder sent back (BOS-1669)" },
  ];

  it("each is raised with its ledger kind, and has a rule with a fault key", () => {
    for (const s of SITES) {
      expect(read(s.file), `${s.why} should raise "${s.kind}" in ${s.file}`).toContain(`"${s.kind}"`);
      expect(Object.keys(EXPECT_RULES), s.why).toContain(s.kind);
    }
  });

  it("and none of them still wakes the CEO or raises its own card (the old raise sites are gone)", () => {
    expect(read("services/merge-failures.ts")).not.toContain('kind: "merge_failures"');
    expect(read("services/landing-turn-eta.ts")).not.toContain("landing_turn_late");
    expect(read("services/merge-stall.ts")).not.toContain("tellCeo");
    expect(read("services/check-idle.ts")).not.toContain("tellCeo");
    expect(read("services/line-holder.ts")).not.toContain('reason: "line holder sent back"');
  });
});

// BOS-4499: "nothing merged in 45 min" must not fire while merge slots hold checks that are still working within the
// recorded full-check time. A slot past the recorded time is its own one fault, naming the ticket and its phase.
describe("no-landing: only when the merge queue is really stuck (BOS-4499)", () => {
  /** Fault cards of the line kinds only, so an unrelated fault kind (ready supply low, or a new one) never breaks these tests. */
  const lineFaultCards = async () => {
    const kinds = new Set<string>(LINE_KINDS);
    return (await ctx.faultCards()).filter((c) => !isGroupedWakeAlert(c) && kinds.has(((c.context as { fault?: { kind?: string } }).fault?.kind ?? "")));
  };
  /** Keep both builders busy so the unrelated ready-supply-low fault does not appear in these line-only tests. */
  const keepBuildersBusy = async () => {
    await ctx.ticket("Developer's work", { systemState: "in_progress", assigneeAgentId: ctx.dev.id });
    await ctx.ticket("Infra's work", { systemState: "in_progress", assigneeAgentId: ctx.infra.id });
  };
  /**
   * Seed passed merge checks of `minutes` each, so expectedMergeCheckMs gives that as the expected check time. Only passed
   * jobs with ranFull true count; `ranFull` defaults to true for "full" scope so a quick-only pass stored as "full" can be seeded.
   */
  const seedUsual = async (minutes: number, scope: "quick" | "full" = "full", count = 3, ranFull = scope === "full") => {
    for (let i = 0; i < count; i++) {
      const t = await ctx.ticket(`Past ${scope} check ${minutes}-${i}`);
      await ctx.job(t.id, {
        scope,
        state: "passed",
        ranFull,
        queuedAt: new Date(clock.getTime() - (minutes + 30) * MIN),
        startedAt: new Date(clock.getTime() - (minutes + 20 + i) * MIN),
        endedAt: new Date(clock.getTime() - (20 + i) * MIN),
      });
    }
  };

  it("3 tickets in merge slots with checks working under the full-check time, last landing 50 min ago: no fault", async () => {
    await keepBuildersBusy();
    await seedUsual(50);
    const last = await ctx.ticket("Already landed");
    await lineEvent(ctx.db, { id: last.id, companyId: ctx.companyId }, { event: "merged", commit: "c".repeat(40) }, new Date(clock.getTime() - 50 * MIN));
    for (let i = 0; i < 3; i++) {
      const t = await ctx.ticket(`Merging change ${i}`);
      await ctx.job(t.id, {
        state: "running",
        queuedAt: new Date(clock.getTime() - 25 * MIN),
        startedAt: new Date(clock.getTime() - 20 * MIN),
        lastOutputAt: new Date(clock.getTime() - (2 + i) * MIN),
      });
    }
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(0);
    // And it stays quiet a few minutes later while the slots are still moving.
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(0);
  });

  it("a ticket in a merge slot running past the allowed full-check time: one fault naming that ticket and its phase", async () => {
    await keepBuildersBusy();
    await seedUsual(50);
    const t = await ctx.ticket("Stuck merge check");
    const j = await ctx.job(t.id, {
      state: "running",
      queuedAt: new Date(clock.getTime() - 90 * MIN),
      startedAt: new Date(clock.getTime() - 80 * MIN),
      lastOutputAt: new Date(clock.getTime() - 1 * MIN),
    });
    // Keep output fresh and run the queue's own sweep first: a silent job would be marked stuck after 20 minutes, so this
    // is the state a long-running merge check that is still printing really is (80 minutes, past 1.5 x 50 = 75 allowed).
    await ctx.built.checks.sweep(clock);
    expect((await ctx.db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.id, j.id)))[0]!.state).toBe("running");
    await ctx.built.ledger.pass();
    const cards = await lineFaultCards();
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { fault: { kind: string; key: string } }).fault).toMatchObject({ kind: "merge-slot-stalled", key: `merge-slot-stalled:${t.id}` });
    expect(cards[0]!.question).toContain('"Stuck merge check"');
    expect(cards[0]!.question).toContain('phase "merge check"');
    expect(cards[0]!.question).toContain("usually takes about 50 minutes");
    // One card, not one per pass.
    ctx.advance(10);
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(1);
  });

  it("one fault per cause: an open empty-seat stall keeps the 45-minute no-landing fault from raising a second card", async () => {
    await keepBuildersBusy();
    const t = await ctx.ticket("Queued behind empty seat");
    await ctx.job(t.id);
    await ctx.built.ledger.found("merge-line-stalled", { companyId: ctx.companyId, subject: ctx.projectId, ticketId: t.id, ref: { projectId: ctx.projectId, cause: "empty_seat", words: "Merge line stalled." }, once: true });
    await ctx.built.ledger.pass();
    ctx.advance(46);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    expect(await ctx.faultCards("merge-line-stalled")).toHaveLength(1);
  });

  it("the expected time comes from recorded full-check durations: a slow worker's 50-minute check is not flagged at 45", async () => {
    await keepBuildersBusy();
    await seedUsual(50, "full");
    // Many short quick-only merge jobs are stored with scope "full" too (ranFull false): they must not drag the full-check time down.
    await seedUsual(2, "full", 15, false);
    const t = await ctx.ticket("Slow worker change");
    const j = await ctx.job(t.id, {
      state: "running",
      queuedAt: new Date(clock.getTime() - 85 * MIN),
      startedAt: new Date(clock.getTime() - 70 * MIN),
      lastOutputAt: new Date(clock.getTime() - 1 * MIN),
    });
    await ctx.built.checks.sweep(clock);
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(0);
    ctx.advance(6); // 76 minutes, past 1.5 x the recorded 50-minute full check
    await ctx.built.checks.sweep(clock);
    await ctx.built.ledger.pass();
    const cards = await lineFaultCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("usually takes about 50 minutes");
    expect((await ctx.db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.id, j.id)))[0]!.state).toBe("running");
  });

  // Rod's probe (BOS-4499 review): met returning for a running slot closed the no-landing row for good, so a queue left
  // with an empty slot after the check went away raised nothing at all.
  it("a running check requeued at the 45-minute mark and never dispatched still raises one no-landing fault", async () => {
    await keepBuildersBusy();
    const t = await ctx.ticket("Requeued merge check");
    const j = await ctx.job(t.id, {
      state: "running",
      queuedAt: new Date(clock.getTime() - 46 * MIN),
      startedAt: new Date(clock.getTime() - 46 * MIN),
      lastOutputAt: new Date(clock.getTime() - 20 * MIN),
    });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0); // a working check holds the slot
    // Runner or worker lost: requeued (queuedAt kept, startedAt cleared) and never dispatched.
    await ctx.db.update(checkJobs).set({ state: "queued", startedAt: null, runnerId: null, workerId: null, reason: "runner went away" }).where(eq(checkJobs.id, j.id));
    ctx.advance(180);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("a running check that fails at the 45-minute mark while an older check stays queued raises one no-landing fault after the slot has stood empty", async () => {
    await keepBuildersBusy();
    const older = await ctx.ticket("Older queued check");
    await ctx.job(older.id, { state: "queued", queuedAt: new Date(clock.getTime() - 50 * MIN) });
    const newer = await ctx.ticket("Newer running check");
    const j = await ctx.job(newer.id, {
      state: "running",
      queuedAt: new Date(clock.getTime() - 40 * MIN),
      startedAt: new Date(clock.getTime() - 40 * MIN),
      lastOutputAt: new Date(clock.getTime() - 10 * MIN),
    });
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0); // the newer check holds a slot
    // It fails after the 45-minute mark; the older one stays queued.
    await ctx.db.update(checkJobs).set({ state: "failed", endedAt: clock }).where(eq(checkJobs.id, j.id));
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0); // the slot has only just emptied
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(0);
    ctx.advance(6); // over 10 minutes with the slot empty and a ticket waiting
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
  });

  it("an empty merge slot with tickets waiting for over 10 minutes raises one fault, timed from when the check ended", async () => {
    await keepBuildersBusy();
    const ended = await ctx.ticket("Check that just ended");
    await ctx.job(ended.id, {
      scope: "full",
      state: "passed",
      queuedAt: new Date(clock.getTime() - 60 * MIN),
      startedAt: new Date(clock.getTime() - 50 * MIN),
      endedAt: new Date(clock.getTime() - 1 * MIN),
    });
    const waiting = await ctx.ticket("Waiting ticket");
    await ctx.job(waiting.id, { state: "queued", queuedAt: new Date(clock.getTime() - 55 * MIN) });
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(0); // the slot emptied a minute ago
    ctx.advance(5);
    await ctx.built.ledger.pass();
    expect(await lineFaultCards()).toHaveLength(0);
    ctx.advance(6); // 12 minutes after the check ended
    await ctx.built.ledger.pass();
    expect(await ctx.faultCards("no-landing")).toHaveLength(1);
    expect(await lineFaultCards()).toHaveLength(1); // one fault, as today
  });

  // BOS-3955 (restart rule): the no-landing row, the held slot and the slot's last check end are stored, so a takeover
  // while the slot is held or partway through the 10-minute empty-slot wait keeps the clock and raises one card, not two.
  for (const running of [1, 3, 5]) {
    it(`a restart while the slot is held and again while it stands empty still raises one no-landing fault after 10 minutes (${running} running check${running === 1 ? "" : "s"})`, async () => {
      await keepBuildersBusy();
      await seedUsual(50);
      const waiting = await ctx.ticket("Waiting ticket");
      await ctx.job(waiting.id, { state: "queued", queuedAt: new Date(clock.getTime() - 20 * MIN) });
      const slots: string[] = [];
      for (let i = 0; i < running; i++) {
        const t = await ctx.ticket(`Running merge check ${i}`);
        const j = await ctx.job(t.id, {
          state: "running",
          queuedAt: new Date(clock.getTime() - 20 * MIN),
          startedAt: new Date(clock.getTime() - 20 * MIN),
          lastOutputAt: clock,
        });
        slots.push(j.id);
      }
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      ctx.advance(46); // past the 45-minute deadline while every slot is still running
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(0); // a running slot holds it
      await ctx.restart(); // takeover while the slot is held
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      ctx.advance(1);
      for (const id of slots) await ctx.db.update(checkJobs).set({ state: "failed", endedAt: clock }).where(eq(checkJobs.id, id));
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(0); // the slot has only just emptied
      ctx.advance(5);
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(0);
      await ctx.restart(); // takeover partway through the 10-minute empty-slot wait
      ctx.advance(6); // 11 minutes after the checks ended
      await ctx.built.ledger.pass();
      const cards = await ctx.faultCards("no-landing");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.question).toContain("Nothing has merged in \"Site\"");
      await ctx.restart(); // the open card is stored: another takeover raises no second card
      ctx.advance(5);
      await ctx.built.ledger.pass();
      expect(await ctx.faultCards("no-landing")).toHaveLength(1);
    });
  }
});

// BOS-4020 (BOS-3955 replay rule): 24 hours of live merge-line rows (7-8 Dec, anonymised, test/fixtures/merge-line-8-dec.ts: 69
// landings, 16 spells of 30 minutes or more with no landing, 108 GitHub CI waits that ran 12 to 79 minutes) are written into a
// real database at their recorded times, and the real ledger judges the line every 5 minutes. Every plain alert is answered "Not a
// fault", as the CEO did on the day. The incident hour itself (8 Dec 19:49-20:44) is after this export; the 8 Dec CI-wait shape is
// covered by its own cases above.
describe("replay: 24 hours of live merge-line rows through the ledger (BOS-4020)", () => {
  it("raises a plain 'nothing merged' alert only with no seat on GitHub CI, a CI alert only for a wait past its limit, and none twice for one cause", async () => {
    const rows = [...DEC8_MERGE_LINE_ROWS].sort((a, b) => a.at.localeCompare(b.at));
    const tix = new Map<string, typeof tickets.$inferSelect>();
    const jobOf = new Map<string, string>();
    const waits = new Map<string, number>(); // what the recorded rows say is waiting on GitHub CI now: who -> start (ms)
    const ticketOf = async (who: string) => {
      let t = tix.get(who);
      if (!t) tix.set(who, (t = await ctx.ticket(`Replay ${who}`)));
      return t;
    };
    const apply = async (row: (typeof rows)[number]) => {
      const when = new Date(row.at);
      const t = await ticketOf(row.who);
      const line = (e: Parameters<typeof lineEvent>[2]) => lineEvent(ctx.db, { id: t.id, companyId: ctx.companyId }, e, when);
      switch (row.event) {
        case "check_queued":
          jobOf.set(row.who, (await ctx.job(t.id, { queuedAt: when })).id);
          break;
        case "check_started": {
          const id = jobOf.get(row.who);
          if (id) await ctx.db.update(checkJobs).set({ state: "running", startedAt: when }).where(eq(checkJobs.id, id));
          else jobOf.set(row.who, (await ctx.job(t.id, { state: "running", queuedAt: when, startedAt: when })).id);
          break;
        }
        case "check_ended": {
          const state = row.passed === true ? "passed" : row.passed === false ? "failed" : "cancelled";
          const id = jobOf.get(row.who);
          if (id) await ctx.db.update(checkJobs).set({ state, endedAt: when, ...(state === "cancelled" ? { reason: "stopped" } : {}) }).where(eq(checkJobs.id, id));
          else await ctx.job(t.id, { state, queuedAt: new Date(when.getTime() - 20 * MIN), startedAt: new Date(when.getTime() - 20 * MIN), endedAt: when });
          jobOf.delete(row.who);
          break;
        }
        case "ci_wait_started":
          waits.set(row.who, when.getTime());
          await line({ event: "ci_wait_started", commit: "e".repeat(40) });
          break;
        case "ci_wait_ended":
          waits.delete(row.who);
          await line({ event: "ci_wait_ended", commit: "e".repeat(40), outcome: row.reason ?? "passed", waitedMs: 30 * MIN });
          break;
        case "merged":
          waits.delete(row.who);
          await ctx.db.update(tickets).set({ systemState: "done", mergedAt: when }).where(eq(tickets.id, t.id));
          await line({ event: "merged", commit: null });
          break;
      }
    };
    const answerNotAFault = (id: string) => ctx.db.update(decisions).set({ status: "answered", answer: "Not a fault", answeredAt: clock }).where(eq(decisions.id, id));

    const start = Date.parse(rows[0]!.at);
    const end = Date.parse(rows[rows.length - 1]!.at);
    const fired: Array<{ kind: "plain" | "ci"; at: string; seatsOnCi: number; oldestWaitMin: number }> = [];
    const known = new Set<string>();
    let i = 0;
    for (let ms = start; ms <= end + 5 * MIN; ms += 5 * MIN) {
      clock = new Date(ms);
      for (; i < rows.length && Date.parse(rows[i]!.at) <= ms; i++) await apply(rows[i]!);
      await ctx.built.ledger.pass();
      for (const c of await ctx.faultCards("no-landing")) {
        if (known.has(c.id)) continue;
        known.add(c.id);
        const ci = (c.context as { fault: { key: string } }).fault.key.includes(":ci:");
        const oldest = waits.size ? Math.round((ms - Math.min(...waits.values())) / MIN) : 0;
        fired.push({ kind: ci ? "ci" : "plain", at: clock.toISOString().slice(5, 16), seatsOnCi: waits.size, oldestWaitMin: oldest });
        if (!ci) await answerNotAFault(c.id);
      }
    }
    // BOS-4499: the old plain alert fired here while running merge checks held the slots, so it now stands down. No wait
    // ran past its CI limit (the longest was 48 minutes after its check passed, under the 70 of CI_WAIT_OVER_MIN), so no
    // CI alert: both shapes are the cases above. This fixture predates ranFull, so the expected full-check time is the
    // 45-minute fallback (68 minutes allowed after the margin): any slot-stalled card it raises is for a check that ran
    // past that, and still uses that recorded source rather than a fixed number.
    expect(fired).toEqual([]);
    for (const c of await ctx.faultCards("merge-slot-stalled")) {
      const wake = (c.context as { undeliveredWakes?: { grouped?: boolean; members?: Array<{ kind?: string; question?: string }> } }).undeliveredWakes;
      if (wake?.grouped) {
        const members = (wake.members ?? []).filter((m) => m.kind === "merge-slot-stalled");
        expect(members.length).toBeGreaterThan(0);
        for (const m of members) expect(m.question).toContain("usually takes about 45 minutes");
      } else {
        expect(c.question).toContain("usually takes about 45 minutes");
      }
    }
  }, 600_000);
});

