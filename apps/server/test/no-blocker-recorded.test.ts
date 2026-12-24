// BOS-3568: a ticket held before review behind a blocker that merged once and was approved again (BOS-3467 behind BOS-3415,
// 4 Dec) sat under the Board's "no blocker recorded" warning for hours: the link was stored, but the Board and the
// "nothing holds it" sweep counted the blocker's old merge commit as its merge, while the release (BOS-3414) did not.
// And a ticket the release can't free is now the CEO's card, not a standing warning.
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blockGroupKey } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, ticketDependencies, tickets } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { alertNoBlocker, NO_BLOCKER_ALERT_MIN, noBlockerTickets } from "../src/services/no-blocker-alert.js";
import type { DetectedFault } from "../src/services/stuck-ledger-detectors.js";
import { addTicketDependency, ticketBlockerOpenSql } from "../src/services/ticket-links.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

type Card = { id: string; blockedBy: Array<{ ticketId: string | null; ticketNumber?: number | null; ticketState?: string | null; engagementId: string | null; decisionId: string | null }> };
let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const board = async () => ((await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Array<{ tickets: Card[] }> }).columns.flatMap((c) => c.tickets);
  // BOS-4470: only a real clash holds; here every shared file really clashes (the stand-in runner's trial merge).
  await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, req, companyId: co.company.id, project, board };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.companyId, projectId: ctx.project.id, title, systemState: "review", ...over }).returning())[0]!;
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const ago = (min: number) => new Date(Date.now() - min * 60_000);

/** BOS-3467's shape: B held (Blocked, link until merged) behind A, which merged an hour ago and was approved again now. */
async function heldBehindReopened() {
  const a = await mk("Cost-repair readout", { number: 3415 });
  const b = await mk("First project brief", { number: 3467, systemState: "blocked", stateChangedAt: ago(NO_BLOCKER_ALERT_MIN + 60) });
  await addTicketDependency(ctx.db, { companyId: ctx.companyId, blockedTicketId: b.id, blockerTicketId: a.id, until: "merged", actor: { type: "system" } });
  const mergedAt = ago(120);
  await ctx.db.update(tickets).set({ mergeCommit: "old1234", mergedAt }).where(eq(tickets.id, a.id));
  await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "merged", commit: "old1234" }, mergedAt);
  await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "approved", by: "Rex" }, ago(60));
  return { a, b };
}

const openSql = async (blocked: string) => {
  const rows = await ctx.db.execute(sql`select ${ticketBlockerOpenSql("d", "b")} as open from ticket_dependencies d join tickets b on b.id = d.blocker_ticket_id where d.blocked_ticket_id = ${blocked}`);
  return ((rows as unknown as { rows?: Array<{ open: boolean }> }).rows ?? (rows as unknown as Array<{ open: boolean }>))[0]?.open;
};

describe("the gate's same-files hold before review is a recorded blocker (BOS-3568)", () => {
  it("stores a waits-on link until merged; the Board names it and the no-blocker check skips it", async () => {
    const a = await mk("Cost-repair readout", { number: 3415, diffFiles: ["apps/server/src/services/sweeps.ts"] });
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "approved", by: "Rex" });
    const b = await mk("First project brief", { number: 3467, diffFiles: ["apps/server/src/services/sweeps.ts"] });

    await ctx.scheduler.onTicketReview(b.id, null);

    // BOS-3884: finished work held before review waits in Review, not Blocked; the link is kept and the Board names it.
    expect((await row(b.id)).systemState).toBe("review");
    const links = await ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, b.id));
    expect(links.map((d) => [d.blockerTicketId, d.until])).toEqual([[a.id, "merged"]]);
    const card = (await ctx.board()).find((c) => c.id === b.id)! as Card & { reviewStage?: string; heldBeforeReview?: string };
    expect(card).toMatchObject({ reviewStage: "held_before_review", heldBeforeReview: "clashes with APP-3415 in apps/server/src/services/sweeps.ts" });
    // BOS-3636: the label names the lane the blocker is shown in. Approved here but with no review on record, it is
    // "unreviewed", so the Board puts its card in "Your review" — the label says "waiting for you", not "in review".
    expect(blockGroupKey({ systemState: "blocked", blockedBy: card.blockedBy }, Date.now(), (n) => (n ? `BOS-${n}` : null))).toMatchObject({ kind: "ticket", what: "BOS-3415 (waiting for you)" });
    // Long past the promise, still not counted as "no blocker recorded".
    await ctx.db.update(tickets).set({ stateChangedAt: ago(NO_BLOCKER_ALERT_MIN + 60) }).where(eq(tickets.id, b.id));
    expect((await noBlockerTickets(ctx.db, new Date())).map((t) => t.id)).not.toContain(b.id);
  });
});

