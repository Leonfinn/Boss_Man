// BOS-4612: a merged ticket is recorded and moved on before its held dependents are released, and the resume path
// finishes a merge whose commit was saved just before a server stop.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, branchClashes, reviewRequests, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { lineEvent } from "../src/services/merge-line.js";

const FILES = ["apps/web/src/styles.css", "apps/web/src/pages/Board.tsx"];
const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const DIFF = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: FILES.map((path) => ({ path, added: 1, removed: 0 })), diff: "diff", truncated: false };
const LANDED = { baseCommit: HEAD, head: HEAD, commits: [], files: [], diff: "", truncated: false, mergedInto: { commit: MERGE, files: FILES } };

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup(diff: object = DIFF) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "GET" | "PATCH", url: string, payload?: object) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const dev = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const other = (await req("POST", `/api/companies/${co.company.id}/agents`, { name: "Other" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${co.company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${co.company.id}/runner`)).json() as { runnerId: string };
  const state = { diff: diff as object, mergeCalls: [] as string[], carried: [] as Array<{ ticketId: string; branch: string; contained?: boolean }> };
  built.runners.connect(reg.runnerId, (c: any) => {
    const reply = (data: unknown) => setTimeout(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data }), 0);
    if (c.type === "workspace.diff") { reply(state.diff); return true; }
    if (c.type === "workspace.carried") { reply({ carried: state.carried }); return true; }
    if (c.type === "workspace.merge") {
      state.mergeCalls.push(c.phase ?? "plain");
      reply(c.phase === "prepare" ? { status: "prepared" } : { status: "merged", commit: MERGE });
      return true;
    }
    if (c.type === "workspace.trialMerge") {
      void db.select({ id: tickets.id, files: tickets.diffFiles }).from(tickets).then((rows) => {
        const filesOf = new Map(rows.map((r) => [r.id, r.files ?? []]));
        reply({
          done: true,
          fetched: c.fetch,
          items: c.items.map((i: any) => ({
            ticketId: i.ticketId,
            head: HEAD,
            mainClash: [],
            ahead: i.ahead.map((a: any) => {
              const shared = (filesOf.get(i.ticketId) ?? []).filter((f: string) => (filesOf.get(a.ticketId) ?? []).includes(f));
              return shared.length ? { ticketId: a.ticketId, result: "clash", files: shared } : { ticketId: a.ticketId, result: "clean", files: [] };
            }),
          })),
        });
      });
      return true;
    }
    return true;
  }, ["carried-check", "trial-merge"]);
  const mk = async (title: string, over: Partial<typeof tickets.$inferInsert> = {}) =>
    (await db.insert(tickets).values({ companyId: co.company.id, projectId: project.id, title, assigneeAgentId: dev.id, systemState: "review", ...over }).returning())[0]!;
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const lineRows = (id: string) => db.select({ at: activity.at, detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line")));
  const approved = async (t: { id: string; companyId: string }) =>
    lineEvent(db, { id: t.id, companyId: t.companyId }, { event: "approved", by: "Reviewer" });
  const mergedRows = async (id: string) => (await lineRows(id)).filter((r) => (r.detail as { event?: string }).event === "merged");
  const merged = async (id: string) => (await mergedRows(id)).length > 0;
  return { ...built, db, close, co, dev, other, project, state, req, mk, row, approved, merged, mergedRows };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

async function mergeReady(title: string, over: Partial<typeof tickets.$inferInsert> = {}) {
  const a = await ctx.mk(title, { diffFiles: FILES, assigneeAgentId: ctx.other.id, risk: "low", ...over });
  await ctx.db.insert(reviewRequests).values({ ticketId: a.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000), head: HEAD });
  if (!over.branch) await ctx.db.update(tickets).set({ branch: `bossman/${a.id}` }).where(eq(tickets.id, a.id));
  await ctx.approved(a);
  return a;
}

/** Makes the first release call for each of `ids` wait at a gate; restore() puts the real release back. */
function pauseReleases(ids: string[]) {
  const orig = ctx.scheduler.releaseIfUnblocked.bind(ctx.scheduler);
  const pending = new Set(ids);
  let enteredResolve!: () => void;
  const entered = new Promise<void>((r) => (enteredResolve = r));
  let releaseResolve!: () => void;
  const gate = new Promise<void>((r) => (releaseResolve = r));
  (ctx.scheduler as unknown as { releaseIfUnblocked: typeof orig }).releaseIfUnblocked = async (id: string, runId?: string | null) => {
    if (pending.delete(id)) {
      enteredResolve();
      await gate;
    }
    return orig(id, runId);
  };
  return { entered, release: () => releaseResolve(), restore: () => { (ctx.scheduler as unknown as { releaseIfUnblocked: typeof orig }).releaseIfUnblocked = orig; } };
}

describe("BOS-4612: record the merge before releasing held tickets", () => {
  it("writes the merged row and moves the ticket on before a held ticket's release finishes", async () => {
    const a = await ctx.mk("Merging ticket", { diffFiles: FILES, assigneeAgentId: ctx.other.id, risk: "low" });
    await ctx.db.insert(reviewRequests).values({ ticketId: a.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(), head: HEAD });
    await ctx.db.update(tickets).set({ branch: `bossman/${a.id}` }).where(eq(tickets.id, a.id));
    await ctx.approved(a);
    const b = await ctx.mk("Held ticket", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await ctx.row(b.id)).reviewHeldAt).not.toBeNull();

    // Hold B's release open until we have checked A's merge record and state.
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseGate = resolve));
    let enteredGate!: () => void;
    const entered = new Promise<void>((resolve) => (enteredGate = resolve));
    const origDiff = ctx.review.diff.bind(ctx.review);
    (ctx.review as unknown as { diff: typeof origDiff }).diff = async (id: string) => {
      if (id === b.id) {
        enteredGate();
        await gate;
      }
      return origDiff(id);
    };

    const landing = ctx.review.land(a.id, "test");
    await entered;
    const during = await ctx.row(a.id);
    expect(during.systemState).toBe("done");
    expect(during.mergeCommit).toBe(MERGE);
    expect(await ctx.merged(a.id)).toBe(true);

    releaseGate();
    expect((await landing).outcome).toBe("merged");
    // The held ticket was released once the merge went through.
    expect((await ctx.row(b.id)).reviewHeldAt).toBeNull();
  });

  it("with an after-merge check, records the merge and moves the ticket to Watching before release", async () => {
    const a = await ctx.mk("Merging ticket with a live check", {
      diffFiles: FILES,
      assigneeAgentId: ctx.other.id,
      risk: "low",
      acceptanceCriteria: [{ text: "A live reading shows the new banner", after: "merge" }],
    });
    await ctx.db.insert(reviewRequests).values({ ticketId: a.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(), head: HEAD });
    await ctx.db.update(tickets).set({ branch: `bossman/${a.id}` }).where(eq(tickets.id, a.id));
    await ctx.approved(a);
    const b = await ctx.mk("Held ticket", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(b.id, null);

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseGate = resolve));
    let enteredGate!: () => void;
    const entered = new Promise<void>((resolve) => (enteredGate = resolve));
    const origDiff = ctx.review.diff.bind(ctx.review);
    (ctx.review as unknown as { diff: typeof origDiff }).diff = async (id: string) => {
      if (id === b.id) {
        enteredGate();
        await gate;
      }
      return origDiff(id);
    };

    const landing = ctx.review.land(a.id, "test");
    await entered;
    expect((await ctx.row(a.id)).systemState).toBe("watching");
    expect(await ctx.merged(a.id)).toBe(true);
    releaseGate();
    expect((await landing).outcome).toBe("merged");
    expect((await ctx.row(b.id)).reviewHeldAt).toBeNull();
  });

  it("a server stop after the merge commit was saved but before the waiting tickets were released is completed by the resume path", async () => {
    ctx.state.diff = LANDED;
    const a = await ctx.mk("Interrupted merge", { assigneeAgentId: ctx.other.id, risk: "low", branch: "bossman/interrupted", diffFiles: FILES });
    await ctx.db.insert(reviewRequests).values({ ticketId: a.id, kind: "code", reviewerAgentId: ctx.other.id, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000), head: HEAD });
    await ctx.approved(a);
    // A waiting ticket on the merge, and one held before review behind the same files.
    const blocked = await ctx.mk("Waiting on the merge", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: blocked.id, blockerTicketId: a.id, until: "merged" });
    const held = await ctx.mk("Held behind the merge", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(held.id, null);
    expect((await ctx.row(held.id)).reviewHeldAt).not.toBeNull();

    // Simulate a server stop after the merge commit was saved and before any release ran.
    await ctx.db.update(tickets).set({ mergeCommit: MERGE, mergedAt: new Date() }).where(eq(tickets.id, a.id));
    expect(await ctx.merged(a.id)).toBe(false);

    const resumed = await ctx.sweeps.resumeMergesOnPromotion(new Date());
    expect(resumed.started).toBe(1);
    await vi.waitFor(
      async () => {
        expect((await ctx.row(a.id)).systemState).toBe("done");
        expect((await ctx.row(blocked.id)).systemState).toBe("ready");
        expect((await ctx.row(held.id)).reviewHeldAt).toBeNull();
      },
      { timeout: 10_000 },
    );
    expect((await ctx.row(a.id)).mergeCommit).toBe(MERGE);
    // Recorded once, and found on main: no second merge or push (a release's read-only "prepare" try is not a merge).
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
    expect(ctx.state.mergeCalls.filter((phase) => phase !== "prepare")).toEqual([]);
  });

  const events = async (id: string) =>
    (await ctx.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line"))).orderBy(asc(activity.at))).map((r) => (r.detail as { event: string }).event);

  it("a server stop after the merged row was written but before the ticket left review records the merge once, for a ticket and its rider", async () => {
    // Both stopped in the same place: merge commit saved, merged row written, still in review.
    const a = await mergeReady("Stopped after its merged row");
    const rider = await mergeReady("Rider stopped after its merged row", { assigneeAgentId: ctx.dev.id });
    const blocked = await ctx.mk("Waiting on both", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values([a, rider].map((t) => ({ blockedTicketId: blocked.id, blockerTicketId: t.id, until: "merged" as const })));
    for (const t of [a, rider]) {
      await ctx.db.update(tickets).set({ mergeCommit: MERGE, mergedAt: new Date() }).where(eq(tickets.id, t.id));
      await lineEvent(ctx.db, t, { event: "merged", commit: MERGE });
    }
    ctx.state.diff = LANDED;

    expect((await ctx.sweeps.resumeMergesOnPromotion(new Date())).started).toBe(2);
    await vi.waitFor(
      async () => {
        expect((await ctx.row(a.id)).systemState).toBe("done");
        expect((await ctx.row(rider.id)).systemState).toBe("done");
        expect((await ctx.row(blocked.id)).systemState).toBe("ready");
      },
      { timeout: 10_000 },
    );
    // No second merged row, and no attempt left after the first.
    expect(await events(a.id)).toEqual(["approved", "merged"]);
    expect(await events(rider.id)).toEqual(["approved", "merged"]);
    expect(ctx.state.mergeCalls.filter((phase) => phase !== "prepare")).toEqual([]);
  });

  it("the release window is read before the merged row is written, so the row and the move out of review sit together", async () => {
    const files = [...FILES, "CHANGELOG.md"];
    ctx.state.diff = { ...DIFF, files: files.map((path) => ({ path, added: 1, removed: 0 })) };
    const a = await mergeReady("Merging changelog", { diffFiles: files });
    const rowsAtRead: number[] = [];
    (ctx.releaseWindow as unknown as { run: () => Promise<unknown> }).run = async () => {
      rowsAtRead.push((await ctx.mergedRows(a.id)).length);
      return { checked: 1, opened: 0, closed: 0 };
    };
    expect((await ctx.review.land(a.id, "test")).outcome).toBe("merged");
    expect(rowsAtRead).toEqual([0]);
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
  });

  it("a ticket reopened after its merge has its second merge recorded in full", async () => {
    const a = await mergeReady("Merged, then reopened");
    await lineEvent(ctx.db, a, { event: "merged", commit: MERGE });
    await ctx.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a.id));
    await ctx.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, a, { event: "attempt", by: "test" });
    await lineEvent(ctx.db, a, { event: "merged", commit: "d".repeat(40) });
    expect(await events(a.id)).toEqual(["approved", "merged", "attempt", "merged"]);
  });

  it("reads the release window before a held ticket's release starts (BOS-3211)", async () => {
    // The landing saves the branch's own file list on the ticket, so the changelog has to be in the diff itself.
    const files = [...FILES, "CHANGELOG.md"];
    ctx.state.diff = { ...DIFF, files: files.map((path) => ({ path, added: 1, removed: 0 })) };
    const a = await mergeReady("Merging changelog", { diffFiles: files });
    const b = await ctx.mk("Waiting on the merge", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: a.id, until: "merged" });
    const order: string[] = [];
    const origRun = ctx.releaseWindow.run.bind(ctx.releaseWindow);
    (ctx.releaseWindow as unknown as { run: typeof origRun }).run = async () => {
      order.push("window");
      return { checked: 1, opened: 0, closed: 0 };
    };
    const gate = pauseReleases([b.id]);
    const landing = ctx.review.land(a.id, "test");
    await gate.entered;
    expect(order).toEqual(["window"]);
    gate.release();
    expect((await landing).outcome).toBe("merged");
    expect(order).toEqual(["window"]);
  });

  it("records a rider's merge and moves it on before the primary ticket's releases finish", async () => {
    const a = await mergeReady("Merging ticket carrying a rider");
    const rider = await mergeReady("Rider work", { assigneeAgentId: ctx.dev.id });
    ctx.state.carried = [{ ticketId: rider.id, branch: `bossman/${rider.id}`, contained: true }];
    const blocked = await ctx.mk("Waiting on the primary", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: blocked.id, blockerTicketId: a.id, until: "merged" });
    const gate = pauseReleases([blocked.id]);
    const landing = ctx.review.land(a.id, "test");
    await gate.entered;
    expect((await ctx.row(a.id)).systemState).toBe("done");
    expect(await ctx.merged(a.id)).toBe(true);
    expect((await ctx.row(rider.id)).systemState).toBe("done");
    expect((await ctx.row(rider.id)).mergeCommit).toBe(MERGE);
    expect(await ctx.merged(rider.id)).toBe(true);
    gate.release();
    expect((await landing).outcome).toBe("merged");
    expect((await ctx.row(blocked.id)).systemState).toBe("ready");
  });

  it("a failed release does not fail the landing or stop the other releases", async () => {
    const a = await mergeReady("Merging with two dependents");
    const first = await ctx.mk("Waiting one", { systemState: "blocked" });
    const second = await ctx.mk("Waiting two", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values([
      { blockedTicketId: first.id, blockerTicketId: a.id, until: "merged" },
      { blockedTicketId: second.id, blockerTicketId: a.id, until: "merged" },
    ]);
    const orig = ctx.scheduler.releaseIfUnblocked.bind(ctx.scheduler);
    (ctx.scheduler as unknown as { releaseIfUnblocked: typeof orig }).releaseIfUnblocked = async (id: string, runId?: string | null) => {
      if (id === first.id) throw new Error("release failed");
      return orig(id, runId);
    };
    const landing = await ctx.review.land(a.id, "test");
    expect(landing.outcome).toBe("merged");
    expect((await ctx.row(a.id)).systemState).toBe("done");
    expect(await ctx.merged(a.id)).toBe(true);
    expect((await ctx.row(second.id)).systemState).toBe("ready");
    expect((await ctx.row(first.id)).systemState).toBe("blocked");
    expect(await ctx.db.select().from(activity).where(and(eq(activity.ticketId, a.id), eq(activity.kind, "merge_failed")))).toEqual([]);
  });

  it("a stop mid-release after the Done move: the sweeps release every waiting ticket, with one merged row and no second merge", async () => {
    const a = await mergeReady("Merging and stopping during release");
    const blocked = await ctx.mk("Waiting on the merge", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: blocked.id, blockerTicketId: a.id, until: "merged" });
    const held = await ctx.mk("Held behind the merge", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(held.id, null);
    expect((await ctx.row(held.id)).reviewHeldAt).not.toBeNull();
    await ctx.db.insert(branchClashes).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: a.id, otherTicketId: blocked.id, files: FILES, foundAt: new Date() });
    const gate = pauseReleases([blocked.id, held.id]);
    const landing = ctx.review.land(a.id, "test");
    await gate.entered;
    // The state a stop leaves behind: Done with its merged row, clashes cleared, waiting tickets not yet released.
    expect((await ctx.row(a.id)).systemState).toBe("done");
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
    expect((await ctx.db.select().from(branchClashes).where(eq(branchClashes.ticketId, a.id)))[0]!.clearedAt).not.toBeNull();
    expect((await ctx.row(blocked.id)).systemState).toBe("blocked");
    expect((await ctx.row(held.id)).reviewHeldAt).not.toBeNull();
    gate.restore();
    await ctx.sweeps.run();
    expect((await ctx.row(blocked.id)).systemState).toBe("ready");
    expect((await ctx.row(held.id)).reviewHeldAt).toBeNull();
    gate.release();
    expect((await landing).outcome).toBe("merged");
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
    // The landing's own merge, and no second one.
    expect(ctx.state.mergeCalls.filter((phase) => phase !== "prepare")).toEqual(["plain"]);
  });

  it("a stop mid-release after the Watching move: the assignee is told first, and the sweeps release every waiting ticket", async () => {
    const a = await mergeReady("Merging with a live check and a stop", { acceptanceCriteria: [{ text: "A live reading shows the new banner", after: "merge" }] });
    const blocked = await ctx.mk("Waiting on the merge", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: blocked.id, blockerTicketId: a.id, until: "merged" });
    const held = await ctx.mk("Held behind the merge", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(held.id, null);
    await ctx.db.insert(branchClashes).values({ companyId: ctx.co.company.id, projectId: ctx.project.id, ticketId: a.id, otherTicketId: blocked.id, files: FILES, foundAt: new Date() });
    const gate = pauseReleases([blocked.id, held.id]);
    const landing = ctx.review.land(a.id, "test");
    await gate.entered;
    expect((await ctx.row(a.id)).systemState).toBe("watching");
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
    const told = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, a.id), eq(wakes.agentId, ctx.other.id), eq(wakes.reason, "after merge")));
    expect(told).toHaveLength(1);
    expect((await ctx.db.select().from(branchClashes).where(eq(branchClashes.ticketId, a.id)))[0]!.clearedAt).not.toBeNull();
    expect((await ctx.row(blocked.id)).systemState).toBe("blocked");
    expect((await ctx.row(held.id)).reviewHeldAt).not.toBeNull();
    gate.restore();
    await ctx.sweeps.run();
    expect((await ctx.row(blocked.id)).systemState).toBe("ready");
    expect((await ctx.row(held.id)).reviewHeldAt).toBeNull();
    gate.release();
    expect((await landing).outcome).toBe("merged");
    expect(await ctx.mergedRows(a.id)).toHaveLength(1);
    // The landing's own merge, and no second one.
    expect(ctx.state.mergeCalls.filter((phase) => phase !== "prepare")).toEqual(["plain"]);
  });

  it("onTicketDone posts the same-files lift line once for a merged ticket's held dependent (BOS-3663)", async () => {
    const a = await mergeReady("Merged ahead");
    const b = await ctx.mk("Held behind it", { diffFiles: FILES, risk: "low" });
    await ctx.scheduler.onTicketReview(b.id, null);
    expect((await ctx.row(b.id)).reviewHeldAt).not.toBeNull();
    await ctx.db.update(tickets).set({ mergeCommit: MERGE, mergedAt: new Date() }).where(eq(tickets.id, a.id));
    await lineEvent(ctx.db, { id: a.id, companyId: a.companyId }, { event: "merged", commit: MERGE });
    await ctx.db.update(tickets).set({ systemState: "done", outcome: "completed" }).where(eq(tickets.id, a.id));
    await ctx.scheduler.onTicketDone(a.id);
    const lifts = () => ctx.db.select().from(activity).where(and(eq(activity.ticketId, b.id), eq(activity.kind, "overlap_hold_lift")));
    expect(await lifts()).toHaveLength(1);
    const notes = await ctx.db.select().from(ticketMessages).where(and(eq(ticketMessages.ticketId, b.id), eq(ticketMessages.author, "system")));
    expect(notes.some((m) => m.text.startsWith("No longer held before review:"))).toBe(true);
    await ctx.scheduler.onTicketDone(a.id);
    expect(await lifts()).toHaveLength(1);
  });

  it("an until-done link behind a merged ticket that is already Done is woken once, not twice (BOS-3480)", async () => {
    const a = await mergeReady("Merging before a done-link ticket");
    const w = await ctx.mk("Waits until done", { systemState: "blocked" });
    await ctx.db.insert(ticketDependencies).values({ blockedTicketId: w.id, blockerTicketId: a.id, until: "done" });
    expect((await ctx.review.land(a.id, "test")).outcome).toBe("merged");
    expect((await ctx.row(w.id)).systemState).toBe("ready");
    const unblocked = await ctx.db.select().from(wakes).where(and(eq(wakes.ticketId, w.id), eq(wakes.reason, "unblocked")));
    expect(unblocked).toHaveLength(1);
  });
});
