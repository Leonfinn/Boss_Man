// BOS-2968: a ticket whose branch shares files with approved work in the merge line waits for that work to merge before
// its reviews open, and is woken once when it does. Overlaps with unapproved work stay advisory; an urgent ticket is
// never held behind a non-urgent one (the hold goes the other way round). Runs the real app's scheduler, so the path is
// the one every review opening takes (scheduler.onTicketReview), and the release is the real onTicketMerged.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, reviewRequests, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { sweepNoReviewerCards } from "../src/services/signoff.js";
import { lineEvent } from "../src/services/merge-line.js";
import { recordDiffFiles } from "../src/services/branch-overlaps.js";
import { OVERLAP_HOLD_KIND, overlapHold, overlapLeftNote, releaseLeftOverlapHolds, releaseStrandedPlaceYields } from "../src/services/overlap-hold.js";
import { ensureSystemHold, mergeWaits, releaseReadyHolds } from "../src/services/review-holds.js";
import { openBlockers } from "../src/services/ticket-links.js";
import { STALE_REASON } from "../src/services/stale-requests.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: object) => built.app.inject({ method, url, headers: { cookie }, payload });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  return { ...built, db, close, co, dev, other, project };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const DEPLOYER = ["scripts/host-deployer.sh", "scripts/host-deployer.test.sh", "docs/09-deployer.md"];
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, assigneeAgentId: ctx.dev.id, systemState: "review", ...over }).returning())[0]!;
/** A approved and in the merge line, as the review service records it. */
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
/** Approve at a chosen time, so a test can put one ticket in the queue before another was first held. */
const approveAt = (id: string, at: Date) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" }, at);
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const deps = (blocked: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
const reviews = (id: string) => ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, id));
const notes = async (id: string) => (await ctx.db.select().from(ticketMessages).where(and(eq(ticketMessages.ticketId, id), eq(ticketMessages.author, "system"))).orderBy(asc(ticketMessages.createdAt))).map((m) => m.text);
const unblockedWakes = (agentId: string, ticketId: string) => ctx.db.select().from(wakes).where(and(eq(wakes.agentId, agentId), eq(wakes.ticketId, ticketId), eq(wakes.reason, "unblocked")));
const ref = (n: number | null) => `APP-${n}`; // "App Co" gets the prefix APP

