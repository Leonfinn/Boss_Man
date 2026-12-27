// BOS-2968: a ticket whose branch shares files with approved work in the merge line waits for that work to merge before
// its reviews open, and is woken once when it does. Overlaps with unapproved work stay advisory; an urgent ticket is
// never held behind a non-urgent one (the hold goes the other way round). Runs the real app's scheduler, so the path is
// the one every review opening takes (scheduler.onTicketReview), and the release is the real onTicketMerged.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkJobs, decisions, projects, reviewRequests, settings, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { sweepNoReviewerCards } from "../src/services/signoff.js";
import { lineEvent } from "../src/services/merge-line.js";
import { recordDiffFiles } from "../src/services/branch-overlaps.js";
import { attributeLegacyHoldLinks, OVERLAP_HOLD_KIND, overlapBlockedAheadNote, overlapHold, overlapLeftNote, releaseLeftOverlapHolds } from "../src/services/overlap-hold.js";
import { CI_PAUSED } from "../src/services/ci-publish.js";
import { createHold, ensurePauseHold } from "../src/services/review-holds.js";
import { REMERGE_PENDING_MS, endRemergePending, markRemergePending } from "../src/services/remerge-pending.js";
import { addTicketDependency } from "../src/services/ticket-links.js";
import { clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";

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
  // BOS-4470: the hold now holds only on a real clash from the runner's trial merge. By default every pair here clashes in
  // the first file the two branches share; a test that wants clean pairs or no answer changes the rule.
  const trial = await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, co, dev, other, project, trial };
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

    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await deps(b.id)).map((d) => [d.blockerTicketId, d.until])).toEqual([[a.id, "merged"]]);
    expect(await reviews(b.id)).toEqual([]);
    const [note] = await notes(b.id);
    // BOS-4470: one ticket and one file, the first the trial merge found clashing.
    expect(note).toContain(`Held before review: this branch's changes clash with ${ref(a.number)} "Deployer self-update" in scripts/host-deployer.sh`);
    expect(note).toContain("is approved and ahead in the merge queue");
    expect((await row(b.id)).stateNote).toBe(`Held: clashes with ${ref(a.number)} in scripts/host-deployer.sh. It stays in Review; its reviews open after ${ref(a.number)} merges.`);
    // The activity row keeps every clashing file.
    const [hold] = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, OVERLAP_HOLD_KIND)));
    expect((hold!.detail as { clashes: unknown }).clashes).toEqual([{ ticketId: a.id, files: ["scripts/host-deployer.sh", "docs/09-deployer.md", "pnpm-lock.yaml"] }]);
    // A is untouched: it keeps its place, its state and no new link.
    expect((await row(a.id)).systemState).toBe("review");
    expect(await deps(a.id)).toEqual([]);

    // Moved back to review while A is still ahead: held again, with no second link and no second note.
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, b.id));
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(await deps(b.id)).toHaveLength(1);
    expect((await notes(b.id)).filter((n) => n.startsWith("Held before review"))).toHaveLength(1);
    expect(await reviews(b.id)).toEqual([]);
  });

  it("when A merges, B stays in Review marked needs main merged, is woken once, and its reviews open on its hand-in", async () => {
    const a = await mk("Phone Deploy card", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Shortcut file", { diffFiles: ["scripts/host-deployer.sh"] });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review

    await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "abc1234" });
    await ctx.scheduler.onTicketMerged(a.id);
    // A second merge signal (a retry, the sweep) wakes nobody again.
    await ctx.scheduler.onTicketMerged(a.id);

    expect((await row(b.id)).systemState).toBe("review");
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();
    const woke = await unblockedWakes(ctx.dev.id, b.id);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note).toContain(`${ref(a.number)} is on main. Merge main only if it clashes; if it doesn't, keep the head as it is (an unneeded merge is a new head and costs a new quick check). Then move this ticket to review: its reviews open on that head.`);
    expect(woke[0]!.note).toContain("could not open this ticket's reviews by itself");

    // B hands in on its new head: A is merged, so nothing holds it and the round opens.
    await ctx.db.update(tickets).set({ needsMainMergedAt: null }).where(eq(tickets.id, b.id));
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
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    const merge = async (id: string, commit: string) => {
      await ctx.db.update(tickets).set({ mergeCommit: commit, mergedAt: new Date() }).where(eq(tickets.id, id));
      await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "merged", commit });
      await ctx.scheduler.onTicketMerged(id);
    };
    const released = async () => (await notes(b.id)).filter((n) => n.includes("No longer held"));

    await merge(a.id, "aaa1111");
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(await released()).toEqual([]);
    expect((await notes(b.id)).at(-1)).toBe(`Still held: ${ref(a.number)} is on main, but this ticket still waits on ${ref(c.number)}. Leave it where it is: it is released when that clears.`);
    expect(await unblockedWakes(ctx.dev.id, b.id)).toEqual([]);
    // A second merge signal for A posts nothing more.
    const count = (await notes(b.id)).length;
    await ctx.scheduler.onTicketMerged(a.id);
    expect(await notes(b.id)).toHaveLength(count);

    await merge(c.id, "ccc3333");
    await ctx.scheduler.onTicketMerged(c.id);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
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
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).stateNote).toContain("Held: clashes with");
    // A plain waiter: an ordinary waits-on link to A and a note of its own, held for no same-files reason.
    const w = await mk("Docs for reporting", { systemState: "blocked", stateNote: "Waits for the reporting ticket to merge." });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w.id, blockerTicketId: a.id, until: "merged" });
    // BOS-3682: the "checking an old card" re-read wake is gone for everyone, so neither ticket gets one; the plain
    // waiter's note is still marked out of date, which is what the held ticket is spared.
    const staleWakes = (id: string) => ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, id), eq(wakes.reason, "checking an old card")));

    await ctx.db.update(tickets).set({ mergeCommit: "aaa1111", mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "merged", commit: "aaa1111" });
    await ctx.scheduler.onTicketMerged(a.id);

    // B is still held behind C: no re-check wake and its note is not marked out of date. (Its "Still held" line is posted.)
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await staleWakes(b.id)).toEqual([]);
    expect((await row(b.id)).stateNoteStaleAt).toBeNull();
    expect((await notes(b.id)).at(-1)).toContain("Still held:");
    // The plain waiter's note is still marked out of date: only the same-files hold is exempt. Nobody is woken for it.
    expect((await row(w.id)).stateNoteStaleAt).not.toBeNull();
    expect(await staleWakes(w.id)).toEqual([]);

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
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review

    // Still in the line: the step leaves it alone.
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(0);
    expect(await deps(b.id)).toHaveLength(1);

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);
    expect(await deps(b.id)).toEqual([]);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();
    expect(await unblockedWakes(ctx.dev.id, b.id)).toHaveLength(1);
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} left the merge line without merging`))).toBe(true);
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
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(await deps(b.id)).toHaveLength(2);
    // And a waits-on link of its own, to work still in progress.
    const d = await mk("Deployer config", { systemState: "in_progress", assigneeAgentId: ctx.other.id });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: d.id, until: "merged" });

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);

    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    const last = (await notes(b.id)).at(-1)!;
    expect(last).not.toContain("No longer held");
    expect(last).not.toContain("Move this ticket to review");
    expect(last).toContain(`Still held: ${ref(a.number)} left the merge line without merging`);
    expect(last).toContain(ref(c.number));
    // BOS-3884: held in Review, only the same-files hold keeps the reviews shut; D's link holds the merge ("Passed, held").
    expect(last).not.toContain(ref(d.number));
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await unblockedWakes(ctx.dev.id, b.id)).toEqual([]);
  });
});

describe("overlapLeftNote (BOS-3663)", () => {
  it("says 'no longer held' only with nothing left, and names every hold still in place otherwise", () => {
    expect(overlapLeftNote(["APP-1"], [])).toBe("No longer held before review: APP-1 left the merge line without merging, so it is no longer ahead. Move this ticket to review again when it's ready.");
    expect(overlapLeftNote(["APP-1", "APP-2"], ["APP-3"])).toBe("Still held: APP-1 and APP-2 left the merge line without merging, so they are no longer ahead, but this ticket still waits on APP-3. Leave it where it is: it is released when that clears.");
    expect(overlapLeftNote(["APP-1"], ["APP-3", "an open card"])).toContain("still waits on APP-3 and an open card. Leave it where it is: it is released when those clear.");
  });
  it("names both a blocker that left the line and one that is itself blocked in the same pass", () => {
    expect(overlapBlockedAheadNote([{ name: "APP-2", why: "has an open waits-on link" }], [], ["APP-1"])).toBe(
      "No longer held before review: APP-1 left the merge line without merging, and APP-2 is itself blocked (has an open waits-on link), so this ticket is released (it may need one merge of main later).",
    );
  });
});

describe("the hold reads the branch's own files, never main's (BOS-2984)", () => {
  // review.recordFiles is "ask the runner for the diff, then recordDiffFiles": here the runner's answer is given, and the
  // rest is the real path the scheduler takes before a ticket's reviews open.
  const files = (...paths: string[]) => paths.map((path) => ({ path, added: 1, removed: 0 }));
  const answering = (d: { files: ReturnType<typeof files>; staleBase?: string }) => ({ recordFiles: (id: string) => recordDiffFiles(ctx.db, id, d), trial: ctx.trial });
  const sameFilesNotes = async (id: string) => (await notes(id)).filter((n) => n.startsWith("Changes the same files"));

  it("two branches that really change the same file: the same-files note on both and the hold, as before", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Deployer log line");
    const held = await overlapHold(ctx.db, b.id, answering({ files: files("scripts/host-deployer.sh", "apps/server/src/y.ts") }));
    expect(held.behind).toEqual([a.id]);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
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

  // BOS-4657: on 23 Dec BOS-4265 was 65 minutes into its full merge check when BOS-4308 (same file) was marked urgent. The
  // yield link only bit once that check passed: the pass was thrown away and the two checks stacked behind it restarted.
  const mergeJob = async (ticketId: string, state: "queued" | "running" | "passed" | "failed", enqueuedAt?: Date) =>
    ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId, kind: "merge", scope: "full", commit: `c-${state}`, tree: `t-${state}`, state, ...(enqueuedAt ? { enqueuedAt } : {}) });

  for (const state of ["running", "passed"] as const) {
    it(`A's merge check ${state}: A lands first, no link, and urgent B gets one note saying why (BOS-4657)`, async () => {
      const a = await mk("Approved, checking", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
      await approve(a.id);
      await mergeJob(a.id, state);
      const b = await mk("Urgent fix", { diffFiles: DEPLOYER, urgent: true });
      await ctx.scheduler.onTicketReview(b.id, null);
      expect(await deps(a.id)).toEqual([]);
      expect(await deps(b.id)).toEqual([]);
      expect((await reviews(b.id)).length).toBeGreaterThan(0);
      expect((await row(b.id)).reviewHeldAt).toBeNull();
      expect(await notes(a.id)).toEqual([]);
      const said = (await notes(b.id)).filter((n) => n.includes("lands first"));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`${ref(a.number)} "Approved, checking" lands first`);
      // A second pass (the sign-off sweep runs the hold again) adds no link and no second note.
      expect(await overlapHold(ctx.db, b.id, { trial: ctx.trial })).toMatchObject({ held: false, yielded: [], landsFirst: [a.id], tested: "clash" });
      expect(await deps(a.id)).toEqual([]);
      expect((await notes(b.id)).filter((n) => n.includes("lands first"))).toHaveLength(1);
    });
  }

  it("B held behind A before it was urgent, A's merge check running: B's own hold is lifted and A still lands first (BOS-4657)", async () => {
    const a = await mk("Approved, checking", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await mergeJob(a.id, "running");
    const b = await mk("Not urgent yet", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    await ctx.db.update(tickets).set({ urgent: true }).where(eq(tickets.id, b.id));
    expect(await overlapHold(ctx.db, b.id, { trial: ctx.trial })).toMatchObject({ held: false, landsFirst: [a.id] });
    expect(await deps(b.id)).toEqual([]);
    expect(await deps(a.id)).toEqual([]);
  });

  it("A's merge job only queued (no slot yet), failed, or from before its latest approval: A still yields (BOS-4657)", async () => {
    const queued = await mk("Queued", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(queued.id);
    await mergeJob(queued.id, "queued");
    const failed = await mk("Failed", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(failed.id);
    await mergeJob(failed.id, "failed");
    const old = await mk("Old pass", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await mergeJob(old.id, "passed", new Date(Date.now() - 60 * 60_000));
    await approve(old.id);
    const b = await mk("Urgent fix", { diffFiles: DEPLOYER, urgent: true });
    await ctx.scheduler.onTicketReview(b.id, null);
    for (const a of [queued, failed, old]) expect((await deps(a.id)).map((d) => d.blockerTicketId)).toEqual([b.id]);
    expect((await notes(b.id)).some((n) => n.includes("lands first"))).toBe(false);
  });

  it("urgent B itself approved and in the merge queue: A still yields even mid-check (BOS-4657)", async () => {
    const a = await mk("Approved, checking", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await mergeJob(a.id, "running");
    const b = await mk("Urgent fix", { diffFiles: DEPLOYER, urgent: true });
    await approve(b.id);
    await overlapHold(ctx.db, b.id, { trial: ctx.trial });
    expect((await deps(a.id)).map((d) => d.blockerTicketId)).toEqual([b.id]);
    expect((await notes(b.id)).some((n) => n.includes("lands first"))).toBe(false);
  });

  it("urgent B in the merge queue but still waiting for its sign-off isn't ready: A, mid-check, lands first (BOS-4657)", async () => {
    const a = await mk("Approved, checking", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await mergeJob(a.id, "running");
    const b = await mk("Urgent fix", { diffFiles: DEPLOYER, urgent: true, risk: "high" });
    await ctx.db.insert(reviewRequests).values({ ticketId: b.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 0, status: "approved", decidedAt: new Date() });
    await approve(b.id);
    expect(await overlapHold(ctx.db, b.id, { trial: ctx.trial })).toMatchObject({ yielded: [], landsFirst: [a.id] });
    expect(await deps(a.id)).toEqual([]);
  });

  it("both urgent: the later one is held as usual", async () => {
    const a = await mk("Urgent A", { diffFiles: DEPLOYER, urgent: true, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Urgent B", { diffFiles: DEPLOYER, urgent: true });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    expect(await deps(a.id)).toEqual([]);
  });
});

// BOS-4470: a shared file name is only the shortlist; the runner's trial merge decides. BOS-4465 measured 85 of 121 such
// holds as merging with no clash, and a hold lifted by hand came back on the next move to review.
describe("only a real clash holds (BOS-4470)", () => {
  const unavailable = (id: string) => ctx.db.select().from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "overlap_trial_unavailable")));

  it("a shared file with no real clash: the reviews open, with no link, no note and no hold mark", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    ctx.trial.setRule(() => []);

    await ctx.scheduler.onTicketReview(b.id, null);

    expect(await deps(b.id)).toEqual([]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect((await notes(b.id)).filter((n) => n.startsWith("Held before review"))).toEqual([]);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    // The runner was asked about A, and only A.
    expect(ctx.trial.calls).toEqual([{ held: b.id, ahead: [a.id], fetch: true }]);
  });

  it("two approved tickets ahead, only the second really clashes: held behind that one alone, named with its file", async () => {
    const a = await mk("Host reporting", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    const c = await mk("Deployer log line", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    await approve(c.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    ctx.trial.setRule((_held, ahead) => (ahead === c.id ? ["docs/09-deployer.md"] : []));

    await ctx.scheduler.onTicketReview(b.id, null);

    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([c.id]);
    expect(await reviews(b.id)).toEqual([]);
    expect((await row(b.id)).stateNote).toBe(`Held: clashes with ${ref(c.number)} in docs/09-deployer.md. It stays in Review; its reviews open after ${ref(c.number)} merges.`);
    const [note] = (await notes(b.id)).filter((n) => n.startsWith("Held before review"));
    expect(note).not.toContain(ref(a.number));
    // The Board reads the clash record.
    expect(JSON.stringify(await ctx.work.board(ctx.project.id))).toContain(`clashes with ${ref(c.number)} in docs/09-deployer.md`);
  });

  it("no answer from the runner: never held; the reviews open and one activity row says why", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    ctx.trial.disconnect();

    await ctx.scheduler.onTicketReview(b.id, null);

    expect(await deps(b.id)).toEqual([]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
    expect(await unavailable(b.id)).toHaveLength(1);
  });

  it("a ticket ahead the runner can't read is neither a clash nor a hold", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    ctx.trial.setRule(() => "unreadable");
    const r = await overlapHold(ctx.db, b.id, { trial: ctx.trial });
    expect(r).toMatchObject({ held: false, tested: "clean", unreadable: [a.id] });
    expect(await deps(b.id)).toEqual([]);
  });

  it("the BOS-4465 case: a hold lifted by hand stays lifted on the next move to review when nothing really clashes", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    // Held under the old rule (every shared file "clashes"), then the link is removed by hand.
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await deps(b.id)).toHaveLength(1);
    await ctx.db.delete(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, b.id));
    await ctx.db.update(tickets).set({ reviewHeldAt: null }).where(eq(tickets.id, b.id));
    ctx.trial.setRule(() => []);

    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await deps(b.id)).toEqual([]);
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  it("a link the hold made earlier is removed when the pair now tries clean", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await deps(b.id)).toHaveLength(1);
    ctx.trial.setRule(() => []);
    const r = await overlapHold(ctx.db, b.id, { trial: ctx.trial });
    expect(r.held).toBe(false);
    expect(await deps(b.id)).toEqual([]);
  });

  it("urgent work yields the other way only on a real clash", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Urgent fix", { diffFiles: DEPLOYER, urgent: true });
    ctx.trial.setRule(() => []);
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await deps(a.id)).toEqual([]);
    expect(await deps(b.id)).toEqual([]);
  });
});

