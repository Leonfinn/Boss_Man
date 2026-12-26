// BOS-3889: a priority ticket (urgent, fixesLive or owner-signed-off) sent back by the merge gate only for a clash with main
// keeps its place in the merge line for up to 4 hours: same-files tickets stay held behind it, approved ones whose merge
// check hasn't started wait for it, and when it doesn't come back in time everything is let go with one line to the CEO.
// On 6 Dec BOS-3379 (signed off) lost its place at its clash send-back and same-files work landed ahead, causing its next clash.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkJobs, decisions, ticketDependencies, ticketMessages, tickets } from "../src/db/schema.js";
import { record } from "../src/services/activity.js";
import { APPROVE_MERGE } from "../src/services/decisions.js";
import { lineEvent } from "../src/services/merge-line.js";
import { releaseLeftOverlapHolds } from "../src/services/overlap-hold.js";
import { REMERGE_PENDING_MS, endRemergePending, holdsSameFilesPlace, markRemergePending } from "../src/services/remerge-pending.js";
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
  // BOS-4470: only a real clash holds; here every shared file really clashes (the stand-in runner's trial merge).
  await fakeTrialRunner(db, co.company.id, clashOnSharedFiles(db), built.runners as never);
  return { ...built, db, close, co, dev, other, project };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const FILES = ["apps/server/src/services/funding.ts", "packages/shared/src/owner-controls.ts"];
let n = 100;
const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
  (await ctx.db.insert(tickets).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, title, number: ++n, assigneeAgentId: ctx.dev.id, systemState: "review", diffFiles: FILES, ...over }).returning())[0]!;
const approve = (id: string) => lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "approved", by: "Reviewer" });
const row = async (id: string) => (await ctx.db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
const deps = (blocked: string) => ctx.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, blocked));
const notes = async (id: string) => (await ctx.db.select().from(ticketMessages).where(and(eq(ticketMessages.ticketId, id), eq(ticketMessages.author, "system"))).orderBy(asc(ticketMessages.createdAt))).map((m) => m.text);
const ref = (num: number | null) => `APP-${num}`;
const release = (at: Date) => releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id), () => at);
const later = (ms: number) => new Date(Date.now() + ms);

/** The owner's answered "Approve and merge" card with a commit sign-off (DR-013), as the sign-off card records it. */
const signOff = async (ticketId: string) => {
  const head = "a".repeat(40);
  await ctx.db.insert(decisions).values({
    companyId: ctx.co.company.id,
    kind: "approval",
    question: "Merge it?",
    options: [APPROVE_MERGE, "Send it back"],
    recommendedOption: APPROVE_MERGE,
    tier: "owner",
    status: "answered",
    answer: APPROVE_MERGE,
    answeredAt: new Date(),
    context: { type: "risk_review", ticketId, head, risk: "high", signedOff: { head, risk: "high", at: new Date().toISOString(), by: "owner" } },
  });
};