describe("a hold behind a re-approved blocker is a recorded blocker everywhere (BOS-3568)", () => {
  it("the Board names the blocker, the ticket page counts it open, the SQL twin agrees, and no card or release follows", async () => {
    const { a, b } = await heldBehindReopened();
    const card = (await ctx.board()).find((c) => c.id === b.id)!;
    expect(card.blockedBy.map((x) => x.ticketId)).toEqual([a.id]);
    // BOS-3636: no opinionated reviewer, so the blocker's own card is in "Your review" (waitingOnOwner); the label follows it.
    expect((card.blockedBy[0] as { ticketWaitingOnOwner?: boolean }).ticketWaitingOnOwner).toBe(true);
    // BOS-3636: the Board's group rule names the blocker's lane. Re-approved but with no review on record it sits in
    // "Your review", so this is "waits on BOS-3415 (waiting for you)", never "no blocker recorded".
    expect(blockGroupKey({ systemState: "blocked", blockedBy: card.blockedBy }, Date.now(), (n) => (n ? `BOS-${n}` : null))).toMatchObject({ kind: "ticket", what: "BOS-3415 (waiting for you)" });
    const links = await ctx.planning.ticketLinks(b.id);
    expect(links.waitsOn.map((w) => w.open)).toEqual([true]);
    expect(await openSql(b.id)).toBe(true);
    // The release sweep's SQL no longer sees it as free, and the no-blocker check finds nothing to report.
    expect((await noBlockerTickets(ctx.db, new Date())).map((t) => t.id)).not.toContain(b.id);
    await ctx.sweeps.run();
    expect((await row(b.id)).systemState).toBe("blocked");
    const cards = await ctx.db.select().from(decisions).where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-no-blocker'`);
    expect(cards).toEqual([]);
  });

  it("once the blocker leaves the line (merged again, or left), the old commit counts as merged as before", async () => {
    const { a, b } = await heldBehindReopened();
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "left", to: "in_progress" });
    expect(await openSql(b.id)).toBe(false);
    expect((await ctx.board()).find((c) => c.id === b.id)!.blockedBy).toEqual([]);
  });

  it("a blocker merged once and never re-approved is finished, as before", async () => {
    const a = await mk("Merged", { mergeCommit: "abc1234", mergedAt: ago(30) });
    const b = await mk("Waiting", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "approved", by: "Rex" }, ago(40));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.companyId }, { event: "merged", commit: "abc1234" }, ago(30));
    expect(await openSql(b.id)).toBe(false);
  });
});

describe("a ticket the release can't free raises one CEO card (BOS-3568)", () => {
  /** Blocked with no link at all, but an open card names it, so the release's rule (blockedHolds "card") keeps it. */
  async function stranded(minutes: number) {
    const t = await mk("Stranded", { number: 7, systemState: "blocked", stateChangedAt: ago(minutes) });
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question: "Q?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question", ticketId: t.id } });
    return t;
  }

  it("raises one card naming the ticket and why it can't be freed, through the ledger; a second pass adds none", async () => {
    const t = await stranded(NO_BLOCKER_ALERT_MIN + 5);
    const raised: DetectedFault[] = [];
    const fault = async (f: DetectedFault) => {
      raised.push(f);
      return ctx.ledger.raiseDetected(f);
    };
    expect(await alertNoBlocker(ctx.db, new Date(), fault)).toBe(1);
    expect(raised[0]).toMatchObject({ kind: "blocked-no-blocker", ticketId: t.id, clearWhen: { kind: "ticketLeft", ticketId: t.id, state: "blocked" } });
    expect(raised[0]!.evidence).toContain('APP-7 "Stranded" has been in Blocked for');
    expect(raised[0]!.evidence).toContain("an open card that names the ticket but isn't linked to it");
    const open = await ctx.db.select().from(decisions).where(and(eq(decisions.status, "open"), sql`${decisions.context}->'fault'->>'kind' = 'blocked-no-blocker'`));
    expect(open).toHaveLength(1);
    expect(await alertNoBlocker(ctx.db, new Date(), fault)).toBe(0);
    // Answered ("Got it") and still stranded: the same stretch is not raised again.
    await ctx.db.update(decisions).set({ status: "answered", answer: "Got it" }).where(eq(decisions.id, open[0]!.id));
    expect(await alertNoBlocker(ctx.db, new Date(), fault)).toBe(0);
  });

  it("raises nothing before the promise is up, for a ticket with a date ahead, an event, or a recorded blocker", async () => {
    const fault = async () => undefined;
    await stranded(NO_BLOCKER_ALERT_MIN - 5);
    await mk("Dated", { systemState: "blocked", stateChangedAt: ago(60), blockedUntil: new Date(Date.now() + 3_600_000) });
    await mk("Event", { systemState: "blocked", stateChangedAt: ago(60), watchTrigger: "server_update" });
    const open = await mk("Open blocker");
    const linked = await mk("Linked", { systemState: "blocked", stateChangedAt: ago(60) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: linked.id, blockerTicketId: open.id, until: "merged" });
    expect(await alertNoBlocker(ctx.db, new Date(), fault)).toBe(0);
  });

  it("the sweep frees a ticket nothing holds before any card is raised", async () => {
    const t = await mk("Nothing holds it", { systemState: "blocked", stateChangedAt: ago(NO_BLOCKER_ALERT_MIN + 5) });
    await ctx.sweeps.run();
    expect((await row(t.id)).systemState).toBe("ready");
    const cards = await ctx.db.select().from(decisions).where(sql`${decisions.context}->'fault'->>'kind' = 'blocked-no-blocker'`);
    expect(cards).toEqual([]);
  });
});