// BOS-3893: a ticket whose quick check passed has sat in review longer than the 10-minute grace, so the "no agent can review"
// sweep used to raise its owner card in the same second the same-files hold parked the ticket (and withdrew it again).
describe('no "no agent can review" card for a ticket the same-files hold is about to park (BOS-3893)', () => {
  const longAgo = () => new Date(Date.now() - 25 * 60_000);
  const openCards = async () => (await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.co.company.id), eq(decisions.status, "open")))).filter((d) => d.question.includes("No agent can review it"));

  it("ticket past the grace, no review open, sharing files with approved work: held in Review, no owner card", async () => {
    const a = await mk("Deployer self-update", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Image clean-up", { diffFiles: DEPLOYER, stateChangedAt: longAgo() });

    expect(await sweepNoReviewerCards(ctx.db, undefined, undefined, ctx.trial)).toBe(0);

    expect(await openCards()).toEqual([]);
    const after = await row(b.id);
    expect(after.systemState).toBe("review"); // BOS-3884: held finished work stays in Review
    expect(after.reviewHeldAt).not.toBeNull();
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    // A second sweep still raises no card while the hold is active.
    expect(await sweepNoReviewerCards(ctx.db, undefined, undefined, ctx.trial)).toBe(0);
    expect(await openCards()).toEqual([]);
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

// BOS-4383: a ticket held on a real clash does not wait with no end behind a ticket that is itself blocked; and a
// waits-on link added by a person is never removed by Boss Man's hold cleanups.
describe("BOS-4383: blocked ticket ahead, and hand-made links", () => {
  const origins = async (blocked: string) => (await deps(blocked)).map((d) => [d.blockerTicketId, d.origin]);

  it("B held for a real clash behind A is released within one sweep once A gets a waits-on link to C", async () => {
    const a = await mk("Approved A", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);

    const c = await mk("Blocker C", { systemState: "in_progress", assigneeAgentId: ctx.other.id });
    await ctx.work.addDependency(a.id, { ticketId: c.id, until: "merged" }, null);

    await ctx.sweeps.run();

    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    // BOS-4542: finished work held in Review stays in Review with the "needs main merged" mark, not back to Ready.
    expect(released.systemState).toBe("review");
    expect(released.needsMainMergedAt).not.toBeNull();
    const allNotes = await notes(b.id);
    expect(allNotes.some((n) => n.includes(`No longer held before review: ${ref(a.number)} is itself blocked (has an open waits-on link)`))).toBe(true);
    expect(allNotes.at(-1)).toContain("could not open this ticket's reviews by itself");
    expect((await row(a.id)).systemState).toBe("review");
    expect((await deps(a.id)).map((d) => d.blockerTicketId)).toEqual([c.id]);
  });

  it("a held B stays held while A can move, even with a harmless open question card or a normal sign-off card on A", async () => {
    const a = await mk("Approved A", { diffFiles: DEPLOYER, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();

    // A harmless open question: linked to A, but it does not hold A's merge.
    const [question] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.co.company.id, kind: "question", question: "Clarify behaviour?", options: ["Yes", "No"], recommendedOption: "Yes", status: "open", tier: "owner", context: { type: "question", ticketId: a.id } })
      .returning();
    await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: a.id, blockerDecisionId: question!.id, actor: { type: "system" } });
    // A normal owner sign-off card waits for the owner, not another ticket: it does not make A blocked either.
    await ctx.db.insert(decisions).values({ companyId: ctx.co.company.id, kind: "question", question: "Approve merge?", options: ["Approve", "Send back"], recommendedOption: "Approve", status: "open", tier: "owner", context: { type: "risk_review", ticketId: a.id } });

    // A new ticket moving to review is still held behind A, and the sweep leaves B held.
    const d = await mk("New B", { diffFiles: DEPLOYER });
    await ctx.scheduler.onTicketReview(d.id, null);
    expect((await row(d.id)).reviewHeldAt).not.toBeNull();
    expect(await origins(d.id)).toEqual([[a.id, "overlap_hold"]]);

    await ctx.sweeps.run();
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);
  });

  it("an open card that holds A's merge releases B with that reason", async () => {
    const files = ["src/held-card.ts"];
    const a = await mk("Approved A with card", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    const [card] = await ctx.db
      .insert(decisions)
      .values({ companyId: ctx.co.company.id, kind: "question", question: "Must answer first?", options: ["Yes"], recommendedOption: "Yes", status: "open", tier: "owner", context: { type: "question", ticketId: a.id, holdsMerge: true } })
      .returning();
    await addTicketDependency(ctx.db, { companyId: ctx.co.company.id, blockedTicketId: a.id, blockerDecisionId: card!.id, actor: { type: "system" } });

    await ctx.sweeps.run();
    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    expect(released.systemState).toBe("review"); // BOS-4542: stays in Review, marked needs main merged
    expect(released.needsMainMergedAt).not.toBeNull();
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} is itself blocked (has an open card that holds its merge)`))).toBe(true);
  });

  it("an open merge-check fix that the held ticket would wait on too does not release a same-files hold", async () => {
    const files = ["src/held-open-fix.ts"];
    const a = await mk("Approved A behind open fix", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B behind open fix", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    // An open fix holds every merge in the project, A and B alike: releasing B gains nothing.
    await mk("Fix the merge check", { systemState: "in_progress", fixesMergeCheck: true, diffFiles: ["src/gate.ts"], assigneeAgentId: ctx.other.id });

    await ctx.sweeps.run();

    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await deps(a.id)).toEqual([]); // A has no waits-on link of its own to the fix
  });

  it("a held ticket marked as the merge-check fix is released so the fix can go first", async () => {
    const files = ["src/held-is-fix.ts"];
    const a = await mk("Approved A with an open fix", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B is the fix", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    await mk("Another open gate fix", { systemState: "in_progress", fixesMergeCheck: true, diffFiles: ["src/gate.ts"], assigneeAgentId: ctx.other.id });
    await ctx.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, b.id));

    await ctx.sweeps.run();

    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    expect(released.systemState).toBe("review"); // BOS-4542: stays in Review, marked needs main merged
    expect(released.needsMainMergedAt).not.toBeNull();
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} is itself blocked (has an open waits-on link)`))).toBe(true);
  });

  it("A's own waits-on link to the open merge-check fix still releases the held ticket", async () => {
    const files = ["src/held-own-fix-link.ts"];
    const a = await mk("Approved A linked to the fix", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B linked-fix", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    const fix = await mk("Fix the merge check", { systemState: "in_progress", fixesMergeCheck: true, diffFiles: ["src/gate.ts"], assigneeAgentId: ctx.other.id });
    await ctx.work.addDependency(a.id, { ticketId: fix.id, until: "merged" }, null);

    await ctx.sweeps.run();

    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    expect(released.systemState).toBe("review"); // BOS-4542: stays in Review, marked needs main merged
    expect(released.needsMainMergedAt).not.toBeNull();
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} is itself blocked (has an open waits-on link)`))).toBe(true);
  });

  it("a reviewer's hold on A releases B with that reason", async () => {
    const files = ["src/held-reviewer.ts"];
    const a = await mk("Approved A on reviewer hold", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    await createHold(ctx.db, { ticketId: a.id, reviewRequestId: null, reviewerAgentId: ctx.other.id, reason: "Waiting for an outside fix", releaseAt: null, waits: [] });

    await ctx.sweeps.run();
    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    expect(released.systemState).toBe("review"); // BOS-4542: stays in Review, marked needs main merged
    expect(released.needsMainMergedAt).not.toBeNull();
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} is itself blocked (its merge is held by a reviewer)`))).toBe(true);
  });

  it("a clean trial merge keeps a waits-on link added by hand after an old hold record, and the ticket stays in Review (not Ready)", async () => {
    const files = ["src/head-hand-clean.ts"];
    const a = await mk("Once held ahead", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Once held", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    // The hold is lifted by hand, then a waits-on link is added by hand between the same two tickets. The old overlap_hold row stays.
    await ctx.db.delete(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, b.id));
    await ctx.db.update(tickets).set({ reviewHeldAt: null }).where(eq(tickets.id, b.id));
    await ctx.work.addDependency(b.id, { ticketId: a.id, until: "merged" }, null);
    ctx.trial.setRule(() => []);

    const r = await overlapHold(ctx.db, b.id, { trial: ctx.trial });
    expect(r).toMatchObject({ held: false, tested: "clean" });
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    await ctx.sweeps.run();
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("adding a hand link to a pair the hold already linked makes it the person's link, kept on a clean trial merge", async () => {
    const files = ["src/head-hand-same-row.ts"];
    const a = await mk("Hold ahead", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    await ctx.work.addDependency(b.id, { ticketId: a.id, until: "merged" }, null);
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    ctx.trial.setRule(() => []);

    await ctx.scheduler.onTicketReview(b.id, null);

    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
  });

  it("a clean trial merge still removes the hold's own link and releases the held ticket", async () => {
    const files = ["src/head-own-clean.ts"];
    const a = await mk("Approved A", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    ctx.trial.setRule(() => []);

    await ctx.scheduler.onTicketReview(b.id, null);

    expect(await deps(b.id)).toEqual([]);
    expect((await row(b.id)).reviewHeldAt).toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect((await reviews(b.id)).length).toBeGreaterThan(0);
  });

  /** An urgent A approved in the line, and B approved on the same files; the gate sends A back for a clash with main. */
  const sentBackForClash = async (files: string[]) => {
    const a = await mk("Urgent clash ahead", { diffFiles: files, urgent: true, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Approved same files", { diffFiles: files });
    await approve(b.id);
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
    expect(await markRemergePending(ctx.db, a.id, "merge conflicts")).toBe(true);
    expect(await origins(b.id)).toEqual([[a.id, "remerge_hold"]]);
    return { a, b };
  };

  it("when the clash wait lapses, a waits-on link added by hand stays and the ticket does not move to Ready", async () => {
    const { a, b } = await sentBackForClash(["src/head-lapse-hand.ts"]);
    await ctx.work.addDependency(b.id, { ticketId: a.id, until: "merged" }, null);
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const later = new Date(Date.now() + REMERGE_PENDING_MS + 60_000);

    expect(await endRemergePending(ctx.db, async () => undefined, () => later)).toBe(1);

    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    expect((await notes(b.id)).some((n) => n.includes("No longer waits"))).toBe(false);
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(false);
    expect((await row(b.id)).systemState).toBe("blocked");
  });

  it("when the clash wait lapses, the wait Boss Man made itself is still removed and the ticket released", async () => {
    const { b } = await sentBackForClash(["src/head-lapse-own.ts"]);
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const later = new Date(Date.now() + REMERGE_PENDING_MS + 60_000);

    expect(await endRemergePending(ctx.db, async () => undefined, () => later)).toBe(1);

    expect(await deps(b.id)).toEqual([]);
    expect((await notes(b.id)).at(-1)).toContain("No longer waits");
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    expect((await row(b.id)).systemState).toBe("ready");
  });

  it("stamps an old-format hold link (no maker recorded) from its hold record and removes it when its blocker leaves the line", async () => {
    const files = ["src/head-legacy.ts"];
    const a = await mk("Approved A", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B legacy", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    // A link an older server wrote before the origin column existed: its hold record names the pair, no maker recorded.
    await ctx.db.update(ticketDependencies).set({ origin: null, createdAt: null }).where(eq(ticketDependencies.blockedTicketId, b.id));
    await attributeLegacyHoldLinks(ctx.db);
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });

    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(1);
    expect(await deps(b.id)).toEqual([]);
    const released = await row(b.id);
    expect(released.reviewHeldAt).toBeNull();
    // BOS-4542: finished work held in Review stays in Review with the "needs main merged" mark, not back to Ready.
    expect(released.systemState).toBe("review");
    expect(released.needsMainMergedAt).not.toBeNull();
  });

  it("keeps a legacy link with no hold record, and one with a later hand-made dependency record, even when cleanup runs", async () => {
    const files = ["src/head-legacy-hand.ts"];
    const a = await mk("Approved A", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    // Pair with no hold record at all: a link written by an older server by hand, no maker recorded.
    const manual = await mk("Manual legacy", { diffFiles: files });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: manual.id, blockerTicketId: a.id, until: "merged" });
    // Pair whose hold record exists, but a hand-made dependency row comes after it.
    const b = await mk("Held B legacy hand", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    await ctx.db.update(ticketDependencies).set({ origin: null, createdAt: null }).where(eq(ticketDependencies.blockedTicketId, b.id));
    await ctx.db.insert(activity).values({ companyId: ctx.co.company.id, ticketId: b.id, kind: "dependency", summary: `Now waits on ticket ${a.id} until it is merged`, at: new Date(Date.now() + 60_000) });
    await attributeLegacyHoldLinks(ctx.db);
    expect((await deps(manual.id)).map((d) => d.origin)).toEqual([null]);
    expect(await origins(b.id)).toEqual([[a.id, null]]);

    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });

    expect(await releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id))).toBe(0);
    expect((await deps(manual.id)).map((d) => [d.blockerTicketId, d.origin])).toEqual([[a.id, null]]);
    expect(await origins(b.id)).toEqual([[a.id, null]]);
    // Still counted as held (a null link a hold record names is not read as lifted), so nothing releases it blindly.
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
  });

  it("stamps and removes an old-format clash-remerge wait link when its 4-hour place lapses", async () => {
    const { b } = await sentBackForClash(["src/head-lapse-legacy.ts"]);
    await ctx.db.update(ticketDependencies).set({ origin: null, createdAt: null }).where(eq(ticketDependencies.blockedTicketId, b.id));
    await ctx.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, b.id));
    const later = new Date(Date.now() + REMERGE_PENDING_MS + 60_000);

    expect(await endRemergePending(ctx.db, async () => undefined, () => later)).toBe(1);

    expect(await deps(b.id)).toEqual([]);
    expect((await notes(b.id)).at(-1)).toContain("No longer waits");
    expect(await ctx.scheduler.releaseIfUnblocked(b.id)).toBe(true);
    expect((await row(b.id)).systemState).toBe("ready");
  });

  it("a company-wide GitHub CI pause does not release a same-files hold: the ticket behind could not merge either", async () => {
    const files = ["src/held-ci-pause.ts"];
    const a = await mk("Approved A under CI pause", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B under CI pause", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    await ctx.db.update(projects).set({ githubCi: "every_merge" }).where(eq(projects.id, ctx.project.id));
    const now = Date.now();
    await ctx.db.insert(settings).values({ key: `ci_token_pause:${ctx.co.company.id}`, value: { episodeAt: new Date(now).toISOString(), until: new Date(now + 3_600_000).toISOString(), said: "GitHub refused the second account", at: new Date(now).toISOString() } });
    // The hold the real pause puts on an approved ticket (no reviewer, no review row, a date, reason starting CI_PAUSED).
    await ensurePauseHold(ctx.db, a.id, new Date(now + 3_600_000), `${CI_PAUSED}: GitHub refused the second account's token, so this merge starts again by itself when the pause ends.`);

    await ctx.sweeps.run();

    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);
  });

  it("a hand link added to a held B while the clash is live leaves B held after a sweep (not Ready)", async () => {
    const files = ["src/held-hand-live.ts"];
    const a = await mk("Approved A live hand link", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B live hand link", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect(await origins(b.id)).toEqual([[a.id, "overlap_hold"]]);

    await ctx.work.addDependency(b.id, { ticketId: a.id, until: "merged" }, null);
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);

    await ctx.sweeps.run();

    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);
  });

  it("a hand link added to a held B after a clean trial merge leaves B held after a sweep (not Ready)", async () => {
    const files = ["src/held-hand-clean-sweep.ts"];
    const a = await mk("Approved A clean hand sweep", { diffFiles: files, assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Held B clean hand sweep", { diffFiles: files });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();

    await ctx.work.addDependency(b.id, { ticketId: a.id, until: "merged" }, null);
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    ctx.trial.setRule(() => []);

    await ctx.sweeps.run();

    expect(ctx.trial.calls.some((c) => c.held === b.id)).toBe(true);
    expect(await origins(b.id)).toEqual([[a.id, "manual"]]);
    expect((await row(b.id)).reviewHeldAt).not.toBeNull();
    expect((await row(b.id)).systemState).toBe("review");
    expect(await reviews(b.id)).toEqual([]);
  });
});
