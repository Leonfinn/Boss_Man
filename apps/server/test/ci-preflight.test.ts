// BOS-1664: GitHub's own CI jobs before review for a branch that changes CI or image files. Made-up refs, a fake host.
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { MergeResult, WorkspaceDiff } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { GithubWaitCancelled } from "../src/services/github-rate-limit.js";
import { formatBudgetClock, githubWriteLimiter } from "../src/services/github-write-limiter.js";
import { activity, agents, checkJobs, checkResults, companies, githubCallCounts, projects, runners, settings, tickets } from "../src/db/schema.js";
import { preflightContext, type PreflightContextDeps } from "../src/services/ci-preflight-context.js";
import { hourBucket } from "../src/services/github-calls.js";
import { CHECK_QUEUE_MODE_KEY } from "../src/services/check-queue.js";
import { checkRequestService } from "../src/services/check-request.js";
import { SUPERSEDED_DETAIL, ciPreflightService, readsWorkflows } from "../src/services/ci-preflight.js";
import { CI_IMAGES_PATHS, touchesGithubOnlyJobs } from "../src/services/ci-publish.js";

const shared = openPglite();
afterAll(async () => (await shared).close());

// BOS-4423: every pre-flight push is handed a cancel signal and a budget-wait callback.
const PUSH = expect.objectContaining({ signal: expect.any(AbortSignal), onWait: expect.any(Function) });
const FAST = { pollMs: 5, graceMs: 50, ceilingMs: 2000, retryMs: 1 };
const cfg = { kind: "github" as const, apiBase: "https://api.example.com", owner: "example-org", repo: "example-repo" };
// `wf` is an image-path change (runs early). A workflow edit is never pushed before review (security review F1): see below.
const wf = { path: "apps/runner/Dockerfile", added: 1, removed: 0 };
const wfEdit = { path: ".github/workflows/ci.yml", added: 1, removed: 0 };
const diff = (files: WorkspaceDiff["files"], head = "headcommit1"): WorkspaceDiff => ({ baseCommit: "b", head, tree: `tree-${head}`, commits: [{ sha: head, subject: "x" }], files, diff: "", truncated: false });

async function setup(opts: { files: WorkspaceDiff["files"]; ci?: "passed" | "failed"; head?: string; context?: boolean; mainWorkflows?: boolean; quick?: "passed" | "none"; paths?: string[]; texts?: Record<string, string>; /** BOS-4254: the runner's push fails with this text; the target has a second account's token and records each pause it is asked to mark. */ publishError?: string }) {
  const { db } = await shared;
  await db.delete(checkJobs);
  await db.delete(settings);
  await db.insert(settings).values({ key: CHECK_QUEUE_MODE_KEY, value: "server" });
  const [co] = await db.insert(companies).values({ name: `Co ${Math.random()}` }).returning();
  const [p] = await db.insert(projects).values({ companyId: co!.id, name: "Dev" }).returning();
  await db.insert(runners).values({ companyId: co!.id, name: "r", tokenHash: `h${Math.random()}` } as never);
  const [a] = await db.insert(agents).values({ companyId: co!.id, name: "A", role: "worker", agentKind: "claude" } as never).returning();
  const [t] = await db.insert(tickets).values({ companyId: co!.id, projectId: p!.id, title: "T", number: 1, assigneeAgentId: a!.id, systemState: "in_progress" } as never).returning();
  // BOS-2284: GitHub's run starts only after the quick check passed on the commit; most tests here start from that pass.
  if (opts.quick !== "none") await db.insert(checkJobs).values({ companyId: co!.id, projectId: p!.id, ticketId: t!.id, kind: "pre_review", scope: "quick", commit: opts.head ?? "headcommit1", tree: `tree-${opts.head ?? "headcommit1"}`, state: "passed" });
  const wakes: Array<{ note: string; reason: string }> = [];
  const marks: Array<{ status?: number; said: string }> = [];
  const pause = { active: async () => null, mark: async (r: { status?: number; said: string }) => void marks.push(r) };
  const publish = vi.fn(async (commit: string): Promise<MergeResult> => (opts.publishError ? Promise.reject(new Error(opts.publishError)) : { status: "published", branch: `bossman-ci/${t!.id}`, commit, hasWorkflows: true }));
  const unpublish = vi.fn(async () => ({ status: "unpublished" }));
  const ciStatus = vi.fn(async (_c: unknown, _t: string, sha: string) => {
    // The probe on main's head says "none yet"; the pushed merge commit gets the scripted answer.
    if (sha === "mainhead1") return { state: "none" as const, waiting: [], failed: [] };
    return opts.ci === "failed" ? { state: "failed" as const, waiting: [], failed: [{ name: "check-worker-image", url: "https://example.com/run/1" }] } : { state: "passed" as const, waiting: [], failed: [] };
  });
  const hosts = {
    ciStatus,
    failures: vi.fn(async (_c: unknown, _t: string, runs: Array<{ name: string }>) => runs.map((run) => ({ run, lines: ["docker build failed"], billing: false, paths: opts.paths ?? null }))),
    fileText: vi.fn(async (_c: unknown, _t: string, path: string) => opts.texts?.[path] ?? null),
  };
  const d = diff(opts.files, opts.head);
  const preflight = ciPreflightService(db, {
    hosts: hosts as never,
    timing: FAST,
    wake: (_agent, w) => void wakes.push(w),
    context: async () =>
      opts.context === false
        ? null
        : { target: { cfg, token: "made-up-token", ...(opts.publishError ? { pause, actionsToken: "made-up-ci-token", ownerTokenNeverWrites: true } : {}) }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "mergetree1", targetSha: "mainhead1" }), publish, unpublish, ...(opts.mainWorkflows ? { mainWorkflows: true } : {}) },
  });
  const raw = checkRequestService(db, { diff: async () => d, preflight });
  // These tests are about the CI hold; the quick check hold (BOS-1922) is tested in check-request.test.ts, so a queued quick job counts as passed here.
  const svc = { ...raw, reviewRefusal: async (c: string, tk: string) => (await db.update(checkJobs).set({ state: "passed" }), raw.reviewRefusal(c, tk)) };
  return { svc, db, co: co!.id, agent: a!.id, ticket: t!.id, wakes, publish, unpublish, d, marks };
}
const settled = async (s: Awaited<ReturnType<typeof setup>>) => {
  // Wait for the wake, not a fixed sleep.
  await vi.waitFor(() => expect(s.wakes.length).toBeGreaterThan(0), { timeout: 5000 });
};

