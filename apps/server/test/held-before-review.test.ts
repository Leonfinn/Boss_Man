// BOS-3884: finished work held before review by a same-files hold (BOS-2968) stays in Review, marked "held before review",
// not in Blocked: the Board shows it as "Held · waits on APP-n (same files)", it is nobody's to act on, the Blocked column
// and the brief's blocked count leave it out, and its reviews open only when the hold lifts. Tickets an older server held
// in Blocked move to Review with their hold kept (sweep step settleHeldBeforeReview). Runs the real app's scheduler.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, ticketDependencies, ticketMessages, tickets, wakes, reviewRequests } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { blockedSplit } from "../src/services/go-live-note.js";
import { attributeLegacyHoldLinks, OVERLAP_HOLD_KIND, releaseLeftOverlapHolds, settleHeldBeforeReview } from "../src/services/overlap-hold.js";
import { returnHeldToReview } from "../src/services/overlap-return.js";
import { restoreNoReviewerCard } from "../src/services/signoff.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "GET", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  type Card = { id: string; systemState: string; reviewStage?: string | null; heldBeforeReview?: string | null; waitingOnOwner?: boolean; noReviewer?: boolean };
  const board = async () => {
    const b = (await req("GET", `/api/projects/${project.id}/board`)).json() as { columns: Array<{ systemState: string; tickets: Card[] }> };
    return b.columns;
  };
  // BOS-4470: only a real clash holds; here every shared file really clashes (the stand-in runner's trial merge).
  const trial = await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, req, co, dev, other, project, board, trial };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const DEPLOYER = ["scripts/host-deployer.sh", "docs/09-deployer.md"];
const HEAD = "1111111aaaaaaa";
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", ...over }).returning())[0]!;
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
const merge = async (id: string, commit: string) => {
  await ctx.db.update(tickets).set({ mergeCommit: commit, mergedAt: new Date() }).where(eq(tickets.id, id));
  await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "merged", commit });
  await ctx.scheduler.onTicketMerged(id);
};
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const links = (id: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id));
const reviews = (id: string) => ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
const unblocked = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, "unblocked")));
const ref = (n: number | null) => `APP-${n}`;
/** The quick check that passed on the branch head before the hold (the normal way into review). */
const passedCheck = (id: string) => ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: id, kind: "pre_review", scope: "quick", commit: HEAD, tree: id, state: "passed" });
/**
 * The runner's answers when the hold lifts (head unchanged, merges cleanly), and check-hold's settle as it runs on a passed
 * check: the "Being checked" mark is cleared and the reviews open through the scheduler's real review opening.
 */
const returnDeps = () => ({
  head: async () => HEAD,
  cleanWithMain: async () => true,
  settle: async (id: string) => {
    await ctx.db.update(tickets).set({ checkHoldAt: null }).where(eq(tickets.id, id));
    await ctx.scheduler.onTicketReview(id, null);
  },
});