describe("held before review behind approved work (BOS-2968)", () => {
  it("B sharing files with approved A gets a waits-on link until merged, a note naming the files, and no reviews", async () => {
    const a = await mk("Deployer self-update", { diffFiles: [...DEPLOYER, "pnpm-lock.yaml"], assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: ["scripts/host-deployer.sh", "docs/09-deployer.md", "pnpm-lock.yaml", "apps/server/src/x.ts"] });

    await ctx.scheduler.onTicketReview(b.id, null);

    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await deps(b.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[a.id, "merged"]]);
    expect(await reviews(b.id)).toEqual([]);
    const [note] = await notes(b.id);
    expect(note).toContain(`Held before review: ${ref(a.number)} "Deployer self-update" is approved and in the merge line`);
    expect(note).toContain("scripts/host-deployer.sh, docs/09-deployer.md");
    expect(note).not.toContain("pnpm-lock.yaml");
    expect((await row(b.id)).stateNote).toContain(`waits for ${ref(a.number)} to merge`);
    // A is untouched: it keeps its place, its state and no new link.
    expect((await row(a.id)).systemState).toBe("review");
    expect(await deps(a.id)).toEqual([]);

    // Moved back to review while A is still ahead: held again, with no second link and no second note.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, b.id));
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(await deps(b.id)).toHaveLength(1);
    expect((await notes(b.id)).filter((n) => n.startsWith("Held before review"))).toHaveLength(1);
    expect(await reviews(b.id)).toEqual([]);
  });

  it("when A merges, B is woken once with what to do, and its reviews open on the next move to review", async () => {
    const a = await mk("Phone Deploy card", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Shortcut file", { diffFiles: ["scripts/host-deployer.sh"] });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");

    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
    await ctx.scheduler.onTicketMerged(a.id);
    // A second merge signal (a retry, the sweep) wakes nobody again.
    await ctx.scheduler.onTicketMerged(a.id);

    expect((await row(b.id)).systemState).toBe("ready");
    const woke = await unblockedWakes(ctx.dev.id, b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note).toContain(`${ref(a.number)} is on main. Merge main if it clashes, then move this ticket to review: its reviews open on that head.`);

    // B goes to review on its new head: A is merged, so nothing holds it and the round opens.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, b.id));
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("held by two: the first merge posts 'Still held' naming the other; the last posts exactly one 'no longer held' (BOS-3663)", async () => {
    const a = await mk("Host reporting", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const c = await mk("Deployer log line", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await approve(c.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");
    const merge = async (id: string, commit: string) => {
      await ctx.db.update(tickets).set({ mergeCommit: commit, mergedAt: new Date() }).where(eq(tickets.id, id));
      await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "merged", commit });
      await ctx.scheduler.onTicketMerged(id);
    };
    const released = async () => (await notes(b.id)).filter((n) => n.includes("No longer held"));

    await merge(a.id, "aaa1111");
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(await released()).toEqual([]);
    expect((await notes(b.id)).at(-1)).toBe(`Still held: ${ref(a.number)} is on main, but this ticket still waits on ${ref(c.number)}. Leave it where it is: it is released when that clears.`);
    expect(await unblockedWakes(ctx.dev.id, b.id)).toEqual([]);
    // A second merge signal for A posts nothing more.
    const count = (await notes(b.id)).length;
    await ctx.scheduler.onTicketMerged(a.id);
    expect(await notes(b.id)).toHaveLength(count);

    await merge(c.id, "ccc3333");
    await ctx.scheduler.onTicketMerged(c.id);
    expect((await row(b.id)).systemState).not.toBe("blocked");
    expect(await released()).toEqual([`No longer held before review: ${ref(c.number)} is on main, so nothing holds this ticket any more.`]);
    expect(await unblockedWakes(ctx.dev.id, b.id)).toHaveLength(1);
  });

  it("a blocker's merge does not wake the held author to re-check its note, but still wakes a plain waiter (BOS-3752)", async () => {
    // BOS-3583 was held behind four tickets and woken once per merge ("The owner acted (a ticket it is about merged)"); each run
    // could only say "still held". The hold's own notes and the lift (return to review, or one "unblocked" wake) say it all.
    const a = await mk("Host reporting", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const c = await mk("Deployer log line", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await approve(c.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await row(b.id)).stateNote).toContain("Held before review");
    // A plain waiter: an ordinary waits-on link to A and a note of its own, held for no same-files reason.
    const w = await mk("Docs for reporting", { systemState: "blocked", stateNote: "Waits for the reporting ticket to merge." });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w.id, blockerTicketId: a.id, until: "merged" });
    const staleWakes = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, STALE_REASON)));

    await ctx.db.update(tickets).set({ mergeCommit: "aaa1111", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "aaa1111" });
    await ctx.scheduler.onTicketMerged(a.id);

    // B is still held behind C: no re-check wake and its note is not marked out of date. (Its "Still held" line is posted.)
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();
    expect((await notes(b.id)).at(-1)).toContain("Still held:");
    // The plain waiter is still asked to re-check: only the same-files hold is exempt.
    expect(await staleWakes(w.id)).toHaveLength(1);

    // The last merge lifts the hold: the one wake B gets is "unblocked", never a re-check on top of it.
    await ctx.db.update(tickets).set({ mergeCommit: "ccc3333", mergedAt: new Date() }).where(eq(tickets.id, c.id));
    await lineEvent(ctx.db, { id: c.id, companyId: ctx.co.company.id }, { event: "merged", commit: "ccc3333" });
    await ctx.scheduler.onTicketMerged(c.id);
    expect(await unblockedWakes(ctx.dev.id, b.id)).toHaveLength(1);
    expect(await staleWakes(b.id)).toEqual([]);
  });

  it("A sent back out of the merge line without merging: the sweep step lets B go", async () => {
    const a = await mk("Host reporting", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");

    // Still in the line: the step leaves it alone.
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(0);
    expect(await deps(b.id)).toHaveLength(1);

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);
    expect(await deps(b.id)).toEqual([]);
    expect((await row(b.id)).systemState).toBe("ready");
    expect((await notes(b.id)).at(-1)).toContain(`No longer held before review: ${ref(a.number)} left the merge line without merging`);
    expect((await notes(b.id)).filter((n) => n.includes("No longer held"))).toHaveLength(1);
  });

  it("B already waits on A through its author's own link: no hold, its reviews open, and A leaving the line strands nothing (BOS-4384)", async () => {
    // BOS-3671 added a waits-on link to BOS-3246 by hand (its plan ordered the two), then moved to review while BOS-3246 was
    // approved. The hold found the link already there, wrote no overlap_hold row, and still moved it to Blocked with a
    // "same files" note; BOS-3246 left the line the next day and the sweep, which only reads overlap_hold rows, never let
    // BOS-3671 go: 12 days Blocked with no review.
    const a = await mk("Stuck-work ledger", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Known-failures record", { diffFiles: DEPLOYER });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });

    await ctx.scheduler.onTicketReview(b.id, null);

    expect((await row(b.id)).systemState).toBe("review");
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect((await row(b.id)).stateNote ?? "").not.toContain("Held before review");
    expect((await notes(b.id)).filter((n) => n.startsWith("Held before review"))).toEqual([]);

    // A leaves the line: the author's link stays (it was theirs to keep) and B is still in review, never stranded in Blocked.
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(0);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("one hold lifts while others stand: the note names what still holds it and never says 'no longer held' (BOS-3663)", async () => {
    const a = await mk("Host reporting", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const c = await mk("Deployer log line", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await approve(c.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect(await deps(b.id)).toHaveLength(2);
    // And a waits-on link of its own, to work still in progress.
    const d = await mk("Deployer config", { systemState: "in_progress", assigneeAgentId: ctx.other.id });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: d.id, until: "merged" });

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);

    expect((await row(b.id)).systemState).toBe("blocked");
    const last = (await notes(b.id)).at(-1)!;
    expect(last).not.toContain("No longer held");
    expect(last).not.toContain("Move this ticket to review");
    expect(last).toContain(`Still held: ${ref(a.number)} left the merge line without merging`);
    expect(last).toContain(ref(c.number));
    expect(last).toContain(ref(d.number));
    expect(await unblockedWakes(ctx.dev.id, b.id)).toEqual([]);
  });
});

describe("overlapLeftNote (BOS-3663)", () => {
  it("says 'no longer held' only with nothing left, and names every hold still in place otherwise", () => {
    expect(overlapLeftNote(["APP-1"], [])).toBe("No longer held before review: APP-1 left the merge line without merging, so it is no longer ahead. Move this ticket to review again when it's ready.");
    expect(overlapLeftNote(["APP-1", "APP-2"], ["APP-3"])).toBe("Still held: APP-1 and APP-2 left the merge line without merging, so they are no longer ahead, but this ticket still waits on APP-3. Leave it where it is: it is released when that clears.");
    expect(overlapLeftNote(["APP-1"], ["APP-3", "an open card"])).toContain("still waits on APP-3 and an open card. Leave it where it is: it is released when those clear.");
  });
});

describe("the hold reads the branch's own files, never main's (BOS-2984)", () => {
  // review.recordFiles is "ask the runner for the diff, then recordDiffFiles": here the runner's answer is given, and the
  // rest is the real path the scheduler takes before a ticket's reviews open.
  const files = (...paths: string[]) => paths.map((path) => ({ path, added: 1, removed: 0 }));
  const answering = (d: { files: ReturnType<typeof files>; staleBase?: string }) => ({ recordFiles: (id: string) => recordDiffFiles(ctx.db, id, d) });
  const sameFilesNotes = async (id: string) => (await notes(id)).filter((n) => n.startsWith("Changes the same files"));

  it("two branches that really change the same file: the same-files note on both and the hold, as before", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Deployer log line");
    const held = await overlapHold(ctx.db, b.id, answering({ files: files("scripts/host-deployer.sh", "apps/server/src/y.ts") }));
    expect(held.behind).toEqual([a.id]);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await deps(b.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[a.id, "merged"]]);
    expect((await sameFilesNotes(b.id))[0]).toContain("scripts/host-deployer.sh");
    expect(await sameFilesNotes(a.id)).toHaveLength(1);
  });

  it("a test-only branch whose diff came back from a stale base (main's files listed as its own): no note, no hold", async () => {
    // BOS-2956 on 29 Nov: one test file, but the runner's diff from the copy's old start also listed main's deployer files.
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Tests for updater helpers", { diffFiles: ["apps/updater/test/x.test.ts"] });
    const stale = answering({ files: files("apps/updater/test/x.test.ts", ...DEPLOYER), staleBase: "fetching origin failed: timed out" });
    const held = await overlapHold(ctx.db, b.id, stale);
    expect(held.held).toBe(false);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await row(b.id)).diffFiles).toEqual(["apps/updater/test/x.test.ts"]);
    expect(await deps(b.id)).toEqual([]);
    expect(await sameFilesNotes(b.id)).toEqual([]);
    expect(await sameFilesNotes(a.id)).toEqual([]);
    // Nothing recorded before either (its first move): still nothing to hold on.
    const c = await mk("More tests");
    expect((await overlapHold(ctx.db, c.id, stale)).held).toBe(false);
    expect((await row(c.id)).systemState).toBe("review");
    expect(await sameFilesNotes(c.id)).toEqual([]);
  });
});

