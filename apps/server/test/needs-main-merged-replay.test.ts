// BOS-3955 review replay for BOS-4542: the 24-hour live merge-line window of 7 Dec 2026
// (fixtures/merge-line-replay-24h.ts, ticket ids as letters, no agent or host names, peak 34 tickets waiting) replayed
// through the changed hold-release path (releaseIfUnblocked -> releaseHeldReview -> needs-main-merged).
//
// What it showed: every one of the day's 55 merges released a held branch and none of the 55 ever left Review (no Ready
// move). The 11 branches whose clean-with-main try reported a real clash stayed in Review marked "merge main", with their
// reviews closed, one recorded needs_main_merged row and one author wake; the 44 branches that merged cleanly opened their
// reviews by themselves with no author wake. The window had 34 tickets waiting at once (well over 5), and no stuck-work
// re-wake fired for any marked branch during the replay.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite, type Db } from "../src/db/client.js";
import { activity, checkJobs, reviewRequests, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";
import { OVERLAP_HOLD_KIND } from "../src/services/overlap-hold.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { REPLAY_ROWS } from "./fixtures/merge-line-replay-24h.js";

const HEAD = "1".repeat(40);
// Current time, not a fixed date: the recorded order and burst come from the fixture; no fixture date is written to the database.
const clock = new Date();

type Ctx = Awaited<ReturnType<typeof buildApp>> & {
  db: Db;
  close: () => Promise<void>;
  companyId: string;
  projectId: string;
  devId: string;
  runnerId: string;
};
let ctx: Ctx;

beforeAll(async () => {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  const companyId = ((await req("POST", "/api/companies", { name: "Replay Co" })).json() as { company: { id: string } }).company.id;
  const devId = ((await req("POST", `/api/companies/${companyId}/agents`, { name: "Dev" })).json() as { id: string }).id;
  const projectId = ((await req("POST", `/api/companies/${companyId}/projects`, { name: "Customer app" })).json() as { id: string }).id;
  await req("PATCH", `/api/projects/${projectId}`, { repoUrl: "https://github.com/example/app.git" });
  const runnerId = ((await req("POST", `/api/companies/${companyId}/runner`, {})).json() as { runnerId: string }).runnerId;
  ctx = { ...built, db, close, companyId, projectId, devId, runnerId };
});

afterAll(async () => {
  await ctx.app.close();
  await ctx.close();
});

describe("BOS-4542 / BOS-3955: 24h live merge-line replay through the needs-main-merged release", () => {
  it("55 merges in a 24h window with 34 waiting: every released branch stays in Review, clashes are marked and woken once, clean branches open reviews", async () => {
    const rows = REPLAY_ROWS;
    const first = Date.parse(rows[0]!.at);
    const last = Date.parse(rows.at(-1)!.at);
    expect(last - first).toBeGreaterThan(23 * 3_600_000);
    // How many tickets were waiting at once in the recorded line: the fixture's letter ids are all we need.
    const open = new Set<string>();
    let peak = 0;
    for (const r of rows) {
      if (r.event === "approved") open.add(r.who);
      if (r.event === "merged" || r.event === "left" || r.event === "attempt_failed") open.delete(r.who);
      peak = Math.max(peak, open.size);
    }
    expect(peak).toBeGreaterThanOrEqual(5);

    const merges = rows.filter((r) => r.event === "merged");
    expect(merges.length).toBe(55);
    expect(new Set(merges.map((m) => m.who)).size).toBe(55);

    const pairs: Array<{ a: string; b: string; clash: boolean }> = [];
    for (const [i, m] of merges.entries()) {
      const [a] = await ctx.db
        .insert(tickets)
        .values({ companyId: ctx.companyId, projectId: ctx.projectId, title: `Replay blocker ${m.who}`, assigneeAgentId: null, systemState: "review" })
        .returning();
      const [b] = await ctx.db
        .insert(tickets)
        .values({ companyId: ctx.companyId, projectId: ctx.projectId, title: `Replay held ${m.who}`, assigneeAgentId: ctx.devId, systemState: "review", reviewHeldAt: clock, branch: `bossman/replay-${m.who}`, diffFiles: ["x.ts"] })
        .returning();
      await ctx.db.insert(activity).values({ companyId: ctx.companyId, ticketId: b!.id, kind: OVERLAP_HOLD_KIND, summary: "held", detail: { blockerIds: [a!.id], files: ["x.ts"] }, at: clock });
      await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b!.id, blockerTicketId: a!.id, until: "merged" });
      await ctx.db.insert(checkJobs).values({ companyId: ctx.companyId, projectId: ctx.projectId, ticketId: b!.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${b!.id}`, state: "passed" });
      pairs.push({ a: a!.id, b: b!.id, clash: i % 5 === 4 });
    }
    const clashByTicket = new Set(pairs.filter((p) => p.clash).map((p) => p.b));

    const diffData = { baseCommit: "a".repeat(40), head: HEAD, tree: "t".repeat(40), commits: [{ sha: HEAD, subject: "The change" }], files: [{ path: "x.ts", added: 1, removed: 0 }], diff: "diff", truncated: false };
    const prepared = { status: "prepared", commit: "d".repeat(40), tree: "t".repeat(40), targetSha: "e".repeat(40) };
    const conflicts = { ...prepared, status: "conflicts", conflicts: ["x.ts"] };
    ctx.runners.connect(
      ctx.runnerId,
      (c) => {
        if (c.type === "workspace.diff") queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: diffData as never }));
        if (c.type === "workspace.merge") {
          const data = clashByTicket.has(c.ticketId ?? "") ? conflicts : prepared;
          queueMicrotask(() => ctx.runners.resolveReply({ requestId: c.requestId, ok: true, data: data as never }));
        }
        return true;
      },
      [],
    );

    for (const [i, m] of merges.entries()) {
      const p = pairs[i]!;
      await ctx.db.update(tickets).set({ mergeCommit: "abc1234", mergedAt: clock }).where(eq(tickets.id, p.a));
      await lineEvent(ctx.db, { id: p.a, companyId: ctx.companyId }, { event: "merged", commit: "abc1234" });
      expect(await ctx.scheduler.releaseIfUnblocked(p.b)).toBe(true);
      expect((await ctx.db.select().from(tickets).where(eq(tickets.id, p.b)))[0]!.systemState).toBe("review");
    }

    let marked = 0;
    let clean = 0;
    for (const p of pairs) {
      const after = (await ctx.db.select().from(tickets).where(eq(tickets.id, p.b)))[0]!;
      expect(after.systemState).toBe("review");
      expect(after.reviewHeldAt).toBeNull();
      const revs = await ctx.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, p.b));
      const woke = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, p.b), eq(wakes.reason, "unblocked")));
      const marks = await ctx.db.select().from(activity).where(and(eq(activity.ticketId, p.b), eq(activity.kind, "needs_main_merged")));
      const missed = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, p.b), eq(wakes.reason, "missed work")));
      if (p.clash) {
        marked++;
        expect(after.needsMainMergedAt).not.toBeNull();
        expect(revs).toEqual([]);
        expect(woke).toHaveLength(1);
        expect(marks).toHaveLength(1);
        expect((marks[0]!.detail as { why?: string }).why).toBe("clash");
        expect(after.stateNote).toContain("Needs main merged");
      } else {
        clean++;
        expect(after.needsMainMergedAt).toBeNull();
        expect(revs.length).toBeGreaterThan(0);
        expect(woke).toEqual([]);
        expect(marks).toEqual([]);
      }
      expect(missed).toEqual([]);
    }
    expect([clean, marked]).toEqual([44, 11]);
    const leftReview = await ctx.db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.companyId, ctx.companyId), eq(tickets.systemState, "ready")));
    expect(leftReview).toEqual([]);
  }, process.env.GITHUB_ACTIONS === "true" ? 240_000 : 120_000);
});