describe("held before review stays in Review (BOS-3884)", () => {
  it("a finished ticket hitting a same-files hold stays in review, shows Held with the ticket it waits on, and its reviews open only when the hold lifts", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await passedCheck(b.id);

    await ctx.scheduler.onTicketReview(b.id, null);

    const held = await row(b.id);
    expect(held.systemState).toBe("review");
    expect(held.reviewHeldAt).not.toBeNull();
    // BOS-4470: the note names the one ticket and the first file the trial merge found clashing.
    const file = (await row(b.id)).diffFiles![0]!;
    expect(held.stateNote).toBe(`Held: clashes with ${ref(a.number)} in ${file}. It stays in Review; its reviews open after ${ref(a.number)} merges.`);
    // The hold itself is kept: its waits-on link (BOS-3568) and no review round.
    expect((await links(b.id)).map((l) => [l.blockerTicketId, l.until])).toEqual([[a.id, "merged"]]);
    expect(await reviews(b.id)).toEqual([]);

    // The Board: in Review, "Held · waits on APP-n (same files)", and not the owner's (no "no reviewer" card either).
    const review = (await ctx.board()).find((c) => c.systemState === "review")!;
    const card = review.tickets.find((t) => t.id === b.id)!;
    expect(card).toMatchObject({ reviewStage: "held_before_review", heldBeforeReview: `clashes with ${ref(a.number)} in ${file}`, waitingOnOwner: false, noReviewer: false });
    const anHourOn = new Date(Date.now() + 3_600_000);
    expect(await restoreNoReviewerCard(ctx.db, await row(b.id), anHourOn)).toBeNull();

    // A second move to review while A is still ahead: still held, still one link, still no reviews.
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await links(b.id)).toHaveLength(1);
    expect(await reviews(b.id)).toEqual([]);

    // While A is still ahead, the return to review refuses: the reviews open only when the hold lifts.
    expect(await returnHeldToReview(ctx.db, b.id, returnDeps())).toBe(false);
    expect(await reviews(b.id)).toEqual([]);

    // A merges (the row as land() leaves it; this test app has no runner, so the scheduler's own return can't ask for the
    // head: that path is the next test). B, unchanged, passed and clean, opens its reviews with no author run.
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
    expect(await returnHeldToReview(ctx.db, b.id, returnDeps())).toBe(true);
    expect(await returnHeldToReview(ctx.db, b.id, returnDeps())).toBe(false); // a second pass does nothing more
    const after = await row(b.id);
    expect(after.systemState).toBe("review");
    expect(after.reviewHeldAt).toBeNull();
    expect(after.checkHoldAt).toBeNull();
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect(await unblocked(b.id)).toEqual([]);
    const review2 = (await ctx.board()).find((c) => c.systemState === "review")!;
    expect(review2.tickets.find((t) => t.id === b.id)!.reviewStage).not.toBe("held_before_review");
  });

  it("when the branch changed meanwhile, the lift sends it to Ready and wakes its author once, as the release from Blocked did", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    // The scheduler can't confirm the head (no runner here, as when the branch moved): it can't go straight back.
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review");

    await merge(a.id, "abc1234");
    await ctx.scheduler.onTicketMerged(a.id);
    const after = await row(b.id);
    expect(after.systemState).toBe("ready");
    expect(after.reviewHeldAt).toBeNull();
    expect(await reviews(b.id)).toEqual([]);
    const woke = await unblocked(b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.agentId).toBe(ctx.dev.id);
    expect(woke[0]!.note).toContain(`${ref(a.number)} is on main. Merge main only if it clashes; if it doesn't, keep the head as it is`);
  });

  it("the Board's Blocked column and the brief's blocked count leave out held tickets", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    // A real block for contrast: unstarted work waiting on a card.
    await mk("Waits on the owner", { systemState: "blocked" });
    await ctx.scheduler.onTicketReview(b.id, null);

    const cols = await ctx.board();
    const blockedCol = cols.find((c) => c.systemState === "blocked")!;
    expect(blockedCol.tickets.map((t) => t.id)).not.toContain(b.id);
    expect(blockedCol.tickets).toHaveLength(1);
    expect(cols.find((c) => c.systemState === "review")!.tickets.map((t) => t.id)).toContain(b.id);
    expect((await blockedSplit(ctx.db, ctx.co.company.id)).blocked).toBe(1);
  });
});

