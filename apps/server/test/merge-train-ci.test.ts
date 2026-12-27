// BOS-2360: the merge train with "Wait for GitHub CI" on. Each seated member pushes its own stacked merge commit for GitHub CI
// beside its own check, and a GitHub pass on a member behind covers the members ahead of it (its tree holds their changes).
// Through the real landing code and check queue (PGlite), with a fake runner that models git as merge-train-landing.test.ts
// does (a commit holds a set of tickets; finish pushes only on the expected base) and a fake GitHub whose runs pass or fail
// by the tickets in the pushed commit.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, inArray } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "15";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "15";
  process.env.BOSSMAN_TRAIN_TRIAL_MIN_MS = "15";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { createLeader } from "../src/leader.js";
import { trainSeatList } from "../src/services/stuck-line-reconcile.js";
import { activity, checkJobs, checkResults, decisions, projects, reviewRequests, settings, ticketDependencies, tickets } from "../src/db/schema.js";
import { URGENT_YIELD_STOP_TEXT } from "../src/services/merge-rounds.js";
import { checkQueue, FIX_FIRST_TEXT } from "../src/services/check-queue.js";
import { resetTrains } from "../src/services/merge-train.js";
import { lineEvent } from "../src/services/merge-line.js";
import { overlapHold } from "../src/services/overlap-hold.js";
import { answerTrial, clashOnSharedFiles, fakeTrialRunner } from "./helpers/trial-runner.js";
import { holdView } from "../src/services/review-holds.js";
import { setInfraRetryBase } from "../src/services/review.js";

type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx | undefined;
afterEach(async () => {
  // Wait for the fake check runner's loop to end (it is the only thing still writing to the database), not a fixed pause.
  await ctx?.stopJobs();
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const DIFF: WorkspaceDiff = { baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: [{ path: "src/a.ts", added: 1, removed: 0 }], diff: "diff --git a/src/a.ts b/src/a.ts", truncated: false };
const hex = (n: number) => n.toString(16).padStart(40, "0");
const FLAKY_TEST = "apps/server/test/flaky.test.ts";

/** A model of the repo: commits hold a set of tickets; a tree is the sorted set (as in merge-train-landing.test.ts). */
function fakeGit() {
  let n = 1;
  const commits = new Map<string, { base: string | null; has: string[] }>();
  const root = hex(n++);
  commits.set(root, { base: null, has: [] });
  const g = {
    main: root,
    pushes: [] as Array<{ ticket: string; commit: string; parent: string | null }>,
    seen: [] as Array<{ phase: string; ticket: string; base?: string; expectBase?: string }>,
    treeOf: (has: string[]) => `tree:${[...has].sort().join(",")}`,
    has: (c: string) => commits.get(c)?.has ?? [],
    onMain(c: string): boolean {
      for (let x: string | null = c; x; x = commits.get(x)?.base ?? null) if (x === g.main) return true;
      return false;
    },
    prepare(ticket: string, base?: string) {
      const on = base ?? g.main;
      if (!commits.has(on) || !g.onMain(on)) return { status: "main_moved" };
      const has = [...new Set([...g.has(on), ticket])];
      const commit = hex(n++);
      commits.set(commit, { base: on, has });
      return { status: "prepared", commit, tree: g.treeOf(has), targetSha: on, branchSha: DIFF.head };
    },
    /** BOS-4239: someone else's merge lands on main (as `who`), outside the train. */
    advance(who: string) {
      const has = [...new Set([...g.has(g.main), who])];
      const commit = hex(n++);
      commits.set(commit, { base: g.main, has });
      g.main = commit;
    },
    finish(ticket: string, commit: string, tree: string, expectBase?: string) {
      if (expectBase && g.main !== expectBase) return { status: "main_moved" };
      const has = [...new Set([...g.has(g.main), ticket])];
      if (g.treeOf(has) !== tree) return { status: "main_moved" };
      const same = commits.get(commit)?.base === g.main;
      const pushed = same ? commit : hex(n++);
      if (!same) commits.set(pushed, { base: g.main, has });
      g.pushes.push({ ticket, commit: pushed, parent: g.main });
      g.main = pushed;
      return { status: "merged", commit: pushed };
    },
  };
  return g;
}

type RunState = "running" | "passed" | "failed";

/**
 * A fake GitHub. Every pushed commit gets one workflow run; `ci(has, who, nth)` says how it looks on the nth read (has: the
 * tickets in the commit, who: the ticket that pushed it). After "re-run failed jobs", `retried` says how the retry ends.
 * `named`: a failure's annotation names FLAKY_TEST (the token has Checks), so the gate's flake handling (BOS-1733) applies.
 */
function fakeGitHub(git: ReturnType<typeof fakeGit>) {
  const pushed = new Map<string, { who: string; id: number }>();
  /** The bossman-ci branches that exist on the fake host: name -> the commit it holds. */
  const branches = new Map<string, string>();
  const reads = new Map<string, number>();
  const state = {
    ci: (_has: string[], _who: string, _nth: number): RunState => "passed",
    retried: (_has: string[], _who: string): RunState => "passed",
    named: false,
    retriedRuns: new Set<number>(),
    failedReruns: [] as string[],
    cancels: [] as string[],
    /** BOS-4388: how many times the throttled bossman-ci delete pass (BOS-4242) listed the repo's bossman-ci branches. */
    ciBranchLists: 0,
    /** BOS-4388: the bossman-ci branches the delete pass removed, in order. */
    deletedBranches: [] as string[],
    /** Every read result, in order: who pushed the commit and what it showed. */
    seen: [] as Array<{ who: string; state: RunState }>,
  };
  let nextId = 100;
  const runOf = (id: number) => [...pushed.entries()].find(([, p]) => p.id === id);
  const stateOf = (sha: string): RunState => {
    const p = pushed.get(sha)!;
    const has = git.has(sha);
    if (state.retriedRuns.has(p.id)) return state.retried(has, p.who);
    const nth = (reads.get(sha) ?? 0) + 1;
    reads.set(sha, nth);
    return state.ci(has, p.who, nth);
  };
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (/\/git\/matching-refs\/heads\/bossman-ci/.test(url)) {
      state.ciBranchLists++;
      return json(200, [...branches.entries()].map(([branch, sha]) => ({ ref: `refs/heads/${branch}`, object: { sha } })));
    }
    // BOS-4388: the throttled delete pass removes a pushed branch: DELETE /git/refs/heads/bossman-ci/<ticket id>.
    const del = /\/git\/refs\/heads\/(bossman-ci\/[^/?]+)$/.exec(url);
    if (del && init?.method === "DELETE") {
      const branch = decodeURIComponent(del[1]!);
      branches.delete(branch);
      state.deletedBranches.push(branch);
      return json(204);
    }
    const cancel = /\/actions\/runs\/(\d+)\/cancel$/.exec(url);
    if (cancel) {
      state.cancels.push(runOf(Number(cancel[1]))?.[1].who ?? "?");
      return json(202, {});
    }
    const rerun = /\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(url);
    if (rerun && init?.method === "POST") {
      state.failedReruns.push(runOf(Number(rerun[1]))?.[1].who ?? "?");
      state.retriedRuns.add(Number(rerun[1]));
      return json(201, {});
    }
    const runs = /\/actions\/runs\?head_sha=([0-9a-f]+)/.exec(url);
    if (runs) {
      const sha = runs[1]!;
      const p = pushed.get(sha);
      if (!p) return json(200, { total_count: 0, workflow_runs: [] });
      const s = stateOf(sha);
      state.seen.push({ who: p.who, state: s });
      const run = { id: p.id, name: "CI", workflow_id: 7, event: "push", head_sha: sha, created_at: "2026-11-23T10:00:00Z", html_url: `https://github.com/example/customer-app/actions/runs/${p.id}`, status: s === "running" ? "in_progress" : "completed", conclusion: s === "running" ? null : s === "passed" ? "success" : "failure" };
      return json(200, { total_count: 1, workflow_runs: [run] });
    }
    const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
    if (jobs) {
      const id = Number(jobs[1]);
      return json(200, { jobs: [{ id: id * 10, name: "check", status: "completed", conclusion: "failure", html_url: "", runner_name: "GitHub Actions 1", steps: [{ number: 1, name: "Run tests", status: "completed", conclusion: "failure" }] }] });
    }
    if (/\/check-runs\/\d+\/annotations/.test(url)) return state.named ? json(200, [{ path: FLAKY_TEST, annotation_level: "failure", message: "1 test failed", start_line: 1, end_line: 1 }]) : json(403, { message: "Resource not accessible by personal access token" });
    if (/\/actions\/jobs\/\d+\/logs/.test(url)) return json(404, { message: "Not Found" });
    if (/\/actions\/workflows\/\d+\/runs/.test(url)) return json(200, { total_count: 0, workflow_runs: [] });
    if (/\/actions\/runs\?branch=/.test(url)) return json(200, { total_count: 0, workflow_runs: [] });
    return json(404, { message: `no fake for ${url}` });
  }) as typeof globalThis.fetch;
  const publish = (sha: string, who: string, branch?: string) => {
    if (!pushed.has(sha)) pushed.set(sha, { who, id: nextId++ });
    if (branch) branches.set(branch, sha);
  };
  return { fetch, state, publish, pushed, branches };
}

/**
 * holdJobs: these tickets' merge check jobs start and keep running (never end by themselves). afterGatePassMs: BOS-3542's cap.
 * served (BOS-3983): a queued job starts only when the real queue serves it (its status order, which is servable(): a red main
 * holds back every merge job without fixesMain). parkJobs: these tickets' queued merge jobs are left queued.
 */
