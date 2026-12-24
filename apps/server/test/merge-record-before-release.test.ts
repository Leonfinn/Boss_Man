// BOS-4612: a merged ticket is recorded and moved on before its held dependents are released, and the resume path
// finishes a merge whose commit was saved just before a server stop.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, reviewRequests, ticketDependencies, tickets } from "../src/db/schema.js";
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
  const state = { diff: diff as object, mergeCalls: [] as string[] };
  built.runners.connect(reg.runnerId, (c: any) => {
    const reply = (data: unknown) => setTimeout(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data }), 0);
    if (c.type === "workspace.diff") { reply(state.diff); return true; }
    if (c.type === "workspace.carried") { reply({ carried: [] }); return true; }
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
});