describe("tickets an older server held in Blocked move to Review with their hold kept (BOS-3884)", () => {
  /** What the hold wrote before this change: Blocked, a waits-on link with no maker recorded, an overlap_hold row. */
  const heldTheOldWay = async (blocker: string, over: Partial<typeof tickets.$inferInsert> = {}) => {
    const b = await mk("Held the old way", { systemState: "blocked", diffFiles: DEPLOYER, stateNote: "Held before review: waits for APP-1 to merge (same files). Its reviews open after that.", ...over });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: blocker, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [blocker], files: DEPLOYER } });
    return b;
  };
  const sweep = () => settleHeldBeforeReview(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id));

  it("moves a held Blocked ticket to Review with its link, then releases it normally when the blocker merges", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await heldTheOldWay(a.id);

    expect(await sweep()).toEqual({ moved: 1, released: 0 });
    const moved = await row(b.id);
    expect(moved.systemState).toBe("review");
    expect(moved.reviewHeldAt).not.toBeNull();
    expect(moved.stateNote).toContain(`waits for ${ref(a.number)} to merge (same files)`);
    expect((await links(b.id)).map((l) => l.blockerTicketId)).toEqual([a.id]);
    expect(await reviews(b.id)).toEqual([]);
    // Run again: nothing more to do.
    expect(await sweep()).toEqual({ moved: 0, released: 0 });

    await merge(a.id, "abc1234");
    expect((await row(b.id)).systemState).toBe("ready");
    expect(await unblocked(b.id)).toHaveLength(1);
  });

  it("leaves in Blocked a held ticket that also waits on something else (another link, a card, a date ahead)", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const unfinished = await mk("Still being built", { systemState: "in_progress", assigneeAgentId: ctx.other.id });
    const withLink = await heldTheOldWay(a.id);
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: withLink.id, blockerTicketId: unfinished.id, until: "merged" });
    const withCard = await heldTheOldWay(a.id);
    await ctx.db.insert(decisions).values({ companyId: ctx.co.company.id, kind: "question", question: "Which name?", options: ["A", "B"], recommendedOption: "A", context: { type: "question", ticketId: withCard.id } });
    const withDate = await heldTheOldWay(a.id, { blockedUntil: new Date(Date.now() + 3_600_000) });

    expect((await sweep()).moved).toBe(0);
    for (const t of [withLink, withCard, withDate]) expect((await row(t.id)).systemState).toBe("blocked");
  });

  it("leaves in Blocked a held ticket with an unanswered request for changes on the same head", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await heldTheOldWay(a.id);
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", round: 1, status: "changes_requested", head: HEAD, notes: "Escape the filter." });
    expect(await sweep()).toEqual({ moved: 0, released: 0 });
    expect((await row(b.id)).systemState).toBe("blocked");
    await ctx.db.update(reviewRequests).set({ status: "overruled" }).where(eq(reviewRequests.ticketId, b.id));
    expect(await sweep()).toEqual({ moved: 1, released: 0 });
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("moves a held Blocked ticket to Review once its branch head has moved past the requested head", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await heldTheOldWay(a.id);
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", round: 1, status: "changes_requested", head: HEAD, notes: "Escape the filter." });
    expect(await settleHeldBeforeReview(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id), undefined, { headOf: async () => "newhead22222222" })).toEqual({ moved: 1, released: 0 });
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("BOS-4580: an owner's Board move to review on the same head is held, then released to Ready with the request", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER, systemState: "in_progress" });
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", round: 1, status: "changes_requested", head: HEAD, notes: "Escape the filter." });
    const res = await ctx.req("POST", `/api/tickets/${b.id}/state`, { state: "review" });
    expect(res.statusCode).toBe(200);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    await merge(a.id, "abc1234");
    const after = await row(b.id);
    expect(after.systemState).toBe("ready");
    expect(after.reviewHeldAt).toBeNull();
    const woke = await unblocked(b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note ?? "").toContain("Escape the filter.");
  });

  it("BOS-4470: slow releases never hold up the step: each pass gets further, no release is started twice, and a finished one counts", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const held: string[] = [];
    for (let i = 0; i < 6; i++) held.push((await heldTheOldWay(a.id)).id);
    await ctx.db.update(tickets).set({ systemState: "review", reviewHeldAt: new Date() }).where(eq(tickets.title, "Held the old way"));
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date(), systemState: "done" }).where(eq(tickets.id, a.id));
    const started: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const release = async (id: string) => {
      started.push(id);
      await gate;
      return ctx.scheduler.releaseIfUnblocked(id);
    };
    // The time is used up at once, so a pass that waited for its releases would never end here.
    const passNow = () => settleHeldBeforeReview(ctx.db, release, undefined, { waitMs: 0 });

    for (let i = 0; i < held.length; i++) {
      expect(await passNow()).toEqual({ moved: 0, released: 0 });
      expect(started).toHaveLength(i + 1);
    }
    expect(await passNow()).toEqual({ moved: 0, released: 0 });
    expect([...started].sort()).toEqual([...held].sort());

    open();
    await vi.waitFor(async () => {
      for (const id of held) expect((await row(id)).reviewHeldAt).toBeNull();
    }, { timeout: 20_000 });
    expect(started).toHaveLength(held.length);
  });

  it("a held ticket in Review whose hold lifted with no merge signal seen is released by the sweep", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    // A merged while this server was down: the row says so, but onTicketMerged never ran.
    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date(), systemState: "done" }).where(eq(tickets.id, a.id));

    expect(await sweep()).toEqual({ moved: 0, released: 1 });
    expect((await row(b.id)).systemState).toBe("ready");
    expect(await unblocked(b.id)).toHaveLength(1);
    const notes = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(notes.some((n) => n.text.startsWith("Held before review"))).toBe(true);
  });
});