describe("GitHub CI before review (BOS-1664)", () => {
  // BOS-4254: the runner pushes this copy as the second account too. The text is the live wording of the 11 Dec refusals.
  it("a push refused as the second account being suspended marks the pause and skips GitHub CI before review, without failing the ticket", async () => {
    const s = await setup({ files: [wf], publishError: "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: Your account is suspended. Please visit https://support.github" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await settled(s);
    expect(s.marks).toEqual([expect.objectContaining({ status: 403, said: expect.stringContaining("Your account is suspended") })]);
    expect(s.wakes[0]!.note).toContain("GitHub CI is paused");
    expect(s.wakes[0]!.note).toContain("): skipped.");
  });

  it("a CI change publishes the merge, reads the run, stores the pass and wakes the author", async () => {
    const s = await setup({ files: [wf], ci: "passed" });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).toMatch(/GitHub's own CI jobs run on it/);
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
    expect(s.wakes[0]).toMatchObject({ reason: "check_result" });
    expect(s.wakes[0]!.note).toMatch(/passed/);
    const rows = await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket));
    expect(rows.find((r) => r.kind === "ci_preflight")).toMatchObject({ passed: true, sha: "headcommit1" });
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });

  it("BOS-2284: with no quick pass yet the GitHub run waits, then starts when the quick check passes", async () => {
    const s = await setup({ files: [wf], ci: "passed", quick: "none" });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).toMatch(/only after your quick check passes/);
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeTruthy();
    const [job] = await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, s.ticket)).returning();
    // The dispatcher calls this when a job ends; one service per app, so a fresh one stands in for the same database rows.
    const svc2 = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    await svc2.onQuickEnded(job!);
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
    expect(s.wakes[0]!.note).toMatch(/passed/);
  });

  it("BOS-2284: a quick pass reused by tree (another ticket's commit, same tree) starts the run at once", async () => {
    const s = await setup({ files: [wf], ci: "passed", quick: "none" });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    const [other] = await s.db.insert(tickets).values({ companyId: s.co, projectId: t!.projectId, title: "O", number: 2, systemState: "in_progress" } as never).returning();
    await s.db.insert(checkJobs).values({ companyId: s.co, projectId: t!.projectId, ticketId: other!.id, kind: "pre_review", scope: "quick", commit: "othercommit", tree: `tree-headcommit1`, state: "passed" });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).not.toMatch(/only after your quick check passes/);
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
  });

  it("BOS-2284: a run that waits is released by a reused pass on its tree (the sweep finds it, no job of its own)", async () => {
    const s = await setup({ files: [wf], ci: "passed", quick: "none" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(s.publish).not.toHaveBeenCalled();
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    const [other] = await s.db.insert(tickets).values({ companyId: s.co, projectId: t!.projectId, title: "O", number: 2, systemState: "in_progress" } as never).returning();
    await s.db.insert(checkJobs).values({ companyId: s.co, projectId: t!.projectId, ticketId: other!.id, kind: "pre_review", scope: "quick", commit: "othercommit", tree: `tree-headcommit1`, state: "passed" });
    const svc2 = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    await svc2.recover();
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
  });

  it("BOS-2284: a failed quick check means GitHub's run is never started, and the ticket says why (once)", async () => {
    const s = await setup({ files: [wf], ci: "passed", quick: "none" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    const [job] = await s.db.update(checkJobs).set({ state: "failed" }).where(eq(checkJobs.ticketId, s.ticket)).returning();
    const svc2 = ciPreflightService(s.db, { hosts: {} as never, timing: FAST, context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    await svc2.onQuickEnded(job!);
    await svc2.onQuickEnded(job!);
    expect(s.publish).not.toHaveBeenCalled();
    const rows = await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket));
    expect(rows.filter((r) => r.kind === "ci_preflight_skipped")).toHaveLength(1);
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeTruthy();
  });

  describe("BOS-3141: a skip after a quick check that ran out of time is lifted by a later pass on the same commit", () => {
    const fresh = (s: Awaited<ReturnType<typeof setup>>) =>
      ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    const skipOnTimeout = async (s: Awaited<ReturnType<typeof setup>>) => {
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      const [job] = await s.db.update(checkJobs).set({ state: "stuck", reason: "ran past its time limit" }).where(eq(checkJobs.ticketId, s.ticket)).returning();
      expect(await fresh(s).onQuickEnded(job!)).toBeUndefined();
      const rows = await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket));
      expect(rows.filter((r) => r.kind === "ci_preflight_skipped")).toHaveLength(1);
      return job!;
    };

    it("a later full check passing on that commit starts GitHub's run (no new commit needed)", async () => {
      const s = await setup({ files: [wf], ci: "passed", quick: "none" });
      const timedOut = await skipOnTimeout(s);
      const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
      const [full] = await s.db.insert(checkJobs).values({ companyId: s.co, projectId: t!.projectId, ticketId: s.ticket, kind: "pre_review", scope: "full", commit: timedOut.commit, tree: timedOut.tree, state: "passed" }).returning();
      await fresh(s).onQuickEnded(full!);
      await settled(s);
      expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
      expect(s.wakes[0]!.note).toMatch(/passed/);
    });

    it("the recovery sweep also lifts it, so a ticket stuck before this fix clears without a new commit", async () => {
      const s = await setup({ files: [wf], ci: "passed", quick: "none" });
      const timedOut = await skipOnTimeout(s);
      await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.id, timedOut.id));
      await fresh(s).recover();
      await settled(s);
      expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
    });

    it("asking again on the skipped commit waits afresh (hold and move to review read waiting), then a quick pass starts the run", async () => {
      const s = await setup({ files: [wf], ci: "passed", quick: "none" });
      const timedOut = await skipOnTimeout(s);
      const svc = fresh(s);
      expect(await svc.holdState(s.ticket, timedOut.commit)).toMatchObject({ state: "failed" });
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      expect(await svc.holdState(s.ticket, timedOut.commit)).toEqual({ state: "waiting" });
      const [again] = await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.state, "queued")).returning();
      expect(again).toBeDefined();
      await svc.onQuickEnded(again!);
      await settled(s);
      expect(s.publish).toHaveBeenCalledWith("mergecommit1", undefined, PUSH);
    });

    it("with no pass yet, a second check ending badly records no second skip", async () => {
      const s = await setup({ files: [wf], ci: "passed", quick: "none" });
      const timedOut = await skipOnTimeout(s);
      await fresh(s).onQuickEnded(timedOut);
      const rows = await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket));
      expect(rows.filter((r) => r.kind === "ci_preflight_skipped")).toHaveLength(1);
      expect(s.publish).not.toHaveBeenCalled();
    });
  });

  it("a failing run names the failed jobs in the wake and keeps the move to review refused", async () => {
    const s = await setup({ files: [{ path: "apps/runner/Dockerfile", added: 1, removed: 0 }], ci: "failed" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await settled(s);
    expect(s.wakes[0]!.note).toMatch(/FAILED/);
    expect(s.wakes[0]!.note).toMatch(/check-worker-image/);
    expect(s.wakes[0]!.note).toMatch(/docker build failed/);
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toMatch(/did not pass/);
  });

  it("before any run, the move to review is refused with what to do", async () => {
    const s = await setup({ files: [wf] });
    const why = await s.svc.reviewRefusal(s.co, s.ticket);
    expect(why).toMatch(/request_check/);
    expect(why).toMatch(/ciNotApplicable/);
  });

  it("a reason marks the job not applicable and lifts the refusal", async () => {
    const s = await setup({ files: [wf] });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket, ciNotApplicable: "comment-only change to a workflow" });
    expect(msg).toMatch(/not applicable/);
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });

  it("a pass on an older commit doesn't cover a new one", async () => {
    const s = await setup({ files: [wf], ci: "passed", head: "headcommit1" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await settled(s);
    const moved = checkRequestService(s.db, { diff: async () => diff([wf], "headcommit2"), preflight: ciPreflightService(s.db, { hosts: {} as never, context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "main_moved" }), publish: s.publish, unpublish: s.unpublish }) }) });
    expect(await moved.reviewRefusal(s.co, s.ticket)).toMatch(/request_check/);
  });

  it("a workflow edit is never pushed before review and never holds the move to review", async () => {
    const s = await setup({ files: [wfEdit, wf] });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).toMatch(/not pushed to GitHub before review/);
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });

  it("a workflow edit gets its early run when the runner pushes main's workflows, and holds the move to review (BOS-2300)", async () => {
    const s = await setup({ files: [wfEdit, wf], ci: "passed", mainWorkflows: true });
    const msg = await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(msg).toMatch(/main's workflow files, not yours/);
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", true, PUSH);
    expect(s.wakes[0]!.note).toMatch(/passed/);
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
    // Before the run ends on a new head the move to review is held.
    const s2 = await setup({ files: [wfEdit], mainWorkflows: true });
    expect(await s2.svc.reviewRefusal(s2.co, s2.ticket)).toMatch(/request_check/);
  });

  describe("BOS-2438: tests that read the workflows are set aside when the branch edits them", () => {
    const reader = "apps/server/test/ci-workflow-x.test.ts";
    const other = "apps/server/test/other.test.ts";
    const texts = { [reader]: `readFileSync(join(root, ".github/workflows/ci.yml"))`, [other]: `expect(1).toBe(2)` };

    it("a failure only in a test that reads the workflows counts as passed, and the ticket says which test was set aside", async () => {
      const s = await setup({ files: [wfEdit], ci: "failed", mainWorkflows: true, paths: [reader], texts });
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      await settled(s);
      expect(s.wakes[0]!.note).toMatch(/passed/);
      expect(s.wakes[0]!.note).toMatch(/Set aside, not counted against your branch: apps\/server\/test\/ci-workflow-x\.test\.ts/);
      expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
    });

    it("another failing test still counts, and the set-aside one is named", async () => {
      const s = await setup({ files: [wfEdit], ci: "failed", mainWorkflows: true, paths: [reader, other], texts });
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      await settled(s);
      expect(s.wakes[0]!.note).toMatch(/FAILED/);
      expect(s.wakes[0]!.note).toMatch(/Set aside/);
      expect(await s.svc.reviewRefusal(s.co, s.ticket)).toMatch(/did not pass/);
    });

    it("a failure with no named test, or a test that can't be read, counts", async () => {
      const a = await setup({ files: [wfEdit], ci: "failed", mainWorkflows: true });
      await a.svc.request({ companyId: a.co, agentId: a.agent, ticketId: a.ticket });
      await settled(a);
      expect(a.wakes[0]!.note).toMatch(/FAILED/);
      const b = await setup({ files: [wfEdit], ci: "failed", mainWorkflows: true, paths: [reader] });
      await b.svc.request({ companyId: b.co, agentId: b.agent, ticketId: b.ticket });
      await settled(b);
      expect(b.wakes[0]!.note).toMatch(/FAILED/);
    });

    it("a branch that doesn't edit workflows gets no set-aside", async () => {
      const s = await setup({ files: [wf], ci: "failed", paths: [reader], texts });
      await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
      await settled(s);
      expect(s.wakes[0]!.note).toMatch(/FAILED/);
      expect(s.wakes[0]!.note).not.toMatch(/Set aside/);
    });
  });

  it("BOS-2300: a workflow edit waiting for its quick check is not pushed if the runner later lacks the feature, then runs once it has it", async () => {
    const s = await setup({ files: [wfEdit, wf], ci: "passed", mainWorkflows: true, quick: "none" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(s.publish).not.toHaveBeenCalled();
    const [job] = await s.db.update(checkJobs).set({ state: "passed" }).where(eq(checkJobs.ticketId, s.ticket)).returning();
    let feature = false;
    const mk = () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }) as MergeResult, publish: s.publish, unpublish: s.unpublish, ...(feature ? { mainWorkflows: true } : {}) });
    const svc2 = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => mk() });
    await svc2.onQuickEnded(job!); // deferred launch, runner without the feature
    expect(s.publish).not.toHaveBeenCalled();
    expect(await svc2.recover()).toMatchObject({ launched: 0 }); // the sweep path too
    expect(s.publish).not.toHaveBeenCalled();
    feature = true;
    await svc2.recover();
    await settled(s);
    expect(s.publish).toHaveBeenCalledWith("mergecommit1", true, PUSH);
    // The database is shared by every test here: a closed ticket is no longer swept by the other tests' recover().
    await s.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, s.ticket));
  });

  it("BOS-2300: a recovered workflow-edit run is not pushed by a runner without the feature", async () => {
    const s = await setup({ files: [wfEdit], ci: "passed" });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: `${s.agent}|wf` });
    const fresh = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    expect(await fresh.recover()).toMatchObject({ launched: 0, skipped: 1 });
    expect(s.publish).not.toHaveBeenCalled();
    await s.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, s.ticket));
  });

  // BOS-1503: the queue has no "off" any more, so a server with no setting row (or one still saying legacy) holds too.
  it("with no check-queue setting saved the move to review is still held", async () => {
    const s = await setup({ files: [wf] });
    await s.db.delete(settings);
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toMatch(/request_check/);
  });

  it("a not-applicable mark covers that commit only; a new commit re-arms the hold", async () => {
    const s = await setup({ files: [wf], head: "headcommit1" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket, ciNotApplicable: "docs-only touch" });
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
    const next = checkRequestService(s.db, { diff: async () => diff([wf], "headcommit2"), preflight: ciPreflightService(s.db, { hosts: {} as never, context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "main_moved" }), publish: s.publish, unpublish: s.unpublish }) }) });
    expect(await next.reviewRefusal(s.co, s.ticket)).toMatch(/request_check/);
  });

  it("a run lost to a restart is started again and wakes the author", async () => {
    const s = await setup({ files: [wf], ci: "passed" });
    // The state a restart leaves: a started row, no result row, nothing in memory.
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: s.agent });
    const fresh = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    expect(await fresh.recover()).toMatchObject({ launched: 1, skipped: 0 });
    await settled(s);
    expect(s.wakes[0]!.note).toMatch(/passed/);
    expect(await fresh.recover()).toMatchObject({ launched: 0, skipped: 0 });
  });

  it("a run whose runner isn't connected yet is skipped, logged, and retried until it is (once per head)", async () => {
    const s = await setup({ files: [wf], ci: "passed" });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: s.agent });
    let connected = false;
    const logs: string[] = [];
    const ctx = { target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }) as MergeResult, publish: s.publish, unpublish: s.unpublish };
    const fresh = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, log: (l) => void logs.push(l), wake: (_a, w) => void s.wakes.push(w), context: async () => (connected ? ctx : null) });
    expect(await fresh.recover()).toMatchObject({ launched: 0, skipped: 1 });
    expect(logs.at(-1)).toMatch(/0 relaunched, 1 skipped/);
    const stop = fresh.recoverRepeatedly({ firstMs: 1, everyMs: 5, forMs: 10_000 });
    connected = true;
    await settled(s);
    stop();
    expect(s.wakes).toHaveLength(1);
    expect(logs.some((l) => /1 relaunched, 0 skipped/.test(l))).toBe(true);
    expect(await fresh.recover()).toMatchObject({ launched: 0, skipped: 0 });
  });

  it("retries stop at the limit with a log line naming the tickets still skipped", async () => {
    const s = await setup({ files: [wf] });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: s.agent });
    const logs: string[] = [];
    const fresh = ciPreflightService(s.db, { hosts: {} as never, log: (l) => void logs.push(l), context: async () => null });
    // forMs < everyMs: the first try is the only one, then it gives up
    const stop = fresh.recoverRepeatedly({ firstMs: 1, everyMs: 60_000, forMs: 1_000 });
    await vi.waitFor(() => expect(logs.some((l) => /giving up/.test(l) && l.includes(s.ticket.slice(0, 8)))).toBe(true), { timeout: 5000 });
    stop();
  });

  it("an error while setting up a skipped run is logged", async () => {
    const s = await setup({ files: [wf] });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: s.agent });
    const logs: string[] = [];
    const fresh = ciPreflightService(s.db, { hosts: {} as never, log: (l) => void logs.push(l), context: async () => Promise.reject(new Error("runner lookup broke")) });
    const r = await fresh.recover();
    expect(r.launched).toBe(0);
    expect(r.skippedIds).toContain(s.ticket);
    expect(logs.some((l) => /runner lookup broke/.test(l))).toBe(true);
  });

  it("BOS-4242: the pushed branch stays after the run, even when it throws after publishing (the throttled sweep deletes it)", async () => {
    const s = await setup({ files: [wf] });
    s.publish.mockRejectedValueOnce(new Error("push failed"));
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await settled(s);
    expect(s.wakes[0]!.note).toMatch(/FAILED/);
    // A run that never reached the push records its result; the branch is not deleted at the run's end (BOS-4242).
    await vi.waitFor(async () => expect((await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket))).some((r) => r.kind === "ci_preflight")).toBe(true), { timeout: 5000 });
    expect(s.unpublish).not.toHaveBeenCalled();
  });

  it("BOS-3118/BOS-4242: the run's end starts a merge held for it, with its result kept and its branch left in place", async () => {
    const s = await setup({ files: [wf], ci: "passed" });
    const seen: Array<{ result: boolean; unpublished: boolean }> = [];
    const svc2 = ciPreflightService(s.db, {
      hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never,
      timing: FAST,
      wake: (_a, w) => void s.wakes.push(w),
      context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }),
      releaseHolds: async (id) => {
        expect(id).toBe(s.ticket);
        const rows = await s.db.select().from(checkResults).where(eq(checkResults.ticketId, s.ticket));
        seen.push({ result: rows.some((r) => r.kind === "ci_preflight"), unpublished: s.unpublish.mock.calls.length > 0 });
      },
    });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    await svc2.start(t!, s.agent, s.d);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    expect(seen[0]).toEqual({ result: true, unpublished: false });
  });

  it("a branch that changes neither workflows nor image files is never held or run", async () => {
    const s = await setup({ files: [{ path: "apps/server/src/x.ts", added: 1, removed: 0 }] });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });

  it("a project GitHub CI can't be used for (no token, not GitHub) is neither run nor held", async () => {
    const s = await setup({ files: [wf], context: false });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    expect(s.publish).not.toHaveBeenCalled();
    expect(await s.svc.reviewRefusal(s.co, s.ticket)).toBeNull();
  });
});

