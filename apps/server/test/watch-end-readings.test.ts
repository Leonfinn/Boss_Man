// BOS-4269: a watch that ends with nothing reported must not write "pass" on a criterion that needs a positive reading
// (the owner's paste, a screenshot, a measured figure), or on one whose owner card got a fail-shaped answer. On the old
// code buildWatchSweep wrote "N pass: not observed in 7 days" over BOS-3415's criterion 3 and closed the ticket, though
// its only card answer had timed out. The three acceptance cases are pinned here, plus a shared-helper unit test below.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { failShapedOwnerAnswer, needsOwnerReading, readVerdicts } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkTicketLinks, decisions, ticketMessages, tickets } from "../src/db/schema.js";
import { WATCH_NEEDS_READING_REASON, watchEndSweeps } from "../src/services/event-check-end.js";

const DAY = 86_400_000;
// The BOS-3415 criterion 3 that was wrongly passed: it needs the owner's paste, not a fault that never came.
const READING = { text: "On the live server the owner's paste of the readout is quoted on the ticket: per-month totals and the audit's three counts", after: "merge" as const };
// A negative watch: "not observed" is a real pass.
const NEGATIVE = { text: "For 7 days live, no new stuck alerts appear", after: "merge" as const };

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("/api/companies", { name: "Watch Co" })).json() as { company: { id: string } };
  const dev = (await req(`/api/companies/${company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req(`/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const ticket = async (v: Partial<typeof tickets.$inferInsert>) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: dev.id, ...v }).returning())[0]!;
  // A merged build long past its 7-day watch, watching its own after-merge criterion.
  const merged = (v: Partial<typeof tickets.$inferInsert> = {}) =>
    ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: new Date(Date.now() - 20 * DAY), liveAt: new Date(Date.now() - 20 * DAY), acceptanceCriteria: [READING] as never, stateNote: null, ...v });
  const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
  const endSweep = (at = new Date()) => watchEndSweeps(db, { now: () => at, notify: async (agentId, i) => void woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }), close: (id, outcome, detail) => built.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });
  // The first pass over a long-past, un-warned watch gives it a day's notice (BOS-2962); the second, an hour past that
  // due date, acts (within BOS-4626's grace before a stopped watch closes as not observed).
  const runOut = async () => {
    await endSweep();
    woken.length = 0;
    await endSweep(new Date(Date.now() + DAY + 3_600_000));
  };
  const ownerAnswer = (ticketId: string, text: string) => db.insert(ticketMessages).values({ companyId: company.id, ticketId, author: "owner", text });
  // An answered owner card that covers the named criteria (0-based) and said the check did not work.
  const ownerCardFailed = (ticketId: string, criterionIndexes: number[], answer: string, answerNote?: string) =>
    db.insert(decisions).values({ companyId: company.id, kind: "question", question: "Does the live reading match?", options: ["Yes", "No"], recommendedOption: "Yes", status: "answered", answer, answeredAt: new Date(), context: { type: "question", ticketId, criterionIndexes, ...(answerNote ? { answerNote } : {}) } });
  return { db, work: built.work, company, dev, row, ticket, merged, woken, endSweep, runOut, ownerAnswer, ownerCardFailed };
}