describe("BOS-4383: links made before the origin column (upgrade, restart and blue/green swap)", () => {
  it("the attribution step stamps old hold and remerge links from their hold rows, and leaves later hand links and unrelated links null", async () => {
    const t0 = new Date(Date.now() - 3_600_000);
    const t1 = new Date(Date.now() - 60_000);
    const old = async (title: string) => mk(title, { systemState: "blocked", diffFiles: DEPLOYER });
    const a1 = await old("A old hold");
    const b1 = await old("B old hold");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b1.id, blockerTicketId: a1.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b1.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a1.id], files: DEPLOYER }, at: t0 });
    const a2 = await old("A old remerge");
    const b2 = await old("B old remerge");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b2.id, blockerTicketId: a2.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b2.id, kind: OVERLAP_HOLD_KIND, summary: "Waits for urgent ticket", detail: { blockerIds: [a2.id], files: DEPLOYER, yieldTo: true, remerge: true }, at: t0 });
    const a3 = await old("A later hand link");
    const b3 = await old("B later hand link");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b3.id, blockerTicketId: a3.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b3.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a3.id], files: DEPLOYER }, at: t0 });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b3.id, kind: "dependency", summary: `Now waits on ticket ${a3.id} until it is merged`, at: t1 });
    const a4 = await old("A later hand update");
    const b4 = await old("B later hand update");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b4.id, blockerTicketId: a4.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b4.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a4.id], files: DEPLOYER }, at: t0 });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b4.id, kind: "dependency", summary: `Waits on ticket ${a4.id} until it is done`, at: t1 });
    const a5 = await old("A manual only");
    const b5 = await old("B manual only");
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b5.id, blockerTicketId: a5.id, until: "merged" });

    await attributeLegacyHoldLinks(ctx.db);

    const origin = async (id: string) => (await ctx.db.select({ origin: ticketDependencies.origin }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id)))[0]!.origin;
    expect(await origin(b1.id)).toBe("overlap_hold");
    expect(await origin(b2.id)).toBe("remerge_hold");
    expect(await origin(b3.id)).toBeNull();
    expect(await origin(b4.id)).toBeNull();
    expect(await origin(b5.id)).toBeNull();
  });

  it("takes the label from the newest hold row for the pair, so an old remerge yield does not relabel a live same-files hold", async () => {
    const a = await mk("Approved A newest hold", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B newest hold", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await links(b.id)).map((l) => l.origin)).toEqual(["overlap_hold"]);
    // Rewrite the link as an old server wrote it (no maker), and add an older clash-remerge yield row for the same pair.
    await ctx.db.update(ticketDependencies).set({ origin: null, createdAt: null }).where(eq(ticketDependencies.blockedTicketId, b.id));
    await ctx.db.insert(activity).values({
      companyId: ctx.co.company.id,
      ticketId: b.id,
      kind: OVERLAP_HOLD_KIND,
      summary: "Waits for APP-1 to land first (sent back for a clash, keeps its place)",
      detail: { blockerIds: [a.id], files: DEPLOYER, yieldTo: true, remerge: true },
      at: new Date(Date.now() - 24 * 3_600_000),
    });

    await attributeLegacyHoldLinks(ctx.db);

    expect((await links(b.id)).map((l) => l.origin)).toEqual(["overlap_hold"]);
    expect(await settleHeldBeforeReview(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toEqual({ moved: 0, released: 0 });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
  });

  it("an old-format hold in Review stays held after the upgrade while the ticket ahead is still approved, and releases when it leaves", async () => {
    const a = await mk("Approved A old hold", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B old hold", { diffFiles: DEPLOYER, reviewHeldAt: new Date(), stateNote: `Held: clashes with APP-1 in ${DEPLOYER[0]}. It stays in Review; its reviews open after APP-1 merges.` });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a.id], files: DEPLOYER } });
    await attributeLegacyHoldLinks(ctx.db);
    expect((await links(b.id)).map((l) => l.origin)).toEqual(["overlap_hold"]);

    // The first sweep must not read the old hold as lifted while A is still approved and ahead.
    expect(await settleHeldBeforeReview(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toEqual({ moved: 0, released: 0 });
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);
    expect(await links(b.id)).toEqual([]);
    expect((await row(b.id)).systemState).toBe("ready");
  });

  it("an old-format hold parked in Blocked is released when the ticket ahead is sent back", async () => {
    const a = await mk("Approved A old parked", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Parked B old hold", { systemState: "blocked", diffFiles: DEPLOYER });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a.id], files: DEPLOYER } });
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });

    await ctx.sweeps.run();

    expect(await links(b.id)).toEqual([]);
    expect((await row(b.id)).systemState).toBe("ready");
    const notes = await ctx.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, b.id));
    expect(notes.some((n) => n.text.includes("left the merge queue without merging"))).toBe(true);
  });

  it("a server restart partway through an old-format hold keeps it held while the clash stands, then releases it on merge", async () => {
    const a = await mk("Approved A across restart", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B across restart", { diffFiles: DEPLOYER, reviewHeldAt: new Date(), stateNote: "Held before review: waits for APP-1 to merge (same files). Its reviews open after that." });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: OVERLAP_HOLD_KIND, summary: "Held before review", detail: { blockerIds: [a.id], files: DEPLOYER } });

    // Restart on the same database: the new server's first sweep attributes the old link before releasing anything.
    await ctx.app.close();
    const rebuilt = await buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    ctx = { ...ctx, ...rebuilt, db: ctx.db };
    await ctx.sweeps.run();
    expect((await links(b.id)).map((l) => l.origin)).toEqual(["overlap_hold"]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);
    expect(await unblocked(b.id)).toEqual([]);

    await merge(a.id, "abc1234");
    expect((await row(b.id)).systemState).toBe("ready");
    expect(await unblocked(b.id)).toHaveLength(1);
  });
});