// BOS-2564: a test "reads the workflows" (BOS-2438) only when its text both reads repo files and
// names the workflow folder. Pure: the string decides, nothing on disk.
describe("BOS-2438: readsWorkflows", () => {
  it("is true for a test that reads files under .github/workflows", () => {
    expect(readsWorkflows(`const yml = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");`)).toBe(true);
    expect(readsWorkflows(`readdirSync(join(root, ".github", "workflows"))`)).toBe(true);
  });

  it("is false for a test that reads files elsewhere or never reads a file", () => {
    expect(readsWorkflows(`const text = readFileSync("src/app.ts", "utf8");`)).toBe(false);
    expect(readsWorkflows(`expect(1).toBe(2)`)).toBe(false);
    // Naming the folder without reading a file is not enough.
    expect(readsWorkflows(`".github/workflows"`)).toBe(false);
  });

  it("is false for empty text", () => {
    expect(readsWorkflows("")).toBe(false);
  });
});

describe("BOS-2880: hand-in with real GitHub CI state", () => {
  it("needsHold is true for a CI change, holdState goes waiting -> passed, and the hand-in is held", async () => {
    const s = await setup({ files: [wf], ci: "passed" });
    const preflight = ciPreflightService(s.db, { hosts: { ciStatus: async () => ({ state: "passed", waiting: [], failed: [] }), failures: async () => [] } as never, timing: FAST, wake: (_a, w) => void s.wakes.push(w), context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit: "mergecommit1", tree: "t", targetSha: "mainhead1" }), publish: s.publish, unpublish: s.unpublish }) });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    expect(await preflight.needsHold(t!, s.d)).toBe(true);
    expect(await preflight.holdState(s.ticket, "headcommit1")).toEqual({ state: "none" });
    const svc = checkRequestService(s.db, { diff: async () => s.d, preflight });
    expect(await svc.reviewRefusal(s.co, s.ticket, s.agent)).toBeNull();
    expect(await svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatchObject({ held: true });
    await settled(s);
    expect(await preflight.holdState(s.ticket, "headcommit1")).toEqual({ state: "passed" });
    expect(await preflight.needsHold(t!, s.d)).toBe(false);
  });

  it("a failed run reads as failed with the jobs named", async () => {
    const s = await setup({ files: [wf], ci: "failed" });
    await s.svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket });
    await settled(s);
    const preflight = ciPreflightService(s.db, { hosts: {} as never, timing: FAST, context: async () => null });
    expect(await preflight.holdState(s.ticket, "headcommit1")).toMatchObject({ state: "failed", detail: expect.stringMatching(/check-worker-image/) });
  });

  it("a branch with no CI or image files needs no hold", async () => {
    const s = await setup({ files: [{ path: "apps/server/src/x.ts", added: 1, removed: 0 }] });
    const preflight = ciPreflightService(s.db, { hosts: {} as never, timing: FAST, context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({}) as never, publish: s.publish, unpublish: s.unpublish }) });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    expect(await preflight.needsHold(t!, s.d)).toBe(false);
  });
});