describe("BOS-4269: a watch end never passes a criterion that needs a reading", () => {
  it("leaves a positive-reading criterion not reported, keeps it in Watching, and wakes its assignee", async () => {
    const c = await setup();
    const oldNoteAt = new Date(Date.now() - 10 * DAY);
    const t = await c.merged({ stateNoteAt: oldNoteAt });
    await c.runOut();
    const after = await c.row(t.id);
    // No "pass" was written, so criterion 1 is still not reported.
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    // A reading-only watch end writes nothing to the ticket, so the note's age is untouched.
    expect(after.stateNoteAt?.getTime()).toBe(oldNoteAt.getTime());
    // It does not close: the reading is still owed.
    expect(after.systemState).toBe("watching");
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    // A second pass wakes nobody again.
    await c.runOut();
    expect(c.woken).toHaveLength(0);
  });

  it("never writes pass on a criterion whose owner card got a fail-shaped answer (a timeout)", async () => {
    const c = await setup();
    // A build with a negative watch would otherwise pass, but its card answer timed out, so it must not.
    const t = await c.merged({ acceptanceCriteria: [NEGATIVE] as never });
    await c.ownerCardFailed(t.id, [0], "Tried twice", "same result");
    await c.runOut();
    const after = await c.row(t.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.systemState).toBe("watching");
    expect(c.woken.map((w) => w.reason)).toEqual([WATCH_NEEDS_READING_REASON]);
  });

  it("ignores an unrelated owner message saying \"no change\" for a negative-watch criterion", async () => {
    const c = await setup();
    const t = await c.merged({ acceptanceCriteria: [NEGATIVE] as never });
    await c.ownerAnswer(t.id, "no change to the layout, carry on");
    await c.runOut();
    const after = await c.row(t.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(["pass"]);
    expect(after.systemState).toBe("done");
    expect(c.woken).toHaveLength(0);
  });

  it("applies a fail-shaped card answer only to the criterion that card covers", async () => {
    const c = await setup();
    const criteria = [NEGATIVE, { text: "For 7 days live, no new stuck alerts appear", after: "merge" as const }];
    const t = await c.merged({ acceptanceCriteria: criteria as never });
    await c.ownerCardFailed(t.id, [0], "still wrong");
    await c.runOut();
    const after = await c.row(t.id);
    // Criterion 1 (covered by the failed card) stays unreported; criterion 2 still passes as not observed.
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, "pass"]);
    expect(after.systemState).toBe("watching");
    expect(c.woken.map((w) => w.reason)).toEqual([WATCH_NEEDS_READING_REASON]);
  });

  it("event check sweep: a failed owner card on the check ticket blocks the pass when checksCriterion is above 1", async () => {
    const c = await setup();
    const parent = await c.ticket({
      systemState: "done",
      outcome: "completed",
      mergeCommit: "b".repeat(40),
      mergedAt: new Date(Date.now() - 20 * DAY),
      liveAt: new Date(Date.now() - 20 * DAY),
      acceptanceCriteria: ["Health check returns 200", NEGATIVE, NEGATIVE] as never,
    });
    const check = await c.ticket({
      systemState: "watching",
      createdAt: new Date(),
      checksTicketId: parent.id,
      checksCriterion: 3,
      acceptanceCriteria: [NEGATIVE] as never,
    });
    // The check's own criterion 1 (index 0) is criterion 3 of the build; the old lookup asked for index 2 on check.
    await c.ownerCardFailed(check.id, [0], "Timed out", "same result");
    await c.runOut();
    const after = await c.row(check.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(after.systemState).toBe("watching");
    expect((await c.row(parent.id)).stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
  });

  it("event check sweep: a failed owner card on a folded criterion of the check also blocks the pass", async () => {
    const c = await setup();
    const parent = await c.ticket({
      systemState: "done",
      outcome: "completed",
      mergeCommit: "b".repeat(40),
      mergedAt: new Date(Date.now() - 20 * DAY),
      liveAt: new Date(Date.now() - 20 * DAY),
      acceptanceCriteria: ["Health check returns 200", NEGATIVE, NEGATIVE] as never,
    });
    const foldedBuild = await c.ticket({
      systemState: "done",
      outcome: "completed",
      mergeCommit: "c".repeat(40),
      mergedAt: new Date(Date.now() - 18 * DAY),
      liveAt: new Date(Date.now() - 18 * DAY),
      acceptanceCriteria: ["Health check returns 200", NEGATIVE] as never,
    });
    const check = await c.ticket({
      systemState: "watching",
      createdAt: new Date(),
      checksTicketId: parent.id,
      checksCriterion: 3,
      acceptanceCriteria: [NEGATIVE, NEGATIVE] as never,
    });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: foldedBuild.id, criterion: 2, appended: true });
    await c.ownerCardFailed(check.id, [1], "still wrong");
    await c.runOut();
    const after = await c.row(check.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(after.systemState).toBe("watching");
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
  });

  it("still writes \"pass: not observed\" for a \"nothing goes wrong for N days\" criterion", async () => {
    const c = await setup();
    // A plain "no X" event watch (not a named-length duration): it ends as not observed, a real pass.
    const t = await c.merged({ acceptanceCriteria: [{ text: "On the next real update, no owner card asks to re-run a merge after a git host failure", after: "merge" }] as never });
    await c.runOut();
    const after = await c.row(t.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(["pass"]);
    expect(after.stateNote ?? "").toContain("1 pass: not observed");
    // Nothing left to report, so it closes itself, as today.
    expect(after.systemState).toBe("done");
    expect(c.woken).toHaveLength(0);
    // The record says the watch ended with a pass line.
    const rec = await c.db.select().from(activity).where(eq(activity.kind, "after_merge_check"));
    expect(rec.some((r) => /Watch ended with nothing reported/.test(r.summary))).toBe(true);
  });
});

describe("BOS-4626: the parent and folded criteria still guard a check's pass", () => {
  const OLD_LIVE = () => new Date(Date.now() - 20 * DAY);
  const parentWith = (c: Awaited<ReturnType<typeof setup>>, text: string) =>
    c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: OLD_LIVE(), liveAt: OLD_LIVE(), acceptanceCriteria: [{ text, after: "merge" }] as never, stateNote: null });
  const expectNoPass = async (c: Awaited<ReturnType<typeof setup>>, checkId: string, parentId: string, checkCount: number) => {
    const after = await c.row(checkId);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(Array.from({ length: checkCount }, () => null));
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(after.systemState).toBe("watching");
    const parent = await c.row(parentId);
    expect(readVerdicts(parent.acceptanceCriteria as never, parent.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(parent.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: checkId }]);
  };

  it("reworded check criterion: the parent's reading criterion still blocks the pass", async () => {
    const c = await setup();
    const parent = await parentWith(c, "On the live server the owner's paste of the readout is quoted on the ticket");
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: ["The live page looks right"], createdAt: new Date() });
    await c.runOut();
    await expectNoPass(c, check.id, parent.id, 1);
  });

  it("cleared check criteria: the parent's reading criterion still blocks the pass", async () => {
    const c = await setup();
    const parent = await parentWith(c, "On the live server the owner's paste of the readout is quoted on the ticket");
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [] as never, createdAt: new Date() });
    await c.runOut();
    await expectNoPass(c, check.id, parent.id, 0);
  });

  it("owner card said it did not work and the check's criteria were cleared: still no pass, one alert", async () => {
    const c = await setup();
    const parent = await parentWith(c, "On the next real update, no owner card asks to re-run a merge after a git host failure");
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [] as never, createdAt: new Date() });
    await c.ownerCardFailed(parent.id, [0], "still wrong", "same result");
    await c.runOut();
    await expectNoPass(c, check.id, parent.id, 0);
  });

  it("reworded folded criterion: the folded build's own reading criterion still blocks the pass", async () => {
    const c = await setup();
    const parentText = "On the next real update, no owner card asks to re-run a merge after a git host failure";
    const foldedText = "On the live server the owner's paste of the readout is quoted on the ticket";
    const parent = await parentWith(c, parentText);
    const folded = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "c".repeat(40), mergedAt: OLD_LIVE(), liveAt: OLD_LIVE(), acceptanceCriteria: [{ text: foldedText, after: "merge" }] as never, stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [parentText, "A reworded folded check on the page"], createdAt: new Date() });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: folded.id, criterion: 1, appended: true });
    await c.runOut();
    const after = await c.row(check.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(after.systemState).toBe("watching");
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
  });
});