async function setup(opts: { slots?: number; train?: boolean; holdJobs?: (who: string) => boolean; afterGatePassMs?: number; served?: boolean; parkJobs?: (who: string) => boolean; leader?: boolean; /** BOS-4657: the runner answers trial merges; every shared file really clashes. */ trialMerges?: boolean } = {}) {
  resetTrains();
  const git = fakeGit();
  const gh = fakeGitHub(git);
  const { db, close } = await openPglite();
  // BOS-4239: with `leader`, a test hands over (`lead.on = false`, the blue/green switch on this copy) and `promote` starts the
  // copy now in charge on the same database: a fresh process, so a fresh train, resuming the approved merges (DR-026).
  let lead = { on: true };
  const appOpts = { db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: gh.fetch, ciTiming: { pollMs: 10, graceMs: 2_000, ceilingMs: 20_000, retryMs: 5, ...(opts.afterGatePassMs ? { afterGatePassMs: opts.afterGatePassMs } : {}) } };
  const mkApp = () => buildApp({ ...appOpts, leader: { ...createLeader(), isLeader: () => lead.on } });
  let built = await buildApp({ ...appOpts, ...(opts.leader ? { leader: { ...createLeader(), isLeader: () => lead.on } } : {}) });
  const others: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  const { secret } = (await req("POST", "/api/secrets", { name: "GitHub", kind: "generic", value: "made-up-token-value" })).json();
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  const { secret: ciSecret } = (await req("POST", "/api/secrets", { name: "GitHub CI", kind: "generic", value: "made-up-ci-token-value" })).json();
  await req("POST", `/api/secrets/${ciSecret.id}/grants`, { companyId: company.id, envName: "GIT_CI_TOKEN" });
  expect((await req("PATCH", `/api/projects/${project.id}`, { githubCi: "every_merge" })).statusCode).toBe(200);
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const names = new Map<string, string>(); // ticket id -> A, B, C
  /** BOS-3192: the runner's next answer to this ticket's merge call of this phase is this error (a git host blip), once each. */
  const faults: Array<{ who: string; phase: string; error: string }> = [];
  const connect = (b: typeof built) => b.runners.connect(
    reg.runnerId,
    (c: RunnerCommand) => {
      const requestId = (c as { requestId: string }).requestId;
      const reply = (data: unknown) => queueMicrotask(() => b.runners.resolveReply({ requestId, ok: true, data }));
      if (c.type === "workspace.diff") reply(DIFF);
      if (c.type === "workspace.trialMerge") void answerTrial(c, clashOnSharedFiles(db)).then(reply);
      if (c.type === "workspace.carried") reply({ carried: [] });
      if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
      if (c.type === "workspace.merge") {
        const x = c as unknown as { ticketId: string; phase?: string; tree?: string; commit?: string; base?: string; expectBase?: string };
        const who = names.get(x.ticketId)!;
        git.seen.push({ phase: x.phase ?? "", ticket: who, ...(x.base ? { base: x.base } : {}), ...(x.expectBase ? { expectBase: x.expectBase } : {}) });
        const f = faults.findIndex((y) => y.who === who && y.phase === (x.phase ?? ""));
        if (f >= 0) {
          const { error } = faults.splice(f, 1)[0]!;
          queueMicrotask(() => b.runners.resolveReply({ requestId, ok: false, error }));
        } else if (x.phase === "publish") {
          gh.publish(x.commit!, who, `bossman-ci/${x.ticketId}`);
          reply({ status: "published", branch: `bossman-ci/${x.ticketId}`, commit: x.commit, hasWorkflows: true });
        } else if (x.phase === "unpublish") reply({ status: "unpublished", branch: `bossman-ci/${x.ticketId}` });
        else reply(x.phase === "prepare" ? git.prepare(who, x.base) : git.finish(who, x.commit!, x.tree!, x.expectBase));
      }
      return true;
    },
    // Deliberately omit "check-jobs": this harness drives `checkJobs` directly via `jobLoop` (honouring `parkJobs`/`holdJobs`)
    // and ignores `check.run`. Advertising "check-jobs" lets the real `checkDispatcher.pump()` (e.g. from `cancelCheck` when a
    // ticket leaves review) claim parked jobs and set `startedAt`, tripping `train.checkStarted` before `parkJobs` releases them.
    ["carried-check", "merge-base", "merge-pin", "ci-publish", ...(opts.trialMerges ? (["trial-merge"] as const) : [])],
  );
  connect(built);
  /** BOS-4239: the copy now in charge after a hand-over, on the same database and runner, with a fresh train. */
  const promote = async () => {
    resetTrains();
    const b = await buildApp(appOpts);
    others.push(b);
    connect(b);
    return b;
  };
  await db.insert(settings).values({ key: "check_slots", value: opts.slots ?? 3 });
  // BOS-3859: these landings are about stacks of three, so the unproven cap is lifted (merge-train-landing.test.ts tests the real one).
  await db.insert(settings).values({ key: "merge_train_unproven_cap", value: 20 });
  await db.insert(settings).values({ key: "merge_train", value: opts.train ?? true });
  const ticket = async (name: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title: `Ticket ${name}`, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}` }).where(eq(tickets.id, t.id));
    names.set(t.id, name);
    return t.id;
  };
  const waitFor = async (what: () => Promise<boolean> | boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  };
  const approve = async (id: string) => {
    const res = await req("POST", `/api/tickets/${id}/review`, { verdict: "approved" });
    expect(res.statusCode).toBe(202);
  };
  /** A passed review round, as reviewers leave it: what the Merges tab's waiting list and a promotion's resume read. */
  const reviewed = async (id: string) => {
    await db.insert(reviewRequests).values({ ticketId: id, kind: "code", reviewerAgentId: worker.id, round: 1, seq: 0, status: "approved", decidedAt: new Date() });
  };
  const outcome = async (id: string) => {
    let out: string | undefined;
    await waitFor(async () => {
      const { landing } = (await req("GET", `/api/tickets/${id}/landing`)).json() as { landing?: { state: string; outcome: string } };
      if (landing?.state === "finished") out = landing.outcome;
      return !!out;
    }, 20_000);
    return out;
  };
  /** Plays the check runner: every queued merge job (the gate's own check, and its re-run of GitHub's failed tests) passes. */
  let stopped = false;
  const jobLoop = (async () => {
    while (!stopped) {
      const queued = await db.select().from(checkJobs).where(and(inArray(checkJobs.state, ["queued", "running"]), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt)).catch(() => []);
      const serves = opts.served ? new Set((await checkQueue(db).status(company.id).catch(() => ({ queued: [] }))).queued.map((q) => q.id)) : null;
      for (const j of queued) {
        if (j.state === "queued" && (opts.parkJobs?.(names.get(j.ticketId) ?? "") || (serves && !serves.has(j.id)))) continue;
        if (opts.holdJobs?.(names.get(j.ticketId) ?? "")) {
          if (j.state === "queued") await db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(and(eq(checkJobs.id, j.id), eq(checkJobs.state, "queued"))).catch(() => undefined);
          continue;
        }
        await db.update(checkJobs).set({ state: "passed", exitCode: 0, logTail: "ok", startedAt: new Date(), endedAt: new Date() }).where(and(eq(checkJobs.id, j.id), inArray(checkJobs.state, ["queued", "running"]))).catch(() => undefined);
      }
      // test-lines-ok: the fake check runner's poll interval inside its `while (!stopped)` loop, not a wait for readiness.
      await new Promise((r) => setTimeout(r, 30));
    }
  })();
  const events = async (id: string, event: string) => (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, id), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  const allEvents = async (event: string) => (await db.select({ detail: activity.detail }).from(activity).where(eq(activity.kind, "merge_line"))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  const summaries = async (id: string) => (await db.select({ summary: activity.summary }).from(activity).where(eq(activity.ticketId, id))).map((r) => r.summary ?? "");
  const stateOf = async (id: string) => (await db.select({ s: tickets.systemState }).from(tickets).where(eq(tickets.id, id)))[0]?.s;
  const restart = async () => {
    lead.on = false;
    expect(await waitFor(() => built.review.runningMerges().length === 0, 10_000)).toBe(true);
    await built.app.close();
    resetTrains();
    lead = { on: true };
    built = await mkApp();
    connect(built);
    return built;
  };
  const out = { get app() { return built.app; }, close: async () => {
    for (const b of others) await b.app.close();
    await close();
  }, stopJobs: async () => {
    stopped = true;
    await jobLoop;
  }, db, git, gh, req, ticket, approve, outcome, waitFor, names, events, allEvents, summaries, stateOf, companyId: company.id, projectId: project.id, workerId: worker.id, get serverStatus() { return built.serverStatus; }, get scheduler() { return built.scheduler; }, faults, lead, promote, reviewed, restart };
  ctx = out;
  return out;
}

/** Approve in this order, each once the one before has prepared, so the train's order is the approval order. */
async function approveInOrder(c: Ctx, ids: string[]) {
  for (const id of ids) {
    const who = c.names.get(id)!;
    await c.approve(id);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === who))).toBe(true);
  }
}

/**
 * BOS-4239: approve each only once the one before has pushed its merge copy to GitHub (a ticket approved after the one ahead
 * was already running on GitHub). Each is then the last of its stack when its check starts, so each has its own run: the
 * shape the tests below about a head's own run need. Approved together, only the last member pushes (ciPlan).
 */
async function approveOneByOne(c: Ctx, ids: string[]) {
  for (const id of ids) {
    const who = c.names.get(id)!;
    await c.approve(id);
    expect(await c.waitFor(() => [...c.gh.pushed.values()].some((p) => p.who === who))).toBe(true);
  }
}

describe("merge train with GitHub CI gating (BOS-2360)", () => {
  it("three approved tickets land in order on one overlapping set of GitHub runs: no rebuild, no landing turn", async () => {
    // Approved one by one, each already running on GitHub when the next joins: each has its own run.
    const c = await setup();
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveOneByOne(c, [a, b, d]);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    // Each push is the stacked commit itself, a fast-forward on the one before, on exactly the base it was prepared on.
    for (let i = 1; i < c.git.pushes.length; i++) expect(c.git.pushes[i]!.parent).toBe(c.git.pushes[i - 1]!.commit);
    expect(c.git.seen.filter((s) => s.phase === "finish").every((s) => !!s.expectBase)).toBe(true);
    // One GitHub run per ticket, each on its stacked commit (C's holds A and B too).
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["A", "B", "C"]);
    expect([...c.gh.pushed.keys()].map((sha) => c.git.has(sha).sort().join(""))).toEqual(["A", "AB", "ABC"]);
    // The one-at-a-time path's rebuild chase and landing turn never happen.
    expect(await c.allEvents("rebuilt")).toEqual([]);
    expect(await c.allEvents("landing_turn")).toEqual([]);
    expect(await c.allEvents("restacked")).toEqual([]);
    // server_status says the switch is on, so nobody has to infer it from the records.
    expect(((await c.serverStatus.status(c.companyId)) as { mergeTrainOn: unknown }).mergeTrainOn).toBe(true);
  }, 60_000);

  it("a pass on the tail covers the tickets ahead: they land without waiting for their own runs, which are cancelled", async () => {
    const c = await setup();
    // A's and B's own runs never finish; C's (which holds A and B) passes.
    c.gh.state.ci = (_has, who) => (who === "C" ? "passed" : "running");
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    // A and B were already running on GitHub when the next joined (approved together they push nothing: see BOS-4239 below).
    await approveOneByOne(c, [a, b, d]);
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    const cCommit = [...c.gh.pushed.entries()].find(([, p]) => p.who === "C")![0];
    for (const id of [a, b]) {
      expect(await c.events(id, "ci_covered")).toEqual([expect.objectContaining({ by: d, commit: cCommit })]);
      // The pass row names the covering commit, so nothing reads it as a run of its own.
      const rows = await c.db.select({ detail: checkResults.detail }).from(checkResults).where(and(eq(checkResults.ticketId, id), eq(checkResults.kind, "ci")));
      expect(rows).toEqual([{ detail: `covered by ${cCommit}` }]);
      expect((await c.summaries(id)).some((s) => /is covered by .*GitHub run/.test(s) && /cancelled its GitHub run/.test(s))).toBe(true);
    }
    expect(c.gh.state.cancels.sort()).toEqual(["A", "B"]);
    expect(await c.events(d, "ci_covered")).toEqual([]);
  }, 60_000);

  it("a real failure in the middle: B goes back with GitHub's failure, A lands, C restacks onto A without charge and lands", async () => {
    const c = await setup();
    // B breaks GitHub CI: any commit holding B fails. A's run passes. Nothing finishes until C's stacked commit is pushed,
    // so all three are in the train together.
    const cIn = () => [...c.gh.pushed.values()].some((p) => p.who === "C");
    c.gh.state.ci = (has) => (!cIn() ? "running" : has.includes("B") ? "failed" : "passed");
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [a, b, d]);
    expect(await c.outcome(b)).toBe("verify_failed");
    expect([await c.outcome(a), await c.outcome(d)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "C"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "C"]);
    expect(await c.stateOf(b)).toBe("in_progress");
    expect(await c.stateOf(d)).toBe("done");
    // C was not sent back for B's failure: it restacked and its new run (without B) passed.
    expect((await c.events(d, "restacked")).length).toBeGreaterThan(0);
    const bBack = await c.db.select({ passed: checkResults.passed }).from(checkResults).where(and(eq(checkResults.ticketId, d), eq(checkResults.kind, "ci"), eq(checkResults.passed, false)));
    expect(bBack).toEqual([]);
    // B went back on GitHub's failure (today's ciVerdict), once.
    const bFailed = await c.db.select({ passed: checkResults.passed }).from(checkResults).where(and(eq(checkResults.ticketId, b), eq(checkResults.kind, "ci")));
    expect(bFailed).toEqual([{ passed: false }]);
    expect((await c.events(b, "left")).length).toBe(1);
  }, 60_000);

  it("the head's run fails once while the tail's passes: the head is covered and lands, nobody is sent back", async () => {
    const c = await setup();
    let bPassed = false;
    c.gh.state.ci = (_has, who) => {
      if (who === "B") return (bPassed = true), "passed";
      return bPassed ? "failed" : "running";
    };
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    expect(await c.events(a, "ci_covered")).toEqual([expect.objectContaining({ by: b })]);
    expect(await c.allEvents("attempt_failed")).toEqual([]);
  }, 60_000);

  it("a GitHub flake on a stacked run is retried (BOS-2345), not blamed on any ticket, and reported to the CEO", async () => {
    const c = await setup();
    c.gh.state.named = true;
    // A's first run fails in a test file the branch doesn't change; the retry passes. B's run stays running until A has
    // landed, so A lands on its own retry, not on a cover. (Gating on A's pass being seen raced on a slow machine: B's pass
    // could be read before A's wait ended and cover it; BOS-3192 squeeze run.)
    const aLanded = () => c.git.pushes.some((p) => p.ticket === "A");
    c.gh.state.ci = (_has, who) => (who === "A" ? "failed" : aLanded() ? "passed" : "running");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveOneByOne(c, [a, b]);
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.gh.state.failedReruns).toEqual(["A"]);
    expect(await c.events(a, "ci_covered")).toEqual([]);
    expect(await c.allEvents("attempt_failed")).toEqual([]);
    const flaky = await c.db.select({ title: tickets.title }).from(tickets).where(eq(tickets.title, `Flaky on GitHub: ${FLAKY_TEST}`));
    expect(flaky.length).toBe(1);
  }, 60_000);

  it("a pass behind covers a member while its GitHub flake retry still runs: it lands and the flaky test still reaches the CEO", async () => {
    const c = await setup();
    c.gh.state.named = true;
    // A's first run fails in a test file the branch doesn't change; its retry never ends. B passes once A's retry was asked
    // for, so B's pass covers A in the middle of the retry (Jane's review, BOS-2360).
    c.gh.state.retried = () => "running";
    c.gh.state.ci = (_has, who) => (who === "A" ? "failed" : c.gh.state.failedReruns.length ? "passed" : "running");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveOneByOne(c, [a, b]);
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.gh.state.failedReruns).toEqual(["A"]);
    expect(await c.events(a, "ci_covered")).toEqual([expect.objectContaining({ by: b })]);
    expect(await c.allEvents("attempt_failed")).toEqual([]);
    const flaky = await c.db.select({ title: tickets.title }).from(tickets).where(eq(tickets.title, `Flaky on GitHub: ${FLAKY_TEST}`));
    expect(flaky.length).toBe(1);
  }, 60_000);

  it("the tail fails while the head is still running: it waits; when the head fails for real, the tail restacks without it and lands", async () => {
    const c = await setup();
    let bFailedSeen = false;
    c.gh.state.ci = (has, who) => {
      if (who === "B") {
        if (has.includes("A")) return (bFailedSeen = true), "failed";
        return "passed";
      }
      return bFailedSeen ? "failed" : "running";
    };
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.outcome(a)).toBe("verify_failed");
    expect(await c.outcome(b)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    expect(await c.stateOf(b)).toBe("done");
    expect((await c.events(b, "restacked")).length).toBeGreaterThan(0);
  }, 60_000);
});

// BOS-4239 (amends DR-073 rule 2): a member with a member stacked behind it pushes nothing to GitHub; the last of the stack pushes
// once the stack's checks have begun, and its pass covers the members ahead. Before, every seat pushed its own copy seconds after
// it was prepared (1 to 11 Dec: 1.53 GitHub waits per merge; 11 Dec 10:13:34 to 10:13:54, five seats filled at once, five pushes).
describe("merge train: one GitHub push per stack (BOS-4239)", () => {
  const ciWaits = async (c: Ctx, id: string) => (await c.events(id, "ci_wait_started")).length;

  it("criterion 1: five seats filled at once (as after a takeover or a main move) make one GitHub push, and all five land on it", async () => {
    let release = false;
    const c = await setup({ slots: 5, parkJobs: () => !release });
    const ids = [];
    for (const n of ["A", "B", "C", "D", "E"]) ids.push(await c.ticket(n));
    await approveInOrder(c, ids);
    // Nothing is pushed before any check of the stack has started (old code: five pushes by now).
    expect(await c.waitFor(() => c.gh.pushed.size > 0, 500)).toBe(false);
    release = true;
    for (const id of ids) expect(await c.outcome(id)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C", "D", "E"]);
    // One run, on the last member's copy, which holds all five changes.
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["E"]);
    expect([...c.gh.pushed.keys()].map((sha) => c.git.has(sha).sort().join(""))).toEqual(["ABCDE"]);
    const eCommit = [...c.gh.pushed.keys()][0]!;
    // Criterion 2: the members ahead have no GitHub wait of their own and land on E's pass, recorded as covered.
    for (const id of ids.slice(0, 4)) {
      expect(await ciWaits(c, id)).toBe(0);
      expect(await c.events(id, "ci_covered")).toEqual([expect.objectContaining({ by: ids[4], commit: eCommit })]);
      // (The "rides on E's run" note is written only while E's run is under way; here it passes on its first read, so a member
      // may be covered before it ever saw that run pending. The test below waits on a run that is still going.)
    }
    expect(await ciWaits(c, ids[4]!)).toBe(1);
    expect(c.gh.state.cancels).toEqual([]);
  }, 60_000);

  it("criterion 1: main moves once under five queued tickets: the rebuilt batch is pushed to GitHub once, and all five land on it", async () => {
    let release = false;
    const c = await setup({ slots: 5, parkJobs: () => !release });
    const ids = [];
    for (const n of ["A", "B", "C", "D", "E"]) ids.push(await c.ticket(n));
    await approveInOrder(c, ids);
    // Another merge lands on main while all five checks still wait for a slot.
    c.git.advance("X");
    release = true;
    for (const id of ids) expect(await c.outcome(id)).toBe("merged");
    expect(c.git.has(c.git.main).sort().join("")).toBe("ABCDEX");
    // Every push GitHub got. The train learns that main moved only when the head's push to main is refused, so the stack's
    // first copy (without X) went out when the head's check started, as any push made before that would. The batch rebuilt on
    // the moved main is then pushed once, by its last member: D does not push while E still waits to restack onto it. (Old
    // code: five copies without X, then one per member again as each restacked.)
    const pushed = [...c.gh.pushed.entries()].map(([sha, p]) => ({ who: p.who, has: c.git.has(sha).sort().join("") }));
    expect(pushed).toEqual([{ who: "E", has: "ABCDE" }, { who: "E", has: "ABCDEX" }]);
    for (const id of ids.slice(0, 4)) expect(await ciWaits(c, id)).toBe(0);
  }, 60_000);

  it("the tail fails on GitHub: the member ahead then pushes its own copy and lands on its own pass; the tail goes back", async () => {
    let release = false;
    const c = await setup({ parkJobs: () => !release });
    // B breaks GitHub CI: any commit holding B fails, A's own copy passes.
    c.gh.state.ci = (has) => (has.includes("B") ? "failed" : "passed");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    release = true;
    expect(await c.outcome(a)).toBe("merged");
    expect(await c.outcome(b)).toBe("verify_failed");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    // B's run (holding A and B) first; A's own only after B's failed.
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["B", "A"]);
    expect([...c.gh.pushed.keys()].map((sha) => c.git.has(sha).sort().join(""))).toEqual(["AB", "A"]);
    expect(await c.events(a, "ci_covered")).toEqual([]);
    expect(await ciWaits(c, a)).toBe(1);
  }, 60_000);

  it("the member behind leaves before any check starts: the member ahead pushes its own copy once its check starts, and lands", async () => {
    let release = false;
    const c = await setup({ parkJobs: () => !release });
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, b));
    expect(await c.outcome(b)).not.toBe("merged");
    // Still nothing pushed: A's own check has not started (wait a beat so a stray check-start or push would be caught).
    expect(await c.waitFor(() => c.gh.pushed.size > 0, 200)).toBe(false);
    release = true;
    expect(await c.outcome(a)).toBe("merged");
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["A"]);
  }, 60_000);

  // Rod's and Dougal's review: a seat that stops deferring must not stay "deferred", or the stuck-line reconcile skips it
  // (seat-no-check, passed-not-landed) though nobody runs GitHub for it.
  it("the member behind leaves: the member ahead stops being listed as deferred for the stuck-line reconcile", async () => {
    let release = false;
    const c = await setup({ parkJobs: () => !release });
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    const deferred = async () => (await trainSeatList(c.db)).filter((s) => s.ciDeferred).map((s) => c.names.get(s.ticketId));
    expect(await c.waitFor(async () => (await deferred()).includes("A"))).toBe(true);
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, b));
    expect(await c.outcome(b)).not.toBe("merged");
    // Old code: A stayed "deferred" with nothing behind it.
    expect(await c.waitFor(async () => (await deferred()).length === 0)).toBe(true);
    release = true;
    expect(await c.outcome(a)).toBe("merged");
  }, 60_000);

  // Dougal's review: before, every member ahead showed "waiting for GitHub CI" on the Merges tab (and counted in server_status
  // and the update quiet check) as soon as it was prepared, while nothing was on GitHub yet.
  it("the member ahead shows a GitHub wait only once the member behind has pushed, and names that member's run", async () => {
    let release = false;
    let holdB = true;
    const c = await setup({ parkJobs: () => !release, holdJobs: (who) => who === "B" && holdB });
    let bDone = false;
    c.gh.state.ci = (_has, who) => (who === "B" && !bDone ? "running" : "passed");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    for (const id of [a, b]) await c.reviewed(id);
    await approveInOrder(c, [a, b]);
    type Queue = { running: Array<{ ticketId: string; ci?: { rides?: string } }>; waiting: Array<{ ticketId: string; state: string; label: string }> };
    const queue = async () => (await c.req("GET", `/api/companies/${c.companyId}/merge-queue`)).json() as Queue;
    const onGitHub = async () => {
      const q = await queue();
      return [...q.waiting.filter((w) => w.state === "waiting_for_ci").map((w) => w.ticketId), ...q.running.filter((r) => r.ci).map((r) => r.ticketId)];
    };
    // Both checks wait for a slot: nothing is on GitHub, and no ticket says it waits for it.
    expect(await c.waitFor(async () => (await trainSeatList(c.db)).some((s) => s.ciDeferred))).toBe(true);
    expect(c.gh.pushed.size).toBe(0);
    expect(await onGitHub()).toEqual([]);
    expect((await c.summaries(a)).some((s) => /rides on/.test(s))).toBe(false);
    // A's check passes, B's starts and B pushes: A now waits on B's run, and says so.
    release = true;
    expect(await c.waitFor(async () => (await queue()).waiting.some((w) => w.ticketId === a && w.state === "waiting_for_ci"))).toBe(true);
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["B"]);
    const label = (await queue()).waiting.find((w) => w.ticketId === a)!.label;
    expect(label).toMatch(/^waiting for GitHub CI on [A-Z]+-\d+'s run, which includes this change, /);
    expect((await c.summaries(a)).some((s) => /rides on [A-Z]+-\d+'s run: .* in the merge queue/.test(s))).toBe(true);
    bDone = true;
    holdB = false;
    expect(await c.outcome(a)).toBe("merged");
    expect(await c.outcome(b)).toBe("merged");
  }, 60_000);

  // Rod's review (BOS-3955 rule 2): a hand-over partway through the new waits (A deferring, B holding for a check to start).
  it("a server hand-over while the stack waits to push: the old server pushes nothing, the new one lands the stack with one push", async () => {
    let release = false;
    const c = await setup({ leader: true, parkJobs: () => !release });
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    for (const id of [a, b]) await c.reviewed(id);
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await trainSeatList(c.db)).some((s) => s.ciDeferred))).toBe(true);
    c.lead.on = false;
    // The old copy's attempts end, leaving the merges to the copy now in charge.
    expect(await c.outcome(a)).toBeDefined();
    expect(await c.outcome(b)).toBeDefined();
    expect(c.gh.pushed.size).toBe(0);
    const next = await c.promote();
    expect((await next.sweeps.resumeMergesOnPromotion(new Date())).started).toBe(2);
    release = true;
    expect(await c.waitFor(async () => (await c.stateOf(a)) === "done" && (await c.stateOf(b)) === "done", 30_000)).toBe(true);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["B"]);
    expect(c.gh.state.cancels).toEqual([]);
  }, 60_000);

  it("one at a time (train off): nothing is pushed while the merge check waits for a slot; one push once it starts", async () => {
    let release = false;
    const c = await setup({ parkJobs: () => !release });
    await c.db.update(settings).set({ value: false }).where(eq(settings.key, "merge_train"));
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "A"))).toBe(true);
    // Old code: pushed within the first poll, while the check still waited.
    expect(await c.waitFor(() => c.gh.pushed.size > 0, 500)).toBe(false);
    release = true;
    expect(await c.outcome(a)).toBe("merged");
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["A"]);
  }, 60_000);
});

// BOS-3747 (5 Dec): BOS-3678 had the front seat, its own tests broke GitHub CI on the first run and again on the next, and
// meanwhile urgent tickets changing the same file moved to review, so the overlap hold gave it "yield" waits-on links. The
// second failure then ended in "Passed, held" on those links instead of going back, its running check held a slot 5 minutes
// after it left, and it would have rejoined the line to fail a third time.
describe("merge train: a front seat whose own GitHub CI failure stands goes back (BOS-3747)", () => {
  // BOS-4657 changed when the yield link can be added: an urgent ticket that isn't approved no longer makes a ticket whose
  // merge check is running or passed yield, and an approved one stops a still-running check at once (merge-urgent-yield-
  // mid-check.test.ts). The case left for BOS-3747 is the one here: A's gate check has passed and A waits on its GitHub run
  // when an approved urgent same-file ticket joins the line, so A yields; then A's own GitHub failure stands. (A running
  // check stopped by GitHub's verdict is covered in ci-wait-restarts.test.ts and merge-ci-gate.test.ts.)
  it("an urgent same-file ticket's yield link doesn't hold it: it goes back with nothing left running, the seat behind lands", async () => {
    const c = await setup();
    // A breaks GitHub CI: every commit holding A fails (once A has yielded to the urgent ticket), and so does GitHub's
    // re-run of the failed jobs. B's run without A passes.
    let yielded = false;
    c.gh.state.ci = (has) => (has.includes("A") ? (yielded ? "failed" : "running") : "passed");
    c.gh.state.retried = (has) => (has.includes("A") ? "failed" : "passed");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.db.update(tickets).set({ diffFiles: ["src/a.ts"] }).where(eq(tickets.id, a));
    const urgent = await c.ticket("U");
    await c.db.update(tickets).set({ urgent: true, diffFiles: ["src/a.ts"] }).where(eq(tickets.id, urgent));
    await c.approve(a);
    // A's gate check passes; A now waits on its GitHub run.
    const aPassed = async () => (await c.db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"), eq(checkJobs.state, "passed")))).length > 0;
    expect(await c.waitFor(aPassed)).toBe(true);
    await c.approve(b);
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "B"))).toBe(true);
    // B changes another file, so only A yields to the urgent ticket.
    await c.db.update(tickets).set({ diffFiles: ["src/b.ts"] }).where(eq(tickets.id, b));
    // The urgent ticket is approved and in the merge queue (only its line row: it is not merged in this test), so the real
    // overlap hold makes A yield to it. BOS-4470: the yield follows a real clash from the trial merge; here the shared
    // file really clashes.
    await lineEvent(c.db, { id: urgent, companyId: c.companyId }, { event: "approved", by: "Reviewer" });
    expect((await overlapHold(c.db, urgent, { trial: await fakeTrialRunner(c.db, c.companyId, clashOnSharedFiles(c.db)) })).yielded).toEqual([a]);
    yielded = true;
    expect(await c.outcome(a)).toBe("verify_failed");
    // Sent back to its author with GitHub's failure, not "Passed, held" on the yield link.
    expect(await c.stateOf(a)).toBe("in_progress");
    expect(await holdView(c.db, a)).toBeNull();
    expect((await c.events(a, "hold_started")).filter((e) => e.hold === "waits_on")).toEqual([]);
    expect(await c.db.select({ passed: checkResults.passed }).from(checkResults).where(and(eq(checkResults.ticketId, a), eq(checkResults.kind, "ci")))).toEqual([{ passed: false }]);
    // No check of A is left queued or running after it went back.
    const aJobs = await c.db.select({ state: checkJobs.state }).from(checkJobs).where(eq(checkJobs.ticketId, a));
    expect(aJobs.length).toBeGreaterThan(0);
    expect(aJobs.filter((j) => j.state === "queued" || j.state === "running")).toEqual([]);
    // The seat behind restacks without A (uncharged) and lands.
    expect(await c.outcome(b)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
  }, 60_000);

  // Criterion 2: what the merge-rounds comment now says. The one re-run without restarts behind is for the gate's own check
  // (merge-train-landing.test.ts, "a flaky failure costs one re-run"). A member that leaves the line without landing (here GitHub
  // was given up on, BOS-3542, as for urgent BOS-3654 at 21:47 on 5 Dec) makes the seat behind restack: its check on the old
  // stack ends with no result, and nothing is charged to it.
  it("a head that leaves because GitHub CI was given up on restacks the seat behind, uncharged", async () => {
    // B's check on the stack holding A is still running when A leaves (as the four seats' were, about 30 minutes in).
    let hold = (_who: string) => false;
    const c = await setup({ afterGatePassMs: 300, holdJobs: (who) => hold(who) });
    hold = (who) => who === "B" && c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "B").length < 2;
    // A's GitHub run never ends. B's fails while it holds A (it waits on A, so it can't cover A or be charged), passes without.
    c.gh.state.ci = (has, who) => (who === "A" ? "running" : has.includes("A") ? "failed" : "passed");
    c.gh.state.retried = (has) => (has.includes("A") ? "failed" : "passed");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await approveInOrder(c, [a, b]);
    expect(await c.outcome(b)).toBe("merged");
    expect(await c.events(b, "restacked")).toEqual([expect.objectContaining({ why: "ahead_left" })]);
    expect(await c.events(b, "check_ended")).toEqual(expect.arrayContaining([expect.objectContaining({ passed: null, why: "restacked: ahead_left" })]));
    expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, b), eq(checkResults.kind, "ci"), eq(checkResults.passed, false)))).toEqual([]);
    expect(await c.stateOf(b)).toBe("done");
    expect(c.git.pushes[0]?.ticket).toBe("B");
  }, 60_000);
});

// BOS-4657: on 23 Dec an urgent ticket that wasn't approved yet took an approved ticket's slot mid-check: a 65-minute pass was
// thrown away and the two checks stacked behind it restarted. A is that approved ticket, C, D, … are stacked on it and touch
// other files, and U is the urgent ticket that changes the same file as A. The two-ticket cases are in
// merge-urgent-yield-mid-check.test.ts.
describe("an urgent same-files ticket and the stack behind the one it clashes with (BOS-4657)", () => {
  /** A and the ones behind it are approved and in their merge checks (as many as the slots hold; with 1 slot C waits for its turn). Then U moves to review. */
  const stackThenUrgent = async (slots: number, o: { leader?: boolean } = {}) => {
    const holding = new Set<string>();
    const c = await setup({ slots, trialMerges: true, leader: o.leader, holdJobs: (who) => holding.has(who) });
    const names = ["A", "C", "D", "E", "F"].slice(0, Math.max(2, slots));
    const ids: string[] = [];
    for (const name of names) {
      const id = await c.ticket(name);
      await c.reviewed(id);
      ids.push(id);
      holding.add(name);
    }
    const checking = ids.slice(0, slots);
    for (const id of ids) {
      await c.approve(id);
      // Each is in the queue (its check running, or waiting for the one slot) before the next is approved.
      expect(await c.waitFor(async () => (checking.includes(id) ? (await jobs(c, id)).at(-1)?.state === "running" : (await c.events(id, "hold_started")).some((e) => e.hold === "train")))).toBe(true);
    }
    // Every fake diff names src/a.ts; the ones behind A really change another file.
    await c.db.update(tickets).set({ diffFiles: ["src/a.ts"] }).where(eq(tickets.id, ids[0]!));
    await c.db.update(tickets).set({ diffFiles: ["src/other.ts"] }).where(inArray(tickets.id, ids.slice(1)));
    const u = await c.ticket("U");
    await c.db.update(tickets).set({ urgent: true, diffFiles: ["src/a.ts"] }).where(eq(tickets.id, u));
    await c.scheduler.onTicketReview(u, null);
    return { c, holding, names, a: ids[0]!, behind: ids.slice(1), checking, u };
  };
  /** A ticket's merge checks, oldest first. */
  const jobs = (c: Ctx, id: string) => c.db.select({ id: checkJobs.id, state: checkJobs.state, reason: checkJobs.reason }).from(checkJobs).where(and(eq(checkJobs.ticketId, id), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.enqueuedAt));
  /** The reviews the move to review opened pass, then the approval that starts U's merge. */
  const approveU = async (c: Ctx, u: string) => {
    const passed = await c.db.update(reviewRequests).set({ status: "approved", decidedAt: new Date() }).where(and(eq(reviewRequests.ticketId, u), eq(reviewRequests.status, "pending"))).returning({ id: reviewRequests.id });
    expect(passed.length).toBeGreaterThan(0);
    await c.approve(u);
  };
  const waitsOn = async (c: Ctx, id: string) => (await c.db.select({ b: ticketDependencies.blockerTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, id))).map((r) => r.b);

  for (const slots of [1, 3, 5]) {
    it(`${slots} slot${slots > 1 ? "s" : ""}: U isn't approved, so A lands on its own check and the checks stacked behind it are never restarted`, async () => {
      const { c, holding, names, a, behind, checking } = await stackThenUrgent(slots);
      expect(await waitsOn(c, a)).toEqual([]);
      const before = new Map<string, Awaited<ReturnType<typeof jobs>>>();
      for (const id of checking) before.set(id, await jobs(c, id));

      holding.delete("A");
      expect(await c.outcome(a)).toBe("merged");
      // The very same jobs are still running after A merged: not cancelled, not replaced.
      for (const id of checking.slice(1)) expect(await jobs(c, id)).toEqual(before.get(id));

      holding.clear();
      for (const id of behind) expect(await c.outcome(id)).toBe("merged");
      expect(c.git.pushes.map((p) => p.ticket)).toEqual(names);
      expect(await c.allEvents("restacked")).toEqual([]);
      for (const id of [a, ...behind]) expect((await jobs(c, id)).map((j) => j.state)).toEqual(["passed"]);
    }, 60_000);

    it(`${slots} slot${slots > 1 ? "s" : ""}: U is approved while A's check runs, so that check stops and U lands before A; everything approved still lands`, async () => {
      const { c, holding, names, a, behind, u } = await stackThenUrgent(slots);
      await approveU(c, u);
      expect(await c.waitFor(async () => (await jobs(c, a))[0]?.state === "cancelled")).toBe(true);
      expect((await jobs(c, a))[0]!.reason).toBe(URGENT_YIELD_STOP_TEXT);
      expect(await waitsOn(c, a)).toEqual([u]);
      holding.clear();
      expect(await c.waitFor(async () => (await Promise.all([u, a, ...behind].map(c.stateOf))).every((s) => s === "done"), 30_000)).toBe(true);
      const landed = c.git.pushes.map((p) => p.ticket);
      expect([...landed].sort()).toEqual([...names, "U"].sort());
      expect(landed.indexOf("U")).toBeLessThan(landed.indexOf("A"));
    }, 60_000);
  }

  it("a server restart after U was let wait: A's running check is taken over, not replaced, and lands with the stack behind it", async () => {
    const { c, holding, a, behind } = await stackThenUrgent(3, { leader: true });
    const before = await jobs(c, a);
    const next = await c.restart();
    await next.sweeps.resumeMergesOnPromotion(new Date());
    expect(await c.waitFor(() => next.review.runningMerges().length === 3)).toBe(true);
    expect(await waitsOn(c, a)).toEqual([]);
    holding.clear();
    for (const id of [a, ...behind]) expect(await c.waitFor(async () => (await c.stateOf(id)) === "done", 20_000)).toBe(true);
    expect((await jobs(c, a)).map((j) => j.id)).toEqual(before.map((j) => j.id));
    expect(c.git.pushes[0]!.ticket).toBe("A");
  }, 60_000);

  it("U is approved after a server restart: A's taken-over check is still stopped, and U lands before it", async () => {
    const { c, holding, a, behind, u } = await stackThenUrgent(3, { leader: true });
    const [job] = await jobs(c, a);
    const next = await c.restart();
    await next.sweeps.resumeMergesOnPromotion(new Date());
    expect(await c.waitFor(() => next.review.runningMerges().length === 3)).toBe(true);
    expect((await jobs(c, a)).map((j) => [j.id, j.state])).toEqual([[job!.id, "running"]]);
    await approveU(c, u);
    expect(await c.waitFor(async () => (await jobs(c, a))[0]?.state === "cancelled")).toBe(true);
    expect((await jobs(c, a))[0]).toMatchObject({ id: job!.id, reason: URGENT_YIELD_STOP_TEXT });
    holding.clear();
    expect(await c.waitFor(async () => (await Promise.all([u, a, ...behind].map(c.stateOf))).every((s) => s === "done"), 30_000)).toBe(true);
    const landed = c.git.pushes.map((p) => p.ticket);
    expect(landed.indexOf("U")).toBeLessThan(landed.indexOf("A"));
  }, 60_000);

  it("a server restart after A gave way: A still waits for U, which lands first", async () => {
    const { c, holding, a, u } = await stackThenUrgent(3, { leader: true });
    holding.add("U");
    await approveU(c, u);
    expect(await c.waitFor(async () => (await jobs(c, a))[0]?.state === "cancelled")).toBe(true);
    const next = await c.restart();
    await next.sweeps.resumeMergesOnPromotion(new Date());
    expect(await waitsOn(c, a)).toEqual([u]);
    expect(await c.waitFor(async () => (await jobs(c, u)).at(-1)?.state === "running")).toBe(true);
    expect((await jobs(c, a)).some((j) => j.state === "running" || j.state === "passed")).toBe(false);
    holding.clear();
    expect(await c.waitFor(async () => (await c.stateOf(u)) === "done" && (await c.stateOf(a)) === "done", 30_000)).toBe(true);
    const landed = c.git.pushes.map((p) => p.ticket);
    expect(landed.indexOf("U")).toBeLessThan(landed.indexOf("A"));
  }, 60_000);
});