/** What the merge gate's send-back does (merge-attempt.ts sendBack): out of review ("left"), then the pending mark. */
const sendBack = async (id: string, reason: string) => {
  await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, id));
  await record(ctx.db, { companyId: ctx.co.company.id, ticketId: id, kind: "state", summary: "review -> in_progress" });
  await lineEvent(ctx.db, { id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" });
  return markRemergePending(ctx.db, id, reason);
};

/** A signed-off ticket in the merge line with B held before review behind it. */
async function signedOffAhead() {
  const a = await mk("Gemini funding", { assigneeAgentId: ctx.other.id, risk: "high" });
  await signOff(a.id);
  await approve(a.id);
  const b = await mk("Funding page wording");
  await ctx.scheduler.onTicketReview(b.id, null);
  expect(await row(b.id)).toMatchObject({ systemState: "review", reviewHeldAt: expect.any(Date) });
  return { a, b };
}

describe("a priority ticket sent back only for a clash keeps its place (BOS-3889)", () => {
  it("signed off, sent back for a train clash on main: the sweep keeps B's link, and a new same-files ticket is held behind it", async () => {
    const { a, b } = await signedOffAhead();
    // As on 6 Dec 20:55: a merge-train clash on main (merge-rounds.ts) returns "conflicts", which the gate sends back as "merge conflicts".
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "train_clash", on: "main", with: [], files: ["packages/shared/src/owner-controls.ts"], action: "sent_back" });
    expect(await sendBack(a.id, "merge conflicts")).toBe(true);

    expect(await release(new Date())).toBe(0);
    expect((await deps(b.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    expect(await row(b.id)).toMatchObject({ systemState: "review", reviewHeldAt: expect.any(Date) });

    const c = await mk("Funding source icon");
    await ctx.scheduler.onTicketReview(c.id, null);
    expect(await row(c.id)).toMatchObject({ systemState: "review", reviewHeldAt: expect.any(Date) });
    expect((await deps(c.id)).map((d) => d.blockerTicketId)).toEqual([a.id]);
    const [note] = await notes(c.id);
    expect(note).toContain(`Held before review: this branch's changes clash with ${ref(a.number)} "Gemini funding" in `);
    expect(note).toContain(`${ref(a.number)} is ahead in the merge queue (it was sent back only to fix a clash with main and keeps its place)`);
  });

  it("urgent or fixesLive count too, and a migration journal clash is a clash", async () => {
    const u = await mk("Urgent fix", { urgent: true });
    await approve(u.id);
    expect(await sendBack(u.id, "migration journal")).toBe(true);
    expect(await holdsSameFilesPlace(ctx.db, u.id)).toBe(true);
    const f = await mk("Live fix", { fixesLive: "server freezes", diffFiles: ["apps/server/src/x.ts"] });
    await approve(f.id);
    expect(await sendBack(f.id, "merge conflicts")).toBe(true);
    expect(await holdsSameFilesPlace(ctx.db, f.id)).toBe(true);
  });

  it("not a priority ticket, or sent back for anything but a clash: B is let go as before", async () => {
    const a = await mk("Plain work", { assigneeAgentId: ctx.other.id });
    await approve(a.id);
    const b = await mk("Funding page wording");
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await sendBack(a.id, "merge conflicts")).toBe(false);
    expect(await release(new Date())).toBe(1);
    expect(await deps(b.id)).toEqual([]);

    const s = await signedOffAhead();
    expect(await sendBack(s.a.id, "verify failed")).toBe(false);
    expect(await release(new Date())).toBe(1);
    expect(await deps(s.b.id)).toEqual([]);
  });

  it("4 hours without a return: the CEO gets one line, B is let go with the 'No longer held' note, and nothing repeats", async () => {
    const { a, b } = await signedOffAhead();
    await sendBack(a.id, "merge conflicts");
    const told: string[] = [];
    const tell = async (_c: string, note: string) => void told.push(note);

    const before = later(REMERGE_PENDING_MS - 60_000);
    expect(await endRemergePending(ctx.db, tell, () => before)).toBe(0);
    expect(await release(before)).toBe(0);

    const after = later(REMERGE_PENDING_MS + 60_000);
    expect(await endRemergePending(ctx.db, tell, () => after)).toBe(1);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`${ref(a.number)} "Gemini funding" has not come back to the merge line within 4 hours`);
    expect(await release(after)).toBe(1);
    expect(await deps(b.id)).toEqual([]);
    expect((await row(b.id)).systemState).toBe("review");
    expect((await row(b.id)).needsMainMergedAt).not.toBeNull();
    expect((await notes(b.id)).some((n) => n.includes(`No longer held before review: ${ref(a.number)} left the merge line without merging`))).toBe(true);

    expect(await endRemergePending(ctx.db, tell, () => later(REMERGE_PENDING_MS + 120_000))).toBe(0);
    expect(told).toHaveLength(1);
  });

  it("back in review and approved again: the merge line holds it from there, and the pending mark ends quietly", async () => {
    const { a, b } = await signedOffAhead();
    await sendBack(a.id, "merge conflicts");
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await record(ctx.db, { companyId: ctx.co.company.id, ticketId: a.id, kind: "state", summary: "in_progress -> review" });
    // In review, not yet approved: still keeps its place.
    expect(await release(new Date())).toBe(0);
    await approve(a.id);
    const told: string[] = [];
    expect(await endRemergePending(ctx.db, async (_c, note) => void told.push(note))).toBe(1);
    expect(told).toEqual([]);
    expect(await release(later(REMERGE_PENDING_MS + 60_000))).toBe(0);
    expect(await deps(b.id)).toHaveLength(1);
  });

  it("sent back again by its reviews (not a clash): it no longer keeps its place", async () => {
    const { a, b } = await signedOffAhead();
    await sendBack(a.id, "merge conflicts");
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await record(ctx.db, { companyId: ctx.co.company.id, ticketId: a.id, kind: "state", summary: "review -> in_progress", at: later(1_000) });
    expect(await holdsSameFilesPlace(ctx.db, a.id, later(2_000))).toBe(false);
    const told: string[] = [];
    expect(await endRemergePending(ctx.db, async (_c, note) => void told.push(note), () => later(2_000))).toBe(1);
    expect(told[0]).toContain("left without coming back to the merge line");
    expect(await release(later(2_000))).toBe(1);
    expect(await deps(b.id)).toEqual([]);
  });

  it("approved same-files work whose merge check hasn't started waits for it; work already checking is left alone; the wait ends with the ceiling", async () => {
    const a = await mk("Gemini funding", { assigneeAgentId: ctx.other.id, risk: "high" });
    await signOff(a.id);
    await approve(a.id);
    const d = await mk("Funding docs");
    await approve(d.id);
    const e = await mk("Funding export");
    await approve(e.id);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: e.id, kind: "merge", state: "running", commit: "e".repeat(40), tree: "f".repeat(40) });
    // BOS-4657: its check has passed and it is waiting to push, so a wait now would throw that check away.
    const p = await mk("Funding page");
    await approve(p.id);
    await ctx.db.insert(checkJobs).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: p.id, kind: "merge", state: "passed", commit: "c".repeat(40), tree: "d".repeat(40) });

    await sendBack(a.id, "merge conflicts");
    expect((await deps(d.id)).map((x) => [x.blockerTicketId, x.until])).toEqual([[a.id, "merged"]]);
    expect((await notes(d.id)).at(-1)).toContain(`Waits for ${ref(a.number)} "Gemini funding" to land first`);
    expect(await deps(e.id)).toEqual([]);
    expect(await deps(p.id)).toEqual([]);
    // The sweep never removes it as a same-files hold: it is a yield.
    expect(await release(new Date())).toBe(0);
    expect(await deps(d.id)).toHaveLength(1);

    expect(await endRemergePending(ctx.db, async () => undefined, () => later(REMERGE_PENDING_MS + 60_000))).toBe(1);
    expect(await deps(d.id)).toEqual([]);
    expect((await notes(d.id)).at(-1)).toContain("No longer waits");
  });
});

