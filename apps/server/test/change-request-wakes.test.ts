// BOS-4580: an older queued "unblocked" wake must not overtake a reviewer's request for changes, and a move to review
// on the same head the changes were requested on is refused once unless the author says why no code change is needed.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, reviewRequests, runs, runners, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { CHANGES_ANSWERED_IN_WORDS_KIND } from "../src/services/review-change-requests.js";
import { OVERLAP_DECLINED_KIND } from "../src/services/overlap-return.js";

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const DIFF = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "x", added: 1, removed: 0 }], diff: "diff --git a/x b/x", truncated: false };
const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const MIN = 60_000;

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
let branchHead = HEAD;
let T0 = Date.now();
let now = new Date(T0);

afterEach(async () => {
  branchHead = HEAD;
  now = new Date(T0);
  await Promise.all((ctx?.clients ?? []).map((c) => c.close().catch(() => undefined)));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => now });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const [senior] = await db.insert(agents).values({ companyId: company.id, name: "Sam", role: "worker", agentKind: "claude", title: "Senior Developer", template: "senior-dev" }).returning();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/Leonfinn/customer-app.git" });
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  const connectRunner = (target: typeof built) => {
    target.runners.connect(
      reg.runnerId,
      (c) => {
        sent.push(c);
        const ok = (data: unknown) => queueMicrotask(() => target.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
        if (c.type === "workspace.diff") ok({ ...DIFF, head: branchHead, commits: [{ sha: branchHead, subject: "Work" }] });
        if (c.type === "workspace.head") ok({ head: branchHead });
        if (c.type === "workspace.file") ok({ path: c.path, content: "#!/bin/sh\n", truncated: false });
        if (c.type === "workspace.covers") ok({ covers: false, reason: "", newCommits: 0, handMerges: 0 });
        if (c.type === "workspace.verify") ok({ ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 1 });
        if (c.type === "workspace.merge") ok({ status: "merged", commit: "c".repeat(40) });
        if (c.type === "workspace.migrations") ok({ needed: false, reason: "No other branch uses this ticket's migration numbers." });
        return true;
      },
      ["signoff-covers", "branch-head"],
    );
  };
  connectRunner(built);
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "test", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const mkTicket = async () => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    return t;
  };
  /** A ticket with one open code review, then the reviewer asks for changes (which sends it back to in progress). */
  const changesRequested = async (summary = "Escape the filter.") => {
    const t = await mkTicket();
    await db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    await built.scheduler.onTicketReview(t.id, worker.id);
    const open = (await db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.status, "pending"))))[0]!;
    expect(open.reviewerAgentId).toBe(senior!.id);
    await db.delete(wakes);
    const res = await built.review.submit(t.id, { verdict: "changes_requested", summary, reviewer: "Sam", reviewerAgentId: senior!.id });
    expect(res.outcome).toBe("sent_back");
    expect((await row(t.id)).systemState).toBe("in_progress");
    return t;
  };
  return { ...built, db, close, req, mcp, worker, senior: senior!, runnerRow, sent, row, mkTicket, changesRequested, clients, connectRunner };
}
beforeEach(async () => {
  T0 = Date.now();
  now = new Date(T0);
  ctx = await setup();
});

describe("BOS-4580: an older unblocked wake does not overtake a request for changes", () => {
  it("drops the queued unblocked wake when a reviewer asks for changes, so one run opens with the requested changes", async () => {
    const c = ctx!;
    const t = await c.mkTicket();
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    await c.scheduler.onTicketReview(t.id, c.worker.id);
    const open = (await c.db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.status, "pending"))))[0]!;
    await c.db.delete(wakes);
    now = new Date(T0);
    await c.scheduler.notify(c.worker.id, { ticketId: t.id, reason: "unblocked", note: "Boss Man put it back in review itself. You need to do nothing." });
    now = new Date(T0 + 12 * MIN);
    await c.review.submit(t.id, { verdict: "changes_requested", summary: "Escape the filter.", reviewer: "Sam", reviewerAgentId: open.reviewerAgentId! });
    // A later concurrency pause would age both wakes to equal rank: on main the older unblocked wake would start first.
    now = new Date(T0 + 164 * MIN);
    await c.scheduler.tick();
    const starts = c.sent.filter((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start");
    expect(starts).toHaveLength(1);
    const [run] = await c.db.select().from(runs).where(eq(runs.id, starts[0]!.runId));
    expect(run).toMatchObject({ agentId: c.worker.id, ticketId: t.id, origin: "review" });
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.runId, starts[0]!.runId));
    expect(wake!.reason).toBe("review");
    expect(wake!.note).toContain("Escape the filter.");
    const old = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "unblocked")));
    expect(old.map((w) => w.status)).toEqual(["dropped"]);
  });
});