// BOS-3873, seen 6 Dec 18:43-19:12: a server takeover. The new server's recover() pushed a fresh copy of the same head, GitHub
// cancelled the old server's run, and the old server (still polling) kept a "superseded" failure newer than the new run's start.
// The "Being checked" hold read that row as the answer and sent the ticket back on every move to review, with no new GitHub run.
describe("BOS-3873: a run replaced by a newer push on the same branch never moves the ticket", () => {
  const runs = [
    { id: 11, attempt: 1, name: "CI", event: "push", status: "completed", conclusion: "cancelled", headSha: "mergeA", headMessage: "x", createdAt: "2026-01-01T00:00:00Z" },
    { id: 12, attempt: 1, name: "CI", event: "push", status: "in_progress", conclusion: null, headSha: "mergeB", headMessage: "x", createdAt: "2026-01-01T00:01:00Z" },
  ];
  // One fake GitHub for both servers: mergeA's run is pending until `cancelA`, mergeB's until `passB`.
  const github = () => {
    const g = { cancelA: false, passB: false };
    const hosts = {
      ciStatus: async (_c: unknown, _t: string, sha: string) => {
        if (sha === "mainhead1") return { state: "none", waiting: [], failed: [] };
        if (sha === "mergeA") return g.cancelA ? { state: "cancelled", waiting: [], failed: [], cancelled: [{ id: 11, name: "images", url: "" }] } : { state: "pending", waiting: ["images"], failed: [] };
        return g.passB ? { state: "passed", waiting: [], failed: [] } : { state: "pending", waiting: ["images"], failed: [] };
      },
      workflowRuns: async () => runs,
      failures: async () => [],
      rerunRun: async () => true,
    };
    return { g, hosts };
  };
  const server = (s: Awaited<ReturnType<typeof setup>>, hosts: unknown, commit: string, extra: { settleHold?: (id: string) => "released" | "bounced" | "waiting" | "none"; logs?: string[] } = {}) => {
    const publish = vi.fn(async (): Promise<MergeResult> => ({ status: "published", branch: `bossman-ci/${s.ticket}`, commit, hasWorkflows: true }));
    const unpublish = vi.fn(async () => ({ status: "unpublished" }));
    const svc = ciPreflightService(s.db, {
      hosts: hosts as never,
      timing: FAST,
      wake: (_a, w) => void s.wakes.push(w),
      log: (l) => void extra.logs?.push(l),
      ...(extra.settleHold ? { settleHold: extra.settleHold } : {}),
      context: async () => ({ target: { cfg, token: "x" }, prepare: async () => ({ status: "prepared", commit, tree: "mergetree1", targetSha: "mainhead1" }), publish, unpublish }),
    });
    return { svc, publish, unpublish };
  };
  // recover() reads every ticket's rows: earlier tests' runs would be relaunched too, so these start from no rows at all.
  const alone = async () => {
    const s = await setup({ files: [wf] });
    await s.db.delete(checkResults);
    return s;
  };

  it("the old server's superseded run keeps no result, wakes no one and leaves the branch; the hold waits, then the newer run's pass releases it", async () => {
    const s = await alone();
    const { g, hosts } = github();
    const settles: string[] = [];
    const logs: string[] = [];
    const settleHold = () => (settles.push("settle"), "waiting" as const);
    const old = server(s, hosts, "mergeA", { settleHold, logs });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    await old.svc.start(t!, s.agent, s.d);
    await vi.waitFor(() => expect(old.publish).toHaveBeenCalled(), { timeout: 5000 });
    // The takeover: the new server finds a started run with no result and pushes its own copy of the same head.
    const neu = server(s, hosts, "mergeB", { settleHold });
    expect(await neu.svc.recover()).toMatchObject({ launched: 1 });
    await vi.waitFor(() => expect(neu.publish).toHaveBeenCalled(), { timeout: 5000 });
    g.cancelA = true;
    await vi.waitFor(() => expect(logs.some((l) => /replaced by a newer push \(mergeB\)/.test(l))).toBe(true), { timeout: 5000 });
    const rows = await s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, "ci_preflight")));
    expect(rows).toEqual([]);
    expect(old.unpublish).not.toHaveBeenCalled();
    expect(s.wakes).toEqual([]);
    expect(settles).toEqual([]);
    // Either server reads the head as still waiting (the old code read "failed" here and bounced the ticket).
    expect(await neu.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "waiting" });
    expect(await old.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "waiting" });
    g.passB = true;
    await vi.waitFor(async () => expect(await neu.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "passed" }), { timeout: 5000 });
    // BOS-4242: the branch is no longer removed at the run's end (the throttled sweep deletes it).
    expect(neu.unpublish).not.toHaveBeenCalled();
    expect(settles).toEqual(["settle"]);
  });

  it("a move to review on the same head while its run is going reuses that run: nothing new is pushed, and the hold waits", async () => {
    const s = await setup({ files: [wf] });
    const { g, hosts } = github();
    const one = server(s, hosts, "mergeB");
    const svc = checkRequestService(s.db, { diff: async () => s.d, preflight: one.svc });
    expect(await svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatchObject({ held: true });
    await vi.waitFor(() => expect(one.publish).toHaveBeenCalledTimes(1), { timeout: 5000 });
    // Sent back for some other reason and handed in again on the same head, then asked again by request_check.
    await s.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, s.ticket));
    expect(await svc.holdForReview({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatchObject({ held: true });
    expect(await svc.request({ companyId: s.co, agentId: s.agent, ticketId: s.ticket })).toMatch(/already running/);
    expect(await one.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "waiting" });
    expect(one.publish).toHaveBeenCalledTimes(1);
    g.passB = true;
    await vi.waitFor(async () => expect(await one.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "passed" }), { timeout: 5000 });
    expect(one.publish).toHaveBeenCalledTimes(1);
  });

  it("a superseded row kept before this fix is skipped: the hold waits and recovery runs the head again", async () => {
    const s = await alone();
    const { g, hosts } = github();
    g.passB = true;
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight_started", passed: false, detail: s.agent });
    await s.db.insert(checkResults).values({ companyId: s.co, ticketId: s.ticket, sha: "headcommit1", kind: "ci_preflight", passed: false, detail: `${SUPERSEDED_DETAIL} on the same branch (8923e6fb), so no test failed. Ask again with request_check.` });
    const neu = server(s, hosts, "mergeB");
    expect(await neu.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "waiting" });
    expect(await neu.svc.recover()).toMatchObject({ launched: 1 });
    await settled(s);
    expect(s.wakes[0]!.note).toMatch(/passed/);
    expect(await neu.svc.holdState(s.ticket, "headcommit1")).toEqual({ state: "passed" });
  });
});

