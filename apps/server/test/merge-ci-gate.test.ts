// BOS-1070: the merge gate waits for GitHub CI on the exact merge commit before it merges. A fake GitHub answers the
// Actions run and job reads (BOS-1630) and, only when a test says the token has Checks, the annotation reads; by default it
// is the owner's kind of token (Actions: Read-only, no Checks) and refuses every Checks API read with 403. A fake runner
// answers the split merge (prepare, publish, finish).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";

// Hoisted so it is set before review.ts reads it: a landing in server mode re-reads its check job row this often.
// The retarget interval is short too, so a refresh that shouldn't happen (CI gating on) would show within the test.
vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "20";
  process.env.BOSSMAN_MERGE_RETARGET_MS = "20";
  // BOS-1821: a merge waiting for a landing turn asks again only when the gate pushes main, never on the clock, in these tests.
  process.env.BOSSMAN_TURN_WAIT_RECHECK_MS = "600000";
});
// BOS-4223: a test can hold the landing's "did this ticket leave the merge queue?" reads (`lineReads.hold()` until `release()`),
// so what reads the stop first is the test's choice and not a race between two 20 ms polls. Not held, they read as usual.
const lineReads = vi.hoisted(() => {
  let gate: Promise<void> | null = null;
  let open: () => void = () => undefined;
  return {
    waiting: 0,
    hold() {
      this.waiting = 0;
      gate = new Promise<void>((resolve) => (open = resolve));
    },
    release() {
      gate = null;
      open();
    },
    async pass() {
      if (!gate) return;
      this.waiting++;
      await gate;
    },
  };
});
vi.mock("../src/services/merge-line.js", async (importActual) => {
  const real = await importActual<typeof import("../src/services/merge-line.js")>();
  return {
    ...real,
    leftLineSince: async (...args: Parameters<typeof real.leftLineSince>) => {
      await lineReads.pass();
      return real.leftLineSince(...args);
    },
  };
});
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, checkJobs, checkResults, companies, decisions, githubCallCounts, projects, reviewRequests, settings, ticketDependencies, ticketMessages, tickets, wakes } from "../src/db/schema.js";
import { createLeader } from "../src/leader.js";
import { CANT_RERUN_EXIT, FLAKE_RETRY_KIND, GATE_RERUN_MARK, TOUCHED_EXIT } from "../src/services/ci-flake.js";
import { CI_GAVE_UP_KIND, CI_GAVE_UP_WINDOW_MS } from "../src/services/merge-ci-step.js";
import { MERGE_CANCELLED_CHECK_TEXT } from "../src/services/check-queue.js";
import { PREFLIGHT_STARTED_KIND } from "../src/services/ci-preflight.js";
import { CI_BRANCH_BATCH_MS, CI_BRANCH_CEILING, CI_BRANCH_MAX_CONSECUTIVE_FAILURES, CI_BRANCH_MAX_DELETES_PER_PASS, CI_BRANCH_STALE_MS, ciBranchBatcher } from "../src/services/merge-status.js";
import { pauseCiToken } from "../src/services/ci-token-pause.js";
import { setLockRetryBase } from "../src/services/review.js";
import { landingTurns } from "../src/services/landing-turn.js";
import { MERGE_LINE_KIND } from "../src/services/merge-line.js";
import { holdView } from "../src/services/review-holds.js";
import { CHECK_FAILURE_KIND } from "../src/services/check-failure-key.js";
import { recordKnownFailure } from "../src/services/known-failures.js";
import { OVERLAP_HOLD_KIND } from "../src/services/overlap-hold.js";
import { conversationLines } from "../src/services/ticket-chat.js";
import { approveAndWait } from "./helpers.js";
import { CHECK_JOBS, playQueue } from "./helpers/queue-runner.js";
import { signedInOwner } from "./helpers/owner-session.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  setLockRetryBase(60_000);
  lineReads.release();
  ctx?.release();
  await new Promise((r) => setTimeout(r, 30));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const API = "https://api.github.com/repos/leon/site";
const MAIN = "a".repeat(40);
const MERGE = "e".repeat(40);
const TREE = "f".repeat(40);
const FINAL = "c".repeat(40);

type Job = { id: number; name: string; status: string; conclusion: string | null; html_url?: string; runner_name?: string | null; steps?: Array<{ number: number; name: string; status: string; conclusion: string | null; started_at?: string; completed_at?: string }> };
/** One workflow run on the commit and its jobs, as GitHub's Actions API gives them. */
type WorkflowRun = { id: number; name: string; workflow_id: number; event: string; status: string; conclusion: string | null; created_at: string; html_url?: string; jobs: Job[] };
type Ci = { runs: WorkflowRun[] };
const job = (name: string, conclusion: string, id: number, failedStep?: string): Job => ({ id, name, status: "completed", conclusion, runner_name: "GitHub Actions 1", steps: [{ number: 1, name: "Set up job", status: "completed", conclusion: "success" }, { number: 2, name: failedStep ?? "Run tests", status: "completed", conclusion: failedStep ? "failure" : "success" }] });
const run = (status: string, conclusion: string | null, jobs: Job[], extra: Partial<WorkflowRun> = {}): WorkflowRun => ({ id: 9, name: "CI", workflow_id: 100, event: "push", status, conclusion, created_at: "2026-11-16T10:00:00Z", html_url: "https://github.com/leon/site/actions/runs/9", jobs, ...extra });
const green = (): Ci => ({ runs: [run("completed", "success", [job("check", "success", 1), job("images (arm64)", "success", 2)])] });
// GitHub makes a job only when it is reached: "images" hasn't begun, yet the run is still in progress, so the gate waits.
const running = (): Ci => ({ runs: [run("in_progress", null, [job("changes", "success", 1)])] });
const red = (jobs: Job[]): Ci => ({ runs: [run("completed", "failure", jobs)] });

/**
 * A fake GitHub: `ci(sha, nth)` says what CI looks like on the nth read of a commit; `status` forces an HTTP error on every
 * read; `checks` (off by default) lets the token read the Checks API, which only the annotations come from.
 */
/** A made-up 40-hex commit id for a branch name. */
const fakeSha = (name: string) => Buffer.from(name).toString("hex").padEnd(40, "0").slice(0, 40);
function fakeGitHub() {
  const calls: string[] = [];
  const reads = new Map<string, number>();
  const state = {
    ci: (_sha: string, _nth: number): Ci => green(),
    status: null as number | null,
    checks: false,
    annotations: new Map<number, unknown[]>(),
    /** A job's log text, or the HTTP status the log read is refused with. Absent: 404. */
    logs: new Map<number, string | number>(),
    /** The runs the CI branch lists (GitHub's `?branch=` read): used to tell a run replaced by a newer push from a lone cancel. */
    branchRuns: [] as Array<{ id: number; head_sha: string; created_at: string; status: string; conclusion: string | null }>,
    reruns: [] as string[],
    rerunStatus: 201,
    /** BOS-1733: "re-run failed jobs" requests, and the status GitHub answers them with. */
    failedReruns: [] as string[],
    failedRerunStatus: 201,
    /** BOS-1733: a public repo: annotations read without a token are answered even when the token has no Checks. */
    publicRepo: false,
    ciBranches: new Map<string, number>(),
    /** BOS-4242: the auth header of CI branch delete requests, and the auth header of CI branch list/commit reads, in order. */
    deleteAuth: [] as string[],
    ciReadAuth: [] as string[],
    /** BOS-4242: when set, CI branch deletes are refused with this answer (made-up wording). */
    deleteRefusal: null as { status: number; message: string } | null,
    /** BOS-4308: branch names whose DELETE throws a transport error instead of returning an HTTP response. */
    deleteThrowBranches: new Set<string>(),
    /** BOS-4242: when set, CI branch commit-date reads are refused with this answer (made-up wording). */
    commitRefusal: null as { status: number; message: string } | null,
    /** BOS-4242: when set, the CI branch list read waits for this promise (a slow GitHub). */
    ciBranchesWait: null as Promise<void> | null,
    /** BOS-2082: the workflow's recent green runs (`/actions/workflows/<id>/runs?status=success`) and their jobs. */
    greenRuns: [] as Array<{ id: number; jobs: Job[] }>,
    /** BOS-2301: "cancel this run" requests, and the status GitHub answers them with. */
    cancels: [] as string[],
    cancelStatus: 202,
    /** BOS-4238: the token each Actions write (re-run, re-run of failed jobs, cancel) came with, in order; and what GitHub answers the second account's token ("made-up-ci-token-value") with, when set (made-up wording). */
    writeAuth: [] as string[],
    ciWriteRefusal: null as { status: number; message: string } | null,
    /** BOS-3542: commits whose Actions runs GitHub answers "Not Found" for (a lost or never-seen merge copy). */
    notFound: new Set<string>(),
    /** BOS-3952: the CI workflow's recent runs on main (`/actions/workflows/ci.yml/runs?branch=main`), as minutes each took. Empty: GitHub answers 404. */
    mainRunMinutes: null as number[] | null,
  };
  const last = new Map<number, WorkflowRun>();
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    // BOS-4238: the token of every Actions write is kept, and the second account's token can be refused (suspended, revoked, ...).
    if (init?.method === "POST" && /\/actions\/runs\/\d+\/(rerun|rerun-failed-jobs|cancel)$/.test(url)) {
      const auth = String((init.headers as Record<string, string> | undefined)?.authorization ?? "");
      state.writeAuth.push(auth);
      if (state.ciWriteRefusal && auth === "Bearer made-up-ci-token-value") {
        if (/\/cancel$/.test(url)) state.cancels.push(url);
        else if (/\/rerun-failed-jobs$/.test(url)) state.failedReruns.push(url);
        else state.reruns.push(url);
        return json(state.ciWriteRefusal.status, { message: state.ciWriteRefusal.message });
      }
    }
    // BOS-1749: the CI branches on the repo (name -> commit time), listed and deleted by the sweep.
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
    if (/\/git\/matching-refs\/heads\/bossman-ci\//.test(url)) {
      if (state.ciBranchesWait) await state.ciBranchesWait;
      state.ciReadAuth.push(auth);
      return json(200, [...state.ciBranches].map(([name]) => ({ ref: `refs/heads/${name}`, object: { sha: fakeSha(name) } })));
    }
    const commit = /\/git\/commits\/([0-9a-f]{40})/.exec(url);
    if (commit) {
      state.ciReadAuth.push(auth);
      if (state.commitRefusal) return json(state.commitRefusal.status, { message: state.commitRefusal.message });
      const hit = [...state.ciBranches].find(([name]) => fakeSha(name) === commit[1]);
      return hit ? json(200, { committer: { date: new Date(hit[1]).toISOString() } }) : json(404, {});
    }
    if (init?.method === "DELETE" && /\/git\/refs\/heads\//.test(url)) {
      state.deleteAuth.push(auth);
      const branch = decodeURIComponent(url.split("/git/refs/heads/")[1]!);
      if (state.deleteThrowBranches.has(branch)) throw new Error("socket hang up");
      if (state.deleteRefusal) return json(state.deleteRefusal.status, { message: state.deleteRefusal.message });
      state.ciBranches.delete(branch);
      return new Response(null, { status: 204 });
    }
    if (state.status) return json(state.status, { message: "Resource not accessible by personal access token" });
    const authed = !!(init?.headers as Record<string, string> | undefined)?.authorization;
    if (/\/check-runs|\/check-suites/.test(url) && !state.checks && !(state.publicRepo && !authed)) return json(403, { message: "Resource not accessible by personal access token" });
    if (/\/actions\/runs\/\d+\/rerun-failed-jobs$/.test(url)) {
      state.failedReruns.push(url);
      return state.failedRerunStatus === 201 ? json(201, {}) : json(state.failedRerunStatus, { message: "Resource not accessible by personal access token" });
    }
    const runs = /\/actions\/runs\?head_sha=([0-9a-f]+)/.exec(url);
    const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
    const notes = /\/check-runs\/(\d+)\/annotations/.exec(url);
    if (/\/actions\/runs\/\d+\/cancel$/.test(url)) {
      state.cancels.push(url);
      return state.cancelStatus === 202 ? json(202, {}) : json(state.cancelStatus, { message: "Resource not accessible by personal access token" });
    }
    if (/\/actions\/runs\/\d+\/rerun$/.test(url)) {
      state.reruns.push(url);
      return state.rerunStatus === 201 ? json(201, {}) : json(state.rerunStatus, { message: "Resource not accessible by personal access token" });
    }
    if (/\/actions\/workflows\/ci\.yml\/runs\?branch=main/.test(url) && state.mainRunMinutes) {
      const began = Date.now() - 3 * 3_600_000;
      return json(200, { workflow_runs: state.mainRunMinutes.map((m, i) => ({ id: 5000 + i, run_attempt: 1, name: "CI", event: "push", status: "completed", conclusion: "success", head_sha: fakeSha(`main-${i}`), created_at: new Date(began).toISOString(), updated_at: new Date(began + m * 60_000).toISOString() })) });
    }
    if (/\/actions\/runs\?branch=/.test(url)) return json(200, { total_count: state.branchRuns.length, workflow_runs: state.branchRuns });
    if (runs) {
      const sha = runs[1]!;
      if (state.notFound.has(sha)) return json(404, { message: "Not Found" });
      const nth = (reads.get(sha) ?? 0) + 1;
      reads.set(sha, nth);
      const list = state.ci(sha, nth).runs;
      for (const r of list) last.set(r.id, r);
      return json(200, { total_count: list.length, workflow_runs: list.map(({ jobs: _jobs, ...r }) => ({ ...r, head_sha: sha })) });
    }
    if (/\/actions\/workflows\/\d+\/runs\?status=success/.test(url)) return json(200, { total_count: state.greenRuns.length, workflow_runs: state.greenRuns.map((r) => ({ id: r.id, status: "completed", conclusion: "success" })) });
    if (jobs) return json(200, { jobs: last.get(Number(jobs[1]))?.jobs ?? state.greenRuns.find((r) => r.id === Number(jobs[1]))?.jobs ?? [] });
    const logUrl = /\/actions\/jobs\/(\d+)\/logs/.exec(url);
    if (logUrl) {
      const l = state.logs.get(Number(logUrl[1]));
      return typeof l === "number" ? json(l, { message: "Resource not accessible by personal access token" }) : l === undefined ? json(404, { message: "Not Found" }) : new Response(l, { status: 200 });
    }
    if (notes) return json(200, state.annotations.get(Number(notes[1])) ?? []);
    return json(404, { message: `no fake for ${url}` });
  }) as typeof globalThis.fetch;
  return { fetch, calls, state, reads };
}

/**
 * queue: the fake runner plays the check queue (helpers/queue-runner.ts): it takes check jobs and ends each with the gate's
 * own check result (verifyRed; holdVerify keeps it running until release). Since BOS-1503 every merge with checks is a
 * queued job. The tests in "with the server check queue" end their jobs by hand (finishJob) and leave it off.
 */
async function setup(opts: { features?: string[]; holdVerify?: boolean; verifyRed?: boolean; workflows?: boolean; switchOn?: boolean; finishes?: unknown[]; prepares?: unknown[]; prepare?: (c: Extract<RunnerCommand, { type: "workspace.merge" }>) => unknown; changed?: string[]; noCiToken?: boolean; queue?: boolean; takes?: boolean; afterGatePassMs?: number; publishBranch?: boolean; now?: () => Date; refuse?: { publish?: string | null; finish?: string | null }; /** BOS-4254: the runner's push (phase "publish") fails with this text, as workspace.ts words it. */ publishError?: string } = {}) {
  const gh = fakeGitHub();
  const { db, close } = await openPglite();
  // In charge until a test hands over (BOS-1752): `lead.on = false` plays the blue/green switch on this copy.
  const lead = { on: true };
  const leader = { ...createLeader(), isLeader: () => lead.on };
  const master = { version: 1, key: randomBytes(32) };
  const build = () => buildApp({ db, master, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: gh.fetch, leader, ...(opts.now ? { now: opts.now } : {}), ciTiming: { pollMs: 10, graceMs: 60, ceilingMs: 3_000, retryMs: 5, ...(opts.afterGatePassMs ? { afterGatePassMs: opts.afterGatePassMs } : {}) } });
  const built = await build();
  // BOS-3762: the owner rows without POST /api/setup's password hash (about 80 ms of CPU a test); no test here signs in.
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/leon/site.git", verifyCommand: "pnpm test" });
  const { secret } = (await req("POST", "/api/secrets", { name: "GitHub", kind: "generic", value: "github-token-value" })).json();
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId: company.id, envName: "GIT_TOKEN" });
  // BOS-2285: with no second account's token the gate raises the "CI identity" owner card; the tests below that count
  // open cards run with one granted, and noCiToken tests that card itself.
  if (!opts.noCiToken) {
    const { secret: ciSecret } = (await req("POST", "/api/secrets", { name: "GitHub CI", kind: "generic", value: "made-up-ci-token-value" })).json();
    await req("POST", `/api/secrets/${ciSecret.id}/grants`, { companyId: company.id, envName: "GIT_CI_TOKEN" });
  }
  // BOS-4370: the project's own "GitHub CI" setting is the only switch; `switchOn: false` keeps a new project's starting value
  // ("review_only" here, the first company): no merge waits on GitHub.
  if (opts.switchOn !== false) expect((await req("PATCH", `/api/projects/${project.id}`, { githubCi: "every_merge" })).statusCode).toBe(200);
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  const held: Array<() => void> = [];
  const reply = (c: { requestId: string }, data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data }));
  const ownCheck = () => (opts.verifyRed ? { ok: false, exitCode: 1, timedOut: false, output: "1 test failed in the gate's own check" } : { ok: true, exitCode: 0, timedOut: false, output: "ok" });
  const queue = opts.queue ? playQueue(built.checks, reg.runnerId, ownCheck, opts.holdVerify ? held : undefined) : null;
  // BOS-4239: GitHub gets a merge copy only once its queued check has started. Without `queue` the tests end jobs by hand (or
  // never), so this plays the dispatcher taking each queued job (running, never ended); `takes: false` leaves them queued.
  let taking = !opts.queue && opts.takes !== false;
  const taker = (async () => {
    while (taking) {
      await db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.state, "queued")).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  built.runners.connect(
    reg.runnerId,
    (c) => {
      sent.push(c);
      if (c.type === "check.run") queue?.run(c);
      if (c.type === "workspace.diff") reply(c, { baseCommit: MAIN, head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Work" }], files: (opts.changed ?? ["src/a.ts"]).map((path) => ({ path, added: 1, removed: 0 })), diff: "", truncated: false });
      if (c.type === "workspace.carried") reply(c, { carried: [] });
      if (c.type === "workspace.migrations") reply(c, { needed: false, reason: "No other branch uses this ticket's migration numbers." });
      if (c.type === "workspace.verify") {
        const answer = () => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: opts.verifyRed ? { ok: false, exitCode: 1, timedOut: false, output: "1 test failed in the gate's own check", ms: 5 } : { ok: true, exitCode: 0, timedOut: false, output: "ok", ms: 5 } });
        if (opts.holdVerify) held.push(answer);
        else queueMicrotask(answer);
      }
      if (c.type === "workspace.merge") {
        // BOS-4262: the git host refusing the CI branch push (publish) or the merge to main (finish).
        const refusal = c.phase === "publish" ? opts.refuse?.publish : c.phase === "finish" ? opts.refuse?.finish : null;
        if (refusal) queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: false, error: refusal }));
        else if (c.phase === "prepare" && opts.prepare) {
          const a = opts.prepare(c) as { runnerError?: string } | null;
          // BOS-2119: a runner that fails the request (the merge attempt throws).
          if (a && typeof a === "object" && a.runnerError) queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: false, error: a.runnerError }));
          else reply(c, a);
        }
        else if (c.phase === "prepare") reply(c, opts.prepares?.length ? opts.prepares.shift() : { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN });
        else if (c.phase === "publish" && opts.publishError) queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: false, error: opts.publishError }));
        else if (c.phase === "publish") {
          // BOS-4242: a test can simulate the branch existing on GitHub from the publish (the real runner pushes it).
          if (opts.publishBranch) gh.state.ciBranches.set(`bossman-ci/${c.ticketId}`, Date.now());
          reply(c, { status: "published", branch: `bossman-ci/${c.ticketId}`, commit: c.commit, hasWorkflows: opts.workflows !== false });
        }
        else if (c.phase === "unpublish") reply(c, { status: "unpublished", branch: `bossman-ci/${c.ticketId}` });
        else if (c.phase === "finish" && opts.finishes?.length) reply(c, opts.finishes.shift());
        else reply(c, { status: "merged", commit: FINAL, ...(c.phase === "finish" ? { checked: { sha: MERGE, tree: TREE, ms: 0 } } : {}) });
      }
      return true;
    },
    [...(opts.features ?? ["carried-check", "ci-publish"]), ...(opts.queue ? [CHECK_JOBS] : [])],
  );
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Add rate limiting", assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
  await db.update(tickets).set({ branch: `bossman/${ticket.id}` }).where(eq(tickets.id, ticket.id));
  await db.delete(wakes);
  const state = async () => (await db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0]!;
  const merges = () => sent.filter((c): c is Extract<RunnerCommand, { type: "workspace.merge" }> => c.type === "workspace.merge").map((c) => c.phase ?? "plain");
  const events = async () => (await db.select({ kind: activity.kind, summary: activity.summary }).from(activity).where(eq(activity.ticketId, ticket.id))).filter((e) => e.kind === "merge_ci").map((e) => e.summary);
  const release = () => held.splice(0).forEach((r) => r());
  // BOS-4308: a second server on the same database and key, as after a restart (nothing in memory carries over).
  const rebuild = build;
  return { ...built, db, close: async () => (queue?.stop(), (taking = false), await taker, await close()), req, company, worker, project, ticket, sent, gh, state, merges, events, release, held, lead, rebuild };
}