/** A signed-off A in the line, an approved same-files D, and A sent back for a clash: D gets the yield link. */
async function yieldedBehindClash() {
  const a = await mk("Gemini funding", { assigneeAgentId: ctx.other.id, risk: "high" });
  await signOff(a.id);
  await approve(a.id);
  const d = await mk("Funding docs");
  await approve(d.id);
  await sendBack(a.id, "merge conflicts");
  expect((await deps(d.id)).map((x) => x.blockerTicketId)).toEqual([a.id]);
  return { a, d };
}

describe("a yield link never outlives its reason (BOS-3889, infra review round 1)", () => {
  it("A comes back and is approved, then leaves for another reason: D's link goes with one note", async () => {
    const { a, d } = await yieldedBehindClash();
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await approve(a.id);
    const told: string[] = [];
    const tell = async (_c: string, note: string) => void told.push(note);
    expect(await endRemergePending(ctx.db, tell, () => later(1_000))).toBe(1);
    // Back in the line: the link stands.
    expect(await deps(d.id)).toHaveLength(1);
    // Now its merge check fails: it leaves the line, and nothing keeps its place.
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" }, later(2_000));
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    expect(await endRemergePending(ctx.db, tell, () => later(3_000))).toBe(0);
    expect(await deps(d.id)).toEqual([]);
    expect((await notes(d.id)).at(-1)).toContain(`No longer waits: ${ref(a.number)} "Gemini funding" no longer keeps its place`);
    expect(told).toEqual([]);
  });

  it("a second clash keeps the first clash's link and lets it go when the second mark expires", async () => {
    const { a, d } = await yieldedBehindClash();
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await approve(a.id);
    const tell = async () => undefined;
    expect(await endRemergePending(ctx.db, tell, () => later(1_000))).toBe(1);
    // Clash 2, an hour later.
    const second = later(3_600_000);
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: ctx.co.company.id }, { event: "left", to: "in_progress" }, second);
    expect(await markRemergePending(ctx.db, a.id, "merge conflicts", second)).toBe(true);
    expect(await deps(d.id)).toHaveLength(1);
    expect(await endRemergePending(ctx.db, tell, () => new Date(second.getTime() + REMERGE_PENDING_MS - 60_000))).toBe(0);
    expect(await deps(d.id)).toHaveLength(1);
    expect(await endRemergePending(ctx.db, tell, () => new Date(second.getTime() + REMERGE_PENDING_MS + 60_000))).toBe(1);
    expect(await deps(d.id)).toEqual([]);
  });

  it("the server is down for 10 hours past the send-back: the first sweep still ends the mark, tells the CEO once and lets everything go", async () => {
    const { a, d } = await yieldedBehindClash();
    const b = await mk("Funding page wording");
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await row(b.id)).toMatchObject({ systemState: "review", reviewHeldAt: expect.any(Date) });
    const told: string[] = [];
    const tell = async (_c: string, note: string) => void told.push(note);
    const back = later(10 * 3_600_000);
    expect(await endRemergePending(ctx.db, tell, () => back)).toBe(1);
    expect(told).toHaveLength(1);
    expect(await deps(d.id)).toEqual([]);
    // B's hold behind A goes; its hold behind D (approved, in the line, same files) rightly stays.
    expect(await release(back)).toBe(1);
    expect((await deps(b.id)).map((x) => x.blockerTicketId)).toEqual([d.id]);
    expect(await endRemergePending(ctx.db, tell, () => later(10 * 3_600_000 + 60_000))).toBe(0);
    expect(told).toHaveLength(1);
    void a;
  });
});