// BOS-4423: the pre-flight push goes through the hourly GitHub write limiter (BOS-4241). Over the cap it waits: the ticket says so,
// and a run that is replaced (or released) while it waits is dropped from the queue without pushing or spending a slot.
describe("BOS-4423: a pre-flight push waiting for GitHub write budget", () => {
  // The app's own context (ci-preflight-context.ts) over a fake runner, so the signal and the wait callback are the ones the app passes.
  const rig = async (o: { rateLimit?: PreflightContextDeps["githubRateLimit"]; send?: () => Promise<MergeResult> } = {}) => {
    await (await shared).db.delete(checkResults); // recover() must see only this test's runs
    const s = await setup({ files: [wf] });
    const [t] = await s.db.select().from(tickets).where(eq(tickets.id, s.ticket));
    await s.db.update(projects).set({ repoUrl: "https://github.com/example-org/example-repo.git", gitHost: "github", gitApiBase: "https://api.example.com", githubCi: "every_merge" }).where(eq(projects.id, t!.projectId));
    // A pinned clock half an hour into this hour, moved only by the test; `wake` is the limiter's latest timer.
    const clock = { now: hourBucket(new Date()).getTime() + 1_800_000, wake: (): void => undefined };
    const newLimiter = () => githubWriteLimiter({ defaultCap: 1, now: () => clock.now, setTimer: (fn) => (clock.wake = fn), clearTimer: () => undefined });
    const limiter = newLimiter();
    await limiter.run({ kind: "push", token: "GIT_TOKEN", companyId: s.co }, async () => "used");
    const sent: string[] = [];
    const runner = {
      can: () => true,
      request: async (_id: string, build: (id: string) => { phase?: string; commit?: string }): Promise<MergeResult> => {
        const req = build("req-1");
        if (req.phase === "prepare") return { status: "prepared", commit: "mergecommit1", tree: "mergetree1", targetSha: "mainhead1" };
        sent.push(req.commit ?? "");
        if (o.send) return o.send();
        return { status: "published", branch: `bossman-ci/${s.ticket}`, commit: req.commit ?? "", hasWorkflows: true };
      },
    };
    const settleHold = vi.fn((_ticketId: string) => "none" as const);
    const service = (writes: ReturnType<typeof newLimiter>) =>
      ciPreflightService(s.db, {
        hosts: { ciStatus: async () => ({ state: "none" as const, waiting: [], failed: [] }), failures: async () => [] } as never,
        timing: FAST,
        wake: (_a, w) => void s.wakes.push(w),
        settleHold,
        context: preflightContext({
          db: s.db,
          runners: runner as never,
          env: async () => ({ GIT_TOKEN: "made-up-token" }),
          githubCalls: { record: async () => undefined },
          scanList: async () => null,
          scanListIsSet: async () => false,
          mergeWaitMs: 1000,
          githubWrites: writes,
          ...(o.rateLimit ? { githubRateLimit: o.rateLimit } : {}),
        }),
      });
    const lines = async () => (await s.db.select().from(activity).where(eq(activity.ticketId, s.ticket))).map((r) => r.summary).join("\n");
    const said = (re: RegExp | string) => vi.waitFor(async () => expect(await lines()).toMatch(re), { timeout: 5000 });
    const queued = (n: number, on = limiter) => vi.waitFor(() => expect(on.stats24h().queued).toBe(n), { timeout: 5000 });
    const results = async () => s.db.select().from(checkResults).where(and(eq(checkResults.ticketId, s.ticket), eq(checkResults.kind, "ci_preflight")));
    return { s, t: t!, clock, limiter, newLimiter, service, preflight: service(limiter), settleHold, sent, said, queued, results };
  };
  /** The waiting push left the queue: nothing was sent, no slot spent, no result kept and nobody woken. */
  const dropped = async (r: Awaited<ReturnType<typeof rig>>, why: string) => {
    await r.said(`cancelled while it waited for GitHub budget (${why}`);
    await r.queued(0);
    expect(r.limiter.stats24h().total).toBe(1);
    expect(r.sent).toEqual([]);
    expect(await r.results()).toEqual([]);
    expect(r.s.wakes).toEqual([]);
  };
  const RELEASED = "GitHub CI before review was released for this ticket";

  it("says on the ticket that it is waiting for GitHub budget, with the next slot; releasing the ticket drops it without pushing", async () => {
    const r = await rig();
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.said(`waiting for GitHub budget, next slot at ${formatBudgetClock(r.clock.now + 3_600_000)} UTC`);
    await r.queued(1);
    expect(r.sent).toEqual([]);
    // Released (the project's GitHub CI setting moved away): the queued push is cancelled at once.
    expect(await r.preflight.releaseProject(r.t.projectId, "GitHub CI turned off for the project")).toEqual([r.s.ticket]);
    await dropped(r, RELEASED);
  });

  it("a release drops an older commit's queued push while a newer commit still waits for its quick check, and a restart does not bring it back", async () => {
    const r = await rig();
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.queued(1);
    await r.preflight.start(r.t, r.s.agent, diff([wf], "headcommit2"));
    await r.queued(1); // no quick pass on the newer commit, so its run has not replaced the older one
    expect(await r.preflight.releaseProject(r.t.projectId, "GitHub CI turned off for the project")).toEqual([r.s.ticket]);
    await dropped(r, RELEASED);
    expect(await r.service(r.newLimiter()).recover()).toMatchObject({ launched: 0 });
  });

  it("a release drops the queued push even when the commit already has its answer", async () => {
    const r = await rig();
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.queued(1);
    await r.s.db.insert(checkResults).values({ companyId: r.s.co, ticketId: r.s.ticket, sha: "headcommit1", kind: "ci_preflight_na", passed: true, detail: "answered elsewhere" });
    expect(await r.preflight.releaseProject(r.t.projectId, "GitHub CI turned off for the project")).toEqual([]);
    await dropped(r, RELEASED);
  });

  it("the author's not-applicable mark on a newer commit drops the queued push, settles the hold, and a restart does not bring it back", async () => {
    const r = await rig();
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.queued(1);
    await r.preflight.start(r.t, r.s.agent, diff([wf], "headcommit2"), "comments only");
    expect(r.settleHold).toHaveBeenCalledWith(r.s.ticket);
    await dropped(r, "GitHub CI before review was marked not applicable");
    expect(await r.service(r.newLimiter()).recover()).toMatchObject({ launched: 0 });
  });

  it("cancelling also ends a push that waits for GitHub's own rate limit to lift", async () => {
    let waiting = false;
    const r = await rig({
      rateLimit: {
        wait: (_repo, o) =>
          new Promise<number>((_resolve, reject) => {
            waiting = true;
            o?.signal?.addEventListener("abort", () => reject(new GithubWaitCancelled("GitHub rate-limit wait aborted")));
          }),
        record: async () => null,
      },
    });
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 5000 });
    await r.preflight.releaseProject(r.t.projectId, "GitHub CI turned off for the project");
    await dropped(r, RELEASED);
  });

  it("a push that was already sent and then failed is not called cancelled, even when released meanwhile", async () => {
    let fail: (() => void) | undefined;
    const r = await rig({ send: () => new Promise<MergeResult>((_resolve, reject) => (fail = () => reject(new Error("couldn't push: the connection was reset")))) });
    r.clock.now += 3_600_000; // the slot used by the rig has passed: the push goes at once
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await vi.waitFor(() => expect(fail).toBeDefined(), { timeout: 5000 });
    await r.preflight.releaseProject(r.t.projectId, "GitHub CI turned off for the project");
    fail!();
    await r.said("GitHub CI before review: failed");
    expect(await r.results()).toMatchObject([{ passed: false }]);
  });

  it("after a restart the run waits again, says so on the ticket, and sends exactly one push when the slot opens", async () => {
    const r = await rig();
    // The write that used the cap, as the app counts it: the new process seeds its limiter from this row.
    await r.s.db.insert(githubCallCounts).values({ companyId: r.s.co, projectId: r.t.projectId, hour: hourBucket(new Date(r.clock.now)), tokenName: "GIT_TOKEN", kind: "push", result: "ok", count: 1 });
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.queued(1);
    r.limiter.close();

    const limiter = r.newLimiter();
    await limiter.seedFromDb(r.s.db, r.clock.now);
    expect(await r.service(limiter).recover()).toMatchObject({ launched: 1 });
    await r.queued(1, limiter);
    const slot = Date.parse(limiter.stats24h().nextSlotAt!);
    await r.said(`waiting for GitHub budget, next slot at ${formatBudgetClock(slot)} UTC`);
    expect(r.sent).toEqual([]);
    r.clock.now = slot;
    r.clock.wake();
    await settled(r.s);
    expect(r.sent).toEqual(["mergecommit1"]);
    expect(await r.results()).toMatchObject([{ passed: true, sha: "headcommit1" }]);
  });

  it("a newer run for the same ticket aborts the older push still waiting: it never pushes, spends no slot, and keeps no result", async () => {
    const r = await rig();
    await r.preflight.start(r.t, r.s.agent, r.s.d);
    await r.queued(1);
    // A new commit: its quick check passed, so its GitHub run starts and replaces the older one.
    await r.s.db.insert(checkJobs).values({ companyId: r.s.co, projectId: r.t.projectId, ticketId: r.s.ticket, kind: "pre_review", scope: "quick", commit: "headcommit2", tree: "tree-headcommit2", state: "passed" });
    const newer = diff([wf], "headcommit2");
    await r.preflight.start(r.t, r.s.agent, newer);
    await r.said(/push for commit headcom\w* was cancelled while it waited for GitHub budget \(a newer run for commit headcomm\w* replaced it\)/);
    // Only the newer run's push is left in the queue (the older one left it when it was aborted), and nothing was sent.
    await r.queued(1);
    expect(r.limiter.stats24h().total).toBe(1);
    expect(r.sent).toEqual([]);
    expect(await r.results()).toEqual([]);
    expect(r.s.wakes).toEqual([]);
    // Clean up: release the newer run's wait too.
    await r.preflight.releaseProject(r.t.projectId, "test over");
    await r.queued(0);
  });
});

describe("the images_paths copy", () => {
  it("matches the changes job in ci.yml", () => {
    const yml = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const found = /images_paths='([^']+)'/.exec(yml);
    expect(found, "ci.yml should set images_paths in single quotes").toBeTruthy();
    // Same pattern, whatever the escaping of "/" and ".": compare with backslashes removed.
    expect(CI_IMAGES_PATHS.source.replace(/\\/g, "")).toBe(found![1]!.replace(/\\/g, ""));
    expect(touchesGithubOnlyJobs(["README.md"])).toBe(false);
  });
});