describe("BOS-4580: hold releases leave an unanswered request for changes in charge", () => {
  it("sends a held Review ticket to Ready, records why, and wakes its author with the open request", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    await c.db.update(tickets).set({ systemState: "review", reviewHeldAt: now, stateNote: "Held before review: waits for BOS-1 to merge (same files)." }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);
    expect(await c.scheduler.releaseIfUnblocked(t.id)).toBe(true);
    const after = await c.row(t.id);
    expect(after.systemState).toBe("ready");
    expect(after.reviewHeldAt).toBeNull();
    const woke = await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
    expect(woke).toHaveLength(1);
    expect(woke[0]!.reason).toBe("unblocked");
    expect(woke[0]!.note ?? "").toContain("Before anything else, a reviewer asked for changes on this ticket and the request is still unanswered:");
    expect(woke[0]!.note ?? "").toContain("Escape the filter.");
    const declined = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    expect(declined.map((r) => (r.detail as { why: string }).why)).toEqual(["open_change_requests"]);
    expect(declined[0]!.summary).toContain("A reviewer asked for changes on head");
    expect((declined[0]!.detail as { notes?: string }).notes).toContain("Escape the filter.");
    // A second pass does no runner work and sends no second wake.
    const sentBefore = c.sent.length;
    expect(await c.scheduler.releaseIfUnblocked(t.id)).toBe(false);
    expect(c.sent.length).toBe(sentBefore);
    expect(await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id))).toHaveLength(1);
  });

  it("does not mention an old request for changes once the author has committed a fix on a new head", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    branchHead = NEW_HEAD;
    await c.db.update(tickets).set({ systemState: "review", reviewHeldAt: now }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);
    expect(await c.scheduler.releaseIfUnblocked(t.id)).toBe(true);
    expect((await c.row(t.id)).systemState).toBe("ready");
    const [wake] = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "unblocked")));
    const note = wake?.note ?? "";
    expect(note).not.toContain("Before anything else, a reviewer asked for changes");
    expect(note).not.toContain("Escape the filter.");
  });

  it("joins a queued card-answer wake into the review wake, so one run opens with both the answer and the requested changes", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    await c.db.delete(wakes);
    now = new Date(T0 + 12 * MIN);
    await c.scheduler.notify(c.worker.id, { ticketId: t.id, reason: "unblocked", note: 'What you were waiting on:\n- You asked "Which colour?"; the answer was: Blue' });
    // A second changes request (same round review reopened) triggers the drop/join path.
    const [req] = await c.db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.status, "changes_requested")));
    await c.db.update(reviewRequests).set({ status: "pending" }).where(eq(reviewRequests.id, req!.id));
    await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, t.id));
    now = new Date(T0 + 13 * MIN);
    await c.review.submit(t.id, { verdict: "changes_requested", summary: "Escape the filter.", reviewer: "Sam", reviewerAgentId: c.senior.id });
    const dropped = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "unblocked")));
    expect(dropped.map((w) => w.status)).toEqual(["dropped"]);
    now = new Date(T0 + 164 * MIN);
    await c.scheduler.tick();
    const starts = c.sent.filter((x): x is Extract<RunnerCommand, { type: "run.start" }> => x.type === "run.start");
    expect(starts).toHaveLength(1);
    const [run] = await c.db.select().from(runs).where(eq(runs.id, starts[0]!.runId));
    expect(run).toMatchObject({ agentId: c.worker.id, ticketId: t.id, origin: "review" });
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.runId, starts[0]!.runId));
    expect(wake!.reason).toBe("review");
    expect(wake!.note).toContain("Escape the filter.");
    expect(wake!.note).toContain("the answer was: Blue");
  });

  it("still declines and wakes with the request after the app is rebuilt on the same database", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    await c.db.update(tickets).set({ systemState: "review", reviewHeldAt: now, stateNote: "Held before review: waits for BOS-1 to merge (same files)." }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);
    await c.app.close();
    const rebuilt = await buildApp({ db: c.db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => now });
    c.connectRunner(rebuilt);
    ctx = { ...c, ...rebuilt };
    expect(await rebuilt.scheduler.releaseIfUnblocked(t.id)).toBe(true);
    const after = await c.row(t.id);
    expect(after.systemState).toBe("ready");
    const woke = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "unblocked")));
    expect(woke).toHaveLength(1);
    expect(woke[0]!.note ?? "").toContain("Before anything else, a reviewer asked for changes on this ticket and the request is still unanswered:");
    expect(woke[0]!.note ?? "").toContain("Escape the filter.");
    const declined = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, OVERLAP_DECLINED_KIND)));
    expect(declined.map((r) => (r.detail as { why: string }).why)).toEqual(["open_change_requests"]);
  });

  it("opens the release wake with the unanswered request so the author fixes or answers it, not the old 'do nothing' note", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    await c.db.update(tickets).set({ systemState: "blocked" }).where(eq(tickets.id, t.id));
    await c.db.delete(wakes);
    expect(await c.scheduler.releaseIfUnblocked(t.id)).toBe(true);
    expect((await c.row(t.id)).systemState).toBe("ready");
    const [wake] = await c.db.select().from(wakes).where(and(eq(wakes.ticketId, t.id), eq(wakes.reason, "unblocked")));
    const note = wake?.note ?? "";
    expect(note.startsWith("Before anything else, a reviewer asked for changes on this ticket and the request is still unanswered:")).toBe(true);
    expect(note).toContain("Escape the filter.");
    expect(note).toContain("noCodeChangeReason");
  });
});