describe("what stays advisory (BOS-2968)", () => {
  it("overlap with work only in progress or in review and not approved: no hold, reviews open, the BOS-2179 note only", async () => {
    await mk("In progress", { systemState: "in_progress", diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await mk("In review, not approved", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const b = await mk("Mine", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review");
    expect(await deps(b.id)).toEqual([]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect(await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_HOLD_KIND)))).toEqual([]);
  });

  it("only lock or generated files shared with approved work: no hold", async () => {
    const a = await mk("A", { diffFiles: ["pnpm-lock.yaml", "apps/server/drizzle/meta/_journal.json", "src/a.ts"], assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("B", { diffFiles: ["pnpm-lock.yaml", "apps/server/drizzle/meta/_journal.json", "src/b.ts"] });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review");
    expect(await deps(b.id)).toEqual([]);
  });
});

describe("urgent work is never held behind non-urgent work (BOS-2968)", () => {
  for (const [label, flags] of [["urgent flag", { urgent: true }], ["fixesLive", { fixesLive: "server freezes as memory climbs" }]] as const) {
    it(`B with the ${label}, A approved and not urgent: B's reviews open and A waits on B instead`, async () => {
      const a = await mk("Approved, not urgent", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
      await approve(a.id);
      const b = await mk("Urgent fix", { diffFiles: DEPLOYER, ...flags });
      await ctx.scheduler.onTicketReview(b.id, null);
      expect((await row(b.id)).systemState).toBe("review");
      expect(await deps(b.id)).toEqual([]);
      expect((await reviews(b.id)).length).toBeGreaterThan(0);
      // The other way round: A keeps its state and approvals, and waits for B's merge.
      expect((await row(a.id)).systemState).toBe("review");
      expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
      expect((await notes(a.id)).at(-1)).toContain(`Waits for urgent ${ref(b.number)} "Urgent fix" to land first`);
      // The sweep never lets that link go: it is not a hold behind approved work.
      expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(0);
    });
  }

  it("both urgent: the later one is held as usual", async () => {
    const a = await mk("Urgent A", { diffFiles: DEPLOYER, urgent: true, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Urgent B", { diffFiles: DEPLOYER, urgent: true });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    expect(await deps(a.id)).toEqual([]);
  });
});

// BOS-4155: a held ticket keeps its first place in the merge queue. A ticket approved after it was first held yields to
// it (keeps its approvals, merges afterwards) instead of holding it again, so a finished fix is not held for days.
describe("a ticket keeps the place it first asked for (BOS-4155)", () => {
  const base = Date.parse("2026-12-07T09:00:00Z");
  const at = (s: number) => new Date(base + s * 1000);
  const moveToReview = async (id: string) => {
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, id));
  };
  const mergeA = async (a: { id: string }, commit: string, when: Date) => {
    await ctx.db.update(tickets).set({ mergeCommit: commit, mergedAt: when }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit }, when);
    await ctx.scheduler.onTicketMerged(a.id);
  };

  it("first held behind A, let go when A lands, then a later-approved C yields so the ticket's reviews open", async () => {
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });

    const first = await overlapHold(ctx.db, b.id, { now: () => at(10) });
    expect(first.behind).toEqual([a.id]);
    expect((await row(b.id)).systemState).toBe("blocked");

    await mergeA(a, "aaa1111", at(20));
    expect((await row(b.id)).systemState).not.toBe("blocked");

    // C is approved and joins the merge queue well after B was first held.
    const c = await mk("Later deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(c.id, at(40));
    // C has passed its code review and is approved, as the real approval records it.
    await ctx.db.insert(reviewRequests).values({ ticketId: c.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, status: "approved" });

    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(60) });

    expect(second.held).toBe(false);
    expect(second.yielded).toEqual([c.id]);
    expect((await row(b.id)).systemState).toBe("review");
    // B is not linked behind the later-approved C (the finished link to A is left as history).
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).not.toContain(c.id);
    // C keeps its state and approvals, and waits for B to land.
    expect((await row(c.id)).systemState).toBe("review");
    expect((await deps(c.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
    expect((await notes(c.id)).at(-1)).toContain(`Waits for ${ref(b.number)} "Finished fix" to land first: it asked for review before this ticket joined the merge queue`);
    // C sits in review as "Passed, held" on that link (Boss Man's own hold for the wait).
    await ensureSystemHold(ctx.db, c.id, [b.id], "Waits on B to land first");
    await ctx.db.update(tickets).set({ mergeCommit: "bbb2222", mergedAt: at(70) }).where(eq(tickets.id, b.id));
    await lineEvent(ctx.db, { id: b.id, companyId: ctx.co.company.id }, { event: "merged", commit: "bbb2222" }, at(70));
    await ctx.scheduler.onTicketMerged(b.id);
    expect(await openBlockers(ctx.db, c.id)).toEqual([]);
    // The existing yield path: C's approval stands, its merge waits on nothing, and the sweep starts the merge again.
    expect((await reviews(c.id))[0]!.status).toBe("approved");
    expect(await mergeWaits(ctx.db, await row(c.id))).toEqual([]);
    const started: string[] = [];
    await releaseReadyHolds(ctx.db, async (id) => void started.push(id));
    expect(started).toContain(c.id);
  });

  it("a ticket that was already in the queue at first-hold time still holds it (the first place does not break normal holds)", async () => {
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });
    await overlapHold(ctx.db, b.id, { now: () => at(10) });

    // A is still ahead and was in the queue when B was first held: moving back to review holds B behind A again, no new link.
    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(30) });
    expect(second.held).toBe(true);
    expect(second.behind).toEqual([a.id]);
    expect(await deps(b.id)).toHaveLength(1);
  });

  it("a later ticket that is urgent still holds it: urgent work is never held behind a non-urgent one", async () => {
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });
    await overlapHold(ctx.db, b.id, { now: () => at(10) });
    await mergeA(a, "aaa1111", at(20));

    const c = await mk("Urgent later", { diffFiles: DEPLOYER, urgent: true, assigneeAgentId: ctx.other.id });
    await approveAt(c.id, at(40));

    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(60) });
    expect(second.held).toBe(true);
    expect(second.behind).toEqual([c.id]);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toContain(c.id);
    expect(await deps(c.id)).toEqual([]);
  });

  it("a later-approved ticket is held too when this ticket is going to be parked behind other approved work, not yielded to it", async () => {
    // A place yield goes the other way round: the approved ticket waits for the first-held one. That only makes sense
    // while the first-held ticket really stays in review. If it is parked in Blocked behind an urgent ticket, a
    // later-approved ticket is held with it instead, so no approved merge waits on a ticket that isn't landing.
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });
    await overlapHold(ctx.db, b.id, { now: () => at(10) });
    await mergeA(a, "aaa1111", at(20));

    const c = await mk("Later deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(c.id, at(40));
    const e = await mk("Urgent deployer", { diffFiles: DEPLOYER, urgent: true, assigneeAgentId: ctx.other.id });
    await approveAt(e.id, at(50));

    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(60) });
    expect(second.held).toBe(true);
    expect(second.behind.sort()).toEqual([c.id, e.id].sort());
    expect((await row(b.id)).systemState).toBe("blocked");
    // C did not get a place-yield link: it is held behind B with the urgent ticket.
    expect(await deps(c.id)).toEqual([]);
    expect((await notes(c.id))).toEqual([]);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual(expect.arrayContaining([c.id, e.id]));
  });

  it("a ticket that left the queue after the first hold and came back later yields, even though it was in the queue at first-hold time", async () => {
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });
    await overlapHold(ctx.db, b.id, { now: () => at(10) });

    // A leaves the queue after B's first hold, and the sweep lets B go.
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" }, at(20));
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id), () => at(25))).toBe(1);

    // A comes back and is approved again, after B's first hold: its current place was earned then.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await approveAt(a.id, at(30));

    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(60) });
    expect(second.held).toBe(false);
    expect(second.yielded).toEqual([a.id]);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).not.toContain(a.id);
    expect((await deps(a.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[b.id, "merged"]]);
  });

  it("a ticket that merged and reopened keeps the place of its new work, not the one it had before that merge", async () => {
    const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(a.id, at(0));
    const b = await mk("Finished fix", { diffFiles: DEPLOYER });
    await overlapHold(ctx.db, b.id, { now: () => at(10) });
    await mergeA(a, "aaa1111", at(20));
    // B landed and was set up again later; the old hold (before its merge) must not keep a first place for the new work.
    await ctx.db.update(tickets).set({ mergeCommit: "bbb2222", mergedAt: at(70) }).where(eq(tickets.id, b.id));
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, b.id));

    const c = await mk("Later deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approveAt(c.id, at(80));

    await moveToReview(b.id);
    const second = await overlapHold(ctx.db, b.id, { now: () => at(100) });
    expect(second.held).toBe(true);
    expect(second.behind).toEqual([c.id]);
    expect(second.yielded).toEqual([]);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toContain(c.id);
    expect(await deps(c.id)).toEqual([]);
  });

  for (const state of ["in_progress", "backlog"] as const) {
    it(`a place yield is released when the first-held ticket moves to ${state} without merging, and the approved merge starts again`, async () => {
      const a = await mk("Early deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
      await approveAt(a.id, at(0));
      const b = await mk("Finished fix", { diffFiles: DEPLOYER });
      await overlapHold(ctx.db, b.id, { now: () => at(10) });
      await mergeA(a, "aaa1111", at(20));

      const c = await mk("Later deployer", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
      await approveAt(c.id, at(40));
      await ctx.db.insert(reviewRequests).values({ ticketId: c.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, status: "approved" });

      await moveToReview(b.id);
      const second = await overlapHold(ctx.db, b.id, { now: () => at(60) });
      expect(second.yielded).toEqual([c.id]);
      expect((await deps(c.id)).map((d) => d.blockerTicketId)).toEqual([b.id]);
      // C is approved and sits in review as "Passed, held" on that link.
      await ensureSystemHold(ctx.db, c.id, [b.id], "Waits on B to land first");

      // B leaves review without merging (sent back, or parked).
      await ctx.db.update(tickets).set({ systemState: state }).where(eq(tickets.id, b.id));
      expect(await releaseStrandedPlaceYields(ctx.db, at(80))).toBe(1);
      expect(await deps(c.id)).toEqual([]);
      expect((await notes(c.id)).at(-1)).toContain(`No longer waits: ${ref(b.number)} "Finished fix" left review without merging`);
      // Its approval stands and the sweep starts the merge again.
      expect((await reviews(c.id))[0]!.status).toBe("approved");
      expect(await mergeWaits(ctx.db, await row(c.id))).toEqual([]);
      const started: string[] = [];
      await releaseReadyHolds(ctx.db, async (id) => void started.push(id));
      expect(started).toContain(c.id);

      // Nothing repeats on the next pass.
      expect(await releaseStrandedPlaceYields(ctx.db, at(90))).toBe(0);
    });
  }
});