describe("the 15-minute wait counts from when the last blocker ended (BOS-3999)", () => {
  it("does not fire when a blocker just merged (mergeCommit with null mergedAt, or mergedAt < 15m) or blockedUntil just passed, until 15m after the hold ended", async () => {
    const now = new Date();
    const before = (min: number) => new Date(now.getTime() - min * 60_000);
    // Mid-merge window (merge-attempt.ts:516 writes mergeCommit before closeAfterMerge sets mergedAt).
    const midMergeBlocker = await mk("Mid-merge blocker", { mergeCommit: "95fa50ca", mergedAt: null, systemState: "review", stateChangedAt: before(120) });
    const midMergeDep = await mk("Mid-merge dependent", { number: 3923, systemState: "blocked", stateChangedAt: before(1676) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: midMergeDep.id, blockerTicketId: midMergeBlocker.id, until: "merged" });

    // Blocker merged < 15 min ago.
    const recentBlocker = await mk("Recent blocker", { mergeCommit: "95fa50ca", mergedAt: before(NO_BLOCKER_ALERT_MIN - 5), systemState: "done", stateChangedAt: before(NO_BLOCKER_ALERT_MIN - 5) });
    const recentDep = await mk("Recent dependent", { number: 3954, systemState: "blocked", stateChangedAt: before(851) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: recentDep.id, blockerTicketId: recentBlocker.id, until: "merged" });

    // blockedUntil passed < 15 min ago.
    const dated = await mk("Dated hold just passed", { number: 3534, systemState: "blocked", stateChangedAt: before(613), blockedUntil: before(NO_BLOCKER_ALERT_MIN - 5) });

    // Blocker until done finished < 15 min ago (even though it merged hours earlier).
    const doneBlocker = await mk("Done blocker", { mergeCommit: "abc1234", mergedAt: before(120), systemState: "done", stateChangedAt: before(NO_BLOCKER_ALERT_MIN - 5) });
    const doneDep = await mk("Done dependent", { number: 3990, systemState: "blocked", stateChangedAt: before(600) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: doneDep.id, blockerTicketId: doneBlocker.id, until: "done" });

    const raised: DetectedFault[] = [];
    const fault = async (f: DetectedFault) => {
      raised.push(f);
      return ctx.ledger.raiseDetected(f);
    };

    expect(await alertNoBlocker(ctx.db, now, fault)).toBe(0);
    expect(raised).toEqual([]);

    // 10 minutes later, the three holds that ended 10m ago are now past 15m; the mid-merge one still has mergedAt null.
    const later = new Date(now.getTime() + 10 * 60_000);
    expect(await alertNoBlocker(ctx.db, later, fault)).toBe(3);
    expect(raised.map((r) => r.ticketId).sort()).toEqual([recentDep.id, dated.id, doneDep.id].sort());
  });

  it("reports minutes without a blocker rather than the whole Blocked stretch", async () => {
    const now = new Date();
    const before = (min: number) => new Date(now.getTime() - min * 60_000);
    const mergedMin = NO_BLOCKER_ALERT_MIN + 7;
    const datedMin = NO_BLOCKER_ALERT_MIN + 4;

    const blocker = await mk("Finished blocker", { mergeCommit: "abc1234", mergedAt: before(mergedMin), systemState: "done", stateChangedAt: before(mergedMin) });
    const dep = await mk("Long-blocked dependent", { number: 4001, systemState: "blocked", stateChangedAt: before(1000) });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: dep.id, blockerTicketId: blocker.id, until: "merged" });

    const dated = await mk("Long-blocked dated", { number: 4002, systemState: "blocked", stateChangedAt: before(600), blockedUntil: before(datedMin) });

    const raised: DetectedFault[] = [];
    const fault = async (f: DetectedFault) => {
      raised.push(f);
      return ctx.ledger.raiseDetected(f);
    };

    expect(await alertNoBlocker(ctx.db, now, fault)).toBe(2);
    const depFault = raised.find((r) => r.ticketId === dep.id)!;
    const datedFault = raised.find((r) => r.ticketId === dated.id)!;
    expect(depFault.evidence).toContain(`APP-4001 "Long-blocked dependent" has been in Blocked for ${mergedMin} minutes with no blocker recorded`);
    expect(datedFault.evidence).toContain(`APP-4002 "Long-blocked dated" has been in Blocked for ${datedMin} minutes with no blocker recorded`);
  });
});