describe("BOS-4580: moving to review on the same head the changes were requested on", () => {
  it("is refused once naming the open request, then goes through with a noCodeChangeReason that the reviewers see", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    const mcp = await c.mcp(c.worker.id);
    const refused = textOf(await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Fixed the filter." } }));
    expect(refused).toContain("Not moved to review");
    expect(refused).toContain(`the branch head (${HEAD.slice(0, 8)})`);
    expect(refused).toContain("Escape the filter.");
    expect(refused).toContain("Sam");
    expect(refused).toContain("noCodeChangeReason");
    expect((await c.row(t.id)).systemState).toBe("in_progress");
    expect(new Set((await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id))).map((r) => r.round))).toEqual(new Set([1]));

    const reason = "The missing write-up is in the state note; no code change was needed.";
    const allowed = textOf(await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Fixed the filter.", noCodeChangeReason: reason } }));
    expect(allowed).toContain("is now review");
    const after = await c.row(t.id);
    expect(after.systemState).toBe("review");
    expect(after.stateNote).toContain(reason);
    expect(new Set((await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id))).map((r) => r.round))).toEqual(new Set([1, 2]));
    const answered = await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, CHANGES_ANSWERED_IN_WORDS_KIND)));
    expect(answered).toHaveLength(1);
    expect(answered[0]!.detail).toMatchObject({ head: HEAD, reason });
    const [reviewerWake] = await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.senior.id), eq(wakes.reason, "review requested"))).orderBy(desc(wakes.createdAt)).limit(1);
    expect(reviewerWake!.note).toContain(t.id);
    expect(reviewerWake!.note).toContain(reason);
  });

  it("goes through on a new head with no extra step", async () => {
    const c = ctx!;
    const t = await c.changesRequested();
    branchHead = NEW_HEAD;
    const mcp = await c.mcp(c.worker.id);
    const moved = textOf(await mcp.callTool({ name: "set_ticket_state", arguments: { ticketId: t.id, state: "review", summary: "Fixed the filter." } }));
    expect(moved).toContain("is now review");
    expect((await c.row(t.id)).systemState).toBe("review");
    expect(new Set((await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id))).map((r) => r.round))).toEqual(new Set([1, 2]));
    expect(await c.db.select().from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, CHANGES_ANSWERED_IN_WORDS_KIND)))).toEqual([]);
  });
});