// BOS-3192: a git host blip on a seated member used to leave the train (its throw reached trainMerge's `finally`): its
// prepared commit went to `lost`, every seat behind restacked and lost its GitHub run, and land()'s retry seated it again at
// the back. Now the call is retried in place, so the seats behind keep their commits and their runs.
describe("merge train: a push or fetch blip keeps the seats (BOS-3192)", () => {
  const GH500 = "Couldn't push the merge to main: remote: Internal Server Error\nTo https://github.com/example/customer-app.git\n ! [remote rejected] main -> main (Internal Server Error)\nerror: failed to push some refs to 'https://github.com/example/customer-app.git'";
  const BLIP = "Couldn't push the merge commit to bossman-ci/fc5ce221 for the git host's CI: fatal: unable to access 'https://github.com/example/customer-app.git/': Could not resolve host: github.com";
  beforeEach(() => setInfraRetryBase(1));
  afterEach(() => setInfraRetryBase(30_000));

  /**
   * A, B and C seated; every GitHub run stays running until C has published (all three are in the train together). A's run
   * then passes; B's and C's stay pending while A's call fails, so their runs are in flight then. Each run behind passes only
   * once the one ahead has landed: a pass behind can never cover a seat ahead (COVERED_WHY also stops a wait, "stopped"), so
   * a stopped wait in these tests can only come from a restack, however slow the machine (Freddy's and Dougal's review). A
   * commit restacked without the one ahead (it left) passes at once.
   */
  const threeSeated = async (fault: { phase: string; error: string; times?: number }) => {
    const c = await setup();
    const cIn = () => [...c.gh.pushed.values()].some((p) => p.who === "C");
    const landed = (who: string) => c.git.pushes.some((p) => p.ticket === who);
    const ahead: Record<string, string> = { B: "A", C: "B" };
    c.gh.state.ci = (has, who) => {
      const before = ahead[who];
      // A commit without A was restacked after A left (A never lands in these tests otherwise): it passes at once. BOS-4239: B
      // then rides on C's run, so C's must not wait for B to land.
      return !cIn() ? "running" : !before || !has.includes(before) || landed(before) || !has.includes("A") ? "passed" : "running";
    };
    for (let i = 0; i < (fault.times ?? 1); i++) c.faults.push({ who: "A", phase: fault.phase, error: fault.error });
    const [a, b, d] = [await c.ticket("A"), await c.ticket("B"), await c.ticket("C")];
    // Each has its own GitHub run (BOS-4239: approved together, only C would push).
    await approveOneByOne(c, [a, b, d]);
    return { c, a, b, d };
  };
  const stoppedWaits = async (c: Ctx, id: string) => (await c.events(id, "ci_wait_ended")).filter((e) => e.outcome === "stopped");
  const cardsFor = async (c: Ctx, id: string) => (await c.db.select().from(decisions)).filter((x) => (x.context as { ticketId?: string } | null)?.ticketId === id);

  it("criterion 2: the head's push to main fails once (GitHub 500): it lands on the retry, B and C keep their commits and GitHub runs, no restack, no card", async () => {
    const { c, a, b, d } = await threeSeated({ phase: "finish", error: GH500 });
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    // The same three stacked commits GitHub ran on landed: nobody was prepared again, nothing re-published.
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["A", "B", "C"]);
    expect(c.git.pushes.map((p) => p.commit)).toEqual([...c.gh.pushed.keys()]);
    expect(c.git.seen.filter((s) => s.phase === "prepare").map((s) => s.ticket)).toEqual(["A", "B", "C"]);
    // A's push was asked twice, on the same base.
    const aFinish = c.git.seen.filter((s) => s.phase === "finish" && s.ticket === "A");
    expect(aFinish).toHaveLength(2);
    expect(aFinish[1]!.expectBase).toBe(aFinish[0]!.expectBase);
    expect(await c.allEvents("restacked")).toEqual([]);
    for (const id of [b, d]) expect(await stoppedWaits(c, id)).toEqual([]);
    expect((await c.events(a, "attempt_failed")).map((e) => e.reason)).toEqual(["git_transport_retried"]);
    expect(await cardsFor(c, a)).toEqual([]);
  }, 60_000);

  it("the head's GitHub CI publish push fails once: retried on the same commit, B and C keep their seats and runs", async () => {
    const { c, a, b, d } = await threeSeated({ phase: "publish", error: BLIP });
    expect([await c.outcome(a), await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B", "C"]);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "A")).toHaveLength(2);
    // One run per ticket (A's retry pushed the same commit, after B's first push), and those commits landed.
    expect([...c.gh.pushed.values()].map((p) => p.who).sort()).toEqual(["A", "B", "C"]);
    expect([...c.git.pushes.map((p) => p.commit)].sort()).toEqual([...c.gh.pushed.keys()].sort());
    expect(c.git.seen.filter((s) => s.phase === "prepare").map((s) => s.ticket)).toEqual(["A", "B", "C"]);
    expect(await c.allEvents("restacked")).toEqual([]);
    for (const id of [b, d]) expect(await stoppedWaits(c, id)).toEqual([]);
    expect((await c.events(a, "attempt_failed")).map((e) => e.reason)).toEqual(["git_transport_retried"]);
    expect(await cardsFor(c, a)).toEqual([]);
  }, 60_000);

  it("a second blip on the same landing is BOS-1860's one card for the CEO, not a second retry; B and C restack without A and land", async () => {
    const { c, a, b, d } = await threeSeated({ phase: "finish", error: GH500, times: 2 });
    expect(await c.outcome(a)).toBe("failed");
    expect([await c.outcome(b), await c.outcome(d)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B", "C"]);
    // Two pushes asked, not three: the train's retry was the landing's one.
    expect(c.git.seen.filter((s) => s.phase === "finish" && s.ticket === "A")).toHaveLength(2);
    expect((await c.events(a, "attempt_failed")).map((e) => e.reason)).toEqual(["git_transport_retried", "git_transport"]);
    const cards = await cardsFor(c, a);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    // As before this ticket: the members behind restack without the one that left.
    expect((await c.events(b, "restacked")).length).toBeGreaterThan(0);
    // BOS-4239: after the restack only C pushes again; B's new copy rides on C's run (before: B pushed again too).
    expect([...c.gh.pushed.values()].map((p) => p.who)).toEqual(["A", "B", "C", "C"]);
    expect(await c.events(b, "ci_covered")).toEqual([expect.objectContaining({ by: d })]);
  }, 60_000);
});

// BOS-3983, the 4 Dec case through the real landing code: A and B are seated on a main that then turns red; the ticket marked as
// main's fix is approved after them. Before this it took the old one-at-a-time path beside the train (or seat 3 when it joined
// it), while A and B kept their seats, checks and GitHub runs on the broken main.
describe("merge train: the fix for a red main lands first, alone (BOS-3983)", () => {
  it("main red, two seated members, fix approved: the fix prepares on main's tip and lands first; A and B stop, wait and land after it", async () => {
    const fLanded = () => ctx!.git.pushes.some((p) => p.ticket === "F");
    // B's own merge check is still running when the fix arrives; A's has passed. A's and B's GitHub runs never end on the broken
    // main (commits without F); their new runs, on the fixed main, pass. Read from the commit, not from "F has landed": that
    // flipped the old runs to passed when F landed before A and B had stopped them, so nothing was cancelled (Dougal's round 2).
    // B's first check is held until F has landed and B's run was stopped, so it can't pass in between either.
    const c = await setup({ served: true, holdJobs: (who) => who === "B" && !(fLanded() && ctx!.gh.state.cancels.includes("B")) });
    c.gh.state.ci = (has) => (has.includes("F") ? "passed" : "running");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    const f = await c.ticket("F");
    await approveOneByOne(c, [a, b]);
    expect(await c.waitFor(() => [...c.gh.pushed.values()].filter((p) => p.who === "A" || p.who === "B").length === 2)).toBe(true);
    const bJob = async () => (await c.db.select({ state: checkJobs.state, reason: checkJobs.reason }).from(checkJobs).where(and(eq(checkJobs.ticketId, b), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt)))[0];
    expect(await c.waitFor(async () => (await bJob())?.state === "running")).toBe(true);
    await c.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, c.projectId));
    await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, f));
    await c.approve(f);
    // The fix is prepared on main alone (no base: main's tip) and lands first.
    expect(await c.waitFor(fLanded)).toBe(true);
    expect(c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "F").map((s) => s.base ?? null)).toEqual([null]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F"]);
    expect(await c.outcome(f)).toBe("merged");
    // A and B went back to wait: their GitHub runs on the broken main were cancelled and B's running check was stopped. Each
    // landing does that on its own poll, so wait for it rather than read it the moment F is merged.
    expect(await c.waitFor(() => [...c.gh.state.cancels].sort().join() === "A,B")).toBe(true);
    expect(await c.waitFor(async () => (await bJob())?.state === "cancelled")).toBe(true);
    for (const id of [a, b]) expect(await c.waitFor(async () => (await c.events(id, "restacked")).some((e) => e.why === "fix_first"))).toBe(true);
    expect(c.gh.state.cancels.sort()).toEqual(["A", "B"]);
    // Dougal's point 3: the cancel carries FIX_FIRST_TEXT, so B's next merge job inherits the first one's place in line (and a
    // "Move to front"), here and after a restart (mergePlace), instead of queueing as new.
    const firstB = await bJob();
    expect(firstB?.reason).toBe(FIX_FIRST_TEXT);
    const bQueued = (await c.db.select({ q: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.ticketId, b), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt)))[0]!.q.getTime();
    expect((await checkQueue(c.db).place(b)).at?.getTime()).toBe(bQueued);
    // Main is green again once the fix is in: A and B are seated again in their old order and land on the fixed main.
    await c.db.update(projects).set({ mainState: "green" }).where(eq(projects.id, c.projectId));
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F", "A", "B"]);
    expect(c.git.has(c.git.main).sort()).toEqual(["A", "B", "F"]);
    // Every later merge job of B kept the first one's place in line.
    const bAll = await c.db.select({ q: checkJobs.queuedAt }).from(checkJobs).where(and(eq(checkJobs.ticketId, b), eq(checkJobs.kind, "merge")));
    expect(bAll.length).toBeGreaterThan(1);
    expect(new Set(bAll.map((j) => j.q.getTime()))).toEqual(new Set([bQueued]));
  }, 60_000);

  // BOS-4326, the 16 Dec case: main is red on GitHub only (the gate's check of main passed, so mainState stays green) and the
  // watcher's "Main's CI is failing" ticket, not marked, is approved behind two seated members. Before this it took seat 3 and was
  // restacked each time a member ahead failed on the test it fixes (four merge copies, four pushes for BOS-4303).
  it("main red on GitHub only: the watcher's failure ticket lands first, alone, with no mark and the gate's red untouched", async () => {
    const fLanded = () => ctx!.git.pushes.some((p) => p.ticket === "F");
    const c = await setup({ served: true, holdJobs: (who) => who === "B" && !(fLanded() && ctx!.gh.state.cancels.includes("B")) });
    c.gh.state.ci = (has) => (has.includes("F") ? "passed" : "running");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    const f = await c.ticket("F");
    await approveOneByOne(c, [a, b]);
    expect(await c.waitFor(() => [...c.gh.pushed.values()].filter((p) => p.who === "A" || p.who === "B").length === 2)).toBe(true);
    const key = `main_ci:${c.projectId}`;
    const open = { "CI / check / Run tests": { ticketId: f, workflow: "CI", runs: ["https://github.com/example/repo/actions/runs/1"], job: "check", step: "Run tests", named: ["test/run-wakes.test.ts"], scope: ["apps/elsewhere/"] } };
    await c.db.insert(settings).values({ key, value: { status: { state: "failing", detail: "", at: "" }, seen: {}, open } });
    await c.approve(f);
    expect(await c.waitFor(fLanded)).toBe(true);
    expect(c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "F").map((s) => s.base ?? null)).toEqual([null]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F"]);
    expect(await c.outcome(f)).toBe("merged");
    for (const id of [a, b]) expect(await c.waitFor(async () => (await c.events(id, "restacked")).some((e) => e.why === "fix_first"))).toBe(true);
    const [p] = await c.db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, c.projectId));
    expect(p!.s).toBe("green");
    // GitHub green again: the watcher drops the failure, and A and B land on the fixed main in their old order.
    await c.db.update(settings).set({ value: { status: { state: "green", detail: "", at: "" }, seen: {}, open: {} } }).where(eq(settings.key, key));
    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F", "A", "B"]);
  }, 60_000);

  // BOS-4326 criterion 2, the 16 Dec restacks: the members that were ahead of the fix fail on GitHub (the test it fixes) once it is
  // in line. Before this each failure ahead restacked BOS-4303 (a new merge copy and a new push each time); now it was taken out
  // of their stack, so it is prepared once, on main alone, and pushed to GitHub once.
  it("main red on GitHub only: the members ahead failing on the red test never restack the fix (one merge copy, one push)", async () => {
    const fPrepared = () => ctx!.git.seen.some((s) => s.phase === "prepare" && s.ticket === "F");
    const c = await setup({ served: true });
    c.gh.state.ci = (has) => (has.includes("F") ? "passed" : fPrepared() ? "failed" : "running");
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    const f = await c.ticket("F");
    await approveOneByOne(c, [a, b]);
    const key = `main_ci:${c.projectId}`;
    const open = { "CI / check / Run tests": { ticketId: f, workflow: "CI", runs: ["https://github.com/example/repo/actions/runs/1"], job: "check", step: "Run tests", named: ["test/run-wakes.test.ts"], scope: ["apps/elsewhere/"] } };
    await c.db.insert(settings).values({ key, value: { status: { state: "failing", detail: "", at: "" }, seen: {}, open } });
    await c.approve(f);
    expect(await c.outcome(f)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)[0]).toBe("F");
    expect(c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "F").map((s) => s.base ?? null)).toEqual([null]);
    expect([...c.gh.pushed.values()].filter((p) => p.who === "F")).toHaveLength(1);
    expect(await c.events(f, "restacked")).toEqual([]);
    await c.db.update(settings).set({ value: { status: { state: "green", detail: "", at: "" }, seen: {}, open: {} } }).where(eq(settings.key, key));
  }, 60_000);

  // Dougal's point 4: the fix is already the head (its check running) when main turns red. The member behind it is built on the
  // fix and stays; a ticket already waiting for a seat isn't seated (or prepared) until the fix lands, even when a seat frees.
  // (A ticket approved after the red never reaches the train: the red main holds it before its attempt.)
  it("main turns red with the fix already at the head: nothing new is seated until it lands", async () => {
    let release = false;
    const c = await setup({ slots: 2, served: true, holdJobs: (who) => (who === "F" || who === "B") && !release });
    const [f, b, d] = [await c.ticket("F"), await c.ticket("B"), await c.ticket("C")];
    await approveInOrder(c, [f, b]);
    await c.approve(d);
    expect(await c.waitFor(async () => (await c.events(d, "hold_started")).some((x) => x.hold === "train"))).toBe(true);
    await c.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, c.projectId));
    await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, f));
    // Read after C's seat check below, so the old code fails on the seat itself, not only on the missing note.
    const said = await c.waitFor(async () => (await c.summaries(f)).some((s) => /already first in the merge train, so nothing new joins/.test(s)), 3_000);
    // B is sent back: its seat frees, and C still isn't seated (polled for a while, so a late seat would show).
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, b));
    expect(await c.outcome(b)).not.toBe("merged");
    expect(await c.waitFor(() => c.git.seen.some((s) => s.phase === "prepare" && s.ticket === "C"), 1_000)).toBe(false);
    expect(said).toBe(true);
    expect((await c.events(b, "restacked")).map((x) => x.why)).not.toContain("fix_first");
    release = true;
    await c.db.update(projects).set({ mainState: "green" }).where(eq(projects.id, c.projectId));
    expect([await c.outcome(f), await c.outcome(d)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F", "C"]);
  }, 60_000);

  // Rod's twin path: the owner turns the train off (BOS-1604) while the fix holds it. The displaced member leaves the train
  // and lands the way it did before, after the fix; nothing is lost or stuck.
  it("the owner turns the train off while the fix holds it: the fix lands, then the displaced member lands on the old path", async () => {
    const fLanded = () => c.git.pushes.some((p) => p.ticket === "F");
    const c = await setup({ holdJobs: (who) => who === "A" && !fLanded() });
    // A copy without the fix doesn't pass on GitHub while F is unlanded. After F lands its run finishes, as a real one does: the
    // train-off can let A rebuild on the old main before F lands (BOS-4239: F's push waits for its check to start, so on a
    // slow machine it often does), and that copy's finish is then refused as main_moved and A rebuilds on F.
    c.gh.state.ci = (has) => (has.includes("F") || fLanded() ? "passed" : "running");
    const [a, f] = [await c.ticket("A"), await c.ticket("F")];
    await approveInOrder(c, [a]);
    await c.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, c.projectId));
    await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, f));
    await c.approve(f);
    expect(await c.waitFor(async () => (await c.events(a, "restacked")).some((e) => e.why === "fix_first"))).toBe(true);
    await c.db.update(settings).set({ value: false }).where(eq(settings.key, "merge_train"));
    expect(await c.waitFor(fLanded)).toBe(true);
    await c.db.update(projects).set({ mainState: "green" }).where(eq(projects.id, c.projectId));
    expect([await c.outcome(f), await c.outcome(a)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F", "A"]);
  }, 60_000);

  // Dougal's round 2, point 1 (late mark, fix behind a member): F is seated behind A, built on A, and only then marked as main's
  // fix while main is red. It takes the head and prepares again on main; that new merge check must carry fixesMain, or the red
  // main holds it back for good while F holds the train alone (the job was queued from the mark read when F's landing began).
  // `served` starts a job only when the real queue serves it, so F lands on a red main only if its job is one the red lets by.
  it("the fix is marked after it joined, behind a member: its check on main is served while main is red and it lands first", async () => {
    const fLanded = () => c.git.pushes.some((p) => p.ticket === "F");
    const c = await setup({ served: true, holdJobs: (who) => who === "A" && !fLanded() });
    c.gh.state.ci = (has) => (has.includes("F") ? "passed" : "running");
    const [a, f] = [await c.ticket("A"), await c.ticket("F")];
    await approveInOrder(c, [a, f]);
    expect(c.git.seen.filter((s) => s.phase === "prepare" && s.ticket === "F").map((s) => s.base ?? null)).not.toContain(null); // stacked on A
    await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, f));
    await c.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, c.projectId));
    expect(await c.waitFor(fLanded, 15_000)).toBe(true);
    // (Main reads green again once F is in: the gate clears the red when its fix lands.)
    const fJobs = await c.db.select({ state: checkJobs.state, fixesMain: checkJobs.fixesMain }).from(checkJobs).where(and(eq(checkJobs.ticketId, f), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt));
    expect(fJobs.at(-1)).toEqual({ state: "passed", fixesMain: true });
    expect(await c.waitFor(async () => (await c.events(a, "restacked")).some((e) => e.why === "fix_first"))).toBe(true);
    await c.db.update(projects).set({ mainState: "green" }).where(eq(projects.id, c.projectId));
    expect([await c.outcome(f), await c.outcome(a)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F", "A"]);
  }, 60_000);

  // Dougal's round 2, point 1 (head already seated): F is the head with its merge check still queued (queued on a green main,
  // without the mark) when it is marked and main turns red. Claiming the hold lifts that job to fixesMain, so the real queue
  // serves it on the red main; before, the red held it and F held the train alone: nothing could ever land.
  it("the fix is already the head with its check queued when main turns red: the queue serves that check and the fix lands", async () => {
    let release = false;
    const c = await setup({ served: true, parkJobs: (who) => who === "F" && !release });
    const f = await c.ticket("F");
    await c.approve(f);
    const fJob = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, f), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt)))[0];
    expect(await c.waitFor(async () => (await fJob())?.state === "queued")).toBe(true);
    expect((await fJob())?.fixesMain).toBe(false);
    await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, f));
    await c.db.update(projects).set({ mainState: "red" }).where(eq(projects.id, c.projectId));
    // The queue's own serving order (servable) has F's job in it while main is red, not under "held: main is red".
    const servedNow = async () => {
      const s = await checkQueue(c.db).status(c.companyId);
      return s.queued.some((q) => q.ticketId === f && q.fixesMain) && !s.held.some((h) => h.ticketId === f);
    };
    expect(await c.waitFor(servedNow, 5_000)).toBe(true);
    expect(await c.waitFor(async () => (await c.summaries(f)).some((s) => /already first in the merge train, so nothing new joins/.test(s)))).toBe(true);
    release = true;
    expect(await c.outcome(f)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["F"]);
  }, 60_000);
});