describe("the sweep of leftover CI branches (BOS-1749)", () => {
  it("deletes old bossman-ci branches (a restart mid-check left them) and keeps recent ones; no other branch is ever read or deleted", async () => {
    const c = (ctx = await setup());
    const now = Date.now();
    c.gh.state.ciBranches.set("bossman-ci/old-one", now - 7 * 3_600_000);
    c.gh.state.ciBranches.set("bossman-ci/old-two", now - 30 * 3_600_000);
    c.gh.state.ciBranches.set("bossman-ci/recent", now - 30 * 60_000);
    const r = await c.review.sweepCiBranches();
    expect(r.deleted.sort()).toEqual(["bossman-ci/old-one", "bossman-ci/old-two"]);
    expect([...c.gh.state.ciBranches.keys()]).toEqual(["bossman-ci/recent"]);
    expect(c.gh.calls.every((u) => !/heads\/(main|bossman\/)/.test(u))).toBe(true);
    // Run twice: nothing more to delete.
    expect((await c.review.sweepCiBranches()).deleted).toEqual([]);
  });

  it("BOS-4242: freshly merged tickets lose their branches in one pass regardless of age, open-ticket branches are kept and cost no commit read", async () => {
    const c = (ctx = await setup());
    const now = Date.now();
    // Five tickets, each merged (done), each with a branch committed a minute ago: freshly merged, so the old 6-hour age rule
    // must not save them.
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: `Merged ${i}`, number: 100 + i, systemState: "done" } as never).returning();
      ids.push(t!.id);
      c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, now - 60_000);
    }
    // BOS-4242: a merged ticket still in Watching (after-merge checks) does not keep its branch either, however fresh.
    const [watching] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Merged, watching", number: 200, systemState: "watching", mergeCommit: "a".repeat(40) } as never).returning();
    c.gh.state.ciBranches.set(`bossman-ci/${watching!.id}`, now - 60_000);
    // One branch of a ticket still open is kept even when old (its ticket hasn't merged).
    c.gh.state.ciBranches.set(`bossman-ci/${c.ticket.id}`, now - 8 * 3_600_000);
    // A gone ticket's old branch is deleted; a gone ticket's recent branch and a recent non-ticket name stay under BOS-1749's
    // 6-hour rule.
    const goneOld = "00000000-0000-4000-8000-000000000000";
    const goneRecent = "00000000-0000-4000-8000-000000000001";
    c.gh.state.ciBranches.set(`bossman-ci/${goneOld}`, now - 8 * 3_600_000);
    c.gh.state.ciBranches.set(`bossman-ci/${goneRecent}`, now - 30 * 60_000);
    c.gh.state.ciBranches.set("bossman-ci/recent-no-ticket", now - 30 * 60_000);
    const deletes = () => c.gh.state.ciBranches.size;
    const before = deletes();
    c.gh.calls.length = 0;
    let clock = now;
    const batch = ciBranchBatcher({ everyMs: 10 * 60_000, now: () => clock });
    // Five merges in the ten minutes each ask for a pass: the first runs it, the other four are inside the window and queue
    // one pending pass instead of dropping it.
    const first = batch.ask(() => c.review.sweepCiBranches());
    const more = [batch.ask(() => c.review.sweepCiBranches()), batch.ask(() => c.review.sweepCiBranches()), batch.ask(() => c.review.sweepCiBranches()), batch.ask(() => c.review.sweepCiBranches())];
    expect(more.every((p) => p === null)).toBe(true);
    // BOS-4308: per-pass cap is 5 deletes, so 5 of the 7 eligible branches go in pass 1 and the remaining 2 go in pass 2.
    expect(await first).toEqual({ deletes: 5, failed: 0 });
    expect(before - deletes()).toBe(5);
    // Inside the window the minute sweep's pending pass and the idle sweep both wait; the queued pass survives and runs as
    // soon as the same batcher's clock reaches ten minutes, clearing the remaining 2 eligible branches.
    expect(batch.pending(() => c.review.sweepCiBranches())).toBeNull();
    expect(batch.idle(() => c.review.sweepCiBranches())).toBeNull();
    clock = now + 10 * 60_000;
    const queued = batch.pending(() => c.review.sweepCiBranches());
    expect(queued).not.toBeNull();
    expect(await queued).toEqual({ deletes: 2, failed: 0 });
    expect(before - deletes()).toBe(7);
    // The open ticket's branch and the two recent unknowns stay; every merged ticket's is gone.
    expect([...c.gh.state.ciBranches.keys()].sort()).toEqual([`bossman-ci/${c.ticket.id}`, `bossman-ci/${goneRecent}`, "bossman-ci/recent-no-ticket"].sort());
    expect(ids.every((id) => !c.gh.state.ciBranches.has(`bossman-ci/${id}`))).toBe(true);
    expect(c.gh.state.ciBranches.has(`bossman-ci/${watching!.id}`)).toBe(false);
    // API calls: only the three branches whose ticket is unknown/non-UUID needed a commit-date read (and pass 1 stopped at 5
    // deletes without reading commit dates for branches past the cap); known open/merged branches cost none.
    const readShas = c.gh.calls.filter((u) => /\/git\/commits\//.test(u)).map((u) => u.split("/git/commits/")[1]!);
    expect(readShas.sort()).toEqual([fakeSha(`bossman-ci/${goneOld}`), fakeSha(`bossman-ci/${goneRecent}`), fakeSha("bossman-ci/recent-no-ticket")].sort());
    // The queue is consumed: another minute tick does not hit GitHub again.
    expect(batch.pending(() => c.review.sweepCiBranches())).toBeNull();
    // Ten minutes later the idle sweep (30-minute leftover schedule) runs when its window is open and never queues one.
    clock += 10 * 60_000;
    expect(await batch.idle(() => c.review.sweepCiBranches())).toEqual({ deletes: 0, failed: 0 });
    expect(batch.pending(() => c.review.sweepCiBranches())).toBeNull();
  });

  it("BOS-4242: deletes use GIT_CI_TOKEN when granted, while reads stay on GIT_TOKEN", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Merged", number: 300, systemState: "done" } as never).returning();
    c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, Date.now() - 60_000);
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [`bossman-ci/${t!.id}`], failed: 0 });
    expect(c.gh.state.deleteAuth).toEqual(["Bearer made-up-ci-token-value"]);
    expect(c.gh.state.ciReadAuth.length).toBeGreaterThan(0);
    expect(c.gh.state.ciReadAuth.every((a) => a === "Bearer github-token-value")).toBe(true);
    const rows = await c.db.select().from(githubCallCounts).where(eq(githubCallCounts.companyId, c.company.id));
    expect(rows.find((r) => r.kind === "branch_delete")).toMatchObject({ tokenName: "GIT_CI_TOKEN", result: "ok" });
  });

  it("BOS-4242: with no GIT_CI_TOKEN configured, deletes use GIT_TOKEN", async () => {
    const c = (ctx = await setup({ noCiToken: true }));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Merged", number: 301, systemState: "done" } as never).returning();
    c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, Date.now() - 60_000);
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [`bossman-ci/${t!.id}`], failed: 0 });
    expect(c.gh.state.deleteAuth).toEqual(["Bearer github-token-value"]);
    const rows = await c.db.select().from(githubCallCounts).where(eq(githubCallCounts.companyId, c.company.id));
    expect(rows.find((r) => r.kind === "branch_delete")).toMatchObject({ tokenName: "GIT_TOKEN", result: "ok" });
  });

  it("BOS-4242/BOS-4238: a stopped refusal of GIT_CI_TOKEN pauses it, never falls back to GIT_TOKEN, and stops further deletes", async () => {
    const c = (ctx = await setup());
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: `Merged ${i}`, number: 310 + i, systemState: "done" } as never).returning();
      ids.push(t!.id);
      c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, Date.now() - 60_000);
    }
    c.gh.state.deleteRefusal = { status: 401, message: "Bad credentials (made-up)" };
    const r = await c.review.sweepCiBranches();
    expect(r.deleted).toEqual([]);
    expect(r.failed).toBe(1);
    // One delete tried with the second account's token; none with the owner's, and the second branch was not tried.
    expect(c.gh.state.deleteAuth).toEqual(["Bearer made-up-ci-token-value"]);
    expect(c.gh.state.ciBranches.size).toBe(2);
    const pause = await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`);
    expect(pause).toHaveLength(1);
    const cards = await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(sql`${decisions.question} like 'GitHub refused the second account''s token for Boss Man%'`);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.dedupeKey).toContain(`owner-todo:ci-token-paused:${c.company.id}:`);
    // While paused, another sweep makes no delete call at all and uses neither token for one.
    c.gh.state.deleteRefusal = null;
    c.gh.state.deleteAuth.length = 0;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    expect(c.gh.state.deleteAuth).toEqual([]);
    expect(c.gh.state.ciBranches.size).toBe(2);
    expect(ids.every((id) => c.gh.state.ciBranches.has(`bossman-ci/${id}`))).toBe(true);
  });

  it("BOS-4242: a rate-limited delete stops the pass and leaves the remaining branches for the next pass", async () => {
    let ms = Date.now();
    const c = (ctx = await setup({ now: () => new Date(ms) }));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const branches: string[] = [];
    for (let i = 0; i < 3; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: `Merged ${i}`, number: 320 + i, systemState: "done" } as never).returning();
      branches.push(`bossman-ci/${t!.id}`);
      c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, ms - 60_000);
    }
    c.gh.state.deleteRefusal = { status: 429, message: "Too Many Requests (made-up)" };
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    // Only the first delete was tried; the other two were left for the next pass, and only the second account's token was used.
    expect(c.gh.state.deleteAuth).toEqual(["Bearer made-up-ci-token-value"]);
    expect(c.gh.state.ciBranches.size).toBe(3);
    // Rate limiting is not a stopped token: no pause and no owner card.
    expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toHaveLength(0);
    expect(await c.db.select().from(decisions).where(sql`${decisions.question} like 'GitHub refused the second account''s token for Boss Man%'`)).toHaveLength(0);
    // Once the rate-limit wait passes (BOS-4319 holds calls for a minute) and GitHub stops refusing, the next pass clears the rest.
    ms += 61_000;
    c.gh.state.deleteRefusal = null;
    const next = await c.review.sweepCiBranches();
    expect(next.failed).toBe(0);
    expect(next.deleted.sort()).toEqual(branches.sort());
    expect(c.gh.state.ciBranches.size).toBe(0);
  });

  it("BOS-4242: a rate-limited commit-date read stops the pass instead of treating the branch as old", async () => {
    let ms = Date.now();
    const c = (ctx = await setup({ now: () => new Date(ms) }));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const gone = "00000000-0000-4000-8000-000000000002";
    c.gh.state.ciBranches.set(`bossman-ci/${gone}`, ms - 8 * 3_600_000);
    c.gh.state.commitRefusal = { status: 429, message: "Too Many Requests (made-up)" };
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    // The branch was not treated as old and deleted, and no delete call was made while the wait is on.
    expect(c.gh.state.deleteAuth).toEqual([]);
    expect(c.gh.state.ciBranches.size).toBe(1);
    // Once the wait has passed and GitHub answers, the next pass clears the leftover old branch.
    ms += 61_000;
    c.gh.state.commitRefusal = null;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [`bossman-ci/${gone}`], failed: 0 });
    expect(c.gh.state.ciBranches.size).toBe(0);
  });

  it("BOS-4242: an active GitHub rate-limit wait skips the delete pass and leaves the branches for a later pass", async () => {
    let ms = Date.now();
    const c = (ctx = await setup({ now: () => new Date(ms) }));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Merged", number: 330, systemState: "done" } as never).returning();
    c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, ms - 60_000);
    await c.githubRateLimit.record({ repo: "leon/site", until: new Date(ms + 60_000), status: 429, tokenName: "GIT_CI_TOKEN", said: "Too Many Requests (made-up)" });
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    // No GitHub list or delete call was made while the wait was active.
    expect(c.gh.state.ciReadAuth).toEqual([]);
    expect(c.gh.state.deleteAuth).toEqual([]);
    expect(c.gh.state.ciBranches.size).toBe(1);
    // Once the wait has passed, the branch is deleted.
    ms += 61_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [`bossman-ci/${t!.id}`], failed: 0 });
    expect(c.gh.state.ciBranches.size).toBe(0);
  });

  it("BOS-4242: a queued delete pass held up at GitHub does not hold the minute sweep loop", async () => {
    // Fake only Date.now: the batcher's 10-minute window uses it, while PGlite and timers stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    let release: (() => void) | undefined;
    try {
      const c = (ctx = await setup());
      // Start one pass and let it finish so the 30-minute window is closed; the next ask queues a pass for the minute sweep.
      expect(await c.review.ciBranchPass()).toEqual({ deletes: 0, failed: 0 });
      expect(c.review.ciBranchPass()).toBeNull();
      vi.setSystemTime(Date.now() + CI_BRANCH_BATCH_MS);
      const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
      const [t] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Merged", number: 331, systemState: "done" } as never).returning();
      c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, Date.now() - 60_000);
      c.gh.state.ciBranchesWait = new Promise<void>((r) => (release = r));
      const result = await Promise.race([c.sweeps.run().then(() => "done"), new Promise((r) => setTimeout(() => r("held"), 5_000))]);
      expect(result).toBe("done");
      // The queued pass is still waiting on GitHub, so the branch stays until GitHub answers.
      expect(c.gh.state.ciBranches.size).toBe(1);
      release!();
      release = undefined;
      c.gh.state.ciBranchesWait = null;
      await vi.waitFor(() => expect(c.gh.state.ciBranches.size).toBe(0), { timeout: 5_000 });
    } finally {
      release?.();
      vi.useRealTimers();
    }
  });

  it("BOS-4242: a real approveAndWait merge deletes its own bossman-ci branch in the delete pass that follows, once the landing is no longer running", async () => {
    const c = (ctx = await setup({ queue: true, publishBranch: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    await vi.waitFor(() => expect(c.gh.state.ciBranches.has(`bossman-ci/${c.ticket.id}`)).toBe(false), { timeout: 5_000 });
    expect(c.gh.state.deleteAuth).toEqual(["Bearer made-up-ci-token-value"]);
  });

  it("BOS-4308: caps deletes to 5 per 30-minute pass (<=10/hour), routes through BOS-4241 write limiter, and skips active pre-review runs and <6h branches", async () => {
    // Ticking offset clock: lets BOS-4318's 4-pushes-per-window limiter (5 ms in tests) elapse on the 5th delete while still jumping 30-minute sweep windows.
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    // 12 stale (>6h) leftover branches: must clear across 3 passes (5 + 5 + 2), never >5 in one pass.
    for (let i = 0; i < 12; i++) {
      c.gh.state.ciBranches.set(`bossman-ci/stale-${String(i).padStart(2, "0")}`, clock() - 7 * 3_600_000);
    }
    // Recent (<6h) leftover branch: must be kept.
    c.gh.state.ciBranches.set("bossman-ci/recent-orphan", clock() - 2 * 3_600_000);
    // Ticket with an active pre-review GitHub CI run (ci_preflight_started with no result): must be kept even if ticket is closed.
    const [preflightTicket] = await c.db.insert(tickets).values({ companyId: co!.id, projectId: c.project.id, title: "Preflight active", number: 400, systemState: "done" } as never).returning();
    await c.db.insert(checkResults).values({ companyId: co!.id, ticketId: preflightTicket!.id, sha: "d".repeat(40), kind: PREFLIGHT_STARTED_KIND, passed: false, detail: c.worker.id, at: new Date(clock() - 60_000) });
    c.gh.state.ciBranches.set(`bossman-ci/${preflightTicket!.id}`, clock() - 12 * 3_600_000);

    // Default batcher enforces 30-minute spacing (<= 2 passes/hour * 5 = <= 10 deletes/hour).
    expect(CI_BRANCH_MAX_DELETES_PER_PASS).toBe(5);
    expect(CI_BRANCH_BATCH_MS).toBe(30 * 60_000);
    const p1 = await c.review.ciBranchIdle();
    expect(p1).toEqual({ deletes: 5, failed: 0 });
    // Still inside the 30-minute window at +25 min: no pass runs (leaves 5 min of real-clock headroom under load).
    offsetMs += 25 * 60_000;
    expect(c.review.ciBranchIdle()).toBeNull();
    // At +30 min: pass 2 deletes the next 5 (total 10 in the hour).
    offsetMs += 5 * 60_000;
    expect(await c.review.ciBranchIdle()).toEqual({ deletes: 5, failed: 0 });
    // At +60 min: pass 3 clears the final 2 stale branches, leaving recent-orphan and the active pre-review branch intact.
    offsetMs += 30 * 60_000;
    expect(await c.review.ciBranchIdle()).toEqual({ deletes: 2, failed: 0 });
    expect([...c.gh.state.ciBranches.keys()].sort()).toEqual([`bossman-ci/${preflightTicket!.id}`, "bossman-ci/recent-orphan"].sort());
    // Every delete went through BOS-4241's hourly GitHub write limiter.
    const stats = c.githubWrites.stats24h(clock());
    const ciTokenStats = stats.byToken.find((t) => t.token === "GIT_CI_TOKEN");
    expect(ciTokenStats?.counts.branch_delete).toBe(12);
  });

  it("BOS-4308: logs delete refusals rather than swallowing them, raises one CEO alert card with breakdown when >25 live branches are seen, and withdraws it once back within limits", async () => {
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const warnSpy = vi.spyOn(c.app.log, "warn");
    const openSweepCards = () =>
      c.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));
    const allSweepCards = () =>
      c.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, c.company.id), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));

    // Exactly 25 live branches (1 open-ticket kept + 24 recent orphans, all <6h): at ceiling, not over -> no alert card.
    c.gh.state.ciBranches.set(`bossman-ci/${c.ticket.id}`, clock() - 2 * 3_600_000);
    for (let i = 0; i < CI_BRANCH_CEILING - 1; i++) {
      c.gh.state.ciBranches.set(`bossman-ci/at-cap-${String(i).padStart(2, "0")}`, clock() - 2 * 3_600_000);
    }
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    expect(await openSweepCards()).toHaveLength(0);

    // 26 live branches (>25 ceiling): raises ONE CEO alert card with open-ticket vs eligible breakdown, and logs the refusal.
    c.gh.state.ciBranches.set("bossman-ci/over-cap-26", clock() - 8 * 3_600_000);
    c.gh.state.deleteRefusal = { status: 403, message: "Resource not accessible by personal access token" };
    const r = await c.review.sweepCiBranches();
    expect(r.deleted).toEqual([]);
    expect(r.failed).toBe(1);
    // Refusal was logged with branch, token, HTTP status, and GitHub's message (not swallowed).
    expect(warnSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("bossman-ci/over-cap-26") && msg.includes("GIT_CI_TOKEN") && msg.includes("HTTP 403") && msg.includes("Resource not accessible"))).toBe(true);
    const cards = await openSweepCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.question).toContain("26 live bossman-ci/* branches");
    expect(cards[0]!.question).toContain("1 kept for open tickets");
    expect(cards[0]!.question).toContain("1 eligible for deletion");
    // A second pass while still at 26 branches does NOT raise a duplicate CEO card.
    offsetMs += 30 * 60_000;
    c.gh.state.deleteRefusal = null;
    await c.review.sweepCiBranches();
    expect(await openSweepCards()).toHaveLength(1);
    // Pass 3 now sees 25 branches (<= ceiling, 0 failures, 0 stale >24h): automatically withdraws the open CEO card.
    offsetMs += 30 * 60_000;
    await c.review.sweepCiBranches();
    expect(await openSweepCards()).toHaveLength(0);
    const withdrawn = await allSweepCards();
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]!.status).toBe("withdrawn");
    expect((withdrawn[0]!.context as { withdrawn?: { by?: string } }).withdrawn?.by).toBe("system");
    warnSpy.mockRestore();
  });

  it("BOS-4308: raises one CEO alert card after >5 consecutive delete failures, resets the streak on success, and withdraws the card once recovered", async () => {
    // Ticking offset clock: lets BOS-4318's 4-pushes-per-window limiter (5 ms in tests) elapse on the 5th delete while still jumping 30-minute sweep windows.
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const openSweepCards = () =>
      c.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));

    // 10 stale branches (under the 25-branch ceiling and <24h), all failing with HTTP 500.
    for (let i = 0; i < 10; i++) {
      c.gh.state.ciBranches.set(`bossman-ci/fail-${String(i).padStart(2, "0")}`, clock() - 8 * 3_600_000);
    }
    c.gh.state.deleteRefusal = { status: 500, message: "Internal Server Error (made-up)" };
    // Pass 1: capped at 5 attempts -> 5 consecutive failures (not > 5 yet, so no alert).
    expect(CI_BRANCH_MAX_CONSECUTIVE_FAILURES).toBe(5);
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 5 });
    expect(await openSweepCards()).toHaveLength(0);

    // Pass 2: 6th consecutive failure (> 5) stops further deletes in this pass and raises ONE CEO alert card.
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    const cards = await openSweepCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tier).toBe("ceo");
    expect(cards[0]!.question).toContain("6 consecutive branch-delete failures");
    expect(cards[0]!.question).toContain("HTTP 500");

    // Pass 3 while still failing and card open: does NOT raise a second card.
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    expect(await openSweepCards()).toHaveLength(1);

    // Recovery: a successful pass resets the streak, deletes 5 branches, and withdraws the open CEO alert card.
    c.gh.state.deleteRefusal = null;
    offsetMs += 30 * 60_000;
    const recovered = await c.review.sweepCiBranches();
    expect(recovered.failed).toBe(0);
    expect(recovered.deleted).toHaveLength(5);
    expect(await openSweepCards()).toHaveLength(0);
  });

  it("BOS-4308: when the refused branches go away without a successful delete, the failure card clears on the next pass and does not come back", async () => {
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const sweepCards = () => c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));
    for (let i = 0; i < 6; i++) c.gh.state.ciBranches.set(`bossman-ci/refused-${i}`, clock() - 8 * 3_600_000);
    c.gh.state.deleteRefusal = { status: 500, message: "Internal Server Error (made-up)" };
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 5 });
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    expect((await sweepCards()).filter((d) => d.status === "open")).toHaveLength(1);
    // The branches go another way (deleted by hand, or GitHub deleted them and the answer was lost); GitHub still refuses deletes.
    c.gh.state.ciBranches.clear();
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    const cleared = await sweepCards();
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.status).toBe("withdrawn");
    expect((cleared[0]!.context as { withdrawn?: { by?: string } }).withdrawn?.by).toBe("system");
    // Three more passes: no delete attempted and no card comes back.
    for (let i = 0; i < 3; i++) {
      offsetMs += 30 * 60_000;
      expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    }
    expect(await sweepCards()).toHaveLength(1);
    expect(c.gh.state.deleteAuth).toHaveLength(6);
  });

  it("BOS-4308: a card answered while still over the limit stays quiet for 24 hours, also after a restart, then is raised once more", async () => {
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const sweepCards = () => c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));
    // 26 branches of open tickets: over the ceiling, with nothing to delete and nothing the sweep can fix.
    for (let i = 0; i < CI_BRANCH_CEILING + 1; i++) {
      const [t] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: `Open ${i}`, number: 600 + i, systemState: "ready" } as never).returning();
      c.gh.state.ciBranches.set(`bossman-ci/${t!.id}`, clock() - 8 * 3_600_000);
    }
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    const first = await sweepCards();
    expect(first).toHaveLength(1);
    // The CEO answers it; the branches are still there.
    const answer = (id: string) => c.db.update(decisions).set({ status: "answered", answeredAt: new Date(clock()) }).where(eq(decisions.id, id));
    await answer(first[0]!.id);
    offsetMs += 30 * 60_000;
    await c.review.sweepCiBranches();
    expect(await sweepCards()).toHaveLength(1);
    // After a restart (nothing in memory), still no second card.
    const restarted = await c.rebuild();
    try {
      offsetMs += 30 * 60_000;
      await restarted.review.sweepCiBranches();
      expect(await sweepCards()).toHaveLength(1);
      // 24 hours after the answer, the same reason raises one card again.
      offsetMs = 24 * 3_600_000 + 60_000;
      await restarted.review.sweepCiBranches();
      offsetMs += 30 * 60_000;
      await restarted.review.sweepCiBranches();
      const later = await sweepCards();
      expect(later).toHaveLength(2);
      expect(later.filter((d) => d.status === "open")).toHaveLength(1);
      // The quiet rule reads the answered card's reasons from its row.
      expect((first[0]!.context as { ciBranchSweep?: { reasons?: string[] } }).ciBranchSweep?.reasons).toEqual(["over_ceiling"]);
    } finally {
      await restarted.app.close();
    }
  });

  it("BOS-4308: never alerts on old open-ticket branches, alerts CEO once caught up when a merged/closed or gone ticket's branch is >24h old and undeleted (with zero extra commit reads for known tickets), and a single thrown transport error does not abort remaining deletes", async () => {
    let offsetMs = 0;
    const clock = () => Date.now() + offsetMs;
    const c = (ctx = await setup({ takes: false, now: () => new Date(clock()) }));
    const warnSpy = vi.spyOn(c.app.log, "warn");
    const openSweepCards = () =>
      c.db
        .select()
        .from(decisions)
        .where(and(eq(decisions.companyId, c.company.id), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'ci_branch_sweep'`));

    // Part A: a single thrown transport error on branch 1 logs a refusal and does NOT abort deleting branch 2 in the same pass.
    c.gh.state.ciBranches.set("bossman-ci/transport-err", clock() - 8 * 3_600_000);
    c.gh.state.ciBranches.set("bossman-ci/survives-next", clock() - 8 * 3_600_000);
    c.gh.state.deleteThrowBranches.add("bossman-ci/transport-err");
    const transportPass = await c.review.sweepCiBranches();
    expect(transportPass).toEqual({ repos: 1, deleted: ["bossman-ci/survives-next"], failed: 1 });
    expect(warnSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("bossman-ci/transport-err") && msg.includes("socket hang up"))).toBe(true);
    expect(await openSweepCards()).toHaveLength(0);
    c.gh.state.deleteThrowBranches.clear();
    expect((await c.review.sweepCiBranches()).deleted).toEqual(["bossman-ci/transport-err"]);

    // Part B: an open ticket idle >= 24h keeps its branch (with zero /git/commits/ API reads) and raises NO CEO alert card.
    await c.db.update(tickets).set({ lastActivityAt: new Date(clock() - CI_BRANCH_STALE_MS - 3_600_000) }).where(eq(tickets.id, c.ticket.id));
    c.gh.state.ciBranches.set(`bossman-ci/${c.ticket.id}`, clock() - CI_BRANCH_STALE_MS - 3_600_000);
    c.gh.calls.length = 0;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 0 });
    expect(c.gh.calls.filter((u) => /\/git\/commits\//.test(u))).toEqual([]);
    expect(await openSweepCards()).toHaveLength(0);

    // Once that ticket is closed/merged and its >24h branch still fails to delete, the sweep raises ONE CEO alert card, then withdraws it once deleted.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, c.ticket.id));
    c.gh.state.deleteRefusal = { status: 500, message: "Internal Server Error (made-up)" };
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    const closedCards = await openSweepCards();
    expect(closedCards).toHaveLength(1);
    expect(closedCards[0]!.tier).toBe("ceo");
    expect(closedCards[0]!.question).toContain("left 1 un-deleted bossman-ci/* branch older than 24 hours once caught up");
    c.gh.state.deleteRefusal = null;
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [`bossman-ci/${c.ticket.id}`], failed: 0 });
    expect(await openSweepCards()).toHaveLength(0);

    // Part C: an un-deleted orphan (gone-ticket) branch > 24h old whose delete fails raises ONE CEO alert card, then withdraws once cleared.
    c.gh.state.ciBranches.set("bossman-ci/stale-orphan", clock() - CI_BRANCH_STALE_MS - 3_600_000);
    c.gh.state.deleteRefusal = { status: 500, message: "Internal Server Error (made-up)" };
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: [], failed: 1 });
    const orphanCards = await openSweepCards();
    expect(orphanCards).toHaveLength(1);
    expect(orphanCards[0]!.question).toContain("left 1 un-deleted bossman-ci/* branch older than 24 hours once caught up");
    c.gh.state.deleteRefusal = null;
    offsetMs += 30 * 60_000;
    expect(await c.review.sweepCiBranches()).toEqual({ repos: 1, deleted: ["bossman-ci/stale-orphan"], failed: 0 });
    expect(await openSweepCards()).toHaveLength(0);
    warnSpy.mockRestore();
  });
});