// BOS-3893: a ticket whose quick check passed has sat in review longer than the 10-minute grace, so the "no agent can review"
// sweep used to raise its owner card in the same second the same-files hold parked the ticket (and withdrew it again).
describe('no "no agent can review" card for a ticket the same-files hold is about to park (BOS-3893)', () => {
  const longAgo = () => new Date(Date.now() - 25 * 60_000);
  const openCards = async () => (await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.co.company.id), eq(decisions.status, "open")))).filter((d) => d.question.includes("No agent can review it"));

  it("ticket past the grace, no review open, sharing files with approved work: parked in Blocked, no owner card", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER, stateChangedAt: longAgo() });

    expect(await sweepNoReviewerCards(ctx.db)).toBe(0);

    expect(await openCards()).toEqual([]);
    expect((await row(b.id)).systemState).toBe("blocked");
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
  });

  it("the same ticket with nothing ahead of it still gets its card (the hold is not a way to skip one)", async () => {
    const b = await mk("Lonely", { diffFiles: DEPLOYER, stateChangedAt: longAgo() });
    expect(await sweepNoReviewerCards(ctx.db)).toBe(1);
    expect(await openCards()).toHaveLength(1);
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("a ticket whose quick check passed a minute ago (the reviews are opening now) gets no card; one that passed 20 minutes ago does", async () => {
    const fresh = await mk("Just passed", { stateChangedAt: longAgo() });
    await record(ctx.db, { companyId: ctx.co.company.id, ticketId: fresh.id, kind: "check_passed_review_opened", summary: "The quick check of aaaaaaaa passed, so the reviews opened.", at: new Date(Date.now() - 60_000) });
    expect(await sweepNoReviewerCards(ctx.db)).toBe(0);
    expect(await openCards()).toEqual([]);
    await ctx.db.update(activity).set({ at: new Date(Date.now() - 20 * 60_000) }).where(eq(activity.ticketId, fresh.id));
    expect(await sweepNoReviewerCards(ctx.db)).toBe(1);
    expect(await openCards()).toHaveLength(1);
  });
});