// BOS-4370: "unticking" now means changing the project's GitHub CI setting from "Every merge" to "Only before review of CI and
// image changes" (what the migration maps an unticked switch to); the behaviour under test is the same.
describe('moving a project off "Every merge" mid-flight (BOS-4325, BOS-4370)', () => {
  it("a ticket queued before untick takes its merge slot without pushing bossman-ci or entering GitHub CI wait", async () => {
    let releaseA = false;
    const c = await setup({ slots: 1, holdJobs: (who) => who === "A" && !releaseA });
    c.gh.state.ci = () => "running";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    // Record passed review rows so resumeMergesOnPromotion (which resumes approved review_requests after a restart) picks up A then B.
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a]);
    // B joins the merge queue while wait_for_ci is true and waits for the single slot.
    await c.approve(b);
    expect(await c.waitFor(async () => (await c.events(b, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length > 0)).toBe(true);

    // Owner unticks "Wait for GitHub CI before merging".
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);
    releaseA = true;

    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    // B never pushed a bossman-ci branch, never ran unpublish, and never entered a GitHub CI wait.
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish" && s.ticket === "B")).toEqual([]);
    expect([...c.gh.pushed.values()].filter((p) => p.who === "B")).toEqual([]);
    expect(await c.events(b, "ci_wait_started")).toEqual([]);
    // Turning the switch off also sent zero cancel or unpublish writes for A.
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
  }, 60_000);

  it("a pre-untick merge slot that restacks after untick does not push bossman-ci again or wait on GitHub CI", async () => {
    const c = await setup({ slots: 2, holdJobs: (who) => who === "A" });
    c.gh.state.ci = () => "running";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    // BOS-4239: approve one by one so both A and B pushed their own merge copies before the switch is unticked.
    await approveOneByOne(c, [a, b]);
    // Wait until both A and B have pushed once and entered GitHub CI wait while the switch is still on.
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1 && (await c.events(b, "ci_wait_started")).length === 1)).toBe(true);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toHaveLength(1);

    // Owner unticks "Wait for GitHub CI before merging".
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);
    expect(await c.waitFor(async () => (await c.events(b, "ci_wait_ended")).length === 1)).toBe(true);

    // A leaves review, forcing B to restack onto main (the 17:18 scenario).
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a));
    expect(await c.outcome(a)).not.toBe("merged");
    expect(await c.outcome(b)).toBe("merged");

    expect((await c.events(b, "restacked")).length).toBeGreaterThan(0);
    // B must NOT push a second bossman-ci branch or log a second ci_wait_started on restack.
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toHaveLength(1);
    expect(await c.events(b, "ci_wait_started")).toHaveLength(1);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["B"]);
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
  }, 60_000);

  // BOS-4471: when a slot leaves review right after untick (before its CI watch poll sees wait_for_ci = false and sets
  // stop.disabled), halt() stops the wait first; cancelAbandoned must still re-read ciWantedNow() and send zero cancel calls.
  it("a slot leaving review right after untick sends zero GitHub cancel calls even if halt beats the CI watch poll (BOS-4471)", async () => {
    const c = await setup({ slots: 2, holdJobs: (who) => who === "A" });
    c.gh.state.ci = () => "running";
    const a = await c.ticket("A");
    await approveOneByOne(c, [a]);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);

    // Untick and immediately move A out of review without waiting for A's watch poll to notice wait_for_ci = false.
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);
    await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, a));
    expect(await c.outcome(a)).not.toBe("merged");

    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
  }, 60_000);

  it("a deferred merge slot riding on the slot behind's GitHub run (BOS-4239) lands immediately on untick without pushing", async () => {
    const c = await setup({ slots: 2 });
    c.gh.state.ci = () => "running";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    // Approved together: A defers to B (pushes nothing itself) and rides on B's GitHub run once B pushes.
    await approveInOrder(c, [a, b]);
    expect(await c.waitFor(async () => (await c.events(b, "ci_wait_started")).length === 1)).toBe(true);
    expect(await c.waitFor(async () => (await c.events(a, "check_ended")).some((e) => e.passed === true) && (await c.events(b, "check_ended")).some((e) => e.passed === true))).toBe(true);
    expect(await c.waitFor(async () => (await trainSeatList(c.db)).some((s) => s.ticketId === a && s.ciDeferred))).toBe(true);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "A")).toEqual([]);
    expect(c.git.pushes).toEqual([]);

    // Owner unticks "Wait for GitHub CI before merging": A's deferral and B's wait both clear without any push/cancel/unpublish.
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);

    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "A")).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toHaveLength(1);
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
  }, 60_000);

  it("an in-flight head waiting on GitHub CI after its own check passed lands immediately on untick with zero GitHub writes", async () => {
    const c = await setup({ slots: 2 });
    c.gh.state.ci = () => "running";
    const a = await c.ticket("A");
    await approveInOrder(c, [a]);
    // Wait until Boss Man's own merge check passed AND A is waiting on GitHub CI (the 17:23 BOS-4216 scenario).
    expect(await c.waitFor(async () => (await c.events(a, "check_ended")).some((e) => e.passed === true) && (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    expect(c.git.pushes).toEqual([]);

    // Owner unticks "Wait for GitHub CI before merging".
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);

    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
    expect(await c.events(a, "ci_wait_ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
    expect((await c.summaries(a)).some((s) => /this project's GitHub CI setting was changed away from "Every merge"/.test(s))).toBe(true);
  }, 60_000);

  it("in single-merge (alongsideCi) mode, unticking stops only the GitHub CI wait while Boss Man's own check keeps running and lands", async () => {
    let release = false;
    const c = await setup({ train: false, holdJobs: (who) => who === "A" && !release });
    c.gh.state.ci = () => "running";
    const a = await c.ticket("A");
    await c.approve(a);
    const jobOf = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))))[0];
    expect(await c.waitFor(async () => (await jobOf())?.state === "running" && (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);

    // Owner unticks "Wait for GitHub CI before merging" while both the check and GitHub CI are running.
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_ended")).length === 1)).toBe(true);

    // Boss Man's own check was NOT stopped and nothing merged yet.
    expect((await jobOf())?.state).toBe("running");
    expect(c.git.pushes).toEqual([]);

    // Once Boss Man's own check passes, the ticket lands immediately with zero GitHub cancel/unpublish writes.
    release = true;
    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
    expect(await c.events(a, "ci_wait_ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
  }, 60_000);

  // BOS-4243 (round 2, adversarial and infra reviews): the same rule for the project's own "GitHub CI" setting. The company
  // switch stays ON throughout, so only the project's setting can end these waits; a wait that began under "Every merge" must
  // stop at once, not run to its 90-minute limit and raise a give-up card.
  it("a merge-queue head waiting on GitHub CI lands at once when its project's GitHub CI setting is changed to Off, with no GitHub run write and its pushed branch deleted once", async () => {
    const c = await setup({ slots: 2 });
    c.gh.state.ci = () => "running";
    const a = await c.ticket("A");
    await approveInOrder(c, [a]);
    expect(await c.waitFor(async () => (await c.events(a, "check_ended")).some((e) => e.passed === true) && (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    expect(c.git.pushes).toEqual([]);

    // The owner changes the project's setting (the only control since BOS-4370).
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "off" })).statusCode).toBe(200);

    expect(await c.outcome(a)).toBe("merged");
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    expect(c.gh.state.cancels).toEqual([]);
    // BOS-4388: A's bossman-ci branch was pushed before the setting changed, so landing asks for the delete pass (BOS-4242), whatever the setting says now.
    expect(await c.waitFor(() => c.gh.state.ciBranchLists === 1)).toBe(true);
    expect(await c.waitFor(() => c.gh.state.deletedBranches.length === 1)).toBe(true);
    expect(c.gh.state.deletedBranches).toEqual([`bossman-ci/${a}`]);
    expect(await c.events(a, "ci_wait_ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
    const said = await c.summaries(a);
    expect(said.some((s) => /this project's GitHub CI setting was changed away from "Every merge"/.test(s))).toBe(true);
    expect(said.some((s) => /was turned off/.test(s))).toBe(false);
    // No give-up row and no card: the wait ended, it was not abandoned.
    expect(said.some((s) => /gave up|ran out of time/i.test(s))).toBe(false);
  }, 60_000);

  it("a queued merge slot behind a waiting head does not push when its project's setting changed while it waited", async () => {
    let releaseA = false;
    const c = await setup({ slots: 1, holdJobs: (who) => who === "A" && !releaseA });
    c.gh.state.ci = () => "running";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a]);
    await c.approve(b);
    expect(await c.waitFor(async () => (await c.events(b, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length > 0)).toBe(true);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "off" })).statusCode).toBe(200);
    releaseA = true;

    expect([await c.outcome(a), await c.outcome(b)]).toEqual(["merged", "merged"]);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toEqual([]);
    expect(await c.events(b, "ci_wait_started")).toEqual([]);
    expect(c.gh.state.cancels).toEqual([]);
    // BOS-4388: A pushed a branch (before the change) and asks for the delete pass; B never pushed one and asks for nothing more.
    expect(await c.waitFor(() => c.gh.state.ciBranchLists === 1)).toBe(true);
    expect(await c.waitFor(() => c.gh.state.deletedBranches.length === 1)).toBe(true);
    expect(c.gh.state.deletedBranches).toEqual([`bossman-ci/${a}`]);
  }, 60_000);

  it("in single-merge (alongsideCi) mode, changing the project's setting stops only the GitHub CI wait while Boss Man's own check lands", async () => {
    let release = false;
    const c = await setup({ train: false, holdJobs: (who) => who === "A" && !release });
    c.gh.state.ci = () => "running";
    const a = await c.ticket("A");
    await c.approve(a);
    const jobOf = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))))[0];
    expect(await c.waitFor(async () => (await jobOf())?.state === "running" && (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "off" })).statusCode).toBe(200);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_ended")).length === 1)).toBe(true);
    expect((await jobOf())?.state).toBe("running");

    release = true;
    expect(await c.outcome(a)).toBe("merged");
    expect(c.gh.state.cancels).toEqual([]);
    // BOS-4388: the branch pushed before the change is asked for in the delete pass at landing; the company switch is still on.
    expect(await c.waitFor(() => c.gh.state.ciBranchLists === 1)).toBe(true);
    expect(await c.waitFor(() => c.gh.state.deletedBranches.length === 1)).toBe(true);
    expect(c.gh.state.deletedBranches).toEqual([`bossman-ci/${a}`]);
    expect(await c.events(a, "ci_wait_ended")).toEqual([expect.objectContaining({ outcome: "stopped" })]);
  }, 60_000);

  // BOS-4388: the check list is fixed when an attempt starts. A project changed to "Before a release only" while its merge ran the
  // quick check and waited on GitHub must still get the full check before it lands, and its pushed branch is deleted.
  it.each([
    { name: "the merge queue", train: true },
    { name: "single-merge mode", train: false },
  ])("$name: changing the project to Before a release only mid-merge runs the full check before landing and asks for the pushed branch's delete pass", async ({ train }) => {
    let release = false;
    const c = await setup({ train, holdJobs: (who) => who === "A" && !release });
    c.gh.state.ci = () => "running";
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    const a = await c.ticket("A");
    await c.approve(a);
    const jobs = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt))).map((j) => j.command);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    // Started under "Every merge" on a low-risk ticket: only the quick check is on its list.
    expect(await jobs()).toEqual(["pnpm test"]);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "before_release" })).statusCode).toBe(200);
    release = true;

    expect(await c.outcome(a)).toBe("merged");
    // The full check ran as a second job, and the merge landed only after both.
    expect(await jobs()).toEqual(["pnpm test", "pnpm test:full"]);
    expect((await c.summaries(a)).some((s) => /changed to "Before a release only" while this merge was waiting/.test(s))).toBe(true);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    expect(c.gh.state.cancels).toEqual([]);
    // The branch pushed under "Every merge" is asked for in the delete pass at landing, once, and is deleted.
    expect(await c.waitFor(() => c.gh.state.ciBranchLists === 1)).toBe(true);
    expect(await c.waitFor(() => c.gh.state.deletedBranches.length === 1)).toBe(true);
    expect(c.gh.state.deletedBranches).toEqual([`bossman-ci/${a}`]);
  }, 60_000);

  // BOS-4388 (round 1 reviews): the usual case is a quick check that has already PASSED while the merge waits on GitHub (11 min
  // against 25 to 40). The setting changes then; the full check still runs on the same merge before it lands.
  it.each([
    { name: "the merge queue", train: true },
    { name: "single-merge mode", train: false },
  ])("$name: changing the project to Before a release only after the quick check passed, while waiting on GitHub, runs the full check before landing", async ({ train }) => {
    const c = await setup({ train });
    c.gh.state.ci = () => "running";
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    const a = await c.ticket("A");
    await c.approve(a);
    const jobs = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt)));
    // The quick check passed and the merge is still waiting on GitHub's run: nothing has landed.
    expect(await c.waitFor(async () => (await c.events(a, "check_ended")).some((e) => e.passed === true) && (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    expect(c.git.pushes).toEqual([]);
    expect((await jobs()).map((j) => [j.command, j.state])).toEqual([["pnpm test", "passed"]]);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "before_release" })).statusCode).toBe(200);

    expect(await c.outcome(a)).toBe("merged");
    // The full check ran after the wait stopped, and the merge landed only after it passed.
    expect((await jobs()).map((j) => [j.command, j.state])).toEqual([["pnpm test", "passed"], ["pnpm test:full", "passed"]]);
    const rows = await c.db.select().from(checkResults).where(eq(checkResults.ticketId, a));
    expect(rows.filter((r) => r.kind === "deep_verify" && r.passed).length).toBeGreaterThan(0);
    expect((await c.summaries(a)).some((s) => /changed to "Before a release only" while this merge was waiting/.test(s))).toBe(true);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
    expect(c.gh.state.cancels).toEqual([]);
    expect(await c.waitFor(() => c.gh.state.deletedBranches.length === 1)).toBe(true);
    expect(c.gh.state.deletedBranches).toEqual([`bossman-ci/${a}`]);
  }, 60_000);

  // BOS-4388 (infra review): a merge that began with no check at all (the project names no check command) and waits on GitHub
  // must not land on nothing when the project then changes to "Before a release only" with a full check set.
  it("a merge that began with no check and waited on GitHub runs the full check when the project changes to Before a release only", async () => {
    const c = await setup({ train: false });
    c.gh.state.ci = () => "running";
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { verifyCommand: null, deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    const jobs = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt))).map((j) => [j.command, j.state]);
    expect(await jobs()).toEqual([]);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "before_release" })).statusCode).toBe(200);

    expect(await c.outcome(a)).toBe("merged");
    expect(await jobs()).toEqual([["pnpm test:full", "passed"]]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
  }, 60_000);

  // BOS-4388 (round 2 reviews): the full check added mid-merge stays on the list. If main moves while it runs, the rebuilt merge
  // is a new tree: it must run the full check again before it lands, not land with nothing run on it.
  it("a merge that began with no check runs the added full check again on the rebuilt merge when main moves while it runs", async () => {
    let release = false;
    const c = await setup({ train: false, holdJobs: (who) => who === "A" && !release });
    c.gh.state.ci = () => "running";
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { verifyCommand: null, deepVerifyCommand: "pnpm test:full" })).statusCode).toBe(200);
    const a = await c.ticket("A");
    await c.approve(a);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1)).toBe(true);
    const jobs = async () => (await c.db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, a), eq(checkJobs.kind, "merge"))).orderBy(asc(checkJobs.queuedAt))).map((j) => [j.command, j.state]);

    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "before_release" })).statusCode).toBe(200);
    // The full check is now running on the first merge copy; main moves under it.
    expect(await c.waitFor(async () => (await jobs()).length === 1 && (await jobs())[0]![1] === "running")).toBe(true);
    c.git.advance("X");
    release = true;

    expect(await c.outcome(a)).toBe("merged");
    // The first copy's pass could not land (main moved); the rebuilt copy ran the full check too before it landed.
    expect(await jobs()).toEqual([["pnpm test:full", "passed"], ["pnpm test:full", "passed"]]);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A"]);
  }, 60_000);

  // BOS-3955 (restart rule): a server restart partway through a merge-queue / GitHub CI wait after wait_for_ci is unticked
  // resumes both the in-flight head and the queued waiter with wait_for_ci = false, zero new bossman-ci pushes, and lands both.
  it("server restart partway through the wait after untick: resumed attempts read wait_for_ci = false, push no bossman-ci, and land on Boss Man's own check", async () => {
    let releaseA = false;
    const c = await setup({ slots: 1, leader: true, holdJobs: (who) => who === "A" && !releaseA });
    c.gh.state.ci = () => "running";
    const [a, b] = [await c.ticket("A"), await c.ticket("B")];
    // Record passed review rows so resumeMergesOnPromotion (which resumes approved review_requests after a restart) picks up A then B.
    await c.db.insert(reviewRequests).values([
      { ticketId: a, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 120_000) },
      { ticketId: b, kind: "code", reviewerAgentId: c.workerId, round: 1, seq: 0, status: "approved", decidedAt: new Date(Date.now() - 60_000) },
    ]);
    await approveInOrder(c, [a]);
    await c.approve(b);
    // A has pushed bossman-ci and entered GitHub CI wait while its own check runs; B is queued waiting for the single merge slot.
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_started")).length === 1 && (await c.events(b, "hold_started")).some((e) => e.hold === "train"))).toBe(true);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "A")).toHaveLength(1);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toEqual([]);

    // Owner unticks "Wait for GitHub CI before merging" while A's own check is still running and B is still waiting in the queue.
    expect((await c.req("PATCH", `/api/projects/${c.projectId}`, { githubCi: "review_only" })).statusCode).toBe(200);
    expect(await c.waitFor(async () => (await c.events(a, "ci_wait_ended")).length === 1)).toBe(true);

    // Server restarts partway through the wait: old instance stops, in-memory train resets, new instance boots on the same DB.
    const next = await c.restart();
    const resumed = await next.sweeps.resumeMergesOnPromotion(new Date());
    expect(resumed.started).toBe(2);

    // Release A's running check job; both A (resumed head) and B (resumed waiter) land on Boss Man's own check alone.
    releaseA = true;
    expect(await c.waitFor(async () => (await c.stateOf(a)) === "done" && (await c.stateOf(b)) === "done", 20_000)).toBe(true);
    expect(c.git.pushes.map((p) => p.ticket)).toEqual(["A", "B"]);
    // Zero new bossman-ci pushes or CI waits after untick/restart (A keeps only its pre-untick push; B has zero).
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "A")).toHaveLength(1);
    expect(c.git.seen.filter((s) => s.phase === "publish" && s.ticket === "B")).toEqual([]);
    expect(await c.events(a, "ci_wait_started")).toHaveLength(1);
    expect(await c.events(b, "ci_wait_started")).toEqual([]);
    expect(c.gh.state.cancels).toEqual([]);
    expect(c.git.seen.filter((s) => s.phase === "unpublish")).toEqual([]);
  }, 60_000);
});