/** BOS-1871: the ticket's ci_wait_* merge-line rows, oldest first. */
const ciWaitRows = async (c: Awaited<ReturnType<typeof setup>>) =>
  (await c.db.select({ detail: activity.detail, at: activity.at }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND))).orderBy(activity.at))
    .map((r) => r.detail as { event: string; outcome?: string })
    .filter((e) => e.event.startsWith("ci_wait_"));

describe("merge gate waits for GitHub CI (BOS-1070)", () => {
  it("BOS-2285: with no second account's token the gate raises one CI identity card and still merges", async () => {
    const c = (ctx = await setup({ noCiToken: true, queue: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    const open = await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"));
    expect(open).toEqual([{ dedupeKey: expect.stringContaining("owner-todo:ci-identity:") }]);
  });

  // BOS-3952: on 7 Dec GitHub's own run took 30 to 49 minutes, so the fixed 30-minute wait cancelled half of the healthy merges.
  // The wait is read from the CI workflow's recent runs on main (the live shape: main's runs 14 to 48 minutes) and said in the note.
  it("BOS-3952: the wait for GitHub follows its recent runs on main, and the push note says so", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.mainRunMinutes = [14, 30, 32, 33, 35, 37, 44, 47, 48, 33];
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    const note = (await c.events()).find((e) => /Pushed the merge commit/.test(e));
    // Slowest 5% (48) plus the 10-minute margin.
    expect(note).toContain("GitHub gets 58 minutes");
    expect(note).toContain("last 10 completed CI runs on the main branch (median 33 minutes, slowest 48 minutes)");
  });

  it("BOS-3952: with no recent runs to read the wait stays at the old 30 minutes, and the note says why", async () => {
    const c = (ctx = await setup({ queue: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    const note = (await c.events()).find((e) => /Pushed the merge commit/.test(e));
    expect(note).toContain("GitHub gets 30 minutes");
    expect(note).toContain("could not be read");
  });

  it("publishes the merge commit, merges once CI passes on it, records the pass and deletes the CI branch", async () => {
    const c = (ctx = await setup({ queue: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
    expect(c.sent.find((x) => x.type === "workspace.merge" && x.phase === "publish")).toMatchObject({ commit: MERGE });
    expect(await c.state()).toMatchObject({ systemState: "done", mergeCommit: FINAL });
    const ci = await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")));
    expect(ci).toEqual([expect.objectContaining({ sha: MERGE, passed: true })]);
    // The token was tried on main's head before anything was pushed.
    expect(c.gh.calls.findIndex((u) => u.includes(`head_sha=${MAIN}`))).toBeLessThan(c.gh.calls.findIndex((u) => u.includes(`head_sha=${MERGE}`)));
    // The owner's kind of token: nothing was asked of the Checks API, and no card.
    expect(c.gh.calls.filter((u) => /check-runs|check-suites/.test(u))).toEqual([]);
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
    // BOS-1871: the CI wait's start and end are in the merge-line records, the end saying how it ended.
    expect(await ciWaitRows(c)).toEqual([
      { event: "ci_wait_started", commit: MERGE },
      { event: "ci_wait_ended", commit: MERGE, outcome: "passed", waitedMs: expect.any(Number) },
    ]);
  });

  it("a token with Actions: Read-only and no Checks: a red CI goes back naming the failing job and step, with no card (BOS-1630)", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "success", 1), { ...job("images (arm64)", "failure", 7, "Build image"), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }]) : green());
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    expect(res.message).toMatch(/GitHub CI failed .*images \(arm64\)/);
    expect(res.message).not.toMatch(/- check\b/);
    // BOS-4242: a red CI leaves the CI branch in place (the next push moves it, the throttled sweep deletes it), so nothing
    // is unheard of: a red is a bounce, and the branch is not deleted between pushes.
    expect(c.merges()).toEqual(["prepare", "publish"]);
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("images (arm64) (https://github.com/leon/site/actions/runs/9/job/7)");
    expect(wake!.note).toContain('failed at step "Build image"');
    // The annotation read was refused (no Checks permission) and that cost nothing: no access card, no billing card.
    expect(c.gh.calls.some((u) => u.includes("/check-runs/7/annotations"))).toBe(true);
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
    expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")))).toEqual([expect.objectContaining({ passed: false, detail: "images (arm64)" })]);
    expect((await ciWaitRows(c)).map((e) => `${e.event}:${e.outcome ?? ""}`)).toEqual(["ci_wait_started:", "ci_wait_ended:failed"]);
  });

  it("a red CI goes back with the failed job's log lines, secrets redacted, and says plainly when the log can't be read (BOS-1667)", async () => {
    // Built at run time so the source holds no token-shaped string for the secrets scan to flag.
    const fakeToken = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz", "0123456789ABCD"].join("");
    const redRun = (sha: string) => (sha === MERGE ? red([{ ...job("images (amd64)", "failure", 7, "Shell tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }, { ...job("images (arm64)", "failure", 8, "Shell tests") }]) : green());
    const c = (ctx = await setup());
    c.gh.state.ci = redRun;
    c.gh.state.logs.set(7, ["2026-11-16T10:00:01Z starting", "2026-11-16T10:00:02Z FAIL host-deployer.test.sh: expected 3 got 4", `2026-11-16T10:00:03Z token ${fakeToken} used`, "2026-11-16T10:00:04Z ##[error]Process completed with exit code 1."].join("\n"));
    c.gh.state.logs.set(8, 403);
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("Log lines (secrets redacted):");
    expect(wake!.note).toContain("> FAIL host-deployer.test.sh: expected 3 got 4");
    expect(wake!.note).toContain("> … end of the log:");
    expect(wake!.note).not.toContain(fakeToken);
    expect(wake!.note).toContain("The job log couldn't be read: the git token isn't allowed to read job logs");
    // BOS-1723: the bounce stays readable on the ticket once the wake note is gone: job link and failing lines, redacted.
    await c.db.delete(wakes);
    const talk = (await conversationLines(c.db, c.ticket.id)).join("\n");
    expect(talk).toContain("GitHub CI bounced the merge of this branch");
    expect(talk).toContain("https://github.com/leon/site/actions/runs/9/job/7");
    expect(talk).toContain("FAIL host-deployer.test.sh: expected 3 got 4");
    expect(talk).not.toContain(fakeToken);
  });

  it("a workflow run that failed before any job (a broken workflow file) goes back naming the run", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? { runs: [run("completed", "startup_failure", [])] } : green());
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("- CI (https://github.com/leon/site/actions/runs/9)");
  });

  it("only the newest run of a workflow counts: an older red run replaced by a green re-run merges", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.ci = (sha) =>
      sha === MERGE ? { runs: [run("completed", "success", [job("check", "success", 1)], { id: 11, created_at: "2026-11-16T10:05:00Z" }), run("completed", "failure", [job("check", "failure", 2, "Run tests")], { id: 10 })] } : green();
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
  });

  it("doesn't merge a red CI: with Checks readable too, the ticket goes back naming the failing job and test", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.checks = true;
    c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "success", 1), { ...job("images (arm64)", "failure", 7, "Run tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }]) : green());
    c.gh.state.annotations.set(7, [
      { annotation_level: "failure", path: "apps/server/test/fence.test.ts", start_line: 42, title: "fence > blocks a write outside the clone", message: "AssertionError: expected 0 to be 1" },
      { annotation_level: "failure", path: ".github", message: "Process completed with exit code 1." },
    ]);
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    expect(res.message).toMatch(/GitHub CI failed .*images \(arm64\)/);
    expect(c.merges()).toEqual(["prepare", "publish"]);
    // BOS-1733: the gate's own check passed, so GitHub was asked once to re-run the failed jobs; still red, it goes back.
    expect(c.gh.state.failedReruns).toEqual([`${API}/actions/runs/9/rerun-failed-jobs`]);
    expect(await c.state()).toMatchObject({ systemState: "in_progress", mergeCommit: null });
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("images (arm64) (https://github.com/leon/site/actions/runs/9/job/7)");
    expect(wake!.note).toContain("apps/server/test/fence.test.ts:42: fence > blocks a write outside the clone: AssertionError: expected 0 to be 1");
    expect(wake!.note).not.toContain("Process completed with exit code");
    expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")))).toEqual([expect.objectContaining({ passed: false, detail: "images (arm64)" })]);
  });

  // BOS-3671: a red CI whose signature an agent recorded before goes back with one "Seen before" line: the cause, the fix and
  // the ticket that found it. The signature is workflow / job / step > first failing test and its message.
  it("a red CI whose failure was recorded before goes back with one Seen before line (BOS-3671)", async () => {
    const KEY = "ci:ci / images (arm64) / run tests > apps/server/test/fence.test.ts:<n>: fence > blocks a write outside the clone: assertionerror: expected <n> to be <n>";
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.checks = true;
    c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "success", 1), { ...job("images (arm64)", "failure", 7, "Run tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }]) : green());
    c.gh.state.annotations.set(7, [{ annotation_level: "failure", path: "apps/server/test/fence.test.ts", start_line: 42, title: "fence > blocks a write outside the clone", message: "AssertionError: expected 0 to be 1" }]);
    const [found] = await c.db.insert(tickets).values({ companyId: c.company.id, projectId: c.project.id, title: "Found it first", number: 77, systemState: "done" } as never).returning();
    await recordKnownFailure(c.db, { companyId: c.company.id, signature: KEY, cause: "The fence test races the clone's first write on slow machines", fix: "Wait for the clone's ready file before writing", foundTicketId: found!.id, agentId: null });
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    const [row] = await c.db.select({ signature: sql<string>`${activity.detail}->>'signature'` }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, CHECK_FAILURE_KIND)));
    // The signature the gate kept for this failure is the one the record was made under (as tickets record_failure reads it).
    expect(row!.signature).toBe(KEY);
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note!.split("Seen before:")).toHaveLength(2);
    expect(wake!.note).toMatch(/Seen before: The fence test races the clone's first write on slow machines\. Fix: Wait for the clone's ready file before writing\. Found on [A-Z]+-77\./);
  });

  // BOS-1643: main's CI broke while this merge's CI ran, and the CEO marked a fix (or linked a waits-on) meanwhile. The red
  // CI is main's, so the ticket stays approved in "Passed, held", as a failed own check does (BOS-1173), and isn't sent back.
  const markedMidCi = async (mark: (c: Awaited<ReturnType<typeof setup>>, fix: string) => Promise<unknown>) => {
    const c = (ctx = await setup());
    const fix = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Fix main's CI", state: "in_progress" })).json() as { id: string };
    let marked = false;
    c.gh.state.ci = (sha) => (sha === MERGE ? (marked ? red([job("check", "failure", 3, "Run tests")]) : running()) : green());
    const approved = approveAndWait(c.req, c.ticket.id);
    for (let i = 0; i < 300 && !(c.gh.reads.get(MERGE) ?? 0); i++) await new Promise((r) => setTimeout(r, 10));
    await mark(c, fix.id);
    marked = true;
    const res = (await approved).json();
    expect(res).toMatchObject({ outcome: "held", message: expect.stringMatching(/^This ticket's merge waits on .*"Passed, held"/) });
    expect(c.merges()).toEqual(["prepare", "publish"]);
    expect(await c.state()).toMatchObject({ systemState: "review", mergeCommit: null });
    expect(await holdView(c.db, c.ticket.id)).toMatchObject({ system: true });
    // Not sent back: no wake for the author, no loop failure, no CI failure recorded against the ticket.
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
    expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")))).toEqual([]);
  };

  it("a red CI after a merge-check fix was marked mid-CI holds the ticket instead of sending it back (BOS-1643)", async () => {
    await markedMidCi((c, fix) => c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, fix)));
  });

  it("a red CI after a waits-on link was added mid-CI holds the ticket instead of sending it back (BOS-1643)", async () => {
    await markedMidCi((c, fix) => c.db.insert(ticketDependencies).values({ blockedTicketId: c.ticket.id, blockerTicketId: fix }));
  });

  // BOS-3747 (5 Dec, BOS-3678): an urgent ticket changing the same files moved to review while this merge's CI ran, and the
  // overlap hold gave this one a "yield" waits-on link. That link only orders two merges; this branch's own tests failed, so
  // it goes back to its author with the failure instead of sitting in "Passed, held" to rejoin the line and fail again.
  // Fails on the code before: the yield link held it (outcome "held", still in review, no wake).
  it("a red CI after a same-file yield link was added mid-CI sends the ticket back; the link isn't a fix (BOS-3747)", async () => {
    const c = (ctx = await setup());
    const urgent = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Urgent work on the same file", state: "in_progress" })).json() as { id: string };
    let linked = false;
    c.gh.state.ci = (sha) => (sha === MERGE ? (linked ? red([job("check", "failure", 3, "Run tests")]) : running()) : green());
    const approved = approveAndWait(c.req, c.ticket.id);
    for (let i = 0; i < 300 && !(c.gh.reads.get(MERGE) ?? 0); i++) await new Promise((r) => setTimeout(r, 10));
    // What overlapHold writes for a yield: the link and its overlap_hold row naming the urgent ticket.
    await c.db.insert(ticketDependencies).values({ blockedTicketId: c.ticket.id, blockerTicketId: urgent.id, until: "merged" });
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: c.ticket.id, kind: OVERLAP_HOLD_KIND, summary: "Waits for urgent work to land first", detail: { blockerIds: [urgent.id], files: ["src/a.ts"], yieldTo: true } });
    linked = true;
    const res = (await approved).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    expect(res.message).toMatch(/GitHub CI failed/);
    expect(await c.state()).toMatchObject({ systemState: "in_progress", mergeCommit: null });
    expect(await holdView(c.db, c.ticket.id)).toBeNull();
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("GitHub CI failed on the merge of your branch");
  });

  it("the same yield link beside a marked merge-check fix still holds: the fix may explain the red (BOS-3747, BOS-1643)", async () => {
    await markedMidCi(async (c, fix) => {
      await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, fix));
      await c.db.insert(ticketDependencies).values({ blockedTicketId: c.ticket.id, blockerTicketId: fix, until: "merged" });
      await c.db.insert(activity).values({ companyId: c.company.id, ticketId: c.ticket.id, kind: OVERLAP_HOLD_KIND, summary: "Waits for urgent work to land first", detail: { blockerIds: [fix], files: ["src/a.ts"], yieldTo: true } });
    });
  });

  // BOS-3747: GitHub CI failed while the gate's own check still ran, and the ticket went back. Before, the job ran on to its
  // end (it is left running for a pass to reuse), holding a check slot for a ticket no longer in the line: on 5 Dec, 5 minutes.
  it("a red CI that sends the ticket back stops its merge check job at once (BOS-3747)", async () => {
    const c = (ctx = await setup({ holdVerify: true, queue: true }));
    c.gh.state.failedRerunStatus = 403;
    c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "failure", 3, "Run tests")]) : green());
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    expect((await c.state()).systemState).toBe("in_progress");
    const jobs = await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
    expect(jobs.map((j) => j.state)).toEqual(["cancelled"]);
    expect(jobs[0]!.reason).toMatch(/left the merge queue/);
  });

  // R40 (BOS-1685): once a GitHub-only red holds only what touches it, a released ticket's GitHub run still fails in
  // main's red job. That failure is main's, and the ticket merges on the gate's own check, only when every condition
  // holds: the failure matches main's open red exactly, the branch doesn't touch it, and the gate's own check passed.
  describe("a failure that is only main's known GitHub-only red (R40)", () => {
    const FENCE = { annotation_level: "failure", path: "apps/server/test/fence.test.ts", start_line: 42, title: "fence > blocks a write", message: "AssertionError: expected 0 to be 1" };
    const knownRed = async (o: Parameters<typeof setup>[0] = {}, annotations: unknown[] = [FENCE], failing = job("check", "failure", 7, "Run tests")) => {
      const c = (ctx = await setup({ changed: ["apps/web/src/page.tsx"], queue: true, ...o }));
      const fix = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Main's CI is failing: CI / check / Run tests", state: "in_progress" })).json() as { id: string };
      await c.db.insert(settings).values({ key: `main_ci:${c.project.id}`, value: { status: { state: "failing", detail: "", at: "" }, seen: {}, open: { "ci / check / run tests": { ticketId: fix.id, workflow: "CI", runs: [], job: "check", step: "Run tests", named: ["test/fence.test.ts"], scope: [".github/workflows/ci.yml", "apps/server/"] } } } });
      c.gh.state.checks = true;
      c.gh.state.annotations.set(failing.id, annotations);
      c.gh.state.ci = (sha) => (sha === MERGE ? red([failing]) : green());
      return c;
    };
    const ciRows = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")));

    it("an exact match, on a branch that doesn't touch it, merges on the gate's own check: recorded, and no CI pass row", async () => {
      const c = await knownRed();
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
      expect(await c.state()).toMatchObject({ systemState: "done", mergeCommit: FINAL });
      expect((await c.events()).some((e) => /GitHub CI failed only in check, which also fails on main/.test(e))).toBe(true);
      expect(await ciRows(c)).toEqual([]);
      expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
    });

    it("a failing test main's red doesn't name: sent back", async () => {
      const c = await knownRed({}, [FENCE, { ...FENCE, path: "apps/server/test/new.test.ts" }]);
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    });

    it("another failing job: sent back", async () => {
      const c = await knownRed({}, [FENCE], job("images (arm64)", "failure", 8, "Run tests"));
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    });

    it("a branch that touches the red's files: sent back", async () => {
      const c = await knownRed({ changed: ["apps/server/src/fence.ts"] });
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    });

    it("the gate's own check fails: not merged, and not taken as main's", async () => {
      const c = await knownRed({ verifyRed: true });
      expect((await approveAndWait(c.req, c.ticket.id)).json()).not.toMatchObject({ outcome: "merged" });
      expect((await c.state()).mergeCommit).toBeNull();
      expect((await c.events()).some((e) => /also fails on main/.test(e))).toBe(false);
    });

    it("main's red closed (its ticket done): sent back as before", async () => {
      const c = await knownRed();
      await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.title, "Main's CI is failing: CI / check / Run tests"));
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    });
  });

  it("waits while CI runs, says so on the merge queue, and runs its own check at the same time", async () => {
    const c = (ctx = await setup({ holdVerify: true, queue: true }));
    let done = false;
    c.gh.state.ci = (sha) => (sha === MERGE && !done ? running() : green());
    const approved = approveAndWait(c.req, c.ticket.id);
    // Both under way at once: the gate's own check is out with the runner and CI is being read.
    for (let i = 0; i < 200 && !(c.held.length && (c.gh.reads.get(MERGE) ?? 0) >= 2); i++) await new Promise((r) => setTimeout(r, 10));
    expect(c.held.length).toBe(1);
    expect(c.gh.reads.get(MERGE)).toBeGreaterThanOrEqual(2);
    const queue = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as { running: Array<{ ticketId: string; ci?: { minutes: number; waiting: string[] } }> };
    expect(queue.running).toEqual([expect.objectContaining({ ticketId: c.ticket.id, ci: { minutes: 0, waiting: ["CI"] } })]);
    expect(c.merges()).toEqual(["prepare", "publish"]);
    // The check passes first; still no merge until CI is green.
    c.release();
    await new Promise((r) => setTimeout(r, 60));
    expect(c.merges()).toEqual(["prepare", "publish"]);
    done = true;
    expect((await approved).json()).toMatchObject({ outcome: "merged" });
    expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
    // Waited and merged with the owner's kind of token (Checks refused): no card at any point.
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
  });

  it("a token that can't read Actions runs never merges and raises one owner card for the project, before pushing anything", async () => {
    const c = (ctx = await setup());
    c.gh.state.status = 403;
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "check_stuck" });
    expect(c.merges()).toEqual(["prepare"]);
    expect((await c.state()).systemState).toBe("review");
    const cards = await c.db.select().from(decisions).where(eq(decisions.status, "open"));
    expect(cards).toEqual([expect.objectContaining({ tier: "owner", dedupeKey: `ci-access:${c.project.id}` })]);
    // BOS-1873: only the owner can change the token, so it carries no CEO ladder.
    expect((cards[0]!.context as { ladder?: unknown }).ladder).toBeUndefined();
    expect(cards[0]!.question).toMatch(/can't read GitHub Actions runs.*Repository permissions → Actions: Read-only/);
    expect(cards[0]!.question).toContain('set "GitHub CI" to "Only before review of CI and image changes", "Before a release only" or "Off"');
    // No GitHub Checks permission named ("Settings → Server and runner → Checks" is Boss Man's own page).
    expect(cards[0]!.question).not.toMatch(/Checks:/);
    expect(cards[0]!.context).toMatchObject({ type: "check_stuck", ticketId: c.ticket.id });
    // A second ticket in the project waits on the same card instead of adding its own.
    const second = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Second", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${second.id}` }).where(eq(tickets.id, second.id));
    expect((await approveAndWait(c.req, second.id)).json()).toMatchObject({ outcome: "check_stuck" });
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toHaveLength(1);
  });

  it("outside the first company on the server, the GitHub CI card offers no run before review (BOS-4847)", async () => {
    const c = (ctx = await setup());
    await c.db.insert(companies).values({ name: "Older Co", createdAt: new Date(Date.now() - 86_400_000) });
    c.gh.state.status = 403;
    await approveAndWait(c.req, c.ticket.id);
    const [card] = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `ci-access:${c.project.id}`));
    expect(card!.question).toContain('set "GitHub CI" to "Before a release only" or "Off"');
  });

  it("an Actions API that keeps failing is retried, then never merges and raises a card, with the CEO first (BOS-1873)", async () => {
    const c = (ctx = await setup());
    c.gh.state.status = 502;
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "check_stuck" });
    // The first read and three retries, all on main's head: nothing was pushed.
    expect(c.gh.calls.filter((u) => u.includes(`/actions/runs?head_sha=${MAIN}`))).toHaveLength(4);
    expect(c.merges()).toEqual(["prepare"]);
    const open = await c.db.select({ dedupeKey: decisions.dedupeKey, tier: decisions.tier, context: decisions.context }).from(decisions).where(eq(decisions.status, "open"));
    expect(open).toEqual([expect.objectContaining({ dedupeKey: `ci-error:${c.project.id}`, tier: "ceo" })]);
    // A GitHub outage needs no token or money: the CEO retries it first, and it reaches the owner only after the handover.
    expect((open[0]!.context as { ladder?: unknown }).ladder).toMatchObject({ rung: "ceo", minutes: 60 });
  });

  // GitHub's jobs data for a job it refused to start: failed, no steps, no runner.
  const unstarted = (id: number): Job => ({ id, name: "check", status: "completed", conclusion: "failure", runner_name: null, steps: [] });

  it("a billing refusal is the owner's card, not a send-back: read from the annotation when Checks is readable", async () => {
    const c = (ctx = await setup());
    c.gh.state.checks = true;
    c.gh.state.ci = (sha) => (sha === MERGE ? red([unstarted(3)]) : green());
    c.gh.state.annotations.set(3, [{ annotation_level: "failure", path: ".github", message: "The job was not started because your account's spending limit needs to be increased." }]);
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "check_stuck" });
    expect((await c.state()).systemState).toBe("review");
    expect(await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"))).toEqual([{ dedupeKey: `ci-billing:${c.project.id}` }]);
  });

  it("a billing refusal with Actions: Read-only only: a job that never started is the owner's billing card (BOS-1630)", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? red([unstarted(3)]) : green());
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "check_stuck" });
    expect(await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"))).toEqual([{ dedupeKey: `ci-billing:${c.project.id}` }]);
  });

  it("a job cancelled before it started is a send-back, not a billing card", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? red([{ ...unstarted(3), conclusion: "cancelled" }]) : green());
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
  });

  // The cancelled-run cases: GitHub stops a run when a newer run on the same branch replaces it. Nothing was tested, so it's never a send-back.
  const cancelledRun = (): Ci => ({ runs: [run("completed", "cancelled", [{ ...job("check", "cancelled", 1), steps: [] }])] });
  const landingEnds = async (c: NonNullable<typeof ctx>) => {
    await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
    let landing: { state?: string; outcome?: string } | undefined;
    for (let i = 0; i < 600 && landing?.state !== "finished"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      landing = (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing;
    }
    return landing;
  };

  it("a run cancelled because a newer run on the CI branch replaced it is no failure: nothing goes back and no card", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? cancelledRun() : green());
    c.gh.state.branchRuns = [
      { id: 10, head_sha: "9".repeat(40), created_at: "2026-11-16T10:05:00Z", status: "in_progress", conclusion: null },
      { id: 9, head_sha: MERGE, created_at: "2026-11-16T10:00:00Z", status: "completed", conclusion: "cancelled" },
    ];
    await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
    for (let i = 0; i < 300 && !(await c.events()).some((e) => /newer run/.test(e)); i++) await new Promise((r) => setTimeout(r, 10));
    expect((await c.events()).some((e) => /replaced it\. No test failed/.test(e))).toBe(true);
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
    expect(c.gh.state.reruns).toEqual([]);
  });

  it("a run cancelled with no newer run is run once more, and merges when that passes", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.ci = (sha, nth) => (sha === MERGE ? (nth < 2 ? cancelledRun() : green()) : green());
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    expect(c.gh.state.reruns).toEqual([`${API}/actions/runs/9/rerun`]);
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
  });

  it("a run cancelled with no newer run and a refused re-run says plainly that GitHub cancelled it, with a card and no send-back", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? cancelledRun() : green());
    c.gh.state.rerunStatus = 403;
    expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "check_stuck" });
    expect(c.merges()).toEqual(["prepare", "publish"]);
    expect((await c.events()).some((e) => /GitHub cancelled the run/.test(e))).toBe(true);
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
    expect(await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"))).toEqual([{ dedupeKey: `merge-stuck:${c.ticket.id}` }]);
  });

  // BOS-4238: GitHub refused the second account's token (GIT_CI_TOKEN) as suspended, blocked or revoked. The owner's own token
  // (GIT_TOKEN) must not stand in for it. All GitHub wording below is MADE UP: no real refusal text has been recorded.
  describe("BOS-4238: the second account's token is refused as suspended", () => {
    const CI_AUTH = "Bearer made-up-ci-token-value";
    const OWNER_AUTH = "Bearer github-token-value";
    const pausedCards = (c: NonNullable<typeof ctx>) => c.db.select({ dedupeKey: decisions.dedupeKey, status: decisions.status, tier: decisions.tier, question: decisions.question }).from(decisions).where(sql`${decisions.question} like 'GitHub refused the second account''s token for Boss Man%'`);

    it("a cancelled run's re-run refused with 401: GIT_TOKEN is never used, the ticket is held (not sent back) and says GitHub CI is paused, and the owner has one card", async () => {
      const c = (ctx = await setup());
      c.gh.state.ci = (sha) => (sha === MERGE ? cancelledRun() : green());
      c.gh.state.ciWriteRefusal = { status: 401, message: "Bad credentials (made-up)" };
      expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "check_stuck" });
      // The one write went out with the second account's token and nothing with the owner's.
      expect(c.gh.state.writeAuth).toEqual([CI_AUTH]);
      expect(c.gh.state.writeAuth).not.toContain(OWNER_AUTH);
      const said = (await c.events()).find((e) => /GitHub CI is paused/.test(e));
      expect(said).toContain("Not merged: GitHub CI is paused");
      expect(said).toContain("does not use your own token instead");
      expect(said).not.toMatch(/failed|can't re-run/i);
      // No send-back, no merge-stuck card: one card, the pause's, to the owner.
      expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
      const open = await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"));
      expect(open).toHaveLength(1);
      expect(open[0]!.dedupeKey).toContain(`owner-todo:ci-token-paused:${c.company.id}:`);
      const [card] = await pausedCards(c);
      expect(card!.tier).toBe("owner");
      expect(card!.question).toContain("Bad credentials (made-up)");
      expect(card!.question).toContain("will not use your own token");
      // The ticket is "Passed, held" until the pause ends; the push never happened, so nothing was published beyond the first copy.
      const held = await holdView(c.db, c.ticket.id);
      expect(held).toMatchObject({ system: true, releaseAt: expect.any(String) });
      expect(held!.reason).toContain("GitHub CI is paused");
    });

    it("the same 403 'account suspended' on the cancel of an abandoned merge copy: nothing more is asked, and the ticket says why", async () => {
      const c = (ctx = await setup());
      c.gh.state.ciWriteRefusal = { status: 403, message: "Sorry. Your account was suspended. (made up)" };
      const approveThenLeaveRun = async () => {
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
        await vi.waitFor(() => expect(c.gh.reads.get(MERGE) ?? 0).toBeGreaterThan(0), { timeout: 5_000 });
        await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, c.ticket.id));
      };
      await approveThenLeaveRun();
      await vi.waitFor(async () => expect((await c.events()).join("\n")).toContain("GitHub CI is paused"), { timeout: 5_000 });
      expect(c.gh.state.writeAuth).toEqual([CI_AUTH]);
      expect((await c.events()).join("\n")).toContain("did not use your own token instead");
      expect(await pausedCards(c)).toHaveLength(1);
    });

    it("a plain permission refusal (403 'not accessible') still falls back to GIT_TOKEN, as BOS-2345 wrote it, with no pause and no card", async () => {
      const c = (ctx = await setup({ queue: true }));
      c.gh.state.ci = (sha, nth) => (sha === MERGE ? (nth < 2 ? cancelledRun() : green()) : green());
      c.gh.state.ciWriteRefusal = { status: 403, message: "Resource not accessible by personal access token" };
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
      expect(c.gh.state.writeAuth).toEqual([CI_AUTH, OWNER_AUTH]);
      expect(await pausedCards(c)).toEqual([]);
      expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toEqual([]);
    });

    it("while the pause is on a merge pushes nothing and asks GitHub for nothing, and a second ticket adds no second card", async () => {
      const c = (ctx = await setup());
      await pauseCiToken(c.db, c.company.id, { status: 401, said: "Bad credentials (made-up)" });
      const before = c.gh.calls.length;
      expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "check_stuck" });
      expect(c.merges()).toEqual(["prepare"]);
      // No read of the merge copy's runs, no re-run, no cancel (the one read of main's own recent runs is the wait budget, GIT_TOKEN's read).
      expect(c.gh.calls.slice(before).filter((u) => /\/actions\/runs/.test(u))).toEqual([]);
      expect(c.gh.state.writeAuth).toEqual([]);
      expect((await c.events()).join("\n")).toContain("GitHub CI is paused");
      // A second refusal inside the same pause (another ticket, the main-CI watcher) does not raise a second card.
      await pauseCiToken(c.db, c.company.id, { status: 401, said: "Bad credentials (made-up)" });
      expect(await pausedCards(c)).toHaveLength(1);
    });

    it("a new second-account token ends the pause: the row and the card go, and the hold's date comes forward so the merge starts again", async () => {
      const c = (ctx = await setup());
      c.gh.state.ci = (sha) => (sha === MERGE ? cancelledRun() : green());
      c.gh.state.ciWriteRefusal = { status: 401, message: "Bad credentials (made-up)" };
      await landingEnds(c);
      expect(await pausedCards(c)).toEqual([expect.objectContaining({ status: "open" })]);
      // The pause is six hours: the hold's date is well past a minute from now.
      const aMinuteOn = Date.now() + 60_000;
      expect(Date.parse((await holdView(c.db, c.ticket.id))!.releaseAt!)).toBeGreaterThan(aMinuteOn);
      // The owner replaces the second account's token with a new value (a rotation changes what the grant gives).
      const listed = (await c.req("GET", "/api/secrets")).json() as Array<{ id: string; name: string }>;
      const ciSecret = listed.find((s) => s.name === "GitHub CI")!;
      expect((await c.req("PUT", `/api/secrets/${ciSecret.id}/value`, { value: "made-up-new-ci-token" })).statusCode).toBe(200);
      await vi.waitFor(async () => expect((await pausedCards(c))[0]!.status).toBe("answered"), { timeout: 5_000 });
      expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toEqual([]);
      // The date is gone (BOS-4238, review round 1: cleared, not moved to now, so a hold that still waits on something shows no date).
      expect((await holdView(c.db, c.ticket.id))?.releaseAt ?? null).toBeNull();
    });
  });

  // BOS-4254: the runner's push of the merge copy is refused as the second account being suspended. The wording is the live text
  // Recorded on 11 Dec from the 15 refused pushes (our records cut it before git's status line), so no status is in it.
  describe("BOS-4254: the runner's push is refused as the second account being suspended", () => {
    const PUSH_SUSPENDED = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: Your account is suspended. Please visit https://support.github";
    const pausedCards = (c: NonNullable<typeof ctx>) => c.db.select({ dedupeKey: decisions.dedupeKey, status: decisions.status, tier: decisions.tier, question: decisions.question }).from(decisions).where(sql`${decisions.question} like 'GitHub refused the second account''s token for Boss Man%'`);
    // Only the two kinds this is about: another open card the setup may gain is not this test's business.
    const open = async (c: NonNullable<typeof ctx>) =>
      (await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"))).filter((d) => d.dedupeKey?.startsWith("merge-stuck:") || d.dedupeKey?.startsWith("owner-todo:ci-token-paused:"));

    it("starts the pause and the one owner card, holds the merge, sends nothing back, and calls GitHub with no token", async () => {
      const c = (ctx = await setup({ publishError: PUSH_SUSPENDED }));
      expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "check_stuck" });
      // Nothing reached GitHub, so there is no copy to delete: no unpublish with the refused token.
      expect(c.merges()).toEqual(["prepare", "publish"]);
      expect(c.gh.state.writeAuth).toEqual([]);
      expect(c.gh.state.cancels).toEqual([]);
      const said = (await c.events()).find((e) => /GitHub CI is paused/.test(e));
      expect(said).toContain("Not merged: GitHub CI is paused");
      expect(said).toContain("Your account is suspended");
      // One card, the pause's, to the owner: no "merge didn't finish" card for the ticket and no send-back.
      expect(await open(c)).toEqual([{ dedupeKey: expect.stringContaining(`owner-todo:ci-token-paused:${c.company.id}:`) }]);
      expect(await pausedCards(c)).toEqual([expect.objectContaining({ tier: "owner", status: "open" })]);
      expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
      expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toHaveLength(1);
      const held = await holdView(c.db, c.ticket.id);
      expect(held).toMatchObject({ system: true, releaseAt: expect.any(String) });
      expect(held!.reason).toContain("GitHub CI is paused");
    });

    it("a push refusal then a re-run refusal in the same episode is one card", async () => {
      const c = (ctx = await setup({ publishError: PUSH_SUSPENDED }));
      await landingEnds(c);
      await pauseCiToken(c.db, c.company.id, { status: 401, said: "Bad credentials (made-up)" });
      expect(await pausedCards(c)).toHaveLength(1);
    });

    it("the same text with git's own 'returned error: 403' line after it is read the same way", async () => {
      const c = (ctx = await setup({ publishError: `${PUSH_SUSPENDED}\nfatal: unable to access 'https://github.com/leon/site.git/': The requested URL returned error: 403` }));
      expect(await landingEnds(c)).toMatchObject({ outcome: "check_stuck" });
      expect(await open(c)).toEqual([{ dedupeKey: expect.stringContaining("owner-todo:ci-token-paused:") }]);
    });

    // BOS-4262: a host's refusal that is not the second account's suspension is one shared fault, not the ticket's own card.
    const sharedFault = async (c: NonNullable<typeof ctx>) => {
      expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "held" });
      expect(await pausedCards(c)).toEqual([]);
      expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toEqual([]);
      expect(await open(c)).toEqual([]);
      const faults = (await c.db.select({ context: decisions.context }).from(decisions).where(eq(decisions.status, "open"))).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault");
      expect(faults).toHaveLength(1);
      expect(await holdView(c.db, c.ticket.id)).toMatchObject({ system: true });
    };

    it("a plain 'Permission to ... denied' 403 (a missing permission, not the account): no pause, no pause card; the ticket is held under the shared-fault card", async () => {
      const error = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: Permission to leon/site.git denied to ci-user.\nfatal: unable to access 'https://github.com/leon/site.git/': The requested URL returned error: 403";
      // The gate's own check runs beside the push (queue: true), so a push that throws ends the attempt once that check has too.
      await sharedFault((ctx = await setup({ publishError: error, queue: true })));
    }, 30_000);

    it.each([
      ["a workflow-scope refusal","Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: remote: error: refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope"],
      ["Boss Man's own secrets-scan refusal that quotes the words", "Not pushed to GitHub: the secrets scan found something in the branch.\nYour account is suspended"],
    ])("%s: no pause, no pause card; the ticket gets its own merge card as before", async (_n, error) => {
      // The gate's own check runs beside the push (queue: true), so a push that throws ends the attempt once that check has too.
      const c = (ctx = await setup({ publishError: error, queue: true }));
      expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "failed" });
      expect(await pausedCards(c)).toEqual([]);
      expect(await c.db.select().from(settings).where(sql`${settings.key} like 'ci_token_pause:%'`)).toEqual([]);
      expect(await open(c)).toEqual([{ dedupeKey: `merge-stuck:${c.ticket.id}` }]);
    });

    it("with no second account's token the owner's own token pushed: the refusal is the owner's account, so no pause and the ticket is held under the shared-fault card", async () => {
      await sharedFault((ctx = await setup({ publishError: PUSH_SUSPENDED, noCiToken: true, queue: true })));
    }, 30_000);
  });

  it("BOS-3114: a job cut off at its time limit twice: a card saying it ran out of time on GitHub, naming the limit, with no 'cancelled' wording", async () => {
    const c = (ctx = await setup());
    c.gh.state.checks = true;
    // GitHub reports a job cut off at its timeout-minutes as "cancelled"; its annotation says what happened.
    c.gh.state.ci = (sha) => (sha === MERGE ? { runs: [run("completed", "cancelled", [{ ...job("check", "cancelled", 7), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }])] } : green());
    c.gh.state.annotations.set(7, [
      { annotation_level: "failure", path: ".github", message: "The job running on runner GitHub Actions 1 has exceeded the maximum execution time of 50 minutes." },
      { annotation_level: "failure", path: ".github", message: "The operation was canceled." },
    ]);
    expect(await landingEnds(c)).toMatchObject({ state: "finished", outcome: "check_stuck" });
    // One re-run of the cut-off jobs, none of the whole run, and no send-back: no test failed.
    expect(c.gh.state.failedReruns).toEqual([`${API}/actions/runs/9/rerun-failed-jobs`]);
    expect(c.gh.state.reruns).toEqual([]);
    expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
    const cards = await c.db.select({ dedupeKey: decisions.dedupeKey, question: decisions.question }).from(decisions).where(eq(decisions.status, "open"));
    expect(cards.map((d) => d.dedupeKey)).toEqual([`merge-stuck:${c.ticket.id}`]);
    expect(cards[0]!.question).toContain("ran out of time on GitHub twice: check (its 50-minute limit)");
    expect(cards[0]!.question).toContain("https://github.com/leon/site/actions/runs/9/job/7");
    expect(cards[0]!.question).not.toMatch(/cancel/i);
    const said = (await c.events()).join("\n");
    expect(said).toMatch(/ran out of time .*check \(its 50-minute limit\).*run it once more/);
    expect(said).toMatch(/Not merged: GitHub CI ran out of time \(check \(its 50-minute limit\)\)/);
    expect(said).not.toMatch(/cancel/i);
  });

  it("a failing test whose name or message mentions billing still goes back to the assignee, with no owner card", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.checks = true;
    c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "failure", 7, "Run tests")]) : green());
    c.gh.state.annotations.set(7, [
      { annotation_level: "failure", path: "apps/server/test/billing.test.ts", start_line: 5, title: "billing > spending limit card", message: "AssertionError: payment failed text not matched" },
    ]);
    const res = (await approveAndWait(c.req, c.ticket.id)).json();
    expect(res).toMatchObject({ outcome: "verify_failed" });
    expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
    const [wake] = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(wake!.note).toContain("apps/server/test/billing.test.ts:5: billing > spending limit card");
  });

  it("no CI run at all after the grace period: merges on its own check and says so", async () => {
    const c = (ctx = await setup({ queue: true }));
    c.gh.state.ci = (sha) => (sha === MERGE ? { runs: [] } : green());
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    expect((await c.events()).some((e) => /didn't start for this push.*own check only/.test(e))).toBe(true);
  });

  it("a merge with no workflows waits for nothing", async () => {
    const c = (ctx = await setup({ workflows: false, queue: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    expect(c.gh.reads.get(MERGE)).toBeUndefined();
    expect((await c.events()).some((e) => /no GitHub workflows/.test(e))).toBe(true);
  });

  it("CI still running at the ceiling: no merge, a card", async () => {
    const c = (ctx = await setup());
    c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
    // The ceiling here is 3 s; approveAndWait gives up at 2 s, so wait for the landing by hand.
    await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
    let landing: { state?: string; outcome?: string } | undefined;
    for (let i = 0; i < 600 && landing?.state !== "finished"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      landing = (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing;
    }
    expect(landing).toMatchObject({ state: "finished", outcome: "check_stuck" });
    expect(c.merges()).toEqual(["prepare", "publish"]);
    expect(await c.db.select({ dedupeKey: decisions.dedupeKey }).from(decisions).where(eq(decisions.status, "open"))).toEqual([{ dedupeKey: `merge-stuck:${c.ticket.id}` }]);
  });

  it("project not on Every merge: today's merge, nothing pushed for CI and nothing read from GitHub", async () => {
    const c = (ctx = await setup({ switchOn: false, queue: true }));
    expect((await c.db.select({ githubCi: projects.githubCi }).from(projects))).toEqual([{ githubCi: "review_only" }]);
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    // Prepared, checked as a queued job, then pushed: nothing published for CI.
    expect(c.merges()).toEqual(["prepare", "finish"]);
    expect(c.gh.calls.filter((u) => /check-|\/actions\//.test(u))).toEqual([]);
  });

  describe("with the server check queue (DR-003)", () => {
    // Main's setup now pre-seeds this row, so it is an upsert (as the later block's own helper already is).
    const serverMode = (c: Awaited<ReturnType<typeof setup>>) => c.db.insert(settings).values({ key: "check_queue_mode", value: "server" }).onConflictDoUpdate({ target: settings.key, set: { value: "server" } });
    // Plays the dispatcher: ends the next open merge job with the given state.
    const finishJob = async (c: Awaited<ReturnType<typeof setup>>, patch: Record<string, unknown>) => {
      for (let i = 0; i < 100; i++) {
        const open = (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).find((j) => j.state === "queued" || j.state === "running");
        if (open) {
          await c.db.update(checkJobs).set({ endedAt: new Date(), ...patch }).where(eq(checkJobs.id, open.id));
          return open;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("no job was queued");
    };

    it("CI failing while the queued check runs ends the attempt at once: sent back, nothing merged", async () => {
      const c = (ctx = await setup());
      await serverMode(c);
      c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "failure", 4, "Run tests")]) : green());
      // The queued job is never finished here: CI's failure alone ends the attempt.
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
      expect(c.merges()).toEqual(["prepare", "publish"]);
      expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).toHaveLength(1);
      expect((await c.state()).systemState).toBe("in_progress");
    });

    it("main moved to the same merged tree: the CI pass holds, nothing is published again", async () => {
      const c = (ctx = await setup({ finishes: [{ status: "main_moved" }] }));
      await serverMode(c);
      const res = approveAndWait(c.req, c.ticket.id);
      await finishJob(c, { state: "passed", exitCode: 0 });
      expect((await res).json()).toMatchObject({ outcome: "merged" });
      // Round two built the same tree: its queued check is the passed one again, and CI isn't asked for twice.
      expect(c.merges()).toEqual(["prepare", "publish", "finish", "prepare", "finish"]);
      expect(c.gh.reads.get(MERGE)).toBe(1);
    });

    it("an older runner (no merge-refresh): a queued check isn't moved to a new main while CI gates the merge (BOS-1344 retarget stays off)", async () => {
      const c = (ctx = await setup());
      await serverMode(c);
      let done = false;
      c.gh.state.ci = (sha) => (sha === MERGE && !done ? running() : green());
      const res = approveAndWait(c.req, c.ticket.id);
      for (let i = 0; i < 200 && !(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).length; i++) await new Promise((r) => setTimeout(r, 10));
      // Many retarget intervals pass with the job queued: no fresh prepare, since CI was published for this commit only.
      await new Promise((r) => setTimeout(r, 300));
      expect(c.merges()).toEqual(["prepare", "publish"]);
      done = true;
      await finishJob(c, { state: "passed", exitCode: 0 });
      expect((await res).json()).toMatchObject({ outcome: "merged" });
      expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
    });

    // BOS-1752: after a blue/green hand-over the old copy's merge loop kept polling the shared check job. It wrote a second
    // check_started, then a check_ended while the job ran on (the new leader's CI push superseded its run), and acted on CI.
    describe("a copy that handed over leaves the merge to the server now in charge (BOS-1752)", () => {
      const lineEvents = async (c: NonNullable<typeof ctx>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => (r.detail as { event: string }).event);
      const landing = async (c: NonNullable<typeof ctx>) => (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing as { state?: string; outcome?: string } | undefined;
      const jobs = (c: NonNullable<typeof ctx>) => c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      /** Approves, waits for the merge's check job to be queued, then hands over: this copy is no longer in charge. */
      const approveThenHandOver = async (c: NonNullable<typeof ctx>, before?: () => Promise<void>) => {
        await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
        await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(1), { timeout: 5_000 });
        await before?.();
        c.lead.on = false;
      };
      /** What a standby must never leave: line rows past the hand-over, retries, cards, send-backs or a cancelled job. */
      const leftNothing = async (c: NonNullable<typeof ctx>) => {
        await vi.waitFor(async () => expect(await landing(c)).toMatchObject({ state: "finished", outcome: "check_stuck" }), { timeout: 5_000 });
        expect((await lineEvents(c)).filter((e) => e === "check_ended" || e === "attempt_failed")).toEqual([]);
        expect((await c.db.select({ kind: activity.kind }).from(activity).where(eq(activity.ticketId, c.ticket.id))).filter((a) => a.kind === "merge_check_lock_wait")).toEqual([]);
        expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
        expect(await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id))).toEqual([]);
        expect((await c.state()).systemState).toBe("review");
        expect(c.merges()).not.toContain("finish");
        // BOS-2301: nor cancels a GitHub run: the server now in charge may be waiting on the same commit.
        expect(c.gh.state.cancels).toEqual([]);
      };

      it("the new leader's CI push supersedes this copy's run: no check_ended, no retry, and the job is left open for the leader", async () => {
        const c = (ctx = await setup());
        await serverMode(c);
        let handed = false;
        c.gh.state.ci = (sha) => (sha === MERGE ? (handed ? cancelledRun() : running()) : green());
        await approveThenHandOver(c, async () => {
          // BOS-4239: this copy's run exists only once its check started and it pushed.
          await vi.waitFor(() => expect(c.merges()).toContain("publish"), { timeout: 5_000 });
          c.gh.state.branchRuns = [
            { id: 10, head_sha: "9".repeat(40), created_at: "2026-11-16T10:05:00Z", status: "in_progress", conclusion: null },
            { id: 9, head_sha: MERGE, created_at: "2026-11-16T10:00:00Z", status: "completed", conclusion: "cancelled" },
          ];
          handed = true;
        });
        await leftNothing(c);
        // BOS-4239: the job had started (GitHub gets the copy only then); this copy leaves it running, never ends or cancels it.
        expect((await jobs(c)).map((j) => j.state)).toEqual(["running"]);
        expect(c.gh.state.reruns).toEqual([]);
      });

      it("a red CI read after the hand-over sends nothing back: the leader reads CI on its own commit", async () => {
        const c = (ctx = await setup());
        await serverMode(c);
        let handed = false;
        c.gh.state.ci = (sha) => (sha === MERGE ? (handed ? red([job("check", "failure", 4, "Run tests")]) : running()) : green());
        await approveThenHandOver(c, async () => {
          handed = true;
        });
        await leftNothing(c);
        expect(await c.db.select().from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, "ci")))).toEqual([]);
      });

      it("without CI: a job that passes after the hand-over is not landed or recorded by this copy", async () => {
        const c = (ctx = await setup({ switchOn: false }));
        await serverMode(c);
        // No dispatcher runs here: the test plays it, starting the job while this copy is in charge and passing it right
        // after the hand-over, before the copy's next poll (the race the real hand-over has).
        await approveThenHandOver(c, async () => {
          const [j] = await jobs(c);
          await c.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, j!.id));
          await vi.waitFor(async () => expect(await lineEvents(c)).toContain("check_started"), { timeout: 5_000 });
        });
        const [j] = await jobs(c);
        await c.db.update(checkJobs).set({ state: "passed", exitCode: 0, endedAt: new Date() }).where(eq(checkJobs.id, j!.id));
        await leftNothing(c);
        expect((await lineEvents(c)).filter((e) => e === "check_started")).toHaveLength(1);
      });

      it("handed over while waiting for another ticket's landing turn (BOS-1762): this copy never pushes", async () => {
        const c = (ctx = await setup({ features: ["carried-check", "ci-publish", "merge-carry"] }));
        await serverMode(c);
        const other = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Hot-file change", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
        landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000);
        expect(landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000).turn).toBe("taken");
        try {
          await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
          await finishJob(c, { state: "passed", exitCode: 0 });
          await vi.waitFor(async () => expect(await lineEvents(c)).toContain("hold_started"), { timeout: 20_000 });
          c.lead.on = false;
          await vi.waitFor(async () => expect(await landing(c)).toMatchObject({ state: "finished", outcome: "check_stuck" }), { timeout: 5_000 });
          expect(c.merges()).not.toContain("finish");
          expect((await c.state()).systemState).toBe("review");
        } finally {
          landingTurns.done(c.project.id, other.id);
        }
      });
    });

    describe("carrying a passed merge across a main move (BOS-1762)", () => {
      const CARRY = ["carried-check", "ci-publish", "merge-carry"];
      const MERGE2 = "d".repeat(40);
      const TREE2 = "9".repeat(40);
      const NEW_MAIN = "8".repeat(40);
      const finishes = (c: Awaited<ReturnType<typeof setup>>) => c.sent.filter((m): m is Extract<RunnerCommand, { type: "workspace.merge" }> => m.type === "workspace.merge" && m.phase === "finish");
      const lineEvents = async (c: Awaited<ReturnType<typeof setup>>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, "merge_line")))).map((r) => r.detail as { event: string; [k: string]: unknown });

      it("main moved without touching the ticket's files: lands at once, with no new prepare, check or GitHub run, and says so", async () => {
        const carried = { from: MAIN, to: NEW_MAIN, commits: 2, files: 3 };
        const c = (ctx = await setup({ features: CARRY, finishes: [{ status: "merged", commit: FINAL, checked: { sha: MERGE, tree: TREE, ms: 0 }, carried }] }));
        await serverMode(c);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
        expect(finishes(c)[0]).toMatchObject({ carry: true, commit: MERGE, tree: TREE });
        expect(c.gh.reads.get(MERGE)).toBe(1);
        expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).toHaveLength(1);
        expect(await c.state()).toMatchObject({ systemState: "done", mergeCommit: FINAL });
        expect((await lineEvents(c)).find((e) => e.event === "carried_across")).toMatchObject(carried);
        const note = (await c.db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, "merge_carried"))))[0]?.summary;
        expect(note).toMatch(/2 commits .* touch 3 files, none of this ticket's/);
      });

      it("main moved touching the ticket's files: built, checked and run on GitHub again, and the record says why", async () => {
        const c = (ctx = await setup({
          features: CARRY,
          prepares: [{ status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN }, { status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN }],
          finishes: [{ status: "main_moved", notCarried: { why: "main changed files this ticket changes", files: ["src/a.ts"] } }],
        }));
        await serverMode(c);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(c.merges()).toEqual(["prepare", "publish", "finish", "prepare", "publish", "finish"]);
        expect(finishes(c).map((f) => [f.commit, f.carry])).toEqual([[MERGE, true], [MERGE2, true]]);
        expect(c.gh.reads.get(MERGE2)).toBeGreaterThan(0);
        expect(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).toHaveLength(2);
        expect((await lineEvents(c)).find((e) => e.event === "rebuilt")).toMatchObject({ rebuilds: 1, why: "main changed files this ticket changes", files: ["src/a.ts"] });
      });

      it("rebuilt twice after passing: takes the landing turn for its third try, and gives it up once it lands", async () => {
        const TREE3 = "7".repeat(40);
        const MERGE3 = "6".repeat(40);
        const c = (ctx = await setup({
          features: CARRY,
          prepares: [{ status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN }, { status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN }, { status: "prepared", commit: MERGE3, tree: TREE3, targetSha: NEW_MAIN }],
          finishes: [{ status: "main_moved", notCarried: { why: "main changed files this ticket changes" } }, { status: "main_moved", notCarried: { why: "main changed files this ticket changes" } }],
        }));
        await serverMode(c);
        const res = approveAndWait(c.req, c.ticket.id);
        for (let i = 0; i < 3; i++) await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        const ev = await lineEvents(c);
        expect(ev.filter((e) => e.event === "rebuilt").map((e) => e.rebuilds)).toEqual([1, 2]);
        expect(ev.filter((e) => e.event === "landing_turn").map((e) => e.action)).toEqual(["taken", "ended"]);
        expect(landingTurns.check(c.project.id).holder).toBeNull();
      });

      it("a push race the runner calls carryEligible is finished again on the newer main without preparing", async () => {
        const c = (ctx = await setup({ features: CARRY, finishes: [{ status: "main_moved", carryEligible: true }, { status: "merged", commit: FINAL, checked: { sha: MERGE, tree: TREE, ms: 0 }, carried: { from: MAIN, to: NEW_MAIN, commits: 1, files: 1 } }] }));
        await serverMode(c);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(c.merges()).toEqual(["prepare", "publish", "finish", "finish"]);
      });

      it("switch off, or a runner without merge-carry: finish asks for no carry (today's sequence)", async () => {
        for (const o of [{ features: CARRY, off: true }, { features: ["carried-check", "ci-publish"], off: false }]) {
          const c = (ctx = await setup({ features: o.features }));
          await serverMode(c);
          if (o.off) expect((await c.req("PUT", "/api/settings/merge-carry", { on: false })).json()).toEqual({ on: false, turnMinutes: 60, refresh: true });
          const res = approveAndWait(c.req, c.ticket.id);
          await finishJob(c, { state: "passed", exitCode: 0 });
          expect((await res).json()).toMatchObject({ outcome: "merged" });
          expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
          expect(finishes(c)[0]!.carry).toBeUndefined();
          ctx.release();
          await ctx.app.close();
          await ctx.close();
          ctx = undefined;
        }
      });

      it("never skips the gate's own check: a failed merge check lands nothing and finish is never asked", async () => {
        const c = (ctx = await setup({ features: CARRY }));
        await serverMode(c);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "failed", exitCode: 1, logTail: "1 test failed" });
        expect((await res).json()).not.toMatchObject({ outcome: "merged" });
        expect(finishes(c)).toEqual([]);
        expect((await c.state()).mergeCommit).toBeNull();
      });

      it("never skips GitHub: a red CI lands nothing and finish is never asked", async () => {
        const c = (ctx = await setup({ features: CARRY }));
        await serverMode(c);
        c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "failure", 4, "Run tests")]) : green());
        expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
        expect(finishes(c)).toEqual([]);
      });

      it("never skips the owner's sign-off: a high-risk ticket without it never reaches the merge", async () => {
        const c = (ctx = await setup({ features: CARRY }));
        await serverMode(c);
        await c.db.update(tickets).set({ risk: "high" }).where(eq(tickets.id, c.ticket.id));
        // A landing started without the owner's approval (a sweep or retry): refused before anything is built or pushed.
        await expect(c.review.landOnce(c.ticket.id, "Boss Man")).rejects.toThrow(/sign-off/);
        expect(c.merges()).toEqual([]);
        expect((await c.state()).mergeCommit).toBeNull();
      });

      it.each([
        ["lands", "done"],
        ["leaves review", "left"],
      ] as const)("while another ticket has the landing turn, a passed merge waits to push until that ticket %s", async (_what, how) => {
        const c = (ctx = await setup({ features: CARRY }));
        await serverMode(c);
        const other = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Hot-file change", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
        landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000);
        expect(landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000).turn).toBe("taken");
        try {
          const res = approveAndWait(c.req, c.ticket.id);
          await finishJob(c, { state: "passed", exitCode: 0 });
          // Wait for the hold to be recorded (a deadline, not a fixed sleep): both checks passed, and the push waits.
          const deadline = Date.now() + 20_000;
          while (!(await lineEvents(c)).some((e) => e.event === "hold_started" && e.hold === "turn") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
          expect((await lineEvents(c)).find((e) => e.event === "hold_started")).toMatchObject({ hold: "turn", note: expect.stringContaining("Hot-file change") });
          expect(finishes(c)).toEqual([]);
          if (how === "done") landingTurns.done(c.project.id, other.id);
          else await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, other.id));
          expect((await res).json()).toMatchObject({ outcome: "merged" });
          expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
          expect((await lineEvents(c)).some((e) => e.event === "hold_ended" && e.hold === "turn")).toBe(true);
          expect(landingTurns.check(c.project.id).holder).toBeNull();
        } finally {
          landingTurns.done(c.project.id, other.id);
        }
      });

      it("the switch and the turn's cap are owner settings, on and 60 minutes by default", async () => {
        const c = (ctx = await setup({ features: CARRY }));
        expect((await c.req("GET", "/api/settings/merge-carry")).json()).toEqual({ on: true, turnMinutes: 60, refresh: true });
        expect((await c.req("PUT", "/api/settings/merge-carry", { turnMinutes: 0 })).json()).toEqual({ on: true, turnMinutes: 0, refresh: true });
        expect((await c.req("PUT", "/api/settings/merge-carry", { turnMinutes: 999 })).statusCode).toBe(400);
        // BOS-1900: the merge_retarget switch (rebuild a waiting merge on a moved main) has its own field, stored as before.
        expect((await c.req("PUT", "/api/settings/merge-carry", { refresh: false })).json()).toEqual({ on: true, turnMinutes: 0, refresh: false });
        expect((await c.db.select().from(settings).where(eq(settings.key, "merge_retarget")))[0]?.value).toBe(false);
        expect((await c.req("PUT", "/api/settings/merge-carry", { refresh: "no" })).statusCode).toBe(400);
        expect((await c.req("PUT", "/api/settings/merge-carry", { refresh: true })).json()).toMatchObject({ refresh: true });
      });
    });

    // BOS-1820: on 18 Nov 14 of 16 rebuilt merges had passed their check and GitHub run on a merge the carry rule already
    // refused (main changed scripts/check-test-lines.mjs while they waited hours for a slot). With CI gating, a queued merge is
    // now asked, while it waits, whether its pass could still be carried; a refusal moves the job to the new merge (same place)
    // and restarts GitHub on it, before the check starts.
    describe("refreshing a queued merge the carry would refuse (BOS-1820)", () => {
      const REFRESH = ["carried-check", "ci-publish", "merge-carry", "merge-refresh"];
      const MERGE2 = "d".repeat(40);
      const TREE2 = "9".repeat(40);
      const NEW_MAIN = "8".repeat(40);
      const mergeCmds = (c: Awaited<ReturnType<typeof setup>>) => c.sent.filter((m): m is Extract<RunnerCommand, { type: "workspace.merge" }> => m.type === "workspace.merge");
      const lineEvents = async (c: Awaited<ReturnType<typeof setup>>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => r.detail as { event: string; [k: string]: unknown });
      const jobs = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      /** The first prepare builds the old merge; every later one (the refresh polls) finds main moved to `later`. */
      const preparesThen = (later: Record<string, unknown>) => [{ status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN }, ...Array.from({ length: 200 }, () => ({ status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN, ...later }))];
      const refused = { ok: false, why: "main changed dependencies, build, CI or migration files", files: ["scripts/check-x.mjs"] };

      it("main changed an always-re-test file while the check waited: the one job takes the new merge before it starts, GitHub runs on it, and it lands with no rebuild", async () => {
        const c = (ctx = await setup({ features: REFRESH, prepares: preparesThen({ carry: refused }), finishes: [{ status: "merged", commit: FINAL, checked: { sha: MERGE2, tree: TREE2, ms: 0 } }], takes: false }));
        await serverMode(c);
        // The old merge would never pass on GitHub; the new one passes.
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await vi.waitFor(async () => expect((await lineEvents(c)).map((e) => e.event)).toContain("refreshed"), { timeout: 10_000 });
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        // One job, moved in place to the new merge.
        const js = await jobs(c);
        expect(js).toHaveLength(1);
        expect(js[0]).toMatchObject({ commit: MERGE2, tree: TREE2 });
        // The refresh asked about the old merge; GitHub got only the new commit (BOS-4239: nothing is pushed while the check
        // waits for a slot, so the old merge, refreshed before it started, cost no push and no run to cancel; before BOS-4239
        // this was "publish e", "unpublish", "publish d" and a cancelled run 9). BOS-4242: nothing deletes between pushes, so
        // the merge leaves no "unpublish" either; the branch stays for the throttled sweep.
        const cmds = mergeCmds(c);
        expect(cmds.filter((m) => m.phase === "prepare")[1]).toMatchObject({ carryFrom: { commit: MERGE, tree: TREE } });
        const steps = cmds.filter((m) => m.phase !== "prepare").map((m) => (m.phase === "publish" ? `publish ${m.commit!.slice(0, 1)}` : m.phase));
        expect(steps).toEqual(["publish d", "finish"]);
        expect(c.gh.reads.get(MERGE)).toBeUndefined();
        expect(c.gh.state.cancels).toEqual([]);
        expect(cmds.find((m) => m.phase === "finish")).toMatchObject({ commit: MERGE2, tree: TREE2, carry: true });
        expect(c.gh.reads.get(MERGE2)).toBeGreaterThan(0);
        // Recorded as a refresh, never as a rebuild, and it earned no landing turn.
        const ev = await lineEvents(c);
        expect(ev.find((e) => e.event === "refreshed")).toMatchObject({ why: refused.why, files: refused.files, refreshes: 1 });
        expect(ev.filter((e) => e.event === "rebuilt" || e.event === "landing_turn")).toEqual([]);
        expect(await c.state()).toMatchObject({ systemState: "done", mergeCommit: FINAL });
      });

      // BOS-4242: the branch is not deleted between pushes. Before, a rebuild after a red CI (or a "main moved") deleted the
      // branch and the next attempt created it again; now each publish force-moves the same bossman-ci/<ticket>.
      describe("one CI branch, pushed over, for the ticket's life (BOS-4242)", () => {
        const MERGE3 = "6".repeat(40);
        const TREE3 = "7".repeat(40);
        it("main moved twice while the check waited: the queued job takes the newest merge, so only the newest commit is pushed, with no delete", async () => {
          let prepares = 0;
          const c = (ctx = await setup({
            features: REFRESH,
            // After the newest merge is reached, later refresh polls get the same tree so a slow poll cannot move the job again.
            prepare: () => {
              prepares++;
              if (prepares === 1) return { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN };
              if (prepares === 2) return { status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN, carry: refused };
              return { status: "prepared", commit: MERGE3, tree: TREE3, targetSha: NEW_MAIN, carry: refused };
            },
            finishes: [{ status: "merged", commit: FINAL, checked: { sha: MERGE3, tree: TREE3, ms: 0 } }],
            // BOS-4239: nothing is pushed until the check starts, so the job waits while main moves; the test ends it by hand.
            takes: false,
          }));
          await serverMode(c);
          c.gh.state.ci = (sha) => (sha === MERGE3 ? green() : running());
          const res = approveAndWait(c.req, c.ticket.id);
          await vi.waitFor(async () => expect((await lineEvents(c)).filter((e) => e.event === "refreshed").length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
          await vi.waitFor(async () => expect((await jobs(c))[0]).toMatchObject({ commit: MERGE3 }), { timeout: 5_000 });
          await finishJob(c, { state: "passed", exitCode: 0 });
          expect((await res).json()).toMatchObject({ outcome: "merged" });
          // BOS-4239 + BOS-4242 together: main moved twice while the check waited, so the job took the newest merge before it
          // started and only that one was ever pushed; the one push, the merge that follows and its finish never delete the
          // branch. The branch from the two refreshes that were replaced was never created, so there is no create/delete pair.
          const phases = mergeCmds(c).map((m) => m.phase ?? "");
          expect(phases.filter((p) => p === "prepare").length).toBeGreaterThanOrEqual(3);
          expect(phases.filter((p) => p !== "prepare")).toEqual(["publish", "finish"]);
          expect(phases).not.toContain("unpublish");
        });

        it("a red CI goes back and leaves the branch in place (no delete), ready for the next push to move it", async () => {
          const c = (ctx = await setup({ queue: true }));
          c.gh.state.ci = (sha) => (sha === MERGE ? { runs: [run("completed", "startup_failure", [])] } : green());
          expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
          // BOS-4242: the branch from this attempt is not deleted; the fix's next attempt pushes over it.
          expect(c.merges()).toEqual(["prepare", "publish"]);
          expect(c.gh.calls.filter((u) => u.includes("DELETE"))).toEqual([]);
        });

        it("three consecutive pushes (two red CIs, then green) publish over the same branch with no unpublish or DELETE between", async () => {
          const c = (ctx = await setup({ queue: true }));
          let reads = 0;
          c.gh.state.ci = (sha) => {
            if (sha !== MERGE) return green();
            reads++;
            return reads < 3 ? { runs: [run("completed", "startup_failure", [])] } : green();
          };
          for (let attempt = 0; attempt < 3; attempt++) {
            const res = (await approveAndWait(c.req, c.ticket.id)).json();
            if (attempt < 2) {
              expect(res).toMatchObject({ outcome: "verify_failed" });
              await c.db.update(tickets).set({ systemState: "review" }).where(eq(tickets.id, c.ticket.id));
            } else {
              expect(res).toMatchObject({ outcome: "merged" });
            }
          }
          const phases = c.merges().filter((p) => p !== "prepare");
          // Three publishes in a row over the one branch, then the finish; nothing deletes it between pushes.
          expect(phases).toEqual(["publish", "publish", "publish", "finish"]);
          expect(phases).not.toContain("unpublish");
          expect(c.gh.calls.filter((u) => /DELETE/.test(u))).toEqual([]);
          const publishes = c.sent.filter((m): m is Extract<RunnerCommand, { type: "workspace.merge" }> => m.type === "workspace.merge" && m.phase === "publish");
          expect(publishes.map((p) => p.ticketId)).toEqual([c.ticket.id, c.ticket.id, c.ticket.id]);
        });
      });

      it("main moved but the pass could still be carried: nothing is moved or published again, and finish carries it", async () => {
        const c = (ctx = await setup({ features: REFRESH, prepares: preparesThen({ carry: { ok: true } }), takes: false }));
        await serverMode(c);
        let done = false;
        c.gh.state.ci = (sha) => (sha === MERGE && !done ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        // Several refresh polls answer "carry ok" while the job waits.
        await vi.waitFor(() => expect(mergeCmds(c).filter((m) => m.phase === "prepare").length).toBeGreaterThan(2), { timeout: 10_000 });
        done = true;
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect((await jobs(c))[0]).toMatchObject({ commit: MERGE, tree: TREE });
        expect(mergeCmds(c).filter((m) => m.phase !== "prepare").map((m) => m.phase)).toEqual(["publish", "finish"]);
        expect(mergeCmds(c).find((m) => m.phase === "finish")).toMatchObject({ commit: MERGE, carry: true });
        expect(c.gh.reads.get(MERGE2)).toBeUndefined();
        expect((await lineEvents(c)).filter((e) => e.event === "refreshed")).toEqual([]);
      });

      it("the owner's merge_retarget switch off: no refresh is asked for (today's sequence)", async () => {
        const c = (ctx = await setup({ features: REFRESH, prepares: preparesThen({ carry: refused }), takes: false }));
        await serverMode(c);
        // BOS-1900: turned off the way the owner does it, with the Settings → Checks switch's route.
        expect((await c.req("PUT", "/api/settings/merge-carry", { refresh: false })).json()).toMatchObject({ refresh: false });
        c.gh.state.ci = () => green();
        const res = approveAndWait(c.req, c.ticket.id);
        await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(1), { timeout: 5_000 });
        // Many refresh intervals (20 ms here) pass with the job queued: watch for a refresh prepare, which must never come.
        for (let i = 0; i < 25 && mergeCmds(c).length === 1; i++) await new Promise((r) => setTimeout(r, 20));
        // BOS-4239: nor is anything pushed to GitHub while the check waits for a slot.
        expect(mergeCmds(c).map((m) => m.phase)).toEqual(["prepare"]);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        // BOS-4242: the merge no longer deletes its branch; the throttled sweep does, after the ticket has merged.
        expect(mergeCmds(c).map((m) => m.phase)).toEqual(["prepare", "publish", "finish"]);
      });
    });

    // BOS-1821: on 18 Nov merges that passed while another ticket held the landing turn learned only when the turn ended
    // (up to 65 minutes later) that main had moved under them in a way the carry refuses, or that they conflicted. The merge
    // now asks the runner's carry question (BOS-1820) when its wait starts and whenever the gate pushes main.
    // GitHub CI gating is off here, so the only prepares that carry `carryFrom` are the turn-wait asks.
    describe("a merge waiting for another ticket's landing turn asks whether it can still be carried (BOS-1821)", () => {
      const REFRESH = ["carried-check", "ci-publish", "merge-carry", "merge-refresh"];
      const MERGE2 = "d".repeat(40);
      const TREE2 = "9".repeat(40);
      const NEW_MAIN = "8".repeat(40);
      const refused = { ok: false, why: "main changed dependencies, build, CI or migration files", files: ["scripts/check-x.mjs"] };
      type MergeCmd = Extract<RunnerCommand, { type: "workspace.merge" }>;
      const mergeCmds = (c: Awaited<ReturnType<typeof setup>>) => c.sent.filter((m): m is MergeCmd => m.type === "workspace.merge");
      const asks = (c: Awaited<ReturnType<typeof setup>>) => mergeCmds(c).filter((m) => m.phase === "prepare" && m.carryFrom);
      const finishes = (c: Awaited<ReturnType<typeof setup>>) => mergeCmds(c).filter((m) => m.phase === "finish");
      const lineEvents = async (c: Awaited<ReturnType<typeof setup>>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => r.detail as { event: string; [k: string]: unknown });
      const jobs = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      const landing = async (c: Awaited<ReturnType<typeof setup>>) => (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing as { state?: string; outcome?: string } | undefined;
      const finished = async (c: Awaited<ReturnType<typeof setup>>) => {
        await vi.waitFor(async () => expect((await landing(c))?.state).toBe("finished"), { timeout: 20_000 });
        return (await landing(c))!;
      };
      /**
       * The runner: a turn-wait ask (carryFrom) gets `wait`; a plain prepare builds the old merge until an ask was refused,
       * then the new one (the rebuild). The BOS-1344 queue-time refresh is a plain prepare, so it finds the same tree.
       */
      const runner = (wait: () => Record<string, unknown>) => {
        let moved = false;
        return (m: MergeCmd) => {
          if (m.carryFrom) {
            const a = wait();
            if ((a.carry as { ok?: boolean } | undefined)?.ok === false) moved = true;
            return a;
          }
          return moved ? { status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN } : { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN };
        };
      };
      /** Another ticket in review holds the project's landing turn. */
      const holdTurn = async (c: Awaited<ReturnType<typeof setup>>) => {
        const other = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Hot-file change", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
        landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000);
        expect(landingTurns.rebuilt(c.project.id, other.id, 60 * 60_000).turn).toBe("taken");
        return other;
      };
      /** Approves, passes the merge's check, and waits until the push is held behind the other ticket's turn. */
      const passAndHold = async (c: Awaited<ReturnType<typeof setup>>) => {
        await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect((await lineEvents(c)).some((e) => e.event === "hold_started" && e.hold === "turn")).toBe(true), { timeout: 20_000 });
      };
      /** The wait loop goes round `n` more times (it reads the turn on every round): a deadline poll, not a fixed sleep. */
      const rounds = async (spy: { mock: { calls: unknown[] } }, n: number) => {
        const from = spy.mock.calls.length;
        await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(from + n), { timeout: 20_000 });
      };

      it("main changed a file the carry refuses while it waited: rebuilt and queued again before the other ticket's turn ends", async () => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner(() => ({ status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN, carry: refused })) }));
        await serverMode(c);
        const other = await holdTurn(c);
        try {
          await passAndHold(c);
          // The proof: the rebuild and its new check happen while the other ticket still holds the turn.
          await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(2), { timeout: 20_000 });
          expect(landingTurns.check(c.project.id).holder?.ticketId).toBe(other.id);
          const ev = await lineEvents(c);
          expect(ev.find((e) => e.event === "rebuilt")).toMatchObject({ rebuilds: 1, why: refused.why, files: refused.files });
          expect(ev.filter((e) => e.event === "check_queued")).toHaveLength(2);
          expect(ev.some((e) => e.event === "hold_ended" && e.hold === "turn")).toBe(true);
          // The old merge was never pushed or finished; the ask named it.
          expect(finishes(c)).toEqual([]);
          expect(asks(c)[0]).toMatchObject({ carryFrom: { commit: MERGE, tree: TREE } });
          const note = (await c.db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, "merge_check_lock_wait")))).map((a) => a.summary);
          expect(note.join("\n")).toMatch(/scripts\/check-x\.mjs while this merge waited for another ticket's landing turn/);
          // The turn ends; the rebuilt merge's check passes and it lands.
          landingTurns.done(c.project.id, other.id);
          await finishJob(c, { state: "passed", exitCode: 0 });
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          expect(finishes(c).map((f) => f.commit)).toEqual([MERGE2]);
        } finally {
          landingTurns.done(c.project.id, other.id);
        }
      });

      it("a pass that can still be carried: asked once, again only when the gate pushes main, and finish carries it when the turn ends", async () => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner(() => ({ status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN, carry: { ok: true } })) }));
        await serverMode(c);
        const other = await holdTurn(c);
        const spy = vi.spyOn(landingTurns, "check");
        try {
          await passAndHold(c);
          await vi.waitFor(() => expect(asks(c)).toHaveLength(1), { timeout: 20_000 });
          await rounds(spy, 10);
          expect(asks(c)).toHaveLength(1);
          // Another ticket's merge pushed main.
          landingTurns.landed(c.project.id);
          await vi.waitFor(() => expect(asks(c)).toHaveLength(2), { timeout: 20_000 });
          await rounds(spy, 10);
          expect(asks(c)).toHaveLength(2);
          landingTurns.done(c.project.id, other.id);
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          expect(finishes(c)).toHaveLength(1);
          expect(finishes(c)[0]).toMatchObject({ commit: MERGE, tree: TREE, carry: true });
          expect(await jobs(c)).toHaveLength(1);
          expect((await lineEvents(c)).filter((e) => e.event === "rebuilt")).toEqual([]);
        } finally {
          spy.mockRestore();
          landingTurns.done(c.project.id, other.id);
        }
      });

      it("a conflict found while it waited goes back to the author at once, before the turn ends, and nothing is pushed", async () => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner(() => ({ status: "conflicts", files: ["src/a.ts"] })) }));
        await serverMode(c);
        const other = await holdTurn(c);
        try {
          await passAndHold(c);
          expect(await finished(c)).toMatchObject({ outcome: "conflicts" });
          expect(landingTurns.check(c.project.id).holder?.ticketId).toBe(other.id);
          expect(finishes(c)).toEqual([]);
          expect((await c.state()).systemState).toBe("in_progress");
        } finally {
          landingTurns.done(c.project.id, other.id);
        }
      });

      it.each([
        ["a runner without merge-refresh", ["carried-check", "ci-publish", "merge-carry"], false],
        ["the owner's merge_retarget switch off", REFRESH, true],
      ] as const)("%s: nothing is asked while it waits, and finish decides when the turn ends (today's sequence)", async (_what, features, off) => {
        const c = (ctx = await setup({ features: [...features], switchOn: false, prepare: runner(() => ({ status: "prepared", commit: MERGE2, tree: TREE2, targetSha: NEW_MAIN, carry: refused })) }));
        await serverMode(c);
        if (off) await c.db.insert(settings).values({ key: "merge_retarget", value: false });
        const other = await holdTurn(c);
        const spy = vi.spyOn(landingTurns, "check");
        try {
          await passAndHold(c);
          await rounds(spy, 10);
          expect(asks(c)).toEqual([]);
          landingTurns.done(c.project.id, other.id);
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          expect(finishes(c).map((f) => f.commit)).toEqual([MERGE]);
        } finally {
          spy.mockRestore();
          landingTurns.done(c.project.id, other.id);
        }
      });
    });

    // BOS-2119: on 19 Nov eight tickets went "landing_turn queued" behind 0e87d19a and each built and queued a new check at
    // once. 0e87d19a's own landing then moved main under them: c5008b3b and 9c9b4596 were rebuilt a third time and ran out
    // of rounds (main_moved). A merge in line for the turn now waits for it before it builds its next round.
    // GitHub CI gating is off; every turn-wait ask (carryFrom) is refused, so each wait to push ends in a rebuild.
    describe("a ticket queued for the landing turn waits to re-prepare (BOS-2119)", () => {
      const REFRESH = ["carried-check", "ci-publish", "merge-carry", "merge-refresh"];
      const HOUR = 60 * 60_000;
      const refused = { ok: false, why: "main changed files this ticket changes", files: ["src/a.ts"] };
      type MergeCmd = Extract<RunnerCommand, { type: "workspace.merge" }>;
      type C = Awaited<ReturnType<typeof setup>>;
      const mergeCmds = (c: C) => c.sent.filter((m): m is MergeCmd => m.type === "workspace.merge");
      const plainPrepares = (c: C) => mergeCmds(c).filter((m) => m.phase === "prepare" && !m.carryFrom);
      const finishes = (c: C) => mergeCmds(c).filter((m) => m.phase === "finish");
      const lineEvents = async (c: C) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => r.detail as { event: string; [k: string]: unknown });
      const jobs = (c: C) => c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      const landing = async (c: C) => (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing as { state?: string; outcome?: string } | undefined;
      const finished = async (c: C) => {
        await vi.waitFor(async () => expect((await landing(c))?.state).toBe("finished"), { timeout: 20_000 });
        return (await landing(c))!;
      };
      const tree = (k: number) => `${k}`.repeat(39) + "f";
      const commit = (k: number) => `${k}`.repeat(39) + "e";
      /**
       * The runner: main moves under the merge on every turn-wait ask (the carry is refused, with the next merge's tree); a
       * plain prepare builds the merge for the main of the latest refusal. While `fail()` says so, a plain prepare is a runner error.
       */
      const runner = (fail?: () => boolean) => {
        let refusals = 0;
        return (m: MergeCmd) => {
          if (m.carryFrom) {
            refusals++;
            return { status: "prepared", commit: commit(refusals), tree: tree(refusals), targetSha: MAIN, carry: refused };
          }
          if (fail?.()) return { runnerError: "the runner lost its workspace" };
          return { status: "prepared", commit: commit(refusals), tree: tree(refusals), targetSha: MAIN };
        };
      };
      const newTicket = async (c: C, title: string) => (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title, assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
      /** A ticket earns the turn: its second rebuild. */
      const earn = (c: C, id: string) => [landingTurns.rebuilt(c.project.id, id, HOUR), landingTurns.rebuilt(c.project.id, id, HOUR)][1]!.turn;
      /** Approves; the check passes and the push waits behind the turn twice, each wait ending in a rebuild; the second queues it. */
      const rebuildTwiceIntoLine = async (c: C) => {
        await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(2), { timeout: 20_000 });
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect((await lineEvents(c)).some((e) => e.event === "landing_turn" && e.action === "queued")).toBe(true), { timeout: 20_000 });
        expect(landingTurns.queued(c.project.id, c.ticket.id)).toBe(true);
      };
      /** The wait loop goes round `n` more times (it reads the turn on every round): a deadline poll, not a fixed sleep. */
      const rounds = async (spy: { mock: { calls: unknown[] } }, n: number) => {
        const from = spy.mock.calls.length;
        await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(from + n), { timeout: 20_000 });
      };
      /** The words the Merges tab, the ticket's merge line and server_status give the wait: they must be one. */
      const threeViews = async (c: C) => {
        const row = (await c.mergeQueue.get(c.company.id)).waiting.find((w) => w.ticketId === c.ticket.id);
        const state = await c.review.mergeState(c.ticket.id);
        const status = (await c.serverStatus.status(c.company.id)) as { landingTurns: Array<{ projectId: string; holder: { ticketId: string } | null; line: Array<{ ticketId: string; label: string | null }> }> };
        const turn = status.landingTurns.find((p) => p.projectId === c.project.id);
        return { row, state, turn, waiter: turn?.line.find((l) => l.ticketId === c.ticket.id) };
      };
      const cleanUp = (c: C, ...ids: string[]) => {
        for (const id of [...ids, c.ticket.id]) landingTurns.done(c.project.id, id);
      };

      it("in line behind another ticket: nothing is built or checked until it holds the turn, then it builds once and lands", async () => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner() }));
        await serverMode(c);
        const x = await newTicket(c, "Holder change");
        const y = await newTicket(c, "First in line");
        expect(earn(c, x.id)).toBe("taken");
        expect(earn(c, y.id)).toBe("queued");
        const spy = vi.spyOn(landingTurns, "check");
        try {
          await rebuildTwiceIntoLine(c);
          expect(landingTurns.line(c.project.id)).toEqual([y.id, c.ticket.id]);
          const built = plainPrepares(c).length;
          // The proof: while X holds the turn, no third merge is built and no third check queued (on main both happened at once).
          await rounds(spy, 10);
          expect(plainPrepares(c)).toHaveLength(built);
          expect(await jobs(c)).toHaveLength(2);
          expect((await lineEvents(c)).filter((e) => e.event === "hold_started" && e.hold === "turn").at(-1)).toMatchObject({ note: expect.stringContaining("Holder change") });
          // R43: one line, read from one marker, on all three screens; never "next in line for a check".
          // The Merges tab lists approved work only: its review round, as a reviewer would leave it.
          await c.db.insert(reviewRequests).values({ ticketId: c.ticket.id, kind: "code", round: 1, status: "approved" });
          const v = await threeViews(c);
          expect(v.row).toMatchObject({ state: "waiting_for_turn", label: expect.stringMatching(/^waiting for \S+ to land, then re-checks$/) });
          expect(v.state?.startsWith(`merge ${v.row!.label} (since `)).toBe(true);
          expect(v.turn?.holder?.ticketId).toBe(x.id);
          expect(v.waiter?.label).toBe(v.row!.label);
          // X lands: Y takes the turn, and this ticket still waits, now for Y.
          landingTurns.landed(c.project.id);
          landingTurns.done(c.project.id, x.id);
          expect(landingTurns.holds(c.project.id, y.id)).toBe(true);
          await rounds(spy, 10);
          expect(plainPrepares(c)).toHaveLength(built);
          expect(await jobs(c)).toHaveLength(2);
          const v2 = await threeViews(c);
          expect(v2.row!.label).not.toBe(v.row!.label);
          expect(v2.waiter?.label).toBe(v2.row!.label);
          // Y lands: this ticket holds the turn, builds once on that main, checks it and lands.
          landingTurns.landed(c.project.id);
          landingTurns.done(c.project.id, y.id);
          await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(3), { timeout: 20_000 });
          // (More plain prepares may follow: the queued job's BOS-1344 refresh polls find the same tree.)
          expect(plainPrepares(c).length).toBeGreaterThan(built);
          await finishJob(c, { state: "passed", exitCode: 0 });
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          expect(finishes(c).map((f) => f.commit)).toEqual([commit(2)]);
          const ev = await lineEvents(c);
          expect(ev.filter((e) => e.event === "rebuilt").map((e) => e.rebuilds)).toEqual([1, 2]);
          expect(ev.filter((e) => e.event === "landing_turn").map((e) => e.action)).toEqual(["queued", "taken", "ended"]);
          expect(landingTurns.check(c.project.id).holder).toBeNull();
        } finally {
          spy.mockRestore();
          cleanUp(c, x.id, y.id);
        }
      });

      it.each([
        ["the holder leaves review", "holder_left"],
        ["the holder's turn runs out its cap", "expired"],
      ] as const)("in line: the wait ends when %s, and it builds and lands", async (_what, how) => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner() }));
        await serverMode(c);
        const x = await newTicket(c, "Holder change");
        expect(earn(c, x.id)).toBe("taken");
        try {
          await rebuildTwiceIntoLine(c);
          expect(await jobs(c)).toHaveLength(2);
          if (how === "holder_left") await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, x.id));
          // The turn's clock is the module's own (no injection on the shared instance): move its start back past the cap.
          else (landingTurns as unknown as { turns: Map<string, { since: number }> }).turns.get(c.project.id)!.since -= 2 * HOUR;
          await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(3), { timeout: 20_000 });
          await finishJob(c, { state: "passed", exitCode: 0 });
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          const turnRows = (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, x.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => r.detail as { event: string; action?: string });
          expect(turnRows.filter((e) => e.event === "landing_turn").map((e) => e.action)).toEqual([how === "holder_left" ? "ended" : "expired"]);
        } finally {
          cleanUp(c, x.id);
        }
      });

      it.each([
        ["this ticket leaves review", "left"],
        ["this copy hands over", "handover"],
      ] as const)("in line: when %s it stops waiting, builds nothing and gives up its place", async (_what, how) => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner() }));
        await serverMode(c);
        const x = await newTicket(c, "Holder change");
        expect(earn(c, x.id)).toBe("taken");
        try {
          await rebuildTwiceIntoLine(c);
          const built = plainPrepares(c).length;
          if (how === "left") await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, c.ticket.id));
          else c.lead.on = false;
          expect(await finished(c)).toMatchObject({ outcome: "check_stuck" });
          expect(plainPrepares(c)).toHaveLength(built);
          expect(await jobs(c)).toHaveLength(2);
          expect(finishes(c)).toEqual([]);
          expect(landingTurns.holds(c.project.id, x.id)).toBe(true);
          expect(landingTurns.queued(c.project.id, c.ticket.id)).toBe(false);
          expect((await c.review.runningMerges()).find((m) => m.ticketId === c.ticket.id)).toBeUndefined();
        } finally {
          cleanUp(c, x.id);
        }
      });

      it("promoted, then main moves once more: the round cap doesn't end it, it gets the turn's round and lands", async () => {
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner(), finishes: [{ status: "main_moved", notCarried: { why: "main changed files this ticket changes" } }] }));
        await serverMode(c);
        const x = await newTicket(c, "Holder change");
        expect(earn(c, x.id)).toBe("taken");
        try {
          await rebuildTwiceIntoLine(c);
          landingTurns.done(c.project.id, x.id);
          await vi.waitFor(async () => expect(await jobs(c)).toHaveLength(3), { timeout: 20_000 });
          await finishJob(c, { state: "passed", exitCode: 0 });
          // The first finish finds main moved again (rebuild 3): a fourth round, since it holds the turn. The runner builds
          // the same tree again, so that round reuses the passed check and finishes.
          expect(await finished(c)).toMatchObject({ outcome: "merged" });
          expect((await lineEvents(c)).filter((e) => e.event === "rebuilt").map((e) => e.rebuilds)).toEqual([1, 2, 3]);
          expect(finishes(c)).toHaveLength(2);
        } finally {
          cleanUp(c, x.id);
        }
      });

      it("a holder whose attempt throws gives the turn to the next in line at once, not at the cap", async () => {
        // This ticket takes the turn (no holder), then its next build fails on the runner: the attempt throws.
        let broken = false;
        const c = (ctx = await setup({ features: REFRESH, switchOn: false, prepare: runner(() => broken) }));
        await serverMode(c);
        const y = await newTicket(c, "Next in line");
        const x = await newTicket(c, "Earlier holder");
        try {
          // The ticket has one rebuild from an earlier attempt; its push waits behind X; the ask refuses: rebuild 2 queues it.
          expect(earn(c, x.id)).toBe("taken");
          landingTurns.rebuilt(c.project.id, c.ticket.id, HOUR);
          await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
          await finishJob(c, { state: "passed", exitCode: 0 });
          await vi.waitFor(async () => expect(landingTurns.queued(c.project.id, c.ticket.id)).toBe(true), { timeout: 20_000 });
          // Y earns the turn after it: next in line behind this ticket.
          expect(earn(c, y.id)).toBe("queued");
          // X lands: this ticket holds the turn, and its build fails.
          broken = true;
          landingTurns.done(c.project.id, x.id);
          await finished(c);
          expect(landingTurns.holds(c.project.id, y.id)).toBe(true);
          expect((await lineEvents(c)).filter((e) => e.event === "landing_turn").map((e) => e.action)).toEqual(["queued", "taken", "ended"]);
        } finally {
          cleanUp(c, x.id, y.id);
        }
      });
    });

    it("with the merge train on too, the merge takes the train and still waits for CI (BOS-1366, BOS-2360)", async () => {
      const c = (ctx = await setup({ features: ["carried-check", "ci-publish", "check-jobs", "merge-base"] }));
      await serverMode(c);
      await c.db.insert(settings).values({ key: "merge_train", value: true });
      const res = approveAndWait(c.req, c.ticket.id);
      await finishJob(c, { state: "passed", exitCode: 0 });
      expect((await res).json()).toMatchObject({ outcome: "merged" });
      // Published and read like any CI-gated merge, then landed as the train's head: on exactly the base it was prepared on.
      // (Before BOS-2360 the train was skipped with CI gating on; merge-train-ci.test.ts covers a train of several.)
      expect(c.merges()).toEqual(["prepare", "publish", "finish"]);
      expect(c.gh.reads.get(MERGE)).toBeGreaterThan(0);
      const merges = c.sent.filter((m): m is Extract<RunnerCommand, { type: "workspace.merge" }> => m.type === "workspace.merge");
      expect(merges.find((m) => m.phase === "finish")?.expectBase).toBe(MAIN);
    });

    // BOS-3542: on 4 Dec a merge waited on a GitHub run that never ended and held the whole line; retry_merge said "already
    // being checked and merged" and nobody could end the attempt. Now a wait has a total cap (retries included), and the CEO
    // and the owner can stop the attempt, in the one-at-a-time path and in the merge train.
    describe("a merge that waits for GitHub CI can be stopped, and gives up at a total cap (BOS-3542)", () => {
      // An upsert: the server may seed the setting itself while the app starts, and a plain insert then loses the race.
      const serverMode = (c: Awaited<ReturnType<typeof setup>>) => c.db.insert(settings).values({ key: "check_queue_mode", value: "server" }).onConflictDoUpdate({ target: settings.key, set: { value: "server" } });
      const landing = async (c: Awaited<ReturnType<typeof setup>>) => (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing as { state?: string; outcome?: string } | undefined;
      const leftRows = async (c: Awaited<ReturnType<typeof setup>>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => r.detail as { event: string; to?: string; by?: string }).filter((d) => d.event === "left");
      /** Approves, passes the gate's own check, and waits until the merge sits on a GitHub run that never ends. */
      const waitingOnGithub = async (c: Awaited<ReturnType<typeof setup>>) => {
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect((await ciWaitRows(c)).map((r) => r.event)).toEqual(["ci_wait_started"]), { timeout: 5_000 });
        // Wrapped, so the caller gets it at once instead of when the landing ends.
        return { ended: res };
      };

      for (const train of [false, true]) {
        it(`the owner's "Stop this merge" ends a merge that waits on GitHub${train ? " in the merge train" : ""}: nothing is pushed, the seat is free, and the ticket stays approved and in review`, async () => {
          const c = (ctx = await setup({ features: ["carried-check", "ci-publish", "check-jobs", "merge-base"] }));
          await serverMode(c);
          if (train) await c.db.insert(settings).values({ key: "merge_train", value: true });
          const waiting = await waitingOnGithub(c);
          const stop = await c.req("POST", `/api/tickets/${c.ticket.id}/merge/cancel`);
          expect(stop.statusCode).toBe(200);
          expect(stop.json()).toMatchObject({ stopped: true });
          expect((await waiting.ended).json()).toMatchObject({ outcome: "check_stuck" });
          expect(c.merges()).not.toContain("finish");
          expect((await c.state()).systemState).toBe("review");
          expect(await leftRows(c)).toEqual([expect.objectContaining({ to: "cancelled", by: expect.stringContaining("the owner") })]);
          expect((await ciWaitRows(c)).map((r) => r.event)).toEqual(["ci_wait_started", "ci_wait_ended"]);
          // A fresh attempt starts at once (the marker is the finished one) and lands once GitHub is green.
          c.gh.state.ci = () => green();
          await c.db.insert(reviewRequests).values({ ticketId: c.ticket.id, kind: "code", round: 1, status: "approved" });
          await c.review.retryMerge(c.ticket.id, { byAgentId: c.worker.id, companyId: c.company.id });
          // Same tree: the gate's own check already passed, so the fresh attempt reuses it and only GitHub is waited for.
          await vi.waitFor(async () => expect(await landing(c)).toMatchObject({ state: "finished", outcome: "merged" }), { timeout: 5_000 });
        });
      }

      // BOS-4171: the sweep must not treat a deliberate stop as an interrupted merge, and retry_merge still works.
      it("BOS-4171: the sweep leaves the stopped merge alone, then retry_merge merges it normally", async () => {
        const c = (ctx = await setup({ features: ["carried-check", "ci-publish", "check-jobs", "merge-base"] }));
        await serverMode(c);
        const waiting = await waitingOnGithub(c);
        const stop = await c.req("POST", `/api/tickets/${c.ticket.id}/merge/cancel`);
        expect(stop.statusCode).toBe(200);
        expect((await waiting.ended).json()).toMatchObject({ outcome: "check_stuck" });
        // Past the 66-minute mark, where the sweep retries an interrupted merge: this one was stopped on purpose.
        await c.db.insert(reviewRequests).values({ ticketId: c.ticket.id, kind: "code", round: 1, status: "approved", decidedAt: new Date(Date.now() - 3 * 3_600_000), createdAt: new Date(Date.now() - 4 * 3_600_000) });
        const attemptRows = async () =>
          (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND))))
            .map((r) => r.detail as { event: string })
            .filter((d) => d.event === "attempt").length;
        const before = await attemptRows();
        expect(await c.sweeps.run()).toMatchObject({ unmergedApprovals: 0 });
        expect(await attemptRows()).toBe(before);
        expect(await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `merge-stuck:${c.ticket.id}`))).toEqual([]);
        // retry_merge is the deliberate new start, and it merges normally once GitHub is green.
        c.gh.state.ci = () => green();
        await c.review.retryMerge(c.ticket.id, { byAgentId: c.worker.id, companyId: c.company.id });
        await vi.waitFor(async () => expect(await landing(c)).toMatchObject({ state: "finished", outcome: "merged" }), { timeout: 5_000 });
      });

      it("a press on a ticket with no merge attempt running changes nothing", async () => {
        const c = (ctx = await setup());
        const stop = await c.req("POST", `/api/tickets/${c.ticket.id}/merge/cancel`);
        expect(stop.statusCode).toBe(409);
        expect(stop.json().message).toContain("nothing to stop");
        expect(await leftRows(c)).toEqual([]);
      });

      it("another company's ticket is refused, and the attempt keeps waiting", async () => {
        const c = (ctx = await setup());
        await serverMode(c);
        const waiting = await waitingOnGithub(c);
        await expect(c.review.cancelMerge(c.ticket.id, { by: "someone", companyId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow();
        expect(await leftRows(c)).toEqual([]);
        // End it the proper way so the test leaves nothing running.
        await c.review.cancelMerge(c.ticket.id, { by: "the CEO (Chief)", companyId: c.company.id });
        expect((await waiting.ended).json()).toMatchObject({ outcome: "check_stuck" });
      });

      // The cap counts from when the gate's own check passed. The ceiling is 3 seconds in this setup; a cap of 0.4 seconds after the
      // pass ends the wait first. A retry's pause is shortened (it is a minute in production).
      const gaveUpRows = async (c: Awaited<ReturnType<typeof setup>>) => await c.db.select({ detail: checkResults.detail }).from(checkResults).where(and(eq(checkResults.ticketId, c.ticket.id), eq(checkResults.kind, CI_GAVE_UP_KIND)));
      const openCards = async (c: Awaited<ReturnType<typeof setup>>) => await c.db.select({ id: decisions.id }).from(decisions).where(eq(decisions.status, "open"));

      it("GitHub still running past the cap after the gate's check passed: the attempt gives up, the seat frees, the approvals stay, and one retry by itself merges once GitHub answers", async () => {
        setLockRetryBase(20);
        const c = (ctx = await setup({ afterGatePassMs: 400 }));
        await serverMode(c);
        let github: "running" | "green" = "running";
        c.gh.state.ci = (sha) => (sha === MERGE && github === "running" ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect(await gaveUpRows(c)).toHaveLength(1), { timeout: 5_000 });
        github = "green";
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(await c.events()).toContainEqual(expect.stringContaining("minutes after Boss Man's own check of this merge passed"));
        expect(await c.events()).toContainEqual(expect.stringContaining("tries the merge once more by itself"));
        // A fresh push for the retry, and no card for a first ending.
        expect(c.merges().filter((m) => m === "publish")).toHaveLength(2);
        expect(await openCards(c)).toEqual([]);
        expect((await ciWaitRows(c)).map((r) => r.outcome ?? r.event)).toEqual(["ci_wait_started", "timeout", "ci_wait_started", "passed"]);
      });

      it("still running on the retry too: one card to the CEO with the reason, the ticket keeps its approvals, and no third try", async () => {
        setLockRetryBase(20);
        const c = (ctx = await setup({ afterGatePassMs: 300 }));
        await serverMode(c);
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
        expect(await gaveUpRows(c)).toHaveLength(2);
        expect(c.merges().filter((m) => m === "publish")).toHaveLength(2);
        expect(await openCards(c)).toHaveLength(1);
        expect(await c.events()).toContainEqual(expect.stringContaining("again on the retry"));
        expect((await c.state()).systemState).toBe("review");
        expect((await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, c.ticket.id))).every((r) => r.status === "approved")).toBe(true);
      });

      it("GitHub can't find the merge copy it was sent: the wait ends at once (not at the ceiling) with a plain reason, and the retry follows", async () => {
        setLockRetryBase(20);
        const c = (ctx = await setup());
        await serverMode(c);
        c.gh.state.notFound.add(MERGE);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect(await gaveUpRows(c)).toHaveLength(1), { timeout: 5_000 });
        expect((await gaveUpRows(c))[0]!.detail).toContain("could not find the merge copy Boss Man pushed for it");
        expect(await openCards(c)).toEqual([]);
        // The copy is found on the retry's fresh push: it merges.
        c.gh.state.notFound.delete(MERGE);
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(c.merges().filter((m) => m === "publish")).toHaveLength(2);
        // Ended by GitHub's answer, not by the token card or the ceiling.
        expect((await ciWaitRows(c)).map((r) => r.outcome ?? r.event)).toEqual(["ci_wait_started", "not_found", "ci_wait_started", "passed"]);
      });

      it("a copy GitHub never finds: one retry, then one card to the CEO naming the reason", async () => {
        setLockRetryBase(20);
        const c = (ctx = await setup());
        await serverMode(c);
        c.gh.state.notFound.add(MERGE);
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
        expect(await gaveUpRows(c)).toHaveLength(2);
        const cards = await c.db.select({ question: decisions.question }).from(decisions).where(eq(decisions.status, "open"));
        expect(cards).toHaveLength(1);
        expect(cards[0]!.question).toContain("could not find the merge copy");
        expect((await c.state()).systemState).toBe("review");
      });

      it("a cap that passed once doesn't spend the retry of a later, separate attempt: the window ends", async () => {
        setLockRetryBase(20);
        const c = (ctx = await setup({ afterGatePassMs: 300 }));
        await serverMode(c);
        // An old giving-up row, long before the window.
        await c.db.insert(checkResults).values({ companyId: c.company.id, ticketId: c.ticket.id, sha: "old", kind: CI_GAVE_UP_KIND, passed: true, detail: "old", at: new Date(Date.now() - CI_GAVE_UP_WINDOW_MS - 60_000) });
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
        // Old row + two new ones: the old one was outside the window, so the first new ending was a retry (a second publish),
        // and only the second one raised the card.
        expect(await gaveUpRows(c)).toHaveLength(3);
        expect(c.merges().filter((m) => m === "publish")).toHaveLength(2);
        expect(await openCards(c)).toHaveLength(1);
      });

      // Updates (BOS-3116, BOS-2479): a seat waiting on GitHub holds neither a runner swap (only a push to main counts) nor a server update.
      it("a seat that gave up on GitHub leaves no wait behind for an update to count", async () => {
        // A long pause before the retry, so the seat can be read while it is free.
        setLockRetryBase(1_500);
        const c = (ctx = await setup({ afterGatePassMs: 300 }));
        await serverMode(c);
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        const res = approveAndWait(c.req, c.ticket.id);
        await finishJob(c, { state: "passed", exitCode: 0 });
        await vi.waitFor(async () => expect(await gaveUpRows(c)).toHaveLength(1), { timeout: 5_000 });
        expect(await c.review.ciWaitCount()).toBe(0);
        expect(c.review.runningMerges().filter((m) => m.ticketId === c.ticket.id && m.ci)).toEqual([]);
        // The retry's wait ends at the cap too: the whole attempt ends, nothing is left waiting on GitHub.
        expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
        expect(await c.review.ciWaitCount()).toBe(0);
      });
    });

    // BOS-1733 (CI fix 2): GitHub fails in a named test the branch doesn't change. The gate re-runs it on the same merge
    // commit first; only a pass there buys one recorded GitHub retry of the failed jobs.
    describe("a GitHub failure in a test the branch didn't touch (BOS-1733)", () => {
      const FILE = "apps/server/test/fence.test.ts";
      const isRerun = (j: { command: string | null }) => !!j.command?.startsWith(GATE_RERUN_MARK);
      /** Plays the dispatcher for one job: waits for an open job that matches, then ends it with the given patch. */
      const finish = async (c: Awaited<ReturnType<typeof setup>>, match: (j: typeof checkJobs.$inferSelect) => boolean, patch: Record<string, unknown>) => {
        const open = await vi.waitFor(
          async () => {
            const job = (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).find((j) => (j.state === "queued" || j.state === "running") && match(j));
            if (!job) throw new Error("no matching job was queued");
            return job;
          },
          { timeout: 5_000, interval: 20 },
        );
        await c.db.update(checkJobs).set({ endedAt: new Date(), ...patch }).where(eq(checkJobs.id, open.id));
        return open;
      };
      /** CI red on the merge commit with one annotation on FILE until GitHub was asked to re-run the failed jobs; then `after`. */
      const flaky = async (opts: { after?: "green" | "red"; changed?: string[]; note?: Record<string, unknown>; train?: boolean } = {}) => {
        const c = (ctx = await setup({ ...(opts.changed ? { changed: opts.changed } : {}), ...(opts.train ? { features: ["carried-check", "ci-publish", "check-jobs", "merge-base"] } : {}) }));
        await serverMode(c);
        if (opts.train) await c.db.insert(settings).values({ key: "merge_train", value: true });
        // The owner's token has no Checks permission, but the repo is public: the annotations are read without the token.
        c.gh.state.publicRepo = true;
        c.gh.state.ci = (sha) => (sha !== MERGE ? green() : c.gh.state.failedReruns.length && opts.after !== "red" ? green() : red([job("check", "success", 1), { ...job("check (server)", "failure", 4, "Run tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/4" }]));
        c.gh.state.annotations.set(4, [
          opts.note ?? { annotation_level: "failure", path: FILE, start_line: 42, title: "fence > blocks a write", message: "AssertionError: expected 0 to be 1" },
          { annotation_level: "failure", path: ".github", message: "Process completed with exit code 1." },
        ]);
        return c;
      };
      const retryRows = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(checkResults).where(eq(checkResults.kind, FLAKE_RETRY_KIND));
      const authorWake = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id)))[0];

      it("passes at the gate, then GitHub's one retry passes: merges, records the retry and opens one CEO ticket for the flaky file", async () => {
        const c = await flaky();
        // A ticket for this file is already open from an earlier flake: it gets a note instead of a second ticket.
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
        const rerun = await finish(c, isRerun, { state: "passed", exitCode: 0, logTail: "boss-man re-run: passed" });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        // The gate's re-run ran on the exact merge commit and tree, as a merge job, and named the file safely quoted.
        expect(rerun).toMatchObject({ kind: "merge", commit: MERGE, tree: TREE, requestedBy: null });
        expect(rerun.command).toContain(`rerun '${FILE}'`);
        expect(c.gh.state.failedReruns).toEqual([`${API}/actions/runs/9/rerun-failed-jobs`]);
        expect(await retryRows(c)).toEqual([expect.objectContaining({ ticketId: c.ticket.id, sha: MERGE, passed: true, detail: FILE })]);
        const flakes = await c.db.select().from(tickets).where(eq(tickets.title, `Flaky on GitHub: ${FILE}`));
        expect(flakes).toHaveLength(1);
        expect(flakes[0]!.body).toContain("Retry 1 of 3 this week");
        expect(flakes[0]!.body).toContain("https://github.com/leon/site/actions/runs/9/job/4");
        const said = (await c.events()).join("\n");
        expect(said).toMatch(/GitHub CI failed in apps\/server\/test\/fence\.test\.ts, which this branch doesn't change/);
        expect(said).toMatch(/asked GitHub to re-run the failed jobs once \(apps\/server\/test\/fence\.test\.ts: retry 1 of 3 this week\)/);
        expect(await authorWake(c)).toBeUndefined();
      });

      it("a second flaky merge of the same file adds to the open CEO ticket instead of opening another", async () => {
        const c = await flaky();
        const open = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: `Flaky on GitHub: ${FILE}`, state: "ready" })).json() as { id: string };
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
        await finish(c, isRerun, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "merged" });
        expect(await c.db.select().from(tickets).where(eq(tickets.title, `Flaky on GitHub: ${FILE}`))).toHaveLength(1);
        const notes = await c.db.select().from(ticketMessages).where(eq(ticketMessages.ticketId, open.id));
        expect(notes.some((m) => m.author === "system" && m.text.includes("It passed when Boss Man re-ran it on the same commit"))).toBe(true);
      });

      it("fails again at the gate: sent back with the gate's output, no GitHub retry, nothing recorded", async () => {
        const c = await flaky();
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, isRerun, { state: "failed", exitCode: 1, logTail: "FAIL test/fence.test.ts > blocks a write\n Tests  1 failed" });
        const out = (await res).json();
        expect(out).toMatchObject({ outcome: "verify_failed" });
        expect(c.gh.state.failedReruns).toEqual([]);
        expect(await retryRows(c)).toEqual([]);
        const wake = await authorWake(c);
        expect(wake!.note).toContain("failed again when Boss Man re-ran it on the same merge commit, so the failure is real");
        expect(wake!.note).toContain("FAIL test/fence.test.ts > blocks a write");
      });

      it("can't re-run at the gate (exit 78): sent back as before, with why, and no GitHub retry", async () => {
        const c = await flaky();
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, isRerun, { state: "failed", exitCode: CANT_RERUN_EXIT, logTail: "boss-man re-run: no vitest for apps/server/test/fence.test.ts" });
        expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
        expect(c.gh.state.failedReruns).toEqual([]);
        expect((await authorWake(c))!.note).toContain("Boss Man couldn't re-run it at its gate (no vitest for apps/server/test/fence.test.ts)");
      });

      it("a test the branch changes: sent back at once, no gate re-run queued", async () => {
        const c = await flaky({ changed: ["src/a.ts", FILE] });
        expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
        expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun)).toEqual([]);
        expect(c.gh.state.failedReruns).toEqual([]);
        expect((await authorWake(c))!.note).toContain(`Boss Man didn't ask GitHub for a retry: the branch changes ${FILE}`);
      });

      // BOS-2758: a shell test fails on GitHub. scripts/test-shell.sh files its annotation under the test's path (file=), so the
      // failure names the test, and the gate treats it like a vitest file: re-run when the branch doesn't touch it.
      describe("a failed shell test (BOS-2758)", () => {
        const SH = "scripts/backup-thing.test.sh";
        // The annotation scripts/test-shell.sh writes on GitHub since BOS-2758 (file=…,title=…).
        const SH_NOTE = { annotation_level: "failure", path: SH, start_line: 1, title: `test-shell FAILED ${SH} (exit 1)`, message: "FAIL: second run changed the archives" };

        it("the branch doesn't touch it: re-run at the gate through the shell-test runner, then GitHub's one retry, and it merges", async () => {
          const c = await flaky({ changed: ["README.md"], note: SH_NOTE });
          const res = approveAndWait(c.req, c.ticket.id);
          await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
          const rerun = await finish(c, isRerun, { state: "passed", exitCode: 0, logTail: `boss-man re-run: ${SH}: passed (scripts/test-shell.sh)\nboss-man re-run: passed` });
          expect((await res).json()).toMatchObject({ outcome: "merged" });
          expect(rerun.command).toContain(`rerun_sh '${SH}'`);
          expect(c.gh.state.failedReruns).toEqual([`${API}/actions/runs/9/rerun-failed-jobs`]);
          expect(await retryRows(c)).toEqual([expect.objectContaining({ sha: MERGE, passed: true, detail: SH })]);
          expect(await c.db.select().from(tickets).where(eq(tickets.title, `Flaky on GitHub: ${SH}`))).toHaveLength(1);
          expect(await authorWake(c)).toBeUndefined();
        });

        it("the repo's rule says the branch touches it (exit 79): sent back, no GitHub retry, nothing recorded", async () => {
          const c = await flaky({ changed: ["scripts/backup-thing.sh"], note: SH_NOTE });
          const res = approveAndWait(c.req, c.ticket.id);
          await finish(c, isRerun, { state: "failed", exitCode: TOUCHED_EXIT, logTail: `boss-man re-run: ${SH}: the branch changes what it tests (scripts/shell-tests-for-changes.sh)` });
          expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
          expect(c.gh.state.failedReruns).toEqual([]);
          expect(await retryRows(c)).toEqual([]);
          expect((await authorWake(c))!.note).toContain(`Boss Man didn't ask GitHub for a retry: the branch changes what ${SH} tests`);
        });

        it("the branch changes the test itself: sent back at once, no gate re-run queued", async () => {
          const c = await flaky({ changed: [SH], note: SH_NOTE });
          expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
          expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun)).toEqual([]);
          expect((await authorWake(c))!.note).toContain(`Boss Man didn't ask GitHub for a retry: the branch changes ${SH}`);
        });

        it("the annotation test-shell wrote before BOS-2758 (no file=, so GitHub filed it under .github) names no test: sent back as before", async () => {
          const c = await flaky({ changed: ["README.md"], note: { annotation_level: "failure", path: ".github", title: `test-shell FAILED ${SH} (exit 1)`, message: "FAIL: second run changed the archives" } });
          expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
          expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun)).toEqual([]);
          expect((await authorWake(c))!.note).toContain("doesn't name a test file");
        });
      });

      it("a file with 3 recorded retries this week gets no more: sent back, no gate re-run", async () => {
        const c = await flaky();
        for (let i = 0; i < 3; i++) await c.db.insert(checkResults).values({ companyId: c.company.id, ticketId: c.ticket.id, sha: `${i}`.repeat(40), kind: FLAKE_RETRY_KIND, passed: true, detail: FILE });
        expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
        expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun)).toEqual([]);
        expect((await authorWake(c))!.note).toContain("has had 3 retries in 7 days; no more retries for it until it is fixed");
      });

      it("GitHub fails again after its one retry: sent back saying it failed twice", async () => {
        const c = await flaky({ after: "red" });
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, isRerun, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
        expect(c.gh.state.failedReruns).toHaveLength(1);
        expect((await authorWake(c))!.note).toContain("It failed on GitHub twice");
        // The retry was spent and stays recorded, so this commit can't get another.
        expect(await retryRows(c)).toHaveLength(1);
      });

      it("a token that can't re-run jobs: sent back as before, saying so, and the retry isn't recorded", async () => {
        const c = await flaky();
        c.gh.state.failedRerunStatus = 403;
        const res = approveAndWait(c.req, c.ticket.id);
        await finish(c, isRerun, { state: "passed", exitCode: 0 });
        expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
        expect(await retryRows(c)).toEqual([]);
        expect((await authorWake(c))!.note).toContain("Actions: Read and write");
      });

      it("the gate's own check fails during the re-run: its send-back wins and the re-run job is cancelled", async () => {
        const c = await flaky();
        const res = approveAndWait(c.req, c.ticket.id);
        // Wait until the re-run is queued, then fail the merge's own check.
        for (let i = 0; i < 200 && !(await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).some(isRerun); i++) await new Promise((r) => setTimeout(r, 10));
        await finish(c, (j) => !isRerun(j), { state: "failed", exitCode: 1, logTail: "own check failed here" });
        expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
        for (let i = 0; i < 100 && (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).find(isRerun)?.state !== "cancelled"; i++) await new Promise((r) => setTimeout(r, 10));
        expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).find(isRerun)).toMatchObject({ state: "cancelled" });
        expect(c.gh.state.failedReruns).toEqual([]);
        expect((await authorWake(c))!.note).toContain("own check failed here");
      });

      // BOS-4223: cancel_merge cancels the re-run job with the merge's own check. The re-run's waiter reads the cancelled job before
      // the 3 s stop watcher sees the stop (the watcher's reads are held here), and used to send the ticket back as a CI failure.
      describe("the merge is stopped around the gate's re-run (BOS-4223)", () => {
        const rerunJobs = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun);
        const pressStop = async (c: Awaited<ReturnType<typeof setup>>) => expect((await c.req("POST", `/api/tickets/${c.ticket.id}/merge/cancel`)).json()).toMatchObject({ stopped: true });
        /** Holds the stop watcher's next read, so the stop pressed after this is not seen by it. */
        const holdWatcher = async () => {
          lineReads.hold();
          await vi.waitFor(() => expect(lineReads.waiting).toBeGreaterThan(0), { timeout: 5_000 });
        };
        /** Lets the watcher go once the wait for GitHub has ended, and checks the attempt ended as stopped, not as a failure. */
        const endsStopped = async (c: Awaited<ReturnType<typeof setup>>, res: ReturnType<typeof approveAndWait>) => {
          await vi.waitFor(async () => expect((await ciWaitRows(c)).at(-1)).toMatchObject({ event: "ci_wait_ended", outcome: "stopped" }), { timeout: 5_000 });
          lineReads.release();
          expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
          expect((await c.state()).systemState).toBe("review");
          expect(await authorWake(c)).toBeUndefined();
          expect((await c.db.select().from(checkResults).where(eq(checkResults.ticketId, c.ticket.id))).filter((r) => r.kind === "ci" || !r.passed)).toEqual([]);
          expect(await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `merge-stuck:${c.ticket.id}`))).toEqual([]);
          expect(c.gh.state.failedReruns).toEqual([]);
          expect(c.merges()).not.toContain("finish");
        };

        for (const [train, passed] of [[false, true], [false, false], [true, true], [true, false]] as const) {
          it(`during the re-run${train ? " in the merge queue" : ""}, when the gate's own check ${passed ? "has passed" : "is still running"}: the ticket stays in review and nobody is told CI failed`, async () => {
            const c = await flaky({ train });
            const res = approveAndWait(c.req, c.ticket.id);
            if (passed) await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
            await vi.waitFor(async () => expect(await rerunJobs(c)).toHaveLength(1), { timeout: 5_000 });
            await holdWatcher();
            await pressStop(c);
            expect(await rerunJobs(c)).toEqual([expect.objectContaining({ state: "cancelled", reason: MERGE_CANCELLED_CHECK_TEXT })]);
            await endsStopped(c, res);
          });
        }

        it("before GitHub's failure is read: no re-run is queued for a merge nobody waits for", async () => {
          const c = await flaky();
          const redCi = c.gh.state.ci;
          c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
          const res = approveAndWait(c.req, c.ticket.id);
          await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
          await vi.waitFor(async () => expect((await ciWaitRows(c)).map((r) => r.event)).toEqual(["ci_wait_started"]), { timeout: 5_000 });
          await holdWatcher();
          await pressStop(c);
          c.gh.state.ci = redCi;
          await endsStopped(c, res);
          expect(await rerunJobs(c)).toEqual([]);
        });
      });

      it("handed over during the gate's re-run (BOS-1752): this copy asks GitHub for no retry, records none and leaves the re-run job alone", async () => {
        const c = await flaky();
        const res = approveAndWait(c.req, c.ticket.id);
        const rerun = await vi.waitFor(
          async () => {
            const j = (await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).find(isRerun);
            if (!j) throw new Error("no re-run queued yet");
            return j;
          },
          { timeout: 5_000, interval: 20 },
        );
        c.lead.on = false;
        expect((await res).json()).toMatchObject({ outcome: "check_stuck" });
        expect(c.gh.state.failedReruns).toEqual([]);
        expect(await retryRows(c)).toEqual([]);
        expect(await authorWake(c)).toBeUndefined();
        expect((await c.state()).systemState).toBe("review");
        // Not cancelled: the server now in charge reuses it for the same commit and tree. (The fake dispatcher may have
        // started it meanwhile, BOS-4239; either way it is still open.)
        expect(["queued", "running"]).toContain((await c.db.select().from(checkJobs).where(eq(checkJobs.id, rerun.id)))[0]!.state);
      });

      // BOS-2082: BOS-2066's docs-only merge (run 44731483832): the web-browser step took 698 s against 209 to 343 s that
      // day, and 4 browser files timed out. More than 3 files, so BOS-1733's table bounced it.
      describe("a slow GitHub machine (BOS-2082)", () => {
        const STEP = "Web tests in a real browser";
        const timed = (seconds: number) => ({ started_at: "2026-11-20T11:00:00Z", completed_at: new Date(Date.parse("2026-11-20T11:00:00Z") + seconds * 1000).toISOString() });
        const webJob = (id: number, conclusion: string, seconds: number): Job => ({
          id,
          name: "web-browser",
          status: "completed",
          conclusion,
          runner_name: "GitHub Actions 2",
          html_url: `https://github.com/leon/site/actions/runs/9/job/${id}`,
          steps: [
            { number: 1, name: "Set up job", status: "completed", conclusion: "success" },
            { number: 2, name: STEP, status: "completed", conclusion, ...timed(seconds) },
          ],
        });
        const FILES = ["apps/web/test/board-wheel.test.ts", "apps/web/test/decisions-closed-fold.test.ts", "apps/web/test/readonly-text-contrast.test.ts", "apps/web/test/wrap-up-layout.test.ts"];
        const slow = async (seconds: number, opts: { after?: "green" | "red" } = {}) => {
          const c = (ctx = await setup({ changed: ["docs/02-install.md"] }));
          await serverMode(c);
          c.gh.state.publicRepo = true;
          c.gh.state.greenRuns = [211, 343, 209, 260, 298, 275, 240, 330].map((s, i) => ({ id: 200 + i, jobs: [webJob(300 + i, "success", s)] }));
          c.gh.state.ci = (sha) => (sha !== MERGE ? green() : c.gh.state.failedReruns.length && opts.after !== "red" ? green() : red([job("check", "success", 1), webJob(5, "failure", seconds)]));
          // The real shape (ci.yml's web-browser step, BOS-1590): one summary annotation on ".github", no file, entries
          // joined by " | ", so the job names no test file and BOS-1733's table bounced it as unnamed (Morph, on BOS-2081).
          const summary = FILES.map((f, i) => `${f.split("/").pop()}: renders the page: Error: Test timed out in ${15_000 * 2 ** (i % 3)}ms.`).join(" | ");
          c.gh.state.annotations.set(5, [
            { annotation_level: "failure", path: ".github", title: "web tests failed", message: summary },
            { annotation_level: "failure", path: ".github", message: "Process completed with exit code 1." },
          ]);
          return c;
        };

        it("698 s against a usual 268 s, all timeouts in 4 files (one summary annotation naming no file): one GitHub retry on a fresh machine, no gate re-run, recorded, merged", async () => {
          const c = await slow(698);
          const res = approveAndWait(c.req, c.ticket.id);
          await finish(c, (j) => !isRerun(j), { state: "passed", exitCode: 0 });
          expect((await res).json()).toMatchObject({ outcome: "merged" });
          expect((await c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id))).filter(isRerun)).toEqual([]);
          expect(c.gh.state.failedReruns).toEqual([`${API}/actions/runs/9/rerun-failed-jobs`]);
          expect(await retryRows(c)).toEqual([expect.objectContaining({ sha: MERGE, detail: "slow machine: web-browser" })]);
          const said = (await c.events()).join("\n");
          expect(said).toContain(`web-browser's "${STEP}" step took 698 s against a usual 268 s (median of 8 green runs)`);
          expect(said).toContain("asked GitHub to re-run the failed jobs once on a fresh machine (web-browser: slow-machine retry 1 of 5 this week)");
          expect(said).toContain("the timeouts came from a slow GitHub machine, not this branch");
          // A slow machine is not a flaky test: no "Flaky on GitHub" ticket for the CEO.
          expect((await c.db.select().from(tickets)).filter((t) => t.title.startsWith("Flaky on GitHub"))).toEqual([]);
          expect(await authorWake(c)).toBeUndefined();
        });

        it("the retry fails too: sent back saying it failed twice, the retry stays recorded", async () => {
          const c = await slow(698, { after: "red" });
          expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
          expect(c.gh.state.failedReruns).toHaveLength(1);
          expect((await authorWake(c))!.note).toContain("It failed on GitHub twice");
          expect(await retryRows(c)).toHaveLength(1);
        });

        it("a usual time (300 s) with the same 4 timeouts: sent back as before, no retry asked", async () => {
          const c = await slow(300);
          expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
          expect(c.gh.state.failedReruns).toEqual([]);
          expect(await retryRows(c)).toEqual([]);
          expect((await authorWake(c))!.note).toContain("Boss Man didn't ask GitHub for a retry: the failure in web-browser doesn't name a test file");
        });
      });
    });

    // BOS-2301 (BOS-2283 P4): the gate and its GitHub runs stay in step. On 21 Nov main moved twice while GitHub's failure on
    // BOS-2196's merge copy waited for the gate's re-run of the failed test; each refresh stopped the re-run, swallowed the
    // failure and pushed a fresh copy with the same fault (three red runs, three emails). On 22 Nov the gate stopped waiting
    // for BOS-2285's run 3 s after pushing it (the ticket wasn't in review), and the run went on for 17 minutes and went red.
    describe("the gate and its GitHub runs stay in step (BOS-2301)", () => {
      const REFRESH = ["carried-check", "ci-publish", "merge-carry", "merge-refresh"];
      const MERGE2 = "d".repeat(40);
      const TREE2 = "9".repeat(40);
      const FILE = "apps/server/test/fence.test.ts";
      const isRerun = (j: { command: string | null }) => !!j.command?.startsWith(GATE_RERUN_MARK);
      const jobs = (c: Awaited<ReturnType<typeof setup>>) => c.db.select().from(checkJobs).where(eq(checkJobs.ticketId, c.ticket.id));
      const lineEvents = async (c: Awaited<ReturnType<typeof setup>>) =>
        (await c.db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, c.ticket.id), eq(activity.kind, MERGE_LINE_KIND)))).map((r) => (r.detail as { event: string }).event);
      const landing = async (c: Awaited<ReturnType<typeof setup>>) => (await c.req("GET", `/api/tickets/${c.ticket.id}/landing`)).json().landing as { state?: string; outcome?: string; text?: string } | undefined;

      it("main moves while GitHub's failure waits for the gate's re-run: no fresh copy is pushed, and the real failure goes back once", async () => {
        // Until `moved`, every refresh prepare finds the same merge; after it, main changed files the carry refuses.
        const s = { moved: false, refreshAsks: 0 };
        const c = (ctx = await setup({
          features: REFRESH,
          prepare: (cmd) => {
            if (!cmd.carryFrom) return { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN };
            if (!s.moved) return { status: "prepared", commit: MERGE, tree: TREE, targetSha: MAIN, carry: { ok: true } };
            s.refreshAsks++;
            return { status: "prepared", commit: MERGE2, tree: TREE2, targetSha: "8".repeat(40), carry: { ok: false, why: "main changed dependencies, build, CI or migration files", files: ["apps/server/src/app.ts"] } };
          },
        }));
        await serverMode(c);
        c.gh.state.publicRepo = true;
        c.gh.state.ci = (sha) => (sha === MERGE ? red([job("check", "success", 1), { ...job("check (server)", "failure", 4, "Run tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/4" }]) : green());
        c.gh.state.annotations.set(4, [{ annotation_level: "failure", path: FILE, start_line: 42, title: "fence > blocks a write", message: "AssertionError: expected 0 to be 1" }]);
        const res = approveAndWait(c.req, c.ticket.id);
        // GitHub's failure was seen and the gate queued its re-run of the named test, which waits for a slot.
        const rerun = await vi.waitFor(
          async () => {
            const j = (await jobs(c)).find(isRerun);
            if (!j) throw new Error("no re-run queued yet");
            return j;
          },
          { timeout: 5_000, interval: 20 },
        );
        s.moved = true;
        // A check that nothing happens: 300 ms is 15 refresh intervals here (BOSSMAN_MERGE_RETARGET_MS = 20); before BOS-2301
        // the refresh came within the first two (10 asks in this window), stopped the re-run and published MERGE2.
        // test-lines-ok: a negative check over many refresh intervals, not a wait for the other side to be ready
        await new Promise((r) => setTimeout(r, 300));
        expect(s.refreshAsks).toBe(0);
        expect(c.merges().filter((p) => p === "publish")).toHaveLength(1);
        // The re-run fails: the failure is real, and this copy sends the ticket back.
        await c.db.update(checkJobs).set({ state: "failed", exitCode: 1, endedAt: new Date(), logTail: "FAIL test/fence.test.ts > blocks a write" }).where(eq(checkJobs.id, rerun.id));
        expect((await res).json()).toMatchObject({ outcome: "verify_failed" });
        expect(c.merges().filter((p) => p === "publish")).toHaveLength(1);
        expect(await lineEvents(c)).not.toContain("refreshed");
        expect(c.gh.reads.get(MERGE2)).toBeUndefined();
        expect((await c.state()).systemState).toBe("in_progress");
      });

      /** Approves, waits until the merge copy is pushed and its GitHub run read, then moves the ticket out of review. */
      const approveThenLeave = async (c: Awaited<ReturnType<typeof setup>>) => {
        await serverMode(c);
        c.gh.state.ci = (sha) => (sha === MERGE ? running() : green());
        await c.req("POST", `/api/tickets/${c.ticket.id}/review`, { verdict: "approved" });
        await vi.waitFor(() => expect(c.gh.reads.get(MERGE) ?? 0).toBeGreaterThan(0), { timeout: 5_000 });
        await c.db.update(tickets).set({ systemState: "in_progress" }).where(eq(tickets.id, c.ticket.id));
        return vi.waitFor(
          async () => {
            const l = await landing(c);
            if (l?.state !== "finished") throw new Error("landing still running");
            return l;
          },
          { timeout: 5_000, interval: 20 },
        );
      };

      it("the gate stops waiting (the ticket left review): it cancels the run still going on the copy and says so", async () => {
        const c = (ctx = await setup());
        const l = await approveThenLeave(c);
        await vi.waitFor(() => expect(c.gh.state.cancels).toEqual([`${API}/actions/runs/9/cancel`]), { timeout: 5_000 });
        await vi.waitFor(async () => expect((await c.events()).join("\n")).toContain(`Stopped waiting for GitHub CI on ${MERGE.slice(0, 12)} (the ticket left review) and cancelled its GitHub run, so no result comes for a merge copy Boss Man dropped. Nothing to do.`), { timeout: 5_000 });
        // The ticket says what happened: no merge card was raised, so it doesn't claim one is open.
        expect(l).toMatchObject({ outcome: "check_stuck" });
        expect(l.text).toContain("left review");
        expect(l.text).not.toContain("merge card");
        expect(await c.db.select().from(decisions).where(eq(decisions.status, "open"))).toEqual([]);
      });

      it("a token that can't cancel runs: says on the ticket the run is still going, that its result doesn't count, and why", async () => {
        const c = (ctx = await setup());
        c.gh.state.cancelStatus = 403;
        await approveThenLeave(c);
        const sha = MERGE.slice(0, 12);
        await vi.waitFor(async () => expect((await c.events()).join("\n")).toContain(`Stopped waiting for GitHub CI on ${sha} (the ticket left review). Its GitHub run is still going and no longer counts: ignore a GitHub email about ${sha}. Couldn't cancel: the git token can't cancel GitHub runs (it needs Actions: Read and write)`), { timeout: 5_000 });
        expect((await c.events()).join("\n")).not.toContain("cancelled its GitHub run");
      });
    });
  });

  describe("a ticket holding the merge line sent back by GitHub CI raises a fault for the CEO (R32, BOS-1669; BOS-3247)", () => {
    const redImages = () => red([job("check", "success", 1), { ...job("images (amd64)", "failure", 7, "Shell tests"), html_url: "https://github.com/leon/site/actions/runs/9/job/7" }]);
    // The CEO's fault card (kind line-holder-sent-back, one per ticket) replaces the CEO wake of BOS-1669; `note` is its words.
    const ceoWakes = async (c: Awaited<ReturnType<typeof setup>>) => {
      const cards = await c.db.select().from(decisions).where(and(eq(decisions.companyId, c.company.id), sql`${decisions.context}->'fault'->>'kind' = 'line-holder-sent-back'`));
      return cards.map((d) => ({ ticketId: (d.context as { ladder: { ticketId: string | null } }).ladder.ticketId, note: d.question }));
    };
    const waiter = async (c: Awaited<ReturnType<typeof setup>>) => {
      const w = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Waits on the fix", assigneeAgentId: c.worker.id })).json() as { id: string };
      await c.db.insert(ticketDependencies).values({ blockedTicketId: w.id, blockerTicketId: c.ticket.id, until: "merged" });
    };

    it("marked fixesMergeCheck: the assignee and the CEO are both told, once, with what failed and the attempt", async () => {
      const c = (ctx = await setup());
      await c.db.update(tickets).set({ fixesMergeCheck: true }).where(eq(tickets.id, c.ticket.id));
      c.gh.state.ci = (sha) => (sha === MERGE ? redImages() : green());
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
      expect(await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.worker.id), eq(wakes.reason, "ci failed")))).toHaveLength(1);
      const told = await ceoWakes(c);
      expect(told).toHaveLength(1);
      expect(told[0]!.ticketId).toBe(c.ticket.id);
      expect(told[0]!.note).toContain("GitHub CI failed on commit eeeeeeeeeeee (images (amd64))");
      expect(told[0]!.note).toContain("back to Engineer on merge attempt 1");
      expect(told[0]!.note).toContain("marked as fixing the merge check");
    });

    it("a main-CI fix ticket another ticket waits on: the CEO hears how many wait", async () => {
      const c = (ctx = await setup());
      await c.db.insert(activity).values({ companyId: c.company.id, ticketId: c.ticket.id, kind: "main_ci_failure", summary: "Opened for a failing step on main" });
      await waiter(c);
      c.gh.state.ci = (sha) => (sha === MERGE ? redImages() : green());
      expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
      const told = await ceoWakes(c);
      expect(told).toHaveLength(1);
      expect(told[0]!.note).toContain("the fix for main's failing CI; 1 ticket waits on it");
    });

    it("an ordinary ticket, a main-CI ticket nobody waits on, or a plain waits-on link: only the assignee is told", async () => {
      for (const kind of ["plain", "main_ci_alone", "waited_on"] as const) {
        const c = (ctx = await setup());
        if (kind === "main_ci_alone") await c.db.insert(activity).values({ companyId: c.company.id, ticketId: c.ticket.id, kind: "main_ci_failure", summary: "Opened" });
        if (kind === "waited_on") await waiter(c);
        c.gh.state.ci = (sha) => (sha === MERGE ? redImages() : green());
        expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "verify_failed" });
        expect(await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.worker.id), eq(wakes.reason, "ci failed")))).toHaveLength(1);
        expect(await ceoWakes(c), kind).toEqual([]);
        c.release();
        await c.app.close();
        await c.close();
        ctx = undefined;
      }
    });
  });

  it("a runner too old to publish merges as before and says why", async () => {
    const c = (ctx = await setup({ features: ["carried-check"], queue: true }));
    expect((await approveAndWait(c.req, c.ticket.id)).json()).toMatchObject({ outcome: "merged" });
    // No publish step: the queued check's merge goes ahead without waiting for CI.
    expect(c.merges()).toEqual(["prepare", "finish"]);
    expect((await c.events()).some((e) => /runner is too old/.test(e))).toBe(true);
  });
});