describe("BOS-4269: the wording the watch end reads", () => {
  it("treats only a criterion that needs the owner's own reading as one that can never pass at a watch end", () => {
    // An owner reading: "not observed" is never a pass.
    for (const t of [
      "On the live server the owner's paste of the readout is quoted on the ticket",
      "A screenshot of the Settings page shows the new control",
      "The owner's figures for the month are quoted on the ticket",
      "The readout the owner pastes shows November's totals",
    ]) expect(needsOwnerReading(t)).toBe(true);
    // An agent can take these for itself, so "not observed" stays a pass as today.
    for (const t of [
      "On the next real server update, the update card closes by itself",
      "After the next beta release, a real image install shows the new-release note",
      "The board shows the new lane wording",
      "For 7 days live, no new stuck alerts appear",
      "Over 3 days live, nothing fails",
    ]) expect(needsOwnerReading(t)).toBe(false);
  });

  it("recognises the fail-shaped owner answers (timeout, same result, still wrong) and not a real pass", () => {
    for (const t of ["tried twice, same result", "it timed out", "Boss Man took too long to answer", "still wrong", "not fixed", "didn't work"]) expect(failShapedOwnerAnswer(t)).toBe(true);
    for (const t of ["It shows November at $12,340 and the audit's counts are 2, 0, 1", "Done, looks right now", "Pass", "no change to the layout", "still shows the settings page", "not working on the design"]) expect(failShapedOwnerAnswer(t)).toBe(false);
  });
});