describe("a restart partway through the wait (BOS-3889, BOS-3955)", () => {
  it("a fresh app and freshly loaded modules on the same db keep B's and D's links, expire at 4 h and tell the CEO once", async () => {
    const { a, d } = await yieldedBehindClash();
    const b = await mk("Funding page wording");
    await ctx.scheduler.onTicketReview(b.id, null);
    expect(await row(b.id)).toMatchObject({ systemState: "review", reviewHeldAt: expect.any(Date) });
    const told: string[] = [];
    const tell = async (_c: string, note: string) => void told.push(note);
    expect(await endRemergePending(ctx.db, tell, () => later(3_600_000))).toBe(0);

    // The restart: the old app goes, a new one is built on the same database, and the services are loaded again, so
    // nothing held in memory survives.
    await ctx.app.close();
    const rebuilt = await buildApp({ db: ctx.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    ctx = { ...ctx, ...rebuilt, db: ctx.db };
    await fakeTrialRunner(ctx.db, ctx.co.company.id, clashOnSharedFiles(ctx.db), rebuilt.runners as never);
    vi.resetModules();
    const fresh = (await import("../src/services/remerge-pending.js")) as typeof import("../src/services/remerge-pending.js");
    const freshHold = (await import("../src/services/overlap-hold.js")) as typeof import("../src/services/overlap-hold.js");
    const sweep = async (at: Date) => {
      const ended = await fresh.endRemergePending(ctx.db, tell, () => at);
      const released = await freshHold.releaseLeftOverlapHolds(ctx.db, (id) => ctx.scheduler.releaseIfUnblocked(id), () => at);
      return { ended, released };
    };

    expect(await sweep(later(2 * 3_600_000))).toEqual({ ended: 0, released: 0 });
    // B is held behind A and behind D (approved, in the line, same files); only the hold behind A is this ticket's.
    const blockersOfB = async () => (await deps(b.id)).map((x) => x.blockerTicketId).sort();
    expect(await blockersOfB()).toEqual([a.id, d.id].sort());
    expect((await deps(d.id)).map((x) => x.blockerTicketId)).toEqual([a.id]);
    expect(await fresh.holdsSameFilesPlace(ctx.db, a.id, later(REMERGE_PENDING_MS - 60_000))).toBe(true);

    expect(await sweep(later(REMERGE_PENDING_MS + 60_000))).toEqual({ ended: 1, released: 1 });
    expect(await blockersOfB()).toEqual([d.id]);
    expect(await deps(d.id)).toEqual([]);
    expect(await sweep(later(REMERGE_PENDING_MS + 120_000))).toEqual({ ended: 0, released: 0 });
    expect(told).toHaveLength(1);
  });
});