describe("a refused push with GitHub CI on (BOS-4262)", () => {
  const DENIED = "remote: Permission to leon/site.git denied to bossman-bot.";
  const WAIT = { timeout: 20_000 };
  async function twoApproved(c: Awaited<ReturnType<typeof setup>>) {
    const second = (await c.req("POST", `/api/projects/${c.project.id}/tickets`, { title: "Add an export", assigneeAgentId: c.worker.id, state: "review" })).json() as { id: string };
    await c.db.update(tickets).set({ branch: `bossman/${second.id}` }).where(eq(tickets.id, second.id));
    const ids = [c.ticket.id, second.id];
    for (const id of ids) expect((await approveAndWait(c.req, id)).json()).toMatchObject({ outcome: "held" });
    return ids;
  }
  const cards = async (c: Awaited<ReturnType<typeof setup>>) => (await c.db.select().from(decisions)).filter((d) => (d.context as { fault?: { kind?: string } }).fault?.kind === "shared-gate-fault");
  const probe = async (c: Awaited<ReturnType<typeof setup>>, id: string) => {
    await c.db.execute(sql`update decisions set context = jsonb_set(context, '{fault,lastProbeAt}', to_jsonb(${new Date(Date.now() - 3_600_000).toISOString()}::text)) where context->'fault'->>'kind' = 'shared-gate-fault'`);
    await c.review.releaseHolds();
    await vi.waitFor(async () => expect((await c.req("GET", `/api/tickets/${id}/landing`)).json().landing?.state).toBe("finished"), WAIT);
  };
  const merged = (c: Awaited<ReturnType<typeof setup>>, ids: string[]) =>
    vi.waitFor(async () => {
      for (const id of ids) expect((await c.db.select().from(tickets).where(eq(tickets.id, id)))[0]!.mergeCommit).toBe(FINAL);
    }, WAIT);

  for (const workflows of [true, false]) {
    it(`main refused: a CI branch push that goes through${workflows ? "" : " (no CI workflows)"} does not lift the pause`, async () => {
      const refuse: { finish: string | null } = { finish: `Couldn't push the merge to main: ${DENIED}` };
      // Each ticket has its own tree, so the second one cannot reuse the first one's CI pass and must push its CI branch.
      const prepare = (m: { ticketId: string }) => ({ status: "prepared", commit: fakeSha(`m-${m.ticketId}`), tree: fakeSha(`t-${m.ticketId}`), targetSha: MAIN });
      const c = (ctx = await setup({ queue: true, workflows, refuse, prepare }));
      const ids = await twoApproved(c);
      expect((await cards(c)).map((d) => [d.status, (d.context as { fault: { push?: string } }).fault.push])).toEqual([["open", "main"]]);

      // The probes take each ticket in turn; the second one's CI branch push goes through and main is still refused.
      const published = () => c.sent.filter((m) => m.type === "workspace.merge" && m.ticketId === ids[1] && m.phase === "publish").length;
      await probe(c, ids[0]!);
      expect(published()).toBe(0);
      await probe(c, ids[1]!);
      expect(published()).toBeGreaterThan(0);
      expect((await cards(c)).map((d) => d.status)).toEqual(["open"]);
      for (const id of ids) expect(await holdView(c.db, id)).not.toBeNull();

      refuse.finish = null;
      await probe(c, ids[0]!);
      await merged(c, ids);
      expect((await cards(c)).map((d) => d.status)).toEqual(["withdrawn"]);
    }, 30_000);
  }

  it("a refused CI branch push holds the merge queue under one card and resumes once a CI branch push goes through", async () => {
    const refuse: { publish: string | null } = { publish: `Couldn't push the merge commit to bossman-ci/x: ${DENIED}` };
    const c = (ctx = await setup({ queue: true, refuse }));
    const ids = await twoApproved(c);
    expect((await cards(c)).map((d) => [d.status, (d.context as { fault: { push?: string } }).fault.push])).toEqual([["open", "ci"]]);
    // The second ticket is held before anything of it is pushed.
    expect(c.sent.filter((m) => m.type === "workspace.merge" && m.ticketId === ids[1] && m.phase === "publish")).toEqual([]);
    expect(c.merges()).not.toContain("finish");

    await probe(c, ids[0]!);
    expect((await cards(c)).map((d) => d.status)).toEqual(["open"]);

    refuse.publish = null;
    await probe(c, ids[1]!);
    await merged(c, ids);
    expect((await cards(c)).map((d) => d.status)).toEqual(["withdrawn"]);
  }, 30_000);
});
