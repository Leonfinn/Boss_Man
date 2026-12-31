// BOS-4657: on 23 Dec BOS-4265's full merge check was 65 minutes in when BOS-4308 (same file, not approved, its quick check
// still running) was marked urgent. The urgent rule added "BOS-4265 waits on BOS-4308" mid-check; the link bit only when the
// check passed, so the pass was thrown away and the two checks stacked behind it restarted. Here, on the real merge path (a
// fake runner prepares one tree and merges it on finish; the test plays the check queue by hand):
//  1. urgent B not approved, A's check running: no link, A's pass is pushed, nothing is held or restacked.
//  2. urgent B becomes ready to merge while A's check still runs: A's check is stopped at once and B goes first. Driven the
//     way it happens: B moves to review, its reviews pass, and (high risk) its sign-off is answered. While that sign-off is
//     still open B isn't ready, so A keeps checking; once A's check has passed A lands, whatever B does.
//  3. a waits-on link a person adds mid-check still holds the merge after the pass, as before (BOS-3888), and its running
//     check is not stopped for it.
// The checks stacked behind A are in merge-train-ci.test.ts ("an urgent same-files ticket and the stack").
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "200";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { answerTrial, clashOnSharedFiles } from "./helpers/trial-runner.js";
import { activity, checkJobs, decisions, projects, reviewHolds, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { overlapHold, readyToMerge, urgentYieldBlockers } from "../src/services/overlap-hold.js";
import { URGENT_YIELD_STOP_TEXT } from "../src/services/merge-rounds.js";

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterEach(async () => {
  // test-lines-ok: lets the last background write settle before the database closes; nothing to poll for
  await new Promise((resolve) => setTimeout(resolve, 50));
});
afterAll(async () => {
  await (await app)?.app.close();
  await shared.close();
});

const HEAD = "c".repeat(40);
/** Each prepare gives its own commit and tree, so one ticket's check result never counts for another's. */
const prepared = (n: number) => ({ status: "prepared", commit: `f${n}`.padEnd(40, "0"), tree: `9${n}`.padEnd(40, "0"), targetSha: "1".repeat(40), branchSha: HEAD });

async function setup() {
  await shared.reset();
  const { db } = shared;
  const built = await (app ??= buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const ceo = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Chief" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  await db.update(projects).set({ gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const state = { prepares: 0, finishes: 0, trials: 0, landed: [] as string[], clash: clashOnSharedFiles(db) };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    if (c.type === "workspace.diff") {
      const diff: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };
      reply(diff);
    }
    // BOS-4470: only a real clash orders two tickets; here the shared file really clashes.
    if (c.type === "workspace.trialMerge") {
      state.trials++;
      void answerTrial(c, state.clash).then(reply);
    }
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    if (c.type === "workspace.merge") {
      const x = c as unknown as { phase?: string; commit?: string };
      if (x.phase === "prepare") {
        state.prepares++;
        reply(prepared(state.prepares));
      } else {
        state.finishes++;
        state.landed.push(c.ticketId);
        reply({ status: "merged", commit: x.commit });
      }
    }
    return true;
  }, ["carried-check", "trial-merge"]);
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  const mk = async (title: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}`, diffFiles: ["src/a.ts"] }).where(eq(tickets.id, t.id));
    return t;
  };
  /** A ticket whose head passed its quick check and whose review is approved: approving it starts the merge. */
  const approvable = async (title: string) => {
    const t = await mk(title);
    await db.insert(checkJobs).values({ companyId: company.id, projectId: project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${t.id}`, state: "passed", requestedBy: worker.id });
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ceo.id, round: 1, seq: 0, status: "approved" });
    return t;
  };
  /** An urgent same-files ticket just moved to review: no review row yet, its own check still to come. */
  const urgent = async (title: string, risk: "medium" | "high" = "medium") => {
    const t = await mk(title);
    await db.update(tickets).set({ urgent: true, risk }).where(eq(tickets.id, t.id));
    return t;
  };
  /** Every review the move to review opened passes, each submitted by its own reviewer. */
  const reviewersApprove = async (ticketId: string) => {
    const pending = () => db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, ticketId), eq(reviewRequests.status, "pending")));
    expect((await pending()).length).toBeGreaterThan(0);
    for (let rows = await pending(); rows.length; rows = await pending()) {
      const r = rows[0]!;
      await built.review.submit(ticketId, { verdict: "approved", summary: "Real use: walked through it. New words: none.", reviewer: "Reviewer", reviewerAgentId: r.reviewerAgentId, kind: r.kind, background: true });
    }
  };
  const signoffCards = (ticketId: string) => db.select().from(decisions).where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`));
  const waitFor = async (what: () => Promise<boolean>, tries = 300) => {
    for (let i = 0; i < tries; i++) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  /** The ticket's merge checks, newest first. */
  const mergeJobs = (ticketId: string) => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge"))).orderBy(desc(checkJobs.enqueuedAt));
  /** The gate's merge check is queued; mark it running, as a runner that claimed it would. */
  const startGate = async (ticketId: string) => {
    expect(await waitFor(async () => (await mergeJobs(ticketId))[0]?.state === "queued")).toBe(true);
    const [gate] = await mergeJobs(ticketId);
    await db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, gate!.id));
  };
  /** The runner reports a pass, only on a job still running (a stopped job can't pass). Returns whether it did. */
  const passGate = async (ticketId: string) => {
    const [gate] = await mergeJobs(ticketId);
    const done = await db.update(checkJobs).set({ state: "passed", endedAt: new Date(), exitCode: 0 }).where(and(eq(checkJobs.id, gate!.id), eq(checkJobs.state, "running"))).returning();
    return done.length === 1;
  };
  const landing = async (ticketId: string) => ((await req("GET", `/api/tickets/${ticketId}/landing`)).json() as { landing: { state: string } | null }).landing;
  const ticketRow = async (ticketId: string) => (await db.select().from(tickets).where(eq(tickets.id, ticketId)))[0]!;
  const openHolds = (ticketId: string) => db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open")));
  const deps = (ticketId: string) => db.select().from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, ticketId));
  const lineRows = async (ticketId: string, event: string) =>
    (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  /** Nothing stops this ticket's running check across several of the merge round's polls (200 ms here; reads at least 20 ms apart). */
  const keepsRunning = async (ticketId: string) => {
    let reads = 0;
    return waitFor(async () => ++reads > 40 && (await mergeJobs(ticketId))[0]?.state === "running");
  };
  /** A's check was stopped for the urgent B while it ran, and A waits as "Passed, held" with its approvals kept. */
  const expectYielded = async (aId: string, bId: string) => {
    expect(await waitFor(async () => (await mergeJobs(aId))[0]?.state === "cancelled")).toBe(true);
    expect((await mergeJobs(aId))[0]!.reason).toBe(URGENT_YIELD_STOP_TEXT);
    expect(await passGate(aId)).toBe(false);
    expect((await deps(aId)).map((d) => d.blockerTicketId)).toEqual([bId]);
    expect(await waitFor(async () => (await openHolds(aId)).length === 1)).toBe(true);
    expect(await lineRows(aId, "hold_started")).toEqual([expect.objectContaining({ hold: "waits_on" })]);
    expect((await ticketRow(aId)).systemState).toBe("review");
    const reviews = await db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, aId));
    expect(reviews.every((x) => x.status === "approved")).toBe(true);
    expect(state.landed).toEqual([]);
  };
  /** Its own merge check runs and passes, and it lands. */
  const lands = async (ticketId: string) => {
    await startGate(ticketId);
    expect(await passGate(ticketId)).toBe(true);
    expect(await waitFor(async () => !!(await ticketRow(ticketId)).mergedAt)).toBe(true);
  };
  return { db, built, company, req, approvable, urgent, reviewersApprove, signoffCards, keepsRunning, expectYielded, lands, waitFor, mergeJobs, startGate, passGate, landing, ticketRow, openHolds, deps, lineRows, state };
}

describe("an urgent same-files ticket while a merge check runs (BOS-4657)", () => {
  it("urgent ticket not approved: no link, the running check's pass is pushed, nothing held or restacked", async () => {
    const c = await setup();
    const a = await c.approvable("Approved, in its merge check");
    await c.req("POST", `/api/tickets/${a.id}/review`, { verdict: "approved" });
    await c.startGate(a.id);
    const b = await c.urgent("Urgent fix, same file");
    await c.built.scheduler.onTicketReview(b.id, null);
    // The clash was really found, so it is the running check, not a clean trial merge, that keeps A free of a link.
    expect(c.state.trials).toBe(1);
    // The old rule linked A to wait on B here, and A was held once its check passed (23 Dec).
    expect(await c.deps(a.id)).toEqual([]);
    expect(await c.passGate(a.id)).toBe(true);
    expect(await c.waitFor(async () => !!(await c.ticketRow(a.id)).mergedAt)).toBe(true);
    expect(c.state.finishes).toBe(1);
    expect(await c.openHolds(a.id)).toEqual([]);
    expect(await c.lineRows(a.id, "hold_started")).toEqual([]);
    expect(await c.lineRows(a.id, "restacked")).toEqual([]);
    // B is not held behind A either: an urgent ticket is never held.
    expect((await c.ticketRow(b.id)).reviewHeldAt).toBeNull();
    expect(await c.deps(b.id)).toEqual([]);
  });

  /** A approved with its merge check running, then urgent B moves to review: A lands first for now, so nothing waits. */
  const letThroughFirst = async (risk?: "medium" | "high") => {
    const c = await setup();
    const a = await c.approvable("Approved, in its merge check");
    await c.req("POST", `/api/tickets/${a.id}/review`, { verdict: "approved" });
    await c.startGate(a.id);
    const b = await c.urgent("Urgent fix, same file", risk);
    await c.built.scheduler.onTicketReview(b.id, null);
    expect(await c.deps(a.id)).toEqual([]);
    return { c, a, b };
  };

  it("urgent ticket approved while the other's check still runs: that check is stopped at once and the urgent one goes first", async () => {
    const { c, a, b } = await letThroughFirst();
    // Only the real approval: nothing here asks for the same-files hold to be worked out again.
    expect((await c.req("POST", `/api/tickets/${b.id}/review`, { verdict: "approved" })).statusCode).toBe(202);
    await c.expectYielded(a.id, b.id);
    await c.lands(b.id);
    // Then the one that gave way: its hold ends with B's merge and it lands on a check of its own.
    await c.lands(a.id);
    expect(c.state.landed).toEqual([b.id, a.id]);
  });

  it("urgent ticket still waiting for its sign-off isn't ready: the other's check runs on; the sign-off then stops it", async () => {
    const { c, a, b } = await letThroughFirst("high");
    await c.reviewersApprove(b.id);
    expect(await c.signoffCards(b.id)).toHaveLength(1);
    // It is in the merge queue by now, which is why being in the queue alone must not count as ready.
    expect(await c.lineRows(b.id, "approved")).toHaveLength(1);
    expect(await readyToMerge(c.db, b.id)).toBe(false);
    // The hold worked out again meanwhile (the sweep does this) changes nothing either.
    expect(await overlapHold(c.db, b.id, { trial: c.built.runners })).toMatchObject({ yielded: [], landsFirst: [a.id] });
    expect(await c.keepsRunning(a.id)).toBe(true);
    expect(await c.deps(a.id)).toEqual([]);

    expect((await c.req("POST", `/api/tickets/${b.id}/approve-merge`)).statusCode).toBe(200);
    await c.expectYielded(a.id, b.id);
    await c.lands(b.id);
    expect(c.state.landed).toEqual([b.id]);
  });

  it("the other lands while the urgent ticket waits for its sign-off, when its check passes first", async () => {
    const { c, a, b } = await letThroughFirst("high");
    await c.reviewersApprove(b.id);
    expect(await c.signoffCards(b.id)).toHaveLength(1);
    expect(await c.passGate(a.id)).toBe(true);
    expect(await c.waitFor(async () => !!(await c.ticketRow(a.id)).mergedAt)).toBe(true);
    expect(c.state.landed).toEqual([a.id]);
    expect(await c.openHolds(a.id)).toEqual([]);
  });

  it("a check that has already passed when the urgent ticket is approved is only being pushed: it lands", async () => {
    const { c, a, b } = await letThroughFirst();
    // The pass is recorded and the approval arrives in the same moment, before the merge round has read the pass.
    expect(await c.passGate(a.id)).toBe(true);
    await c.req("POST", `/api/tickets/${b.id}/review`, { verdict: "approved" });
    expect(await c.waitFor(async () => !!(await c.ticketRow(a.id)).mergedAt)).toBe(true);
    expect(c.state.landed[0]).toBe(a.id);
    expect(await c.deps(a.id)).toEqual([]);
    expect(await c.openHolds(a.id)).toEqual([]);
  });

  it("a waits-on link that already holds the urgent ticket: approved but held, so it isn't ready and the other's check runs on", async () => {
    const { c, a, b } = await letThroughFirst();
    const other = await c.approvable("Something the urgent one waits for");
    await c.db.insert(ticketDependencies).values({ blockedTicketId: b.id, blockerTicketId: other.id, until: "merged" });
    await c.reviewersApprove(b.id);
    expect(await c.lineRows(b.id, "approved")).toHaveLength(1);
    expect(await c.keepsRunning(a.id)).toBe(true);
    expect(await c.deps(a.id)).toEqual([]);
  });

  it("the two no longer clash when the urgent ticket is approved: nothing waits and the other's check runs on", async () => {
    const { c, a, b } = await letThroughFirst();
    c.state.clash = () => [];
    await c.req("POST", `/api/tickets/${b.id}/review`, { verdict: "approved" });
    await c.startGate(b.id);
    expect(await c.keepsRunning(a.id)).toBe(true);
    expect(await c.deps(a.id)).toEqual([]);
  });

  it("a waits-on link a person adds mid-check still holds the merge after the pass, and the check is not stopped for it", async () => {
    const c = await setup();
    const a = await c.approvable("Approved, in its merge check");
    const other = await c.approvable("Something it must wait for");
    await c.req("POST", `/api/tickets/${a.id}/review`, { verdict: "approved" });
    await c.startGate(a.id);
    await c.db.insert(ticketDependencies).values({ blockedTicketId: a.id, blockerTicketId: other.id, until: "merged" });
    expect(await urgentYieldBlockers(c.db, a.id)).toEqual(new Set());
    expect(await c.keepsRunning(a.id)).toBe(true);
    expect(await c.passGate(a.id)).toBe(true);
    expect(await c.waitFor(async () => (await c.landing(a.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect(await c.openHolds(a.id)).toHaveLength(1);
    expect(await c.lineRows(a.id, "hold_started")).toEqual([expect.objectContaining({ hold: "waits_on" })]);
    expect((await c.ticketRow(a.id)).mergedAt).toBeNull();
  });
});
